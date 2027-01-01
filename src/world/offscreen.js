import * as THREE from '../../vendor/three/three.module.js';

/**
 * Pictures drawn for another shader to read, rather than for the screen.
 *
 * One triangle over the whole of the target. The renderer is left exactly as it
 * was found, a headset's own frame included: with `xr` left on, three would draw
 * this once for each eye and into the headset.
 */

const triangle = new THREE.BufferGeometry();
triangle.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
const mesh = new THREE.Mesh(triangle);
mesh.frustumCulled = false;
const scene = new THREE.Scene();
scene.add(mesh);
const camera = new THREE.Camera();
const alone = new THREE.Scene();
const clear = new THREE.Color();

/** The vertex half of any such picture: `vAt` runs from nought to one across it. */
export const WHOLE_VERT = /* glsl */ `
  varying vec2 vAt;
  void main() {
    vAt = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

/** `layer` is which slice of the target, where it is a block and not a sheet. */
export function drawInto(renderer, target, material, layer = 0) {
  const was = renderer.getRenderTarget();
  const { enabled } = renderer.xr;
  const { autoClear } = renderer;
  renderer.xr.enabled = false;
  renderer.autoClear = false;
  mesh.material = material;
  renderer.setRenderTarget(target, layer);
  renderer.render(scene, camera);
  renderer.setRenderTarget(was);
  renderer.autoClear = autoClear;
  renderer.xr.enabled = enabled;
}

/** Any one mesh in place of the triangle, on a target wiped clean first. Its shader does its own placing. */
export function drawMesh(renderer, target, what) {
  const was = renderer.getRenderTarget();
  const { enabled } = renderer.xr;
  const { autoClear } = renderer;
  renderer.getClearColor(clear);
  const alpha = renderer.getClearAlpha();
  renderer.xr.enabled = false;
  renderer.autoClear = false;
  renderer.setClearColor(0x000000, 0);
  if (what.parent !== alone) alone.clear().add(what);
  renderer.setRenderTarget(target);
  renderer.clear(true, false, false);
  renderer.render(alone, camera);
  renderer.setRenderTarget(was);
  renderer.setClearColor(clear, alpha);
  renderer.autoClear = autoClear;
  renderer.xr.enabled = enabled;
}

/** As little of a picture as it takes to say that it is not the screen: that is all a shader is made for. */
const spot = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });

/** Have the shaders of such pictures made, before the first is drawn: of these materials, or of what drawMesh is given. */
export function sendFor(renderer, ...things) {
  const was = renderer.getRenderTarget();
  renderer.setRenderTarget(spot);
  for (const thing of things) {
    if (thing.isMaterial) mesh.material = thing;
    renderer.compile(thing.isMaterial ? scene : thing, camera);
  }
  renderer.setRenderTarget(was);
}

/** Whether this machine can draw into numbers finer than a screen's 256 steps. */
export function drawsHalfFloats(renderer) {
  return renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float');
}
