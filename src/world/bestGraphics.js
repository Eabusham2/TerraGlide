import * as THREE from '../../vendor/three/three.module.js';
import { ON_EARTH } from '../geo/bodies.js';
import { MIE_FORWARD, RAYLEIGH, SKY_COLUMNS, SKY_ROWS } from './atmosphere.js';

/**
 * Best graphics: the switch, and the pieces of shader it brings in.
 *
 * Two looks live side by side in the shaders. With the setting off every one of
 * them is compiled from the text it had before any of this was written, so the
 * old picture is still there, to the pixel, and a machine with no frame to spare
 * pays nothing for the new one. With it on the same shaders are compiled with
 * BEST_GRAPHICS defined, and the chunks below come in.
 *
 * A define rather than a uniform, because a branch a graphics chip never takes
 * is not free on a phone, and because "off is what it was" is then something you
 * can read in the source rather than take on trust.
 *
 * Earth only. Every chunk here is a measured fact about this planet's air, and
 * no other world has the table it is read from; they are drawn as they were.
 */

/** What is switched on, for the code that is not a shader. Set by setLook and nothing else. */
export const LOOK = { best: false, water: false, clouds: false, snow: false };

/** The same, as the names the shaders know them by. */
const DEFINES = { best: 'BEST_GRAPHICS', water: 'BEST_WATER', clouds: 'BEST_CLOUDS', snow: 'REAL_SNOW' };

/** Every live material drawn in one look or the other. */
const wearing = new Set();

/** Snow lies on the ground and on nothing else, so nothing else is built again for it. */
const has = (material, part, look) => look[part]
  && (part !== 'snow' || `${material.vertexShader}${material.fragmentShader}`.includes(DEFINES.snow));

/** What a material that wears the look is made with in one, in an order of their own: the order counts. Nothing, if it does not. */
export function definesFor(material, look) {
  if (!wearing.has(material)) return null;
  const defines = { ...material.defines };
  for (const name of Object.values(DEFINES)) delete defines[name];
  for (const [part, name] of Object.entries(DEFINES)) if (has(material, part, look)) defines[name] = '';
  return defines;
}

/** Returns whether that changed anything about it. */
function dress(material) {
  const defines = definesFor(material, LOOK);
  const names = Object.keys(defines).join();
  if (names === Object.keys(material.defines ?? {}).join()) return false;
  material.defines = defines;
  return true;
}

/** Put a material in the look in force, and keep it there when the look changes. */
export function wearLook(material) {
  wearing.add(material);
  dress(material);
  material.addEventListener('dispose', () => wearing.delete(material));
  return material;
}

/** What there is to put on, of what is asked for. See setLook. */
export function lookOf(want) {
  const best = Boolean(ON_EARTH && want.best);
  return {
    best,
    water: Boolean(best && want.water),
    clouds: Boolean(best && want.clouds),
    snow: Boolean(ON_EARTH && want.snow),
  };
}

/** Whether that is another look than the one in force. */
export const differs = (look) => Object.keys(look).some((part) => LOOK[part] !== look[part]);

/**
 * Change the look. `want` is what the settings ask for: { best, water, clouds, snow }.
 * Water and clouds are parts of it, and mean nothing without the whole. Snow has
 * a switch of its own and lies on the ground whichever way the rest is drawn.
 *
 * @returns {boolean} whether anything changed
 */
export function setLook(want) {
  const next = lookOf(want);
  if (!differs(next)) return false;
  Object.assign(LOOK, next);
  for (const material of wearing) {
    if (dress(material)) material.needsUpdate = true;
  }
  return true;
}

/** Text that is only there with the setting on, or with that part of it on. */
export const whenBest = (glsl, part = 'best') => `#ifdef ${DEFINES[part]}\n${glsl}\n#endif\n`;

/* ------------------------------------------------------------------ the air */

/** A half-texel in from each side, so the table's ends are read exactly. */
const texel = (n) => `${((n - 1) / n).toFixed(6)} + ${(0.5 / n).toFixed(6)}`;

