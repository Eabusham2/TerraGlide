import * as THREE from '../../vendor/three/three.module.js';
import { bearing, haversine } from '../geo/mercator.js';
import { curvatureDrop } from './shaders.js';

/**
 * A beam of light standing on every waypoint, and a label saying what it is.
 *
 * A waypoint was a square on two maps. That tells you where a place is when you
 * are looking at a map, and nothing at all when you are looking at the world —
 * which is where you are while you are flying to it. So each one now stands up
 * a coloured beam you can see from a long way off, with its name and how far
 * away it is written beside it.
 *
 * The beam is Minecraft's, in shape and in purpose: a narrow column going
 * straight up, bright at the base and fading out with height, not lighting
 * anything and not blocking anything. Additive, no depth writing, and it is
 * drawn last so it never punches a hole in the ground or the sky.
 *
 * It stands on the *ground*, not on the height the waypoint was dropped at. If
 * you mark a place while gliding a kilometre over it, the beam belongs on the
 * hillside underneath, not hanging in mid-air where you happened to be.
 */

/** How far up the beam goes, in metres. Tall enough to clear most terrain. */
const BEAM_HEIGHT = 2600;
/** How wide, in metres. Narrow, and widened with distance — see update. */
const BEAM_RADIUS = 1.6;
/**
 * How wide a beam is allowed to get on screen, as a fraction of the view.
 *
 * A beam a metre and a half across is invisible from ten kilometres away — it
 * lands inside one pixel and disappears into it. So it is widened with distance
 * until it is about this much of the screen and no more, which keeps it
 * findable from the air without turning into a wall when you walk up to it.
 */
const MIN_SCREEN_SHARE = 0.004;
/**
 * Beyond this the beam is not drawn: past it there is nothing useful to see.
 * The label is shown at any distance — pinned to the edge of the screen when
 * the place is behind you or off to one side — so a waypoint can always be
 * found.
 */
export const BEACON_REACH_M = 120000;
/**
 * How far off the middle of the screen a beam can be and still count as the
 * one you are looking at, in radians, on top of the beam's own width. About
 * three degrees: the crosshair on the beam or just beside it.
 */
export const AIM_TOLERANCE_RAD = (3 * Math.PI) / 180;
/** How far inside the screen's edges a pinned label sits, as fractions. */
const EDGE_X = [0.07, 0.93];
const EDGE_Y = [0.12, 0.94];

// <common> first: the log-depth chunk calls isPerspectiveMatrix, which lives
// there. Without it the program does not compile and no beam is ever drawn —
// which is what happened, silently, to every waypoint beam and the base.
const VERTEX = `
  #include <common>
  varying float vUp;
  #include <logdepthbuf_pars_vertex>
  void main() {
    vUp = uv.y;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    #include <logdepthbuf_vertex>
  }
`;

const FRAGMENT = `
  #include <common>
  uniform vec3 uColour;
  uniform float uFade;
  varying float vUp;
  #include <logdepthbuf_pars_fragment>
  void main() {
    #include <logdepthbuf_fragment>
    // Bright at the foot, gone by the top. Squared, so most of the light is
    // down where the place actually is rather than smeared up the column.
    float up = 1.0 - vUp;
    float strength = up * up * 0.85 + 0.06;
    gl_FragColor = vec4(uColour * strength, strength * uFade);
    #include <colorspace_fragment>
  }
`;

export class Beacons {
  /**
   * @param {THREE.Scene} scene
   * @param {object} store  the waypoint store
   * @param {object} terrain  asked for the ground height under each waypoint
   * @param {object} frame  the local frame, for geo to world
   */
  constructor({ scene, store, terrain, frame }) {
    this.store = store;
    this.terrain = terrain;
    this.frame = frame;
    this.group = new THREE.Group();
    this.group.name = 'beacons';
    // Drawn after the world, so it never writes into the depth the ground
    // needs and never leaves a hole where it crosses a hillside.
    this.group.renderOrder = 20;
    scene.add(this.group);
    /** id -> { mesh, material } */
    this.beams = new Map();
    /** What the HUD should draw: one entry per beacon worth labelling. */
    this.labels = [];
    /** Where each beam stands this frame, for aimedAt: {id, x, z, y0, y1, radius}. */
    this.targets = [];
    this._geometry = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
    this._world = { x: 0, z: 0 };
    this._screen = new THREE.Vector3();
    this._view = new THREE.Vector3();
  }

