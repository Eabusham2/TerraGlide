import { settings } from '../core/settings.js';
import { bilinear, clamp } from '../core/math.js';
import { latToNormY, lonToNormX, tileKey, wrapTileX } from '../geo/mercator.js';
import { nameOf } from '../geo/square.js';

/**
 * Elevation field.
 *
 * Height tiles are a separate, much shallower pyramid than imagery (real DEM
 * tiles stop around zoom 14-15), so the terrain mesh never asks for "the height
 * tile matching this imagery tile" — it just samples this field at a point and
 * gets the best data currently in memory, falling back through parents and, in
 * the end, to sea level. That keeps ground collision and mesh building identical
 * and stops the player sinking into a tile that has not landed yet.
 */

const GRID = 65;
/** Two to the power of a zoom, looked up: it is asked for several times for every height. */
const POW2 = Float64Array.from({ length: 32 }, (_, z) => 2 ** z);
/**
 * How much of an elevation tile's width the fade into coarser data occupies,
 * on a side with no finer neighbour. At zoom 15 a tile is a bit over a
 * kilometre, so this is a ramp of a couple of hundred metres — long enough
 * that it reads as ground rather than as a ridge.
 */
const EDGE_BAND = 0.15;

/**
 * The coarsest level the blanket reaches down to. One zoom-6 tile is six
 * hundred kilometres across — far wider than anything ever drawn — so it is
 * the cheapest possible guarantee that no square of ground reads as sea level
 * merely because its own DEM tile has not arrived.
 */
const BLANKET_FLOOR = 6;

/**
 * When ground is not soft but wrong, in metres.
 *
 * How far out a height tile can be goes by how far apart its points are, and how
 * much of that can be seen by how far off you are. So how badly finer heights are
 * wanted is one number, see `heightPrice`: how far off ground made from zoom
 * fourteen would have to be to look as rough as this does. Under this many metres
 * a hillside stands visibly in the wrong place. Past it, what finer heights would
 * change is less than half a degree, and it can wait for the photographs.
 */
export const ROUGH_M = 300;
/** How many photographs of what you see go out for each height tile that can wait. */
const PHOTOS_TO_A_HEIGHT = 32;
/**
 * How many height tiles may be on their way at once while photographs of what you
 * see are, which come twelve at once. Tried with one to six of them on a line of ten
 * megabits: with one the hills stood in the wrong place for half a second longer,
 * and with more the view was sharp later and the hills were right no sooner.
 */
const WITH_PHOTOS = 2;
/** When photographs have sent nothing for this long they are not on their way, and nothing waits for them. */
const PHOTOS_SILENT_MS = 1500;
/** What cannot be seen from here comes after everything that can. */
const AT_LEISURE = 1e6;
/** Ground this far off and behind you can wait for the photographs as well, metres. */
const BEHIND_M = 1000;

const STATE_PENDING = 1;
const STATE_READY = 2;
const STATE_FAILED = 3;

/** Where in a square its heights are looked at to tell how fine they are. See zoomIn. */
const LOOKS = [[0.5, 0.5], [0.02, 0.02], [0.98, 0.02], [0.02, 0.98], [0.98, 0.98]];
/** How many changes are remembered. Anyone who has missed more than that has to look for themselves. */
const PATCHES = 256;

/** The number of a square within its zoom: x and y in one, exact as deep as any map goes. */
const tileNumber = (z, x, y) => (z < 16 ? x * 32768 + y : x * 16777216 + y);

/**
 * What it costs to leave ground as it is: less is sooner. See ROUGH_M.
 *
 * @param {number} distance metres to it
 * @param {number} have the zoom of the heights it is made from now, -1 for none at all
 */
export const heightPrice = (distance, have) => distance * 2 ** (have - 14);

export class ElevationField {
  constructor(worker) {
    this.worker = worker;
    this.source = null;
    /** A world with no measured relief at all: flat, and known to be. See setSource. */
    this.flat = false;
    this.tiles = new Map();
    /**
     * Lookups by number rather than by string, remembered until the set of
     * tiles changes. Every height on the ground is read through sampleFrom,
     * which walks down from the finest zoom and asks after neighbours at the
     * edges — on Ultra about forty thousand string keys built and looked up
     * per square rebuilt, two hundred rebuilds a second while flying: four
     * tenths of the frame, measured, spent making the same strings again.
     * The answers are the same entries; only finding them is cheaper. A tile
     * added or dropped updates its own answer (`noteTile`), and a new source
     * forgets them all (`forgetLookups`): those are the only times an answer
     * could be different.
     *
     * A map for each zoom, so that the number stays small. It was one map and
     * numbers of fifty bits, and a browser looks those up the long way round:
     * a third of what the page did in a glide over the Alps, measured.
     */
    this.lookups = Array.from({ length: 32 }, () => new Map());
    // And the last answer at each zoom, since neighbouring samples almost
    // always fall in the same tile: checked before the map is.
    this.lastX = new Float64Array(32).fill(-1);
    this.lastY = new Float64Array(32).fill(-1);
    this.lastEntry = new Array(32).fill(null);
    /**
     * Which squares have heights somewhere under them, finer than their own:
     * for each, by zoom and then by number, how many tiles, and the lowest and
     * the highest ground there has ever been in one. See coverOf and rangeOf.
     */
    this.finer = Array.from({ length: 32 }, () => new Map());
    /**
     * How many times what the heights say has changed anywhere, and where it
     * last did, each as the patch of the world that may read differently now.
     *
     * Everything that asks "is this ground still what it was" used to ask it
     * of the ground, by sampling it, for every square, over and over, because
     * all there was to go by was that something had landed somewhere. This
     * says where, and a square nothing has landed in is what it was.
     */
    this.changes = 0;
    this.patches = [];
    this.jobs = new Map();
    this.nextId = 1;
    this.active = 0;
    // Six: what a browser allows to one server at a time over HTTP/1.1, which
    // is how the height tiles are served. Four left the ground ahead of you
    // waiting its turn while you flew onto it, and every rung of height that
    // then landed under you moved the ground you were looking at. Six for each
    // name the source answers to — see setSource.
    this.maxActive = 6;
    /** Set when something is queued, so pump only re-sorts when it must. */
    this.queueDirty = false;
    this.queue = [];
    /**
     * Where the photographs come from, for heights that can wait to wait for.
     *
     * A height tile is as many bytes as seven photographs, and over mountains
     * the view asks for a hundred of them. On a slow line they were three
     * quarters of everything fetched, for the eighteen seconds it took to get
     * the view sharp, and most changed the ground by less than anyone could
     * see. So those go after the photographs of what you are looking at.
     */
    this.photos = null;
    /** How many photographs had been sent for when the last height tile that could wait was. */
    this.photosThen = 0;
    /** The level that holds all you can see, once it is here or on its way; -1 until then. */
    this.blanket = -1;
    this.around = { at: '', tiles: [] };
    this.frame = 0;
    this.ready = false;
    this.loaded = 0;
    this.failed = 0;

    this.worker.addEventListener('message', (event) => this.onMessage(event.data));
  }

