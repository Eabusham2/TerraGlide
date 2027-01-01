import * as THREE from '../../vendor/three/three.module.js';
import { clamp, damp, smoothstep } from '../core/math.js';
import { NO_SNOW_M, SNOW_DEEPEST_M, SNOW_PER_M, snowDepthAt, snowStartsAt } from '../geo/snowCover.js';
import { drawMesh, drawsHalfFloats, sendFor } from './offscreen.js';

/**
 * Real snow: a layer lying on the ground that you can walk into.
 *
 * It used to be paint. Ground above a line was tinted up to 45% white, and what
 * that looks like is a photograph left in the sun. Now there is something there:
 * the ground is lifted by as much snow as is lying on it (snowCover.js says how
 * much that is), you stand on top of the lift, and your feet press it down.
 *
 * Three parts. The layer itself is the ground's own mesh, moved up in the vertex
 * shader, so there is no second surface to fight it and no edge where one would
 * stop. What has been trodden into it is a small picture of the ground round
 * you, seen from above, holding how far down the snow is pressed at each spot.
 * And the ground's fragment shader looks down through the layer along your line
 * of sight until it meets the snow that is left, which is what makes a footprint
 * a hole with walls, and lets your own boots be seen standing in it.
 *
 * A print is not a drawing that fades. It is kept as what it is — where, how
 * wide, how deep, when — and drawn again at its age: the walls slump, the floor
 * comes up and it closes from the sides in, faster while more is falling.
 */

/** How long a print takes to close, seconds. */
export const CLOSES_S = 100;
/** And how much faster while it is snowing. */
const SNOWING_CLOSES = 2.5;
/** How many prints and pieces of furrow are kept. The oldest goes first. */
const MARKS = 720;
/** Sizes a grown person's boots and legs would have, as shares of their height. */
const BOOT = { heel: 0.052, ball: 0.055, wide: 0.029, aside: 0.052, out: 0.12 };
const LEG = { wide: 0.046, aside: 0.067, toe: 0.083 };
/**
 * A foot leaves a boot's hole, and once the shin has gone in after it a leg's. This
 * is how much of a leg's, by how deep it is as a share of a height. In a boot's hole
 * the leg stood in whole snow, with a slit of it to be seen below.
 */
const legIn = (deep) => smoothstep(0.03, 0.08, deep);
const holeWide = (deep) => BOOT.wide + (LEG.wide - BOOT.wide) * legIn(deep);
const holeAside = (deep) => BOOT.aside + (LEG.aside - BOOT.aside) * legIn(deep);
/** How far a boot goes in before you have sunk at all, as a share of what there is. */
const CRUST = 0.22;
/** How much further in each step takes you, and each second of standing still. */
const SINKS_A_STEP = 0.06;
const SINKS_A_SECOND = 0.01;
/**
 * When a leg no longer comes clear of the snow between steps: once you have sunk
 * half way, and are in it by this share of your height, which is fourteen
 * centimetres. Before that you leave footprints, however deep it lies, each a
 * little deeper than the last. After it you plough, and each leg leaves a furrow.
 */
const SUNK = 0.5;
const PLOUGHS_AT = 0.076;
/** How much of the way out one jump gets you, once you are ploughing. */
export const JUMP_CLIMBS = 0.4;
/** Nobody goes in further than this share of their height. */
const TO_THE_KNEE = 0.3;
/** A landing faster than this drives you in, metres a second. An ordinary jump lands slower. */
const HARD_LANDING = 12;
/** Straight sides on a furrow for this far before it is taken as the next piece, metres. */
const PIECE_M = 0.4;

/** How far off a print is still looked down into, metres. */
export const PRINTS_TO_M = 60;
/** How far round the middle of the picture is drawn at its finest, metres: see trodden() below. */
const FINE_M = 6;
/** How often all of the picture is drawn again, and for how long what you waded through is still falling in, seconds. */
const WHOLE_EVERY_S = 0.12;
const FALLS_IN_S = 0.8;
/** How far the middle may be from you before the picture is laid out again round you. */
const RELAY_M = 1.2;

/* ---------------------------------------------------------------- the ground */

/** How deep it lies at a height: snowDepthAt, to the letter. For both halves of the ground's shader. */
export const SNOW_DEPTH_GLSL = /* glsl */ `
  uniform float uSnowLine;
  float snowDepth(float height) {
    return clamp((height - uSnowLine) * ${SNOW_PER_M.toFixed(6)}, 0.0, ${SNOW_DEEPEST_M.toFixed(3)}) * smoothstep(0.5, 2.5, height);
  }
`;

/** Lumps the size of one, between nought and one, and which way they slope. The same ones every time. */
const LUMPS_GLSL = /* glsl */ `
  vec3 lumps(vec2 p) {
    vec2 i = floor(p);
    vec2 f = p - i;
    vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    // One number for each corner of the cell, as good as drawn from a hat. A step to
    // the next one is an addition: multiplying out all four took twice as long.
    const uvec2 STEP = uvec2(1597334673u, 3812015801u);
    uvec2 near = uvec2(ivec2(i)) * STEP;
    uvec2 far = near + STEP;
    uvec4 drawn = (uvec4(near.x, far.x, near.x, far.x) ^ uvec4(near.yy, far.yy)) * STEP.x;
    vec4 at = vec4(drawn >> 8) / 16777216.0;
    float a = at.x;
    float b = at.y - a;
    float d = at.z - a;
    float e = at.w - a - b - d;
    return vec3(a + b * u.x + d * u.y + e * u.x * u.y, du * (vec2(b, d) + e * u.yx));
  }
`;