/**
 * The colour of the air in any direction, for everything that needs to know it.
 *
 * Read off the table atmosphere.js works out, with the spike of light dust
 * throws forward round the sun put back here, because no small table could hold
 * it. `skyLight` is the sky dome's own colour; `hazeColour` is what far ground
 * fades into. They are the same function, so a ridge twenty kilometres off fades
 * into exactly the sky that stands behind it: orange towards a sunset, blue away
 * from it, in one frame.
 *
 * Needs uSunDir declared by whoever includes it.
 */
export const AIR_GLSL = /* glsl */ `
  uniform sampler2D uSkyTable;
  uniform vec3 uSkyGlow;
  uniform float uSkyHorizon;

  vec3 airLight(vec3 dir) {
    float up = clamp(dir.y, uSkyHorizon, 1.0);
    float row = sqrt((up - uSkyHorizon) / (1.0 - uSkyHorizon));
    float flatSun = length(uSunDir.xz);
    float aside = clamp(dot(dir.xz, uSunDir.xz) / max(length(dir.xz) * flatSun, 1e-5), -1.0, 1.0);
    vec4 air = texture2D(uSkyTable, vec2((0.5 - 0.5 * aside) * ${texel(SKY_COLUMNS)}, row * ${texel(SKY_ROWS)}));
    float c = sqrt(max(0.0, 1.0 - up * up)) * aside * flatSun + up * uSunDir.y;
    const float G = ${MIE_FORWARD.toFixed(3)};
    float dust = 0.1193662 * (1.0 - G * G) * (1.0 + c * c)
      / ((2.0 + G * G) * pow(max(1e-4, 1.0 + G * G - 2.0 * G * c), 1.5));
    return air.rgb + uSkyGlow * (air.a * dust);
  }

  /** The air's light as the colour it is shown as. The table is worked out for this curve. */
  vec3 skyLight(vec3 dir) {
    return 1.0 - exp(-airLight(dir));
  }

  vec3 hazeColour(vec3 toPoint) {
    // A little above the horizon: the last fraction of a degree is a line of
    // light behind the far ground, not in front of it.
    return skyLight(vec3(toPoint.x, max(toPoint.y, uSkyHorizon) + 0.012, toPoint.z));
  }

  /**
   * How much of each colour the dust has covered, from how much there is of it.
   *
   * Dust hides every colour much the same, blue a little first. By the far edge,
   * where the haze has a job to do hiding it, all three meet.
   */
  vec3 hazeShare(float f) {
    return f * mix(vec3(0.86, 0.95, 1.05), vec3(1.0), f * (2.0 - f));
  }
`;

/** The uniforms AIR_GLSL reads, for a material that includes it. */
export function airUniforms(shared) {
  return { uSkyTable: shared.uSkyTable, uSkyGlow: shared.uSkyGlow, uSkyHorizon: shared.uSkyHorizon };
}

/**
 * What a point looks like through the air in front of it: one sum for the
 * ground, the scanned city, the buildings and the people, so a tower and the
 * hill beside it are the same distance away.
 *
 * Two kinds of air. The dust, set by the render distance and thinning with
 * height exactly as the ground's own haze always has, because one of its jobs is
 * to hide the edge. And the air itself, which is the same everywhere and is why
 * a far mountain is blue: it takes blue out of what comes through and puts the
 * sky's own light in its place, a tenth of it by five kilometres and half by
 * twenty-five, thinning far more slowly on the way up than the dust does.
 *
 * Needs AIR_GLSL first, and uFogDensity and uFogEnabled declared.
 */
export const HAZE_GLSL = /* glsl */ `
  /** Mean density along the way to a point: the exact integral of exp(-h/H) between the two heights. */
  float airOnTheWay(float a, float b, float scale) {
    float low = max(0.0, min(a, b));
    float high = max(0.0, max(a, b));
    float rise = high - low;
    return rise < 1.0
      ? exp(-low / scale)
      : (exp(-low / scale) - exp(-high / scale)) * scale / rise;
  }

  vec3 throughAir(vec3 lit, vec3 world) {
    if (uFogEnabled < 0.5) return lit;
    vec3 ray = world - cameraPosition;
    float away = length(ray);
    float dust = airOnTheWay(cameraPosition.y, world.y, 1400.0);
    float f = 1.0 - exp(-pow(length(ray.xz) * uFogDensity * dust, 2.0));
    vec3 clear = 1.0 - clamp(hazeShare(f), 0.0, 1.0);
    clear *= exp(-vec3(${RAYLEIGH.map((v) => (v / 1000).toExponential(4)).join(', ')}) * away * airOnTheWay(cameraPosition.y, world.y, 8000.0));
    return mix(hazeColour(ray / max(away, 1e-3)), lit, clear);
  }
`;

