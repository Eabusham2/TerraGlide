import * as THREE from '../../vendor/three/three.module.js';
import { clamp } from '../core/math.js';
import { PRINTS_TO_M, roomFor, trailReachM } from './snow.js';

/**
 * Which of the ground has footprints in it.
 *
 * What a shader could do costs time at every spot it draws, whether it does it
 * there or not. Looking down into a footprint takes thirty-odd reads of the
 * picture of the trail, and timed on an M1, a ground shader that merely had that
 * in it took ten milliseconds of a frame more with one pair of prints on the
 * screen, and six in Tuscany, where there was no snow at all.
 *
 * So the ground's shaders have nothing about prints in them, and there is one more
 * that has (SNOW_TRAIL). Of a square that somebody has walked on, the few cells of
 * its mesh round the prints are drawn by that one and the rest like any other
 * ground. Every cell is drawn once, by one or the other, and outside the reach of a
 * print the two give the same answer, so there is no seam to get wrong.
 *
 * Which cells those are is worked out here, and left on the square as its `parts`.
 * groundPass.js draws them.
 *
 * And whether any of them can be seen. You leave your prints behind you, and with your
 * eyes ahead there is none in front of them nor at your feet. The picture of the trail is
 * four million dots to be painted again with every step, two and a half milliseconds of a
 * sprint on that M1, and it is painted when there is somebody to see it.
 */

/** How far past the edge of the view something is still taken to be in it, and the most that snow is heaped up round a print, metres. */
const SURE_M = 0.1;
const HEAPED_M = 0.03;
const view = new THREE.Frustum();
const sight = new THREE.Matrix4();
/** How low and how high each corner is of what is looked for. */
const low = new Float64Array(4);
const high = new Float64Array(4);
let asked = 0;

/** Whether all of that is past one of the six planes that a view ends at. The one that turned the last away is asked first. */
function outOfView(x0, z0, x1, z1) {
  for (let n = 0; n < 6; n++) {
    const which = (asked + n) % 6;
    const { normal, constant } = view.planes[which];
    let most = -Infinity;
    for (let k = 0; k < 4; k++) {
      most = Math.max(most, normal.x * (k & 1 ? x1 : x0) + normal.y * (normal.y > 0 ? high[k] : low[k]) + normal.z * (k & 2 ? z1 : z0));
    }
    if (most + constant >= -SURE_M) continue;
    asked = which;
    return true;
  }
  return false;
}

/** One more each time the triangles of any square are put in another order, so that no two are the same. */
let editions = 0;

export class PrintedGround {
  constructor() {
    /** The squares that are in two parts. */
    this.parted = new Set();
    /** The ground each mark near enough has any say in, as x, z, x, z, and how many of them there are. */
    this.reach = new Float64Array(0);
    this.near = 0;
    /** And all of them together: most squares are nowhere near that, and are not asked about each. */
    this.around = new Float64Array(4);
    this.frame = 0;
    /** Whether any of it is in view. */
    this.seen = false;
  }

