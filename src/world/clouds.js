import * as THREE from '../../vendor/three/three.module.js';
import { clamp, smoothstep } from '../core/math.js';
import { AIR_GLSL, DITHER_GLSL, HAZE_GLSL, LOOK, airUniforms, wearLook } from './bestGraphics.js';
import { CELLS_VERT, CloudCells } from './cloudCells.js';
import { GRAIN_GLSL, grainTexture } from './grain.js';
import { WHOLE_VERT, drawInto, drawMesh, drawsHalfFloats, sendFor } from './offscreen.js';

/**
 * Clouds with a shape to them.
 *
 * The deck was a flat sheet of smears a couple of kilometres up. From below that
 * nearly passes; from beside it or above it there is nothing there, and this is
 * a game you spend at that height. So with Best graphics on the clouds are in
 * the round: flat underneath, heaped on top, bright on the side the sun is and
 * grey on the other, and you can fly between them, over them and into them.
 *
 * What is real about them is what the weather says: how much of the sky is
 * covered is the share of it that is covered here, and the wind carries them
 * along. Nobody publishes the outline of each cloud, so the outlines are made
 * up — procedural noise, and nothing but light and shade over the photograph.
 *
 * Two pictures are drawn once, when the first cloud is wanted, on the graphics
 * chip. One is a map: forty kilometres square and joined at its edges, how deep
 * inside a cloud each place would be. It is evened out, so that whatever share
 * of the sky is covered, that share of the map is above the line. The other is
 * a small block of billows, for the cauliflower on the outside.
 *
 * Then every frame a small picture of the clouds alone is made by walking along
 * each line of sight through the layer: in long strides through clear air, for
 * the map says how far off the nearest cloud is, and short ones inside. What it
 * holds is not a colour but how much sun and how much sky each bit of cloud is
 * lit by, and how far off it is. Once it is made it is evened out into a second
 * picture with twice as many entries each way, and the colour worked out there, out
 * of the same air as everything else. That one is laid over the world at full size
 * and hidden by whatever stands in front of it.
 *
 * The same map is what the ground's cloud shadows and the water's reflection
 * read, so the shadow on a field is the shadow of the cloud over it.
 */

/** Along one side of the map, in metres and in entries. */
const MAP_METRES = 40960;
const MAP_SIZE = 1024;
/** The block of billows: metres it repeats over, a whole number of them to the map, and entries a side. */
const BILLOW_METRES = 1280;
const BILLOW_SIZE = 64;
/** How far across the map a step of one in what it holds comes to, in metres, on the way in from a cloud's edge. */
const ACROSS = 1250;
/** Where the layer sits over low country and the sea: where the flat deck has always been. */
const BASE_M = 2100;
/** Over high country, how far it is above the middling height of the land, and above all but the highest of it. */
const ABOVE_LAND_M = 1300;
const ABOVE_HIGH_LAND_M = 400;
/** How fast it may rise and sink on the way from one country to another, metres a second. */
const BASE_DRIFT = 4;
/** How long after a jump it goes straight to where it belongs, while the land it is measured from comes in: seconds. */
const ARRIVING_S = 15;
/** How far off the last of them are drawn, and the part of that at which there is nothing left to see of them. */
const FAR_M = 90000;
const GONE_AT = 0.95;
/** How far under the flat underside, and how high over it, a line of sight is looked along for cloud. */
const UNDER_M = 60;
const highestOf = (tall) => tall * 1.3 + 60;
/** The most steps along one line of sight. */
const STEPS = 56;
/** The most entries in the small picture. */
const MOST_PIXELS = 360000;
/** The wind up there, metres a second, east and south: what the flat deck has always drifted at. */
export const CLOUD_DRIFT = { x: -0.0035 / 0.00042, z: -0.0018 / 0.00042 };

/**
 * The layer a report of so much cloud comes to.
 *
 * A little cloud is small and shallow, a good deal of it is heaped up, and a sky
 * that is covered from side to side is a blanket: not as tall, and with no line
 * left for anything to be under. Rain comes out of deep cloud.
 *
 * @param {number} cover how much of the sky is covered, nought to one
 * @param {number} rain nought to one
 * @returns {{edge:number, tall:number}} edge: the line on the map above which
 *   there is cloud. tall: how high a big one stands, in metres.
 */
export function cloudLayer(cover, rain = 0) {
  const c = clamp(cover, 0, 1);
  const heaped = 420 + 900 * smoothstep(0.05, 0.6, c);
  const blanket = smoothstep(0.75, 0.98, c);
  return {
    edge: (1 - c) * (1 - blanket) - 0.3 * blanket,
    tall: heaped + (720 - heaped) * blanket + 700 * clamp(rain, 0, 1),
    blanket,
  };
}

