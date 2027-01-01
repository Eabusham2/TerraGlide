// Trial versions of the ground's shader: [what is there, what goes there instead, 'v' for the vertex shader]. Each has to leave the picture as it is, or nearly.
const HAZE_V = 'varying vec3 vAirClear; varying vec3 vAirAdd;';
const HAZE_LOW = `
    {
      const float SCALE_HEIGHT = 1400.0;
      float lowH = max(0.0, min(cameraPosition.y, vHeight));
      float highH = max(0.0, max(cameraPosition.y, vHeight));
      float rise = highH - lowH;
      float density = rise < 1.0 ? exp(-lowH / SCALE_HEIGHT) : (exp(-lowH / SCALE_HEIGHT) - exp(-highH / SCALE_HEIGHT)) * SCALE_HEIGHT / rise;
      float f = uFogEnabled > 0.5 ? 1.0 - exp(-pow(vDist * uFogDensity * density, 2.0)) : 0.0;
      vec3 toPoint = normalize(vWorld - cameraPosition);
      float towardsSun = max(dot(toPoint, uSunDir), 0.0);
      vec3 haze = mix(uFogColor, uSunColor * 1.08, pow(towardsSun, 5.0) * 0.45 * (1.0 - uNight));
      vAirClear = vec3(1.0 - clamp(f, 0.0, 1.0)); vAirAdd = haze * clamp(f, 0.0, 1.0);
    }
`;
/** @param {string} air the GLSL of the air, AIR_GLSL and HAZE_GLSL */
export function trials(air) {
  const pars = `${HAZE_V}
  uniform vec3 uSunDir; uniform float uFogDensity; uniform float uFogEnabled;
  #ifdef BEST_GRAPHICS
${air}
  #else
  uniform vec3 uSunColor; uniform vec3 uFogColor; uniform float uNight;
  #endif
`;
  const work = `
    #ifdef BEST_GRAPHICS
    { vec3 none = throughAir(vec3(0.0), vWorld); vAirAdd = none; vAirClear = throughAir(vec3(1.0), vWorld) - none; }
    #else
${HAZE_LOW}
    #endif
`;
  const haze = [
    ['varying vec3 vWorld;', `varying vec3 vWorld;\n${pars}`, 'v', 1],
    ['    #include <logdepthbuf_vertex>', `${work}\n    #include <logdepthbuf_vertex>`, 'v'],
    ['varying vec3 vWorld;', `varying vec3 vWorld;\n${HAZE_V}`, 'f', 1],
    ['    lit = throughAir(lit, vWorld);', '    lit = lit * vAirClear + vAirAdd;'],
    ['    if (uFogEnabled > 0.5) {\n      // Aerial', '    lit = lit * vAirClear + vAirAdd;\n    if (false) {\n      // Aerial'],
  ];
  const depth = [
    ['    #include <logdepthbuf_vertex>', '    #include <logdepthbuf_vertex>\n    float cornerDepth = (log2(max(1e-6, 1.0 + gl_Position.w)) + uDepthPush) * uCornerFC - 1.0;', 'v'],
    ['uDepthLine.x * gl_Position.w + uDepthLine.y;', 'min(cornerDepth, 0.99996) * gl_Position.w;', 'v'],
    ['uniform vec2 uDepthLine;', `uniform vec2 uDepthLine; uniform float uDepthPush; const float uCornerFC = ${(2 / Math.log2(260001)).toFixed(9)};`, 'v'],
    ['#include <logdepthbuf_fragment>', ''], ['if (uDepthPush > 0.0) gl_FragDepth = min(0.99998, gl_FragDepth + uDepthPush * logDepthBufFC * 0.5);', ''], ['layout(depth_greater) out highp float gl_FragDepth;', ''],
  ];
  const nosea = [['if (low > 0.001) {', 'if (false) {'], ['seaStride(vWorld.xz)', 'vec4(0.0)'], ['if (wet > 0.001) {', 'if (false) {']];
  const nocrowns = [['if (amount > 0.0 && (uCanopy > 0.01 || uHasWood > 0.5))', 'if (false)'], ['if (uHasWood > 0.5) {', 'if (false) {']];
  const nocells = [['if (uCellsLo != 0xffffffffu || uCellsHi != 0xffffffffu) {', 'if (false) {']];
  const farsnow = [['if (away < 45.0) {', 'if (false) {'], ['float close = (1.0 - smoothstep(25.0, 120.0, away)) * mix(0.55, 1.0, smoothstep(0.03, 0.15, laid));', 'const float close = 0.0;']];
  return {
    'haze at the corners': haze,
    'distance at the corners': depth,
    'no sea, no crowns': [...nosea, ...nocrowns],
    'no sea, no crowns, no cells': [...nosea, ...nocrowns, ...nocells],
    'snow as far off': farsnow,
    'haze and distance at the corners': [...haze, ...depth],
    'all of these': [...haze, ...depth, ...nosea, ...nocrowns, ...nocells, ...farsnow],
  };
}
/** The texts with a trial's changes made, and the changes that found nothing to change. */
export function patched(vertex, fragment, swaps) {
  const lost = []; const texts = { v: vertex, f: fragment };
  for (const [a, b, where = 'f', once = 0] of swaps) { if (!texts[where].includes(a)) { lost.push(a.slice(0, 60)); continue; } texts[where] = once ? texts[where].replace(a, () => b) : texts[where].split(a).join(b); }
  return { vertex: texts.v, fragment: texts.f, lost };
}