/**
 * What has been trodden into it, and what is left to see.
 *
 * The picture is not laid out evenly. A print is a few centimetres of detail at
 * your feet and nothing much at thirty metres, so the ground is squeezed towards
 * the rim the further out it is: a texel is a centimetre across in the middle,
 * and the whole of the trail behind you is in the one picture however long it is.
 */
export const SNOW_TRAIL_GLSL = /* glsl */ `
  uniform sampler2D uTrail;
  // Where its middle is, how far round that is at its finest, and whether there is anything in it.
  uniform vec4 uTrailAt;
  // How far the world's origin has moved, so that what is fixed to the snow stays fixed to it.
  uniform vec2 uSnowPin;
  const float PRINTS_TO_M = ${PRINTS_TO_M.toFixed(1)};
${LUMPS_GLSL}
  vec2 trailSpot(vec2 xz) {
    vec2 p = xz - uTrailAt.xy;
    return 0.5 + 0.5 * p / (length(p) + uTrailAt.z);
  }
  /**
   * x: how far down the snow is pressed here, metres. y: how far up it has been
   * pushed. Evened out over 2 to the power of \`level\` texels.
   */
  vec2 trodden(vec2 xz, float level) {
    return textureLod(uTrail, trailSpot(xz), level).xy;
  }
  /**
   * The same, without the corners a picture has between its texels: a cubic
   * through the sixteen round about, in four taps. A straight wall across a
   * square grid is a staircase otherwise, and by a low sun every stair shows.
   */
  vec2 troddenSmooth(vec2 xz, float level) {
    vec2 size = vec2(textureSize(uTrail, int(level)));
    vec2 st = trailSpot(xz) * size - 0.5;
    vec2 i = floor(st);
    vec2 f = st - i;
    vec2 g = 1.0 - f;
    vec2 w1 = (4.0 - 6.0 * f * f + 3.0 * f * f * f) / 6.0;
    vec2 w3 = f * f * f / 6.0;
    vec2 g0 = g * g * g / 6.0 + w1;
    vec2 g1 = 1.0 - g0;
    vec4 at = vec4(i - 0.5 + w1 / g0, i + 1.5 + w3 / g1) / size.xyxy;
    return g0.y * (g0.x * textureLod(uTrail, at.xy, level).xy + g1.x * textureLod(uTrail, at.zy, level).xy)
      + g1.y * (g0.x * textureLod(uTrail, at.xw, level).xy + g1.x * textureLod(uTrail, at.zw, level).xy);
  }
  /** How far across a texel is here, metres. */
  float trailTexel(vec2 xz) {
    float r = length(xz - uTrailAt.xy) + uTrailAt.z;
    return 2.0 * r * r / (uTrailAt.z * float(textureSize(uTrail, 0).x));
  }
  /** The snow's own top, against where it would be if nobody had come by. */
  float snowTop(vec2 t) {
    return t.y * (1.0 - smoothstep(0.0, 0.03, t.x)) - t.x;
  }
  /** Whether anybody has trodden within a hand's breadth of here, which is as far as the shadow of a rim is long. */
  bool troddenNear(vec2 xz) {
    float r = length(xz - uTrailAt.xy);
    float texel = 2.0 * (r + uTrailAt.z) / float(textureSize(uTrail, 0).x);
    vec2 t = textureLod(uTrail, trailSpot(xz), floor(clamp(log2(0.15 / texel), 1.0, 8.0) + 0.5)).xy;
    return t.x + t.y > 5e-5;
  }

  #ifdef SNOW_TRAIL
  /** What is left of the snow where a line of sight meets it. */
  struct Footing {
    float on;     // how far on from where it came in at the top, metres
    float down;   // how far under the top that is
    vec2 at;      // over which spot
    vec3 top;     // which way it faces
    float hollow; // how much of the sky it sees
    float sunIn;  // and of the sun
  };

  /**
   * The ground is drawn at the top of the snow, so from there the line of sight
   * goes on down until it meets what is left: the wall of a print, or its floor.
   * Where the top is whole there is nothing to look down into.
   *
   * There is one loop where three would be plainer, and each kind of read of the
   * picture is written down once: merely having them in a shader takes time.
   */
  Footing lookInto(vec3 from, vec3 n, float all) {
    Footing foot = Footing(0.0, 0.0, from.xz, n, 1.0, 1.0);
    vec3 ray = from - cameraPosition;
    float away = length(ray);
    if (all <= 0.0 || away > PRINTS_TO_M || !troddenNear(from.xz)) return foot;
    ray /= max(away, 1e-3);
    float fall = max(-dot(n, ray) / max(n.y, 0.2), 0.03);
    float reach = min(all / fall, 5.0);
    // Short strides to begin with and longer ones the further on it is: with your
    // eyes low it is the thin top of a wall that you see first, and at even strides
    // it was stepped over at every other line of the screen. Each look is as wide
    // as the stride to it, so that nothing falls between two of them.
    float along = max(length(ray.xz), 1e-3);
    float texel = trailTexel(from.xz);
    float stride = 0.0;
    float level = 0.0;
    float t = 0.0;
    for (int i = 0; i < 56; i++) {
      if (t > reach || t * fall >= min(trodden(from.xz + ray.xz * t, level).x, all)) break;
      stride = min(max(0.012, 0.7 * texel) / along + 0.07 * t, 0.25 * reach);
      level = log2(max(stride * along / texel, 1.0));
      t += stride;
    }
    // Five looks to find where between the last two strides, if there were any,
    // and four round about for the way it slopes, and for how far it is heaped up.
    float over = max(t - stride, 0.0);
    float e = max(0.8 * texel * exp2(level), max(0.010, away * 0.0012));
    vec2 up = vec2(0.0);
    float heaped = 0.0;
    for (int i = t > 0.0 ? 0 : 5; i < 9; i++) {
      bool finding = i < 5;
      float mid = finding ? 0.5 * (over + t) : t;
      vec2 aside = finding ? vec2(0.0) : (i < 7 ? vec2(1.0, 0.0) : vec2(0.0, 1.0)) * (i == 5 || i == 7 ? 1.0 : -1.0);
      vec2 is = troddenSmooth(from.xz + ray.xz * mid + aside * e, level);
      if (finding) {
        if (mid * fall < min(is.x, all)) over = mid;
        else t = mid;
      } else {
        up += aside * snowTop(is);
        heaped += 0.25 * (snowTop(is) + is.x);
      }
    }
    up /= 2.0 * e;
    foot.on = t;
    foot.down = t * fall;
    foot.at += ray.xz * t;
    foot.top = normalize(n + vec3(-up.x, 0.0, -up.y) * n.y);
    // Down there it sees less of the sky, and the sun only over the edge.
    foot.hollow = 1.0 - 0.55 * foot.down / (foot.down + 0.10);
    // Eight looks at what stands in its way, each as wide as the stride to it, and
    // from two sizes of the picture where that is in between. Read as a picture is
    // read, the corners between its texels were a row of teeth down the wall. And
    // against how high it stands itself: the crest of a rim was in its own shade,
    // wherever it was high enough, which was a line of stitches along a furrow.
    float flatSun = max(length(uSunDir.xz), 1e-3);
    float buried = 0.0;
    vec2 near = vec2(0.0);
    for (int i = 2; i < 18; i++) {
      bool finer = i % 2 == 0;
      float far = float(i / 2);
      float s = 0.009 * far * far + 0.012;
      float wide = log2(max(0.018 * far / texel, 1.0));
      float coarse = smoothstep(0.5, 1.0, fract(wide));
      if (finer || coarse > 0.0) {
        vec2 is = troddenSmooth(foot.at + uSunDir.xz / flatSun * s, floor(wide) + (finer ? 0.0 : 1.0));
        near = finer ? is : mix(near, is, coarse);
      }
      if (!finer) buried = max(buried, foot.down - heaped - s * max(uSunDir.y, 0.0) / flatSun + snowTop(near));
    }
    // Light finds its way through the top of a wall of it.
    foot.sunIn = 1.0 - smoothstep(0.0, 0.03 + 0.3 * foot.down, buried);
    return foot;
  }
  #endif
`;

