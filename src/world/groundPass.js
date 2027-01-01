import * as THREE from '../../vendor/three/three.module.js';
import { settings } from '../core/settings.js';
import { readJSON, writeJSON } from '../core/storage.js';
import { ON_EARTH } from '../geo/bodies.js';
import { WORLD_RADIUS } from '../geo/mercator.js';
import { LOOK } from './bestGraphics.js';
import { aheadOf, cornersWillDo, earlyDepth, lineBetween } from './depthBound.js';
import { CLOSE_BY_M, SHADOW_REACH_M, createTerrainMaterial, squareUniforms } from './shaders.js';

/**
 * Every square of the ground, drawn in one go.
 *
 * three.js draws a mesh at a time and for each one looks up everything there is
 * to know: its shader, its buffers, and every number the shader reads. The
 * ground is hundreds of squares with one shader between them and a hundred
 * numbers they all share, so the same hundred were compared and sent again for
 * every square: half of what a frame cost the page, measured in a glide over the
 * Alps on Low, and on a slow laptop thirty milliseconds.
 *
 * So three.js is given one mesh with nothing in it. It gets the ground's shader
 * ready for that as it would for any other, and as soon as it has, every square is
 * drawn with it here, sending only what is not as it was for the square before.
 * The same shader, the same numbers and the same triangles in the same order, so
 * it is the same picture.
 *
 * Not every square needs all the shader can do. What it could do costs time at
 * every spot whether it does it there or not, so the same shader is made again with
 * parts of it left out (CUTS_GLSL in shaders.js) and a square is drawn by the least
 * of them that holds all it has on it. Timed on an M1 that is a quarter of a frame
 * with Best graphics and a fifth on Low.
 *
 * They are made as they are missed, one at a time and while the game goes on, and
 * until one is there the whole shader does what it would have done. But the first
 * frame that one of them is used in is late however long ago it was made, by 25 to
 * 70 ms on that M1: the graphics driver leaves half the work until then. So there
 * are to be few of them, each for as much of the ground as it can be, and they are
 * used for the first time when nothing on the screen moves and nobody can tell.
 *
 * What has been trodden into the snow takes a shader that can do more instead of less,
 * and it is the dearest of them all. So a square that somebody has walked on is drawn
 * in two parts: the cells of it with prints in them by that one, and all the others by
 * whichever they would have been drawn by anyway. See printedGround.js.
 */

/** What a square can have on it, and so what the shader it is drawn with has to be able to do. */
export const SEA = 1;
export const WOODS = 2;
export const SNOW = 4;
/** Near enough for ripples, shadows and what is under the snow on a road, or its cells too big to be far off. */
export const CLOSE = 8;
/** It stands in for some other square, or is only there in part. */
export const PARTS = 16;
export const EVERYTHING = SEA | WOODS | SNOW | CLOSE | PARTS;
/**
 * And what ground with footprints in it has on it. Woods whether there are any or not:
 * it is a few cells of a square, and not worth a shader more.
 */
const TRODDEN = WOODS | SNOW | CLOSE;
/** What the shader is told to do without, for want of each. See CUTS_GLSL. */
const WITHOUT = [[SEA, 'WITHOUT_SEA'], [WOODS, 'WITHOUT_WOODS'], [SNOW, 'WITHOUT_SNOW'], [CLOSE, 'FAR_OFF'], [PARTS, 'WHOLE']];
/** And how dear each is, roughly, as timed on an M1, where what is left when all are left out comes to about 4. */
const DEAR = [[SEA, 2], [WOODS, 2], [SNOW, 4], [CLOSE, 3], [PARTS, 1]];
const dearOf = (parts) => DEAR.reduce((sum, [part, dear]) => sum + (parts & part ? dear : 0), 0);
/** And the names of what one that can do just this is to leave out. */
const cutsFor = (parts) => WITHOUT.filter(([part]) => !(parts & part)).map(([, name]) => name);

/** All there is of a square. See standInCells in terrain.js. */
const ALL_CELLS = 0xffffffff;
/** Snow and the sea ask for the height at a point to the metre. This is for being sure of it. */
const SURE_M = 1;
/** How far up a slope turned to the sun the snow starts higher than on one turned away. See the shader. */
const SNOW_LEANS_M = 60;
/** The snow lies no deeper than this, and a square no higher than that over its ground. */
const SNOW_TOP_M = 3;