/* ------------------------------------------------- the land under a low sun */

/**
 * How far past edge-on to a low sun ground is still a little lit by it. The
 * heights are coarser than the ground, so a slope the mesh calls just past
 * edge-on has faces on it that are not; and two squares at different levels of
 * detail disagree about a slope by a few degrees, which this keeps from showing
 * as a line where they meet.
 */
const LOW_SUN_WRAP = '0.22';

/**
 * The land under a low sun.
 *
 * Every photograph of the ground was taken with the sun well up, so with the sun
 * well up it is right as it is and nothing here does anything: uLowSun is nought
 * and the picture is drawn untouched. As the sun goes down the photograph stops
 * being true. The light left is orange and comes in along the ground, so what
 * faces it is bright and what faces away is not; the shade is lit by the sky and
 * is blue; and whole valleys have no sun in them at all, because there is a
 * mountain in the way.
 *
 * Which valleys is worked out from the measured heights: see hillShadows.js. The
 * two maps are read here, the fine one where it reaches and the wide one past
 * it. What each holds is how many metres above the ground you would have to be
 * to see the sun, so a point on the ground asks for nothing but its own place,
 * and anything standing or flying says how high up it is.
 *
 * How much light and what colour is one sum on the processor (groundLight in
 * atmosphere.js), so the tests can ask it what a sunset does to a field.
 *
 * Needs uSunDir declared by whoever includes it.
 */
export const LAND_LIGHT_GLSL = /* glsl */ `
  uniform sampler2D uHillNear;
  uniform sampler2D uHillFar;
  uniform vec4 uHillNearAt;
  uniform vec4 uHillFarAt;
  uniform float uLowSun;
  uniform vec3 uDaySun;
  uniform vec3 uDayShade;

  float pastTheHills(vec4 hill, float above) {
    return 1.0 - smoothstep(0.0, 2.0 * hill.g, hill.r - above);
  }

  /** How much of the sun gets past the hills to here: one, all of it. */
  float hillSun(vec3 p, float standsOnGround) {
    if (uLowSun < 0.004) return 1.0;
    vec2 near = (p.xz - uHillNearAt.xy) * uHillNearAt.z;
    vec2 e = min(near, 1.0 - near);
    float fine = smoothstep(0.0, 0.08, min(e.x, e.y)) * uHillNearAt.w;
    float open = 1.0;
    if (fine < 1.0) {
      vec2 far = (p.xz - uHillFarAt.xy) * uHillFarAt.z;
      e = min(far, 1.0 - far);
      vec4 hill = textureLod(uHillFar, clamp(far, 0.0, 1.0), 0.0);
      open = mix(1.0, pastTheHills(hill, (1.0 - standsOnGround) * max(0.0, p.y - hill.b)),
        smoothstep(0.0, 0.08, min(e.x, e.y)) * uHillFarAt.w);
    }
    if (fine > 0.0) {
      vec4 hill = textureLod(uHillNear, clamp(near, 0.0, 1.0), 0.0);
      open = mix(open, pastTheHills(hill, (1.0 - standsOnGround) * max(0.0, p.y - hill.b)), fine);
    }
    return open;
  }

  /**
   * A photograph of the ground in this hour's light. facing: how squarely it
   * meets the sun, one for level ground. open: how much sun reaches it.
   */
  vec3 inThisLight(vec3 photo, float facing, float open) {
    if (uLowSun < 0.004) return photo;
    vec3 light = uDayShade + uDaySun * (facing * open);
    // Darker is a plain multiply. Brighter runs up to white and not past it, so
    // a pale roof or a snowfield in the last of the sun keeps what is on it.
    vec3 up = 1.0 - pow(max(1.0 - photo, 0.0), max(light, 1.0));
    return mix(photo * light, up, step(1.0, light));
  }

  float facingTheSun(vec3 n) {
    float rise = max(uSunDir.y, 0.0);
    return clamp((dot(n, uSunDir) + ${LOW_SUN_WRAP}) / (rise + ${LOW_SUN_WRAP}), 0.0, 2.1);
  }

  /**
   * And by night. An eye in the dark sees how bright a thing is long after it has
   * stopped seeing what colour it is, and is quicker to see blue than red: a green
   * hill under the moon is a grey one.
   */
  vec3 byNight(vec3 lit, float night) {
    float seen = dot(lit, vec3(0.06, 0.56, 0.38));
    return mix(lit, mix(lit, vec3(seen), 0.66) * vec3(0.44, 0.52, 0.72), night);
  }
`;

