import * as THREE from '../../vendor/three/three.module.js';
import { BODY, ON_EARTH } from '../geo/bodies.js';
import { WORLD_RADIUS } from '../geo/mercator.js';
import {
  AIR_GLSL, DITHER_GLSL, HAZE_GLSL, LAND_LIGHT_GLSL, airUniforms, bestUniforms, landLightUniforms, wearLook, whenBest,
} from './bestGraphics.js';
import { CLOUD_SHAPE_GLSL, cloudSharedUniforms, cloudUniforms } from './clouds.js';
import { CORNER_DEPTH_VERT, EARLY_FRAG_PARS, EARLY_VERT, EARLY_VERT_PARS, NO_PROMISE, depthLine, earlyDefines } from './depthBound.js';
import { NO_SNOW_M } from '../geo/snowCover.js';
import { SNOW_DEPTH_GLSL, SNOW_TRAIL_GLSL, createSnowUniforms, snowUniforms } from './snow.js';
import { WATER_LIGHT_GLSL, waterUniforms, waveUniforms } from './waves.js';

/**
 * Terrain shader.
 *
 * Notable bits:
 *  - `uUvOffset/uUvScale` let a tile draw a window into an ancestor's texture,
 *    which is how a tile that has not streamed in yet still shows something.
 *  - the vertex stage bends the ground down by d^2/2R so the horizon curves and
 *    distant terrain sinks away instead of standing up like a wall.
 *  - fog is blended toward the sky's horizon colour, so the render-distance
 *    edge reads as haze rather than as a cliff.
 */
/**
 * How fast the haze thins with height, in metres. On Earth it is the dust and
 * water low in the air, which halves about every kilometre and a half. On
 * Mars the dust is mixed up through the whole atmosphere, so it is the air's
 * own scale height; Titan's and Venus's haze fill theirs. A vacuum has no
 * haze, and the fog is off there anyway.
 */
const HAZE_SCALE_HEIGHT = { mars: 11000, titan: 21000, venus: 15900 }[BODY.sky] ?? 1400;

/**
 * The cloud deck's own shadow, as a chunk both the ground and the player use.
 *
 * It lives here rather than inside the terrain shader because the player has
 * to be lit by it too. Moving shadow on the land is one of the strongest cues
 * that you are looking at a place in weather rather than at a texture — and a
 * figure that stays bright while the ground under it darkens is the same cue
 * pointing the other way, at a thing pasted on top of a photograph. One copy,
 * so the two can never disagree about where the cloud is.
 *
 * Needs uSunDir, uCloudTime, uCloudCover and uCloudHeight declared by whoever
 * includes it.
 */
const CLOUD_NOISE_GLSL = /* glsl */ `
  float cloudHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  float cloudNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(cloudHash(i), cloudHash(i + vec2(1.0, 0.0)), u.x),
               mix(cloudHash(i + vec2(0.0, 1.0)), cloudHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
`;

const CLOUD_SHADOW_ONLY_GLSL = /* glsl */ `
  ${whenBest(`${CLOUD_SHAPE_GLSL}\n  uniform float uCloudShade;`, 'clouds')}
  float cloudShadow(vec3 world) {
    #ifdef BEST_CLOUDS
    // The clouds that are drawn, off the map they are drawn from. See clouds.js.
    if (uCloudLayer.w < 0.5 || uSunDir.y < 0.03) return 1.0;
    float climb = uCloudLayer.x + 0.2 * uCloudLayer.y - world.y;
    if (climb < 0.0) return 1.0;
    vec2 over = world.xz + uSunDir.xz * (climb / uSunDir.y);
    float reach = cloudReach(cloudHere(over, log2(max(1.0, distance(world, cameraPosition) * 5e-5))));
    return 1.0 - uCloudShade * smoothstep(-60.0, 240.0, reach) * smoothstep(0.03, 0.12, uSunDir.y);
    #else
    if (uCloudCover < 0.02 || uSunDir.y < 0.05) return 1.0;
    // Where the sun's ray from here crosses the cloud deck.
    float rise = uCloudHeight - world.y;
    if (rise < 0.0) return 1.0;
    vec2 hit = world.xz + uSunDir.xz * (rise / uSunDir.y);
    vec2 p = hit * 0.00042 + vec2(uCloudTime * 0.0035, uCloudTime * 0.0018);
    float total = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 4; i++) {
      total += cloudNoise(p) * amplitude;
      p *= 2.03;
      amplitude *= 0.5;
    }
    float density = smoothstep(0.62 - uCloudCover * 0.55, 0.92 - uCloudCover * 0.42, total);
    // A modulation around one, in the same band as the relief above it — not a
    // relight. This used to take 62% of the light off, and under an overcast
    // sky that is most of the ground most of the time: measured straight down
    // over the Champ de Mars at 124 m, the game drew Esri's own tile at 0.618
    // of its brightness, and the cloud shadow was very nearly all of it.
    //
    // Two reasons that was wrong. The picture was taken in sunshine and has its
    // own light already in it, so multiplying it by a cloud is grading a
    // finished photograph — the thing this file refuses to do everywhere else.
    // And a 62% multiply is a *hard* shadow, which is what scattered cloud
    // gives you; under real overcast the light is diffuse and the ground goes
    // flat and slightly dull rather than dark.
    return 1.0 - density * 0.18;
    #endif
  }

  /** What that shadow leaves of the sun itself, for light that is only the sun's. */
  float sunPastCloud(float shade) {
    #ifdef BEST_CLOUDS
    // Through a sky that is covered there is none at all, however low it is.
    return max(0.0, 1.0 - (1.0 - shade) / uCloudShade) * (1.0 - skyCovered());
    #else
    return max(0.0, 1.0 - (1.0 - shade) / 0.18);
    #endif
  }`;

/** The pair together, for anything that has neither yet. */
export const CLOUD_SHADOW_CHUNK = CLOUD_NOISE_GLSL + CLOUD_SHADOW_ONLY_GLSL;

/** How many players can throw a shadow at once. The tier picks how many of these it fills. */
export const MAX_PLAYER_SHADOWS = 8;

/** Snow hides a road, a car and the floor of a wood from here in, and from further off it does not. Metres. */
export const CLOSE_BY_M = 120;
/** How far from somebody their shadow is still drawn: past that it is too blurred to see. */
export const SHADOW_REACH_M = 400;

/**
 * Players' shadows, worked out where they land rather than drawn as a decal.
 *
 * Each figure is a capsule — a line from the hips to the shoulders with a
 * radius round it, standing or laid along the flight path — and a surface is in
 * its shadow if the ray from that surface to the sun passes through it. That is
 * the whole of it, and because it is asked per pixel of whatever is being drawn
 * it lands on the ground, the sea, a scanned street, the side of a building or a
 * hillside at any slant, and slides up a wall the way a real one does.
 *
 * The sun is not a point. It is half a degree across, so the edge blurs by
 * about one part in two hundred of the distance from the figure to the ground,
 * and once the blur is wider than the figure the shadow is the figure's share of
 * the sun's disc — which is why your shadow is crisp at your feet, soft from a
 * rooftop and gone from a few hundred metres up. Nothing here fades it with
 * height by hand; that falls out of the sun's size.
 *
 * A capsule is (uCasterA, uCasterB): A.xyz and B.xyz the ends, A.w the radius,
 * B.w how dark. Positions are in the unbent world the fragment's own position is
 * in. Needs nothing declared by the includer; the sun comes in as an argument.
 */
export const PLAYER_SHADOW_GLSL = /* glsl */ `
  uniform vec4 uCasterA[${MAX_PLAYER_SHADOWS}];
  uniform vec4 uCasterB[${MAX_PLAYER_SHADOWS}];
  uniform int uCasterCount;

  float playerShadow(vec3 p, vec3 sunDir) {
    if (uCasterCount <= 0 || sunDir.y < 0.02) return 1.0;
    float lit = 1.0;
    for (int i = 0; i < ${MAX_PLAYER_SHADOWS}; i++) {
      if (i >= uCasterCount) break;
      vec3 a = uCasterA[i].xyz;
      vec3 w = p - a;
      // Past a few hundred metres the shadow is too blurred to see; skip the
      // sum for nearly every pixel on screen.
      if (dot(w, w) > ${(SHADOW_REACH_M ** 2).toFixed(1)}) continue;
      float r = uCasterA[i].w;
      vec3 ba = uCasterB[i].xyz - a;
      // The closest the ray towards the sun comes to the body's line.
      float a12 = dot(sunDir, ba);
      float a22 = max(dot(ba, ba), 1e-6);
      float b1 = dot(sunDir, w);
      float b2 = dot(ba, w);
      float den = a22 - a12 * a12;
      float s = den > 1e-6 ? clamp((b2 - b1 * a12) / den, 0.0, 1.0) : 0.0;
      // Only towards the sun: a figure behind this point casts nothing on it.
      float t = max(s * a12 - b1, 0.0);
      s = clamp((b2 + t * a12) / a22, 0.0, 1.0);
      float d = length(w + t * sunDir - s * ba);
      float blur = 0.0047 * t + 0.03;
      float edge = 1.0 - smoothstep(max(r - blur, 0.0), r + blur, d);
      float share = min(1.0, (r * r) / (blur * blur));
      lit *= 1.0 - uCasterB[i].w * edge * share * smoothstep(0.0, r, t);
    }
    return lit;
  }
`;

/**
 * Let a built-in material receive players' shadows. Call from onBeforeCompile,
 * before anything else replaces opaque_fragment.
 */
export function receivePlayerShadows(shader, shared) {
  if (!shared?.uCasterA || !shader.fragmentShader.includes('#include <opaque_fragment>')) return;
  shader.uniforms.uCasterA = shared.uCasterA;
  shader.uniforms.uCasterB = shared.uCasterB;
  shader.uniforms.uCasterCount = shared.uCasterCount;
  shader.uniforms.uPsSunDir = shared.uSunDir;
  shader.vertexShader = `varying vec3 vPsWorld;\n${shader.vertexShader}`.replace(
    '#include <project_vertex>',
    '#include <project_vertex>\n  vPsWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;',
  );
  shader.fragmentShader = `varying vec3 vPsWorld;\nuniform vec3 uPsSunDir;\n${PLAYER_SHADOW_GLSL}\n${shader.fragmentShader}`.replace(
    '#include <opaque_fragment>',
    'outgoingLight *= playerShadow(vPsWorld, uPsSunDir);\n  #include <opaque_fragment>',
  );
}

/** Declare something at the top of a shader, once, whoever declared it before. */
function declareFirst(text, lines) {
  let body = text;
  for (const line of lines) body = body.replace(line, '');
  return `${lines.join('\n')}\n${body}`;
}

