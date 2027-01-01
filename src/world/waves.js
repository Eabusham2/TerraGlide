import * as THREE from '../../vendor/three/three.module.js';
import { LOOK, whenBest } from './bestGraphics.js';
import { CLOUD_SHAPE_GLSL, cloudUniforms } from './clouds.js';
import { WHOLE_VERT, drawInto, drawsHalfFloats, sendFor } from './offscreen.js';

/**
 * Water that moves.
 *
 * What water looks like is almost entirely which way each bit of it is tilted:
 * that decides which piece of sky it mirrors, how much of it, and whether the sun
 * is in it. So nothing here is a picture of waves. It is their slopes, and the
 * light is worked out from those.
 *
 * The waves are real ones added up: a couple of dozen of each of two sizes, each
 * travelling at the speed a wave of that length travels at — long ones overtake
 * short ones, which is what makes a sea look like a sea and not like a texture
 * sliding over a table. They are summed into one small tile every frame, on the
 * graphics chip, and that tile is laid over the water four times at sizes and
 * angles that never line up again, from two hundred metres across down to five.
 *
 * How steep they are is measured, not chosen: Cox and Munk photographed the
 * sun's glitter from the air in 1951 and worked out how the slopes of the sea
 * grow with the wind, and that sum is what the wind here goes into.
 *
 * A wave too small to see from where you are does not stop being there. It is
 * what turns the sun's reflection from a point into a path and lifts the sky a
 * far sea mirrors well clear of the horizon. So each size, as it gets too small
 * for a pixel, is taken out of the shape and put into the roughness.
 */

/** Along one side of the tile. */
export const WAVE_TILE = 128;
/** Waves summed for each of the two sizes. */
const EACH = 40;
/**
 * Which way the wind blows the waves: the way the cloud above them drifts.
 * Weather's own drift, see CLOUD_SHADOW in shaders.js. x east, z south.
 */
const WIND = (() => {
  const x = -0.0035;
  const z = -0.0018;
  const n = Math.hypot(x, z);
  return { x: x / n, z: z / n };
})();
const GRAVITY = 9.81;

/**
 * The two sizes: how many metres across the tile stands for when its waves'
 * speeds are worked out, and how far either side of the wind they fan out.
 */
const SIZES = [
  { metres: 130, fan: 1.0 },
  { metres: 10, fan: 1.6 },
];

/**
 * The four layers, long waves first: how many metres each repeats over, how far
 * it is turned from the wind, and which size it is. How much of the sea's slope
 * each has depends on the wind: see waveShares.
 */
export const WAVE_LAYERS = [
  { metres: 233, turn: 0.13, size: 0 },
  { metres: 71, turn: -0.46, size: 0 },
  { metres: 19, turn: 0.31, size: 1 },
  { metres: 5.3, turn: -0.19, size: 1 },
];
/** The middling wave of a layer, as a share of what it repeats over: between two to a tile and twenty. */
const MIDDLING = 1 / Math.sqrt(2 * 20);
/** And one more read of the long waves, kilometres across, for where the wind is up and where it is not. */
const GUSTS = { metres: 3100, turn: 0.7, size: 0 };

/**
 * The waves of one size: whole numbers of them across the tile each way, so it
 * repeats without a seam, from two to twenty, spread evenly by size and fanned
 * out either side of the wind.
 */
export function waveSet({ metres, fan }) {
  const waves = [];
  const used = new Set();
  for (let i = 1; waves.length < EACH; i++) {
    const cycles = 2 * Math.pow(10, (i * 0.6180339887) % 1);
    const aside = ((i * 0.7548776662) % 1) * 2 - 1;
    const heading = Math.sign(aside) * Math.pow(Math.abs(aside), 1.4) * fan;
    const kx = Math.round(cycles * Math.cos(heading));
    const kz = Math.round(cycles * Math.sin(heading));
    const key = `${kx},${kz}`;
    const k = Math.hypot(kx, kz);
    if (k < 1 || used.has(key)) continue;
    used.add(key);
    waves.push({
      kx,
      kz,
      /** Some are high and most are not, the way a real sea's are shared out. */
      height: Math.sqrt(-Math.log(1 - 0.96 * ((i * 0.3247179572) % 1))),
      /** Radians a second: how fast a wave this long goes over deep water. */
      speed: Math.sqrt((GRAVITY * 2 * Math.PI * k) / metres),
      phase: ((i * 0.5698402910) % 1) * 2 * Math.PI,
    });
  }
  // So that all together they have one unit of slope, both ways added.
  const all = Math.sqrt(waves.reduce((sum, { height }) => sum + height * height, 0) / 2);
  for (const wave of waves) wave.height /= all;
  return waves;
}

