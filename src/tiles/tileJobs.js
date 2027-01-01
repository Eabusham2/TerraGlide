import { isNoDataCard, makeCanvas } from './noData.js';
import { measureCanopy } from './canopy.js';
import { measureSharpness } from './sharpness.js';
import { decodeBingElevation, decodeGoogleElevation } from './elevationGrid.js';
import {
  canvasToBitmap,
  composeEqImage,
  fetchArcgisHeights,
  fetchPlanetaryImage,
  fetchTiffRowsHeights,
} from './planetary.js';

/**
 * The actual tile work: fetching, decoding, unpacking elevation and stitching
 * panoramas.
 *
 * This lives apart from the worker wrapper because it has to run in two places.
 * Normally it runs inside a Web Worker. But a page opened straight from the file
 * system cannot start a worker at all, and some locked-down browsers refuse too,
 * so the same functions are driven on the main thread instead. Keeping the jobs
 * in one place means the two paths can never drift apart.
 */

/** What a worker says once it is running. Not an answer to anything. See GuardedWorker. */
export const WORKER_ALIVE = 'alive';

const inflight = new Map();

export function cancelJob(jobKey) {
  const controller = inflight.get(jobKey);
  if (controller) {
    controller.abort();
    inflight.delete(jobKey);
  }
}

/**
 * Run one job.
 * @param {object} msg the request
 * @param {(response: object, transfer?: Transferable[]) => void} post reply channel
 */
export async function runJob(msg, post) {
  const channel = msg.channel;
  const jobKey = `${channel}:${msg.id}`;
  try {
    if (msg.kind === 'imagery') await handleImagery(msg, jobKey, post);
    else if (msg.kind === 'elevation') await handleElevation(msg, jobKey, post);
    else if (msg.kind === 'panoStitch') await handlePanoStitch(msg, jobKey, post);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      post({ ok: false, channel, id: msg.id, aborted: true, error: 'aborted' });
    } else {
      post({
        ok: false,
        channel,
        id: msg.id,
        // "This square has no picture" travels separately from "the request
        // failed", because only the second is evidence about how deep the
        // provider goes. See reviewDepth.
        noImageryHere: err?.noImageryHere === true,
        // A fault rather than an answer: the streamer must not read it as the
        // provider saying how deep it goes, and must not write the square off.
        transient: err?.transient === true,
        status: Number.isFinite(err?.status) ? err.status : 0,
        error: String(err && err.message ? err.message : err),
      });
    }
  } finally {
    inflight.delete(jobKey);
  }
}

/**
 * Why a request failed, in the only two categories that matter downstream.
 *
 * A server that answers "not found" is telling you something about the ground:
 * it has no picture of this square. A connection that drops, a gateway that
 * times out, a rate limit, a 500 — those tell you about the *moment*, and
 * nothing whatever about coverage. The two were being treated alike, and the
 * consequence was severe: six of them at one zoom writes the whole provider off
 * at that depth for the session, so a flaky minute permanently blurred the
 * world. Measured with a third of requests dropped, the drawn square count fell
 * from 190 to 1 and stayed there.
 */
function classify(res) {
  // The server chose to say no about this square.
  if (res.status === 404 || res.status === 204 || res.status === 410) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.noImageryHere = true;
    return err;
  }
  // The server or the network is unwell. Says nothing about the ground.
  const err = new Error(`HTTP ${res.status}`);
  err.status = res.status;
  err.transient = res.status === 408 || res.status === 429 || res.status >= 500;
  return err;
}

async function fetchBitmap(jobKey, url) {
  const controller = new AbortController();
  inflight.set(jobKey, controller);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal, mode: 'cors', credentials: 'omit' });
  } catch (err) {
    // fetch only rejects for transport faults; a refusal comes back as a
    // response with a status on it.
    if (err && err.name === 'AbortError') throw err;
    const wrapped = new Error(String(err?.message ?? err));
    wrapped.transient = true;
    throw wrapped;
  }
  if (!res.ok) throw classify(res);
  // The bytes themselves come back, not just their count: a provider's
  // "nothing here" card is now identified by its content rather than guessed at
  // from how bland the picture looks. See isNoDataCard.
  const buffer = await res.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const bitmap = await createImageBitmap(new Blob([bytes]));
  return { bitmap, bytes };
}