/** The uniforms the ground's shader reads. */
export function snowUniforms(shared) {
  return { uSnowLine: shared.uSnowLine, uTrail: shared.uTrail, uTrailAt: shared.uTrailAt, uSnowPin: shared.uSnowPin };
}

/**
 * How far from the side of a mark the ground's shader can still see any of it,
 * metres, for a mark this far from the middle of a picture this many texels across.
 *
 * A mark is drawn with room for its walls and its rim (MARK_VERT), and troddenNear
 * looks for it in a smaller copy of the picture, where it has spread by up to a
 * texel and a half of that copy. Both grow with the distance, as the texels do.
 *
 * @param {number} [room] how much that is, for one this deep and this old: see roomFor
 */
export function trailReachM(r, size, room = ROOM_MOST_M) {
  const drawn = room + (4 * (r + FINE_M) ** 2) / (FINE_M * size);
  const out = r + drawn + FINE_M;
  // A texel and a half, corner to corner, of the copy it looks in: a hand's breadth
  // to a texel near by, and never finer than every other texel of the whole.
  const coarse = (10.4 / size) * (out / FINE_M);
  return drawn + Math.max(out * (0.39 / FINE_M), coarse < 1 ? out / (1 - coarse) - out : Infinity);
}

/* ----------------------------------------------------------------- the trail */

/** How much room there is round a mark for its walls and its rim, metres: as MARK_VERT has it, to the letter. */
export function roomFor(deep, old, boot) {
  return 0.12 + 2.4 * ((boot ? 0.009 + 0.05 * deep : 0.025 + 0.16 * deep) + 0.075 * old);
}
/** And for none is there more than this, with a little to spare. */
const ROOM_MOST_M = 0.55;

/** How far the wall of a mark runs out, metres: fresh, and then as it slumps. */
const SLUMP_GLSL = /* glsl */ `
  float slump(float deep, float old, bool boot) {
    // Fresh, a boot leaves an edge and a leg leaves a slope: the deeper, the more
    // of it falls back in.
    return (boot ? 0.009 + 0.05 * deep : 0.025 + 0.16 * deep) + 0.075 * old;
  }
`;

const MARK_VERT = /* glsl */ `
  attribute vec4 ends;
  attribute vec4 mark;
  attribute vec2 slide;
  uniform vec4 uAt;
  uniform float uNow;
  flat varying vec4 vEnds;
  flat varying vec4 vMark;
${SLUMP_GLSL}
  void main() {
    float old = (uNow - mark.z) / ${CLOSES_S.toFixed(1)};
    vMark = vec4(mark.xy, old, mark.w);
    vEnds = ends;
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    if (mark.x > 0.0 && old < 1.0) {
      // Snow on a slope goes down it as it settles.
      vEnds = ends - uAt.xyxy + slide.xyxy * old;
      vec2 along = vEnds.zw - vEnds.xy;
      float far = length(along);
      along = far > 1e-4 ? along / far : vec2(0.0, 1.0);
      vec2 mid = 0.5 * (vEnds.xy + vEnds.zw);
      // Room for the walls, the rim and a texel or two, whatever a texel is out here.
      float room = mark.y + 0.12 + 2.4 * slump(mark.x, old, mark.w < 0.5) + 4.0 * (length(mid) + uAt.z) * (length(mid) + uAt.z) / (uAt.z * uAt.w);
      vec2 p = mid + along * position.x * (0.5 * far + room) + vec2(-along.y, along.x) * position.y * room;
      gl_Position = vec4(p / (length(p) + uAt.z), 0.0, 1.0);
    }
  }
`;

