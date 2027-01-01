import * as THREE from '../../vendor/three/three.module.js';
import { definesFor } from './bestGraphics.js';

/**
 * Shaders made before they are drawn with.
 *
 * A shader is made by the graphics driver, on the side, and that takes from a few
 * milliseconds to seconds. three.js has one made the first time something is drawn with
 * it, and then has to know at once what it reads: the page stands still until the driver
 * has made it and has worked off everything else it was given before. Met one at a time
 * that was seven stops of sixty to a hundred milliseconds in the first six seconds on a
 * MacBook Air.
 *
 * So whatever there is to see at the start is made side by side behind the loading
 * screen, and the first frame is drawn there too, because a graphics chip has things to
 * do of its own the first time. What turns up later is left out of the picture until its
 * shader is there, which is a few frames, and what is not to be seen yet is made while
 * you stand still. Another look is put on once it is there as a whole.
 *
 * Where the driver cannot do it on the side (no KHR_parallel_shader_compile) everything
 * counts as made, and it all goes the way three.js has it.
 */

/** The longest the loading screen stays up for what there is to see, and how much longer for the rest, seconds. */
const LONGEST_S = 20;
const LONGER_S = 0.8;
/** And for the graphics card to have drawn the first frame. */
const FIRST_FRAME_S = 2;
/**
 * How long something new is kept out of the picture once its shader is there, for a
 * frame in which the graphics card has nothing left to do: asking it costs nothing then.
 */
const KEPT_OUT_S = 0.3;
/** How many frames the view has to stand still for what is not to be seen yet to be made, and how many between two looks for it. */
const STILL_FRAMES = 30;
const LOOK_EVERY = 20;

const listOf = (material) => (Array.isArray(material) ? material : [material]);
const drawable = (object) => object.material && (object.isMesh || object.isPoints || object.isLine || object.isSprite);
/** Which materials, and which state of them. */
const editionOf = (object) => listOf(object.material).reduce((sum, { id, version }) => sum + id * 1e6 + version, 0);
/** Some things, as three.js goes through a scene: just these, and not what hangs on them. */
const only = (objects) => ({ traverse: (look) => objects.forEach(look), traverseVisible() {} });
/** By how many planes it is cut off. */
const cutsOf = (object) => Math.max(0, ...listOf(object.material).map(({ clippingPlanes }) => clippingPlanes?.length ?? 0));
/**
 * Which sides of it are drawn, each with a shader of its own: three.js does one after the
 * other for what can be seen through, and some things change with where you look from.
 */
const sidesOf = ({ userData }, { transparent, side, forceSinglePass }) => userData.sides
  ?? (transparent && side === THREE.DoubleSide && !forceSinglePass ? [THREE.BackSide, THREE.FrontSide] : [side]);
/** One triangle with its three corners in one spot, laid out as this is: of which there is nothing to see, whatever draws it. */
function nothingLike(geometry) {
  const nothing = new THREE.BufferGeometry();
  for (const [name, { array, itemSize, normalized }] of Object.entries(geometry.attributes)) {
    nothing.setAttribute(name, new THREE.BufferAttribute(new array.constructor(itemSize * 3), itemSize, normalized));
  }
  return nothing;
}