/** Same cancellation handling as fetchBitmap, for the JSON elevation services. */
async function fetchJson(jobKey, url) {
  const controller = new AbortController();
  inflight.set(jobKey, controller);
  let res;
  try {
    res = await fetch(url, { signal: controller.signal, mode: 'cors', credentials: 'omit' });
  } catch (err) {
    if (err && err.name === 'AbortError') throw err;
    const wrapped = new Error(String(err?.message ?? err));
    wrapped.transient = true;
    throw wrapped;
  }
  if (!res.ok) throw classify(res);
  return res.json();
}

/**
 * One controller for everything a job fetches.
 *
 * `fetchBitmap` keeps one controller per job key and a second call replaces
 * the first, so cancelling a job that fetched twice in parallel aborted only
 * the last request. A planetary tile is up to four pictures, or sixty-five row
 * reads, in flight together; they all hang off this one, and cancelling the
 * job stops every one of them.
 */
function jobSignal(jobKey) {
  const controller = new AbortController();
  inflight.set(jobKey, controller);
  return controller.signal;
}

async function handleImagery(msg, jobKey, post) {
  // No URL used to mean "make one up". Nothing here makes anything up any
  // more, so a job without a URL is a caller bug and is reported as one.
  if (!msg.url) throw new Error('no imagery URL for this tile');
  if (msg.eq) {
    await handlePlanetaryImagery(msg, jobKey, post);
    return;
  }
  const { bitmap, bytes } = await fetchBitmap(jobKey, msg.url);
  if (msg.checkBlank !== false && isNoDataCard(bytes)) {
    bitmap.close();
    // Reported as a failure so the streamer moves down its standby list. A
    // provider saying "not available" is exactly what standbys are for, and
    // Sentinel-2 behind it has cover everywhere.
    //
    // Tagged, because the two kinds of failure mean different things and were
    // being treated alike. A refused *connection* is evidence about the
    // provider; a card is evidence about this one square. See NO_IMAGERY_HERE
    // and reviewDepth.
    const err = new Error('provider has no imagery here');
    err.noImageryHere = true;
    throw err;
  }
  // How much detail this one actually carries, so the streamer can tell a real
  // level of resolution from the level above it resampled bigger — and stop
  // asking for levels that are only the latter. See sharpness.js.
  const sharpness = measureSharpness(bitmap, makeCanvas);
  // Whether the green in it is a canopy or a field, so woodland relief works
  // where nobody has drawn a wood. See canopy.js. Not asked where the caller
  // knows there is no woodland to find.
  const canopy = msg.canopy === false
    ? undefined
    : measureCanopy(bitmap, makeCanvas, msg.tile?.z ?? msg.z ?? 0, msg.tile?.y ?? msg.y ?? 0);
  post({ ok: true, channel: msg.channel, id: msg.id, bitmap, sharpness, canopy }, [bitmap]);
}

/**
 * A planetary picture: one to four equirectangular tiles, or one map-server
 * box, put together and with their rows moved into mercator spacing. The plan
 * was worked out on the page (see TileSource.eqPlan) and arrives as plain
 * numbers; the drawing is tiles/planetary.js, shared with the flat maps.
 *
 * No canopy measure — it reads green as woodland and there is none on these
 * worlds — and no "map data not yet available" check, which is Esri's card;
 * these servers answer a missing square with a 404, and Kaguya's pole rows
 * with a blank that `fetchPlanetaryImage` recognises.
 */
async function handlePlanetaryImagery(msg, jobKey, post) {
  const signal = jobSignal(jobKey);
  const canvas = await composeEqImage(
    msg.eq,
    (url, layer) => fetchPlanetaryImage(url, signal, layer),
    makeCanvas,
  );
  const bitmap = await canvasToBitmap(canvas);
  const sharpness = measureSharpness(bitmap, makeCanvas);
  post({ ok: true, channel: msg.channel, id: msg.id, bitmap, sharpness }, [bitmap]);
}