/**
 * Best graphics: put one of three's own materials in the ground's light and the
 * ground's air.
 *
 * The scanned city, the surveyed buildings and the people are drawn with three's
 * materials and faded with three's fog, which is one colour all the way round
 * and takes no notice of height. Under a sky worked out from the air they would
 * stand in front of it like cut-outs. So with Best graphics on they are lit and
 * hazed by the very sums the ground is, and three's fog stands down. With it off
 * nothing here is compiled.
 *
 * Call it from onBeforeCompile, last. The material has to wearLook as well.
 *
 * @param {boolean} photograph a photograph of the place, like the ground's own:
 *   it takes the cloud, the low sun and the night as the ground does. Without it
 *   the material is lit by the scene's lights, and what is left to do is to stop
 *   the sun among them where a hill or a cloud is in the way.
 */
export function inTheSameAir(shader, shared, { photograph = false } = {}) {
  if (!shared?.uSkyTable || !shader.fragmentShader.includes('#include <opaque_fragment>')) return;
  Object.assign(shader.uniforms, airUniforms(shared), landLightUniforms(shared), cloudUniforms(shared), {
    uSunDir: shared.uSunDir,
    uNight: shared.uNight,
    uFogDensity: shared.uFogDensity,
    uFogEnabled: shared.uFogEnabled,
    uCloudTime: shared.uCloudTime,
    uCloudCover: shared.uCloudCover,
    uCloudHeight: shared.uCloudHeight,
  });
  // Lit by the scene and already under the cloud: the people. See litLikeTheWorld.
  const clouded = shader.fragmentShader.includes('float cloudShadow(');
  shader.vertexShader = `varying vec3 vAirWorld;\nvarying vec3 vAirView;\n${shader.vertexShader}`
    .replace('#include <fog_vertex>', `#include <fog_vertex>
  #ifdef BEST_GRAPHICS
  vAirWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vAirView = mvPosition.xyz;
  #endif`);
  shader.fragmentShader = declareFirst(shader.fragmentShader, [
    'varying vec3 vAirWorld;', 'varying vec3 vAirView;', 'uniform vec3 uSunDir;', 'uniform float uNight;',
    'uniform float uFogDensity;', 'uniform float uFogEnabled;', 'uniform float uCloudTime;',
    'uniform float uCloudCover;', 'uniform float uCloudHeight;',
    whenBest(AIR_GLSL + HAZE_GLSL + LAND_LIGHT_GLSL + (clouded ? '' : CLOUD_SHADOW_CHUNK)),
  ])
    .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
  #ifdef BEST_GRAPHICS
    reflectedLight.directDiffuse *= hillSun(vAirWorld, 0.0);
    reflectedLight.directSpecular *= hillSun(vAirWorld, 0.0);
  #endif`)
    .replace(/vec3 outgoingLight = [^;]+;/, (line) => `${line}
  #ifdef BEST_GRAPHICS
  {${clouded ? '' : `
    float airShade = cloudShadow(vAirWorld);
    outgoingLight *= airShade;`}${photograph ? `
    if (uLowSun > 0.004) {
      // Which way a wall faces. Only a wall: the scan's streets and roofs are
      // lumpier than the real ones, and a low sun would show every lump.
      vec3 n = normalize(cross(dFdx(vAirView), dFdy(vAirView)));
      n = normalize((vec4(n * sign(-dot(n, vAirView)), 0.0) * viewMatrix).xyz);
      float facing = mix(1.0, facingTheSun(n), smoothstep(0.35, 0.85, 1.0 - abs(n.y)));
      outgoingLight = inThisLight(outgoingLight, facing, hillSun(vAirWorld, 0.0)${clouded ? '' : ' * sunPastCloud(airShade)'});
    }
    outgoingLight = byNight(outgoingLight, uNight);` : ''}
  }
  #endif`)
    .replace('#include <opaque_fragment>', `#ifdef BEST_GRAPHICS
  outgoingLight = throughAir(outgoingLight, vAirWorld);
  #endif
  #include <opaque_fragment>`)
    .replace('#include <fog_fragment>', '#ifndef BEST_GRAPHICS\n  #include <fog_fragment>\n  #endif');
}

/**
 * The ground without some of what it can have on it.
 *
 * What a shader could do costs time whether it does it or not: a mountain paid for
 * the sea, the sea for footprints, and the far side of the valley for the ripples in
 * the snow at your feet. So the same text is compiled several times over with a part
 * or two left out, and every square is drawn by the least that holds all it needs:
 * see groundPass.js. Nothing is left out of a square that would have shown in it, so
 * it is the same picture, and what it is left out of costs a quarter less.
 *
 * WITHOUT_SNOW, WITHOUT_SEA and WITHOUT_WOODS are what they say. FAR_OFF is ground
 * too far away for what is only there close by: ripples, a road under deep snow,
 * anybody's shadow. WHOLE is a square that stands in for no other.
 */
const CUTS_GLSL = /* glsl */ `
  #ifdef WITHOUT_SNOW
  #undef REAL_SNOW
  #endif
  #ifdef WITHOUT_SEA
  #undef BEST_WATER
  #endif
  #ifdef FAR_OFF
  ${NO_PROMISE}
  #endif
`;

/**
 * What the air does to what is seen through it: so much of it gets here, and so much
 * is put in its place.
 *
 * Worked out at the corners of the ground's triangles and not at every dot. It goes
 * slowly with distance and with direction, and a triangle is a fiftieth of its
 * distance across, so in between there is nothing to be found out: on the same frames
 * drawn both ways the most any dot differed by was one step in 255, and hardly any did.
 */
const AIR_BETWEEN_GLSL = /* glsl */ `
  varying vec3 vAirClear;
  varying vec3 vAirAdd;
`;

const TERRAIN_VERT = /* glsl */ `${CUTS_GLSL}
  #include <common>
  #ifndef FAR_OFF
  #include <logdepthbuf_pars_vertex>
  #endif

  uniform float uEarthRadius;
  uniform float uCurvature;
  /**
   * How far to sink this tile, in metres. Non-zero only when it is standing in
   * for finer tiles that may also be drawing the same ground; see Terrain.show.
   */
  uniform float uSink;
  /**
   * How far through a height change this tile is: 0 the moment fresh elevation
   * lands, 1 once it has settled.
   *
   * The ground moves under you as real elevation streams in, because it has to
   * — a tile is drawn from the finest data that has arrived, and when finer
   * data arrives the answer changes. What it does not have to do is jump. A
   * jump of a few metres across a whole tile, in one frame, is "the ground
   * moves up and down in sections": the sections are elevation tiles and the
   * moment is the moment their data landed.
   *
   * So the vertex remembers where it was and walks to where it now is. It costs
   * one float a vertex and nothing per frame.
   */
  uniform float uMorph;
  /**
   * How far this square is walking, and a curtain to cover it while it does.
   *
   * A rebuilt square is drawn at its old height and walks to the new one over a
   * third of a second. For that third of a second it disagrees with every
   * neighbour that is not walking with it, by however far it is about to move,
   * and the gap between them is a crack you look straight through.
   *
   * Baking that depth into the skirt was tried and is worse than the crack: the
   * walk lasts a third of a second and the geometry lasts until the next
   * rebuild, so a square that moved a hundred metres wore a hundred-metre
   * curtain for as long as it stood there. From above that is a wall of striped
   * green standing out of the hillside.
   *
   * So the curtain is hung here, on the skirt ring only, and only while the
   * walk is happening — full depth at the start, nothing by the end.
   */
  uniform float uWalk;
  attribute float skirt;
  attribute float bed;
  attribute float prevY;
  varying vec2 vUv;
  varying vec3 vNormalW;
  varying float vDist;
  varying float vHeight;
  varying float vBed;
  varying vec3 vWorld;
${AIR_BETWEEN_GLSL}
  uniform vec3 uSunDir;
  uniform float uFogDensity;
  uniform float uFogEnabled;
  #ifdef BEST_GRAPHICS
${AIR_GLSL}
${HAZE_GLSL}
  #else
  uniform vec3 uSunColor;
  uniform vec3 uFogColor;
  uniform float uNight;

  /** What is left of a colour, and what is put over it, with Best graphics off. */
  void air() {
    vAirClear = vec3(1.0);
    vAirAdd = vec3(0.0);
    if (uFogEnabled < 0.5) return;
    // Aerial perspective, not a distance fade.
    //
    // Haze is air, and air thins with height — about half as dense every
    // kilometre. Fading purely on distance means a peak twenty kilometres
    // off is as milky as the valley floor beside it, when in life the peak
    // stands clear above the haze and the valley is lost in it. Both ends of
    // the ray matter: flying at four thousand metres you are looking through
    // far less air than someone standing on the beach below.
    //
    // This is the mean density along the ray, which is the exact integral of
    // exp(-h/H) between the two heights, and it costs two exponentials.
    const float SCALE_HEIGHT = ${HAZE_SCALE_HEIGHT.toFixed(1)};
    float lowH = max(0.0, min(cameraPosition.y, vHeight));
    float highH = max(0.0, max(cameraPosition.y, vHeight));
    float rise = highH - lowH;
    float density = rise < 1.0
      ? exp(-lowH / SCALE_HEIGHT)
      : (exp(-lowH / SCALE_HEIGHT) - exp(-highH / SCALE_HEIGHT)) * SCALE_HEIGHT / rise;
    float f = clamp(1.0 - exp(-pow(vDist * uFogDensity * density, 2.0)), 0.0, 1.0);
    // Haze scatters the sun forward, so it is brighter looking towards it
    // and cooler looking away — which is most of why a real horizon reads as
    // distance rather than as a grey wall.
    vec3 toPoint = normalize(vWorld - cameraPosition);
    float towardsSun = max(dot(toPoint, uSunDir), 0.0);
    vec3 haze = mix(uFogColor, uSunColor * 1.08, pow(towardsSun, 5.0) * 0.45 * (1.0 - uNight));
    vAirClear = vec3(1.0 - f);
    vAirAdd = haze * f;
  }
  #endif
${EARLY_VERT_PARS}${whenBest(SNOW_DEPTH_GLSL, 'snow')}
  void main() {
    vUv = uv;
    // The unclamped ground height, sea floor included. The surface is clamped
    // to sea level so the ocean is a flat plane; without the real depth
    // underneath it, nothing downstream can tell a beach from a bay.
    vBed = bed;
    vec3 settling = vec3(position.x, mix(prevY, position.y, uMorph), position.z);
    vec4 worldPos = modelMatrix * vec4(settling, 1.0);
    vHeight = worldPos.y;
    #ifdef REAL_SNOW
    // Up by what is lying on it. You stand on this, less what your feet have
    // pressed down: Snow.footing is the other half of the same sum.
    worldPos.y += snowDepth(vHeight);
    #endif
    vWorld = worldPos.xyz;
    // "flat" is a reserved interpolation qualifier in GLSL ES 3, hence the name.
    vec2 groundOffset = worldPos.xz - cameraPosition.xz;
    float d = length(groundOffset);
    vDist = d;
    // Sink the middle of a stand-in, never its edge.
    //
    // A stand-in has to lose the depth test to the finer tiles drawn over the
    // same ground, and with a logarithmic depth buffer the only way to bias a
    // depth the fragment shader writes is to move the geometry. Sinking the
    // whole tile did that — and put a step of up to half a metre between it and
    // whichever neighbour was not sunk. Seen from three hundred metres up at a
    // grazing angle that step is a gap you look straight through, and the haze
    // behind it is the bright line across the sea: 123 pixels of it over the
    // Strait, gone the moment a deep enough curtain was hung back on the edges.
    //
    // Curtains are the wrong answer here, because a curtain deep enough to hide
    // the step is itself visible from above — sweeping the floor from nothing to
    // two metres took the line to zero and the dark speckle from 23 pixels to
    // 287. The step is what has to go. It goes by tapering the sink to nothing
    // over the outermost few per cent of the tile, so neighbours still meet
    // exactly along their shared edge while the middle — which is all the finer
    // tiles ever cover — is pushed down as far as it ever was.
    float edgeFade = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    float sink = uSink * smoothstep(0.0, 0.03, edgeFade);
    // The curtain that covers the walk: skirt vertices only, and gone by the
    // time the walk finishes.
    sink += skirt * uWalk * (1.0 - uMorph);
    // Woods are no longer lifted out of the ground. The lift was twenty-five
    // metres from a distance and nothing within forty-five, so every wood you
    // flew towards was ground bent upwards that sank as you approached it —
    // asked, plainly, to stop. The woods keep their shading (uWoodStrength in
    // the fragment shader); only the height has gone.
    worldPos.y -= sink + uCurvature * (d * d) / (2.0 * uEarthRadius);
    vNormalW = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
    #ifdef FAR_OFF
${CORNER_DEPTH_VERT}
    #else
    #include <logdepthbuf_vertex>
${EARLY_VERT}
    #endif
    #ifdef BEST_GRAPHICS
    // What it makes of black is what it adds, and of white what else gets through.
    vAirAdd = throughAir(vec3(0.0), vWorld);
    vAirClear = throughAir(vec3(1.0), vWorld) - vAirAdd;
    #else
    air();
    #endif
  }
`;