/** All the slope the sea has, both ways together, in a wind of this many metres a second (Cox and Munk). */
export const seaSlope = (windMs) => 0.003 + 0.00512 * Math.max(0, windMs);

/**
 * How that slope is shared between the layers in this wind; what is left over is
 * ripples finer than any of them, which are only ever roughness.
 *
 * Waves all have about the same steepness, size for size, up to the longest the
 * wind can raise, and there are none past that (Pierson and Moskowitz): thirteen
 * metres in a breeze, eighty in a strong wind. What is always there is a little
 * swell from a wind somewhere else.
 */
export function waveShares(windMs) {
  const longest = (2 * Math.PI * windMs * windMs) / (0.77 * GRAVITY);
  const each = [0.17, 0.17, 0.19, 0.2];
  return WAVE_LAYERS.map(({ metres }, i) => {
    const raised = Math.exp(-1.25 * Math.pow((metres * MIDDLING) / Math.max(longest, 0.1), 2));
    return each[i] * raised + (i === 0 ? 0.0004 / seaSlope(windMs) : 0);
  });
}

const BAKE_FRAG = /* glsl */ `
  precision highp float;
  varying vec2 vAt;
  uniform vec4 uWave[${EACH * 2}];
  uniform float uNow[${EACH * 2}];
  uniform vec2 uPack;
  void main() {
    vec4 slope = vec4(0.0);
    for (int i = 0; i < ${EACH}; i++) {
      slope.xy += uWave[i].zw * cos(6.28318531 * dot(uWave[i].xy, vAt) + uNow[i]);
    }
    for (int i = ${EACH}; i < ${EACH * 2}; i++) {
      slope.zw += uWave[i].zw * cos(6.28318531 * dot(uWave[i].xy, vAt) + uNow[i]);
    }
    gl_FragColor = slope * uPack.x + uPack.y;
  }
`;

const num = (v) => {
  const s = v.toFixed(6);
  return v < 0 ? `(${s})` : s;
};

/** Both ways along a layer, in world terms: with its own waves, and across them. */
const axes = ({ turn }) => {
  const c = Math.cos(turn);
  const s = Math.sin(turn);
  const x = WIND.x * c - WIND.z * s;
  const z = WIND.x * s + WIND.z * c;
  return { along: { x, z }, across: { x: -z, z: x } };
};

/** How much of the sun's reflection to show. */
const GLITTER = 0.3;
/**
 * And the most of it, on the same scale as the sky's light: from far off, where a
 * path is thousands of glints to a pixel, and close to, where each is its own.
 */
const BRIGHTEST = { path: 2.1, glint: 4 };

/**
 * How many halvings finer than its longer side a pixel's footprint may be read.
 * Each one doubles the reads the graphics chip makes of a sea seen edge-on, and
 * past two there is little to see for it.
 */
const FINER = 2;
/** Read this many halvings down, a size of wave has nothing left to show. */
const GONE = 5.7;