async function handleElevation(msg, jobKey, post) {
  const size = msg.size || 65;
  let heights;

  if (!msg.url) {
    throw new Error('no elevation URL for this tile');
  } else if (msg.decode === 'arcgis-f32' || msg.decode === 'tiff-rows') {
    /*
      Planetary relief. Everything about the body — the datum offset, its
      height range, how holes are filled — is in `msg.grid`, worked out on the
      page: this realm must not decide for itself which world it is on.

      Neither of Earth's filters runs. `fillImpossible` would throw away
      Olympus Mons at +21 km and Hellas at -8; `despike` was measured on
      Terrarium at fourteen metres a cell, and a crater rim at two hundred
      metres a cell is a real step of more than its five hundred. The body's
      own range does that job instead (see applyHeightTransform).
    */
    if (!msg.grid) throw new Error('no elevation plan for this tile');
    const signal = jobSignal(jobKey);
    heights = msg.decode === 'arcgis-f32'
      ? await fetchArcgisHeights(msg.grid, size, signal)
      : await fetchTiffRowsHeights(msg.grid, size, signal);
    if (heights.length !== size * size) throw new Error('elevation grid is the wrong size');
  } else if (msg.decode === 'bing-elevation') {
    heights = decodeBingElevation(await fetchJson(jobKey, msg.url), size);
  } else if (msg.decode === 'google-elevation') {
    heights = decodeGoogleElevation(await fetchJson(jobKey, msg.url), size);
  } else {
    const { bitmap } = await fetchBitmap(jobKey, msg.url);
    heights = decodeHeights(bitmap, msg.decode, size);
    bitmap.close();
  }

  post({ ok: true, channel: msg.channel, id: msg.id, heights, size }, [heights.buffer]);
}

/**
 * Street View hands out flat (rectilinear) photos, not spheres. Four 90-degree
 * faces at headings 0/90/180/270 tile the horizon exactly, so we re-project them
 * into one equirectangular strip that the panorama dome can sample directly.
 * Pixels outside the faces' vertical reach stay transparent and the dome fades
 * them into the real sky.
 */
async function handlePanoStitch(msg, jobKey, post) {
  const width = msg.width || 2048;
  const height = msg.height || 1024;
  const faces = [];
  for (const url of msg.urls) {
    const { bitmap } = await fetchBitmap(jobKey, url);
    const canvas = makeCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    faces.push({
      data: ctx.getImageData(0, 0, bitmap.width, bitmap.height).data,
      w: bitmap.width,
      h: bitmap.height,
    });
    bitmap.close();
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const halfFov = Math.tan((((msg.fovDeg || 90) / 2) * Math.PI) / 180);
  const quarter = Math.PI / 2;

  for (let j = 0; j < height; j++) {
    const elevation = Math.PI / 2 - ((j + 0.5) / height) * Math.PI;
    const tanE = Math.tan(elevation);
    if (Math.abs(elevation) > 1.15) continue; // beyond the faces' reach
    for (let i = 0; i < width; i++) {
      const azimuth = ((i + 0.5) / width) * Math.PI * 2;
      const faceIndex = Math.floor(((azimuth + Math.PI / 4) % (Math.PI * 2)) / quarter) % 4;
      const face = faces[faceIndex];
      if (!face) continue;
      let da = azimuth - faceIndex * quarter;
      if (da > Math.PI) da -= Math.PI * 2;
      if (da < -Math.PI) da += Math.PI * 2;

      const u = Math.tan(da) / halfFov;
      const v = tanE / (Math.cos(da) * halfFov);
      if (u < -1 || u > 1 || v < -1 || v > 1) continue;

      const fx = (u * 0.5 + 0.5) * (face.w - 1);
      const fy = (0.5 - v * 0.5) * (face.h - 1);
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const x1 = Math.min(face.w - 1, x0 + 1);
      const y1 = Math.min(face.h - 1, y0 + 1);
      const tx = fx - x0;
      const ty = fy - y0;
      const o = (j * width + i) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const a = face.data[(y0 * face.w + x0) * 4 + ch];
        const b = face.data[(y0 * face.w + x1) * 4 + ch];
        const c = face.data[(y1 * face.w + x0) * 4 + ch];
        const d = face.data[(y1 * face.w + x1) * 4 + ch];
        out[o + ch] = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
      }
      out[o + 3] = 255;
    }
  }

  const bitmap = await createImageBitmap(new ImageData(out, width, height));
  post({ ok: true, channel: msg.channel, id: msg.id, bitmap }, [bitmap]);
}

