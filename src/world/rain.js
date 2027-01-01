import * as THREE from '../../vendor/three/three.module.js';
import { clamp } from '../core/math.js';
import { CORNER_DEPTH_VERT } from './depthBound.js';

/**
 * Rain that falls, and snow that floats down.
 *
 * Both used to be square dots. A raindrop is falling at nine metres a second or
 * more, and an eye or a camera sees it as the line it draws in the time it takes
 * to look: that is what is drawn here with Best graphics on. The line runs the
 * way the drop is going *past you*, so it comes straight down while you stand
 * and out of the sky ahead when you fly. Snow is slow enough to see as what it
 * is, so it stays a flake, but a round and soft one, and a line only when you are
 * the one going fast.
 *
 * There is a box of them round the camera and they are fixed in the world, not
 * to you: as you move, the ones left behind come in again at the front. Where
 * each is comes from the clock and nothing is worked out on the processor.
 *
 * All of one is as far off as its middle, so how far that is is said at its corners. Told
 * dot by dot, a graphics card has to work out every dot of sixteen thousand flakes before
 * it knows which are behind a hill, and the one in a MacBook stops to draw all it has so far.
 */

/** Along one side of the box, metres. */
const BOX = 34;
const DROPS = 2600;
/**
 * And for snow, which there is far more of: three boxes one inside the other, so
 * that the air right round you is as full of it as it looks and the edge of it
 * is still a way off. The largest, metres; the others are a half and a quarter.
 */
const SNOW_BOX = 48;
const FLAKES = 16000;
/** How fast snow comes down, metres a second. */
const FLAKE_MPS = 1.3;
/** Every drop goes a whole number of times through the box in this many seconds, so the clock can go round. */
const ROUND_S = 60;
/** How long a look is, in seconds: how much of its fall a drop is seen as. */
const LOOK_S = 0.022;

const VERT = /* glsl */ `
  attribute vec4 drop;
  uniform float uClock;
  uniform float uSnow;
  uniform vec3 uShift;
  uniform vec3 uPast;
  uniform float uPixel;
  uniform float uThere;
  uniform vec2 uLean;
  varying vec2 vSide;
  varying float vFade;

  void main() {
    bool snow = uSnow > 0.5;
    // Which of the boxes a flake is in: four, two or one of it to the largest.
    float share = fract(drop.w * 7.13);
    float fold = !snow ? 1.0 : share < 0.28 ? 4.0 : share < 0.64 ? 2.0 : 1.0;
    float box = snow ? ${SNOW_BOX.toFixed(1)} / fold : ${BOX.toFixed(1)};
    // Whole times through the box in a minute: twenty-odd metres a second for
    // rain, and about one and a third for snow.
    float times = !snow ? 38.0 + floor(drop.w * 20.0)
      : fold > 3.0 ? 5.0 + floor(drop.w * 4.0) : fold > 1.0 ? 3.0 + floor(drop.w * 2.0) : 1.0 + floor(drop.w * 2.0);
    vec3 at = drop.xyz;
    at.y -= times * uClock;
    vec3 p = (fract(at + uShift * fold) - 0.5) * box;
    p.xz += uLean * p.y;
    if (snow) {
      float a = 6.28318531 * (drop.w * 7.0 + uClock * (6.0 + floor(drop.x * 9.0)));
      p.xz += vec2(cos(a), sin(a)) * (0.10 + 0.22 * drop.y);
    }
    float away = length(p);
    vec3 look = p / max(away, 1e-3);
    vec3 across = cross(look, normalize(uPast + vec3(0.0, 1e-4, 0.0)));
    float n = length(across);
    across = n > 1e-3 ? across / n : vec3(1.0, 0.0, 0.0);
    // Never thinner than about a pixel, and fainter instead.
    float real = snow ? 0.005 + 0.008 * drop.x * drop.x + 0.002 * box / 12.0 : 0.0022;
    float wide = max(real, away * uPixel * 0.6);
    vec3 along = snow ? cross(across, look) * wide + uPast * 0.5 : uPast * 0.5;
    p += across * position.x * wide + along * position.y;
    vSide = position.xy;
    vFade = min(1.0, pow(real / wide, 0.6));
    vFade *= snow
      ? smoothstep(0.35, 1.1, away) * (1.0 - smoothstep(0.38, 0.50, away / box))
      : smoothstep(0.7, 2.2, away) * (1.0 - smoothstep(11.0, 16.0, away));
    gl_Position = projectionMatrix * viewMatrix * vec4(cameraPosition + p, 1.0);
${CORNER_DEPTH_VERT}
    // In your eye, or past the edge of what there is of it: that is half of them, and the largest.
    if (vFade * uThere < 0.004) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
  }
`;

