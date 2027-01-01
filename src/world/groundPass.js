import * as THREE from '../../vendor/three/three.module.js';
import { settings } from '../core/settings.js';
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
 * A square somebody has walked on in the snow is drawn in two parts by two shaders
 * and is left to three.js: see printedGround.js. There are never more than a few.
 *
 * And not every square needs all the shader can do. What it could do costs time at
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
/** What the shader is told to do without, for want of each. See CUTS_GLSL. */
const WITHOUT = [[SEA, 'WITHOUT_SEA'], [WOODS, 'WITHOUT_WOODS'], [SNOW, 'WITHOUT_SNOW'], [CLOSE, 'FAR_OFF'], [PARTS, 'WHOLE']];
/** And how dear each is, roughly, as timed on an M1, where what is left when all are left out comes to about 4. */
const DEAR = [[SEA, 2], [WOODS, 2], [SNOW, 4], [CLOSE, 3], [PARTS, 1]];
const dearOf = (parts) => DEAR.reduce((sum, [part, dear]) => sum + (parts & part ? dear : 0), 0);

/** All there is of a square. See standInCells in terrain.js. */
const ALL_CELLS = 0xffffffff;
/** Snow and the sea ask for the height at a point to the metre. This is for being sure of it. */
const SURE_M = 1;
/** How far up a slope turned to the sun the snow starts higher than on one turned away. See the shader. */
const SNOW_LEANS_M = 60;
/** The snow lies no deeper than this, and a square no higher than that over its ground. */
const SNOW_TOP_M = 3;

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
    /** Whether anything is drawn with it this frame. */
    this.used = false;
    this.program = null;
    this.numbers = null;
    this.photo = 0;
    this.pictures = [];
  }

  /** Once three.js has it ready: where its numbers go and what pictures it reads, where. */
  hold(gl, properties) {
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
const reach = { nearest: 0, furthest: 0 };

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
/** `near` is in hundreds of metres, and every step of this is half as far again. */
const turnOf = (near, parts) => Math.floor(Math.log2(1 + near) * 1.7) * (EVERYTHING + 1) + parts;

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
    /** The one being made, whether it is there to be used, and what they have been made for. */
    this.making = null;
    this.made = false;
    this.madeFor = '';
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
    this.mesh.onAfterRender = (renderer, scene, camera) => this.draw(renderer, scene, camera);
    /** What is on the ground now: Terrain.drawn. */
    this.squares = [];
    /** Those of it that are drawn here, in the order they are drawn in. */
    this.order = [];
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
      this.gl.deleteBuffer(card.buffer);
      this.gl.deleteVertexArray(card.points);
    }
  }

  /**
   * Once a frame, before anything is drawn: have the shader made that would save the
   * most. One at a time, and where the graphics driver does it on the side: it can
   * take a good part of a second over one, and nothing is to stand still for that.
   */
  follow({ renderer, scene, camera, perf }) {
    const look = `${Object.values(LOOK)} ${Boolean(renderer.xr?.isPresenting)}`;
    if (look !== this.madeFor) {
      this.madeFor = look;
      this.making = null;
      for (const kind of this.kinds) if (kind && kind !== this.whole) kind.ready = kind.broken = false;
      this.fit();
    }
    this.watch(camera);
    if (!renderer.extensions.has('KHR_parallel_shader_compile')) return;
    const { making } = this;
    if (making) {
      if (!this.made) {
        const { currentProgram } = renderer.properties.get(making.material);
        if (!currentProgram.isReady()) return;
        const gl = renderer.getContext();
        making.broken = !gl.getProgramParameter(currentProgram.program, gl.LINK_STATUS);
        this.made = !making.broken;
        if (making.broken) this.making = null;
      } else if (this.unseen(perf)) {
        making.ready = true;
        this.making = null;
        this.since = 0;
        this.fit();
      }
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
    const wanted = (this.kinds[best] ??= new Kind(best, null));
    wanted.material ??= createTerrainMaterial(this.shared, squareUniforms(),
      WITHOUT.filter(([part]) => !(best & part)).map(([, name]) => name));
    renderer.compile(new THREE.Mesh(this.mesh.geometry, wanted.material), camera, scene);
    this.making = wanted;
    this.made = false;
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
    if (this.still >= STILL_FRAMES) return true;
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
    if (own.uDepthPush.value > 0 || own.uCellsLo.value !== ALL_CELLS || own.uCellsHi.value !== ALL_CELLS) return EVERYTHING;
    const { shared } = this;
    const { size } = square;
    const { 12: x, 14: z } = square.mesh.matrixWorld.elements;
    const low = Math.min(square.lowest, square.hem) - SURE_M;
    const high = square.highest + SURE_M;
    let needs = 0;
    if (ON_EARTH && own.uMeasured.value > 0 && low < (LOOK.water ? 50 : 2)) needs |= SEA;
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
    if (dx * dx + dy * dy + dz * dz < (CLOSE_BY_M + SURE_M) ** 2
      || !cornersWillDo(nearest, size / (square.grid - 1))
      || this.shaded(x, low, z, x + size, top, z + size)) needs |= CLOSE;
    return needs;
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
    const { order, kinds, share } = this;
    const look = this.lookIn === 0;
    if (look) share.fill(0);
    order.length = 0;
    const view = camera ? camera.matrixWorldInverse.elements : null;
    const early = earlyDepth();
    for (const kind of kinds) if (kind) kind.used = false;
    this.throwShadows();
    for (const square of this.squares) {
      // In two parts, or out of sight and only there to be stood on.
      if (!square.inView || Array.isArray(square.mesh.material)) continue;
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
      }
      const kind = this.fits[needs];
      kind.used = true;
      square.kind = kind;
      square.turn = turnOf(square.mesh.renderOrder, kind.parts);
      if (early && view && kind.parts & CLOSE) lineBetween(reach.nearest, reach.furthest, square.material.uniforms.uDepthLine.value);
    }
    if (look) {
      const all = share.reduce((sum, part) => sum + part, 0);
      if (all > 0) for (let i = 0; i < share.length; i++) share[i] /= all;
    }
    order.sort(nearestFirst);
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
      shape = { spares: [], same: gl.createBuffer(), triangles: gl.createBuffer(), of: square.geometry, size: 0, count: 0, type: 0 };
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
    square.card = { life: this.life, shape, buffer, points: gl.createVertexArray(), program: null, shown: -1 };
  }

  /** Where in the buffers the shader finds each thing about a point. Leaves the square's points bound. */
  wire(gl, card, program) {
    const at = program.getAttributes();
    gl.bindVertexArray(card.points);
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
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, card.shape.triangles);
    if (card.shape.index) {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, card.shape.index, gl.STATIC_DRAW);
      card.shape.index = null;
    }
    card.program = program;
  }

  /** Once three.js has the shader ready: the squares. */
  draw(renderer, scene, camera) {
    if (!this.order.length) return;
    const { gl } = this;
    const { properties, state, info } = renderer;
    // It has the whole one ready. The others that are wanted it is asked for now,
    // the way it goes about any mesh, and with nothing in it again.
    for (const kind of this.kinds) {
      if (!kind?.used) continue;
      if (kind !== this.whole) renderer.renderBufferDirect(camera, scene, this.mesh.geometry, kind.material, this.mesh, null);
      kind.hold(gl, properties);
    }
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
    for (const square of this.order) {
      const { card, kind } = square;
      if (kind !== now) {
        now = kind;
        numbers = kind.numbers;
        state.useProgram(kind.program.program);
        for (const { target, picture, slot } of kind.pictures) state.bindTexture(target, picture, slot);
      }
      const own = square.material.uniforms;
      if (card.program === kind.program) gl.bindVertexArray(card.points);
      else this.wire(gl, card, kind.program);
      state.bindTexture(gl.TEXTURE_2D, properties.get(own.uMap.value).__webglTexture, kind.photo);
      numbers.modelMatrix.setValue(gl, square.mesh.matrixWorld);
      numbers.uUvOffset?.setValue(gl, own.uUvOffset.value);
      send('uUvScale', own.uUvScale.value);
      send('uHasTexture', own.uHasTexture.value);
      send('uMeasured', own.uMeasured.value);
      send('uWalk', own.uWalk.value);
      send('uSink', own.uSink.value);
      send('uDepthPush', own.uDepthPush.value);
      numbers.uDepthLine?.setValue(gl, own.uDepthLine.value);
      send('uCellsLo', own.uCellsLo.value);
      send('uCellsHi', own.uCellsHi.value);
      send('uMorph', own.uMorph.value);
      send('uCanopy', own.uCanopy.value);
      send('uTileSpan', own.uTileSpan.value);
      gl.drawElements(gl.TRIANGLES, card.shape.count, card.shape.type, 0);
      info.update(card.shape.count, gl.TRIANGLES, 1);
    }
    gl.bindVertexArray(was);
  }
}