  /**
   * @param {object | null} source where the heights come from
   * @param {{ flat?: boolean }} [options]
   *   `flat`, with no source: a world whose relief nobody has measured —
   *   Europa, Ganymede, Callisto. Its ground is flat at the datum, and that is
   *   not a gap waiting to be filled but the whole of the answer, so every
   *   point reports as measured. Without it, "no source" kept meaning what it
   *   means on Earth, "nothing has arrived", and everything that waits for the
   *   ground waited on an answer that was never coming: the arrival hold ran
   *   to its cap and then said the ground never came. See tiles/planetary.js.
   */
  setSource(source, { flat = false } = {}) {
    this.source = source;
    this.flat = !source && flat === true;
    this.blanket = -1;
    this.tiles.clear();
    this.forgetLookups();
    for (const level of this.finer) level.clear();
    this.noteChange(null);
    this.queue.length = 0;
    // Six per server name, since that is what the browser allows each one.
    this.maxActive = 6 * Math.max(1, source?.descriptor?.hosts?.length ?? 1);
  }

  get maxZoom() {
    return this.source ? Math.min(this.source.maxZoom, 15) : 12;
  }

  /**
   * Is there real elevation data here yet?
   *
   * Worth being able to ask, because "no data" reads back as exactly sea level
   * — and anything that treats sea level as *sea* will then quietly refuse to
   * do its job over ground that simply has not streamed in yet.
   */
  hasDataAt(nx, ny, topZoom = this.maxZoom) {
    if (this.flat) return true;
    const x = nx - Math.floor(nx);
    const y = clamp(ny, 0, 0.999999);
    for (let z = Math.min(topZoom, this.maxZoom); z >= 3; z--) {
      const n = POW2[z];
      const entry = this.entryAt(z, Math.floor(x * n), Math.floor(y * n));
      if (entry && entry.state === STATE_READY) return true;
    }
    return false;
  }

  /**
   * The finest zoom with real data at this point, or -1 for none.
   *
   * What it is for: a terrain mesh built from a zoom-6 elevation tile is a
   * plateau — one height across a whole square kilometre — and when the zoom-14
   * tile for the same ground arrives the mesh is simply wrong, not merely
   * coarse. Comparing the zoom a mesh was built from against the zoom available
   * now says exactly when it is worth rebuilding, without rebuilding everything
   * every time any tile anywhere lands.
   */
  zoomAt(nx, ny) {
    // A flat world is as fine as anything will ever ask for, everywhere.
    if (this.flat) return this.maxZoom;
    const x = nx - Math.floor(nx);
    const y = clamp(ny, 0, 0.999999);
    for (let z = this.maxZoom; z >= 3; z--) {
      const n = POW2[z];
      const entry = this.entryAt(z, Math.floor(x * n), Math.floor(y * n));
      if (entry && entry.state === STATE_READY) return z;
    }
    return -1;
  }

  /** Height in metres at a normalised mercator point. */
  sampleNorm(nx, ny) {
    return this.sampleFrom(this.maxZoom, nx - Math.floor(nx), clamp(ny, 0, 0.999999));
  }

  /**
   * The same height, but from data no finer than `topZoom`.
   *
   * For questions where a kilometre either way does not matter — "is this the
   * sea?" over a hundred-kilometre disc, tens of thousands of times — and the
   * walk down from zoom fifteen would be most of the cost.
   */
  sampleCoarse(nx, ny, topZoom) {
    return this.sampleFrom(
      Math.min(topZoom, this.maxZoom),
      nx - Math.floor(nx),
      clamp(ny, 0, 0.999999),
    );
  }