/** How near there has to be snow for the shader to be made that draws what is trodden into it, metres. */
const TO_WALK_TO_M = 500;
/** What another shader has to save to be worth making, in the same measure: a thirtieth of what the ground takes. */
const WORTH_IT = 0.5;
/** How often that is looked at, in frames, and how many times running it has to be so: what comes and goes is not worth it. */
const LOOK_EVERY = 10;
const LASTING = 3;
/** For how many frames the view has to have stood still, and what counts as still: metres, and parts of a right angle. */
const STILL_FRAMES = 12;
const STILL = 0.003;
/** How far under the frames it should make a second a game has to be for a late one to be a small price, and how often. */
const TOO_SLOW = 0.9;
const LATE_EVERY = 90;
/** Where it is kept which ones there were, for the next time, and how many of them. */
const KEPT = 'ground-shaders';
const KEPT_MOST = 6;
/** From how many processors on several are made at once the very first time, with nothing known of where you are. */
const PLENTY = 8;

/** What kinds of picture a shader can read, as WebGL has them. */
const PICTURES = { 0x8b5e: 0x0de1, 0x8b5f: 0x806f, 0x8b60: 0x8513, 0x8dc1: 0x8c1a };

/** One of the ground's shaders, and what it is known to have on the graphics card. */
class Kind {
  constructor(parts, material) {
    this.parts = parts;
    this.dear = dearOf(parts);
    this.material = material;
    /** Whether it can be drawn with. */
    this.ready = false;
    /** Whether the driver would not have it. */
    this.broken = false;
    /** Whether anything is drawn with it this frame, when something last was, and whether anything ever was. */
    this.used = false;
    this.usedAt = 0;
    this.tried = false;
    this.program = null;
    this.numbers = null;
    this.photo = 0;
    this.pictures = [];
  }

  /** Once three.js has it ready: where its numbers go and what pictures it reads, where. */
  hold(gl, properties) {
    this.tried = true;
    const program = properties.get(this.material).currentProgram;
    if (program !== this.program) {
      const uniforms = program.getUniforms();
      this.program = program;
      this.numbers = uniforms.map;
      this.pictures = uniforms.seq
        .filter(({ type, id }) => PICTURES[type] && id !== 'uMap')
        .map((number) => ({ number, target: PICTURES[number.type], slot: 0, picture: null }));
    }
    this.photo = gl.TEXTURE0 + this.numbers.uMap.cache[0];
    for (const one of this.pictures) {
      const { value } = this.material.uniforms[one.number.id];
      one.slot = gl.TEXTURE0 + one.number.cache[0];
      one.picture = value ? properties.get(value).__webglTexture : undefined;
    }
  }
}

/** What a point of a square has of its own, and how many numbers of it. In this order in the square's block. */
const OWN = [['position', 3], ['normal', 3], ['bed', 1], ['prevY', 1]];
export const NUMBERS = OWN.reduce((sum, [, count]) => sum + count, 0);
/** And what is the same for that point of every square with as many points across. */
const SHARED = [['uv', 2], ['skirt', 1]];

/** Buffers kept from squares that have gone, for the next ones, for each number of points across. */
const SPARES = 96;

/** Twice the radius of the world: how far the ground falls away is the distance squared over this. */
const ROUND_M = 2 * WORLD_RADIUS;
/** How far ahead a square is, nearest and furthest, and how far off in any direction, squared: no matter how far if it stands in for another. */
const reach = { nearest: 0, furthest: 0, off: Infinity };

/**
 * Nearest first, so that what is hidden is not painted first. Not to the metre,
 * though: going from one shader to another takes time too, and so those that are
 * about as near are drawn one shader after the other.
 */
const nearestFirst = (a, b) => a.turn - b.turn || a.mesh.renderOrder - b.mesh.renderOrder || a.serial - b.serial;
/**
 * About how much of the view a square takes up, for which shader is worth making: so
 * far down from the horizon at its near side less so far down at its far side, and
 * half of what it goes up, by how far across it is. The view is 1 up and 1.6 across,
 * and the ground seldom more than the half of it.
 */