/**
 * How much of the light on the ground a cloud's shadow takes, at its deepest.
 *
 * Under a sky that is covered it is the eighteen hundredths the shadow has
 * always been, and for the reason it has: the light is the same all over, an eye
 * opens to meet it, and the ground is not dark but flat. What is different under
 * a sky with gaps in it is that there is sunlit ground alongside, and against
 * that a shadow is a shadow.
 */
export const cloudShade = (cover) => 0.18 + 0.24 * (1 - smoothstep(0.45, 0.9, cover));

/* ------------------------------------------------ the two pictures, once */

/** Scrambled whole numbers, the same on every machine. (Jarzynski and Olano, 2020.) */
const SCRAMBLE_GLSL = /* glsl */ `
  uvec3 scramble(uvec3 v) {
    v = v * 1664525u + 1013904223u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    v ^= v >> 16u;
    v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
    return v;
  }
  vec3 spot(ivec3 cell, int across, int which) {
    ivec3 c = ((cell % across) + across) % across;
    return vec3(scramble(uvec3(c.x + which * 131, c.y, c.z))) / 4294967295.0;
  }
`;

const MAP_FRAG = /* glsl */ `
  varying vec2 vAt;
  uniform float uMiddle;
  uniform float uSpread;
  ${SCRAMBLE_GLSL}

  float lean(ivec2 cell, vec2 off, int across, int which) {
    float a = spot(ivec3(cell, 7), across, which).x * 6.28318531;
    return dot(vec2(cos(a), sin(a)), off);
  }

  /** Smooth hills and hollows, so many across the map. */
  float swell(int across, int which) {
    vec2 p = vAt * float(across);
    ivec2 i = ivec2(floor(p));
    vec2 f = fract(p);
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    return 1.4 * mix(
      mix(lean(i, f, across, which), lean(i + ivec2(1, 0), f - vec2(1.0, 0.0), across, which), u.x),
      mix(lean(i + ivec2(0, 1), f - vec2(0.0, 1.0), across, which), lean(i + ivec2(1, 1), f - vec2(1.0, 1.0), across, which), u.x),
      u.y);
  }

  /** Round heaps, so many across the map: one in the middle of each, nought between them. */
  float heaps(int across, int which) {
    vec2 p = vAt * float(across);
    ivec2 i = ivec2(floor(p));
    vec2 f = fract(p);
    float near = 8.0;
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec2 off = vec2(x, y) + spot(ivec3(i + ivec2(x, y), 3), across, which).xy - f;
        near = min(near, dot(off, off));
      }
    }
    return 1.0 - sqrt(near);
  }

  void main() {
    // Where the clouds gather, then the clouds, then the lobes on each.
    float n = swell(5, 1) * 0.42 + swell(11, 2) * 0.6 + swell(23, 3) * 0.34 + swell(47, 4) * 0.14;
    n += (heaps(20, 6) - 0.48) * 0.66 + (heaps(43, 7) - 0.48) * 0.34 + (heaps(90, 8) - 0.48) * 0.1;
    // Evened out: as much of the map below a tenth as between there and two.
    float x = (n - uMiddle) / uSpread;
    float s = sign(x);
    float t = 1.0 / (1.0 + 0.3275911 * abs(x) * 0.70710678);
    float tail = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * exp(-x * x * 0.5);
    float even = 0.5 + 0.5 * s * (1.0 - tail);
    // And how vigorous they are hereabouts, which is how high they climb.
    float climb = clamp(0.5 + 0.75 * swell(6, 9) + 0.35 * swell(17, 10), 0.0, 1.0);
    gl_FragColor = vec4(even, climb, 0.0, 1.0);
  }
`;

const BILLOW_FRAG = /* glsl */ `
  varying vec2 vAt;
  uniform float uSlice;
  ${SCRAMBLE_GLSL}

  float puffs(vec3 at, int across, int which) {
    vec3 p = at * float(across);
    ivec3 i = ivec3(floor(p));
    vec3 f = fract(p);
    float near = 8.0;
    for (int z = -1; z <= 1; z++) {
      for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
          vec3 off = vec3(x, y, z) + spot(i + ivec3(x, y, z), across, which) - f;
          near = min(near, dot(off, off));
        }
      }
    }
    return 1.0 - sqrt(near);
  }

  void main() {
    vec3 at = vec3(vAt, uSlice);
    float n = puffs(at, 4, 1) * 0.6 + puffs(at, 9, 2) * 0.28 + puffs(at, 18, 3) * 0.12;
    gl_FragColor = vec4(clamp((n - 0.14) / 0.72, 0.0, 1.0));
  }
`;

/* ----------------------------------------------- what everyone reads of them */

/**
 * The shape of the clouds, for everything that asks: the clouds themselves, the
 * ground they shade and the water they are mirrored in.
 *
 * `cloudReach` is metres in from a cloud's edge, along the level, and less than
 * nought outside one. `cloudTop` is how high it stands there.
 */
