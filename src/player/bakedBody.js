import * as THREE from '../../vendor/three/three.module.js';

/**
 * How the scanned body bends, worked out once and kept.
 *
 * Which joints every point of it follows, the cut round each shoulder and the lids that
 * close it all come out of Avatar.weighScan, and come out the same every time: it has
 * the same file to go on. But it was worked out at every start, all in one go, and
 * nothing on the screen moves in the meantime. That was the longest freeze there was on
 * arriving - half a second on a good laptop and five on a slow one - and every other
 * player who came near brought another.
 *
 * So what it makes is in a file beside the body, made by that very code
 * (tools/bake-body.mjs), to the last bit. Where there is no such file, or it is not for
 * this body, the code works it out as it always did. The self tests say when the code or
 * the body has changed and the file has not.
 *
 * What is in it, all numbers the small end first:
 *
 *   the head   HEAD numbers of four bytes, in the order wearBakedBody reads them
 *   points     what the cut added: where each is, which way it faces, its place in the
 *              picture, as floats, all of the one and then all of the next
 *   weights    for every point that follows more than one joint, how much each, as floats
 *   runs       the triangles, in pairs: which of the body's own to start from and how many
 *              in a row, or NEW and how many of the new ones
 *   triangles  the new ones, three points each, two bytes a point
 *   joints     a byte for every point - how many joints it follows, less one, in the top
 *              two bits and the first of them in the rest - and after all of those a
 *              byte for each of the others
 */
export const MAGIC = 0x59444f42;
export const VERSION = 1;
export const HEAD = 12;
export const NEW = 0xffffffff;
/** What a point is, apart from what it follows. */
export const SHAPE = [['position', 3], ['normal', 3], ['uv', 2]];

/** The file, if there is one. Null is as good an answer: it has to be worked out. */
export async function loadBakedBody(url) {
  try {
    const answer = await fetch(url);
    return answer.ok ? await answer.arrayBuffer() : null;
  } catch {
    return null;
  }
}

/** One number for a body as it is in its file: another scan, or this one exported again, has another. */
export function bodyPrint(scan) {
  let print = 0x811c9dc5;
  for (const { array } of [scan.getAttribute('position'), scan.getAttribute('uv'), scan.getIndex()]) {
    const words = array instanceof Float32Array
      ? new Uint32Array(array.buffer, array.byteOffset, array.length) : array;
    for (let i = 0; i < words.length; i += 1) {
      print = Math.imul(print ^ words[i], 0x9e3779b1);
      print ^= print >>> 15;
    }
  }
  return print >>> 0;
}

/**
 * Make a body what weighScan would have made of it.
 *
 * @param {THREE.BufferGeometry} geometry the body, turned and stood up
 * @param {ArrayBuffer | null} file
 * @param {THREE.BufferGeometry} scan the same body as it is in its own file
 * @returns {boolean} false if the file is not for this body, and then nothing has been done
 */
export function wearBakedBody(geometry, file, scan) {
  if (!file || file.byteLength < HEAD * 4) return false;
  const [magic, version, print, points, corners, more, weighed, pairs, fresh, others, firstLid] = new Uint32Array(file, 0, HEAD);
  const index = geometry.getIndex();
  if (magic !== MAGIC || version !== VERSION || index?.count !== corners) return false;
  if (SHAPE.some(([name, size]) => {
    const attr = geometry.getAttribute(name);
    return attr?.count !== points || attr.itemSize !== size || !(attr.array instanceof Float32Array)
      || attr.isInterleavedBufferAttribute;
  }) || bodyPrint(scan) !== print) return false;

  const all = points + more;
  const long = HEAD * 4 + more * 8 * 4 + weighed * 4 + pairs * 8 + fresh * 6 + all + others;
  if (file.byteLength !== long) return false;

  let at = HEAD * 4;
  const next = (Kind, count) => {
    const part = new Kind(file, at, count);
    at += part.byteLength;
    return part;
  };
  const added = SHAPE.map(([, size]) => next(Float32Array, more * size));
  const weights = next(Float32Array, weighed);
  const runs = next(Uint32Array, pairs * 2);
  const triangles = next(Uint16Array, fresh * 3);
  const first = next(Uint8Array, all);
  const rest = next(Uint8Array, others);

  SHAPE.forEach(([name, size], i) => {
    const grown = new Float32Array(all * size);
    grown.set(geometry.getAttribute(name).array);
    grown.set(added[i], points * size);
    geometry.setAttribute(name, new THREE.BufferAttribute(grown, size));
  });

  const skinIndex = new Uint16Array(all * 4);
  const skinWeight = new Float32Array(all * 4);
  for (let v = 0, w = 0, r = 0; v < all; v += 1) {
    const many = (first[v] >> 6) + 1;
    skinIndex[v * 4] = first[v] & 63;
    skinWeight[v * 4] = many > 1 ? weights[w++] : 1;
    for (let k = 1; k < many; k += 1) {
      skinIndex[v * 4 + k] = rest[r++];
      skinWeight[v * 4 + k] = weights[w++];
    }
  }
  geometry.setAttribute('skinIndex', new THREE.BufferAttribute(skinIndex, 4));
  geometry.setAttribute('skinWeight', new THREE.BufferAttribute(skinWeight, 4));

  let corner = 0;
  for (let i = 1; i < runs.length; i += 2) corner += runs[i] * 3;
  const order = new Uint32Array(corner);
  for (let i = 0, to = 0, used = 0; i < runs.length; i += 2) {
    const many = runs[i + 1] * 3;
    if (runs[i] === NEW) {
      order.set(triangles.subarray(used, used + many), to);
      used += many;
    } else order.set(index.array.subarray(runs[i] * 3, runs[i] * 3 + many), to);
    to += many;
  }
  geometry.setIndex(new THREE.BufferAttribute(order, 1));
  geometry.userData.firstLid = firstLid;
  return true;
}
