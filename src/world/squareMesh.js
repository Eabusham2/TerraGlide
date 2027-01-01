import * as THREE from '../../vendor/three/three.module.js';
import { clamp } from '../core/math.js';
import { NUMBERS } from './groundPass.js';

/**
 * The mesh of one square of the ground: a grid of points, the slope at each, and
 * a curtain round the edge of it.
 *
 * Kept apart from the walk that decides which squares there are, because this is
 * the part that is all arithmetic: some two hundred squares a second in flight,
 * a thousand points each. Everything it needs on the way is made once and used
 * again, and so is everything a square no longer wanted leaves behind.
 */

/**
 * How far along an edge to look when deciding how deep that point's skirt has
 * to be, in grid samples. A neighbour one level coarser straightens two of our
 * cells into one, two levels coarser straightens four; four either way covers
 * both with room to spare, and costs nothing where the ground is level because
 * a flat window still measures zero.
 */
const SKIRT_REACH = 4;

/** The most points across a square there can be. See Terrain.gridSize. */
const MOST = 65;

/** The heights a mesh is made from, on the way to it. */
export const work = {
  /** As the height field has them, sea floor and all. */
  raw: new Float64Array(MOST * MOST),
  /** The surface: never under the sea. */
  heights: new Float32Array(MOST * MOST),
  /** The row of ground just past each edge. */
  above: new Float32Array(MOST),
  below: new Float32Array(MOST),
  before: new Float32Array(MOST),
  after: new Float32Array(MOST),
};
const line = new Float32Array(MOST);
const drops = Array.from({ length: 4 }, () => new Float32Array(MOST));

/** What every square with as many points across has in common, by how many that is. */
const common = new Map();

function commonTo(grid) {
  let has = common.get(grid);
  if (has) return has;
  const verts = grid + 2; // one skirt ring on each side
  const uvs = new Float32Array(verts * verts * 2);
  const skirts = new Float32Array(verts * verts);
  for (let vy = 0; vy < verts; vy++) {
    for (let vx = 0; vx < verts; vx++) {
      const v = vy * verts + vx;
      uvs[v * 2] = clamp(vx - 1, 0, grid - 1) / (grid - 1);
      uvs[v * 2 + 1] = clamp(vy - 1, 0, grid - 1) / (grid - 1);
      skirts[v] = vy === 0 || vy === verts - 1 || vx === 0 || vx === verts - 1 ? 1 : 0;
    }
  }
  has = { uvs, skirts, index: buildIndices(verts), spares: [] };
  common.set(grid, has);
  return has;
}

function buildIndices(verts) {
  const quads = (verts - 1) * (verts - 1);
  const array = quads * 6 > 65535 ? new Uint32Array(quads * 6) : new Uint16Array(quads * 6);
  let o = 0;
  for (let y = 0; y < verts - 1; y++) {
    for (let x = 0; x < verts - 1; x++) {
      const a = y * verts + x;
      const b = a + 1;
      const c = a + verts;
      const d = c + 1;
      array[o++] = a;
      array[o++] = c;
      array[o++] = b;
      array[o++] = b;
      array[o++] = c;
      array[o++] = d;
    }
  }
  return new THREE.BufferAttribute(array, 1);
}

/** How many squares' worth of arrays are kept for the next ones, for each number of points across. */
const SPARES = 96;

/**
 * Give a square the arrays for its mesh: those of one that has gone, or new.
 *
 * All that is a square's own is one block, position, normal, bed and prevY one
 * after another, so that it goes to the graphics card in one piece.
 */