const TERRAIN_FRAG = /* glsl */ `${CUTS_GLSL}
  precision highp float;

  #include <common>
  #ifndef FAR_OFF
  #include <logdepthbuf_pars_fragment>
  #endif
${EARLY_FRAG_PARS}

  uniform sampler2D uMap;
  uniform vec2 uUvOffset;
  uniform float uUvScale;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uAmbient;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uFogEnabled;
  // How much of the horizon's colour the sea reflects at a grazing angle.
  uniform float uSeaSkyShare;
  uniform float uHasTexture;
  // How much further away a stand-in counts as being, as log2 of the factor.
  // Nought for a square drawn as itself. See Terrain.show.
  uniform float uDepthPush;
  // Which eighths of this square to draw, as an eight-by-eight grid of bits
  // (row-major from the north-west corner, rows 0-3 in Lo and 4-7 in Hi). All
  // set for a square drawn as itself; a stand-in draws only the cells whose
  // ground has nothing of its own yet. See Terrain.show.
  uniform uint uCellsLo;
  uniform uint uCellsHi;
  uniform float uLatitude;
  uniform float uHasRelief;
  uniform float uNight;
  uniform float uCloudTime;
  uniform float uCloudCover;
  uniform float uCloudHeight;
  uniform float uMeasured;
  uniform sampler2D uWoodMask;
  uniform vec2 uWoodOrigin;
  uniform float uWoodSpan;
  uniform float uHasWood;
  uniform float uWoodStrength;
  /**
   * How much of this square's green the photograph itself says is canopy.
   *
   * Per tile, measured in the worker — see canopy.js. Where the survey has a
   * wood drawn, the survey wins, because somebody went and looked. Where it has
   * nothing, this is what is left, and it is why there are bumps on trees in
   * the ninety per cent of the world nobody has mapped a forest in.
   */
  uniform float uCanopy;
  /** This tile's width on the ground, in metres. Set per node in Terrain.build. */
  uniform float uTileSpan;

  varying vec2 vUv;
  varying vec3 vNormalW;
  varying float vDist;
  varying float vHeight;
  varying float vBed;
  varying vec3 vWorld;
${AIR_BETWEEN_GLSL}
  /**
   * The cloud deck's own shadow.
   *
   * Not a new invention: this is the same field, at the same scale, drifting at
   * the same rate as the cloud sheet already drawn overhead, sampled where the
   * sun's ray from this patch of ground crosses it. If there is cloud between
   * you and the sun, the ground under it is in shade — and moving shadow on
   * the land is one of the strongest cues there is that you are looking at a
   * place in weather rather than at a texture.
   */
${CLOUD_NOISE_GLSL}

  /**
   * How much of the canopy sheet's outer edge the lift fades away across, as a
   * fraction of its span.
   *
   * The sheet is a twelve-kilometre square laid around the camera and repainted
   * whenever the camera has moved two kilometres. Inside it, ground the survey
   * or the photograph calls woodland is lifted by up to twenty-five metres;
   * outside it the test failed and the lift was exactly nought. That edge is a
   * straight line six kilometres out, well inside the render distance on any
   * tier above Low, and a wood lying across it was lifted on one side and not
   * on the other — twenty-five metres of step, in a straight line, with the
   * squares beyond it sitting low. And because the square is re-laid every two
   * kilometres of travel, that line moves, so a ring of ground pops up or down
   * by the same twenty-five metres as you fly.
   *
   * A twelfth of the span is a kilometre, which spreads the whole lift over a
   * slope of one in forty — below what the coarsest square in view can miss
   * between its vertices, and gentler than the ground it is laid on almost
   * everywhere. Past the fade the lift is nought before the sheet ends, so the
   * boundary has nothing to step from and moving it changes nothing.
   */
  const float CANOPY_EDGE_FADE = 0.0833;

  /** Half a crown, in metres. A spruce is six to ten across, an oak more. */
  const float CROWN_HALF_M = 4.5;
  /**
   * How far a crown stands above the gap beside it.
   *
   * Four metres was the drop from a crown's own top to its own shoulder, and
   * that is not the figure this slope wants. What separates a crown from the
   * gap beside it is most of the tree: a closed canopy of anything mature is a
   * field of eight to fifteen metre humps with the forest floor between them,
   * and the sheet above already carries twenty-five for the canopy as a whole.
   * Eight is the shallow end of that, and it is what makes the sunward side of
   * a crown read as a lit face rather than a tint.
   */
  const float CROWN_HEIGHT_M = 8.0;
  /**
   * How much of the photograph's own crown contrast to add again on top.
   *
   * In full, not half. The photograph is taken looking straight down, so the
   * light and shade in it is what the crowns do to a nadir view; standing them
   * up adds what they do to an oblique one, and the two are not the same
   * shading applied twice. At just over half the woodland came out as a green
   * wash with a texture in it — measured against the relief switched off, 85%
   * of green pixels moved but the mean move was 12 of 255, which is a tint.
   */
  const float CROWN_DEPTH = 1.0;

  /**
   * Crown-scale relief for a wood: where the crowns are and which way they
   * slope, read off the photograph.
   *
   * This was two octaves of value noise, and the noise was the whole problem.
   * It is a pattern nobody surveyed, laid over a photograph of a real place, so
   * it could not line up with a single actual tree — which is exactly what it
   * looked like: a texture on the ground rather than a wood. It was also the
   * one thing in this project that was invented rather than measured.
   *
   * The crowns are already in the photograph. From above, a canopy is bright on
   * the tops and dark in the gaps between, and that difference survives at the
   * resolution the imagery is served at: measured on the Esri photograph of the
   * Black Forest at zoom 16 — 1.59 metres a texel there — the luminance of a
   * green texel against the average of its four neighbours nine metres apart
   * runs from -62% at the fifth percentile to +99% at the ninety-fifth, with a
   * standard deviation of 55%. That is a strong signal and it is in the right
   * place by construction, because it *is* the trees.
   *
   * So: four taps half a crown out, in this tile's own texture coordinates. The
   * centre against their average says whether this texel is a crown top or a
   * gap; the two differences across say which way the crown slopes, and the
   * shader turns that into a tilted normal so the sun catches the sunward side.
   *
   * Returns the neighbours' average and the two differences, all in luminance;
   * main divides by the average so the measure has no scale in it.
   *
   * Where the photograph is a stretched ancestor rather than this tile's own,
   * all four taps land inside one source texel, the differences go to zero and
   * no relief appears — which is right. There is nothing there to read.
   */
  vec3 crownRelief(vec2 here, vec2 lo, vec2 hi, float e, vec2 dx, vec2 dy) {
    vec3 W = vec3(0.299, 0.587, 0.114);
    float xp = dot(textureGrad(uMap, clamp(here + vec2(e, 0.0), lo, hi), dx, dy).rgb, W);
    float xm = dot(textureGrad(uMap, clamp(here - vec2(e, 0.0), lo, hi), dx, dy).rgb, W);
    float zp = dot(textureGrad(uMap, clamp(here + vec2(0.0, e), lo, hi), dx, dy).rgb, W);
    float zm = dot(textureGrad(uMap, clamp(here - vec2(0.0, e), lo, hi), dx, dy).rgb, W);
    return vec3(0.25 * (xp + xm + zp + zm), xp - xm, zp - zm);
  }

${CLOUD_SHADOW_ONLY_GLSL}
${PLAYER_SHADOW_GLSL}
${whenBest(AIR_GLSL + HAZE_GLSL + LAND_LIGHT_GLSL + DITHER_GLSL)}${whenBest(WATER_LIGHT_GLSL, 'water')}${whenBest(SNOW_DEPTH_GLSL + SNOW_TRAIL_GLSL, 'snow')}
  /**
   * What the ground looks like when there is no photograph of it yet.
   *
   * A single neutral tone, darkened a little on slopes so the relief still
   * reads. Nothing else — no biome guessed from latitude, no sand along a
   * waterline, no rock on anything steep. All of that was invention: it
   * painted an orange desert across ground the imagery had simply not reached
   * yet, and half a hillside would be a plausible-looking lie sitting next to
   * the photograph of the other half.
   *
   * It should also be rare. A tile with no imagery of its own stretches its
   * nearest loaded ancestor, and the streamer asks for those ancestors ahead
   * of the sharp tiles precisely so that this is what you see for a moment
   * rather than what you fly over.
   */
  vec3 groundNotLoaded(float flatness) {
    return mix(vec3(0.24, 0.25, 0.26), vec3(0.34, 0.35, 0.36), flatness);
  }

  #ifdef BEST_WATER
  /**
   * What the photograph round about here says this is. x: that it could be
   * water. y: that it can be nothing else.
   *
   * Water takes the red out of light, so in a picture it has far less red in it
   * than blue; soil, grass, streets and roofs have as much or more. The first is
   * read over about sixteen metres and the second over sixty, so that one boat or
   * one roof does not answer for all of what it stands in. Ice is blue as well,
   * and bright; so is snow in the shade, and no deep water is as pale as that.
   */
  vec2 waterSeen(vec2 uv) {
    if (uHasTexture < 0.5) return vec2(1.0, 0.0);
    const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
    float texel = uTileSpan / (uUvScale * float(textureSize(uMap, 0).x));
    vec3 near = textureLod(uMap, uv, clamp(log2(16.0 / texel), 0.0, 4.0)).rgb;
    vec3 wide = textureLod(uMap, uv, clamp(log2(60.0 / texel), 0.0, 6.0)).rgb;
    float dry = max(smoothstep(0.8, 1.2, near.r / max(near.b, 1e-4)), smoothstep(0.42, 0.65, dot(near, LUMA)));
    float sea = (1.0 - smoothstep(0.32, 0.50, wide.r / max(wide.b, 1e-4)))
      * (1.0 - smoothstep(1.2, 1.6, wide.g / max(wide.b, 1e-4)))
      * (1.0 - smoothstep(0.12, 0.22, dot(wide, LUMA)));
    return vec2(1.0 - dry, sea);
  }
  #endif

  bool cellOn(vec2 p) {
    ivec2 c = ivec2(clamp(floor(p), 0.0, 7.0));
    int bit = c.y * 8 + c.x;
    uint word = bit < 32 ? uCellsLo : uCellsHi;
    return ((word >> uint(bit & 31)) & 1u) == 1u;
  }

  void main() {
    #ifndef FAR_OFF
    #include <logdepthbuf_fragment>
    #endif
    #ifndef WHOLE
    #if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
      // Log depth is log2(1 + w) scaled, so adding log2(k) puts the fragment
      // k times as far off for the depth test and nowhere else.
      // Short of the far end, though, which is where the sky is.
      if (uDepthPush > 0.0) gl_FragDepth = min(0.99998, gl_FragDepth + uDepthPush * logDepthBufFC * 0.5);
    #endif
    // A quarter of a cell's grace past each cell it keeps, so it runs a little
    // way under the built ground beside it. Cut exactly at the line, the
    // stand-in — sunk its hand's breadth — met the edge of the leaf next to it
    // a step lower, and the step was a hairline crack straight through to the
    // sky. Under the leaf it loses the depth test (uDepthPush), so the margin
    // shows only through that crack.
    if (uCellsLo != 0xffffffffu || uCellsHi != 0xffffffffu) {
      vec2 p = clamp(vUv, 0.0, 1.0) * 8.0;
      if (!(cellOn(p + vec2(-0.25, -0.25)) || cellOn(p + vec2(0.25, -0.25))
        || cellOn(p + vec2(-0.25, 0.25)) || cellOn(p + vec2(0.25, 0.25)))) discard;
    }
    #endif
    #ifdef SNOW_TRAIL
    // The patches of ground with footprints in them, which have a shader to
    // themselves (printedGround.js). Before anything else, because what a
    // graphics chip charges for is how much it has to hold on to at once, and
    // it has nothing yet.
    Footing foot = lookInto(vWorld, normalize(vNormalW), snowDepth(vHeight));
    #endif
    vec3 n = normalize(vNormalW);
    float flatness = smoothstep(0.30, 0.92, n.y);
    vec2 uv = uUvOffset + clamp(vUv, 0.0, 1.0) * uUvScale;
    vec3 albedo = texture2D(uMap, uv).rgb;

    // There used to be two octaves of noise multiplied over the ground here,
    // to give a stretched or flat-white tile something to hold on to. It is
    // gone: it is a pattern nobody surveyed, printed over a photograph of
    // somewhere real, and up close it is the thing that made bare rock look
    // like carpet.
    //
    // Woodland relief was tried here too — standing the crowns up out of the
    // light and shade the photograph already has over them, so a forest reads
    // as thousands of separate trees rather than a green wash — and it is not
    // here because the photograph cannot say where the woodland is. Measured
    // over six Esri tiles at zoom 16, scoring each pixel for how green it is
    // and how rough it is at crown scale:
    //
    //   Black Forest    green 0.85   roughness 0.63
    //   Amazon          green 0.40   roughness 0.42
    //   Cambridgeshire  green 0.67   roughness 0.82
    //   Hyde Park       green 0.57   roughness 0.75
    //   central Paris   green 0.09   roughness 2.57
    //   Sahara          green 0.01   roughness 0.48
    //
    // Neither separates a forest from a field of wheat — farmland scores
    // *higher* on both than the Amazon does — so anything keyed off them would
    // have lit tramlines in Cambridgeshire as if they were spruce. Where the
    // woodland is is a thing somebody surveyed: OpenStreetMap's natural=wood
    // and landuse=forest, which this project already fetches from Overpass for
    // the buildings.
    //
    // That was then built with the survey as the mask — the polygons fetched,
    // a sheet laid over each one following the terrain, each vertex normal
    // tilted toward the brighter side of its own patch of photograph — and it
    // was thrown away too, for a different reason. The sheet has to be painted
    // to be drawn, and its colour comes from a vertex every fourteen metres,
    // while the ground under it wears a photograph with a texel every half
    // metre. Covering sharp imagery with a coarse Gouraud sheet loses more
    // detail than the tilted normals add: measured over the Black Forest, in
    // the densest patch of canopy on screen, local relief went from 16.42
    // without the sheet to 15.60 with it — 0.95 times, the wrong way.
    //
    // The third way is the one that works, and it is the one written up above:
    // the survey rasterised into a mask, and no geometry at all. The mask says
    // only *where* — OpenStreetMap's own natural=wood and landuse=forest, drawn
    // into a sheet that follows the camera, six metres a texel — and every bit
    // of the shading happens here, at the photograph's resolution. Nothing
    // coarse is laid over anything sharp, and the ground you walk on does not
    // move, because none of this is geometry.
    //
    // The mask's value carries the leaf type as well as the fact of the wood:
    // conifers are narrow and regular and get a shallower bump than the wide
    // lumpy crowns of a broadleaf.
    float texelLuma = dot(albedo, vec3(0.299, 0.587, 0.114));
    #ifndef WITHOUT_WOODS
    float wood = 0.0;
    if (uHasWood > 0.5) {
      vec2 wuv = (vWorld.xz - uWoodOrigin) / uWoodSpan;
      vec2 fromEdge = min(wuv, 1.0 - wuv);
      float inside = smoothstep(0.0, CANOPY_EDGE_FADE, min(fromEdge.x, fromEdge.y));
      if (inside > 0.0) {
        wood = texture2D(uWoodMask, clamp(wuv, 0.0, 1.0)).r * inside;
        // Only where the ground is ground. A cliff face inside a forest
        // polygon is rock, and rock does not have crowns on it.
        wood *= flatness;
      }
    }
    // Where nobody drew a wood, ask the photograph. The survey is the better
    // answer and stays on top of this: the larger of the two, not the sum, so a
    // mapped forest is never made lumpier by the measurement agreeing with it.
    //
    // uCanopy answers "is the green in this square canopy-like", one number for
    // the square. Where to apply it is a different question and has to be asked
    // per pixel, or a square that is a sixth wood and five sixths tan scrub
    // bumps neither: the tan because it is not trees, and the wood because the
    // square's average washed it out. That is exactly the case that was asked
    // for — a small deep-green section against a contrasting colour — and it is
    // why the bumps never turned up on it.
    //
    // So: how green *this* texel is, against its own red and blue. Tan, rock,
    // road and water go to zero and stay flat; the wood inside the same square
    // gets the whole of the square's score.
    //
    // Green as a proportion of this texel's own brightness, not as a raw
    // difference, and that distinction is the whole of it. In linear light a
    // canopy is dark: over the Esri photograph of the Black Forest at zoom 16
    // the median texel's green beats its own red and blue by 0.009 of full
    // scale, so a raw difference scaled by eight scored it 0.073 and the relief
    // under it came out below two per cent — which is why there were no bumps
    // on the trees. By proportion the same texel is unmistakably green. The old
    // form also had it backwards: the darker the wood, the flatter it went,
    // when a dark wood is the denser one.
    //
    // Normalised against green plus its strongest rival, so there is no scale
    // in the measure and it cannot run away — numerator and denominator carry
    // the same terms. Tan, rock and road have red or blue on top and go to zero
    // on the subtraction, as before.
    //
    // What a ratio cannot see is a texel too dark to have a colour. Deep water
    // is nearly black and a hair green, and by proportion alone every texel of
    // Lake Geneva came out a full one. So it is gated on there being light to
    // judge by: over these same photographs open water sits at 0.0056 linear
    // luminance and holds within a thousandth of that, while the Black Forest's
    // median texel is 0.056 and Hyde Park's 0.034.
    //
    // The two knees are where the photographs put them. Measuring greenness on
    // texels bright enough to have a colour, the Black Forest comes out
    // *bimodal* — the shadowed gaps between crowns are not green at all
    // (quarter percentile -0.079) and the crown tops emphatically are (three
    // quarters 0.379, ninth tenth 0.484) — while bare rock in the Alps sits at
    // 0.000 across the whole tile. A foot at 0.05 and a shoulder at 0.35 puts
    // the crown tops at a full one and leaves rock, road and tan at nothing.
    float rival = max(albedo.r, albedo.b);
    float greenness = (albedo.g - rival) / (albedo.g + rival + 1e-4);
    float greenHere = smoothstep(0.05, 0.35, greenness)
      * smoothstep(0.008, 0.020, texelLuma);
    wood = max(wood, uCanopy * flatness * greenHere * uHasTexture);
    // And only where there is a crown to stand up. Off the crowns the amount is
    // nought and all of it comes to nothing, but the four reads are dear: sharp
    // ones, along ground seen edge on. Every texel of a square with a wood
    // anywhere near it used to pay for them, and that was a third of a frame on
    // Low. Which way the picture runs across the screen is asked up here, because
    // inside a branch that some of the spots side by side do not take there is
    // no telling.
    vec2 uvAcross = dFdx(uv);
    vec2 uvDown = dFdy(uv);
    float amount = wood * uWoodStrength;
    if (amount > 0.0 && (uCanopy > 0.01 || uHasWood > 0.5)) {
      // Half a crown, in this tile's own texture coordinates: uTileSpan is how
      // wide the tile is on the ground and uUvScale the slice of the texture it
      // wears, so this holds at every zoom and every latitude.
      // Half a crown — or one texel of whatever photograph this square is
      // actually wearing, whichever is wider.
      //
      // A square with no photograph of its own wears an ancestor's, stretched.
      // At sixteen times magnification half a crown is a quarter of a texel, so
      // all four taps land inside the same one, every difference is nought and
      // no relief appears at all. That is why there were no bumps from the air
      // and plenty from seventy metres: at altitude almost every square on
      // screen is stretched. Clamping to a texel and a half reads the same
      // photograph at the scale it actually has — twenty-eight metres rather
      // than four and a half on a sixteen-times square, so it is wood-scale
      // mottling instead of crowns, which is the honest answer for a
      // photograph that no longer holds crowns.
      float texel = 1.5 * uUvScale / 256.0;
      float e = max(CROWN_HALF_M * uUvScale / max(uTileSpan, 1.0), texel);
      vec2 lo = uUvOffset + 0.002 * uUvScale;
      vec2 hi = uUvOffset + 0.998 * uUvScale;
      vec3 crown = crownRelief(uv, lo, hi, e, uvAcross, uvDown);
      float around = max(crown.x, 0.004);
      // Two things, and the second is the one that reads. Tilting the normal
      // along the crown's own slope is what makes the sunward side of a crown
      // brighter than its far side; +u runs east and +v runs south on every
      // tile, so the differences are already the height field's gradient once
      // they are scaled from luminance into metres.
      float slope = CROWN_HEIGHT_M / (2.0 * CROWN_HALF_M * around);
      n = normalize(n + vec3(-crown.y, 0.0, -crown.z) * slope * amount);
      // And deepening the gaps between the crowns, which is what actually makes
      // a canopy read as a canopy from the air. Around one, so a crown top is
      // the photograph a little lifted and a gap is the photograph a little
      // under — the photograph's own crown contrast, added again at just over
      // half strength. Clamped either side so a blown highlight or a black
      // shadow next to one cannot invert it.
      float lift = (texelLuma - crown.x) / around;
      albedo *= clamp(1.0 + lift * amount * CROWN_DEPTH, 0.4, 1.8);
    }
    #endif

    float lambert = max(dot(n, uSunDir), 0.0);
    float wrapped = lambert * 0.62 + 0.38;
    // How much of the sky dome this face can see. Flat ground sees all of it;
    // a wall sees half. It is the difference between a valley floor and its
    // sides, and it is the only shading here that the photograph does not
    // already contain.
    float sky = 0.5 + 0.5 * n.y;
    // Shadow the sun, not the sky: under cloud the ground is still lit from
    // above, it is just no longer lit from one direction.
    float shade = cloudShadow(vWorld);

    // The photograph is a finished picture and is never re-graded.
    //
    // A camera took it and the provider's own processing tone-mapped it
    // already. Running it through a film curve a second time is a double
    // tone-map, and no amount of exposure undoes that: searching every
    // combination of lighting gain and exposure, the closest any of them gets
    // to returning the source is seventeen levels out, because the curve
    // crushes shadows and compresses highlights by construction. Deep forest
    // at 45 was coming back at 19, which is why the ground looked darker and
    // duller than the tile it was drawn from — and darker than the minimap,
    // which draws the same tile with nothing done to it at all.
    //
    // So it is modulated, not relit. Relief and cloud shadow are multipliers
    // around one: fully sunlit flat ground is the photograph exactly, and a
    // shaded slope is about a tenth darker. The sun that lit this ground is
    // already in the picture.
    float relief = (0.82 + 0.18 * wrapped) * (0.94 + 0.06 * sky);
    vec3 lit = albedo * relief * shade;

    // Ground with no photograph is the one thing here we do compute, so it
    // gets the full relief treatment — there is nothing to double up with.
    vec3 bare = groundNotLoaded(flatness) * (uAmbient * (0.78 + 0.34 * sky) + uSunColor * wrapped * shade);
    lit = mix(bare, lit, uHasTexture);

    #ifdef REAL_SNOW
    // Snow, as deep as it lies here.
    //
    // It used to be the same white over everything, and that is a film: the
    // woods went as pale as the fields, and what it looked like was a photograph
    // left in the sun. So the photograph says what is under it. A field, a
    // pasture or a scree goes white; a wood is dark from above all winter,
    // dusted and no more; a lake stays a lake; and a cliff keeps none.
    vec3 white = vec3(0.0);
    float snowy = 0.0;
    float turned = 0.0;
    float nearBy = 0.0;
    float laid = snowDepth(vHeight - 60.0 * vNormalW.z * sign(uLatitude));
    if (laid > 0.0) {
      vec3 ray = vWorld - cameraPosition;
      float away = length(ray);
      ray /= max(away, 1e-3);
      float holds = smoothstep(0.35, 0.80, flatness);
      vec3 top = n;
      vec2 at = vWorld.xz;
      float down = 0.0;
      float hollow = 1.0;
      float sunIn = 1.0;
      #ifdef SNOW_TRAIL
      // Unless somebody has walked here: see the top of main().
      top = foot.top;
      at = foot.at;
      down = foot.down;
      hollow = foot.hollow;
      sunIn = foot.sunIn;
      #if defined( USE_LOGARITHMIC_DEPTH_BUFFER )
        // As far off as what is seen, so a boot standing in its own print is in
        // front of the floor of it and not under the ground.
        if (foot.on > 0.0 && vIsPerspective != 0.0) {
          gl_FragDepth = log2(1.0 + (vFragDepth - 1.0) * (1.0 + foot.on / away)) * logDepthBufFC * 0.5;
        }
      #endif
      #endif
      // What the wind does to the top of it: low ripples across, and lumps the
      // size of a thumb. Near enough to see them, and nowhere else. Nor in a
      // print: down a wall they were ribs. A low sun makes much of the least of
      // them, so they are less then, or the snow is in patches.
      #ifndef FAR_OFF
      if (away < 45.0) {
        vec2 on = at - uSnowPin;
        vec3 ripple = lumps(vec2(on.x * 1.1 + on.y * 0.7, on.y * 3.0 - on.x * 1.9));
        vec2 slope = vec2(ripple.y * 1.1 - ripple.z * 1.9, ripple.y * 0.7 + ripple.z * 3.0) * 0.016 * (1.0 - smoothstep(15.0, 45.0, away));
        if (away < 13.0) slope += lumps(on * 15.0).yz * 0.0525 * (1.0 - smoothstep(4.0, 13.0, away));
        slope *= mix(0.4, 1.0, smoothstep(0.08, 0.35, uSunDir.y));
        top = normalize(top + vec3(-slope.x, 0.0, -slope.y) * smoothstep(0.0, 0.06, laid - down) * (1.0 - smoothstep(0.0, 0.03, down)));
      }
      #endif
      float left = max(laid - down, 0.0);
      // What is under it, off the photograph: at this spot, and for some fourteen
      // metres round. The second is what tells a field from a wood. Both have
      // dark spots in them and light ones, and spot by spot a wood came out as
      // white specks on grey. A square knows nothing of the one beside it, though,
      // and where a wood meets a field at the edge of one the two made different
      // things of it, which was a line. So along the edges what is close by, no
      // closer than a tree is wide, has to be bright as well.
      float photo = mix(0.2, texelLuma, uHasTexture);
      float texel = uTileSpan / (uUvScale * float(textureSize(uMap, 0).x));
      float inside = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y)) * uTileSpan;
      const vec3 BRIGHT = vec3(0.299, 0.587, 0.114);
      float about = dot(textureLod(uMap, uv, clamp(log2(14.0 / texel), 0.0, 5.0)).rgb, BRIGHT);
      if (inside < 8.0) {
        float closeBy = dot(textureLod(uMap, uv, clamp(log2(5.0 / texel), 0.0, 5.0)).rgb, BRIGHT);
        about = min(about, mix(closeBy, about, smoothstep(2.0, 8.0, inside)));
      }
      about = mix(0.2, about, uHasTexture);
      float field = smoothstep(0.055, 0.13, about);
      // Water has next to no red in it, and lies flat.
      float dry = mix(1.0, max(smoothstep(0.28, 0.55, albedo.r / max(albedo.b, 1e-4)), 1.0 - smoothstep(0.97, 0.995, vNormalW.y)), uHasTexture);
      // That is how it looks from a way off. Close to, what the picture has there
      // is a road, a car or the floor of a wood, and deep snow is on all of them.
      #ifdef FAR_OFF
      const float close = 0.0;
      #else
      float close = (1.0 - smoothstep(25.0, ${CLOSE_BY_M.toFixed(1)}, away)) * mix(0.55, 1.0, smoothstep(0.03, 0.15, laid));
      #endif
      // A field is white but for what stands in it; a wood is dusted, its
      // crowns far more than the gaps between them, and is still a dark thing.
      float dusted = photo / (photo + 0.05);
      float lies = mix(0.5 * dusted * dusted, 0.97 * (1.0 - exp(-photo / 0.035)), field);
      lies = mix(lies, 0.96, close) * max(dry, close);
      // Thin, it is see-through. Where the picture has snow in it already, as
      // white as this and not a pale roof, it knows better.
      float snowed = smoothstep(0.65, 0.90, photo) * smoothstep(0.80, 0.98, albedo.b / max(albedo.r, 1e-4)) * uHasTexture;
      lies *= (1.0 - exp(-26.0 * left)) * holds * (1.0 - 0.6 * (1.0 - close) * snowed);
      // It hides the light and shade the photograph has in it, and has to be
      // given its own: one on the level, more towards the sun, less and bluer
      // away from it. With Best graphics the hill it lies on has its light given
      // to it below, along with everything else, and only the rest is due here.
      #ifdef BEST_GRAPHICS
      float due = max(dot(n, uSunDir), 0.0);
      #else
      float due = max(uSunDir.y, 0.0);
      #endif
      float sunny = max(dot(top, uSunDir), 0.0) * sunIn;
      #ifdef BEST_CLOUDS
      // Under a covered sky the light comes from all over it, and a print is only
      // as dark as it is deep.
      sunny = mix(sunny, due, 0.7 * skyCovered());
      #endif
      float toSun = clamp((sunny * 0.62 + 0.38 * hollow) / (0.62 * due + 0.38), 0.25, 1.3);
      #ifdef BEST_GRAPHICS
      // How much of the sun that is on this slope misses this bit of it: the wall
      // of a print, or, with the snow round about to light it, half as much the
      // far side of a ripple.
      turned = smoothstep(0.0, 1.0, 1.0 - sunny / max(due, 0.05)) * mix(0.45, 1.0, smoothstep(0.0, 0.03, down)) * smoothstep(0.0, 0.05, uSunDir.y);
      #endif
      vec3 snowfield = mix(vec3(0.58, 0.68, 0.83), vec3(0.93, 0.94, 0.95), smoothstep(0.40, 1.0, toSun))
        * (0.80 + 0.20 * (0.5 + 0.5 * top.y)) * mix(1.0, toSun, 0.45);
      // Lanes, hedges and the edges of fields still show in it, as light and
      // shade and not as colour. That much of what is under it comes through.
      float stands = field * smoothstep(0.0, 8.0, inside) * (photo / max(about, 0.01) - 1.0);
      snowfield *= clamp(1.0 + mix(0.35, 0.16, close) * stands, 0.65, 1.06);
      // In full daylight a camera is set so that snow is not quite white. At
      // white there is nothing left to draw a footprint with. With the sun low
      // Best graphics takes some of this off the light itself.
      #ifdef BEST_GRAPHICS
      snowfield *= mix(0.83, 0.85, smoothstep(0.0, 0.4, uLowSun));
      #else
      snowfield *= 0.83;
      #endif
      // The night light is set for woods and fields. Snow is still the brightest
      // thing in it, and it is still night.
      snowfield *= 1.0 - 0.86 * uNight;
      // And what stands out of it is not in the leaf it was photographed in, nor
      // is the grass on a slope too steep to keep any.
      float leaf = smoothstep(0.0, 0.18, (albedo.g - max(albedo.r, albedo.b)) / (albedo.g + 1e-3));
      lit = mix(lit, dot(lit, vec3(0.299, 0.587, 0.114)) * vec3(1.08, 0.98, 0.88),
        mix(0.35, 0.8, leaf * smoothstep(0.03, 0.12, photo)) * smoothstep(0.0, 0.12, laid) * (1.0 - snowed));
      lit = mix(lit * mix(1.0, hollow, min(1.0, down * 20.0)), min(snowfield, vec3(1.0)) * shade, lies);
      white = snowfield * lies;
      snowy = lies;
      nearBy = 1.0 - smoothstep(60.0, 900.0, away);
    }
    #endif

    // Anyone standing or flying between this patch and the sun.
    #ifdef FAR_OFF
    float unshaded = 1.0;
    #else
    float unshaded = playerShadow(vWorld, uSunDir);
    #endif

    #ifdef BEST_GRAPHICS
    // The sun that is up now, when it is low enough to look nothing like the one
    // in the photograph: its colour, which way the ground faces it, and the hills
    // between the two.
    float open = hillSun(vWorld, 1.0);
    float facing = facingTheSun(n);
    // Where a hill or a cloud is in the way already nobody has a shadow to throw,
    // but for what they keep off of the sky.
    float sunned = open * sunPastCloud(shade);
    float thrown = min((1.0 - unshaded) / max(uCasterB[0].w, 0.02), 1.0);
    unshaded = 1.0 - (1.0 - unshaded) * mix(0.15, 1.0, sunned);
    float hidden = 0.0;
    #ifdef REAL_SNOW
    // On snow it is the sun that is missing from a shadow and not a share of the
    // light, the same as behind a hill or in a print.
    hidden = snowy * uLowSun * thrown;
    unshaded = mix(unshaded, 1.0, hidden);
    #endif
    float sunHere = open * (1.0 - hidden);
    lit = inThisLight(lit, facing, sunHere);
    #ifdef REAL_SNOW
    // Snow lies among snow, and every slope of it lights the ones across from
    // it: the side away from the sun is blue, and never dark. The less light it
    // has of its own, the more that is.
    float has = dot(uDayShade + uDaySun * (facing * sunHere), vec3(0.2126, 0.7152, 0.0722));
    lit += white * uDayShade * (0.7 * max(1.0 - has, 0.0));
    // A camera set for snow takes some of the colour out of an evening. With all
    // of it left in, what is at your feet was sand.
    lit = mix(lit, vec3(dot(lit, vec3(0.299, 0.587, 0.114))), 0.4 * snowy * nearBy * uLowSun * sunHere);
    #endif
    lit = byNight(lit, uNight);
    #else
    lit = mix(lit, lit * vec3(0.46, 0.52, 0.7), uNight);
    #endif

    lit *= unshaded;
    #ifdef REAL_SNOW
    if (snowy > 0.0) {
      // Under a cloud, behind somebody or turned away, snow has only the sky to
      // light it, and white shows what colour that is: blue, unless there is no
      // blue to be seen. With the sun's own left in it, it was sand.
      float under = 1.0 - sunPastCloud(shade);
      #ifdef BEST_GRAPHICS
      float behind = max(thrown * smoothstep(0.0, 0.5, sunned), turned);
      #else
      float behind = min((1.0 - unshaded) * 2.2, 1.0);
      #endif
      #ifdef BEST_CLOUDS
      vec3 skylit = vec3(1.0) + under * mix(vec3(-0.06, -0.005, 0.07), vec3(-0.015, 0.0, 0.02), skyCovered());
      #else
      vec3 skylit = vec3(1.0) + under * vec3(-0.035, 0.0, 0.05);
      #endif
      skylit += behind * vec3(-0.10, 0.0, 0.12);
      lit = mix(lit, dot(lit, vec3(0.299, 0.587, 0.114)) * skylit, snowy * max(under, behind));
    }
    #endif

    // Water.
    //
    // The sea here is the ground clamped to sea level, and the photograph over
    // it is a real picture of that sea — so the photograph stays. What a
    // picture taken from orbit looking straight down cannot contain is what
    // the surface does from *where you are*: the sky it reflects at a grazing
    // angle and the sun it throws back at you. Both are physics rather than
    // decoration, and between them they are the whole reason the sea is not
    // black. Measured over the Strait of Gibraltar, the raw Esri pixels there
    // are (3, 12, 19) — deep ocean seen from space really is almost black, and
    // drawing it as a bare photograph is drawing it as almost black.
    //
    // Water used to be recognised by having a surveyed depth under it, and
    // that was the bug: of eighty tiles standing at sea level in that view,
    // five had bathymetry. The other seventy-five were open ocean that the
    // water shading never touched. What actually marks water is that the
    // surface got clamped to sea level — with one guard, because ground whose
    // elevation has not arrived reads as sea level too, and without the guard
    // an unmeasured continent would come up as an ocean.
    float wet = uMeasured * (1.0 - smoothstep(0.0, 2.0, vHeight));
    // Only Earth has a sea. Everywhere else height nought is just the datum
    // the maps are measured from, and plenty of Mars is below it, dry.
    wet *= ${ON_EARTH ? '1.0' : '0.0'};
    #ifdef BEST_WATER
    // Best graphics: the same two things, off waves that are really there. See
    // waves.js.
    //
    // Waves on a field would be a flood, so height is not enough to put them
    // there. Half of Holland is under sea level, and the photograph is asked:
    // where it plainly shows land, what is below draws it, as it always has. It
    // is asked the other way too. Heights are measured thirty metres apart, so
    // the foot of a cliff stands a little way out into the sea, and the water
    // climbs it: up to a mast's height, where the picture shows sea and nothing
    // else, it is sea. Looked down on, that is: from a boat it would be water
    // standing up the rock, so there the cliff is left as it is.
    vec4 stride = seaStride(vWorld.xz);
    float low = uMeasured * (1.0 - smoothstep(25.0, 50.0, vHeight)) * ${ON_EARTH ? '1.0' : '0.0'};
    low *= max(1.0 - smoothstep(0.0, 2.0, vHeight), smoothstep(0.04, 0.14, (cameraPosition.y - vWorld.y) / max(vDist, 1.0)));
    if (low > 0.001) {
      vec2 seen = waterSeen(uv);
      float waves = max(wet * seen.x, low * seen.y);
      if (waves > 0.001) {
        lit = mix(lit, waterLight(lit, vWorld, seaSlopes(vWorld.xz, stride), open * sunPastCloud(shade)), waves);
      }
      wet *= 1.0 - seen.x;
    }
    #endif
    #ifndef WITHOUT_SEA
    if (wet > 0.001) {
      vec3 view = normalize(cameraPosition - vWorld);
      float facing = clamp(view.y, 0.0, 1.0);
      // Schlick, with water's 2% reflectance straight down.
      // Plus a little that a flat mirror would not give you: a real surface is
      // never flat, and the wave facets bounce some sky back however you look
      // at it. Without it, water seen from above goes to nearly black.
      float fresnel = 0.08 + 0.92 * pow(1.0 - facing, 5.0);
      vec3 halfV = normalize(view + uSunDir);
      // A broad lobe: wind roughens the surface, so the sun comes back as a
      // path across the water rather than as one point of light.
      float glint = pow(max(halfV.y, 0.0), 90.0);
      // Six tenths of the sky at most (uSeaSkyShare), not the 0.85 it was. Towards the horizon
      // the fresnel term runs to one, and at 0.85 a bay twenty kilometres off
      // came out the horizon's own colour: from the air, holes in the world
      // where the sky showed through — measured over New York, with nothing
      // missing behind them. The distance haze still fades them as it fades
      // everything; this only stops the water doing it first.
      vec3 surface = mix(lit, uFogColor * 1.06, fresnel * uSeaSkyShare);
      surface += uSunColor * glint * 0.5 * (1.0 - uNight);
      // There used to be a depth tint here — deep water darkened and made
      // bluer, shallow water left alone — and it is the grid over the sea.
      //
      // The sea bed comes in as a per-vertex attribute, so the tint is a
      // piecewise-linear field sampled on the terrain mesh, and two tiles at
      // different levels of detail sample it at different resolutions. Along
      // every edge where they meet, the tint steps. That is the dotted grid,
      // the wedges and the long straight lines across the water, all of it:
      // amplified six times, the difference the tint makes is bounded by hard
      // polygon edges with square corners, and it moves 39,104 pixels of open
      // sea by up to 77 levels.
      //
      // Widening its range only spread the facets out; nothing hid them,
      // because the faceting is the sampling, not the curve.
      //
      // It is gone, and nothing replaces it, because nothing needs to: a
      // photograph of the sea taken from orbit already shows deep water dark
      // and a sandbank pale — measured over the Strait, the raw Esri pixels
      // run from (3, 12, 19) in the deep channel to (150, 168, 170) over the
      // Tarifa shallows. The picture had the answer and this was drawing over
      // it with a worse one.
      lit = mix(lit, surface, wet);
    }
    #endif

    // The air between here and there: see the vertex shader.
    lit = lit * vAirClear + vAirAdd;

    gl_FragColor = vec4(lit, 1.0);
    #include <colorspace_fragment>
    #ifdef BEST_GRAPHICS
    gl_FragColor.rgb += dither(gl_FragCoord.xy);
    #endif
  }
`;

