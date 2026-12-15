import * as THREE from '../../vendor/three/three.module.js';
import { settings } from '../core/settings.js';
import { MAX_PLAYER_SHADOWS, curvatureDrop } from './shaders.js';

/** How dark a shadow in full sun is: what is left is the sky's light. */
const SHADOW_DARKNESS = 0.55;

function smoothstep(lo, hi, x) {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
}

/**
 * Who throws a shadow this frame, written into the shared uniforms that the
 * ground, the scanned city and the buildings read. See PLAYER_SHADOW_GLSL.
 *
 * You always do, in first person and third, with the body drawn or not. Other
 * players do too, nearest first, as many as the graphics tier has room for:
 * one on Low, which is you, and more above it. The cost is a few dozen
 * operations a pixel for each figure within a few hundred metres of that
 * pixel, and nothing for the rest.
 *
 * How dark depends on the sun: none once it is down, faint while it is on the
 * horizon, and thinned by cloud, because under overcast the light comes from
 * the whole sky and nothing throws a hard shadow.
 */
export class PlayerShadows {
  constructor(shared) {
    this.shared = shared;
    this._a = new THREE.Vector3();
    this._b = new THREE.Vector3();
    this._others = [];
  }

  /** How dark a shadow is right now, from the sun and the cloud. */
  strength() {
    const shared = this.shared;
    const sunY = shared.uSunDir.value.y;
    const cloud = shared.uCloudCover?.value ?? 0;
    return SHADOW_DARKNESS * smoothstep(0.02, 0.2, sunY) * (1 - 0.7 * cloud);
  }

  /**
   * @param {THREE.Camera} camera
   * @param {{avatar: object, dead?: boolean} | null} you
   * @param {Iterable<{avatar?: object, dead?: boolean, distance?: number}>} [others]
   */
  update(camera, you, others = []) {
    const shared = this.shared;
    const room = Math.max(0, Math.min(MAX_PLAYER_SHADOWS, settings.preset().playerShadows ?? 1));
    const strength = this.strength();
    let count = 0;
    const add = (avatar) => {
      if (count >= room) return;
      const radius = avatar.shadowCaster(this._a, this._b);
      if (!(radius > 0)) return;
      // A figure far enough off is drawn lowered with the planet's curve (see
      // RemotePlayers.update). The shadow is worked in the unbent world the
      // ground's own positions are in, so it goes back up by the same amount.
      const dx = (this._a.x + this._b.x) / 2 - camera.position.x;
      const dz = (this._a.z + this._b.z) / 2 - camera.position.z;
      const lift = curvatureDrop(Math.hypot(dx, dz), shared);
      shared.uCasterA.value[count].set(this._a.x, this._a.y + lift, this._a.z, radius);
      shared.uCasterB.value[count].set(this._b.x, this._b.y + lift, this._b.z, strength);
      count++;
    };
    if (strength > 0.005) {
      if (you?.avatar && !you.dead) add(you.avatar);
      const list = this._others;
      list.length = 0;
      for (const p of others) {
        if (p?.avatar?.root?.visible && !p.dead) list.push(p);
      }
      list.sort((p, q) => (p.distance ?? Infinity) - (q.distance ?? Infinity));
      for (const p of list) add(p.avatar);
    }
    shared.uCasterCount.value = count;
  }
}