/**
 * The largest step a single cell of real ground makes away from its
 * neighbours, in metres, before it is not ground.
 *
 * This number is measured, not chosen. Flying Ultra over Reykjavik the city
 * erupts in black needles hundreds of metres tall standing over a correct
 * photograph, and the cause is not ours: the provider's own tiles read -2 m at
 * zoom 10 and 913 m at zoom 11 in the same place, where Copernicus says 0. The
 * pipeline is faithful; what it is faithful to is wrong.
 *
 * A filter that edits real measurements would be worse than the fault, so the
 * bar was set by asking the steepest places on Earth how far a genuine cell
 * ever sits from the median of its four neighbours. Twenty-two locations, at
 * zoom 13 and 14 — worst deviation in metres:
 *
 *   Nanga Parbat Rupal face   24     Half Dome              79
 *   Mount Thor (1,250 m drop)  3     Cliffs of Moher        68
 *   Denali                     5     El Capitan            116
 *   Trollveggen               2      Everest, Khumbu       162
 *   Preikestolen              9      K2, Baltoro           199   <- the worst
 *   Zermatt, Lauterbrunnen   13      Grand Canyon           33
 *   Torres del Paine         38      Verdon Gorge           11
 *   Drakensberg              13      Angel Falls            57
 *
 * Not one cell of real terrain anywhere in that set exceeds 200 m. The broken
 * ones are nowhere near it: Reykjavik reaches 899 m with 310 cells past 200,
 * and two tiles — Colca and the Yarlung Tsangpo at zoom 14 — carry exactly 254
 * bad cells each, which is one whole row of a 256-wide tile.
 *
 * Two tests are needed, because the corruption comes in two shapes and each
 * test is blind to one of them.
 *
 * An absolute limit catches the huge ones. Measured on the eight-neighbour
 * deviation the filter actually uses, across those locations at zooms 12, 13
 * and 14, the worst genuine cell on Earth is K2 on the Baltoro at 331 m, and
 * nothing anywhere reaches 400. Broken tiles are far past it: Reykjavik 899,
 * Colca 7,092, the Yarlung Tsangpo 8,556. 500 m leaves half again the worst
 * real reading.
 *
 * A ratio catches the small ones an absolute limit has to let through. K2 is
 * allowed its 331 m because the ground around it is rugged — its neighbours
 * span hundreds of metres between themselves. Reykjavik's neighbours span
 * thirteen metres and one cell stands 140 m out of them, which is not a
 * hillside. Worst ratio in real terrain: 2.7, at the Cliffs of Moher. Reykjavik
 * reaches 10.5. Five sits between them with room on both sides.
 *
 * Neither test alone is enough, and it is worth writing down why, because the
 * ratio looked like the whole answer for a while: where corruption is
 * contiguous — Reykjavik's clusters at zoom 14, and the single bad row in the
 * Colca and Yarlung tiles — a spike's neighbours are spikes too, the spread
 * goes up with the deviation, and the ratio collapses to about 1. That is
 * exactly where the absolute limit does the work.
 *
 * What replaces a rejected cell is the median of its own real neighbours. That
 * is not inventing terrain — it is declining to believe one sample and using
 * the surveyed ground around it, which is what despiking a DEM has always
 * meant.
 */
const SPIKE_LIMIT_M = 500;
/** How far out of its neighbours' own spread a cell may stand. Real worst: 2.7. */
const SPIKE_RATIO = 5;
/** Below this, a disagreement is terrain, not a fault, and is left alone. */
const SPIKE_FLOOR_M = 60;

/**
 * The deepest and highest ground on Earth, with margin.
 *
 * Challenger Deep is 10,994 m down and Everest 8,849 m up. This dataset knows
 * both: read straight off it, the deepest real cell found anywhere was -10,836
 * at the Challenger Deep and -10,706 in the Tonga Trench, and the highest 8,753
 * on Everest. So a cell outside this range is not a measurement of this planet,
 * and saying so costs nothing — across thirty places at three zooms, ninety
 * tile-reads, not one real cell falls outside it.
 *
 * What does fall outside: null island at zoom 14 reading -14,460, the southern
 * Mercator limit reading -13,797, Antarctica at zoom 12 reading -12,860. Their
 * counts are 256, 512, 256 and 1,536 — exact multiples of a 256-wide row, so
 * these are whole bad rows like the Colca and Yarlung tiles.
 *
 * The despike below cannot reach them, and it is worth saying why rather than
 * just adding a second filter: a *two*-row band outvotes an eight-neighbour
 * ring, because five of the eight neighbours of a cell in the middle are
 * themselves bad. A physical bound does not consult neighbours at all, so the
 * width of the damage does not matter.
 */
const EARTH_MIN_M = -11000;
const EARTH_MAX_M = 9000;