/** One read of the tile for a layer, as fine as this pixel calls for and no finer. */
const read = (layer, i) => {
  const { along, across } = axes(layer);
  const turned = (v) => `vec2(dot(${v}, vec2(${num(along.x)}, ${num(along.z)})), dot(${v}, vec2(${num(across.x)}, ${num(across.z)}))) * ${num(1 / layer.metres)}`;
  return `textureGrad(uWaves, ${turned('p')} + uWaveShift[${i}], ${turned('dx')}, ${turned('dy')})`;
};
/** And one read of it that is smooth all round, for what is only ever a broad patch. */
const readSmooth = (layer, i) => {
  const { along, across } = axes(layer);
  const at = `vec2(dot(p, vec2(${num(along.x)}, ${num(along.z)})), dot(p, vec2(${num(across.x)}, ${num(across.z)}))) * ${num(1 / layer.metres)}`;
  return `textureLod(uWaves, ${at} + uWaveShift[${i}], max(0.0, longSide + ${num(Math.log2(WAVE_TILE / layer.metres))}))`;
};

/**
 * The shape of the water and the light on it.
 *
 * `seaSlopes` takes how the place changes from this pixel to the next, across
 * and down: how fine to read the tile comes from that. Take the two with dFdx
 * and dFdy where every pixel of a triangle does; both functions can then be
 * called anywhere, so only what is wet pays for being water.
 *
 * Needs AIR_GLSL first, and uSunDir declared.
 */