export class Ahead {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   */
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    /** Whether the loading screen can go, and what waits for that. */
    this.open = false;
    this.opened = new Promise((resolve) => { this.lift = resolve; });
    /** When they were sent for, when all that had to be was there, and when the first frame was drawn. */
    this.sentAt = 0;
    this.thereAt = 0;
    this.drawnAt = 0;
    /** The shaders the first frame cannot do without. */
    this.must = [];
    /** What each thing was sent for in, and what it was found ready in. */
    this.sent = new WeakMap();
    this.ready = new WeakMap();
    /** Shaders that have been asked what they read, and those that have been drawn with. */
    this.met = new WeakSet();
    this.tried = new WeakSet();
    /** What is left out of this frame, and since when there has been something to leave out. */
    this.out = [];
    this.outSince = 0;
    /** Things to be drawn once with nothing to see of them: the graphics card's own first time. */
    this.toTry = [];
    this.fence = null;
    this.lookIn = LOOK_EVERY;
    /** Another look being made. See dressed(). */
    this.dressing = null;
    // It asks the driver three more things about every new shader, each as long a wait as
    // the last, to be able to say what was wrong with it. See meet().
    renderer.debug.checkShaderErrors = false;
  }

  /** The graphics card was reset: there is nothing on it any more. */
  forget() {
    this.sent = new WeakMap();
    this.ready = new WeakMap();
    this.met = new WeakSet();
    this.tried = new WeakSet();
    this.toTry.length = 0;
    this.fence = null;
    this.dressing = null;
  }

  /** What there is to draw that is not known to be ready: of what is shown, or of all there is. */
  fresh(hidden = false) {
    const found = [];
    const look = (object) => {
      if (drawable(object) && this.ready.get(object) !== object.material) found.push(object);
    };
    if (hidden) this.scene.traverse(look);
    else this.scene.traverseVisible(look);
    return found;
  }

  /** Have the driver start on the shaders of these, if it has not been told to. */
  send(objects) {
    const fresh = objects.filter((object) => this.sent.get(object) !== editionOf(object));
    if (!fresh.length) return;
    this.compile(fresh);
    for (const object of fresh) this.sent.set(object, editionOf(object));
  }

  compile(objects) {
    const { renderer, scene, camera } = this;
    for (const cuts of new Set(objects.map(cutsOf))) {
      const some = objects.filter((object) => cutsOf(object) === cuts);
      if (cuts) this.cut(some[0].material.clippingPlanes);
      for (const object of some) {
        const { material, userData } = object;
        const { side } = material;
        for (const other of userData.sides ?? []) {
          if (other === side) continue;
          material.side = other;
          renderer.compile(only([object]), camera, scene);
          material.side = side;
        }
      }
      renderer.compile(only(some), camera, scene);
      if (cuts) this.cut([]);
    }
  }

  /**
   * three.js makes a shader ahead for as many cutting planes as there last were in a picture,
   * and not for those the thing itself has. So have a picture with that many: of nothing.
   */
  cut(planes) {
    const { renderer } = this;
    const { enabled } = renderer.xr;
    const target = renderer.getRenderTarget();
    renderer.xr.enabled = false;
    renderer.clippingPlanes = planes;
    renderer.setRenderTarget((this.scrap ??= new THREE.WebGLRenderTarget(1, 1)));
    renderer.render((this.nobody ??= new THREE.Scene()), this.camera);
    renderer.setRenderTarget(target);
    renderer.clippingPlanes = [];
    renderer.xr.enabled = enabled;
  }

  /** All there have been for it: something you can see through from both sides has two. */
  programsOf(object) {
    return listOf(object.material).flatMap((one) => [...(this.renderer.properties.get(one).programs?.values() ?? [])]);
  }

  made(object) {
    return this.programsOf(object).every((program) => program.isReady());
  }

  /** What a shader reads has to be asked once, and that is a wait. One the driver would not have is said so. */
  meet(program) {
    if (this.met.has(program) || !program.program) return;
    this.met.add(program);
    program.getUniforms();
    const gl = this.renderer.getContext();
    // It came with the rest of the answer.
    if (gl.getProgramParameter(program.program, gl.LINK_STATUS) !== false || gl.isContextLost()) return;
    console.error(`A shader could not be made: ${program.type} ${program.name}\n${gl.getProgramInfoLog(program.program)}`);
  }

  /** Ready to be drawn from now on, and what it is drawn with is no longer new. */
  take(object) {
    for (const program of this.programsOf(object)) {
      this.meet(program);
      this.tried.add(program);
    }
    this.ready.set(object, object.material);
  }

  /** Whether the graphics card has done everything it was given up to the last frame. */
  idle() {
    const { fence } = this;
    if (!fence) return true;
    const gl = this.renderer.getContext();
    if (gl.getSyncParameter(fence, gl.SYNC_STATUS) !== gl.SIGNALED) return false;
    gl.deleteSync(fence);
    this.fence = null;
    return true;
  }

  /**
   * As early as can be: everything there is, whether it can be seen yet or not.
   *
   * @param {() => void} must has what else the first frame cannot do without made
   * @param {() => void} rest and what it can, but would be the better for
   */
  start(must, rest) {
    this.sentAt = performance.now();
    this.send(this.fresh());
    must();
    this.must = [...this.renderer.info.programs];
    rest();
    this.send(this.fresh(true));
  }

  /**
   * Once a frame for as long as the loading screen is up: whether the frame is to be drawn,
   * behind it. Until everything in it can be, it is not.
   *
   * @param {boolean} whole whether everything there will be has turned up
   */
  behind(whole) {
    const now = performance.now();
    const since = (then) => (now - then) / 1000;
    if (this.drawnAt) {
      // three.js and the page are done with it long before the graphics card is.
      if (!this.idle() && since(this.drawnAt) < FIRST_FRAME_S) return false;
      this.open = true;
      this.lift();
      return true;
    }
    const { programs } = this.renderer.info;
    this.send(this.fresh(true));
    if (!this.must.every((program) => program.isReady()) && since(this.sentAt) < LONGEST_S) return false;
    this.thereAt ||= now;
    if (!(whole && programs.every((program) => program.isReady())) && since(this.thereAt) < LONGER_S) return false;
    for (const program of programs) if (program.isReady()) this.meet(program);
    this.toTry = this.fresh(true).filter((object) => this.made(object));
    this.drawnAt = now;
    return true;
  }

  /**
   * Before a frame is drawn: what has turned up since the last one waits until it can be.
   *
   * @param {number} still for how many frames the view has been the same
   */
  before(still) {
    const fresh = this.fresh();
    if (fresh.length) {
      this.send(fresh);
      const now = performance.now();
      this.outSince ||= now;
      const made = fresh.filter((object) => this.made(object));
      const strange = made.some((object) => this.programsOf(object).some((program) => !this.met.has(program)));
      const wait = strange && !this.idle() && now - this.outSince < KEPT_OUT_S * 1000;
      if (!wait) {
        made.forEach((object) => this.take(object));
        this.outSince = 0;
      }
      for (const object of fresh) {
        // One that was in the picture already stays in it, whatever it costs.
        if (this.ready.has(object)) continue;
        this.out.push(object, object.layers.mask);
        object.layers.mask = 0;
      }
    }
    this.lookIn -= 1;
    if (this.lookIn > 0 || still < STILL_FRAMES) return;
    this.lookIn = LOOK_EVERY;
    const hidden = this.fresh(true);
    const next = hidden.find((object) => this.sent.get(object) !== editionOf(object));
    if (next) this.send([next]);
    else this.toTry = hidden.filter((object) => this.made(object)).slice(0, 1);
  }

  /** And after it: everything back in its place. */
  after() {
    const { out } = this;
    for (let i = 0; i < out.length; i += 2) out[i].layers.mask = out[i + 1];
    const waiting = out.length > 0 || this.dressing || !this.open;
    out.length = 0;
    if (this.fence || !waiting) return;
    const gl = this.renderer.getContext();
    this.fence = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) ?? null;
  }

  /**
   * In the middle of a frame, when three.js has everything set up for one: draw with what
   * is not to be seen yet, and nothing of it. The pictures it wears go on the card as well.
   */
  tryOut(renderer, scene, camera) {
    for (const object of this.toTry) {
      // Points have no corners to put in one spot, and next to nothing to get ready.
      if (object.isMesh && !this.ready.has(object) && this.programsOf(object).some((program) => !this.tried.has(program))) {
        const nothing = nothingLike(object.geometry);
        for (const material of listOf(object.material)) {
          const { side } = material;
          const sides = sidesOf(object, material);
          for (const one of sides) {
            material.side = one;
            if (sides.length > 1) material.needsUpdate = true;
            renderer.renderBufferDirect(camera, scene, nothing, material, object, null);
          }
          material.side = side;
          if (sides.length > 1) material.needsUpdate = true;
        }
        nothing.dispose();
      }
      this.take(object);
    }
    this.toTry.length = 0;
  }

  /**
   * Whether everything in the picture is there to be drawn in another look. Asked for the
   * first time, it is sent for; until it is there the old one stays on.
   *
   * @param {object} next see lookOf in bestGraphics.js
   * @param {Array<[THREE.Object3D, THREE.Material]>} more what three.js is not given, and what it stands for
   * @param {() => void} also has whatever that look draws besides made
   */
  dressed(next, more, also) {
    const { renderer, scene } = this;
    const name = Object.values(next).join();
    const now = performance.now();
    if (this.dressing?.name !== name) {
      this.undress();
      const before = new Set(renderer.info.programs);
      const pairs = [...more];
      scene.traverseVisible((object) => {
        if (drawable(object)) for (const one of listOf(object.material)) pairs.push([object, one]);
      });
      const twins = new Map();
      for (const [object, material] of pairs) {
        const defines = definesFor(material, next);
        if (!defines) continue;
        // A scanned city is hundreds of things that are all the same to a shader.
        const like = [material.type, object.type, material.side, material.transparent, Boolean(material.map), Object.keys(defines),
          material.vertexShader?.length, material.fragmentShader?.length, material.customProgramCacheKey()].join('|');
        if (twins.has(like)) continue;
        // The same in everything but this, and nothing that hangs on the one hangs on the other.
        const twin = Object.create(material, {
          defines: { value: defines, writable: true },
          version: { value: material.version, writable: true },
          _listeners: { value: undefined, writable: true },
        });
        twins.set(like, twin);
        const own = object.material;
        object.material = twin;
        this.compile([object]);
        object.material = own;
      }
      also();
      const programs = new Set(renderer.info.programs.filter((program) => !before.has(program)));
      for (const twin of twins.values()) for (const program of renderer.properties.get(twin).programs.values()) programs.add(program);
      this.dressing = { name, twins: [...twins.values()], programs: [...programs], thereAt: 0 };
    }
    const { dressing } = this;
    if (!dressing.programs.every((program) => program.isReady())) return false;
    dressing.thereAt ||= now;
    if (!this.idle() && now - dressing.thereAt < KEPT_OUT_S * 1000) return false;
    dressing.programs.forEach((program) => this.meet(program));
    return true;
  }

  /** It is on, or is not wanted after all. A frame after it was put on, when what is used is in use. */
  undress() {
    if (!this.dressing) return;
    for (const twin of this.dressing.twins) twin.dispose();
    this.dressing = null;
    // What is not to be seen now has it to come.
    this.scene.traverse((object) => {
      if (drawable(object) && this.sent.get(object) !== editionOf(object)) this.ready.delete(object);
    });
    this.scene.traverseVisible((object) => {
      if (drawable(object)) this.ready.set(object, object.material);
    });
  }
}