const WHITE_PIXEL = (() => {
  const data = new Uint8Array([255, 255, 255, 255]);
  const tex = new THREE.DataTexture(data, 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

/** What the woodland mask reads before any survey has arrived: no woodland. */
const BLACK_PIXEL = (() => {
  const tex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  tex.needsUpdate = true;
  return tex;
})();

/** The numbers the ground's shader reads that are a square's own: its photograph, and how it stands. */
export function squareUniforms() {
  return {
    uMap: { value: WHITE_PIXEL },
    uUvOffset: { value: new THREE.Vector2(0, 0) },
    uUvScale: { value: 1 },
    uHasTexture: { value: 0 },
    // Whether this tile's relief was actually measured when it was built.
    // Set per node in Terrain.build; see the water block above.
    uMeasured: { value: 0 },
    uWalk: { value: 0 },
    uSink: { value: 0 },
    uDepthPush: { value: 0 },
    /** What lets the graphics card turn away what is hidden. See depthBound.js. */
    uDepthLine: depthLine(),
    uCellsLo: { value: 0xffffffff },
    uCellsHi: { value: 0xffffffff },
    uMorph: { value: 1 },
    uCanopy: { value: 0 },
    // How wide this tile is on the ground. Set per node in Terrain.build, so
    // the canopy can be sampled at a crown's width whatever zoom it is at.
    uTileSpan: { value: 1 },
  };
}

/**
 * @param {object} [own] a square's own numbers, where the material is for one. See squareUniforms.
 * @param {string[]} [cuts] what to leave out. See CUTS_GLSL.
 */
export function createTerrainMaterial(shared, own = squareUniforms(), cuts = []) {
  return wearLook(new THREE.ShaderMaterial({
    uniforms: {
      ...own,
      uLatitude: shared.uLatitude,
      uHasRelief: shared.uHasRelief,
      uEarthRadius: shared.uEarthRadius,
      uCurvature: shared.uCurvature,
      uSunDir: shared.uSunDir,
      uSunColor: shared.uSunColor,
      uAmbient: shared.uAmbient,
      uFogColor: shared.uFogColor,
      uFogDensity: shared.uFogDensity,
      uFogEnabled: shared.uFogEnabled,
      ...snowUniforms(shared),
      uSeaSkyShare: shared.uSeaSkyShare,
      uNight: shared.uNight,
      uCloudTime: shared.uCloudTime,
      uCloudCover: shared.uCloudCover,
      uCloudHeight: shared.uCloudHeight,
      ...airUniforms(shared),
      ...landLightUniforms(shared),
      ...waterUniforms(shared),
      ...cloudUniforms(shared),
      uWoodMask: shared.uWoodMask,
      uWoodOrigin: shared.uWoodOrigin,
      uWoodSpan: shared.uWoodSpan,
      uHasWood: shared.uHasWood,
      uWoodStrength: shared.uWoodStrength,
      uCasterA: shared.uCasterA,
      uCasterB: shared.uCasterB,
      uCasterCount: shared.uCasterCount,
    },
    vertexShader: TERRAIN_VERT,
    fragmentShader: TERRAIN_FRAG,
    defines: { ...earlyDefines(), ...Object.fromEntries(cuts.map((cut) => [cut, ''])) },
  }));
}

/**
 * The same again, and it can look down into a footprint: for the patches of a
 * square that somebody has walked on, see printedGround.js. It reads the very
 * numbers the square's own material does, so what happens to one happens to both.
 */
export function createPrintsMaterial(ground) {
  return wearLook(new THREE.ShaderMaterial({
    uniforms: ground.uniforms,
    vertexShader: TERRAIN_VERT,
    fragmentShader: TERRAIN_FRAG,
    defines: { SNOW_TRAIL: '', ...earlyDefines() },
  }));
}

/**
 * The planet's curve, for anything drawn with one of three.js's own materials.
 *
 * The ground has bent away from you by d^2/2R since the start (TERRAIN_VERT),
 * and so have the sea floor, the edge wall and other players. The rest of the
 * world did not: the scanned city, the surveyed buildings and the cloud deck
 * stood on a flat plate while the land under them curved off. From the street
 * that is nothing — a kilometre away the drop is eight centimetres — but from a
 * few thousand metres up, with the city twenty kilometres out, the scan stood
 * thirty metres proud of ground that had sunk beneath it, and the horizon read
 * as a table top with a curved cloth over half of it.
 *
 * This is the same drop, the same radius and the same uniforms, applied after
 * three.js has placed the vertex: measured from the camera, so where you are
 * nothing moves, and it only shows where there is distance for it to show.
 * Pushed down along the world's vertical, which in view space is the view
 * matrix's second column, so it costs one multiply-add on top of the drop.
 *
 * Raycasts read the geometry unbent, and that is sound for the same reason it
 * is for the terrain: what a walker or a lander tests against is within a few
 * hundred metres, where the bend is under a centimetre.
 */
export const BEND_PARS_GLSL = /* glsl */ `
uniform float uEarthRadius;
uniform float uCurvature;
`;

const BEND_PROJECT_GLSL = /* glsl */ `#include <project_vertex>
  {
    vec4 bendWorld = vec4(transformed, 1.0);
    #ifdef USE_BATCHING
      bendWorld = batchingMatrix * bendWorld;
    #endif
    #ifdef USE_INSTANCING
      bendWorld = instanceMatrix * bendWorld;
    #endif
    bendWorld = modelMatrix * bendWorld;
    vec2 bendOffset = bendWorld.xz - cameraPosition.xz;
    float bendDrop = uCurvature * dot(bendOffset, bendOffset) / (2.0 * uEarthRadius);
    mvPosition.xyz -= bendDrop * viewMatrix[1].xyz;
    gl_Position = projectionMatrix * mvPosition;
  }`;

/**
 * Bend a built-in material's shader with the planet. Call from onBeforeCompile
 * with the shared uniforms; it is a no-op on a shader with no project_vertex.
 */
export function bendShader(shader, shared) {
  if (!shader.vertexShader.includes('#include <project_vertex>')) return;
  shader.uniforms.uEarthRadius = shared?.uEarthRadius ?? { value: WORLD_RADIUS };
  shader.uniforms.uCurvature = shared?.uCurvature ?? { value: 1 };
  shader.vertexShader = `${BEND_PARS_GLSL}\n${shader.vertexShader}`
    .replace('#include <project_vertex>', BEND_PROJECT_GLSL);
}

/** The same drop on the CPU, for things placed rather than shaded. */
export function curvatureDrop(distance, shared = null) {
  const curvature = shared?.uCurvature?.value ?? 1;
  const radius = shared?.uEarthRadius?.value ?? WORLD_RADIUS;
  return (curvature * distance * distance) / (2 * radius);
}

/** The sea's sky share with Realistic water on and off. See uSeaSkyShare. */
export const SEA_SKY_SHARE = Object.freeze({ on: 0.6, off: 0.85 });

/** Shared uniforms every terrain tile reads from, updated once per frame. */
export function createSharedUniforms() {
  return {
    // The world's radius, which is Earth's on Earth. Named for where it started.
    uEarthRadius: { value: WORLD_RADIUS },
    uCurvature: { value: 1 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3).normalize() },
    uSunColor: { value: new THREE.Color(1, 0.97, 0.92) },
    uAmbient: { value: new THREE.Color(0.34, 0.37, 0.44) },
    uFogColor: { value: new THREE.Color(0.68, 0.75, 0.85) },
    uFogDensity: { value: 1 / 26000 },
    uFogEnabled: { value: 1 },
    /** The height snow lies from, metres: nothing until somebody says. See world/snow.js. */
    uSnowLine: { value: NO_SNOW_M },
    ...createSnowUniforms(),
    /**
     * The most of the horizon's colour the sea reflects, towards a grazing
     * angle. 0.6 with Realistic water on; 0.85, as it always was, with it off.
     * The game sets it each frame from the setting.
     */
    uSeaSkyShare: { value: SEA_SKY_SHARE.on },
    uLatitude: { value: 0 },
    uHasRelief: { value: 0 },
    uNight: { value: 0 },
    /**
     * What the air does to light round the sun, for the sky and for the rim
     * that has to match it: the colour it scatters toward and how strongly.
     * On Earth that is the sun's own colour; on Mars it is blue, which is why
     * a Martian sunset is blue; in a vacuum there is none.
     */
    uScatterColor: { value: new THREE.Color(1.6, 1.52, 1.36) },
    uScatterStrength: { value: 1 },
    /**
     * Where the woods are, written by Woodland from the OpenStreetMap survey.
     * Zero everywhere it has not been told otherwise, which is the same as no
     * woodland: nothing here ever invents one.
     */
    uWoodMask: { value: BLACK_PIXEL },
    uWoodOrigin: { value: new THREE.Vector2() },
    uWoodSpan: { value: 1 },
    uHasWood: { value: 0 },
    /** How pronounced the canopy is. The Ground detail setting scales it. */
    uWoodStrength: { value: 1 },
    /**
     * The cloud deck, shared with the sky so the ground can be shadowed by the
     * clouds that are actually above it. Written by Weather each frame.
     */
    uCloudTime: { value: 0 },
    uCloudCover: { value: 0.4 },
    uCloudHeight: { value: 2100 },
    /** Players' shadows, written each frame by PlayerShadows. See PLAYER_SHADOW_GLSL. */
    uCasterA: { value: Array.from({ length: MAX_PLAYER_SHADOWS }, () => new THREE.Vector4()) },
    uCasterB: { value: Array.from({ length: MAX_PLAYER_SHADOWS }, () => new THREE.Vector4()) },
    uCasterCount: { value: 0 },
    /** And what Best graphics adds: the sky's table, the low sun's light, the waves, the clouds. */
    ...bestUniforms(),
    ...waveUniforms(),
    ...cloudSharedUniforms(),
  };
}

/**
 * Sky dome: an air-mass gradient, forward scattering round the sun, and a sun
 * disc. No lens flare, no god rays, nothing the eye would not see.
 *
 * With Best graphics on, the air's own light instead, from the table
 * atmosphere.js works out, and the sun in it.
 */
const SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize((modelMatrix * vec4(position, 1.0)).xyz - cameraPosition);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    // As far off as there is, and painted after the ground: only where there is
    // nothing in front of it. It used to come first, and most of it was painted over.
    gl_Position.z = gl_Position.w;
  }
`;

const SKY_FRAG = /* glsl */ `
#ifdef BEST_GRAPHICS
  precision highp float;
  uniform vec3 uGround;
  uniform vec3 uSunDir;
  uniform vec3 uSunLight;
  uniform float uSunRadius;
  varying vec3 vDir;
${AIR_GLSL + DITHER_GLSL}

  void main() {
    vec3 dir = normalize(vDir);
    float up = dir.y;
    vec3 light = airLight(dir);

    // The sun: a disc a little darker at its rim, as it is, and the glare an
    // eye or a lens puts round anything that bright. Its own colour, which is
    // white overhead and orange by the time it touches the ground.
    float angle = length(dir - uSunDir);
    float across = clamp(angle / uSunRadius, 0.0, 1.0);
    float disc = (1.0 - smoothstep(uSunRadius * 0.94, uSunRadius * 1.06, angle)) * (0.55 + 0.45 * sqrt(1.0 - across * across));
    float glare = 6.0 * exp(-angle * 70.0) + 1.5 * exp(-angle * 22.0) + 0.3 * exp(-angle * 6.0);
    float risen = smoothstep(uSkyHorizon - 0.004, uSkyHorizon + 0.004, up);
    light += uSunLight * (disc * 26.0 + glare) * risen;
    vec3 sky = 1.0 - exp(-light);

    // Under the horizon there is ground, a long way off through a lot of air.
    sky = mix(sky, uGround, smoothstep(0.0, -0.12, up - uSkyHorizon) * 0.85);

    gl_FragColor = vec4(clamp(sky, 0.0, 1.0), 1.0);
    #include <colorspace_fragment>
    gl_FragColor.rgb += dither(gl_FragCoord.xy);
  }
#else
  precision highp float;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunSize;
  varying vec3 vDir;

  void main() {
    vec3 dir = normalize(vDir);
    float up = dir.y;

    // How much air you are looking through, relative to straight up. Near the
    // horizon it is many times more, which is the whole reason the horizon is
    // pale and the zenith is deep — and it is a curve, steepening sharply in
    // the last twenty degrees, rather than the even slope this used to be.
    float air = max(0.0, 1.0 / max(0.06, up + 0.12) - 0.893);
    float thickness = clamp(1.0 - exp(-air * 0.38), 0.0, 1.0);
    vec3 sky = mix(uZenith, uHorizon, thickness);

    float cosAngle = dot(dir, uSunDir);
    // Forward scattering. Dust and water droplets throw light along the
    // direction it was already going, so the whole quarter of the sky around
    // the sun is brighter and warmer — and more so through the thicker air
    // low down, which is why the glow pools at the horizon at either end of
    // the day. Two lobes: a tight one and a wide one, which is the cheapest
    // honest stand-in for a Mie phase function.
    float toward = max(cosAngle, 0.0);
    float scatter = pow(toward, 9.0) * 0.34 + pow(toward, 2.0) * 0.11;
    sky = mix(sky, uSunColor, clamp(scatter * (0.35 + 0.65 * thickness), 0.0, 0.62));

    sky = mix(sky, uGround, smoothstep(0.0, -0.12, up));

    float disc = smoothstep(uSunSize, uSunSize + 0.0016, cosAngle);
    // Tighter than the old halo, because the broad glow is now the scattering
    // term above rather than a ring painted round the disc.
    float halo = pow(toward, 260.0) * 0.45;
    sky += uSunColor * (disc + halo);

    gl_FragColor = vec4(clamp(sky, 0.0, 1.0), 1.0);
    #include <colorspace_fragment>
  }
#endif
`;

/**
 * The sky anywhere but Earth.
 *
 * The same air-mass gradient as Earth's, run with the body's own colours, and
 * three things Earth's sky does not need:
 *
 *  - the sun at its real size for the distance, worked out from the angle to
 *    it rather than its cosine so a sun a tenth of a degree across — Saturn's,
 *    Pluto's — is still a clean dot;
 *  - scattering toward a colour that is not the sun's. Mars's fine dust throws
 *    blue light forward, so the sky round the sun is blue there all day and
 *    the sunset is blue, while the rest of the sky is butterscotch;
 *  - the planet a moon is locked to, hanging over the same spot for ever,
 *    lit from the side the sun is really on — so it waxes and wanes as the
 *    days go round — banded where it is banded, ringed where it is ringed.
 *
 * `uHaze` is how much of the sun's disc the air hides: none in a vacuum, all
 * of it on Titan and Venus, where the light comes from the whole sky at once.
 */
const SPACE_SKY_FRAG = /* glsl */ `
  precision highp float;
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uGround;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform float uSunRadius;
  uniform float uHaze;
  uniform vec3 uScatterColor;
  uniform float uScatterStrength;
  uniform vec3 uParentDir;
  uniform float uParentRadius;
  uniform vec3 uParentColour;
  uniform vec3 uParentBelts;
  uniform vec3 uParentPolar;
  uniform vec3 uParentPole;
  uniform float uParentRings;
  uniform float uParentVisible;
  varying vec3 vDir;

  // Jupiter's belts and Saturn's: dark bands at the latitudes they really sit
  // at, softened, as a sine of the planet's own latitude.
  float belts(float s) {
    float b = 0.0;
    b += smoothstep(0.05, 0.1, s) * (1.0 - smoothstep(0.26, 0.32, s));
    b += smoothstep(-0.1, -0.06, -s) * (1.0 - smoothstep(0.3, 0.36, -s)) * 0.9;
    b += smoothstep(0.42, 0.46, abs(s)) * (1.0 - smoothstep(0.52, 0.56, abs(s))) * 0.45;
    b += smoothstep(0.66, 0.7, abs(s)) * (1.0 - smoothstep(0.76, 0.8, abs(s))) * 0.3;
    return b;
  }

  void main() {
    vec3 dir = normalize(vDir);
    float up = dir.y;

    float air = max(0.0, 1.0 / max(0.06, up + 0.12) - 0.893);
    float thickness = clamp(1.0 - exp(-air * 0.38), 0.0, 1.0);
    vec3 sky = mix(uZenith, uHorizon, thickness);

    float cosAngle = dot(dir, uSunDir);
    float toward = max(cosAngle, 0.0);
    float scatter = pow(toward, 9.0) * 0.34 + pow(toward, 2.0) * 0.11;
    sky = mix(sky, uScatterColor, clamp(scatter * uScatterStrength * (0.35 + 0.65 * thickness), 0.0, 0.62));
    sky = mix(sky, uGround, smoothstep(0.0, -0.12, up));

    // The planet overhead.
    if (uParentVisible > 0.0) {
      vec3 c = uParentDir;
      float sinR = sin(uParentRadius);
      vec3 across = dir - c * dot(dir, c);
      float d = length(across) / sinR;
      bool front = dot(dir, c) > 0.0;
      if (front && d < 1.0) {
        // The sphere's surface under this pixel, facing back at us.
        vec3 normal = normalize(across / sinR - c * sqrt(max(0.0, 1.0 - d * d)));
        float lat = dot(normal, uParentPole);
        vec3 colour = mix(uParentColour, uParentBelts, belts(lat));
        colour = mix(colour, uParentPolar, smoothstep(0.72, 0.9, abs(lat)) * step(0.001, dot(uParentPolar, vec3(1.0))));
        float lit = smoothstep(-0.03, 0.12, dot(normal, uSunDir));
        // Limb darkening, so it reads as a ball rather than a disc.
        float limb = 0.55 + 0.45 * sqrt(max(0.0, 1.0 - d * d));
        // The night side is not quite black: it is lit, faintly, by the moon
        // you are standing on — earthshine run backwards — and that is what
        // lets a thin crescent still read as a whole ball.
        vec3 planet = colour * (0.07 + lit * limb);
        float edge = 1.0 - smoothstep(0.985, 1.0, d);
        sky = mix(sky, planet, edge * uParentVisible * smoothstep(-0.03, 0.0, up));
      }
      // Rings, for a moon that orbits in their plane: edge on, a hairline
      // through the planet's equator that runs out past both limbs.
      if (uParentRings > 0.5 && front) {
        float offPlane = abs(dot(dir, uParentPole));
        float ring = (1.0 - smoothstep(0.0012, 0.0024, offPlane)) * step(1.12, d) * (1.0 - smoothstep(2.15, 2.3, d));
        sky = mix(sky, uParentColour * 1.1 * (0.25 + 0.75 * toward), ring * 0.85 * uParentVisible);
      }
    }

    // The sun, at its true size for how far away it is.
    float angle = length(dir - uSunDir);
    float disc = 1.0 - smoothstep(uSunRadius * 0.9, uSunRadius * 1.1 + 0.0008, angle);
    float glare = exp(-angle / (uSunRadius * 3.0 + 0.004)) * 0.35;
    sky += uSunColor * (disc + glare) * (1.0 - uHaze);

    gl_FragColor = vec4(clamp(sky, 0.0, 1.0), 1.0);
    #include <colorspace_fragment>
  }
`;

export function createSkyMaterial(shared) {
  if (!ON_EARTH) return createSpaceSkyMaterial(shared);
  return wearLook(new THREE.ShaderMaterial({
    uniforms: {
      uZenith: { value: new THREE.Color(0.19, 0.36, 0.66) },
      uHorizon: { value: new THREE.Color(0.72, 0.79, 0.87) },
      uGround: { value: new THREE.Color(0.28, 0.3, 0.32) },
      uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
      uSunColor: { value: new THREE.Color(1, 0.95, 0.85) },
      uSunSize: { value: 0.9994 },
      ...airUniforms(shared),
      uSunLight: shared.uSunLight,
      // How big Best graphics draws the sun: half as wide again as it is.
      uSunRadius: { value: 0.0072 },
    },
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  }));
}

function createSpaceSkyMaterial(shared) {
  return new THREE.ShaderMaterial({
    uniforms: {
      uZenith: { value: new THREE.Color(0, 0, 0) },
      uHorizon: { value: new THREE.Color(0, 0, 0) },
      uGround: { value: new THREE.Color(0, 0, 0) },
      uSunDir: { value: new THREE.Vector3(0.4, 0.8, 0.3) },
      uSunColor: { value: new THREE.Color(1, 1, 1) },
      uSunRadius: { value: 0.03 },
      uHaze: { value: 0 },
      uScatterColor: shared.uScatterColor,
      uScatterStrength: shared.uScatterStrength,
      uParentDir: { value: new THREE.Vector3(0, 1, 0) },
      uParentRadius: { value: 0.02 },
      uParentColour: { value: new THREE.Color(1, 1, 1) },
      uParentBelts: { value: new THREE.Color(1, 1, 1) },
      uParentPolar: { value: new THREE.Color(0, 0, 0) },
      uParentPole: { value: new THREE.Vector3(0, 1, 0) },
      uParentRings: { value: 0 },
      uParentVisible: { value: 0 },
    },
    vertexShader: SKY_VERT,
    fragmentShader: SPACE_SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });
}

/**
 * Street-level panorama dome. It sits around the player and fades out with
 * distance from where the photo was taken and with height above the ground, so
 * ground photography and satellite terrain meet in a soft band instead of a
 * visible seam.
 */
const PANO_VERT = /* glsl */ `
  #include <common>
  #include <logdepthbuf_pars_vertex>
  varying vec3 vDir;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    #include <logdepthbuf_vertex>
  }