/**
 * Replace cells that are not of this planet, in place, from the real ground
 * beside them.
 *
 * Where the damage is matters, and the first attempt got it wrong by assuming.
 * It searched up and down each column, and found nothing — because these are
 * whole *columns*, at the left edge of the tile: column 0 over Antarctica,
 * columns 0-1 at null island, columns 0-5 at the southern Mercator limit. A
 * tile-seam artefact in the source. So the search runs along the row first,
 * where valid ground is one to six cells away, and falls back to the column.
 *
 * Interpolating across a gap of known-invalid data between two real surveys is
 * void filling, not invention: both ends are measurements and the thing being
 * replaced is not. At the tile's edge there is only one side, so the nearest
 * real value carries across a strip a few metres wide. A line with nothing
 * valid on either axis is left alone — there would be nothing real to use.
 */
function fillImpossible(grid, w, h) {
  // NaN fails this comparison too, which is intended.
  const ok = (v) => v >= EARTH_MIN_M && v <= EARTH_MAX_M;
  // Nearly every tile has nothing wrong with it, and is done here.
  let bad = 0;
  while (bad < grid.length && ok(grid[bad])) bad++;
  if (bad === grid.length) return 0;
  // Validity is judged against the original, so a filled cell never becomes the
  // source for the next one.
  const src = grid.slice();
  let filled = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (ok(src[i])) continue;
      // Along the row first: the damage runs in columns, so this is the axis
      // that crosses it.
      let a = -1;
      let b = -1;
      for (let k = x - 1; k >= 0; k--) if (ok(src[y * w + k])) { a = k; break; }
      for (let k = x + 1; k < w; k++) if (ok(src[y * w + k])) { b = k; break; }
      if (a >= 0 && b >= 0) {
        const lo = src[y * w + a];
        const hi = src[y * w + b];
        grid[i] = lo + (hi - lo) * ((x - a) / (b - a));
      } else if (a >= 0) grid[i] = src[y * w + a];
      else if (b >= 0) grid[i] = src[y * w + b];
      else {
        // Nothing valid across the row; try down the column before giving up.
        let up = -1;
        let down = -1;
        for (let k = y - 1; k >= 0; k--) if (ok(src[k * w + x])) { up = k; break; }
        for (let k = y + 1; k < h; k++) if (ok(src[k * w + x])) { down = k; break; }
        if (up >= 0 && down >= 0) {
          const lo = src[up * w + x];
          const hi = src[down * w + x];
          grid[i] = lo + (hi - lo) * ((y - up) / (down - up));
        } else if (up >= 0) grid[i] = src[up * w + x];
        else if (down >= 0) grid[i] = src[down * w + x];
        else continue;
      }
      filled++;
    }
  }
  return filled;
}

/**
 * Throw away cells no landscape could produce, in place.
 *
 * The ring is all eight neighbours, not the four orthogonal ones, and that is
 * not fussiness. Two of the three corruptions here are contiguous — Reykjavik's
 * needles come in clusters, and the Colca and Yarlung Tsangpo tiles each carry
 * one whole bad row — so with only four neighbours a bad cell is judged partly
 * by other bad cells and the median lands halfway between right and wrong.
 * Measured with four: Colca's worst went 3,583 -> 1,792 and Reykjavik's
 * 899 -> 444, each almost exactly halved rather than fixed. Eight neighbours
 * cannot be outvoted by a one-cell line: three above and three below are good.
 *
 * Passes repeat only while the last one found something, so genuine ground
 * costs exactly one pass that rejects nothing. The cap is there because a
 * filter that will not stop is a worse failure than the spikes.
 *
 * Only the interior: an edge cell has no ring to judge it by, and guessing at
 * one would be the invention this is trying to avoid.
 */
