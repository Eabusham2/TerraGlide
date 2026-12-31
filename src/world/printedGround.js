import * as THREE from '../../vendor/three/three.module.js';
import { LOOK } from './bestGraphics.js';
import { createPrintsMaterial, createTerrainMaterial } from './shaders.js';
import { PRINTS_TO_M, trailReachM } from './snow.js';

/**
 * The ground right at the footprints, drawn by a shader of its own.
 *
 * What a shader could do costs time at every spot it draws, whether it does it
 * there or not. Looking down into a footprint takes thirty-odd reads of the
 * picture of the trail, and timed on an M1, a ground shader that merely had that
 * in it took ten milliseconds of a frame more with one pair of prints on the
 * screen, and six in Tuscany, where there was no snow at all.
 *
 * So the ground's shader has nothing about prints in it, and there is a second one
 * that has (SNOW_TRAIL). Of a square that somebody has walked on, the few cells of
 * its mesh round the prints are drawn by the second and the rest by the first.
 * Every cell is drawn once, by one or the other, and outside the reach of a print
 * the two give the same answer to the last bit, so there is no seam to get wrong.
 */

/** Nothing should ever take this long. If it has, something went wrong, and the prints are not to wait for it. */
const LONG_ENOUGH_MS = 8000;

export class PrintedGround {
  constructor(shared) {
    this.shared = shared;
    /** Every square drawn in two parts, by its mesh. */
    this.parted = new Map();
    /** One of the material the prints are drawn with, kept so that what it was compiled to is kept. */
    this.sample = null;
    /** What that was last compiled for, since when it has been at it, and whether it is done. */
    this.madeFor = '';
    this.since = 0;
    this.compiled = false;
    /** The ground each mark has any say in: x, z, x, z. And round all of it. */
    this.reach = [];
    this.round = [0, 0, 0, 0];
  }

  /**
   * Once a frame, when the ground is laid out and the picture of the trail is drawn.
   *
   * @param {{terrain: object, snow: object, renderer: object, scene: object, camera: object}} game
   */
  follow({ terrain, snow, renderer, scene, camera }) {
    if (snow.on) {
      const snowy = terrain.drawn.find(({ mesh, maxY }) => mesh && maxY > snow.line);
      if (snowy) this.make(renderer, scene, camera, snowy.mesh.geometry);
    }
    const open = snow.on && snow.shared.uTrailAt.value.w > 0.5;
    if (!open && !this.parted.size) return;
    const wanted = new Set();
    if (open) {
      this.gather(snow, camera.position);
      const [ax, az, bx, bz] = this.round;
      for (const { mesh, material, size, grid } of terrain.drawn) {
        // A stand-in is ground that has not arrived yet, a long way from what you would stand on.
        if (!mesh?.visible || material.uniforms.uDepthPush.value !== 0) continue;
        const { x, z } = mesh.position;
        if (!(bx > x && ax < x + size && bz > z && az < z + size)) continue;
        const near = this.reach.filter((r) => r[2] > x && r[0] < x + size && r[3] > z && r[1] < z + size);
        if (!near.length) continue;
        let two = this.parted.get(mesh);
        if (two && (two.geometry !== mesh.geometry || two.ground !== material)) {
          this.join(mesh);
          two = null;
        }
        if (!two && !this.compiled) continue;
        two ??= this.divide(mesh, material, grid);
        wanted.add(mesh);
        this.share(two, near, x, z, size);
      }
    }
    for (const mesh of this.parted.keys()) if (!wanted.has(mesh)) this.join(mesh);
  }

  /**
   * Have the shader made before anything is drawn with it, while the game goes on:
   * a graphics driver can take a good part of a second over it, and the first step
   * in the snow is no time to stand still. As soon as there is snow in sight, and
   * again when the look of everything has changed.
   */
  make(renderer, scene, camera, geometry) {
    const now = performance.now();
    const want = `${Object.values(LOOK)} ${Boolean(renderer.xr?.isPresenting)}`;
    if (want !== this.madeFor) {
      this.madeFor = want;
      this.since = now;
      this.compiled = false;
      this.sample ??= createPrintsMaterial(createTerrainMaterial(this.shared));
      const done = () => { if (this.madeFor === want) this.compiled = true; };
      renderer.compileAsync(new THREE.Mesh(geometry, this.sample), camera, scene).then(done, done);
    }
    if (!this.compiled && now - this.since > LONG_ENOUGH_MS) this.compiled = true;
  }