`;

const PANO_FRAG = /* glsl */ `
  precision highp float;
  #include <common>
  #include <logdepthbuf_pars_fragment>
  uniform sampler2D uMap;
  uniform float uOpacity;
  uniform float uYaw;
  uniform float uHorizonFade;
  varying vec3 vDir;
  varying vec2 vUv;

  void main() {
    #include <logdepthbuf_fragment>
    vec2 uv = vec2(fract(vUv.x + uYaw), vUv.y);
    vec4 tex = texture2D(uMap, uv);
    // Fade the bottom of the sphere, where a pano is mostly the camera car,
    // and the very top where it is usually stretched sky.
    float lower = smoothstep(-0.62, -0.22, vDir.y);
    float upper = 1.0 - smoothstep(0.55, 0.92, vDir.y) * uHorizonFade;
    gl_FragColor = vec4(tex.rgb, tex.a * uOpacity * lower * upper);
    #include <colorspace_fragment>
  }
`;

export function createPanoramaMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: {
      uMap: { value: WHITE_PIXEL },
      uOpacity: { value: 0 },
      uYaw: { value: 0 },
      uHorizonFade: { value: 1 },
    },
    vertexShader: PANO_VERT,
    fragmentShader: PANO_FRAG,
    side: THREE.BackSide,
    transparent: true,
    depthWrite: false,
  });
}

export { WHITE_PIXEL };