const seen = (square, eye) => {
  const { size } = square;
  const { 12: x, 14: z } = square.mesh.matrixWorld.elements;
  const over = Math.abs(eye[13] - (square.lowest + square.highest) / 2);
  const off = Math.hypot(Math.max(x - eye[12], eye[12] - x - size, 0), Math.max(z - eye[14], eye[14] - z - size, 0));
  const near = Math.max(off, over, 1);
  const middle = near + size / 2;
  const up = over / near - over / (near + size) + (0.5 * (square.highest - square.lowest)) / middle;
  return Math.min(0.5, up) * Math.min(1.6, size / middle);
};
/** How far down it goes, and whether that is as far as the sea comes up. See the shader. */
const lowestOf = (square) => Math.min(square.lowest, square.hem) - SURE_M;
const canBeSea = (square) => ON_EARTH && square.material.uniforms.uMeasured.value > 0 && lowestOf(square) < (LOOK.water ? 50 : 2);
/** `near` is in hundreds of metres, and every step of this is half as far again. */
const turnOf = (near, parts) => Math.floor(Math.log2(1 + near) * 1.7) * (EVERYTHING + 1) + parts;

/** What the ground's shaders have to be made again for. */
const lookNow = (renderer) => `${Object.values(LOOK)} ${Boolean(renderer.xr?.isPresenting)}`;

export class GroundPass {
  /**
   * @param {object} shared
   * @param {{within: (x: number, z: number, size: number) => boolean}} [woods] where the surveyed woods are
   */
  constructor(shared, woods = null) {
    const nothing = new THREE.BufferGeometry();
    nothing.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    nothing.setDrawRange(0, 0);
    this.shared = shared;
    this.woods = woods;
    this.material = createTerrainMaterial(shared);
    /** The one with everything in it, which three.js is given and which there always is. */
    this.whole = new Kind(EVERYTHING, this.material);
    this.whole.ready = true;
    /** By what they can do, those that have been asked for. */
    this.kinds = [];
    this.kinds[EVERYTHING] = this.whole;
    /** By what a square has on it, the cheapest there is that can do that. */
    this.fits = new Array(EVERYTHING + 1).fill(this.whole);
    /** How much of the ground there is to see has just this on it, by the same. */
    this.share = new Float64Array(EVERYTHING + 1);
    /** Those being made, and the look they have been made for. */
    this.coming = [];
    this.madeFor = '';
    /** The one that trodden snow is drawn with, once there is one, the one being made, and by what they can do, all there have been. */
    this.prints = null;
    this.digging = null;
    this.diggers = [];
    /** What there is on the snow near enough to walk to, as the last frame was drawn: SNOW and whatever else, or nothing. */
    this.nearSnow = 0;
    /** Those to be drawn with for the first time this frame, with nothing to see of it, and on what. */
    this.tries = [];
    this.dot = null;
    /** Whether the loading screen is still up. */
    this.hidden = false;
    /** What is kept of them for the next time. */
    this.kept = '';
    /** How many times running it was worth making one, and how many frames until that is looked at. */
    this.lasted = 0;
    this.lookIn = LOOK_EVERY;
    /** Where the view was from, for how many frames it has not moved, and how many since a new one was used. */
    this.eye = new Float64Array(16);
    this.still = 0;
    this.since = 0;
    /** From where to where a shadow somebody throws can fall, and how wide: seven numbers each. */
    this.shadows = new Float64Array(0);
    this.thrown = 0;
    this.mesh = new THREE.Mesh(nothing, this.material);
    this.mesh.name = 'ground';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    // After whatever else is solid, all of which stands in front of some of it.
    this.mesh.renderOrder = 1;
    this.mesh.onBeforeRender = (renderer, scene, camera) => this.ready(renderer, camera);
    /** What else is to be done while three.js is in the middle of a frame. */
    this.after = null;
    this.mesh.onAfterRender = (renderer, scene, camera) => {
      this.draw(renderer, scene, camera);
      this.after?.(renderer, scene, camera);
    };
    /** What is on the ground now: Terrain.drawn. */
    this.squares = [];
    /** Those of it that are in view, in the order they are drawn in, and which of them are in two parts. */
    this.order = [];
    this.split = [];
    /** By points across: the triangles, what every such square shares, and spare buffers. */
    this.shapes = new Map();
    /** One more each time the graphics card has lost what was on it. */
    this.life = 0;
  }

  /** The graphics card was reset: nothing that was on it is there any more. */
  forget() {
    this.life += 1;
    this.shapes.clear();
    this.madeFor = '';
  }

  /** A square is not wanted any more. What it had on the graphics card will do for the next. */
  release(square) {
    const { card } = square;
    square.card = null;
    if (!card || card.life !== this.life) return;
    if (card.shape.spares.length < SPARES) card.shape.spares.push(card);
    else {
      const { gl } = this;
      gl.deleteBuffer(card.buffer);
      gl.deleteVertexArray(card.points);
      if (!card.halves) return;
      gl.deleteBuffer(card.halves.triangles);
      gl.deleteVertexArray(card.halves.ground.points);
      gl.deleteVertexArray(card.halves.prints.points);
    }
  }

