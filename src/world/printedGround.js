import { PRINTS_TO_M, trailReachM } from './snow.js';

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
 */

/** One more each time the triangles of any square are put in another order, so that no two are the same. */
let editions = 0;

export class PrintedGround {
  constructor() {
    /** The squares that are in two parts. */
    this.parted = new Set();
    /** The ground each mark near enough has any say in, as x, z, x, z, and how many of them there are. */
    this.reach = new Float64Array(0);
    this.near = 0;
    this.frame = 0;
  }

  /**
   * Once a frame, when the ground is laid out and the picture of the trail is drawn.
   *
   * @param {{terrain: object, snow: object, camera: object}} game
   */
  follow({ terrain, snow, camera }) {
    const open = snow.on && snow.shared.uTrailAt.value.w > 0.5;
    if (!open && !this.parted.size) return;
    this.frame += 1;
    if (open) {
      this.gather(snow, camera.position);
      for (const square of terrain.drawn) {
        // A stand-in is ground that has not arrived yet, a long way from what you would stand on.
        if (square.material.uniforms.uDepthPush.value !== 0 || !this.trodden(square)) continue;
        // Built again with more points in it, it has other triangles.
        if (square.parts?.whole !== square.whole) this.divide(square);
        square.parts.frame = this.frame;
        this.share(square);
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
      const far = marks[e + 1] + trailReachM(r, snow.size);
      if (Math.hypot(eye.x - (ax + bx) / 2, eye.z - (az + bz) / 2) > PRINTS_TO_M + far + (bx - ax) + (bz - az)) continue;
      const to = this.near * 4;
      this.reach[to] = ax - far;
      this.reach[to + 1] = az - far;
      this.reach[to + 2] = bx + far;
      this.reach[to + 3] = bz + far;
      this.near += 1;
    }
  }

  /** Whether any of that is in a square. */
  trodden({ mesh, size }) {
    const { reach } = this;
    const { x, z } = mesh.position;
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
      frame: 0,
    };
    this.parted.add(square);
  }

  /** Which cells are whose. Nothing goes to the graphics card unless one has changed hands. */
  share({ mesh, size, parts }) {
    const { across, cells, before, whole, order } = parts;
    const { reach } = this;
    const { x, z } = mesh.position;
    // The first and last cells either way are the curtain, which has no width and
    // goes with the cells it hangs from: a print at the edge is dug out of both.
    const cell = size / (across - 2);
    const last = across - 1;
    cells.fill(0);
    for (let n = 0; n < this.near * 4; n += 4) {
      const x0 = Math.max(0, 1 + Math.floor((reach[n] - x) / cell));
      const z0 = Math.max(0, 1 + Math.floor((reach[n + 1] - z) / cell));
      const x1 = Math.min(last, 1 + Math.floor((reach[n + 2] - x) / cell));
      const z1 = Math.min(last, 1 + Math.floor((reach[n + 3] - z) / cell));
      for (let j = z0; j <= z1; j++) for (let i = x0; i <= x1; i++) cells[j * across + i] = 1;
    }
    if (before && cells.every((is, i) => is === before[i])) return;
    parts.before = cells;
    parts.cells = before ?? new Uint8Array(cells.length);
    const some = cells.reduce((sum, is) => sum + is, 0);
    parts.ground = (cells.length - some) * 6;
    parts.prints = some * 6;
    parts.edition = ++editions;
    let ground = 0;
    let prints = parts.ground;
    for (let i = 0; i < cells.length; i++) {
      for (let k = i * 6; k < i * 6 + 6; k++) order[cells[i] ? prints++ : ground++] = whole.array[k];
    }
  }

  /** And in one again. */
  join(square) {
    square.parts = null;
    this.parted.delete(square);
  }
}
