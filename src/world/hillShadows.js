import * as THREE from '../../vendor/three/three.module.js';
import { clamp, smoothstep } from '../core/math.js';
import { wrapTileX } from '../geo/mercator.js';

/**
 * The shadows mountains throw.
 *
 * With the sun low, most of what makes a landscape is what is *not* lit: the
 * valley already in shade while the wall across it is still gold. The ground
 * had none of that. Every slope was shaded by which way it faced and nothing
 * else, so a canyon floor at sunset was as bright as its rim.
 *
 * The heights that cast these are the measured ones the ground itself is built
 * from, so nothing here is made up; it is only asked, for each spot, how high
 * you would have to be standing there to see the sun. That height is worked out
 * for a whole map at once by walking across it away from the sun: the light has
 * to clear the last cell's ground, or whatever that cell's light had to clear,
 * less what a ray falls in one cell. One pass over the map, whatever the sun's
 * height and however long the shadows, and the shader has one number to read.
 *
 * What is kept is how far that height is above the ground in the same map, not
 * the height itself: the ground on screen is built from finer heights than these
 * and differs from them by a few metres everywhere, and comparing one with the
 * other would speckle every sunlit slope with shade that is not there.
 *
 * Two maps, one inside the other: a near one fine enough for the edge of a
 * shadow on the hillside in front of you, and a far one for the mountains round
 * it, which also tells the near one what is casting onto it from outside.
 *
 * It is the processor's work, a few rows a frame, and only when there is
 * something new: the sun has moved, you have, or finer heights have landed.
 * Nothing at all is done while the sun is high, when the photograph's own
 * shadows are the right ones and these are switched off.
 */

/** Cells along one side of each map. */
export const HILL_CELLS = 288;
/**
 * Metres a cell, and the zoom of height tile that is fine enough for it.
 *
 * The ground asks only for the heights of what is in view, and a mountain
 * behind you throws its shadow in front of you. So each map asks for its own as
 * well: a couple of dozen tiles for the two, against the several hundred a view
 * takes, and last in the queue behind everything you are looking at.
 */
const MAPS = [
  { cell: 240, zoom: 10 },
  { cell: 40, zoom: 12 },
];
/** Behind any priority the ground gives its own. */
const LAST = 1e7;
/** Rows of heights read in one frame. A row is some fifty microseconds. */
const ROWS_PER_FRAME = 12;
/** Lower than any ground: "nothing between here and the sun". */
const NOTHING = -12000;
/** Move the map again once you are this far from its middle, as a share of its width. */
const DRIFT = 0.08;
/** Half the sun's width, as a slope: how fast a shadow's edge softens with distance. */
const SUN_HALF_WIDTH = 0.0047;

/**
 * How high the light is over each cell, and how soft its edge.
 *
 * @param {Float32Array} heights row-major, x to the east and rows to the south
 * @param {number} cells along one side
 * @param {number} cell metres
 * @param {{x:number,y:number,z:number}} sun unit vector towards the sun
 * @param {Float32Array} light out: the height you would have to be at to see the sun
 * @param {Float32Array} reach out: metres to what is in the way
 * @param {(i:number,j:number)=>number} [outside] the light at a cell on the edge, from a wider map
 */
export function sweepLight(heights, cells, cell, sun, light, reach, outside = null) {
  const alongX = Math.abs(sun.x) >= Math.abs(sun.z);
  const major = alongX ? sun.x : sun.z;
  const minor = alongX ? sun.z : sun.x;
  const flat = Math.hypot(sun.x, sun.z);
  if (flat < 1e-4) {
    light.fill(NOTHING);
    reach.fill(0);
    return;
  }
  const step = major > 0 ? 1 : -1;
  const slant = minor / Math.abs(major);
  const run = cell * Math.hypot(1, slant);
  const fall = (run * Math.max(0, sun.y)) / flat;
  const last = cells - 1;
  for (let k = 0; k < cells; k++) {
    const a = step > 0 ? last - k : k;
    const from = a + step;
    for (let b = 0; b < cells; b++) {
      const at = alongX ? b * cells + a : a * cells + b;
      const nb = b + slant;
      if (from < 0 || from > last || nb < 0 || nb > last) {
        light[at] = outside ? outside(alongX ? a : b, alongX ? b : a) : NOTHING;
        reach[at] = cell * 4;
        continue;
      }
      const lo = Math.min(last - 1, nb | 0);
      const f = nb - lo;
      const p = alongX ? lo * cells + from : from * cells + lo;
      const q = alongX ? p + cells : p + 1;
      const ground = heights[p] * (1 - f) + heights[q] * f;
      const over = light[p] * (1 - f) + light[q] * f;
      if (over > ground) {
        light[at] = over - fall;
        reach[at] = reach[p] * (1 - f) + reach[q] * f + run;
      } else {
        light[at] = ground - fall;
        reach[at] = run;
      }
    }
  }
}