const MARK_FRAG = /* glsl */ `
  precision highp float;
  precision highp int;
  uniform vec4 uAt;
  uniform vec2 uPin;
  flat varying vec4 vEnds;
  flat varying vec4 vMark;
${LUMPS_GLSL}
${SLUMP_GLSL}
  void main() {
    // Where on the ground this texel is: trailSpot, the other way round.
    vec2 q = gl_FragCoord.xy / uAt.w * 2.0 - 1.0;
    float r = length(q);
    if (r > 0.995) discard;
    vec2 p = q * uAt.z / (1.0 - r);
    float texel = 2.0 * (length(p) + uAt.z) * (length(p) + uAt.z) / (uAt.z * uAt.w);

    vec2 a = vEnds.xy;
    vec2 ab = vEnds.zw - a;
    float h = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    float old = clamp(vMark.z, 0.0, 1.0);
    bool boot = vMark.w < 0.5;
    // Snow does not tear in a straight line. Crumbs, where the picture is fine
    // enough to hold them, and not in rows with the compass: walking due north
    // they were teeth, as even as a saw's.
    vec2 on = mat2(0.82, 0.57, -0.57, 0.82) * (p + uAt.xy - uPin);
    float fine = 1.0 - smoothstep(0.018, 0.045, texel);
    float crumbs = fine > 0.0 ? mix(0.5, boot ? 0.7 * lumps(on * 14.0).x + 0.3 * lumps(on * 37.0).x : 0.86 * lumps(on * 2.3).x + 0.14 * lumps(on * 7.1).x, fine) : 0.5;
    // A boot is narrower at the heel and at the waist. A leg is as wide as a leg.
    float waist = 1.0 - smoothstep(0.0, 0.26, abs(h - 0.36));
    float wide = vMark.y * (boot ? mix(0.86, 1.0, h) - 0.16 * waist * (1.0 - old) : 1.0) * (1.0 - 0.35 * old);
    float d = length(p - a - ab * h) - wide + (crumbs - 0.5) * (boot ? 0.008 : 0.018) * (1.0 - 0.6 * old);
    // While a leg stands in it a furrow is as wide as the leg down to its floor. It
    // falls in behind: with the slope there from the first the leg ended in a point.
    float held = boot ? 0.0 : (1.0 - smoothstep(0.0, 0.007, old)) * (1.0 - smoothstep(0.26, 0.75, length(p - vEnds.zw)));
    float soft = max(slump(vMark.x, old, boot) * (1.0 - 0.75 * held), 1.4 * texel);
    float deep = vMark.x * (boot ? 1.0 : mix(vMark.w - 1.0, 1.0, h)) * (1.0 - smoothstep(0.04, 1.0, old));
    // The floor of a print is the sole that made it, and the floor of a furrow is what fell in.
    deep *= boot
      ? 1.0 - (1.0 - old) * (0.16 * waist + fine * min(0.10, 0.004 / max(vMark.x, 1e-3)) * (1.0 + sin((dot(p - a, ab) / max(length(ab), 1e-3)) * 230.0)))
      : 0.86 - 0.16 * crumbs;
    float down = deep * (1.0 - smoothstep(-soft, soft * 0.6, d));
    // What was in the way has gone somewhere: up, on either side, in lumps. Low
    // ones, or the shadow of it down the wall has teeth.
    float off = (d - 0.020 - 0.8 * soft) / (0.034 + 0.55 * soft);
    float up = min(0.16 * vMark.x, 0.022) * (0.7 + 0.6 * crumbs) * exp(-off * off) * (1.0 - old) * (1.0 - old);
    gl_FragColor = vec4(down, up, 0.0, 1.0);
  }
`;

/** Every print there is, as what it is and not as a picture of it. */
export class Trail {
  constructor(size = MARKS) {
    this.size = size;
    /** Heel to ball for a boot, one end to the other for a furrow: x, z, x, z. */
    this.ends = new Float32Array(size * 4);
    /**
     * How deep, how wide from the middle to the side, when, and which: 0 a boot,
     * and for a furrow 1 and how deep it starts, as a share of how deep it ends.
     * You go in deeper all the time, and a piece of furrow as deep all along as
     * where it ended had a step up to it at every join.
     */
    this.marks = new Float32Array(size * 4);
    /** How far downhill it will have gone by the time it has closed: x, z. */
    this.slides = new Float32Array(size * 2);
    this.next = 0;
    this.newest = -Infinity;
    /** Which have changed, or all of them, for whoever draws it to clear. */
    this.touched = new Set();
    this.moved = false;
  }

  /** Press something into the snow. Returns its number, for stretching it. */
  press(ax, az, bx, bz, depth, wide, now, furrow = false, slide = null) {
    const i = this.next;
    this.next = (this.next + 1) % this.size;
    this.ends.set([ax, az, bx, bz], i * 4);
    this.marks.set([depth, wide, now, furrow ? 2 : 0], i * 4);
    this.slides[i * 2] = slide?.x ?? 0;
    this.slides[i * 2 + 1] = slide?.z ?? 0;
    this.newest = Math.max(this.newest, now);
    this.touched.add(i);
    return i;
  }