  /**
   * Height from the finest data at or below `topZoom`, faded into the coarser
   * data along any edge where the finer tile has no neighbour.
   *
   * Taking the finest available tile and stopping there makes the height field
   * *discontinuous*. Ground covered by a zoom-15 tile reads one height; the
   * ground the far side of that tile's border, where only zoom-12 has landed,
   * reads another — and the two can differ by tens of metres. The result is
   * exactly what it sounds like: axis-aligned rectangular slabs standing
   * proud of the land around them, with vertical faces, in the shape of the
   * elevation tile grid. Flat country makes them obvious; hills hide them
   * until you look along a ridge and see it cut into steps.
   *
   * Nothing was wrong with the data. What was wrong was reading two different
   * resolutions of it either side of a line and pretending the answer was
   * continuous. So the fine value is now faded back into the coarse one across
   * the outer strip of the tile, but only on sides that actually have no finer
   * neighbour — everywhere else the full detail stands. At the border itself
   * the weight is zero, which is the coarse value, which is exactly what the
   * ground on the other side reads. The seam closes.
   */
  sampleFrom(topZoom, x, y, none = 0) {
    for (let z = topZoom; z >= 3; z--) {
      const n = POW2[z];
      const tx = Math.floor(x * n);
      const ty = Math.floor(y * n);
      const entry = this.entryAt(z, tx, ty);
      if (!entry || entry.state !== STATE_READY) continue;
      entry.used = this.frame;
      const u = x * n - tx;
      const v = y * n - ty;
      const height = bilinear(entry.heights, GRID, GRID, u * (GRID - 1), v * (GRID - 1));
      if (z === 3) return height;
      const weight = this.edgeWeight(z, tx, ty, u, v);
      if (weight >= 1) return height;
      const coarse = this.sampleFrom(z - 1, x, y, height);
      return coarse + (height - coarse) * weight;
    }
    // Nothing loaded here yet, and nothing to be done about it. There is no
    // generator behind this any more: an unmeasured square reads as sea level
    // and `hasDataAt` says so, and the things that stand on the ground wait
    // for the real relief rather than being founded on an invention.
    //
    // Unless it was asked for as what finer heights fade into along their edge.
    // With nothing coarser there is nothing to fade into, and they stay what
    // they are: it used to be sea level, a slope down to nought round the edge
    // of whatever had come.
    return none;
  }

  /**
   * How much of this tile's own detail to trust at a point inside it: 1 in the
   * middle and anywhere with a neighbour, easing to 0 at a border with none.
   */
  edgeWeight(z, tx, ty, u, v) {
    let w = 1;
    if (u < EDGE_BAND) {
      if (!this.readyAt(z, tx - 1, ty)) w = Math.min(w, u / EDGE_BAND);
    } else if (u > 1 - EDGE_BAND) {
      if (!this.readyAt(z, tx + 1, ty)) w = Math.min(w, (1 - u) / EDGE_BAND);
    }
    if (v < EDGE_BAND) {
      if (!this.readyAt(z, tx, ty - 1)) w = Math.min(w, v / EDGE_BAND);
    } else if (v > 1 - EDGE_BAND) {
      if (!this.readyAt(z, tx, ty + 1)) w = Math.min(w, (1 - v) / EDGE_BAND);
    }
    if (w >= 1) return 1;
    if (w <= 0) return 0;
    // Smoothstep, so the join has no crease in it either.
    return w * w * (3 - 2 * w);
  }

  readyAt(z, tx, ty) {
    const n = POW2[z];
    if (ty < 0 || ty >= n) return false;
    const entry = this.entryAt(z, ((tx % n) + n) % n, ty);
    return Boolean(entry && entry.state === STATE_READY);
  }

  /** The set of tiles changed: every remembered answer may be wrong now. */
  forgetLookups() {
    for (const level of this.lookups) level.clear();
    this.lastX.fill(-1);
    this.lastY.fill(-1);
    this.lastEntry.fill(null);
  }

  /** One tile came or went: its remembered answer is now this. */
  noteTile(z, tx, ty, entry) {
    this.lookups[z].set(tileNumber(z, tx, ty), entry);
    if (this.lastX[z] === tx && this.lastY[z] === ty) this.lastEntry[z] = entry;
  }

  /** The tile entry at z/x/y, or undefined. See `lookups`. */
  entryAt(z, tx, ty) {
    if (this.lastX[z] === tx && this.lastY[z] === ty) return this.lastEntry[z] ?? undefined;
    const id = tileNumber(z, tx, ty);
    let entry = this.lookups[z].get(id);
    if (entry === undefined) {
      entry = this.tiles.get(tileKey(z, tx, ty)) ?? null;
      this.lookups[z].set(id, entry);
    }
    this.lastX[z] = tx;
    this.lastY[z] = ty;
    this.lastEntry[z] = entry;
    return entry ?? undefined;
  }

  sampleLatLon(lat, lon) {
    return this.sampleNorm(lonToNormX(lon), latToNormY(lat));
  }

  /** True when a real (non-generated) sample exists for this point. */
  hasData(nx, ny) {
    if (this.flat) return true;
    const x = nx - Math.floor(nx);
    const y = clamp(ny, 0, 0.999999);
    for (let z = this.maxZoom; z >= 3; z--) {
      const n = POW2[z];
      const entry = this.entryAt(z, Math.floor(x * n), Math.floor(y * n));
      if (entry && entry.state === STATE_READY) return true;
    }
    return false;
  }

