import * as THREE from '../../vendor/three/three.module.js';

/**
 * Turning away what is hidden before it is painted.
 *
 * A graphics card looks up how far off a spot is before it works out its colour,
 * and leaves it if something nearer is there already. Not here: with a
 * logarithmic depth buffer every shader writes its own distance, the card cannot
 * know it until the shader has run, and so the hill behind the hill, the valley
 * behind both and the haze at the end of the world were worked out to the last
 * detail and thrown away. Timed on an M1 that was a quarter to a third of a
 * frame on Low, and eight milliseconds of one with Best graphics on.
 *
 * There is a way to tell it: a shader that writes its own distance may promise
 * never to write less than the one the card works out for itself, and then the
 * card turns away whatever is hidden even so. What it works out for itself goes in
 * a straight line with one over the distance, and the logarithm is curved the one
 * way, like a bowl. So a line that touches the curve is under it everywhere. Every
 * square of the ground gets the line that touches it about where the square is,
 * which is as good as the curve itself for anything as far off as it is wide.
 *
 * What is written is what was always written and what is compared at the end is
 * that. Only the order of things changes, so it is the same picture. Where a card
 * has no such promise (EXT_conservative_depth) nothing of this is compiled.
 */

const EXTENSION = 'EXT_conservative_depth';
/** The name the shaders know it by. */
const DEFINE = 'EARLY_DEPTH';
const ASK = `#extension GL_${EXTENSION} : require\n`;
const PROMISE = 'layout(depth_greater) out highp float gl_FragDepth;';

/** Nearest and furthest the game's camera sees, metres. */
export const NEAR_M = 0.15;
export const FAR_M = 260000;

/** How much of the depth there is a doubling of one plus the distance takes up: three.js's logDepthBufFC * 0.5. */
const DOUBLING = 1 / Math.log2(FAR_M + 1);
/**
 * How far under the curve the line is laid, in depth: some three hundred steps of
 * the buffer, which is far more than the two are ever rounded differently by, and
 * two hundredths of a per cent of a distance.
 */
const ROOM = 2e-5;

const state = { on: false };

/** Whether the shaders can make that promise. */
export const earlyDepth = () => state.on;

/**
 * Before any shader is made, and again when the graphics card has been reset.
 *
 * GLSL wants to hear of it in the first lines of a shader, and those are three.js's
 * own: what we write comes after declarations of its. So they are put in on the
 * way to the card.
 */