  /** The same mark, further on or further down, and no narrower than `wide`. */
  stretch(i, bx, bz, depth, now, wide = 0) {
    const m = i * 4;
    this.marks[m + 1] = Math.max(this.marks[m + 1], wide);
    this.ends[m + 2] = bx;
    this.ends[m + 3] = bz;
    if (depth > this.marks[m]) {
      if (this.marks[m + 3] > 0) this.marks[m + 3] = 1 + ((this.marks[m + 3] - 1) * this.marks[m]) / depth;
      this.marks[m] = depth;
    }
    this.marks[m + 2] = now;
    this.newest = Math.max(this.newest, now);
    this.touched.add(i);
  }

  /** How far down a spot is still pressed: what the shader draws, for the tests and for nobody else. */
  depthAt(x, z, now) {
    let most = 0;
    for (let i = 0; i < this.size; i++) {
      const [depth, wide, born, kind] = this.marks.subarray(i * 4, i * 4 + 4);
      const old = (now - born) / CLOSES_S;
      if (!(depth > 0) || old >= 1) continue;
      const [ax, az, bx, bz] = this.ends.subarray(i * 4, i * 4 + 4);
      const dx = bx - ax;
      const dz = bz - az;
      const h = clamp(((x - ax) * dx + (z - az) * dz) / Math.max(1e-6, dx * dx + dz * dz), 0, 1);
      if (Math.hypot(x - ax - dx * h, z - az - dz * h) > wide * (1 - 0.35 * old)) continue;
      const share = kind > 0 ? kind - 1 + (2 - kind) * h : 1;
      most = Math.max(most, depth * share * (1 - smoothstep(0.04, 1, old)));
    }
    return most;
  }

  /** How far on its way to being closed a mark is, 0 to 1. */
  age(i, now) {
    return this.marks[i * 4] > 0 ? Math.min(1, (now - this.marks[i * 4 + 2]) / CLOSES_S) : 1;
  }

  /** Whether any of it is still open. */
  open(now) {
    return now - this.newest < CLOSES_S;
  }

  /** The world's origin has moved, and the prints stay where they are. */
  shift(dx, dz) {
    for (let i = 0; i < this.size * 2; i++) {
      this.ends[i * 2] += dx;
      this.ends[i * 2 + 1] += dz;
    }
    this.moved = true;
  }

  forget() {
    this.marks.fill(0);
    this.next = 0;
    this.newest = -Infinity;
    this.moved = true;
  }

  /**
   * Which part of the picture a mark is in, as MARK_VERT has it: from the left and from the
   * bottom, to the right and to the top, in texels. Nothing, if it has closed.
   *
   * @param {{x: number, y: number}} at round where the picture is laid out
   * @param {number} size how many texels across it is
   */
  spotOf(i, now, at, size) {
    const [deep, wide, born, kind] = this.marks.subarray(i * 4, i * 4 + 4);
    const old = (now - born) / CLOSES_S;
    if (!(deep > 0) || old >= 1) return null;
    const ax = this.ends[i * 4] - at.x + this.slides[i * 2] * old;
    const az = this.ends[i * 4 + 1] - at.y + this.slides[i * 2 + 1] * old;
    const bx = this.ends[i * 4 + 2] - at.x + this.slides[i * 2] * old;
    const bz = this.ends[i * 4 + 3] - at.y + this.slides[i * 2 + 1] * old;
    const far = Math.hypot(bx - ax, bz - az);
    const tx = far > 1e-4 ? (bx - ax) / far : 0;
    const tz = far > 1e-4 ? (bz - az) / far : 1;
    const midX = (ax + bx) / 2;
    const midZ = (az + bz) / 2;
    const room = wide + roomFor(deep, old, kind < 0.5) + (4 * (Math.hypot(midX, midZ) + FINE_M) ** 2) / (FINE_M * size);
    const spot = [size, size, 0, 0];
    for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const x = midX + tx * u * (far / 2 + room) - tz * v * room;
      const z = midZ + tz * u * (far / 2 + room) + tx * v * room;
      const r = Math.hypot(x, z) + FINE_M;
      const px = (0.5 + (0.5 * x) / r) * size;
      const py = (0.5 + (0.5 * z) / r) * size;
      spot[0] = Math.min(spot[0], px);
      spot[1] = Math.min(spot[1], py);
      spot[2] = Math.max(spot[2], px);
      spot[3] = Math.max(spot[3], py);
    }
    return spot;
  }
}

/* ------------------------------------------------------------- whoever walks */

/** One pair of legs in the snow, and how far in they are. */
class Walker {
  constructor() {
    /** 0 on top of it, 1 as far in as it goes. */
    this.sink = 0;
    /** How far down the feet are pressed, and how far above the bare ground that leaves them, metres. */
    this.pressed = 0;
    this.lift = 0;
    this.ploughing = false;
    this.x = NaN;
    this.z = NaN;
    this.steps = null;
    this.airborne = 0;
    this.fell = 0;
    this.sprung = true;
    this.still = 0;
    /** The marks being made at this moment: under each foot, and behind each leg. */
    this.standing = null;
    this.furrows = null;
  }

  /** Whatever is being made is finished: the next one starts somewhere else. */
  letGo() {
    this.standing = null;
    this.furrows = null;
  }
}