/** The uniforms LAND_LIGHT_GLSL reads, for a material that includes it. */
export function landLightUniforms(shared) {
  return {
    uHillNear: shared.uHillNear,
    uHillFar: shared.uHillFar,
    uHillNearAt: shared.uHillNearAt,
    uHillFarAt: shared.uHillFarAt,
    uLowSun: shared.uLowSun,
    uDaySun: shared.uDaySun,
    uDayShade: shared.uDayShade,
  };
}

/* ------------------------------------------------------------------ banding */

/**
 * A step of less than one shade, different at every pixel, added after the
 * colour is a screen's. A sky is the smoothest thing there is and a screen has
 * 256 steps of blue to draw it in, so without this the steps show as rings.
 */
export const DITHER_GLSL = /* glsl */ `
  vec3 dither(vec2 pixel) {
    return vec3((fract(52.9829189 * fract(dot(pixel, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0);
  }
`;

/* ---------------------------------------------------------- what they read */

/** The sky table as a texture, filled with an even pale blue until the first real one. */
function plainSky() {
  const data = new Uint16Array(SKY_COLUMNS * SKY_ROWS * 4);
  const half = [0.7, 0.9, 1.3, 0.05].map((v) => THREE.DataUtils.toHalfFloat(v));
  for (let i = 0; i < data.length; i++) data[i] = half[i & 3];
  const table = new THREE.DataTexture(data, SKY_COLUMNS, SKY_ROWS, THREE.RGBAFormat, THREE.HalfFloatType);
  table.minFilter = THREE.LinearFilter;
  table.magFilter = THREE.LinearFilter;
  table.needsUpdate = true;
  return table;
}

/** A hill map before there is one: nothing between any of it and the sun. */
function openGround() {
  const data = new Uint16Array([-1000, 1, 0, 1].map((v) => THREE.DataUtils.toHalfFloat(v)));
  const map = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  map.needsUpdate = true;
  return map;
}

/** Best graphics' own shared uniforms: one of each for the whole world, like the rest. */
export function bestUniforms() {
  return {
    /** The worked-out sky: see AIR_GLSL and atmosphere.js. Written by Sky. */
    uSkyTable: { value: plainSky() },
    uSkyGlow: { value: new THREE.Color(1, 0.95, 0.85) },
    uSkyHorizon: { value: 0 },
    /** The sun's light where you are, against a high sun's: white at noon, orange as it sets. Written by Sky. */
    uSunLight: { value: new THREE.Color(1, 1, 1) },
    /** How bright that light is beside the sky's, on the scale the sky is shown at. Written by Sky. */
    uSunPower: { value: 20 },
    /** The light on the land under a low sun: see LAND_LIGHT_GLSL. The maps are HillShadows', the rest Sky's. */
    uHillNear: { value: openGround() },
    uHillFar: { value: openGround() },
    uHillNearAt: { value: new THREE.Vector4(0, 0, 1, 0) },
    uHillFarAt: { value: new THREE.Vector4(0, 0, 1, 0) },
    uLowSun: { value: 0 },
    uDaySun: { value: new THREE.Color(0, 0, 0) },
    uDayShade: { value: new THREE.Color(1, 1, 1) },
  };
}