  /**
   * Where on screen a place's label goes, as fractions of the view: on the
   * place itself when it is in view, otherwise pinned to the edge of the
   * screen in the direction it lies, so it is never simply missing.
   */
  labelAt(camera, x, y, z) {
    this._screen.set(x, y, z).project(camera);
    if (this._screen.z < 1 && Math.abs(this._screen.x) < 1.1 && Math.abs(this._screen.y) < 1.1) {
      return { x: this._screen.x * 0.5 + 0.5, y: -this._screen.y * 0.5 + 0.5, edge: false };
    }
    // Off screen: its direction as the camera sees it, squashed to the screen's
    // shape, then pushed out to the edge.
    this._view.set(x, y, z).applyMatrix4(camera.matrixWorldInverse);
    let dx = this._view.x / Math.max(0.1, camera.aspect ?? 1);
    let dy = this._view.y;
    if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) dy = -1;
    const k = 1 / Math.max(Math.abs(dx), Math.abs(dy));
    dx *= k;
    dy *= k;
    return {
      x: Math.min(EDGE_X[1], Math.max(EDGE_X[0], dx * 0.5 + 0.5)),
      y: Math.min(EDGE_Y[1], Math.max(EDGE_Y[0], -dy * 0.5 + 0.5)),
      edge: true,
    };
  }

  makeBeam(waypoint) {
    const material = new THREE.ShaderMaterial({
      uniforms: {
        uColour: { value: new THREE.Color(waypoint.colour ?? '#c8b98f') },
        uFade: { value: 1 },
      },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(this._geometry, material);
    mesh.frustumCulled = false;
    mesh.renderOrder = 20;
    this.group.add(mesh);
    return { mesh, material };
  }

  /** Throw everything away — used when the local frame re-anchors. */
  rebase() {
    for (const beam of this.beams.values()) {
      this.group.remove(beam.mesh);
      beam.material.dispose();
    }
    this.beams.clear();
    this.labels.length = 0;
    this.targets.length = 0;
  }

  /**
   * The waypoint whose beam is in the middle of the view, or null.
   *
   * A beam is a vertical column, so this takes the point on it closest to the
   * line of sight and measures the angle to that: looking at the foot, the
   * middle or high up the column all count. Wider beams — which is every beam
   * from far off — get their own width added to the tolerance. Only waypoints
   * still in the store count, so one removed since the last frame is never
   * the answer.
   */
  aimedAt(camera, tolerance = AIM_TOLERANCE_RAD) {
    const forward = camera.getWorldDirection(this._view);
    const p = camera.position;
    const list = this.store?.waypoints ?? [];
    let best = null;
    let bestAngle = Infinity;
    for (const t of this.targets) {
      if (!list.some((w) => w.id === t.id)) continue;
      const dx = t.x - p.x;
      const dz = t.z - p.z;
      const h2 = dx * dx + dz * dz;
      const a = forward.x * dx + forward.z * dz;
      // The height along the column that lines up best with the view; its
      // tangent is forward.y over the horizontal part of forward.
      let s = a > 1e-9 ? (forward.y * h2) / a : forward.y >= 0 ? Infinity : -Infinity;
      s = Math.min(t.y1 - p.y, Math.max(t.y0 - p.y, s));
      const length = Math.sqrt(h2 + s * s);
      if (length < 1e-6) continue;
      const angle = Math.acos(Math.min(1, Math.max(-1, (a + forward.y * s) / length)));
      if (angle <= tolerance + Math.atan2(t.radius, length) && angle < bestAngle) {
        bestAngle = angle;
        best = t.id;
      }
    }
    return best;
  }

  /**
   * @param {THREE.Camera} camera
   * @param {{lat: number, lon: number}} player  for the distance on each label
   */
  update(camera, player) {
    this.labels.length = 0;
    this.targets.length = 0;
    const list = this.store?.waypoints ?? [];
    const live = new Set();

    for (const waypoint of list) {
      this.frame.toWorld(waypoint.lat, waypoint.lon, this._world);
      const x = this._world.x;
      const z = this._world.z;
      const dx = x - camera.position.x;
      const dz = z - camera.position.z;
      const flat = Math.hypot(dx, dz);
      const geo = player && Number.isFinite(player.lat) && Number.isFinite(player.lon);

      if (flat > BEACON_REACH_M) {
        // Too far for a beam, but never too far to show where it is: the
        // label sits on the horizon along the great-circle bearing, which is
        // the way to fly, at the great-circle distance.
        const towards = geo ? bearing(player, waypoint) : Math.atan2(dx, -dz);
        const hx = camera.position.x + Math.sin(towards) * 10000;
        const hz = camera.position.z - Math.cos(towards) * 10000;
        const at = this.labelAt(camera, hx, camera.position.y, hz);
        // Looked at where its label is: on the horizon, the way to fly.
        this.targets.push({ id: waypoint.id, x: hx, z: hz, y0: camera.position.y, y1: camera.position.y, radius: 0 });
        this.labels.push({
          id: waypoint.id,
          name: waypoint.name,
          colour: waypoint.colour ?? '#c8b98f',
          metres: geo ? haversine(player, waypoint) : flat,
          ...at,
        });
        continue;
      }
      live.add(waypoint.id);

      let beam = this.beams.get(waypoint.id);
      if (!beam) {
        beam = this.makeBeam(waypoint);
        this.beams.set(waypoint.id, beam);
      }

      // On the ground under it, not at the height it was dropped from — and
      // where that ground is drawn, which is bent down with the planet. A beam
      // a hundred kilometres off otherwise stood its foot nearly a kilometre
      // above the land it marks.
      const ground = this.terrain.heightAt(x, z) - curvatureDrop(flat, this.shared);
      // Wide enough to still be a beam at this distance. A fixed width lands
      // inside one pixel from ten kilometres off and vanishes.
      const distance = Math.hypot(flat, camera.position.y - ground);
      const perPixel = (2 * Math.tan((camera.fov * Math.PI) / 360) * distance) / 1;
      const radius = Math.max(BEAM_RADIUS, perPixel * MIN_SCREEN_SHARE);
      beam.mesh.scale.set(radius, BEAM_HEIGHT, radius);
      beam.mesh.position.set(x, ground + BEAM_HEIGHT / 2, z);
      // Fade the last stretch rather than switching it off, so a beam does not
      // blink into existence as you fly toward it — and fade it out again up
      // close. It is light added to whatever is behind it, so from inside the
      // column it washed the whole view out: landing at a base, which is where
      // you arrive on every world but Earth, was a blank screen until you left,
      // and so was standing on your own lander or any waypoint. Gone within
      // about 2.4 m, back in full by about 9 m, and wider beams in proportion.
      // From above its top you are outside it, however straight down it is.
      const over = Math.max(0, camera.position.y - ground - BEAM_HEIGHT);
      const away = Math.hypot(flat, over);
      const near = Math.min(1, Math.max(0, (away - radius * 1.5) / (radius * 4)));
      const fade = near * Math.min(1, (BEACON_REACH_M - flat) / 20000);
      beam.material.uniforms.uFade.value = fade;
      beam.mesh.visible = fade > 0;
      this.targets.push({ id: waypoint.id, x, z, y0: ground, y1: ground + BEAM_HEIGHT, radius });

      // The label at the foot of the beam when that is on screen, and pinned
      // to the edge of the screen when it is not.
      this.labels.push({
        id: waypoint.id,
        name: waypoint.name,
        colour: waypoint.colour ?? '#c8b98f',
        metres: flat,
        ...this.labelAt(camera, x, ground + 6, z),
      });
    }

    // Anything deleted, or now out of reach, stops being drawn.
    for (const [id, beam] of this.beams) {
      if (live.has(id)) continue;
      this.group.remove(beam.mesh);
      beam.material.dispose();
      this.beams.delete(id);
    }
    for (const [id, beam] of this.beams) {
      if (!list.some((w) => w.id === id)) beam.mesh.visible = false;
    }
    // Nearest last, so the closest label is drawn on top of the others.
    this.labels.sort((a, b) => b.metres - a.metres);
  }
}