  /** How much ground each print has any say in, for those near enough to be looked into. */
  gather(snow, eye) {
    const { ends, marks, slides, size } = snow.trail;
    const { x: midX, y: midZ } = snow.shared.uTrailAt.value;
    const round = [Infinity, Infinity, -Infinity, -Infinity];
    this.round = round;
    this.reach.length = 0;
    for (let i = 0; i < size; i++) {
      const old = snow.trail.age(i, snow.clock);
      if (old >= 1) continue;
      const e = i * 4;
      const dx = slides[i * 2] * old;
      const dz = slides[i * 2 + 1] * old;
      const ax = Math.min(ends[e], ends[e + 2]) + dx;
      const bx = Math.max(ends[e], ends[e + 2]) + dx;
      const az = Math.min(ends[e + 1], ends[e + 3]) + dz;
      const bz = Math.max(ends[e + 1], ends[e + 3]) + dz;
      const r = Math.hypot(Math.max(Math.abs(ax - midX), Math.abs(bx - midX)), Math.max(Math.abs(az - midZ), Math.abs(bz - midZ)));
      const far = marks[e + 1] + trailReachM(r, snow.size);
      if (Math.hypot(eye.x - (ax + bx) / 2, eye.z - (az + bz) / 2) > PRINTS_TO_M + far + (bx - ax) + (bz - az)) continue;
      this.reach.push([ax - far, az - far, bx + far, bz + far]);
      round[0] = Math.min(round[0], ax - far);
      round[1] = Math.min(round[1], az - far);
      round[2] = Math.max(round[2], bx + far);
      round[3] = Math.max(round[3], bz + far);
    }
  }

  /** A square in two parts: still one mesh, with its triangles in an order of its own. */
  divide(mesh, ground, grid) {
    const { geometry } = mesh;
    // One more than there are points across, for the curtain all round it. See Terrain.build.
    const across = grid + 1;
    const two = {
      geometry,
      ground,
      prints: createPrintsMaterial(ground),
      whole: geometry.index,
      order: new THREE.BufferAttribute(new geometry.index.array.constructor(geometry.index.count), 1),
      across,
      trodden: new Uint8Array(across * across),
      before: null,
    };
    two.order.setUsage(THREE.DynamicDrawUsage);
    this.parted.set(mesh, two);
    geometry.setIndex(two.order);
    mesh.material = [ground, two.prints];
    return two;
  }

  /** Which cells are whose. Nothing goes to the graphics card unless one has changed hands. */
  share(two, near, x, z, size) {
    const { across, trodden, before, geometry, whole, order } = two;
    // The first and last cells either way are the curtain, which has no width and
    // goes with the cells it hangs from: a print at the edge is dug out of both.
    const cell = size / (across - 2);
    const last = across - 1;
    trodden.fill(0);
    for (const [ax, az, bx, bz] of near) {
      const x0 = Math.max(0, 1 + Math.floor((ax - x) / cell));
      const x1 = Math.min(last, 1 + Math.floor((bx - x) / cell));
      const z0 = Math.max(0, 1 + Math.floor((az - z) / cell));
      const z1 = Math.min(last, 1 + Math.floor((bz - z) / cell));
      for (let j = z0; j <= z1; j++) for (let i = x0; i <= x1; i++) trodden[j * across + i] = 1;
    }
    if (before && trodden.every((is, i) => is === before[i])) return;
    two.before = trodden;
    two.trodden = before ?? new Uint8Array(trodden.length);
    const some = trodden.reduce((sum, is) => sum + is, 0);
    const rest = (trodden.length - some) * 6;
    let ground = 0;
    let prints = rest;
    for (let i = 0; i < trodden.length; i++) {
      for (let k = i * 6; k < i * 6 + 6; k++) order.array[trodden[i] ? prints++ : ground++] = whole.array[k];
    }
    order.needsUpdate = true;
    geometry.clearGroups();
    if (rest) geometry.addGroup(0, rest, 0);
    geometry.addGroup(rest, some * 6, 1);
  }

  /** And in one again. */
  join(mesh) {
    const { geometry, whole, ground, prints } = this.parted.get(mesh);
    geometry.setIndex(whole);
    geometry.clearGroups();
    mesh.material = ground;
    prints.dispose();
    this.parted.delete(mesh);
  }
}