const FRAG = /* glsl */ `
  uniform float uSnow;
  uniform vec3 uColour;
  uniform float uThere;
  varying vec2 vSide;
  varying float vFade;

  void main() {
    float edge = uSnow > 0.5
      ? 1.0 - smoothstep(0.45, 1.0, length(vSide))
      : (1.0 - vSide.x * vSide.x) * (1.0 - vSide.y * vSide.y);
    float a = edge * vFade * uThere;
    gl_FragColor = vec4(uColour, a < 0.004 ? 0.0 : a);
    #include <colorspace_fragment>
  }
`;

export class Rain {
  constructor(scene) {
    const geometry = new THREE.InstancedBufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    geometry.setIndex([0, 1, 2, 0, 2, 3]);
    geometry.setAttribute('drop', new THREE.InstancedBufferAttribute(Float32Array.from({ length: FLAKES * 4 }, () => Math.random()), 4));
    geometry.instanceCount = DROPS;
    this.material = new THREE.ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uClock: { value: 0 },
        uSnow: { value: 0 },
        uShift: { value: new THREE.Vector3() },
        uPast: { value: new THREE.Vector3(0, -0.5, 0) },
        uPixel: { value: 0.001 },
        uLean: { value: new THREE.Vector2() },
        uColour: { value: new THREE.Color(0.8, 0.85, 0.9) },
        uThere: { value: 0.3 },
      },
    });
    this.mesh = new THREE.Mesh(geometry, this.material);
    this.mesh.name = 'rain';
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    scene.add(this.mesh);
    this.was = null;
    /** How fast you are going, metres a second, evened out over a few frames. */
    this.going = new THREE.Vector3();
  }

  /**
   * @param {THREE.PerspectiveCamera} camera
   * @param {number} dt seconds the world has moved on: nought while it is stopped
   * @param {number} time the weather's own clock
   * @param {{precipitation:number, kind:string, windKph?:number}} state
   * @param {THREE.Color} light the colour of the sky low down, which is what a drop shows you
   * @param {number} [share] how much of the snow there is to draw, for a machine that would rather draw less
   */
  update(camera, dt, time, state, light, share = 1) {
    const u = this.material.uniforms;
    const at = camera.position;
    if (this.was && dt > 1e-4) {
      const step = Math.hypot(at.x - this.was.x, at.y - this.was.y, at.z - this.was.z) / dt;
      // A teleport, or the world's origin moving, is not a speed.
      if (step < 400) {
        this.going.lerp(TMP.copy(at).sub(this.was).divideScalar(dt), Math.min(1, dt * 8));
      }
    }
    (this.was ??= new THREE.Vector3()).copy(at);
    const snow = state.kind === 'snow';
    u.uSnow.value = snow ? 1 : 0;
    u.uClock.value = (time % ROUND_S) / ROUND_S;
    // A light fall is few flakes, and a heavy one is all of them.
    this.mesh.geometry.instanceCount = snow ? Math.round(FLAKES * share * clamp(0.22 + state.precipitation * 1.3, 0, 1)) : DROPS;
    const box = snow ? SNOW_BOX : BOX;
    const part = (v) => (((-v / box) % 1) + 1) % 1;
    u.uShift.value.set(part(at.x), part(at.y), part(at.z));
    const fall = snow ? FLAKE_MPS : (48 * BOX) / ROUND_S;
    // Down the wind the clouds go by on, less of it near the ground. Snow goes
    // along with it far more than rain does, and past a point it would be
    // coming in from the side.
    const wind = clamp((state.windKph ?? 12) / 3.6, 0, 20) * (snow ? 0.2 : 0.6);
    const lean = snow ? Math.min(1, FLAKE_MPS / Math.max(wind, 1e-3)) : 1;
    u.uLean.value.set((0.89 * wind * lean) / fall, (0.46 * wind * lean) / fall);
    u.uPast.value.set(-0.89 * wind, -fall, -0.46 * wind).sub(this.going).multiplyScalar(snow ? LOOK_S / 3 : LOOK_S);
    const long = u.uPast.value.length();
    if (long > 1.6) u.uPast.value.multiplyScalar(1.6 / long);
    u.uPixel.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(200, globalThis.innerHeight ?? 900);
    u.uColour.value.copy(light).lerp(WHITE, snow ? 0.55 : 0.25);
    u.uThere.value = snow ? clamp(0.55 + state.precipitation * 0.4, 0, 0.95) : clamp(0.24 + state.precipitation * 0.3, 0, 0.5);
    this.mesh.position.copy(at);
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.parent?.remove(this.mesh);
  }
}

const TMP = new THREE.Vector3();
const WHITE = new THREE.Color(1, 1, 1);