export const WATER_LIGHT_GLSL = /* glsl */ `
  ${whenBest(`${CLOUD_SHAPE_GLSL}\n  uniform vec3 uCloudSheen;`, 'clouds')}
  uniform sampler2D uWaves;
  uniform vec2 uWaveShift[${WAVE_LAYERS.length + 1}];
  uniform vec2 uWavePack;
  uniform float uSeaSlope;
  uniform vec4 uWaveShare;
  uniform vec3 uSunLight;
  uniform float uSunPower;

  /** How much of a size of wave is still there once the tile is read this many halvings down. */
  float wavesKept(float halvings) {
    return 1.0 - smoothstep(0.3, ${num(GONE)}, halvings);
  }

  /**
   * How far it is on the water from this pixel to the next, across and down. A
   * pixel only knows by asking its neighbours, and they only answer where all of
   * them ask: outside any branch.
   */
  vec4 seaStride(vec2 p) {
    return vec4(dFdx(p), dFdy(p));
  }

  /**
   * How the water is tilted here, east and south, and in z how much more tilt
   * there is that is too fine to see from this far off. stride: what seaStride said.
   */
  vec3 seaSlopes(vec2 p, vec4 stride) {
    vec2 dx = stride.xy;
    vec2 dy = stride.zw;
    float a = max(dot(dx, dx), 1e-8);
    float b = max(dot(dy, dy), 1e-8);
    float longSide = 0.5 * log2(max(a, b));
    float shortSide = max(0.5 * log2(min(a, b)), longSide - ${num(FINER)});
    vec3 sea = vec3(0.0, 0.0, 1.0 - dot(uWaveShare, vec4(1.0)));
    float all = sqrt(uSeaSlope);
    vec2 s;
    float down;
${WAVE_LAYERS.map((layer, i) => {
    const { along, across } = axes(layer);
    const fine = num(Math.log2(WAVE_TILE / layer.metres));
    const share = `uWaveShare.${'xyzw'[i]}`;
    return `    // ${layer.metres} metres across. Where it is all too small to see it is not read:
    // the far half of a sea is spared most of its cost that way.
    down = shortSide + ${fine};
    if (down < ${num(GONE)}) {
      s = ${read(layer, i)}.${layer.size ? 'zw' : 'xy'} * uWavePack.x + uWavePack.y;
      s = (vec2(${num(along.x)}, ${num(along.z)}) * s.x + vec2(${num(across.x)}, ${num(across.z)}) * s.y)
        * (sqrt(${share}) * (1.0 - smoothstep(${num(GONE - 1)}, ${num(GONE)}, down)));
      sea += vec3(s, ${share} * (1.0 - 0.5 * (wavesKept(down) + wavesKept(longSide + ${fine}))));${i < WAVE_LAYERS.length - 1 ? `
      // The shorter ones ride on these: water goes round as a wave passes, back
      // under it and on over the top, and takes what is floating on it along.
      p -= s * (all * ${num((layer.metres * MIDDLING) / (2 * Math.PI))});` : ''}
    } else sea.z += ${share};`;
  }).join('\n')}
    // The wind is not the same everywhere: it comes down in patches a few
    // hundred metres across, and each is a rougher, duller bit of sea.
    s = ${readSmooth(GUSTS, WAVE_LAYERS.length)}.xy * uWavePack.x + uWavePack.y;
    float gust = clamp(1.0 + 0.12 * (s.x + s.y), 0.6, 1.5);
    return vec3(sea.xy * (all * sqrt(gust)), sea.z * uSeaSlope * gust);
  }

  /**
   * Water seen from the camera: what is under it, the sky in it, the sun on it.
   *
   * under: the colour of the water itself, which is the photograph's.
   * sea: what seaSlopes said. open: how much of the sun reaches it.
   */
  vec3 waterLight(vec3 under, vec3 world, vec3 sea, float open) {
    vec3 v = normalize(cameraPosition - world);
    vec3 n = normalize(vec3(-sea.x, 1.0, -sea.y));
    // A face turned away from you is behind the wave in front of it, so what you
    // see there is one that is not.
    n = normalize(n + v * max(0.0, 0.05 - dot(v, n)));
    float c = max(dot(v, n), 0.03);
    // How much is mirrored: two hundredths looking straight down, everything
    // edge-on to flat water, and a good deal less than that edge-on to rough.
    // (Bruneton, Neyret and Holzschuch, 2010.)
    float rough = sqrt(0.5 * sea.z);
    float mirrored = 0.02 + 0.98 * pow(1.0 - c, 5.0 * exp(-2.69 * rough)) / (1.0 + 22.7 * pow(rough, 1.5));
    vec3 r = reflect(-v, n);
    // The ripples left out of the slope tip the mirror every way at once, and
    // what is seen in them is on average higher up the sky.
    r.y = sqrt(r.y * r.y + 1.5 * sea.z + 1e-4);
    r = normalize(r);
    vec3 light = airLight(r);
    #ifdef BEST_CLOUDS
    // And the clouds in it: where the mirrored line of sight comes to them, as
    // blurred as water this rough blurs things that far off.
    if (uCloudLayer.w > 0.5) {
      float way = max(0.0, uCloudLayer.x + 0.3 * uCloudLayer.y - world.y) / r.y;
      vec2 over = world.xz + r.xz * way;
      float reach = cloudReach(cloudHere(over, clamp(log2(way * (0.7 * sqrt(sea.z) + 0.03) / 40.0), 2.5, 7.0)));
      light = mix(light, uCloudSheen, 0.85 * smoothstep(-350.0, 450.0, reach) * (1.0 - smoothstep(30000.0, 70000.0, way)));
    }
    #endif
    light *= mirrored;
    // The sun: how many of the faces here are tilted just so as to send it to you.
    vec3 h = normalize(v + uSunDir);
    float up = max(h.y, 0.08);
    vec2 lean = h.xz / up + sea.xy;
    float spread = 0.5 * sea.z + 3e-4;
    float faces = exp(-dot(lean, lean) / (2.0 * spread)) / (6.28318531 * spread);
    float shine = 0.02 + 0.98 * pow(1.0 - clamp(dot(v, h), 0.0, 1.0), 5.0);
    // Shown at ${GLITTER} of its strength and never past a limit: at all of it, on the
    // scale the sky is shown at, the whole path is one white sheet, and it is the
    // light and dark within it that say water, and its colour that says evening.
    float glitter = uSunPower * ${GLITTER} * open * shine * faces / (4.0 * max(c, 0.12) * up * up * up * up);
    float most = mix(${num(BRIGHTEST.path)}, ${num(BRIGHTEST.glint)}, exp(-400.0 * sea.z));
    light += uSunLight * (glitter * most / (glitter + most));
    return 1.0 - (1.0 - clamp(under, 0.0, 1.0) * (1.0 - mirrored)) * exp(-min(light, 40.0));
  }
`;