export const CLOUD_SHAPE_GLSL = /* glsl */ `
  #ifndef CLOUD_SHAPE
  #define CLOUD_SHAPE
  uniform sampler2D uCloudMap;
  uniform vec2 uCloudShift;
  /**
   * How high the flat underside is, how tall a big one stands, the line on the
   * map, and one while there are any: up to two, the more they cover the whole
   * sky over whoever is looking.
   */
  uniform vec4 uCloudLayer;

  vec2 cloudHere(vec2 xz, float coarse) {
    return textureLod(uCloudMap, (xz + uCloudShift) * ${(1 / MAP_METRES).toExponential(6)}, coarse).rg;
  }
  float cloudReach(vec2 here) {
    return (here.x - uCloudLayer.z) * ${ACROSS.toFixed(1)};
  }
  float cloudTop(float reach, float climb) {
    float tall = uCloudLayer.y * (0.5 + 0.8 * climb);
    return tall * (1.0 - exp(-max(reach, 0.0) / (0.42 * tall)));
  }
  float skyCovered() {
    return max(0.0, uCloudLayer.w - 1.0);
  }
  #endif
`;

/** The uniforms CLOUD_SHAPE_GLSL reads, and what its readers want to know of the light on them. */
export function cloudUniforms(shared) {
  return {
    uCloudMap: shared.uCloudMap,
    uCloudShift: shared.uCloudShift,
    uCloudLayer: shared.uCloudLayer,
    uCloudShade: shared.uCloudShade,
    uCloudSheen: shared.uCloudSheen,
  };
}

/** A map with no cloud anywhere on it, until there is one. */
function clearSky() {
  const map = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  map.needsUpdate = true;
  return map;
}

export function cloudSharedUniforms() {
  return {
    uCloudMap: { value: clearSky() },
    uCloudShift: { value: new THREE.Vector2() },
    uCloudLayer: { value: new THREE.Vector4(BASE_M, 900, 2, 0) },
    /** How much of the light on the ground the middle of a cloud's shadow takes. */
    uCloudShade: { value: 0.18 },
    /** The light off the underside of a cloud, for the water to mirror. */
    uCloudSheen: { value: new THREE.Color(1, 1, 1) },
  };
}

/* ------------------------------------------------------- the small picture */