function despike(grid, w, h, limit = SPIKE_LIMIT_M) {
  let rejected = 0;
  const ring = new Float64Array(8);
  // The lowest and the highest of the three cells of each column that a row's
  // rings reach.
  const lows = new Float32Array(w);
  const highs = new Float32Array(w);
  for (let pass = 0; pass < 4; pass++) {
    // What is rejected is replaced after the pass, so a rejected cell cannot
    // become the evidence that convicts its neighbour.
    const cells = [];
    const medians = [];
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const up = grid[row - w + x];
        const mid = grid[row + x];
        const down = grid[row + w + x];
        let lo = up;
        let hi = up;
        if (mid < lo) lo = mid;
        if (mid > hi) hi = mid;
        if (down < lo) lo = down;
        if (down > hi) hi = down;
        lows[x] = lo;
        highs[x] = hi;
      }
      for (let x = 1; x < w - 1; x++) {
        // Nearly every cell there is: nothing round it is further from it than
        // the floor, so the median is not either and nothing below can fire.
        // Skipping is exact, not approximate. The three by three cells are in
        // three columns that the neighbours along the row share, which makes it
        // a third of the work of going round the ring.
        const i = row + x;
        const here = grid[i];
        let lo = lows[x - 1];
        let hi = highs[x - 1];
        if (lows[x] < lo) lo = lows[x];
        if (highs[x] > hi) hi = highs[x];
        if (lows[x + 1] < lo) lo = lows[x + 1];
        if (highs[x + 1] > hi) hi = highs[x + 1];
        if (here - lo <= SPIKE_FLOOR_M && hi - here <= SPIKE_FLOOR_M) continue;
        ring[0] = grid[i - w - 1]; ring[1] = grid[i - w]; ring[2] = grid[i - w + 1];
        ring[3] = grid[i - 1];                            ring[4] = grid[i + 1];
        ring[5] = grid[i + w - 1]; ring[6] = grid[i + w]; ring[7] = grid[i + w + 1];
        // And nearly every one left is on a steep hillside, as far under some of
        // its neighbours as over others. The median is halfway between the fourth
        // and the fifth of the eight: with no more than three beyond the floor on
        // either side, both of those are within it. Exact again, with no sorting.
        let over = 0;
        let under = 0;
        for (let a = 0; a < 8; a++) {
          if (ring[a] > here + SPIKE_FLOOR_M) over++;
          else if (ring[a] < here - SPIKE_FLOOR_M) under++;
        }
        if (over < 4 && under < 4) continue;
        // Insertion sort: eight items, no allocation, faster here than sort().
        for (let a = 1; a < 8; a++) {
          const v = ring[a];
          let b = a - 1;
          while (b >= 0 && ring[b] > v) { ring[b + 1] = ring[b]; b--; }
          ring[b + 1] = v;
        }
        const median = (ring[3] + ring[4]) * 0.5;
        const deviation = Math.abs(here - median);
        if (deviation <= SPIKE_FLOOR_M) continue;
        // The ring's own spread, ignoring its extremes, which is how rugged the
        // ground here is allowed to be.
        const spread = ring[6] - ring[1];
        if (deviation > limit || deviation > SPIKE_RATIO * Math.max(spread, 1)) {
          cells.push(i);
          medians.push(median);
        }
      }
    }
    if (cells.length === 0) break;
    for (let k = 0; k < cells.length; k++) grid[cells[k]] = medians[k];
    rejected += cells.length;
  }
  return rejected;
}

/** Unpack a terrain-RGB or Terrarium PNG into a square grid of metres. */
function decodeHeights(bitmap, decode, size) {
  const canvas = makeCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const src = ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
  const w = bitmap.width;
  const h = bitmap.height;

  // At full resolution, because that is where the bar above was measured. The
  // grid handed back is a 65-square subsample, so neighbours in it are four
  // source cells apart and a limit calibrated on adjacent cells would mean
  // something different there.
  const full = new Float32Array(w * h);
  const terrarium = decode === 'terrarium';
  for (let i = 0, k = 0; i < full.length; i++, k += 4) {
    const r = src[k];
    const g = src[k + 1];
    const b = src[k + 2];
    full[i] = terrarium
      ? r * 256 + g + b / 256 - 32768
      : -10000 + (r * 65536 + g * 256 + b) * 0.1;
  }
  // Order matters: the impossible ones go first, so the despike is never
  // asked to judge a cell against a neighbour that is off the planet.
  fillImpossible(full, w, h);
  despike(full, w, h);

  const out = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const sy = Math.min(h - 1, Math.round((y / (size - 1)) * (h - 1)));
    for (let x = 0; x < size; x++) {
      const sx = Math.min(w - 1, Math.round((x / (size - 1)) * (w - 1)));
      out[y * size + x] = full[sy * w + sx];
    }
  }
  return out;
}

export { despike, fillImpossible, SPIKE_LIMIT_M, SPIKE_RATIO, SPIKE_FLOOR_M, EARTH_MIN_M, EARTH_MAX_M };