/** The uniforms WATER_LIGHT_GLSL reads, for a material that includes it. */
export function waterUniforms(shared) {
  return {
    uWaves: shared.uWaves,
    uWaveShift: shared.uWaveShift,
    uWavePack: shared.uWavePack,
    uSeaSlope: shared.uSeaSlope,
    uWaveShare: shared.uWaveShare,
    uSunLight: shared.uSunLight,
    uSunPower: shared.uSunPower,
    ...cloudUniforms(shared),
  };
}

/** Flat water, until there are waves: the tile before the first one is drawn. */
function flatWater() {
  const tile = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  tile.needsUpdate = true;
  return tile;
}

/** What the water reads, shared by everything that has some. */
export function waveUniforms() {
  return {
    uWaves: { value: flatWater() },
    uWaveShift: { value: Array.from({ length: WAVE_LAYERS.length + 1 }, () => new THREE.Vector2()) },
    uWavePack: { value: new THREE.Vector2(1, 0) },
    uSeaSlope: { value: seaSlope(4) },
    uWaveShare: { value: new THREE.Vector4(...waveShares(4)) },
  };
}

export class Waves {
  constructor(shared) {
    this.shared = shared;
    this.waves = SIZES.flatMap(waveSet);
    this.target = null;
    this.material = null;
  }

  /** What they are drawn with, made ahead of the first time. See ahead.js. */
  send(renderer) {
    if (!this.target) this.make(renderer);
    sendFor(renderer, this.material);
  }

  /** The first time there is water to draw: nothing is made for a player who never turns it on. */
  make(renderer) {
    const fine = drawsHalfFloats(renderer);
    this.target = new THREE.WebGLRenderTarget(WAVE_TILE, WAVE_TILE, {
      type: fine ? THREE.HalfFloatType : THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearMipmapLinearFilter,
      generateMipmaps: true,
      depthBuffer: false,
      anisotropy: Math.min(1 << FINER, renderer.capabilities.getMaxAnisotropy()),
    });
    // In bytes the slopes are squeezed into nought to one, four either way.
    const pack = fine ? [1, 0] : [1 / 8, 0.5];
    this.material = new THREE.ShaderMaterial({
      vertexShader: WHOLE_VERT,
      fragmentShader: BAKE_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        uWave: {
          value: this.waves.map(({ kx, kz, height }) => {
            const k = Math.hypot(kx, kz);
            return new THREE.Vector4(kx, kz, (height * kx) / k, (height * kz) / k);
          }),
        },
        uNow: { value: new Float32Array(this.waves.length) },
        uPack: { value: new THREE.Vector2(...pack) },
      },
    });
    this.shared.uWaves.value = this.target.texture;
    this.shared.uWavePack.value.set(1 / pack[0], -pack[1] / pack[0]);
  }

  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {number} seconds the weather's own clock, which stops when the world does
   * @param {number} windKph
   * @param {{x:number, z:number}} pinned see world/pinned.js
   * @param {boolean} [seen] whether there is any water in view for them to be on
   */
  update(renderer, seconds, windKph, pinned, seen = true) {
    if (!LOOK.water) return;
    if (!this.target) this.make(renderer);
    const now = this.material.uniforms.uNow.value;
    this.waves.forEach(({ speed, phase }, i) => {
      now[i] = (phase - speed * seconds) % (2 * Math.PI);
    });
    [...WAVE_LAYERS, GUSTS].forEach((layer, i) => {
      const { along, across } = axes(layer);
      this.shared.uWaveShift.value[i].set(
        ((pinned.x * along.x + pinned.z * along.z) / layer.metres) % 1,
        ((pinned.x * across.x + pinned.z * across.z) / layer.metres) % 1,
      );
    });
    const windMs = Math.min(Math.max(windKph, 0), 90) / 3.6;
    this.shared.uSeaSlope.value = seaSlope(windMs);
    this.shared.uWaveShare.value.set(...waveShares(windMs));
    if (seen) drawInto(renderer, this.target, this.material);
  }

  dispose() {
    this.target?.dispose();
    this.material?.dispose();
  }
}