  /**
   * Once a frame, before anything is drawn: have the shader made that would save the
   * most. One at a time, and where the graphics driver does it on the side: it can
   * take a good part of a second over one, and nothing is to stand still for that.
   */
  follow({ renderer, scene, camera, perf, ahead }) {
    this.hidden = ahead?.open === false;
    const look = lookNow(renderer);
    if (look !== this.madeFor) {
      const had = this.kinds.filter((kind) => kind?.ready && kind !== this.whole);
      this.start(look);
      // Those there were, for this look too. If it was seen coming they are there already: see Ahead.dressed.
      for (const kind of had) this.begin(renderer, scene, camera, kind);
      this.coming = had;
      if (had.every((kind) => this.made(renderer, kind))) this.take(renderer);
    }
    this.watch(camera);
    this.forPrints(renderer, scene, camera);
    if (!renderer.extensions.has('KHR_parallel_shader_compile')) return;
    const { coming } = this;
    if (coming.length) {
      // All of them or none: the first frame with one is late, and that is then one frame and not several.
      if (coming.every((kind) => this.made(renderer, kind)) && this.unseen(perf)) this.take(renderer);
      return;
    }
    // Looked at as the last frame was drawn: see ready().
    this.lookIn = this.lookIn > 0 ? this.lookIn - 1 : LOOK_EVERY;
    if (this.lookIn < LOOK_EVERY) return;
    let best = null;
    let most = WORTH_IT;
    for (let parts = 0; parts < PARTS; parts++) {
      const kind = this.kinds[parts];
      const saved = kind?.ready || kind?.broken ? 0 : this.saves(parts);
      if (saved <= most) continue;
      most = saved;
      best = parts;
    }
    this.lasted = best === null ? 0 : this.lasted + 1;
    if (this.lasted < LASTING) return;
    this.lasted = 0;
    coming.push(this.kindOf(best));
    this.begin(renderer, scene, camera, coming[0]);
  }

  /** In a look there has been none of them for, or none since the graphics card was reset. */
  start(look) {
    this.madeFor = look;
    this.prints = this.digging = null;
    this.coming = [];
    for (const kind of this.kinds) if (kind && kind !== this.whole) kind.ready = kind.broken = false;
    for (const kind of this.diggers) if (kind) kind.tried = kind.broken = false;
    this.fit();
  }

  /**
   * With the loading screen up: the ones there were the last time, all at once. The first
   * time ever it is the two that most ground can do with, if there are processors to spare.
   */
  send(renderer, scene, camera) {
    this.start(lookNow(renderer));
    if (!renderer.extensions.has('KHR_parallel_shader_compile')) return;
    const lies = ON_EARTH ? WOODS | (LOOK.snow ? SNOW : 0) : 0;
    const usual = (globalThis.navigator?.hardwareConcurrency ?? 0) >= PLENTY ? [lies, lies | CLOSE] : [];
    const last = readJSON(KEPT, {})?.[this.madeFor];
    const kinds = Array.isArray(last?.kinds) ? last.kinds : usual;
    for (const parts of kinds.slice(0, KEPT_MOST)) {
      if (!(Number.isInteger(parts) && parts >= 0 && parts < PARTS)) continue;
      this.coming.push(this.kindOf(parts));
      this.begin(renderer, scene, camera, this.coming.at(-1));
    }
    if (LOOK.snow && last?.prints && !(last.prints & ~EVERYTHING)) this.dig(renderer, scene, camera, last.prints);
  }

  /** And now and then, for that: those something has been drawn with last. */
  remember() {
    const kinds = this.kinds.filter((kind) => kind?.ready && kind !== this.whole && kind.usedAt)
      .sort((a, b) => b.usedAt - a.usedAt).slice(0, KEPT_MOST).map((kind) => kind.parts).sort((a, b) => a - b);
    const now = { kinds, prints: this.prints?.parts ?? 0 };
    const name = `${this.madeFor} ${JSON.stringify(now)}`;
    if (!kinds.length || name === this.kept) return;
    this.kept = name;
    writeJSON(KEPT, { ...readJSON(KEPT, {}), [this.madeFor]: now });
  }

  /** What the ground is drawn with now, besides the one three.js knows of, as far as there is that in another look. */
  worn(look) {
    const kinds = this.kinds.filter((kind) => kind?.ready && kind !== this.whole);
    if (look.snow && this.prints) kinds.push(this.prints);
    return kinds.map((kind) => [this.mesh, kind.material]);
  }