  beginFrame() {
    this.frame++;
    // Housekeeping, once a frame.
    //
    // This used to live at the end of `pump`, which was fine while pump only
    // ran once a frame. It does not any more — a completing request pumps too,
    // so eviction would have run several times a frame, each time copying the
    // whole tile map into an array and sorting it. Per frame is what it always
    // meant; the call has just moved to somewhere that says so.
    this.evict();
    // Only what is still being asked for. Requests are made again every frame
    // for every square on screen, so anything not asked for in the last two
    // frames is ground you have left. It used to wait in the queue until it
    // was fetched: on Ultra the queue grew to two thousand six hundred, and an
    // old request that was near when it was made could be fetched ahead of the
    // ground you are over now — which then went on settling for longer.
    if (this.queue.length) {
      const keep = this.frame - 2;
      let kept = 0;
      for (const entry of this.queue) {
        if ((entry.wanted ?? -Infinity) >= keep) this.queue[kept++] = entry;
        else entry.queued = false;
      }
      this.queue.length = kept;
    }
  }

  /**
   * Keep the heights round a point on their way, or loaded once they are.
   *
   * Three by three tiles at every second level, from as fine as `zoom` down to
   * six hundred kilometres across. `zoom` follows the camera: high in the air a
   * coarse tile is plenty, on foot we want the sharpest there is.
   *
   * The coarse ones are a blanket under the sharp ones.
   *
   * Every drawn square asked for the DEM tile that matched its own zoom and
   * nothing else, so until that particular tile arrived the ground there read
   * as exactly sea level — and sea level next to real relief is a flat plate
   * with a cliff around it. Over a city a quarter of the drawn tiles could be
   * plates at once, which is the terracing: rectangles at the wrong height,
   * in the shape of the tile grid, appearing and disappearing as the sharp
   * tiles landed one at a time. A handful of coarse tiles fixes it outright.
   *
   * What is asked for first is what shows the most:
   *
   *   the finest, where you stand, since that is where you are put down. Going
   *     by a coarse one you were held over the valley at the height of the
   *     mountains round it until the fine one came;
   *   the level that alone holds all you can see, which gives all of it a shape;
   *   then whatever looks most wrong as it is. See heightPrice.
   *
   * Coarser levels than the one that holds all you can see do not show
   * anywhere. They used to go first, and on a slow line that was two and a half
   * seconds of fetching the lie of the land two hundred kilometres off. They are
   * something to fall back on should the others never come, and are fetched when
   * there is nothing else to do.
   *
   * @param {{ metres: number, reach: number, x: number, z: number }} sight how many
   *   metres the map is across, how many of them ground is drawn for, and which
   *   way you are looking
   */
  ensureAround(nx, ny, zoom, sight) {
    const finest = clamp(Math.round(zoom), 3, this.maxZoom);
    const x = nx - Math.floor(nx);
    const y = clamp(ny, 0, 0.999999);
    const { metres } = sight;
    const reach = sight.reach / metres;
    let enough = -1;
    let coming = true;
    for (const one of this.tilesAround(x, y, finest)) {
      const { z } = one.tile;
      if (enough < 0 && one.first && (z < BLANKET_FLOOR + 2 || this.holds(x, y, z, reach))) enough = z;
      const entry = this.entryAt(z, one.tile.x, one.tile.y);
      if (entry?.state === STATE_READY) {
        entry.used = this.frame;
        continue;
      }
      const dx = (one.cx - x) * metres;
      const dy = (one.cy - y) * metres;
      const half = (metres / POW2[z]) / 2;
      const away = Math.hypot(Math.max(Math.abs(dx) - half, 0), Math.max(Math.abs(dy) - half, 0));
      if (away > sight.reach || (enough >= 0 && z < enough)) {
        this.request(one.tile, AT_LEISURE * (1 + finest - z) + away, true);
        continue;
      }
      // Ground behind you counts as further off than it is, as it does for everything else.
      const facing = (dx * sight.x + dy * sight.z) / Math.max(1, Math.hypot(dx, dy));
      if (z === enough) {
        if (entry?.state === STATE_FAILED) coming = false;
        this.request(one.tile, one.middle ? -3 : -2 + away * 1e-9, !one.middle && facing < 0 && away > BEHIND_M);
      } else if (one.middle) {
        this.request(one.tile, z === finest ? -4 : -1);
      } else {
        const have = this.coverOf(z - 1, one.tile.x >> 1, one.tile.y >> 1)?.tile.z ?? -1;
        const price = heightPrice(away * (1.6 - facing * 0.6), Math.max(have, this.blanket));
        this.request(one.tile, price, price > ROUGH_M);
      }
    }
    this.blanket = coming ? enough : -1;
    this.pump();
  }

