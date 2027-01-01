import * as THREE from '../../vendor/three/three.module.js';

/**
 * The lumps in the flat deck of clouds, and in the shadow it throws on the ground.
 *
 * A number for every crossing of a grid, and a smooth slope from each to the
 * next. The numbers used to be worked out at every dot of the screen, sixteen of
 * them for the ground and twenty for the deck, each with a sine in it: on a
 * cloudy day that was the dearest thing in the picture, three milliseconds of it
 * on an M1. They never change, so they are thrown once and looked up. A chip
 * goes from one entry of a picture to the next by itself, in straight lines, so
 * asked for the place the smooth slope has got to it gives the smooth slope, and
 * one look does for four numbers and the sums between them.
 */

/** Crossings along one side. The grid begins again after that: the widest lumps every six hundred kilometres. */
const SIDE = 256;

let dice = null;

export function cloudDice() {
  if (dice) return dice;
  const thrown = new Uint8Array(SIDE * SIDE);
  // The same throws on every machine. (Steele and Vigna's mix of a counter, 2014, cut to 32 bits.)
  for (let i = 0; i < thrown.length; i++) {
    let v = Math.imul(i + 1, 0x9e3779b9);
    v = Math.imul(v ^ (v >>> 16), 0x21f0aaad);
    v = Math.imul(v ^ (v >>> 15), 0x735a2d97);
    thrown[i] = (v ^ (v >>> 15)) >>> 24;
  }
  dice = new THREE.DataTexture(thrown, SIDE, SIDE, THREE.RedFormat);
  dice.wrapS = dice.wrapT = THREE.RepeatWrapping;
  dice.magFilter = dice.minFilter = THREE.LinearFilter;
  dice.needsUpdate = true;
  return dice;
}

/** Needs `uCloudDice` filled from the above. From 0 to 1, a lump to every whole step of `p`. */
export const CLOUD_NOISE_GLSL = /* glsl */ `
  uniform sampler2D uCloudDice;
  float cloudNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return textureLod(uCloudDice, (i + u + 0.5) * ${(1 / SIDE).toFixed(8)}, 0.0).r;
  }
`;
