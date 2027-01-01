import * as THREE from '../../vendor/three/three.module.js';

/**
 * Which part of the screen has clouds to draw on it, and how many coats they take.
 *
 * The clouds in the round used to be worked out and laid on over the whole of the
 * screen, in four coats: over the ground at your feet, where there are none, over
 * the sky behind a mountain, where nobody sees them, and four times over where a
 * slope has to go into a cloud by degrees, which is hardly anywhere. So the screen
 * is cut into cells and each is asked, from the heights that are drawn this frame:
 *
 * - whether any line of sight through it can get up to the clouds, this side of
 *   where they end and of the ground that is in the way. One that cannot is left out;
 * - whether anything solid can stand as far off as the clouds in it. If not the
 *   four coats come to exactly what one does, and one is laid on.
 *
 * Both are asked with something to spare, and where there is any doubt the answer
 * is four coats. What is left out could not have been seen, so it is the same picture.
 */

export const COLUMNS = 40;
export const ROWS = 24;
/** The circle round whoever is looking, cut up, each part with its own skyline. */
const SECTORS = 180;
const TURN = Math.PI * 2;
/** Further down than anybody looks: no ground in the way there. */
const NOTHING = -1e9;
const ANYTHING = 1e9;
/** A coat is laid this much nearer than the cloud is, at the most, and a bit more. See LAY_FRAG. */
const COAT_M = 250;
/** From this close under the clouds, or in them, it is four coats everywhere. */
const CLOSE_UNDER_M = 400;
/** What a height may be out by. */
const SURE_M = 2;
/** How far from an entry of the small picture what it says can get, in entries, and a bit more. */
const SPREAD = 4;

/** The short way round. */
const turned = (by) => (by > Math.PI ? by - TURN : by < -Math.PI ? by + TURN : by);

/** Where something drawn stands: a box on the level, its lowest and its highest. */
const box = { x0: 0, z0: 0, x1: 0, z1: 0, low: 0, high: 0, push: 1, whole: false };

export class CloudCells {
  constructor() {
    /** No coats, one or four, for each cell, from the bottom left. */
    this.coats = new Uint8Array(COLUMNS * ROWS).fill(4);
    /** Whether there is any part of the screen with clouds to draw on it. */
    this.some = true;
    /** For each part of the circle, as a slope: below this the ground is in the way; and above this nothing solid is as far off as a cloud. */
    this.blocked = new Float32Array(SECTORS);
    this.clear = new Float32Array(SECTORS);
    this.slope = new Float32Array((COLUMNS + 1) * (ROWS + 1));
    this.way = new Float32Array((COLUMNS + 1) * (ROWS + 1));

    const at = new Float32Array(COLUMNS * ROWS * 8);
    const index = new Uint16Array(COLUMNS * ROWS * 6);
    for (let row = 0, cell = 0; row < ROWS; row++) {
      for (let column = 0; column < COLUMNS; column++, cell++) {
        const x = (i) => ((column + i) / COLUMNS) * 2 - 1;
        const y = (i) => ((row + i) / ROWS) * 2 - 1;
        at.set([x(0), y(0), x(1), y(0), x(1), y(1), x(0), y(1)], cell * 8);
        index.set([0, 1, 2, 0, 2, 3].map((i) => cell * 4 + i), cell * 6);
      }
    }
    this.corners = new THREE.BufferAttribute(at, 2);
    this.index = new THREE.BufferAttribute(index, 1);
    /** The same number on all four corners of a cell. */
    this.each = new THREE.BufferAttribute(new Uint8Array(COLUMNS * ROWS * 4).fill(4), 1).setUsage(THREE.DynamicDrawUsage);
  }