class HillMap {
  constructor({ cell, zoom }) {
    this.cell = cell;
    this.zoom = zoom;
    const n = HILL_CELLS * HILL_CELLS;
    this.heights = new Float32Array(n);
    this.reading = new Float32Array(n);
    this.light = new Float32Array(n).fill(NOTHING);
    this.reach = new Float32Array(n);
    this.texture = new THREE.DataTexture(new Uint16Array(n * 4), HILL_CELLS, HILL_CELLS, THREE.RGBAFormat, THREE.HalfFloatType);
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;
    // Nothing in the way anywhere, until something has been worked out.
    const open = THREE.DataUtils.toHalfFloat(-1000);
    const one = THREE.DataUtils.toHalfFloat(1);
    for (let i = 0; i < n * 4; i += 4) {
      this.texture.image.data[i] = open;
      this.texture.image.data[i + 1] = one;
      this.texture.image.data[i + 3] = one;
    }
    this.texture.needsUpdate = true;
    /** Corner and scale of the map in the world, for the shader: x, z, 1/span, filled or not. */
    this.at = new THREE.Vector4(0, 0, 1 / (cell * HILL_CELLS), 0);
    /** Where the map's middle is, in the whole-world coordinates a re-anchor does not move. */
    this.middle = null;
    this.row = HILL_CELLS;
    this.version = -1;
    this.sunSwept = null;
  }

  get span() {
    return this.cell * HILL_CELLS;
  }
}

export class HillShadows {
  constructor(shared) {
    this.shared = shared;
    this.maps = MAPS.map((m) => new HillMap(m));
    const [far, near] = this.maps;
    shared.uHillFar.value = far.texture;
    shared.uHillFarAt.value = far.at;
    shared.uHillNear.value = near.texture;
    shared.uHillNearAt.value = near.at;
    this.norm = { nx: 0, ny: 0 };
    this.corner = { x: 0, z: 0 };
  }

  /** Metres to one unit of whole-world coordinate, under the frame's anchor. */
  static metresPerNorm(frame) {
    return 2 * Math.PI * frame.scale;
  }

  /**
   * @param {{x:number,z:number}} camera
   * @param {{frame:any, elevation:any}} terrain
   * @param {{x:number,y:number,z:number}} sun unit vector towards the sun
   * @param {boolean} wanted whether anything will read the maps this frame
   * @param {number} [now] milliseconds, on any clock that runs while the game is paused
   */
  update(camera, terrain, sun, wanted, now = performance.now()) {
    const { frame, elevation } = terrain;
    this.now = now;
    // The maps stay where they are over the ground; the world's own origin is
    // what moves, on a re-anchor. So the corners are put back every frame.
    const metres = HillShadows.metresPerNorm(frame);
    for (const map of this.maps) {
      if (!map.shown) continue;
      frame.normToWorld(map.shown.nx, map.shown.ny, this.corner);
      const span = map.shown.size * metres;
      map.at.set(this.corner.x - span / 2, this.corner.z - span / 2, 1 / span, 1);
    }
    if (!wanted) return;

    frame.worldToNorm(camera.x, camera.z, this.norm);
    this.ask(elevation, metres);
    // One job at a time and one job a frame: read some rows, or sweep a map.
    for (const map of this.maps) {
      if (map.row < HILL_CELLS) {
        this.read(map, elevation);
        return;
      }
    }
    for (let m = 0; m < this.maps.length; m++) {
      const map = this.maps[m];
      const size = map.span / metres;
      const moved = !map.middle || Math.max(Math.abs(map.middle.nx - this.norm.nx), Math.abs(map.middle.ny - this.norm.ny)) > size * DRIFT;
      // New heights land by the hundred on arrival. Once a second and a half is
      // often enough to follow them, and a jump is followed at once.
      const fresh = map.version !== elevation.version && now - (map.readAt ?? -Infinity) > 1500;
      if (moved || fresh) {
        // Snapped to a whole cell, so the same ground is always read at the
        // same points and a shadow's edge does not crawl as the map moves.
        const step = size / HILL_CELLS;
        map.next = { nx: Math.round(this.norm.nx / step) * step, ny: Math.round(this.norm.ny / step) * step, size };
        map.row = 0;
        map.nextVersion = elevation.version;
        this.read(map, elevation);
        return;
      }
      const swept = map.sunSwept;
      if (map.stale || !swept || swept.x * sun.x + swept.y * sun.y + swept.z * sun.z < 0.999997) {
        this.sweep(map, m > 0 ? this.maps[m - 1] : null, sun, metres);
        return;
      }
    }
  }