const WALK_FRAG = /* glsl */ `
  varying vec2 vAt;
  uniform vec3 uFrom;
  uniform vec3 uAhead;
  uniform vec3 uAcross;
  uniform vec3 uUpwards;
  uniform vec3 uSunDir;
  uniform float uBend;
  uniform float uPixel;
  uniform float uBoil;
  /** One when the sky is covered from side to side, nought when there are gaps, and how much of the sun comes through it then. */
  uniform float uBlanket;
  uniform float uThrough;
  uniform highp sampler3D uBillows;
  ${CLOUD_SHAPE_GLSL}
  ${GRAIN_GLSL}

  /** How much light a metre of the thick of a cloud stops. */
  const float THICK = 0.032;

  /** Where along the way k t^2 + b t + c is nought, nearer first; (1, -1) if it never is. */
  vec2 crossings(float k, float b, float c) {
    float inside = b * b - 4.0 * k * c;
    if (inside < 0.0) return vec2(1.0, -1.0);
    float q = -0.5 * (b + (b < 0.0 ? -1.0 : 1.0) * sqrt(inside));
    float one = c / (abs(q) < 1e-9 ? 1e-9 : q);
    float two = q / k;
    return one < two ? vec2(one, two) : vec2(two, one);
  }

  /** Metres inside the rough shape, less than nought outside: a heap with a flat bottom. */
  float shape(float y, vec2 here, out float top) {
    float reach = cloudReach(here);
    top = cloudTop(reach + 90.0, here.y) + 70.0;
    reach += 90.0;
    return reach > 0.0 ? min(reach, min((top - y) * 0.62, y + 30.0)) : reach;
  }

  float billows(vec3 p, float coarse) {
    return textureLod(uBillows, p * ${(1 / BILLOW_METRES).toExponential(6)}, coarse).r;
  }

  /**
   * How much of the rough shape the billows take off. They are only ever cut
   * into it, and deepest near its outside: standing out of it, or left on where
   * it is thin, bits of them would hang by themselves in clear air.
   */
  float cut(float s, float n, float rough) {
    return max(0.0, 1.05 - n) * rough * (1.0 + 1.1 * exp(-max(s, 0.0) / 70.0));
  }

  void main() {
    vec3 dir = normalize(uAhead + uAcross * (vAt.x * 2.0 - 1.0) + uUpwards * (vAt.y * 2.0 - 1.0));
    float k = max(uBend * dot(dir.xz, dir.xz), 1e-13);
    float from = uFrom.y - uCloudLayer.x;
    float highest = uCloudLayer.y * 1.3 + 60.0;
    gl_FragColor = vec4(0.0);

    // The stretch of this line of sight that is between the bottom of the layer
    // and the top of it. The ground is drawn falling away with the planet, so
    // the layer does too: height goes up again with the distance squared.
    vec2 top = crossings(k, dir.y, from - highest);
    vec2 base = crossings(k, dir.y, from + ${UNDER_M.toFixed(1)});
    if (top.x > top.y) return;
    float t = max(0.0, top.x);
    float end = min(top.y, ${FAR_M.toFixed(1)});
    if (base.x < base.y && base.y > t) {
      if (base.x > t) end = min(end, base.x);
      else t = base.y;
    }
    if (t >= end) return;

    float grain = grainAt(gl_FragCoord.xy);
    float ahead = dot(dir, uSunDir);
    // Light goes on through a drop of water far more than it comes back, so the
    // thin edge of a cloud with the sun behind it is the brightest thing there is.
    float onward = 0.55 + 0.45 * (1.0 - 0.49) / pow(1.49 - 1.4 * ahead, 1.5);
    onward = min(onward, 3.2);
    float through = 1.0;
    vec3 got = vec3(0.0);
    for (int i = 0; i < ${STEPS}; i++) {
      if (t >= end || through < 0.015) break;
      float wide = t * uPixel;
      float least = max(max(10.0, 1.4 * wide), (end - t) / float(${STEPS} - i) * 0.3);
      if (i == 0) t += grain * least;
      vec3 p = uFrom + dir * t;
      float y = from + dir.y * t + k * t * t;
      float coarse = max(log2(max(1.0, max(wide, least * 0.4) / ${(MAP_METRES / MAP_SIZE).toFixed(1)})), 3.0 * uBlanket);
      vec2 here = cloudHere(p.xz, coarse);
      float peak;
      float s = shape(y, here, peak);
      // The billows stand out most from the sides and the top. The bottom is
      // where the air gets cold enough, and that is a level: well in under a broad
      // one there is next to nothing to be seen of them, and under a blanket less.
      float low = 1.0 - smoothstep(0.0, 260.0, y);
      float broad = low * smoothstep(60.0, 420.0, cloudReach(here));
      float rough = mix(330.0 - 90.0 * uBlanket, 70.0, low) * (1.0 - (0.62 + 0.24 * uBlanket) * broad) * min(1.0, uCloudLayer.y / 700.0);
      if (s <= 0.0) {
        t += max(least, -s * 0.9);
        continue;
      }
      vec3 q = vec3(p.xz + uCloudShift, y - uBoil).xzy;
      float fine = log2(max(1.0, max(wide, least * 0.4) / ${(BILLOW_METRES / BILLOW_SIZE).toFixed(1)})) + 1.8 * broad;
      float n = billows(q, fine);
      if (wide < 10.0) n += (billows(q * 6.0 + 470.0, max(0.0, fine + 2.58)) - 0.55) * 0.42 * (1.0 - wide / 10.0) * (1.0 - 0.85 * broad);
      s -= cut(s, n, rough);
      if (s <= 0.0) {
        t += max(least, -s * 0.6);
        continue;
      }
      float soft = 22.0 + 0.5 * least;
      float dense = min(1.0, s / soft);
      float dt = max(least, min(s * 0.35, 60.0));

      // How much cloud there is between here and the sun: a close look for the
      // shade of one billow on the next, then two at the rough shape.
      vec3 toSun = uSunDir;
      float peak2;
      float s1 = shape(y + toSun.y * 45.0, here, peak2);
      s1 -= cut(s1, billows(q + toSun.xzy * 45.0, fine), rough);
      float s2 = shape(y + toSun.y * 170.0, cloudHere(p.xz + toSun.xz * 170.0, coarse), peak2);
      float s3 = shape(y + toSun.y * 480.0, cloudHere(p.xz + toSun.xz * 480.0, coarse), peak2);
      float inTheWay = 80.0 * clamp(s1 / soft, 0.0, 1.0) + 190.0 * clamp((s2 - 60.0) / 110.0, 0.0, 1.0)
        + 460.0 * clamp((s3 - 60.0) / 180.0, 0.0, 1.0);
      float dark = inTheWay * THICK * 0.34;
      float edge = 1.0 - 0.3 * exp(-s / 40.0);
      float sun = (exp(-dark) * onward * 1.25 + 0.3 * exp(-0.2 * dark)) * edge;
      // And of the sky: all of it from the top of a heap, less down its side.
      float sky = 0.42 + 0.58 * exp(-max(0.0, peak - y) / (0.45 * uCloudLayer.y));
      sky *= 0.75 + 0.25 * edge;
      // From under a blanket all there is to see is where it is thinner and where
      // it is thicker. Little of the sun comes through it, and none of a low one:
      // that shines in under a cloud, and there is no edge here to shine in at.
      float under = uBlanket * broad;
      sky *= 1.0 + under * (0.42 - 0.56 * here.x);
      sun *= mix(1.0, uThrough, under);

      float stopped = 1.0 - exp(-THICK * dense * dt);
      got += through * stopped * vec3(sun, sky, t * 0.001);
      through *= 1.0 - stopped;
      t += dt;
    }
    float solid = 1.0 - through;
    if (solid < 0.002) return;
    if (through < 0.015) { got /= solid; solid = 1.0; }
    float gone = 1.0 - smoothstep(${(FAR_M * 0.55).toFixed(1)}, ${(FAR_M * GONE_AT).toFixed(1)}, got.z / solid * 1000.0);
    gl_FragColor = vec4(got, solid) * gone;
  }
`;