  /**
   * Once a frame, when the ground is laid out and it is known where the middle of the
   * picture of the trail is.
   *
   * @param {{terrain: object, snow: object, camera: object, renderer?: object}} game
   */
  follow({ terrain, snow, camera, renderer }) {
    this.seen = false;
    const open = snow.on && snow.shared.uTrailAt.value.w > 0.5;
    if (!open && !this.parted.size) return;
    this.frame += 1;
    if (open) {
      this.gather(snow, camera.position);
      // A headset has an eye on either side of this one, and is turned between here and there.
      const all = Boolean(renderer?.xr.isPresenting);
      view.setFromProjectionMatrix(sight.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      for (const square of terrain.drawn) {
        // A stand-in is ground that has not arrived yet, a long way from what you would stand on.
        if (square.material.uniforms.uDepthPush.value !== 0 || !this.trodden(square)) continue;
        // Built again with more points in it, it has other triangles.
        if (square.parts?.whole !== square.whole) this.divide(square);
        square.parts.frame = this.frame;
        this.share(square);
        square.parts.seen = all || this.inView(square, snow);
        this.seen ||= square.parts.seen;
      }
    }
    for (const square of this.parted) if (square.parts.frame !== this.frame) this.join(square);
  }

  /** How much ground each print has any say in, for those near enough to be looked into. */
  gather(snow, eye) {
    const { ends, marks, slides, size } = snow.trail;
    const { x: midX, y: midZ } = snow.shared.uTrailAt.value;
    if (this.reach.length < size * 4) this.reach = new Float64Array(size * 4);
    this.near = 0;
    const { around } = this;
    around[0] = around[1] = Infinity;
    around[2] = around[3] = -Infinity;
    for (let i = 0; i < size; i++) {
      const old = snow.trail.age(i, snow.clock);
      if (old >= 1) continue;
      const e = i * 4;
      const dx = slides[i * 2] * old;
      const dz = slides[i * 2 + 1] * old;
      const ax = Math.min(ends[e], ends[e + 2]) + dx;
      const bx = Math.max(ends[e], ends[e + 2]) + dx;
      const az = Math.min(ends[e + 1], ends[e + 3]) + dz;
      const bz = Math.max(ends[e + 1], ends[e + 3]) + dz;
      const r = Math.hypot(Math.max(Math.abs(ax - midX), Math.abs(bx - midX)), Math.max(Math.abs(az - midZ), Math.abs(bz - midZ)));
      const far = marks[e + 1] + trailReachM(r, snow.size, roomFor(marks[e], old, marks[e + 3] < 0.5));
      if (Math.hypot(eye.x - (ax + bx) / 2, eye.z - (az + bz) / 2) > PRINTS_TO_M + far + (bx - ax) + (bz - az)) continue;
      const to = this.near * 4;
      this.reach[to] = ax - far;
      this.reach[to + 1] = az - far;
      this.reach[to + 2] = bx + far;
      this.reach[to + 3] = bz + far;
      this.near += 1;
      if (ax - far < around[0]) around[0] = ax - far;
      if (az - far < around[1]) around[1] = az - far;
      if (bx + far > around[2]) around[2] = bx + far;
      if (bz + far > around[3]) around[3] = bz + far;
    }
  }

  /** Whether any of that is in a square. */
  trodden({ mesh, size }) {
    const { reach, around } = this;
    const { x, z } = mesh.position;
    if (around[2] <= x || around[0] >= x + size || around[3] <= z || around[1] >= z + size) return false;
    for (let i = 0; i < this.near * 4; i += 4) {
      if (reach[i + 2] > x && reach[i] < x + size && reach[i + 3] > z && reach[i + 1] < z + size) return true;
    }
    return false;
  }

  /** A square in two parts: the same mesh, with its triangles in an order of its own. */
  divide(square) {
    const { whole } = square;
    // One more than there are points across, for the curtain all round it. See squareMesh.js.
    const across = square.grid + 1;
    square.parts = {
      whole,
      /** First the ground's and then those with prints in them, how many numbers long each is, and which order this is. */
      order: new whole.array.constructor(whole.array.length),
      ground: 0,
      prints: 0,
      edition: 0,
      across,
      cells: new Uint8Array(across * across),
      before: null,
      /** The numbers of those with prints in them, how much of each that is, as x, z, x, z, and whether any is in view. */
      dug: [],
      some: new Float32Array(across * across * 4),
      seen: false,
      frame: 0,
    };
    this.parted.add(square);
  }

  /** Which cells are whose. Nothing goes to the graphics card unless one has changed hands. */
  share({ mesh, size, parts }) {
    const { across, cells, before, whole, order, some } = parts;
    const { reach } = this;
    const { x, z } = mesh.position;
    // The first and last cells either way are the curtain, which has no width and
    // goes with the cells it hangs from: a print at the edge is dug out of both.
    const cell = size / (across - 2);
    const last = across - 1;
    cells.fill(0);
    for (let n = 0; n < this.near * 4; n += 4) {
      const ax = reach[n] - x;
      const az = reach[n + 1] - z;
      const bx = reach[n + 2] - x;
      const bz = reach[n + 3] - z;
      const x0 = Math.max(0, 1 + Math.floor(ax / cell));
      const z0 = Math.max(0, 1 + Math.floor(az / cell));
      const x1 = Math.min(last, 1 + Math.floor(bx / cell));
      const z1 = Math.min(last, 1 + Math.floor(bz / cell));
      for (let j = z0; j <= z1; j++) {
        for (let i = x0; i <= x1; i++) {
          const at = j * across + i;
          const first = !cells[at];
          cells[at] = 1;
          some[at * 4] = first ? ax : Math.min(some[at * 4], ax);
          some[at * 4 + 1] = first ? az : Math.min(some[at * 4 + 1], az);
          some[at * 4 + 2] = first ? bx : Math.max(some[at * 4 + 2], bx);
          some[at * 4 + 3] = first ? bz : Math.max(some[at * 4 + 3], bz);
        }
      }
    }
    if (before && cells.every((is, i) => is === before[i])) return;
    parts.before = cells;
    parts.cells = before ?? new Uint8Array(cells.length);
    parts.dug.length = 0;
    cells.forEach((is, i) => { if (is) parts.dug.push(i); });
    parts.prints = parts.dug.length * 6;
    parts.ground = cells.length * 6 - parts.prints;
    parts.edition = ++editions;
    let ground = 0;
    let prints = parts.ground;
    for (let i = 0; i < cells.length; i++) {
      for (let k = i * 6; k < i * 6 + 6; k++) order[cells[i] ? prints++ : ground++] = whole.array[k];
    }
  }

  /** Whether any of what prints have a say in can be seen from here. */
  inView({ mesh, size, block, material, parts }, snow) {
    const { across, dug, some } = parts;
    const { x, y, z } = mesh.position;
    const { uWalk, uMorph } = material.uniforms;
    const end = across - 2;
    const cell = size / end;
    const wide = across + 1;
    // See outfit() in squareMesh.js: how high each point is, and how high it was, if it is still on its way from there.
    const was = wide * wide * 7;
    for (const i of dug) {
      const column = i % across;
      const row = (i - column) / across;
      const curtain = column === 0 || row === 0 || column === across - 1 || row === across - 1;
      const left = clamp(column - 1, 0, end) * cell;
      const back = clamp(row - 1, 0, end) * cell;
      // As much of the cell as is within reach of a print.
      const x0 = clamp(some[i * 4], left, clamp(column, 0, end) * cell);
      const z0 = clamp(some[i * 4 + 1], back, clamp(row, 0, end) * cell);
      const x1 = clamp(some[i * 4 + 2], left, clamp(column, 0, end) * cell);
      const z1 = clamp(some[i * 4 + 3], back, clamp(row, 0, end) * cell);
      low.fill(Infinity);
      high.fill(-Infinity);
      const point = row * wide + column;
      for (let walk = uMorph.value < 1 ? 1 : 0; walk >= 0; walk--) {
        const [from, by] = walk ? [was, 1] : [1, 3];
        const a = block[from + point * by];
        const b = block[from + (point + 1) * by];
        const c = block[from + (point + wide) * by];
        const d = block[from + (point + wide + 1) * by];
        for (let k = 0; k < 4; k++) {
          // The cell is two triangles, and how high it is there is on the one or the other.
          const u = ((k & 1 ? x1 : x0) - left) / cell;
          const v = ((k & 2 ? z1 : z0) - back) / cell;
          const one = curtain ? Math.min(a, b, c, d) - uWalk.value : a + (b - a) * u + (c - a) * v;
          const other = curtain ? Math.max(a, b, c, d) : d + (c - d) * (1 - u) + (b - d) * (1 - v);
          low[k] = Math.min(low[k], y + Math.min(one, other));
          high[k] = Math.max(high[k], y + Math.max(one, other));
        }
      }
      for (let k = 0; k < 4; k++) high[k] += snow.depthAt(high[k]) + HEAPED_M;
      if (!outOfView(x + x0, z + z0, x + x1, z + z1)) return true;
    }
    return false;
  }

  /** And in one again. */
  join(square) {
    square.parts = null;
    this.parted.delete(square);
  }
}
