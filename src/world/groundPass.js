import * as THREE from '../../vendor/three/three.module.js';
import { WORLD_RADIUS } from '../geo/mercator.js';
import { aheadOf, earlyDepth, lineBetween } from './depthBound.js';
import { createTerrainMaterial } from './shaders.js';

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
 */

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

/** Nearest first, and the order they were first made in between any two as near: as three.js sorts them. */
const nearestFirst = (a, b) => a.mesh.renderOrder - b.mesh.renderOrder || a.serial - b.serial;

export class GroundPass {
  constructor(shared) {
    const nothing = new THREE.BufferGeometry();
    nothing.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    nothing.setDrawRange(0, 0);
    this.material = createTerrainMaterial(shared);
    this.mesh = new THREE.Mesh(nothing, this.material);
    this.mesh.name = 'ground';
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    // After whatever else is solid, all of which stands in front of some of it.
    this.mesh.renderOrder = 1;
    this.mesh.onBeforeRender = (renderer, scene, camera) => this.ready(renderer, camera);
    this.mesh.onAfterRender = (renderer) => this.draw(renderer);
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

  /** Before three.js gets the shader ready: which squares, and everything new about them to the graphics card. */
  ready(renderer, camera) {
    const gl = (this.gl = renderer.getContext());
    const { order } = this;
    order.length = 0;
    const view = earlyDepth() && camera ? camera.matrixWorldInverse.elements : null;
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
      if (view) this.place(view, camera.matrixWorld.elements, square);
    }
    order.sort(nearestFirst);
  }

  /** Tell the graphics card roughly how far off a square is, so it can leave out what is hidden. */
  place(view, eye, square) {
    const { 12: x, 13: y, 14: z } = square.mesh.matrixWorld.elements;
    const { size, minY, maxY } = square;
    const own = square.material.uniforms;
    // What the shader moves it by afterwards: the world's curve, a stand-in's sink, a curtain.
    const dx = Math.max(Math.abs(x - eye[12]), Math.abs(x + size - eye[12]));
    const dz = Math.max(Math.abs(z - eye[14]), Math.abs(z + size - eye[14]));
    const moves = 15 + own.uWalk.value + own.uSink.value + (dx * dx + dz * dz) / ROUND_M;
    aheadOf(view, x, y + minY, z, x + size, y + maxY, z + size, moves, reach);
    lineBetween(reach.nearest, reach.furthest, own.uDepthLine.value);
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
  draw(renderer) {
    if (!this.order.length) return;
    const { gl } = this;
    const { properties, state, info } = renderer;
    const program = properties.get(this.material).currentProgram;
    const numbers = program.getUniforms().map;
    const photoSlot = gl.TEXTURE0 + numbers.uMap.cache[0];
    const was = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    // three.js keeps what it last sent of each number and does not send it twice.
    // Kept up here too, so the next thing it draws with this shader is right.
    const send = (name, value) => {
      const number = numbers[name];
      if (number === undefined || number.cache[0] === value) return;
      if (name === 'uCellsLo' || name === 'uCellsHi') gl.uniform1ui(number.addr, value);
      else gl.uniform1f(number.addr, value);
      number.cache[0] = value;
    };
    for (const square of this.order) {
      const { card } = square;
      const own = square.material.uniforms;
      if (card.program === program) gl.bindVertexArray(card.points);
      else this.wire(gl, card, program);
      state.bindTexture(gl.TEXTURE_2D, properties.get(own.uMap.value).__webglTexture, photoSlot);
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