/* ---------------------------------------------------- evened out, in colour */

/**
 * Enlarged without the small picture's own squares showing in it: four reads half
 * an entry out each way. What they come to goes in straight lines from the middle
 * of one entry to its edge and on to the middle of the next, so a picture with an
 * entry at each of those holds all there is to know, and one read anywhere in it
 * gives what the four would. That is what this draws, with an entry on every middle
 * and every edge, two for one and one over. It used to be worked out at every dot
 * of the screen, and for each of the coats below: twenty million times a frame on a
 * screen with two dots to the pixel, and three and a half milliseconds on an M1.
 */
const EVEN_FRAG = /* glsl */ `
  layout(location = 0) out vec4 shown;
  layout(location = 1) out vec4 farOff;
  uniform sampler2D uSmall;
  uniform vec2 uSmallStep;
  uniform vec3 uFrom;
  uniform vec3 uAhead;
  uniform vec3 uAcross;
  uniform vec3 uUpwards;
  uniform vec3 uSunDir;
  uniform vec3 uCloudSun;
  uniform vec3 uCloudSky;
  uniform float uFogDensity;
  uniform float uFogEnabled;
  // The air between here and there, and not between there and the triangle this is drawn with.
  #define cameraPosition uFrom
  ${AIR_GLSL}
  ${HAZE_GLSL}

  void main() {
    vec2 at = floor(gl_FragCoord.xy) * 0.5 * uSmallStep;
    vec4 c = texture2D(uSmall, at + uSmallStep * vec2(-0.5, -0.5));
    c += texture2D(uSmall, at + uSmallStep * vec2(0.5, -0.5));
    c += texture2D(uSmall, at + uSmallStep * vec2(-0.5, 0.5));
    c += texture2D(uSmall, at + uSmallStep * vec2(0.5, 0.5));
    c *= 0.25;
    // How far off it is for the mountains' sake is read more widely than how it
    // looks: from one square to the next it can be the front of a heap or the back.
    vec4 wide = c + 0.25 * (texture2D(uSmall, at + uSmallStep * vec2(-2.0, 0.6)) + texture2D(uSmall, at + uSmallStep * vec2(2.0, -0.6))
      + texture2D(uSmall, at + uSmallStep * vec2(-0.6, -2.0)) + texture2D(uSmall, at + uSmallStep * vec2(0.6, 2.0)));
    farOff = vec4(wide.b, wide.a, 0.0, 1.0);
    shown = vec4(0.0);
    if (c.a <= 0.0) return;
    vec3 of = c.rgb / c.a;
    vec3 ray = uAhead + uAcross * (at.x * 2.0 - 1.0) + uUpwards * (at.y * 2.0 - 1.0);
    vec3 lit = 1.0 - exp(-(uCloudSun * of.x + uCloudSky * of.y));
    lit = throughAir(lit, uFrom + normalize(ray) * (of.z * 1000.0));
    shown = vec4(lit * c.a, c.a);
  }
`;

/* --------------------------------------------------- laying it on the world */