export class Snow {
  /** @param {{size?: () => number}} [how] how many texels across the picture of the trail is, asked when there is first one to draw */
  constructor(shared, { size = () => 1024 } = {}) {
    this.shared = shared;
    this.pickSize = size;
    this.size = 0;
    this.on = false;
    this.line = NO_SNOW_M;
    /** Counts on faster while it is snowing, so everything closes faster with it. */
    this.clock = 0;
    this.trail = new Trail();
    this.you = new Walker();
    this.others = new Map();
    /** How much of the layer holds here: less on a slope, none on a cliff. */
    this.holds = 1;
    this.serial = null;
    this.drawnAt = -Infinity;
    /** Where in the picture each mark was when it was last drawn. */
    this.spots = [];
  }

  /**
   * Where it lies, once a frame and before anybody moves.
   *
   * @param {number} dt
   * @param {object} what
   * @param {boolean} what.on the setting, on a world that has any
   * @param {number} what.climateLineM
   * @param {object|null} what.seen the observed weather, or null if there is none
   * @param {boolean} what.waiting whether the answer is still on its way
   * @param {number} what.groundM how high the ground is where you are
   */
  lay(dt, { on, climateLineM, seen, waiting, groundM }) {
    if (!on) {
      if (this.on) this.trail.forget();
      this.on = false;
      this.line = NO_SNOW_M;
    } else if (!waiting) {
      const line = snowStartsAt({ climateLineM, here: seen?.snow ?? null, around: seen?.snowAround });
      // Ten centimetres a second at most where you are, so that an answer from
      // the weather service is snow settling and not the ground jumping. The
      // first one of all, and one from too far off to be a change in what lies
      // here, is just how it is.
      const most = this.on ? (0.1 * dt) / SNOW_PER_M : Infinity;
      const near = Math.max(snowDepthAt(groundM, line), snowDepthAt(groundM, this.line)) > 0;
      this.line = near && Math.abs(line - this.line) < 5000 ? this.line + clamp(line - this.line, -most, most) : line;
      this.on = true;
    }
    this.shared.uSnowLine.value = this.line;
    this.clock += dt * (seen?.kind === 'snow' ? SNOWING_CLOSES : 1);
  }

  /** How deep it lies on ground this high, metres. */
  depthAt(heightM) {
    return snowDepthAt(heightM, this.line);
  }

  /** How far above bare ground this high your feet are. The controller adds it to every floor. */
  footing(groundM) {
    const laid = this.depthAt(groundM);
    return laid - Math.min(this.you.pressed, laid);
  }

  /** The world has been laid out again: `dx`, `dz` is how far that moved everything, or null if you are somewhere else. */
  moved(shift) {
    if (shift) {
      this.trail.shift(shift.x, shift.z);
      for (const w of [this.you, ...this.others.values()]) {
        w.x += shift.x;
        w.z += shift.z;
      }
      this.shared.uTrailAt.value.x += shift.x;
      this.shared.uTrailAt.value.y += shift.z;
      this.shared.uSnowPin.value.x += shift.x;
      this.shared.uSnowPin.value.y += shift.z;
    } else {
      this.trail.forget();
      this.you = new Walker();
      this.others.clear();
    }
  }

  /**
   * Everybody's feet, once a frame and after they have been posed.
   *
   * @param {number} dt
   * @param {{x,y,z,height,onGround,clear,vx,vy,vz}} you `clear` where there is no snow to be in: at sea, on a roof
   * @param {object} avatar
   * @param {number} groundM the bare ground under you
   * @param {(x:number, z:number) => {x:number, y:number, z:number}} normalAt
   */
  walk(dt, you, avatar, groundM, normalAt) {
    if (!this.on) {
      this.you.pressed = 0;
      this.you.lift = 0;
      avatar.wading = 0;
      return;
    }
    this.tread(this.you, you, avatar, groundM, normalAt, dt);
  }

  /** The same for somebody else. Returns how far above the bare ground to draw them. */
  walkOther(id, dt, who, avatar, groundM, normalAt) {
    if (!this.on) {
      avatar.wading = 0;
      return 0;
    }
    let w = this.others.get(id);
    if (!w) this.others.set(id, (w = new Walker()));
    this.tread(w, who, avatar, groundM, normalAt, dt);
    return w.lift;
  }

  /** Nobody by that name any more. */
  gone(id) {
    this.others.delete(id);
  }