export function allowEarlyDepth(renderer) {
  const gl = renderer.getContext();
  state.on = Boolean(gl.getExtension(EXTENSION)) && understands(gl);
  if (!state.on || told.has(gl)) return state.on;
  told.add(gl);
  const send = gl.shaderSource;
  gl.shaderSource = function shaderSource(shader, text) {
    const promises = text.includes(`#define ${DEFINE}`) && text.includes(PROMISE);
    send.call(this, shader, promises ? text.replace(/^(#version[^\n]*\n)/, `$1${ASK}`) : text);
  };
  return true;
}

/** Contexts whose shaders go by way of the above. */
const told = new WeakSet();

/** Whether the driver means it: one that says it has this and then chokes on it would leave no ground at all. */
function understands(gl) {
  const shader = gl.createShader(gl.FRAGMENT_SHADER);
  if (!shader) return false;
  gl.shaderSource(shader, `#version 300 es
${ASK}precision highp float;
in float far;
${PROMISE}
out vec4 colour;
void main() { gl_FragDepth = gl_FragCoord.z + far; colour = vec4(1.0); }
`);
  gl.compileShader(shader);
  const does = Boolean(gl.getShaderParameter(shader, gl.COMPILE_STATUS));
  gl.deleteShader(shader);
  return does;
}

/** For a shader that turns out not to write its own distance, and so has nothing to promise. */
export const NO_PROMISE = `#undef ${DEFINE}`;

/** What a material needs in its `defines` to make the promise: nothing, where it cannot be made. */
export const earlyDefines = () => (state.on ? { [DEFINE]: '' } : {});

/** For the top of the vertex shader. The line: times the distance ahead, plus. */
export const EARLY_VERT_PARS = /* glsl */ `
  #ifdef ${DEFINE}
  uniform vec2 uDepthLine;
  #endif
`;

/** After <logdepthbuf_vertex>. */
export const EARLY_VERT = /* glsl */ `
    #ifdef ${DEFINE}
    if (vIsPerspective != 0.0) gl_Position.z = uDepthLine.x * gl_Position.w + uDepthLine.y;
    #endif
`;

/** For the top of the fragment shader. */
export const EARLY_FRAG_PARS = /* glsl */ `
  #ifdef ${DEFINE}
  ${PROMISE}
  #endif
`;

/**
 * Or how far off it is worked out at its corners, and not written by the fragment
 * shader at all.
 *
 * For a mesh every triangle of which is small for how far off it is. In between its
 * corners the depth is then a straight line and not the curve, which for a cell a
 * fiftieth of its distance across is a twenty-thousandth of that distance out, and
 * always further off. A card that is told nothing of depth in the shader turns away
 * what is hidden by itself, whatever extensions it has.
 */
export const CORNER_DEPTH_VERT = /* glsl */ `
    gl_Position.z = (min(log2(1.0 + max(gl_Position.w, 0.0)) * ${(DOUBLING * 2).toExponential(9)}, ${(2 * 0.99998).toFixed(5)}) - 1.0) * gl_Position.w;
`;

/** How near, for cells how big, it is still worth that: below it the depth is written dot by dot. */
export const cornersWillDo = (nearest, cell) => nearest > 50 && nearest > cell * 20;

/** The line that touches the curve at a distance, as how deep it starts and how it slopes with one over the distance. */
function touchingAt(distance, out) {
  const k = DOUBLING / Math.LN2;
  out.x = k * (Math.log(1 + distance) + distance / (1 + distance)) - ROOM;
  out.y = (-k * distance * distance) / (1 + distance);
  return out;
}

/** Put the way the card wants it: for gl_Position.z, which runs from -w to w. */
function asClip(line) {
  line.x = 2 * line.x - 1;
  line.y *= 2;
  return line;
}

const scratch = { x: 0, y: 0 };

/** The furthest off a line can touch and not have sunk to nothing, where things would be cut away, by `nearest`. */
function furthestTouch(nearest) {
  let low = nearest;
  let high = nearest * 64;
  for (let i = 0; i < 60; i++) {
    const middle = (low + high) / 2;
    const { x, y } = touchingAt(middle, scratch);
    if (x + y / nearest >= 0) low = middle;
    else high = middle;
  }
  return low;
}

/**
 * The line that is good for anything wherever it is: it comes to nothing exactly
 * where the camera stops seeing, so what is cut away there is what always was.
 */
const EVERYWHERE = asClip(touchingAt(furthestTouch(NEAR_M), { x: 0, y: 0 }));

/** A uniform with the line that is good for anything. */
export const depthLine = () => ({ value: new THREE.Vector2(EVERYWHERE.x, EVERYWHERE.y) });

/**
 * The line for something between two distances, measured straight ahead.
 *
 * However wrong the two are the line stays under the curve, so the promise is
 * always kept. What would show is something nearer than `nearest`, which would be
 * cut away: so it is taken for a good deal nearer than it is said to be.
 *
 * @param {number} nearest
 * @param {number} furthest
 * @param {{x: number, y: number}} out
 */
export function lineBetween(nearest, furthest, out) {
  const sure = nearest * 0.6 - 2;
  if (!(sure > 1)) {
    out.x = EVERYWHERE.x;
    out.y = EVERYWHERE.y;
    return out;
  }
  // In the middle, as a ratio. Or where the camera's sight ends, for what reaches
  // past it: the line is at one there, and it is cut away where it always was.
  let at = furthest >= FAR_M ? FAR_M : Math.sqrt(Math.max(nearest, 1) * Math.max(furthest, nearest, 1));
  while (touchingAt(at, out).x + out.y / sure < 0) at *= 0.7;
  return asClip(out);
}

/**
 * How far ahead of a camera a box is, nearest and furthest. `slack` is how far up
 * or down what is in it may be moved afterwards.
 *
 * @param {number[]} view the camera's matrixWorldInverse, its elements
 */
export function aheadOf(view, x0, y0, z0, x1, y1, z1, slack, out) {
  const ax = view[2];
  const ay = view[6];
  const az = view[10];
  const middle = -(ax * (x0 + x1) + ay * (y0 + y1) + az * (z0 + z1)) / 2 - view[14];
  const half = (Math.abs(ax) * (x1 - x0) + Math.abs(ay) * (y1 - y0 + slack * 2) + Math.abs(az) * (z1 - z0)) / 2;
  out.nearest = middle - half;
  out.furthest = middle + half;
  return out;
}
