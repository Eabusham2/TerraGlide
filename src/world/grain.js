import * as THREE from '../../vendor/three/three.module.js';

/**
 * A patch of grain thirty-two dots square, for spreading something out over the
 * dots of the screen without a pattern to it.
 *
 * Every shade comes up equally often, and dots of nearly the same shade are kept
 * as far from each other as they will go, which is what the grain of a film looks
 * like: even, with no lumps in it and no lines. Worked out once by the
 * void-and-cluster method (R. Ulichney, 1993); its edges join up.
 */
const SIDE = 32;
const DOTS = 'ofWw2iKA6Sz+iGDULmK4KEDlSy3xP6L6kDnuFMX7Ht15ZQaVbcoIqnYdsgJHpuCUaqLLYavZgBhtvVmGpVGPPRXPQVX3OI5M1j+T'
  + 'w/SGEVP8HIcLciRTtUTgJdAyAuauMpzhuxlhtPETauVWIW7IMbHROefEkuvNB3yYYPOBasb+hiZ6odgjfZzILn+kPdyNBHZcnEgR'
  + 'N2af+BquQ7whVwloROsAc0LOVAaw+Q64WvJJqewnt/+CrS5NbtsNkeOm15fLrlb7uDDqkGFHzpIbeyzUEIlvWNAe4L+KNMp0Szi+'
  + 'WhI1hZgVaagf2HkwaefCmGe/P9wAkUZkCPBWoxP1fSrtdOEj1Unvgzq6CuCgRAv6UyDvnjHE9aJ9sSLfYrMbqEiUs17AeQvFUP+L'
  + 'rSVftDaLrnlPtXMTL9FBcZM20IjeCP0+EZ4135BjFnBM84XWbOIG0BZi4YpZ6A+9+wFQazNjgctt9FinKOezM8wBwhqiK0qX+ybJ'
  + 'Qq2XZINHoei5mcMXkSrWAnLSRJ3td5o+VH7rsm8zpH0D+B7IK9UZeiJD2VTrqk2HuByADFop3Gj9vw1bx4/sUr42d1HujbBY8oKt'
  + 'L3cUxTz8U8bZjrkPrCGUO9UcRQ3YZ5nitgg6bM4FZB36nWbemCijaTf3R4TjTnLuhmXmdq8kSROCXan+K8Hhikm+OAlffOQEqiBu'
  + 'zjSeA6spu58wjM/woMfcHJJPnzezDOWEzfMauUp/w5sSZPjEV98PTf9aB245J3JF5HoQdM9YbCanT5Y00u9ZPeixJX5AlnjSHr9/'
  + 'tlX2jMMXt/KmKZT3ukF1x2Ufjg7VekqP0xLwXqk8kugV2asAY5tAXQXjRRqIAekV/6dxtC6jB+xcuTLJA/RoLUaWeDbM+SfXgVeh'
  + 'xd1drIxSOuJI+WLBN3QdoHGJS9anyWEi5kuHZ8E08W8wez3RLcCBBcaIFpbbrPxR0ye8GXcJ/L2fDrIbmc0LrBf6lRFw2iCgayrq'
  + 'TiODCpA77GOT5VGDPFvbde5Cao7eX7tOpfBfsfVW1LJwzUFm3a8PpEAst5sXy4stVLb9K0aE1yR4CkYxihQ8ggCl870sXHvJ93Da'
  + 'JvJsBemcFlukwhA4r+PImudtxJ39XjKJGJvvTCCJAVepSpW7PseABOJz9pppVYcdugbaTCW+21J1zAe332C8z3413l52I9SVOyFO'
  + 'ygIv+T5cfjGR6XEMtepFhS+XO54f/g2wGParTWu8qHztj7Vz0qX0tGcYpo05JGWq9m8S6kNrjMpPhDPtzBDmYBRC3RmTDFAfxkPT'
  + 'WfiZ1xtQ08B8r1XkKJ3YCospSIU1wqNSZsA65Jp78Q5/wQN4uo0JXSrRBKh1P2i2Ww==';

let texture = null;

export function grainTexture() {
  if (texture) return texture;
  texture = new THREE.DataTexture(Uint8Array.from(atob(DOTS), (c) => c.charCodeAt(0)), SIDE, SIDE, THREE.RedFormat);
  texture.needsUpdate = true;
  return texture;
}

/** Needs `uniform sampler2D uGrain` filled from the above. From 0 up to, but not, 1. */
export const GRAIN_GLSL = /* glsl */ `
  uniform sampler2D uGrain;
  float grainAt(vec2 dot_) {
    return texelFetch(uGrain, ivec2(dot_) & 31, 0).r * 0.996;
  }
`;