  tread(w, who, avatar, groundM, normalAt, dt) {
    avatar.wading = damp(avatar.wading ?? 0, who.onGround ? smoothstep(0.03, 0.08, w.pressed / who.height) : 0, 12, dt);
    const laid = who.clear ? 0 : this.depthAt(groundM);
    const away = Math.hypot(who.x - w.x, who.z - w.z);
    // A first frame, or a teleport: nothing joins the two.
    if (!(away < 6)) {
      w.letGo();
      w.steps = null;
    }
    const walked = away < 6 ? away : 0;
    w.x = who.x;
    w.z = who.z;

    // Off it: on a road through a roof, in the sea, below the line.
    if (laid < 0.002) {
      w.letGo();
      w.sink = damp(w.sink, 0, 1.5, dt);
      w.pressed = 0;
      w.lift = 0;
      w.ploughing = false;
      w.airborne = who.onGround ? 0 : w.airborne + dt;
      return;
    }

    if (!who.onGround) {
      if (w.airborne === 0) w.sprung = false;
      w.airborne += dt;
      w.fell = Math.max(w.fell, -(who.vy ?? 0));
      w.letGo();
      // Out of it, in the air. On top of the snow a jump puts you back on top of
      // it; up to the shins in it, a jump gets you part of the way out.
      if (!w.sprung && (who.y > groundM + laid + 0.02 || w.airborne > 0.25)) {
        w.sprung = true;
        w.sink = w.ploughing ? Math.max(0, w.sink - JUMP_CLIMBS) : 0;
      }
      if (w.airborne > 1.2) w.sink = 0;
      this.settle(w, laid, who.height);
      return;
    }

    const landed = w.airborne > 0;
    if (landed) {
      if (w.fell > HARD_LANDING) w.sink = Math.max(w.sink, clamp((w.fell - HARD_LANDING) / 30, 0, 0.8));
      w.airborne = 0;
      w.fell = 0;
    }

    const speed = Math.hypot(who.vx, who.vz);
    w.still = speed < 0.35 ? w.still + dt : 0;
    const step = 0.41 * who.height;
    w.sink = clamp(w.sink + (w.still > 0 ? SINKS_A_SECOND * dt : (SINKS_A_STEP * walked) / step), 0, 1);

    // How much holds here, worked out as you go and not at every frame's price.
    if (landed || walked > 0 || w.normal === undefined) w.normal = normalAt(who.x, who.z);
    w.holds = holdsOn(w.normal.y);
    const deep = this.settle(w, laid, who.height);
    if (deep < 0.003) {
      w.letGo();
      return;
    }

    const yaw = avatar.bodyYaw ?? who.yaw ?? 0;
    const slide = downhill(w.normal);
    if (w.still > 0.12 || landed) {
      this.stand(w, who, avatar, yaw, deep, slide);
      if (!landed) w.furrows = null;
      w.steps = null;
      return;
    }
    w.standing = null;
    if (w.ploughing) this.plough(w, who, avatar, deep, slide);
    else this.stride(w, who, avatar, yaw, deep, slide);
  }

  /** How far in that leaves the feet. Returns how deep the prints are. */
  settle(w, laid, height) {
    const most = Math.min(laid * (w.holds ?? 1), TO_THE_KNEE * height);
    w.pressed = most * (CRUST + (1 - CRUST) * w.sink);
    // Once you plough you go on ploughing until you are clearly out of it.
    const still = w.ploughing ? 0.8 : 1;
    w.ploughing = w.sink > SUNK * still && w.pressed > PLOUGHS_AT * height * still;
    w.lift = laid - w.pressed;
    return w.pressed;
  }

  /** Both feet, where you stand, going down as you do. */
  stand(w, who, avatar, yaw, deep, slide) {
    const now = this.clock;
    if (!w.standing) {
      w.standing = [-1, 1].map((side) => {
        const foot = this.boot(who, avatar, yaw, side, true, deep);
        return { ...foot, i: this.trail.press(...foot.ends, deep, holeWide(deep / who.height) * who.height, now, false, slide), at: now, deep };
      });
      return;
    }
    for (const foot of w.standing) {
      // It cannot close while there is a foot in it.
      if (deep < foot.deep + 0.002 && now - foot.at < 0.5) continue;
      this.trail.stretch(foot.i, foot.ends[2], foot.ends[3], deep, now, holeWide(deep / who.height) * who.height);
      foot.at = now;
      foot.deep = Math.max(foot.deep, deep);
    }
  }

  /** On top of it: a print each time a foot comes down, where the foot comes down. */
  stride(w, who, avatar, yaw, deep, slide) {
    w.furrows = null;
    const phase = avatar.walkPhase ?? 0;
    const steps = Math.floor((phase - Math.PI / 2) / Math.PI);
    const before = w.steps;
    w.steps = steps;
    if (before === null || steps === before) return;
    // The left foot comes down on the even ones and the right on the odd, and
    // the other way about when you are walking backwards.
    const ahead = who.vx * Math.sin(yaw) - who.vz * Math.cos(yaw);
    const side = (((steps % 2) + 2) % 2 === 0) === (ahead >= 0) ? -1 : 1;
    const foot = this.boot(who, avatar, yaw, side, false, deep);
    this.trail.press(...foot.ends, deep, holeWide(deep / who.height) * who.height, this.clock, false, slide);
  }

  /** In it: each leg drags a furrow behind it, and the furrow is one line however many steps it took. */
  plough(w, who, avatar, deep, slide) {
    const now = this.clock;
    // Each as far as that leg has got, and the boot at the end of it: it pushes the
    // snow in front of it. With the furrow only as long as the shin, the tip of a
    // toe came up out of whole snow, a black speck by itself.
    const legs = [-1, 1].map((side) => {
      const { x, z } = avatar.footAt(side, LEG.aside, LEG.toe, false);
      return { x, z };
    });
    if (!w.furrows) {
      w.furrows = legs.map((leg) => ({
        ax: leg.x, az: leg.z, i: this.trail.press(leg.x, leg.z, leg.x, leg.z, deep, LEG.wide * who.height, now, true, slide),
      }));
      return;
    }
    w.furrows.forEach((f, k) => {
      const leg = legs[k];
      this.trail.stretch(f.i, leg.x, leg.z, deep, now);
      if (Math.hypot(leg.x - f.ax, leg.z - f.az) < PIECE_M) return;
      f.ax = leg.x;
      f.az = leg.z;
      f.i = this.trail.press(leg.x, leg.z, leg.x, leg.z, deep, LEG.wide * who.height, now, true, slide);
    });
  }

  /** One boot on the ground: its heel and its ball, where the step has got to or where it stands still. */
  boot(who, avatar, yaw, side, still, deep) {
    const { x, z } = avatar.footAt(side, holeAside(deep / who.height), 0, still);
    // Toes a little out, as they are.
    const tx = Math.sin(yaw + side * BOOT.out);
    const tz = -Math.cos(yaw + side * BOOT.out);
    const h = who.height;
    return { ends: [x - tx * BOOT.heel * h, z - tz * BOOT.heel * h, x + tx * BOOT.ball * h, z + tz * BOOT.ball * h] };
  }