  /** The nine tiles round a point at each level of the blanket, finest first. */
  tilesAround(x, y, finest) {
    const n = POW2[finest];
    const at = `${finest} ${Math.floor(x * n)} ${Math.floor(y * n)}`;
    if (this.around.at === at) return this.around.tiles;
    const tiles = [];
    for (let z = finest; z === finest || z >= BLANKET_FLOOR; z -= 2) {
      const across = POW2[z];
      const tx = Math.floor(x * across);
      const ty = Math.floor(y * across);
      let first = true;
      for (let dy = -1; dy <= 1; dy++) {
        if (ty + dy < 0 || ty + dy >= across) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const tile = { z, x: wrapTileX(tx + dx, z), y: ty + dy };
          tile.key = tileKey(z, tile.x, tile.y);
          tiles.push({
            tile, first, middle: dx === 0 && dy === 0,
            cx: (tx + dx + 0.5) / across, cy: (ty + dy + 0.5) / across,
          });
          first = false;
        }
      }
    }
    this.around = { at, tiles };
    return tiles;
  }

  /** Whether the nine tiles round a point at this level hold everything within reach of it. */
  holds(x, y, z, reach) {
    const n = POW2[z];
    const u = x * n - Math.floor(x * n);
    const v = y * n - Math.floor(y * n);
    return 1 + Math.min(u, 1 - u, v, 1 - v) >= reach * n;
  }

  /**
   * @param {{ z: number, x: number, y: number }} tile
   * @param {number} priority less is sooner
   * @param {boolean} [later] it only makes better what is good enough to look at: see `photos`
   */
  request(tile, priority, later = false) {
    // Nothing to ask. Queued anyway, every square the camera passed over would
    // wait for ever behind a pump that returns at once without a source, and
    // the queue — searched end to end on every request — would grow for as
    // long as you flew. Off Earth that is a whole session on a flat moon.
    if (!this.source) return;
    const key = nameOf(tile);
    let entry = this.tiles.get(key);
    if (!entry) {
      entry = { key, tile, state: 0, heights: null, used: this.frame, priority, later };
      this.tiles.set(key, entry);
      this.noteTile(tile.z, tile.x, tile.y, entry);
    }
    entry.used = this.frame;
    if (entry.state === 0 || (entry.state === STATE_FAILED && entry.retryAt < performance.now())) {
      // The most urgent asking this frame decides: many squares share one
      // height tile, and the nearest of them is the one waiting on it.
      const again = entry.wanted === this.frame;
      const next = again ? Math.min(entry.priority, priority) : priority;
      const wait = again ? entry.later && later : later;
      if (next !== entry.priority || wait !== entry.later) this.queueDirty = true;
      entry.priority = next;
      entry.later = wait;
      entry.wanted = this.frame;
      // A flag, not a search. `includes` walked the whole queue on every
      // request, and every square on screen requests every frame: measured on
      // Ultra, thirteen hundred requests a frame against a queue that had grown
      // to two thousand six hundred.
      if (!entry.queued) {
        entry.queued = true;
        this.queue.push(entry);
        this.queueDirty = true;
      }
    }
  }

  pump() {
    if (!this.source) return;
    if (!this.source.ready) {
      this.source.prepare();
      return;
    }
    // Only when something has been added since the last pump — a completion
    // pumps too now, and re-sorting a seventy-deep queue on every one of them
    // would be work for nothing.
    if (this.queueDirty) {
      this.queue.sort((a, b) => (a.later - b.later) || (a.priority - b.priority));
      this.queueDirty = false;
    }
    const sharing = this.photosComing();
    const most = sharing ? Math.min(WITH_PHOTOS, this.maxActive) : this.maxActive;
    while (this.active < most && this.queue.length > 0) {
      if (sharing && this.queue[0].later && this.photos.sent - this.photosThen < PHOTOS_TO_A_HEIGHT) break;
      const entry = this.queue.shift();
      if (entry) entry.queued = false;
      if (!entry || entry.state === STATE_PENDING || entry.state === STATE_READY) continue;
      // Dropped from the cache while it waited: nothing would keep what came back.
      if (this.tiles.get(entry.key) !== entry) continue;
      const url = this.source.urlFor(entry.tile);
      if (url === null) continue;
      // A planetary source needs more than a URL: the box or the rows it
      // asks for, how many rows came back, the datum to take off and the
      // body's own height range. Worked out here, on the page, and posted
      // with the job, because the worker is a separate realm in the hosted
      // builds and would read Earth if it asked for itself. Null for every
      // Earth provider. See TileSource.jobFor and tiles/planetary.js.
      const extra = this.source.jobFor?.(entry.tile, GRID) ?? null;
      const id = this.nextId++;
      entry.state = STATE_PENDING;
      this.jobs.set(id, entry);
      this.active++;
      if (entry.later) this.photosThen = this.photos?.sent ?? 0;
      // Which one, and no more: the squares the ground keeps know the one above them
      // and the four below (geo/square.js), and whatever is posted is copied with all
      // it hangs on to. Every tile of heights took the whole map along, which on a
      // slow laptop was up to ninety milliseconds of a frame.
      const { z, x, y } = entry.tile;
      this.worker.postMessage({
        kind: 'elevation',
        channel: 'elevation',
        id,
        tile: { z, x, y },
        url,
        decode: this.source.decode,
        size: GRID,
        ...extra,
      });
    }
  }

  /** Whether photographs of what you see are on their way. */
  photosComing() {
    const { photos } = this;
    return photos !== null && photos.wanting > 0 && performance.now() - photos.cameAt < PHOTOS_SILENT_MS;
  }

  /**
   * A tile finished, so deal with it and then fill the slot it freed.
   *
   * The same starvation the imagery queue had, in the same shape: `pump` ran
   * from one place — `ensureAround`, off the terrain's walk, once a frame —
   * and a completing request freed its slot without refilling it. Measured in
   * flight: a mean of 0.25 requests in the air against a cap of four, six per
   * cent of its own allowance, while the queue averaged ten tiles and peaked
   * at seventy-four.
   *
   * It matters more here than for imagery. Until a square's DEM tile arrives
   * the ground under it reads as sea level, and when it lands the surface walks
   * to its real height over a third of a second — which is what B1, B2 and B4
   * are all about. Slower elevation is not a blurrier picture, it is longer
   * spent standing on ground that is not there yet.
   */
  onMessage(msg) {
    this.receive(msg);
    this.pump();
  }

  receive(msg) {
    if (!msg || msg.channel !== 'elevation' || msg.id === undefined) return;
    const entry = this.jobs.get(msg.id);
    if (!entry) return;
    this.jobs.delete(msg.id);
    this.active = Math.max(0, this.active - 1);

    if (!msg.ok || !msg.heights) {
      entry.state = STATE_FAILED;
      // A fault — a 502, a dropped connection, an export that came back as an
      // error page — is the moment, not the ground, and is asked again soon,
      // on the same four seconds the imagery queue gives one. A refusal waits
      // the full twenty. Trek's elevation servers are the ones that do this:
      // measured, one export in a few hundred answered with an HTML error that
      // was gone on the next request.
      entry.retryAt = performance.now() + (msg.transient ? 4000 : 20000);
      const hadHope = !this.givenUp;
      this.failed++;
      // Crossing into "given up" changes what every sample returns, so the
      // terrain has to be told its meshes are stale.
      if (hadHope && this.givenUp) this.version = (this.version ?? 0) + 1;
      return;
    }
    entry.heights = msg.heights;
    entry.state = STATE_READY;
    this.loaded++;
    this.ready = true;
    this.version = (this.version ?? 0) + 1;
    // Unless the source was changed while it was on its way: nobody will read it then.
    if (this.tiles.get(entry.key) === entry) this.settleIn(entry);
  }

  /** A tile's heights are in: what they span, for those above it to know, and where they are. */
  settleIn(entry) {
    const { heights, tile } = entry;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < heights.length; i++) {
      const h = heights[i];
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    entry.lo = lo;
    entry.hi = hi;
    let { x, y } = tile;
    for (let z = tile.z - 1; z >= 0; z--) {
      x >>= 1;
      y >>= 1;
      const id = tileNumber(z, x, y);
      const has = this.finer[z].get(id);
      if (has) {
        has.count++;
        if (lo < has.lo) has.lo = lo;
        if (hi > has.hi) has.hi = hi;
      } else this.finer[z].set(id, { count: 1, lo, hi });
    }
    this.noteChange(tile);
  }

  /** A tile that had its heights has gone. */
  moveOut(entry) {
    let { x, y } = entry.tile;
    for (let z = entry.tile.z - 1; z >= 0; z--) {
      x >>= 1;
      y >>= 1;
      const id = tileNumber(z, x, y);
      const has = this.finer[z].get(id);
      if (has && --has.count <= 0) this.finer[z].delete(id);
    }
    this.noteChange(entry.tile);
  }

  /**
   * What the heights say has changed, in and round about this tile.
   *
   * Round about it as well: the tiles beside it fade into coarser heights along
   * a side with no neighbour, and it is their neighbour. See sampleFrom.
   *
   * @param {{z: number, x: number, y: number} | null} tile null for everywhere
   */
  noteChange(tile) {
    this.changes++;
    const patch = { z: 0, x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };
    if (tile) {
      patch.z = tile.z;
      const n = POW2[tile.z];
      patch.x0 = (tile.x - EDGE_BAND) / n;
      patch.x1 = (tile.x + 1 + EDGE_BAND) / n;
      patch.y0 = (tile.y - EDGE_BAND) / n;
      patch.y1 = (tile.y + 1 + EDGE_BAND) / n;
      // Over the date line: what is past one edge of the map is at the other.
      if (patch.x0 < 0 || patch.x1 > 1) {
        patch.x0 = -Infinity;
        patch.x1 = Infinity;
      }
    }
    this.patches[this.changes % PATCHES] = patch;
  }

  /**
   * Whether what the heights say in this square may have changed since.
   *
   * @param {number} since what `changes` was when it was last looked at
   * @param {number} [topZoom] for an answer read with sampleCoarse: nothing finer has a say in it
   */
  changedSince(since, x0, y0, x1, y1, topZoom = Infinity) {
    if (since === this.changes) return false;
    if (!(this.changes - since < PATCHES)) return true;
    for (let i = since + 1; i <= this.changes; i++) {
      const p = this.patches[i % PATCHES];
      if (p.z > topZoom) continue;
      if (p.x1 >= x0 && p.x0 <= x1 && p.y1 >= y0 && p.y0 <= y1) return true;
    }
    return false;
  }

  /** The finest zoom there are heights of in a square: at its middle, or just inside a corner. */
  zoomIn({ z, x, y }) {
    if (this.flat) return this.maxZoom;
    let best = this.coverOf(z, x, y)?.tile.z ?? -1;
    if (z >= this.maxZoom || !this.finer[z].has(tileNumber(z, x, y))) return best;
    const n = POW2[z];
    for (const [u, v] of LOOKS) best = Math.max(best, this.zoomAt((x + u) / n, (y + v) / n));
    return best;
  }

  /** The finest tile with heights that covers the whole of this square, or null. */
  coverOf(z, tx, ty) {
    if (z > this.maxZoom) {
      const up = z - this.maxZoom;
      z -= up;
      tx >>= up;
      ty >>= up;
    }
    for (; z >= 3; z--, tx >>= 1, ty >>= 1) {
      const entry = this.entryAt(z, tx, ty);
      if (entry && entry.state === STATE_READY) return entry;
    }
    return null;
  }

  /**
   * The lowest and the highest any height in this square can be, or null where
   * nothing is known of it: wide of the mark by as much as its tiles are bigger
   * than it is, and never short of it.
   */
  rangeOf(z, tx, ty, out) {
    out.lo = 0;
    out.hi = 0;
    if (this.flat) return out;
    let entry = this.coverOf(z, tx, ty);
    if (!entry) return null;
    out.lo = entry.lo;
    out.hi = entry.hi;
    const under = z < this.maxZoom ? this.finer[z].get(tileNumber(z, tx, ty)) : null;
    if (under) {
      if (under.lo < out.lo) out.lo = under.lo;
      if (under.hi > out.hi) out.hi = under.hi;
    }
    // And whatever it fades into where it has no neighbour, and that in turn.
    while (entry.tile.z > 3 && !this.surrounded(entry.tile)) {
      const { z: ez, x, y } = entry.tile;
      entry = this.coverOf(ez - 1, x >> 1, y >> 1);
      if (!entry) break;
      if (entry.lo < out.lo) out.lo = entry.lo;
      if (entry.hi > out.hi) out.hi = entry.hi;
    }
    return out;
  }

  surrounded({ z, x, y }) {
    return this.readyAt(z, x - 1, y) && this.readyAt(z, x + 1, y) && this.readyAt(z, x, y - 1) && this.readyAt(z, x, y + 1);
  }

  /**
   * Every height of a square's mesh at once: `across` by `across` of them, a
   * step apart, from its corner at (x, y) of n: the same as sampleNorm gives for
   * each, to the last bit, for a tenth of the time.
   *
   * What takes the time is not the sum but finding out, for each of a thousand
   * points, which tile it is in and whether that has a neighbour. Nearly always
   * the answer is one tile for the whole square, so it is asked once; and where
   * there are finer tiles under part of it, once for each quarter of it.
   */
  sampleSquare(tile, across, out) {
    const n = POW2[tile.z];
    const step = 1 / n / (across - 1);
    const xs = (this._xs ??= new Float64Array(256));
    const ys = (this._ys ??= new Float64Array(256));
    const nx0 = tile.x / n;
    const ny0 = tile.y / n;
    for (let i = 0; i < across; i++) {
      const nx = nx0 + i * step;
      xs[i] = nx - Math.floor(nx);
      ys[i] = clamp(ny0 + i * step, 0, 0.999999);
    }
    // The last of them each way are the first of the squares next door.
    const last = across - 1;
    for (let i = 0; i < across; i++) {
      out[i * across + last] = this.sampleFrom(this.maxZoom, xs[last], ys[i]);
      out[last * across + i] = this.sampleFrom(this.maxZoom, xs[i], ys[last]);
    }
    this.fillSquare(tile.z, tile.x, tile.y, xs, ys, 0, last, 0, last, across, out);
    return out;
  }

  /**
   * The same for one row of them, or one column: `count` heights from (nx, ny),
   * a step apart, along x or along y, all but the last in one square of zoom z.
   */
  sampleLine(z, nx, ny, step, alongX, count, out) {
    const n = POW2[z];
    const xs = (this._xs ??= new Float64Array(256));
    const ys = (this._ys ??= new Float64Array(256));
    for (let i = 0; i < count; i++) {
      const x = nx + (alongX ? step * i : 0);
      xs[i] = x - Math.floor(x);
      ys[i] = clamp(ny + (alongX ? 0 : step * i), 0, 0.999999);
    }
    const last = count - 1;
    const tx = Math.floor(xs[0] * n);
    const ty = Math.floor(ys[0] * n);
    const inOne = ny >= 0 && ny < 1 && Math.floor(xs[last - 1] * n) === tx && Math.floor(ys[last - 1] * n) === ty;
    for (let i = inOne ? last : 0; i < count; i++) out[i] = this.sampleFrom(this.maxZoom, xs[i], ys[i]);
    if (inOne) this.fillSquare(z, tx, ty, xs, ys, 0, alongX ? last : 1, 0, alongX ? 1 : last, alongX ? count : 1, out);
    return out;
  }

  fillSquare(z, tx, ty, xs, ys, gx0, gx1, gy0, gy1, across, out) {
    if (gx0 >= gx1 || gy0 >= gy1) return;
    if (z < this.maxZoom && this.finer[z].get(tileNumber(z, tx, ty))) {
      // Quarter by quarter, each point going to the quarter that sampleFrom would find it in.
      const n = POW2[z + 1];
      let midX = gx0;
      while (midX < gx1 && Math.floor(xs[midX] * n) <= tx * 2) midX++;
      let midY = gy0;
      while (midY < gy1 && Math.floor(ys[midY] * n) <= ty * 2) midY++;
      this.fillSquare(z + 1, tx * 2, ty * 2, xs, ys, gx0, midX, gy0, midY, across, out);
      this.fillSquare(z + 1, tx * 2 + 1, ty * 2, xs, ys, midX, gx1, gy0, midY, across, out);
      this.fillSquare(z + 1, tx * 2, ty * 2 + 1, xs, ys, gx0, midX, midY, gy1, across, out);
      this.fillSquare(z + 1, tx * 2 + 1, ty * 2 + 1, xs, ys, midX, gx1, midY, gy1, across, out);
      return;
    }
    const entry = this.coverOf(z, tx, ty);
    if (!entry) {
      for (let gy = gy0; gy < gy1; gy++) out.fill(0, gy * across + gx0, gy * across + gx1);
      return;
    }
    entry.used = this.frame;
    const { heights } = entry;
    const { z: ez, x: ex, y: ey } = entry.tile;
    const n = POW2[ez];
    const west = this.readyAt(ez, ex - 1, ey);
    const east = this.readyAt(ez, ex + 1, ey);
    const north = this.readyAt(ez, ex, ey - 1);
    const south = this.readyAt(ez, ex, ey + 1);
    for (let gy = gy0; gy < gy1; gy++) {
      const y = ys[gy];
      const v = y * n - ey;
      // As in bilinear, with what a row has in common taken out of it.
      const fy = clamp(v * (GRID - 1), 0, GRID - 1.0001);
      const y0 = Math.floor(fy);
      const upper = y0 * GRID;
      const lower = Math.min(y0 + 1, GRID - 1) * GRID;
      const down = fy - y0;
      let row = 1;
      if (v < EDGE_BAND) {
        if (!north) row = Math.min(row, v / EDGE_BAND);
      } else if (v > 1 - EDGE_BAND) {
        if (!south) row = Math.min(row, (1 - v) / EDGE_BAND);
      }
      const base = gy * across;
      for (let gx = gx0; gx < gx1; gx++) {
        const x = xs[gx];
        const u = x * n - ex;
        const fx = clamp(u * (GRID - 1), 0, GRID - 1.0001);
        const x0 = Math.floor(fx);
        const x1 = Math.min(x0 + 1, GRID - 1);
        const right = fx - x0;
        const a = heights[upper + x0];
        const c = heights[lower + x0];
        const top = a + (heights[upper + x1] - a) * right;
        const height = top + (c + (heights[lower + x1] - c) * right - top) * down;
        if (ez === 3) {
          out[base + gx] = height;
          continue;
        }
        // As in edgeWeight.
        let w = row;
        if (u < EDGE_BAND) {
          if (!west) w = Math.min(w, u / EDGE_BAND);
        } else if (u > 1 - EDGE_BAND) {
          if (!east) w = Math.min(w, (1 - u) / EDGE_BAND);
        }
        if (w >= 1) {
          out[base + gx] = height;
          continue;
        }
        w = w <= 0 ? 0 : w * w * (3 - 2 * w);
        if (w >= 1) {
          out[base + gx] = height;
          continue;
        }
        const coarse = this.sampleFrom(ez - 1, x, y, height);
        out[base + gx] = coarse + (height - coarse) * w;
      }
    }
  }

  /** True when a real provider is selected but nothing has ever arrived. */
  get unreachable() {
    return Boolean(this.source && this.loaded === 0 && this.failed >= 6);
  }

  /**
   * Have we stopped expecting elevation to arrive?
   *
   * True with no provider at all, and true once the chosen one has failed
   * enough times to be given up on. Either way every sample from here on is
   * exactly sea level: there is no invented relief to fall back to any more,
   * and a flat plate is the honest answer to "how high is the ground" when
   * nobody has measured it for us.
   */
  get givenUp() {
    return !this.source || this.unreachable;
  }

  /**
   * Is the height field settled — either data has arrived, or we have stopped
   * waiting for it?
   *
   * False only in the gap where a real provider has been asked and has not yet
   * answered or failed enough times to be given up on. Worth telling apart
   * from the flat plate that follows, because in the gap the flatness is
   * temporary and anything that reasons about slope should hold off.
   */
  get hasRelief() {
    return this.givenUp || this.loaded > 0;
  }

  /**
   * How many height tiles to keep.
   *
   * This was a flat 320 on every machine, and the grid it has to cover is not:
   * the terrain is 25 squares across on Low and 41 on Ultra, so the area — and
   * the number of height tiles under it — is nearly three times bigger at the
   * top. On the tiers a real graphics card picks, the stated limit therefore
   * sat below what a single frame needs, which is not a cache size. It is a
   * permanent overflow with a number written next to it.
   *
   * Nothing here was measurable on the sandbox this was developed against,
   * because SwiftShader picks Low and every reading came from there.
   */
  get cacheLimit() {
    const grid = settings.preset().tileGridSize || 25;
    return Math.round(320 * (grid / 25) ** 2);
  }

  evict() {
    // Never below what this frame is actually using.
    //
    // The guard in the loop skips anything touched in the last couple of
    // frames, because the mesh is sampling it right now. At a big grid that is
    // most of the cache, so one pass could be asked to free a hundred tiles and
    // find nothing it was allowed to take — and then simply stop, leaving the
    // cache over a limit it went on reporting as if it were keeping it.
    // Measured over Gibraltar at Ultra before this: 401 held against a stated
    // 320, peaking at 511, evict() asking to free 491 across the run and
    // managing 360, with 131 it wanted gone and could not take.
    //
    // Flooring the limit at the live set says the true thing instead: what one
    // frame needs is not spare, so it is not budget either. It also makes the
    // shortfall impossible rather than rare — the excess is now only ever
    // counted against tiles the loop is allowed to drop. Same fault, and the
    // same fix, as the texture cache in A7.
    let live = 0;
    for (const entry of this.tiles.values()) {
      if (entry.state === STATE_PENDING || entry.used >= this.frame - 2) live++;
    }
    const limit = Math.max(this.cacheLimit, live);
    if (this.tiles.size <= limit) return;
    const sorted = [...this.tiles.values()].sort((a, b) => a.used - b.used);
    let excess = this.tiles.size - limit;
    for (const entry of sorted) {
      if (excess <= 0) break;
      if (entry.state === STATE_PENDING || entry.used >= this.frame - 2) continue;
      this.tiles.delete(entry.key);
      this.noteTile(entry.tile.z, entry.tile.x, entry.tile.y, null);
      if (entry.state === STATE_READY && entry.heights) this.moveOut(entry);
      excess--;
    }
  }
}