  kindOf(parts) {
    return (this.kinds[parts] ??= new Kind(parts, createTerrainMaterial(this.shared, squareUniforms(), cutsFor(parts))));
  }

  /** Have the graphics driver start on one, which it does on the side where it can. */
  begin(renderer, scene, camera, kind) {
    renderer.compile(new THREE.Mesh(this.mesh.geometry, kind.material), camera, scene);
  }

  /** Whether it has finished with it. */
  made(renderer, kind) {
    return renderer.properties.get(kind.material).currentProgram.isReady();
  }

  /** Whether it would have it: one it would not is not to be drawn with. That has to be waited for, so it is asked last. */
  good(renderer, kind) {
    const gl = renderer.getContext();
    const { program } = renderer.properties.get(kind.material).currentProgram;
    // Where it cannot be asked without waiting for it to be made, it is not.
    kind.broken = renderer.extensions.has('KHR_parallel_shader_compile') && !gl.getProgramParameter(program, gl.LINK_STATUS);
    return !kind.broken;
  }

  /** Draw with what was coming from now on. */
  take(renderer) {
    for (const kind of this.coming) kind.ready = this.good(renderer, kind);
    this.coming = [];
    this.since = 0;
    this.fit();
  }

  /**
   * The shader for trodden snow. As soon as there is snow near enough to walk to, since
   * the first step into it is no time for the game to stand still, and another if there
   * turns out to be snow near by with something on it that the one there is cannot do.
   */
  forPrints(renderer, scene, camera) {
    const { digging } = this;
    if (digging) {
      if (!this.made(renderer, digging)) return;
      this.digging = null;
      if (this.good(renderer, digging)) this.prints = digging;
      return;
    }
    const wanted = this.nearSnow && (this.nearSnow | TRODDEN);
    if (wanted & ~(this.prints?.parts ?? 0)) this.dig(renderer, scene, camera, wanted);
  }

  dig(renderer, scene, camera, wanted) {
    const kind = (this.diggers[wanted] ??= new Kind(wanted, createTerrainMaterial(this.shared, squareUniforms(), [...cutsFor(wanted), 'SNOW_TRAIL'])));
    if (kind.broken) return;
    this.digging = kind;
    this.begin(renderer, scene, camera, kind);
  }

  /**
   * How much less the ground would take with a shader that can do just this, for all of
   * it that has no more than this on it. So one that does for two kinds of square comes
   * before one that is a little better for one of them, and there are fewer.
   */
  saves(parts) {
    const dear = dearOf(parts);
    let saved = 0;
    for (let needs = 0; needs <= parts; needs++) {
      if ((parts & needs) === needs) saved += this.share[needs] * Math.max(0, this.fits[needs].dear - dear);
    }
    return saved;
  }

  /** For how long the view has been the same. */
  watch(camera) {
    const { eye } = this;
    const { elements } = camera.matrixWorld;
    let moved = 0;
    for (let i = 0; i < 16; i++) {
      moved = Math.max(moved, Math.abs(elements[i] - eye[i]));
      eye[i] = elements[i];
    }
    this.still = moved < STILL ? this.still + 1 : 0;
    this.since += 1;
  }

  /**
   * Whether a late frame would go unnoticed now, because the view stands still. Or is
   * a small price, because the game is too slow as it is and would be faster for good.
   */
  unseen(perf) {
    if (this.hidden || this.still >= STILL_FRAMES) return true;
    return perf?.fps < TOO_SLOW * settings.get('fpsTarget') && this.since >= LATE_EVERY;
  }

  /** Which of those there are to draw what with. */
  fit() {
    for (let needs = 0; needs <= EVERYTHING; needs++) {
      let best = this.whole;
      for (const kind of this.kinds) {
        if (kind?.ready && (kind.parts & needs) === needs && kind.dear < best.dear) best = kind;
      }
      this.fits[needs] = best;
    }
  }