  /* ------------------------------------------------------------- drawing it */

  /** Whether there is a trail to have a picture of, and round where it is laid out. Once a frame, before draw(). */
  frameTrail(renderer) {
    const at = this.shared.uTrailAt.value;
    const was = at.w;
    at.w = 0;
    if (!this.on || !this.trail.open(this.clock)) return;
    if (!this.target) this.send(renderer);
    // What it is drawn with is there in a moment, and the game does not stand still for it.
    if (!renderer.properties.get(this.mesh.material).currentProgram?.isReady()) return;
    const near = Math.hypot(this.you.x - at.x, this.you.z - at.y) <= RELAY_M;
    at.set(near ? at.x : this.you.x, near ? at.y : this.you.z, FINE_M, 1);
    // Whatever there is a picture of, it is not this.
    if (!was || !near) this.drawnAt = -Infinity;
  }

  /**
   * The picture of the trail, before a frame that reads it: see PrintedGround.seen.
   *
   * All of it eight times a second, for how it closes. In between only the part of it
   * with whatever is being trodden or still falling in: that is every frame, in snow you
   * wade through.
   */
  draw(renderer) {
    const { target, shared, trail } = this;
    const at = shared.uTrailAt.value;
    if (!at.w) return;
    const whole = trail.moved || Math.abs(this.clock - this.drawnAt) >= WHOLE_EVERY_S;
    const { clock } = this;
    const busy = (i) => trail.touched.has(i) || (trail.marks[i * 4 + 3] > 0 && clock - trail.marks[i * 4 + 2] < FALLS_IN_S);
    if (!whole && !trail.touched.size && clock - trail.newest >= FALLS_IN_S) return;
    if (trail.moved || trail.touched.size) {
      for (const name of ['ends', 'mark', 'slide']) this.mesh.geometry.attributes[name].needsUpdate = true;
    }
    if (whole) {
      this.drawnAt = this.clock;
      for (let i = 0; i < trail.size; i++) this.spots[i] = trail.spotOf(i, this.clock, at, this.size);
    }
    target.scissorTest = !whole;
    if (!whole) {
      // Where they are, and where they were. And what has just been waded through, which falls in quickly.
      const part = [this.size, this.size, 0, 0];
      for (let i = 0; i < trail.size; i++) {
        if (!busy(i)) continue;
        const is = trail.spotOf(i, this.clock, at, this.size);
        for (const spot of [this.spots[i], is]) {
          if (!spot) continue;
          for (let k = 0; k < 2; k++) {
            part[k] = Math.min(part[k], Math.floor(spot[k]) - 1);
            part[k + 2] = Math.max(part[k + 2], Math.ceil(spot[k + 2]) + 1);
          }
        }
        this.spots[i] = is;
      }
      if (part[2] <= part[0]) return;
      target.scissor.set(part[0], part[1], Math.max(0, part[2] - part[0]), Math.max(0, part[3] - part[1]));
    }
    trail.touched.clear();
    trail.moved = false;
    const u = this.mesh.material.uniforms;
    u.uAt.value.set(at.x, at.y, FINE_M, this.size);
    u.uNow.value = this.clock;
    drawMesh(renderer, target, this.mesh);
  }

  /** What it is drawn with, and on, made ahead of the first step. See ahead.js. */
  send(renderer) {
    this.target ??= this.makeTarget(renderer);
    sendFor(renderer, this.mesh);
  }

  makeTarget(renderer) {
    this.size = this.pickSize();
    const target = new THREE.WebGLRenderTarget(this.size, this.size, {
      type: drawsHalfFloats(renderer) ? THREE.HalfFloatType : THREE.UnsignedByteType,
      format: THREE.RGFormat,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearMipmapLinearFilter,
      generateMipmaps: true,
      depthBuffer: false,
    });
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.instanceCount = this.trail.size;
    const attribute = (array, n) => new THREE.InstancedBufferAttribute(array, n).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('ends', attribute(this.trail.ends, 4));
    geometry.setAttribute('mark', attribute(this.trail.marks, 4));
    geometry.setAttribute('slide', attribute(this.trail.slides, 2));
    this.mesh = new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      vertexShader: MARK_VERT,
      fragmentShader: MARK_FRAG,
      uniforms: { uAt: { value: new THREE.Vector4() }, uNow: { value: 0 }, uPin: this.shared.uSnowPin },
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      // Two prints in one place are as deep as the deeper one.
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.MaxEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
    }));
    this.mesh.frustumCulled = false;
    this.shared.uTrail.value = target.texture;
    return target;
  }
}

/** How much of the layer stays on ground this steep: `up` is how far its normal points up. As the shader has it. */
export function holdsOn(up) {
  return smoothstep(0.35, 0.8, smoothstep(0.3, 0.92, up));
}

/** How far a print slides down a slope while it closes, and which way: a hand's breadth on a steep one. */
function downhill(normal) {
  const lean = Math.hypot(normal.x, normal.z);
  if (lean < 0.05) return null;
  const far = 0.28 * smoothstep(0.05, 0.6, lean);
  return { x: (normal.x / lean) * far, z: (normal.z / lean) * far };
}

/** What the ground's shader reads before anybody has walked anywhere. */
export function createSnowUniforms() {
  const none = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  none.needsUpdate = true;
  return {
    uTrail: { value: none },
    uTrailAt: { value: new THREE.Vector4(0, 0, FINE_M, 0) },
    uSnowPin: { value: new THREE.Vector2() },
  };
}