const LAY_VERT = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  attribute float aCoats;
  varying vec2 vAt;
  varying float vCoat;
  varying float vCoats;
  void main() {
    vAt = position.xy * 0.5 + 0.5;
    vCoat = float(gl_InstanceID);
    vCoats = aCoats;
    // No more of them than this part of the screen takes. See cloudCells.js.
    gl_Position = vCoat < aCoats ? vec4(position.xy, 0.0, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

/**
 * How many coats the clouds are laid on in.
 *
 * A picture of a cloud has one distance at each point of it, and a mountain that
 * runs up into one is either in front of that or behind it. So the edge between
 * them was a line, cut in steps the size of the small picture's squares, with
 * holes in it. Laid on in four, each a quarter of the whole and each a little
 * further off, a slope going into a cloud takes the coats one after another and
 * is lost in it, with a grain to it where one coat ends that is too fine and too
 * even to look like anything. Where nothing is in the way the four come to
 * exactly the one, and where nothing can be one is all that is laid.
 */
const COATS = 4;

const LAY_FRAG = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_fragment>
  varying vec2 vAt;
  varying float vCoat;
  varying float vCoats;
  uniform sampler2D uEven;
  uniform sampler2D uEvenFar;
  /** From a place on the screen to one on those two: times, plus. */
  uniform vec4 uEvenAt;
  uniform vec3 uAhead;
  uniform vec3 uAcross;
  uniform vec3 uUpwards;
  ${DITHER_GLSL}
  ${GRAIN_GLSL}

  void main() {
    vec2 at = vAt * uEvenAt.xy + uEvenAt.zw;
    vec4 c = texture2D(uEven, at);
    if (c.a < 0.003) discard;
    vec2 wide = texture2D(uEvenFar, at).rg;
    float behind = wide.r / wide.g * 1000.0;
    float speck = grainAt(gl_FragCoord.xy) - 0.5;
    bool all = vCoats < 1.5;
    if (!all) behind += (vCoat - ${((COATS - 1) / 2).toFixed(1)} + speck) * min(110.0, behind * 0.125);
    // uAhead is one metre long straight ahead, so this is how far ahead of the
    // camera it is, which is what the depth of everything else is measured by.
    vec3 ray = uAhead + uAcross * (vAt.x * 2.0 - 1.0) + uUpwards * (vAt.y * 2.0 - 1.0);
    float deep = behind / length(ray);
    #ifdef USE_LOGARITHMIC_DEPTH_BUFFER
      gl_FragDepth = clamp(log2(1.0 + deep) * logDepthBufFC * 0.5, 0.0, 1.0);
    #else
      gl_FragDepth = 0.0;
    #endif
    float coat = min(1.0, c.a);
    if (!all) { coat /= ${COATS.toFixed(1)}; coat /= 1.0 - vCoat * coat; }
    gl_FragColor = vec4(c.rgb / c.a, coat);
    #include <colorspace_fragment>
    gl_FragColor.rgb += dither(gl_FragCoord.xy);
  }
`;

/* ---------------------------------------------------------------- the class */

export class Clouds {
  /**
   * @param {THREE.Scene} scene
   * @param {object} shared see world/shaders.js
   */
  constructor(scene, shared) {
    this.shared = shared;
    this.map = null;
    this.small = null;
    /** And that one evened out, in colour. */
    this.even = null;
    /** Where the layer's flat underside is, metres above the sea. */
    this.base = BASE_M;
    this.wantBase = BASE_M;
    this.looked = -Infinity;
    this.arrived = -Infinity;
    this.size = new THREE.Vector2();
    const view = {
      uFrom: { value: new THREE.Vector3() },
      uAhead: { value: new THREE.Vector3() },
      uAcross: { value: new THREE.Vector3() },
      uUpwards: { value: new THREE.Vector3() },
    };
    this.view = view;
    /** Which part of the screen there is any point in drawing them on. */
    this.cells = new CloudCells();
    this.walk = new THREE.ShaderMaterial({
      vertexShader: CELLS_VERT,
      fragmentShader: WALK_FRAG,
      depthTest: false,
      depthWrite: false,
      uniforms: {
        ...view,
        ...cloudUniforms(shared),
        uSunDir: shared.uSunDir,
        uBend: { value: 0 },
        uPixel: { value: 0.001 },
        uBoil: { value: 0 },
        uBlanket: { value: 0 },
        uThrough: { value: 0 },
        uBillows: { value: null },
        uGrain: { value: grainTexture() },
      },
    });
    this.evenOut = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: CELLS_VERT,
      fragmentShader: EVEN_FRAG,
      depthTest: false,
      depthWrite: false,
      blending: THREE.NoBlending,
      uniforms: {
        ...view,
        ...airUniforms(shared),
        uSunDir: shared.uSunDir,
        uFogDensity: shared.uFogDensity,
        uFogEnabled: shared.uFogEnabled,
        uSmall: { value: null },
        uSmallStep: { value: new THREE.Vector2() },
        uCloudSun: { value: new THREE.Color() },
        uCloudSky: { value: new THREE.Color() },
      },
    });
    this.lay = wearLook(new THREE.ShaderMaterial({
      vertexShader: LAY_VERT,
      fragmentShader: LAY_FRAG,
      transparent: true,
      depthWrite: false,
      uniforms: {
        uAhead: view.uAhead,
        uAcross: view.uAcross,
        uUpwards: view.uUpwards,
        uEven: { value: null },
        uEvenFar: { value: null },
        uEvenAt: { value: new THREE.Vector4() },
        uGrain: { value: grainTexture() },
      },
    }));
    const once = this.cells.geometry();
    this.walked = new THREE.Mesh(once, this.walk);
    this.evened = new THREE.Mesh(once, this.evenOut);
    this.walked.frustumCulled = this.evened.frustumCulled = false;
    this.mesh = new THREE.Mesh(this.cells.geometry(COATS), this.lay);
    this.mesh.name = 'clouds';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    // After the sky, the edge wall and all the ground; before anything else you
    // can see through.
    this.mesh.renderOrder = -0.5;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  /** Whether this machine can draw them. One that cannot keeps the flat deck. */
  static able(renderer) {
    return drawsHalfFloats(renderer);
  }

  /** What the two pictures that are drawn once are drawn with. */
  brushes() {
    return (this.once ??= {
      map: new THREE.ShaderMaterial({
        vertexShader: WHOLE_VERT,
        fragmentShader: MAP_FRAG,
        depthTest: false,
        depthWrite: false,
        uniforms: { uMiddle: { value: 0.101 }, uSpread: { value: 0.292 } },
      }),
      slice: new THREE.ShaderMaterial({
        vertexShader: WHOLE_VERT,
        fragmentShader: BILLOW_FRAG,
        depthTest: false,
        depthWrite: false,
        uniforms: { uSlice: { value: 0 } },
      }),
    });
  }

  /** What they are drawn with, made ahead of the first time. See ahead.js. */
  send(renderer) {
    if (!this.map) sendFor(renderer, this.brushes().map, this.brushes().slice);
    sendFor(renderer, this.walked, this.evened);
  }

  /** The two pictures, drawn once. */
  make(renderer) {
    this.map = new THREE.WebGLRenderTarget(MAP_SIZE, MAP_SIZE, {
      type: THREE.HalfFloatType,
      format: THREE.RGFormat,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearMipmapLinearFilter,
      generateMipmaps: true,
      depthBuffer: false,
    });
    const { map, slice } = this.brushes();
    drawInto(renderer, this.map, map);
    map.dispose();

    this.billows = new THREE.WebGL3DRenderTarget(BILLOW_SIZE, BILLOW_SIZE, BILLOW_SIZE, {
      type: THREE.UnsignedByteType,
      format: THREE.RedFormat,
      depthBuffer: false,
    });
    const block = this.billows.texture;
    block.wrapS = block.wrapT = block.wrapR = THREE.RepeatWrapping;
    block.magFilter = THREE.LinearFilter;
    block.minFilter = THREE.LinearMipmapLinearFilter;
    for (let i = 0; i < BILLOW_SIZE; i++) {
      slice.uniforms.uSlice.value = (i + 0.5) / BILLOW_SIZE;
      // Its smaller copies are made from all of it, so only after the last.
      block.generateMipmaps = i === BILLOW_SIZE - 1;
      drawInto(renderer, this.billows, slice, i);
    }
    slice.dispose();
    this.once = null;

    this.shared.uCloudMap.value = this.map.texture;
    this.walk.uniforms.uBillows.value = block;
  }

  /**
   * How high the layer is here: over low country where it always was, and over
   * high country clear of most of it, because cloud forms so far above the
   * ground and not above the sea. It looks at the land round about every second
   * and moves to suit too slowly to see; after a jump it is simply there.
   */
  settleBase(at, terrain, seconds, jumped) {
    const now = performance.now();
    if (jumped) this.arrived = now;
    if (jumped || now - this.looked > 1000) {
      this.looked = now;
      const heights = [];
      for (let ring = 1; ring <= 4; ring++) {
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * Math.PI * 2 + ring;
          const h = terrain.heightAt(at.x + Math.cos(a) * ring * 5000, at.z + Math.sin(a) * ring * 5000);
          if (Number.isFinite(h)) heights.push(h);
        }
      }
      heights.sort((a, b) => a - b);
      const high = (share) => heights[Math.floor(heights.length * share)];
      if (heights.length) this.wantBase = Math.max(BASE_M, high(0.5) + ABOVE_LAND_M, high(0.9) + ABOVE_HIGH_LAND_M);
    }
    const off = this.wantBase - this.base;
    this.base = now - this.arrived < ARRIVING_S * 1000
      ? this.wantBase
      : this.base + clamp(off, -BASE_DRIFT * seconds, BASE_DRIFT * seconds);
  }

  /**
   * Once a frame, before the frame that shows them.
   *
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.PerspectiveCamera} camera
   * @param {object} now cover and rain (nought to one), time (the weather's own
   *   clock), pinned (world/pinned.js), terrain, sunlight and sky (the light up
   *   there, as light and not as colour), things and sure (what else is solid and
   *   may be up there, and whether that is all: see cloudCells.js)
   */
  update(renderer, camera, now) {
    const { shared } = this;
    const { cover, rain, time, pinned, terrain, sunlight, sky, things = [], sure = false } = now;
    const some = LOOK.clouds && cover > 0.02;
    this.mesh.visible = some;
    shared.uCloudLayer.value.w = some ? 1 : 0;
    if (!some) return;
    if (!this.map) this.make(renderer);

    const at = camera.position;
    const seconds = clamp(time - (this.time ?? time), 0, 1);
    const jumped = this.time === undefined || !this.was || Math.hypot(pinned.x + at.x - this.was.x, pinned.z + at.z - this.was.z) > 5000;
    this.time = time;
    (this.was ??= { x: 0, z: 0 }).x = pinned.x + at.x;
    this.was.z = pinned.z + at.z;
    this.settleBase(at, terrain, seconds, jumped);

    const layer = cloudLayer(cover, rain);
    // From above them they cover nothing: the peaks that stand out are in the sun.
    const over = 1 - smoothstep(this.base, this.base + layer.tall, at.y);
    shared.uCloudLayer.value.set(this.base, layer.tall, layer.edge, 1 + layer.blanket * over);
    shared.uCloudHeight.value = this.base;
    const wrap = (v) => ((v % MAP_METRES) + MAP_METRES) % MAP_METRES;
    shared.uCloudShift.value.set(wrap(pinned.x - CLOUD_DRIFT.x * time), wrap(pinned.z - CLOUD_DRIFT.z * time));

    // The camera, as a way to turn a place on the picture into a direction.
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    const { uFrom, uAhead, uAcross, uUpwards } = this.view;
    uFrom.value.copy(at);
    uAhead.value.set(-m[8], -m[9], -m[10]);
    uAcross.value.set(m[0], m[1], m[2]).divideScalar(p[0]);
    uUpwards.value.set(m[4], m[5], m[6]).divideScalar(p[5]);

    renderer.getDrawingBufferSize(this.size);
    const share = Math.min(0.5, Math.sqrt(MOST_PIXELS / Math.max(1, this.size.x * this.size.y)));
    const w = Math.max(16, Math.round(this.size.x * share));
    const h = Math.max(16, Math.round(this.size.y * share));
    if (!this.small) {
      this.small = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
      });
      this.even = new THREE.WebGLRenderTarget(w * 2 + 1, h * 2 + 1, {
        count: 2,
        type: THREE.HalfFloatType,
        format: THREE.RGBAFormat,
        depthBuffer: false,
      });
      this.even.textures[1].format = THREE.RGFormat;
    } else if (this.small.width !== w || this.small.height !== h) {
      this.small.setSize(w, h);
      this.even.setSize(w * 2 + 1, h * 2 + 1);
    }

    const u = this.walk.uniforms;
    u.uBend.value = shared.uCurvature.value / (2 * shared.uEarthRadius.value);
    u.uPixel.value = (2 * uUpwards.value.length()) / h;
    u.uBoil.value = (time * 1.2) % BILLOW_METRES;
    u.uBlanket.value = layer.blanket;
    u.uThrough.value = 0.65 * smoothstep(0.05, 0.35, shared.uSunDir.value.y);
    const e = this.evenOut.uniforms;
    e.uSmall.value = this.small.texture;
    e.uSmallStep.value.set(1 / w, 1 / h);
    e.uCloudSun.value.setRGB(...sunlight);
    e.uCloudSky.value.setRGB(...sky);
    const l = this.lay.uniforms;
    [l.uEven.value, l.uEvenFar.value] = this.even.textures;
    const across = 1 / (w * 2 + 1);
    const down = 1 / (h * 2 + 1);
    l.uEvenAt.value.set(w * 2 * across, h * 2 * down, across / 2, down / 2);
    const shines = 0.4 * (1 + layer.blanket * (u.uThrough.value - 1));
    shared.uCloudSheen.value.setRGB(...sunlight.map((v, c) => v * shines + sky[c] * [0.7, 0.85, 1.1][c]));
    shared.uCloudShade.value = cloudShade(cover);
    if (renderer.xr?.isPresenting) this.cells.whole();
    else {
      const sees = (this.sees ??= {});
      sees.eye = uFrom.value;
      sees.floor = this.base - UNDER_M;
      sees.roof = this.base + highestOf(layer.tall);
      sees.far = FAR_M * GONE_AT;
      sees.bend = u.uBend.value;
      sees.entry = u.uPixel.value;
      this.cells.sort(this.view, sees, terrain.drawn ?? [], things, sure);
    }
    this.mesh.visible = this.cells.some;
    if (!this.cells.some) return;
    drawMesh(renderer, this.small, this.walked);
    drawMesh(renderer, this.even, this.evened);
  }

  dispose() {
    for (const thing of [this.map, this.billows, this.small, this.even, this.walk, this.evenOut, this.lay]) thing?.dispose();
    this.mesh.geometry.dispose();
    this.walked.geometry.dispose();
    this.mesh.parent?.remove(this.mesh);
  }
}