  /**
   * What a square has on it. Wherever there is a doubt, it has: a shader that can do
   * more than it needs to draws the same picture, and one that can do less does not.
   */
  needs(square, eye, nearest) {
    const own = square.material.uniforms;
    reach.off = Infinity;
    if (own.uDepthPush.value > 0 || own.uCellsLo.value !== ALL_CELLS || own.uCellsHi.value !== ALL_CELLS) return EVERYTHING;
    const { shared } = this;
    const { size } = square;
    const { 12: x, 14: z } = square.mesh.matrixWorld.elements;
    const low = lowestOf(square);
    const high = square.highest + SURE_M;
    let needs = 0;
    if (canBeSea(square)) needs |= SEA;
    if (shared.uWoodStrength.value > 0) {
      const score = own.uCanopy.value;
      const surveyed = shared.uHasWood.value > 0.5;
      if (score > 0.01 || (surveyed && (score > 0 || !this.woods || this.woods.within(x, z, size)))) needs |= WOODS;
    }
    if (LOOK.snow && high + SNOW_LEANS_M > Math.max(shared.uSnowLine.value, 0)) needs |= SNOW;
    const top = high + SNOW_TOP_M;
    const dx = Math.max(x - eye[12], eye[12] - x - size, 0);
    const dy = Math.max(low - eye[13], eye[13] - top, 0);
    const dz = Math.max(z - eye[14], eye[14] - z - size, 0);
    reach.off = dx * dx + dy * dy + dz * dz;
    if (reach.off < (CLOSE_BY_M + SURE_M) ** 2
      || !cornersWillDo(nearest, size / (square.grid - 1))
      || this.shaded(x, low, z, x + size, top, z + size)) needs |= CLOSE;
    return needs;
  }

  /** Whether there could be any sea in view: if not, nobody has to make waves. */
  seaInView() {
    return this.squares.some((square) => square.inView && canBeSea(square));
  }