  /** The cells as something to draw: once over for a picture, or as many times as there are coats. */
  geometry(coats = 0) {
    const geometry = coats ? new THREE.InstancedBufferGeometry() : new THREE.BufferGeometry();
    geometry.setAttribute('position', this.corners);
    geometry.setAttribute('aCoats', this.each);
    geometry.setIndex(this.index);
    if (coats) geometry.instanceCount = coats;
    // three.js would work one out to sort by, from three numbers a corner. There are two.
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 2);
    return geometry;
  }

  /** Four coats all over, as for a headset: what one eye sees is not what the other does. */
  whole() {
    this.some = true;
    this.coats.fill(4);
    this.each.array.fill(4);
    this.each.needsUpdate = true;
  }

  /**
   * @param {object} view ahead, across and up, as in clouds.js: what a place on the screen looks along
   * @param {object} sky
   *   eye: where from. floor, roof: the heights the clouds lie between, out to `far` metres.
   *   bend: how far everything drops with the distance squared. entry: how wide an
   *   entry of the small picture is, as an angle.
   * @param {Iterable<object>} squares of the ground, as they are drawn this frame
   * @param {Iterable<{x:number, y:number, z:number, r:number}>} things anything else that could get up there
   * @param {boolean} sure nothing else that is solid can be: if not it is four coats all over
   */
  sort(view, sky, squares, things, sure = true) {
    const { eye, floor, roof, far, bend, entry } = sky;
    const up = floor - eye.y;
    const under = up > 0;
    const few = sure && up > CLOSE_UNDER_M;
    this.blocked.fill(NOTHING);
    this.clear.fill(few ? NOTHING : ANYTHING);
    // Lines of sight that never get there: from under them those that are still
    // under them where they end, from over them those that go over the horizon.
    const least = under ? up / far - bend * far : NOTHING;
    const most = eye.y > roof ? -2 * Math.sqrt(bend * (eye.y - roof)) : ANYTHING;
    if (under) {
      for (const square of squares) {
        const { 12: x, 14: z } = square.mesh.matrixWorld.elements;
        const own = square.material.uniforms;
        box.x0 = x - eye.x;
        box.z0 = z - eye.z;
        box.x1 = box.x0 + square.size;
        box.z1 = box.z0 + square.size;
        box.low = square.lowest - own.uSink.value - SURE_M - eye.y;
        box.high = square.highest + SURE_M - eye.y;
        // One that stands in for others has pieces cut out of it, and is pushed back behind them.
        box.push = 2 ** own.uDepthPush.value;
        box.whole = own.uDepthPush.value === 0 && own.uCellsLo.value === 0xffffffff && own.uCellsHi.value === 0xffffffff;
        this.stand(box, up, bend, entry, few, least);
      }
      for (const { x, y, z, r } of few ? things : []) {
        box.x0 = x - r - eye.x;
        box.z0 = z - r - eye.z;
        box.x1 = box.x0 + 2 * r;
        box.z1 = box.z0 + 2 * r;
        box.high = y + r - eye.y;
        box.push = 1;
        box.whole = false;
        this.stand(box, up, bend, entry, few, least);
      }
    }
    this.look(view, entry, least, most);
    return this;
  }

  /** One box of something solid, on the skyline. */
  stand(one, up, bend, entry, few, least) {
    const { x0, z0, x1, z1, high } = one;
    const near = Math.hypot(Math.max(x0, -x1, 0), Math.max(z0, -z1, 0));
    const off = Math.hypot(Math.max(-x0, x1), Math.max(-z0, z1));
    const tall = high - bend * near * near;
    // How far up it goes, and how far off the clouds just over it are at the nearest.
    const top = tall > 0 ? tall / Math.max(near, 1) : (high - bend * off * off) / off;
    const over = top + SPREAD * entry * (1 + top * top);
    // Clouds seen over something lower than they are are further off than it is, the more so the steeper.
    const flattest = (high - bend * off * off) / off;
    const reached = few && off * one.push + COAT_M > (1.9 * up) / (over + Math.sqrt(over * over + 4 * bend * up))
      && !(flattest > 0 && high * one.push + COAT_M < (0.95 * up) / (1 + (SPREAD * entry) / flattest));
    // How far up it is solid, all the way from one side of it to the other, and not yet in them.
    let solid = NOTHING;
    if (one.whole && near > 0) {
      const past = off + COAT_M;
      solid = Math.min((one.low - bend * off * off) / off, up / past - bend * past);
    }
    const hides = solid > least;
    if (near === 0 && reached) this.clear.fill(ANYTHING);
    if (near === 0 || !(reached || hides)) return;
    // From which way round to which, out from the middle of it: never half a circle, seen from outside.
    const middle = Math.atan2(z0 + z1, x0 + x1);
    let from = 0;
    let to = 0;
    for (let i = 0; i < 4; i++) {
      const turn = turned(Math.atan2(i & 2 ? z1 : z0, i & 1 ? x1 : x0) - middle);
      if (turn < from) from = turn;
      if (turn > to) to = turn;
    }
    const first = ((middle + from) / TURN) * SECTORS;
    const last = ((middle + to) / TURN) * SECTORS;
    if (reached) {
      for (let i = Math.floor(first); i <= Math.floor(last); i++) {
        const sector = (i + 2 * SECTORS) % SECTORS;
        if (over > this.clear[sector]) this.clear[sector] = over;
      }
    }
    for (let i = Math.ceil(first); hides && i < Math.floor(last); i++) {
      const sector = (i + 2 * SECTORS) % SECTORS;
      if (solid > this.blocked[sector]) this.blocked[sector] = solid;
    }
  }

  /** And every cell against it. */
  look({ uAhead, uAcross, uUpwards }, entry, least, most) {
    const { slope, way, coats, each } = this;
    const a = uAhead.value;
    const r = uAcross.value;
    const u = uUpwards.value;
    for (let row = 0, i = 0; row <= ROWS; row++) {
      const y = (row / ROWS) * 2 - 1;
      for (let column = 0; column <= COLUMNS; column++, i++) {
        const x = (column / COLUMNS) * 2 - 1;
        const dx = a.x + r.x * x + u.x * y;
        const dz = a.z + r.z * x + u.z * y;
        slope[i] = (a.y + r.y * x + u.y * y) / Math.max(Math.hypot(dx, dz), 1e-6);
        way[i] = Math.atan2(dz, dx);
      }
    }
    let changed = false;
    this.some = false;
    for (let row = 0, cell = 0; row < ROWS; row++) {
      for (let column = 0; column < COLUMNS; column++, cell++) {
        const i = row * (COLUMNS + 1) + column;
        const kind = this.ask(i, i + 1, i + COLUMNS + 1, i + COLUMNS + 2, entry, least, most);
        if (kind) this.some = true;
        if (coats[cell] === kind) continue;
        coats[cell] = kind;
        each.array.fill(kind, cell * 4, cell * 4 + 4);
        changed = true;
      }
    }
    if (changed) each.needsUpdate = true;
  }

  /** How many coats the cell between these four corners takes. */
  ask(i, j, k, l, entry, least, most) {
    const { slope, way, blocked, clear } = this;
    let low = Math.min(slope[i], slope[j], slope[k], slope[l]);
    let high = Math.max(slope[i], slope[j], slope[k], slope[l]);
    const a = turned(way[j] - way[i]);
    const b = turned(way[k] - way[i]);
    const c = turned(way[l] - way[i]);
    const from = Math.min(0, a, b, c);
    const to = Math.max(0, a, b, c);
    const wide = to - from;
    // Straight up or straight down is in it, or next to it, and there all ways are.
    const all = wide > 1;
    // Between its corners a line across the screen goes further up than at either.
    const bulge = all ? ANYTHING : 1 / Math.cos(wide / 2);
    if (high > 0) high *= bulge;
    if (low < 0) low *= bulge;
    // And what is seen anywhere gets about in the small picture: this far up, and this far round.
    const more = SPREAD * entry * (1 + high * high);
    if (high + more < least) return 0;
    if (low - SPREAD * entry * (1 + low * low) > most) return 0;
    const side = SPREAD * entry * Math.sqrt(1 + Math.max(low * low, high * high));
    const first = all ? 0 : Math.floor(((way[i] + from - side) / TURN) * SECTORS);
    const last = all ? SECTORS - 1 : Math.floor(((way[i] + to + side) / TURN) * SECTORS);
    let hidden = true;
    let one = true;
    for (let s = first; s <= last && (hidden || one); s++) {
      const sector = (s + 2 * SECTORS) % SECTORS;
      if (high + more >= blocked[sector]) hidden = false;
      if (low <= clear[sector]) one = false;
    }
    return hidden ? 0 : one ? 1 : 4;
  }
}

/** The vertex half of a picture drawn by the cell: `vAt` runs from nought to one across the whole of it. */
export const CELLS_VERT = /* glsl */ `
  attribute float aCoats;
  varying vec2 vAt;
  void main() {
    vAt = position.xy * 0.5 + 0.5;
    gl_Position = aCoats < 0.5 ? vec4(2.0, 2.0, 2.0, 1.0) : vec4(position.xy, 0.0, 1.0);
  }
`;