export function outfit(node, grid) {
  const { uvs, skirts, index, spares } = commonTo(grid);
  node.grid = grid;
  node.whole = index;
  const spare = spares.pop();
  if (spare) {
    node.block = spare.block;
    node.geometry = spare.geometry;
    return;
  }
  const count = (grid + 2) ** 2;
  const block = new Float32Array(count * NUMBERS);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(block.subarray(0, count * 3), 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(block.subarray(count * 3, count * 6), 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setAttribute('bed', new THREE.BufferAttribute(block.subarray(count * 6, count * 7), 1));
  geometry.setAttribute('skirt', new THREE.BufferAttribute(skirts, 1));
  geometry.setAttribute('prevY', new THREE.BufferAttribute(block.subarray(count * 7), 1));
  geometry.setIndex(index);
  geometry.boundingSphere = new THREE.Sphere();
  node.block = block;
  node.geometry = geometry;
}

/** And take them back, if nothing else can be holding on to them. */
export function strip(node) {
  const { geometry, block, grid } = node;
  node.geometry = null;
  node.block = null;
  if (!geometry) return;
  geometry.dispose();
  const has = common.get(grid);
  if (block && has && geometry.index === has.index && has.spares.length < SPARES) has.spares.push({ block, geometry });
}

/**
 * How deep the curtain hangs from each point along one edge, and how far the
 * furthest of them is about to walk.
 *
 * The skirt only has to be as deep as the crack it hides, and the crack is
 * bounded by how much this tile's surface can differ from a neighbour at
 * another level of detail *along the edge the two of them share* — which is
 * that edge's own relief, since both sample the same profile and the
 * coarser one only straightens it.
 *
 * Sizing every edge by the whole tile's relief, or giving each one a metre
 * of curtain "just in case", hangs a wall off the flat sea. Seen almost
 * edge-on from a thousand metres up those walls are exactly the dotted grid
 * that used to lie over the water — 211 stray dark pixels in a patch of
 * open sea with them, 15 without. A level edge has no crack to hide, so it
 * gets no curtain. The depth is worked out separately for every point along
 * every edge rather than once per tile, so the seaward half of a coastal
 * tile's edge is bare while the half that runs up the headland keeps its
 * full curtain. Over the Alps every point has relief around it, so the
 * skirt there is the same depth it always was.
 *
 * And as deep as the height this rebuild is about to walk through.
 *
 * A rebuilt square is drawn at its *old* height and walks to the new one
 * over a third of a second — see uMorph. For that third of a second it
 * disagrees with every neighbour that is not walking with it, by however
 * far it is about to move, and the gap between them is a crack you look
 * straight through. Sizing the skirt from the edge's own relief cannot
 * cover that: how far the ground moved when finer elevation landed has
 * nothing to do with how rough the ground is. A flat plateau gaining ten
 * metres gets no curtain at all under the old rule, and ten metres is
 * exactly what you then see through.
 *
 * Measured over the Black Forest at twenty-five metres on the lowest tier:
 * 243 of 273 drawn squares were mid-walk in the same frame with the worst
 * at nought — every one of them drawn at a height its neighbours had
 * already left. That is "some tiles up some down" and "the ground moves up
 * and down in sections", and this is the curtain for it.
 *
 * Taken along the real edge row rather than the skirt row, whose old height
 * already carries the old curtain.
 *
 * It is *not* baked into the skirt's depth, which is what the first attempt
 * did and it was worse than the crack: the walk lasts a third of a second
 * and the geometry lasts until the next rebuild, so a square that moved a
 * hundred metres wore a hundred-metre curtain for as long as it stood
 * there. From above that is a wall of striped green standing out of the
 * hillside — visible in the very screenshot taken to check the fix. The
 * depth goes to the shader as a uniform instead, and hangs only while the
 * walk is actually happening. See uWalk.
 *
 * @returns {number} the furthest any point of the edge is about to move
 */
function edgeDrop(out, grid, cap, from, by, prevY, prevFrom, prevBy) {
  const { heights } = work;
  let walked = 0;
  for (let i = 0; i < grid; i++) {
    line[i] = heights[from + i * by];
    if (!prevY) continue;
    const walk = Math.abs(prevY[prevFrom + i * prevBy] - line[i]);
    if (walk > walked) walked = walk;
  }
  for (let i = 0; i < grid; i++) {
    let lo = Infinity;
    let hi = -Infinity;
    const to = Math.min(grid - 1, i + SKIRT_REACH);
    for (let j = Math.max(0, i - SKIRT_REACH); j <= to; j++) {
      if (line[j] < lo) lo = line[j];
      if (line[j] > hi) hi = line[j];
    }
    out[i] = clamp((hi - lo) * 0.6, 0, cap);
  }
  return walked;
}

/**
 * Make the mesh out of the heights in `work`.
 *
 * @param {boolean} fresh nothing stood here before, so there is nothing to walk from
 * @returns {number} the furthest any edge of it is about to move, for the curtain that covers the walk
 */
export function shape(node, size, fresh) {
  const { grid } = node;
  const { attributes } = node.geometry;
  const positions = attributes.position.array;
  const normals = attributes.normal.array;
  const beds = attributes.bed.array;
  const prevY = attributes.prevY.array;
  const { raw, heights, above, below, before, after } = work;
  const verts = grid + 2;
  const count = verts * verts;

  // Where this tile stood before, so it can walk to where it now stands
  // rather than jumping there. Taken before anything overwrites the array,
  // which is the same array — the rebuild path reuses it. See uMorph.
  if (!fresh) for (let v = 0; v < count; v++) prevY[v] = positions[v * 3 + 1];

  /*
    The ceiling on how deep a curtain hangs was two per cent of the square, and
    on the biggest squares that is what decides the answer rather than the ground
    does. Measured flying the Himalaya at 31.11N 82.56E: two zoom-12 squares
    eight kilometres across standing 194.9 metres apart, curtain 167.5 —
    which is exactly two per cent of 8,377 — and twenty-seven metres of
    daylight between them. The relief along that edge is several hundred
    metres and the rule already knows it; the ceiling was throwing the answer
    away.

    Five per cent instead. It changes nothing on ordinary ground, where the
    edge's own relief is far below either figure and is what sets the depth —
    a 262-metre square's ceiling moves from 12 metres to 13 — and on the
    handful of squares where the ground really does fall hundreds of metres
    across one edge it lets the curtain be as deep as the crack it is there
    to hide.
  */
  const cap = Math.max(12, size * 0.05);
  const stood = fresh ? null : prevY;
  const end = grid - 1;
  const [top, bottom, left, right] = drops;
  const walked = Math.max(
    edgeDrop(top, grid, cap, 0, 1, stood, verts + 1, 1),
    edgeDrop(bottom, grid, cap, end * grid, 1, stood, (verts - 2) * verts + 1, 1),
    edgeDrop(left, grid, cap, 0, grid, stood, verts + 1, verts),
    edgeDrop(right, grid, cap, end, grid, stood, verts + verts - 2, verts),
  );

  const cell = size / end;
  for (let gy = 0; gy < grid; gy++) {
    let g = gy * grid;
    let v = (gy + 1) * verts + 1;
    const z = gy * cell;
    for (let gx = 0; gx < grid; gx++, g++, v++) {
      const p = v * 3;
      positions[p] = gx * cell;
      positions[p + 1] = heights[g];
      positions[p + 2] = z;
      beds[v] = raw[g];
      const nx = (gx > 0 ? heights[g - 1] : before[gy]) - (gx < end ? heights[g + 1] : after[gy]);
      const nz = (gy > 0 ? heights[g - grid] : above[gx]) - (gy < end ? heights[g + grid] : below[gx]);
      const inv = 1 / Math.sqrt(nx * nx + 4 * cell * cell + nz * nz);
      normals[p] = nx * inv;
      normals[p + 1] = 2 * cell * inv;
      normals[p + 2] = nz * inv;
    }
  }

  // The curtain: each point of it is the point of the edge it hangs from, let down.
  let deepest = Infinity;
  const hang = (vx, vy, drop) => {
    const v = vy * verts + vx;
    const from = clamp(vy, 1, verts - 2) * verts + clamp(vx, 1, verts - 2);
    const y = positions[from * 3 + 1] - drop;
    if (y < deepest) deepest = y;
    positions[v * 3] = positions[from * 3];
    positions[v * 3 + 1] = y;
    positions[v * 3 + 2] = positions[from * 3 + 2];
    normals[v * 3] = normals[from * 3];
    normals[v * 3 + 1] = normals[from * 3 + 1];
    normals[v * 3 + 2] = normals[from * 3 + 2];
    beds[v] = beds[from];
  };
  for (let i = 0; i < grid; i++) {
    hang(i + 1, 0, top[i]);
    hang(i + 1, verts - 1, bottom[i]);
    hang(0, i + 1, left[i]);
    hang(verts - 1, i + 1, right[i]);
  }
  hang(0, 0, Math.max(top[0], left[0]));
  hang(verts - 1, 0, Math.max(top[end], right[0]));
  hang(0, verts - 1, Math.max(bottom[0], left[end]));
  hang(verts - 1, verts - 1, Math.max(bottom[end], right[end]));
  node.hem = deepest;

  // A tile with no history has nowhere to walk from, so it starts where it
  // is. Only a *rebuild* animates.
  if (fresh) stand(node);
  attributes.position.needsUpdate = true;
  attributes.normal.needsUpdate = true;
  attributes.bed.needsUpdate = true;
  attributes.prevY.needsUpdate = true;
  return walked;
}

/** Have a square stand where it is now, with nowhere to walk from. */
export function stand(node) {
  const { position, prevY } = node.geometry.attributes;
  for (let v = 0; v < prevY.array.length; v++) prevY.array[v] = position.array[v * 3 + 1];
}

/** How far any point of a square has to go from where it stood, and the lowest and highest of where that was. */
export function walkOf(node, out) {
  const position = node.geometry.attributes.position.array;
  const prevY = node.geometry.attributes.prevY.array;
  out.moved = 0;
  out.lo = Infinity;
  out.hi = -Infinity;
  for (let v = 0; v < prevY.length; v++) {
    const was = prevY[v];
    const far = Math.abs(was - position[v * 3 + 1]);
    if (far > out.moved) out.moved = far;
    if (was < out.lo) out.lo = was;
    if (was > out.hi) out.hi = was;
  }
  return out;
}

/**
 * How high a square's surface is drawn at a point of it, on its way from where
 * it stood to where it stands if it is walking. The triangle the point is in,
 * read as the graphics card reads it.
 *
 * @param {number} u how far across the square from the west, 0 to 1
 * @param {number} v and from the north
 */
export function surfaceAt(node, u, v, morph) {
  const { grid } = node;
  const position = node.geometry.attributes.position.array;
  const prevY = node.geometry.attributes.prevY.array;
  const verts = grid + 2;
  const x = clamp(u, 0, 1) * (grid - 1);
  const z = clamp(v, 0, 1) * (grid - 1);
  const gx = Math.min(grid - 2, Math.floor(x));
  const gz = Math.min(grid - 2, Math.floor(z));
  const right = x - gx;
  const down = z - gz;
  const a = (gz + 1) * verts + gx + 1;
  const y = (at) => prevY[at] + (position[at * 3 + 1] - prevY[at]) * morph;
  // Two triangles to a cell, met along the line from its north-east corner to its south-west: see buildIndices.
  if (right + down <= 1) {
    const here = y(a);
    return here + (y(a + 1) - here) * right + (y(a + verts) - here) * down;
  }
  const far = y(a + verts + 1);
  return far + (y(a + verts) - far) * (1 - right) + (y(a + 1) - far) * (1 - down);
}