  /** Where the shadows of whoever throws one can fall, this frame. See playerShadow in shaders.js. */
  throwShadows() {
    const { uCasterCount, uCasterA, uCasterB, uSunDir } = this.shared;
    this.thrown = 0;
    if (!(uCasterCount?.value > 0) || uSunDir.value.y < 0.02) return;
    const many = uCasterCount.value;
    if (this.shadows.length < many * 7) this.shadows = new Float64Array(many * 7);
    const { x, y, z } = uSunDir.value;
    for (let i = 0; i < many; i++) {
      const from = uCasterA.value[i];
      const to = uCasterB.value[i];
      const wide = from.w + Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z) + 0.005 * SHADOW_REACH_M + SURE_M;
      const far = SHADOW_REACH_M + wide;
      this.shadows.set([from.x, from.y, from.z, -x * far, -y * far, -z * far, wide], i * 7);
    }
    this.thrown = many;
  }

  /** Whether any of them can reach into a box. */
  shaded(x0, y0, z0, x1, y1, z1) {
    const { shadows } = this;
    for (let i = 0; i < this.thrown * 7; i += 7) {
      const wide = shadows[i + 6];
      // How much of the way along it is between each pair of walls: all three at once, or not in it.
      let from = 0;
      let to = 1;
      for (let axis = 0; axis < 3 && from <= to; axis++) {
        const at = shadows[i + axis];
        const by = shadows[i + 3 + axis];
        const near = (axis === 0 ? x0 : axis === 1 ? y0 : z0) - wide - at;
        const far = (axis === 0 ? x1 : axis === 1 ? y1 : z1) + wide - at;
        if (Math.abs(by) < 1e-9) {
          if (near > 0 || far < 0) to = -1;
          continue;
        }
        from = Math.max(from, Math.min(near / by, far / by));
        to = Math.min(to, Math.max(near / by, far / by));
      }
      if (from <= to) return true;
    }
    return false;
  }

  /** Before three.js gets the shader ready: which squares, and everything new about them to the graphics card. */
  ready(renderer, camera) {
    const gl = (this.gl = renderer.getContext());
    const { order, split, kinds, share, prints } = this;
    const look = this.lookIn === 0;
    if (look) share.fill(0);
    order.length = split.length = 0;
    this.nearSnow = 0;
    const view = camera ? camera.matrixWorldInverse.elements : null;
    const early = earlyDepth();
    const now = performance.now();
    for (const kind of kinds) if (kind) kind.used = false;
    this.throwShadows();
    for (const square of this.squares) {
      // Out of sight, and only there to be stood on.
      if (!square.inView) continue;
      order.push(square);
      if (square.card?.life !== this.life) this.give(gl, square);
      if (square.card.shown !== square.edition) {
        gl.bindBuffer(gl.ARRAY_BUFFER, square.card.buffer);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, square.block);
        square.card.shown = square.edition;
      }
      const photo = square.material.uniforms.uMap.value;
      if (renderer.properties.get(photo).__version !== photo.version) renderer.initTexture(photo);
      let needs = EVERYTHING;
      if (view) {
        const eye = camera.matrixWorld.elements;
        this.place(view, eye, square);
        needs = this.needs(square, eye, reach.nearest);
        if (look) share[needs] += seen(square, eye);
        if (needs & SNOW && reach.off < TO_WALK_TO_M ** 2) this.nearSnow |= needs;
      }
      const kind = this.fits[needs];
      kind.used = true;
      kind.usedAt = now;
      square.kind = kind;
      // With none of them in view, or too far off to look down into any, or standing in for
      // another, it is drawn whole.
      square.split = Boolean(square.parts?.seen && prints && (needs & (CLOSE | PARTS)) === CLOSE);
      if (square.split) split.push(square);
      square.turn = turnOf(square.mesh.renderOrder, kind.parts);
      if (early && view && kind.parts & CLOSE) lineBetween(reach.nearest, reach.furthest, square.material.uniforms.uDepthLine.value);
    }
    if (look) {
      const all = share.reduce((sum, part) => sum + part, 0);
      if (all > 0) for (let i = 0; i < share.length; i++) share[i] /= all;
    }
    order.sort(nearestFirst);
    // The driver puts off some of it until a shader is first drawn with. Done with nothing
    // to see of it, while the view stands still or the loading screen is up, nobody can tell.
    this.tries.length = 0;
    if (!this.hidden && this.still < STILL_FRAMES) return;
    for (const kind of kinds) if (kind?.ready && !kind.tried && !kind.used) this.tries.push(kind);
    if (prints && !prints.tried && !split.length) this.tries.push(prints);
  }

  /** What a shader is tried out on: a square of one point. */
  speck(gl) {
    this.dot ??= {
      grid: -1,
      block: new Float32Array(NUMBERS),
      whole: { array: new Uint16Array(3) },
      geometry: { attributes: { uv: { array: new Float32Array(2) }, skirt: { array: new Float32Array(1) } } },
      material: { uniforms: squareUniforms() },
      mesh: { matrixWorld: new THREE.Matrix4() },
      card: null,
    };
    if (this.dot.card?.life !== this.life) this.give(gl, this.dot);
    return this.dot;
  }

  /** How far ahead a square is, nearest and furthest. */
  place(view, eye, square) {
    const { 12: x, 13: y, 14: z } = square.mesh.matrixWorld.elements;
    const { size, minY, maxY } = square;
    const own = square.material.uniforms;
    // What the shader moves it by afterwards: the world's curve, a stand-in's sink, a curtain.
    const dx = Math.max(Math.abs(x - eye[12]), Math.abs(x + size - eye[12]));
    const dz = Math.max(Math.abs(z - eye[14]), Math.abs(z + size - eye[14]));
    const moves = 15 + own.uWalk.value + own.uSink.value + (dx * dx + dz * dz) / ROUND_M;
    aheadOf(view, x, y + minY, z, x + size, y + maxY, z + size, moves, reach);
  }

  /** Somewhere on the graphics card for a square: what another has left, or new. */
  give(gl, square) {
    const across = square.grid + 2;
    let shape = this.shapes.get(across);
    if (!shape) {
      shape = { spares: [], same: gl.createBuffer(), triangles: gl.createBuffer(), count: 0, type: 0, wide: 0 };
      this.shapes.set(across, shape);
      const { uv, skirt } = square.geometry.attributes;
      const same = new Float32Array(uv.array.length + skirt.array.length);
      same.set(uv.array);
      same.set(skirt.array, uv.array.length);
      gl.bindBuffer(gl.ARRAY_BUFFER, shape.same);
      gl.bufferData(gl.ARRAY_BUFFER, same, gl.STATIC_DRAW);
      shape.index = square.whole.array;
      shape.count = shape.index.length;
      shape.type = shape.index instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
      shape.wide = shape.index.BYTES_PER_ELEMENT;
      shape.points = across * across;
    }
    square.card = shape.spares.pop();
    if (square.card) {
      square.card.shown = -1;
      return;
    }
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, square.block.byteLength, gl.DYNAMIC_DRAW);
    square.card = { life: this.life, shape, buffer, points: gl.createVertexArray(), program: null, shown: -1, halves: null };
  }

  /**
   * What it takes there for a square in two parts: its triangles in an order of its own,
   * and where its points are for each of the two shaders. Kept with the rest of it.
   */
  halve(gl, card) {
    const half = () => ({ points: gl.createVertexArray(), program: null });
    return (card.halves ??= { triangles: gl.createBuffer(), edition: -1, ground: half(), prints: half() });
  }

  /**
   * Where in the buffers the shader finds each thing about a point, for a square or one
   * of its two parts. Leaves the points of it bound.
   */
  wire(gl, card, part, program) {
    const at = program.getAttributes();
    gl.bindVertexArray(part.points);
    for (const [buffer, what] of [[card.buffer, OWN], [card.shape.same, SHARED]]) {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      let from = 0;
      for (const [name, count] of what) {
        const place = at[name]?.location ?? -1;
        if (place >= 0) {
          gl.enableVertexAttribArray(place);
          gl.vertexAttribPointer(place, count, gl.FLOAT, false, 0, from * card.shape.points * 4);
        }
        from += count;
      }
    }
    part.program = program;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, part === card ? card.shape.triangles : card.halves.triangles);
    if (part !== card || !card.shape.index) return;
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, card.shape.index, gl.STATIC_DRAW);
    card.shape.index = null;
  }

  /** Once three.js has the shader ready: the squares. */
  draw(renderer, scene, camera) {
    const { gl, prints, split, tries } = this;
    if (!this.order.length && !tries.length) return;
    const { properties, state, info } = renderer;
    // It has the whole one ready. The others that are wanted it is asked for now,
    // the way it goes about any mesh, and with nothing in it again.
    const hold = (kind) => {
      if (kind !== this.whole) renderer.renderBufferDirect(camera, scene, this.mesh.geometry, kind.material, this.mesh, null);
      kind.hold(gl, properties);
    };
    for (const kind of this.kinds) if (kind?.used) hold(kind);
    if (split.length) hold(prints);
    tries.forEach(hold);
    const was = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    let numbers = null;
    // three.js keeps what it last sent of each number and does not send it twice.
    // Kept up here too, so the next thing it draws with this shader is right.
    const send = (name, value) => {
      const number = numbers[name];
      if (number === undefined || number.cache[0] === value) return;
      if (name === 'uCellsLo' || name === 'uCellsHi') gl.uniform1ui(number.addr, value);
      else gl.uniform1f(number.addr, value);
      number.cache[0] = value;
    };
    let now = null;
    // A square, or one of its two parts: so many of its triangles' numbers, from so far
    // on, and where it has them in an order of its own, which that is.
    const one = (square, kind, part, from, count, own = null) => {
      const { card } = square;
      if (kind !== now) {
        now = kind;
        numbers = kind.numbers;
        state.useProgram(kind.program.program);
        for (const { target, picture, slot } of kind.pictures) state.bindTexture(target, picture, slot);
      }
      if (part.program === kind.program) gl.bindVertexArray(part.points);
      else this.wire(gl, card, part, kind.program);
      if (own && card.halves.edition !== own.edition) {
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, own.order, gl.DYNAMIC_DRAW);
        card.halves.edition = own.edition;
      }
      const has = square.material.uniforms;
      state.bindTexture(gl.TEXTURE_2D, properties.get(has.uMap.value).__webglTexture, kind.photo);
      numbers.modelMatrix.setValue(gl, square.mesh.matrixWorld);
      numbers.uUvOffset?.setValue(gl, has.uUvOffset.value);
      send('uUvScale', has.uUvScale.value);
      send('uHasTexture', has.uHasTexture.value);
      send('uMeasured', has.uMeasured.value);
      send('uWalk', has.uWalk.value);
      send('uSink', has.uSink.value);
      send('uDepthPush', has.uDepthPush.value);
      numbers.uDepthLine?.setValue(gl, has.uDepthLine.value);
      send('uCellsLo', has.uCellsLo.value);
      send('uCellsHi', has.uCellsHi.value);
      send('uMorph', has.uMorph.value);
      send('uCanopy', has.uCanopy.value);
      send('uTileSpan', has.uTileSpan.value);
      gl.drawElements(gl.TRIANGLES, count, card.shape.type, from * card.shape.wide);
      info.update(count, gl.TRIANGLES, 1);
    };
    // The prints first: they are at your feet, and in front of the rest.
    for (const square of split) {
      const { parts } = square;
      one(square, prints, this.halve(gl, square.card).prints, parts.ground, parts.prints, parts);
    }
    for (const square of this.order) {
      const { card, kind, parts } = square;
      if (!square.split) one(square, kind, card, 0, card.shape.count);
      else if (parts.ground) one(square, kind, card.halves.ground, 0, parts.ground, parts);
    }
    for (const kind of tries) {
      const dot = this.speck(gl);
      one(dot, kind, dot.card, 0, 3);
    }
    gl.bindVertexArray(was);
  }
}