  /** Keep the heights the maps are read from on their way, or loaded once they are. */
  ask(elevation, metres) {
    const { nx, ny } = this.norm;
    for (const { span, zoom } of this.maps) {
      const z = Math.min(zoom, elevation.maxZoom);
      const n = Math.pow(2, z);
      const half = span / metres / 2;
      const x1 = Math.floor((nx + half) * n);
      const y0 = Math.max(0, Math.floor((ny - half) * n));
      const y1 = Math.min(n - 1, Math.floor((ny + half) * n));
      for (let y = y0; y <= y1; y++) {
        for (let x = Math.floor((nx - half) * n); x <= x1; x++) {
          elevation.request({ z, x: wrapTileX(x, z), y }, LAST + Math.abs(x + 0.5 - nx * n) + Math.abs(y + 0.5 - ny * n), true);
        }
      }
    }
  }

  read(map, elevation) {
    const { nx, ny, size } = map.next;
    const step = size / HILL_CELLS;
    const end = Math.min(HILL_CELLS, map.row + ROWS_PER_FRAME);
    for (let row = map.row; row < end; row++) {
      const y = ny - size / 2 + (row + 0.5) * step;
      const base = row * HILL_CELLS;
      for (let col = 0; col < HILL_CELLS; col++) {
        const h = elevation.sampleNorm(nx - size / 2 + (col + 0.5) * step, y);
        // The sea is the sea's surface, not its bed.
        map.reading[base + col] = h > 0 ? h : 0;
      }
    }
    map.row = end;
    if (end < HILL_CELLS) return;
    const was = map.heights;
    map.heights = map.reading;
    map.reading = was;
    map.middle = map.next;
    map.version = map.nextVersion;
    map.readAt = this.now;
    map.stale = true;
  }

  sweep(map, wider, sun, metres) {
    let outside = null;
    if (wider?.shown) {
      // What is casting onto this map from beyond it, read off the wider one.
      const scale = wider.shown.size / HILL_CELLS;
      const step = map.middle.size / HILL_CELLS;
      const ox = (map.middle.nx - map.middle.size / 2 - (wider.shown.nx - wider.shown.size / 2)) / scale;
      const oy = (map.middle.ny - map.middle.size / 2 - (wider.shown.ny - wider.shown.size / 2)) / scale;
      outside = (i, j) => {
        const x = clamp(Math.round(ox + ((i + 0.5) * step) / scale - 0.5), 0, HILL_CELLS - 1);
        const y = clamp(Math.round(oy + ((j + 0.5) * step) / scale - 0.5), 0, HILL_CELLS - 1);
        return wider.light[y * HILL_CELLS + x];
      };
    }
    const cell = (map.middle.size * metres) / HILL_CELLS;
    sweepLight(map.heights, HILL_CELLS, cell, sun, map.light, map.reach, outside);
    const half = THREE.DataUtils.toHalfFloat;
    const out = map.texture.image.data;
    // The edge softens with distance, as the sun is half a degree across, and
    // is never harder than the map's own cells can say.
    const flat = Math.max(0.05, Math.hypot(sun.x, sun.z));
    const slope = Math.max(0, sun.y) / flat;
    const least = 2 + cell * slope * 0.5;
    const spread = SUN_HALF_WIDTH * (1 + slope * slope);
    for (let i = 0; i < map.light.length; i++) {
      const ground = map.heights[i];
      out[i * 4] = half(clamp(map.light[i] - ground, -1000, 9000));
      out[i * 4 + 1] = half(least + map.reach[i] * spread);
      out[i * 4 + 2] = half(ground);
    }
    map.texture.needsUpdate = true;
    map.shown = map.middle;
    map.sunSwept = { x: sun.x, y: sun.y, z: sun.z };
    map.stale = false;
    const span = map.shown.size * metres;
    map.at.z = 1 / span;
  }

  /**
   * How much of the sun reaches a point, as the shader works it out: for the
   * things that are lit on the processor, or that throw a shadow of their own.
   */
  openAt(x, y, z) {
    for (let m = this.maps.length - 1; m >= 0; m--) {
      const map = this.maps[m];
      if (!map.shown) continue;
      const i = Math.floor((x - map.at.x) * map.at.z * HILL_CELLS);
      const j = Math.floor((z - map.at.y) * map.at.z * HILL_CELLS);
      if (i < 0 || j < 0 || i >= HILL_CELLS || j >= HILL_CELLS) continue;
      const at = j * HILL_CELLS + i;
      const short = map.light[at] - Math.max(map.heights[at], y);
      return 1 - smoothstep(0, 2 * (2 + map.reach[at] * SUN_HALF_WIDTH), short);
    }
    return 1;
  }

  dispose() {
    for (const map of this.maps) map.texture.dispose();
  }
}
