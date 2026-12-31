import * as THREE from '../../vendor/three/three.module.js';
import { clamp, damp } from '../core/math.js';
import { settings } from '../core/settings.js';

/**
 * Camera rig: first person, third person, and the freecam.
 *
 * Yaw is a compass bearing — 0 is north, and it grows clockwise, the same
 * number the HUD, the minimap and the autopilot all use. Forward is therefore
 * (sin yaw, 0, -cos yaw), and the camera's own Y rotation has to be the
 * *negative* of it, because three.js measures its Euler the other way round.
 * Getting that backwards is what used to send you off at an angle to wherever
 * you were looking.
 *
 * The view does not roll. Turning hard in a glide used to bank the horizon,
 * which reads as the world tilting rather than you turning; it is now flat like
 * Minecraft's, and the only thing that rolls the camera is a barrel roll you
 * asked for: the Do a Barrel Roll setting (see steerBarrel), off by default.
 *
 * Roll is positive to the right: the right wing down, the same way a positive
 * roll turns you right in the controller's banked turn. three.js measures its
 * own Z the other way round — a positive Z lifts the camera's right side —
 * so everything that draws it uses the negative, the same as yaw.
 */

const PITCH_LIMIT = Math.PI / 2 - 0.02;
/**
 * How far in front of the body's axis the eyes sit, as a fraction of height.
 *
 * The chest is a box fifteen hundredths of a height deep, so its front face is
 * seven and a half hundredths forward of the spine. A sixth of a height put
 * the camera a further eight hundredths in front of *that* — outside your own
 * jacket — and the result was that looking down showed you nothing at all
 * until you were pointing almost straight at your boots, and then showed you
 * the tops of your shoulders from above. Ten hundredths is twenty centimetres
 * on a grown adult: just clear of the chest, so glancing down finds your
 * chest, then your legs, then your feet, the way it does in the mod this is
 * meant to look like.
 */
const EYE_FORWARD = 0.1;
/**
 * How fast a held roll turns you, in radians a second.
 *
 * A shade over one full revolution every two seconds at full deflection, which
 * is quick enough to feel like an aircraft and slow enough to stop halfway and
 * hold a bank.
 */
/**
 * How many points along the way out to check for ground, and how far in the
 * camera may be pulled.
 *
 * Six is enough to catch a hillside without costing anything — heightAt is a
 * lookup into a field that is already in memory. A third of the way out is
 * close, but closer than that and you are inside your own shoulders, which is
 * worse than a grazing view of a hill.
 */
const CHASE_PROBES = 6;
const CHASE_MIN_REACH = 0.34;

const ROLL_RATE = 3.4;
/**
 * Do a Barrel Roll flight, in the units the mouse already speaks.
 *
 * The mouse turns you by the radians it would have turned the view — roll for
 * left and right, pitch for up and down, at the mod's own one-to-one — so the
 * look sensitivity setting is the flight sensitivity too. The strafe keys yaw,
 * and the mod keeps yaw the weakest of the three (0.4 of the others) because a
 * rudder is the weakest control surface an aircraft has: about seventy degrees
 * a second held, which is a correction, not a turn. Turning is what a bank is
 * for.
 */
const BARREL_PITCH = 1;
const BARREL_ROLL = 1;
const BARREL_YAW_RATE = 1.2;
/**
 * The mod smooths the mouse by default, and it is most of why the flight feels
 * like an aircraft rather than a mouse: a flick becomes a quick, firm roll
 * instead of a teleport of the horizon. What the mouse asks for is handed over
 * at this rate a second, so about nine tenths of it lands in the first seventh
 * of a second and all of it arrives.
 */
const BARREL_SMOOTH = 16;
/**
 * How fast the wings come back level when you stop asking.
 *
 * Slow, so a deliberate bank stays where you put it for a second or two and you
 * are not fighting the controls to hold a turn; fast enough that letting go
 * always ends level rather than leaving you inverted.
 */
const ROLL_RECOVER = 1.6;
/** Frequency of the rocket shove, in hertz. Low enough to read as a push. */
const SHAKE_HZ = 7;
/**
 * The shortest gap between two shoves that still reads as two shoves.
 *
 * A firework lit is a shove; a key held down is a burn. They were the same
 * thing here — every ignition added to a shared amplitude that decays at rate
 * six, so pressing five times a second summed faster than it fell and parked
 * the camera at its ceiling. Measured at five presses a second with Rocket V:
 * the amplitude settled at 0.60, the cap, and stayed there for as long as the
 * key was going, which is a permanent seven-hertz wobble of fifteen
 * centimetres. That is the jitter, and Minecraft has no camera shake on a
 * firework at all.
 *
 * So a shove lands, and the ignitions inside the next half second are the same
 * burn rather than four more shoves. Presses further apart than this are
 * untouched: the amplitude has decayed to a twentieth by then, so summing and
 * taking the larger are the same number.
 */
const SHAKE_REFRACTORY_S = 0.45;
/**
 * How much narrower than the setting the view is on your feet, degrees.
 *
 * The setting is picked for flying, where wide is right. On a pavement the same
 * angle pushes everything away and shrinks it, and a street that looks small
 * makes you feel big. 78 less 7 is 71, a degree off Minecraft's own 70. A
 * sprint opens it back up to the setting, which is how a run reads as one.
 */
const FOOT_FOV_DROP = 7;
/** Off the ground for less than this is a hop, and a hop is still on foot. */
const HOP_S = 0.8;

export class CameraRig {
  constructor(camera) {
    this.camera = camera;
    this.fov = settings.get('fov');
    this.roll = 0;
    /** Mouse turn asked for and not yet handed over, radians. See steerBarrel. */
    this.pendingPitch = 0;
    this.pendingRoll = 0;
    /** Whether the last update flew Do a Barrel Roll. */
    this.barrel = false;
    /** Whether auto-travel is flying, which the game says each frame. */
    this.autopilot = false;
    this._q = new THREE.Quaternion();
    this._dq = new THREE.Quaternion();
    this._axis = new THREE.Vector3();
    this._rollEuler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._m = new THREE.Matrix4();
    this.thirdPersonDistance = 1;
    /** How far into a prone glide you are, for the eye lean. */
    this.prone = 0;
    /** How far out the chase camera is allowed this frame, 0 to 1. */
    this._reach = NaN;
    this.shake = 0;
    this.shakeTime = 0;
    /** Seconds since the last shove landed. See kick. */
    this.sinceKick = Infinity;
    /** Damped ground clamp for the chase camera. */
    this._floor = NaN;
    this.freecam = {
      active: false,
      position: new THREE.Vector3(),
      yaw: 0,
      pitch: 0,
      speed: 40,
      velocity: new THREE.Vector3(),
    };
    this._offset = new THREE.Vector3();
    this._target = new THREE.Vector3();
    this._euler = new THREE.Euler(0, 0, 0, 'YXZ');
  }

  get isFreecam() {
    return this.freecam.active;
  }

  toggleFreecam(player) {
    const cam = this.freecam;
    cam.active = !cam.active;
    if (cam.active) {
      cam.position.copy(this.camera.position);
      cam.yaw = player.yaw;
      cam.pitch = player.pitch;
      cam.velocity.set(0, 0, 0);
    }
    return cam.active;
  }

  applyLook(player, dx, dy) {
    // Mouse right turns you clockwise, which *increases* a compass bearing.
    if (this.freecam.active) {
      this.freecam.yaw += dx;
      this.freecam.pitch = clamp(this.freecam.pitch - dy, -PITCH_LIMIT, PITCH_LIMIT);
      return;
    }
    // Do a Barrel Roll: left and right is roll and up and down is pitch,
    // both about your own wings, handed over smoothly in update().
    if (this.barrelActive(player)) {
      this.pendingRoll += dx * BARREL_ROLL;
      this.pendingPitch -= dy * BARREL_PITCH;
      return;
    }
    player.yaw += dx;
    player.pitch = clamp(player.pitch - dy, -PITCH_LIMIT, PITCH_LIMIT);
  }

  /**
   * Is this Do a Barrel Roll flight, now?
   *
   * The setting, and the wings open: the mod changes elytra flight and nothing
   * else, so walking, falling, swimming and creative flight are as they were.
   * Not in a headset, where your head is the camera: rolling the world under
   * someone's real head is what makes people ill in one, so there the stick
   * banks the wings the way it always has (updateRoll) and the view stays
   * level. Not in the freecam, which is not flying anything, and not while
   * auto-travel (a cheat) is steering a level glide for you.
   */
  barrelActive(player) {
    return settings.get('barrelRoll') === true && player?.mode === 'glide'
      && !this.forceFirst && !this.freecam.active && !this.autopilot;
  }

  /** The player's whole attitude — yaw, pitch and roll — as a quaternion. */
  attitude(player, out = new THREE.Quaternion()) {
    return out.setFromEuler(this._rollEuler.set(player.pitch, -player.yaw, -this.roll, 'YXZ'));
  }

  /**
   * Turn the player about their own axes, the way Do a Barrel Roll does.
   *
   * Vanilla keeps a yaw and a pitch measured against the world, with pitch
   * stopped at straight up — so "up" on the mouse is always toward the sky,
   * however you are banked, and a loop is a wall at the top. The mod's whole
   * idea is that the controls belong to the aircraft instead: up pulls the nose
   * toward the top of your head, left and right roll you about the way you are
   * pointing, and yaw swings the nose about your own vertical. Banked ninety
   * degrees, pulling up is a hard turn. Keep pulling and you go over the top,
   * through inverted and round.
   *
   * So the orientation is built as a quaternion from the yaw, pitch and roll it
   * is stored as, the turns are applied in its own frame, and it is read back.
   * Read back in the same yaw-pitch-roll order, a loop past the vertical comes
   * out as a pitch on its way down with the yaw and roll each half a turn
   * round — the same attitude, written the only way a pitch-limited yaw can
   * write it — so the look vector, the wings and everything else that reads
   * yaw and pitch see exactly where you are pointing, and nothing downstream
   * needs to know the mod exists.
   *
   * @param {object} player  yaw, pitch, written back
   * @param {number} dPitch  radians, nose toward the top of your head
   * @param {number} dYaw    radians, nose to your right
   * @param {number} dRoll   radians, right wing down
   */
  steerBarrel(player, dPitch, dYaw, dRoll) {
    if (!dPitch && !dYaw && !dRoll) return;
    const q = this.attitude(player, this._q);
    // Each about the body's own axis: right is X, up is Y, behind is Z. A
    // compass bearing grows clockwise and three.js counts the other way, and a
    // right roll lowers the right side, which is a negative turn about Z.
    if (dPitch) q.multiply(this._dq.setFromAxisAngle(this._axis.set(1, 0, 0), dPitch));
    if (dYaw) q.multiply(this._dq.setFromAxisAngle(this._axis.set(0, 1, 0), -dYaw));
    if (dRoll) q.multiply(this._dq.setFromAxisAngle(this._axis.set(0, 0, 1), -dRoll));
    q.normalize();
    const e = this._rollEuler.setFromQuaternion(q, 'YXZ');
    player.pitch = e.x;
    player.yaw = wrapTurn(player.yaw, -e.y);
    this.roll = -e.z;
    player.roll = this.roll;
  }

  /**
   * Roll from a stick held over, which levels itself when you let go.
   *
   * This used to be all the rolling there was: the strafe keys, held while
   * gliding. It was not the mod — the mod rolls with the mouse and keeps the
   * strafe keys for yaw (see steerBarrel) — and it is now only what a VR
   * headset gets with Do a Barrel Roll on, where your head is the camera and
   * the left stick is the one thing left to bank with. Everywhere else, out of
   * the mod's flight, it is called with nothing held and `levelling` set, and
   * brings the horizon back level.
   *
   * @param {number} dt
   * @param {number} input  -1 to 1, left to right
   * @param {boolean} flying  gliding with a bank to fly
   * @param {boolean} [levelling]  come back level whatever, the quicker way
   */
  updateRoll(dt, input, flying, levelling = false) {
    if (!flying || levelling) {
      // On your feet the horizon is the horizon.
      this.roll = damp(this.roll, 0, ROLL_RECOVER * 2, dt);
      if (Math.abs(this.roll) < 0.002) this.roll = 0;
      return;
    }
    if (input !== 0) {
      this.roll += input * ROLL_RATE * dt;
      // Keep it in one turn either way so the number stays readable and the
      // recovery below always takes the short way round.
      const turn = Math.PI * 2;
      if (this.roll > Math.PI) this.roll -= turn;
      else if (this.roll < -Math.PI) this.roll += turn;
      return;
    }
    this.roll = damp(this.roll, 0, ROLL_RECOVER, dt);
    if (Math.abs(this.roll) < 0.002) this.roll = 0;
  }

  /**
   * Degrees to take off the field of view for being on foot. See FOOT_FOV_DROP.
   *
   * A hop does not count as leaving the ground, or every jump would pump the
   * view out and back. Wings, water, creative flight and a real fall do.
   */
  footDrop(player) {
    if (this.freecam.active || player.swimming || player.mode === 'glide' || player.mode === 'fly') return 0;
    if (!player.onGround && !(player.airborneSeconds < HOP_S)) return 0;
    return player.sprinting && settings.get('speedFovKick') ? 0 : FOOT_FOV_DROP;
  }

  /**
   * The view the camera takes: the setting's, or first person whatever it
   * says while a VR headset is on (camera/vr.js) - your head is your eye.
   */
  get perspective() {
    return this.forceFirst ? 'first' : settings.get('perspective');
  }

  /** Where your eye is, as the camera last put it: the headset's origin in VR. */
  get eye() {
    return this._target;
  }

  adjustFreecamSpeed(delta) {
    this.freecam.speed = clamp(this.freecam.speed * (delta > 0 ? 0.8 : 1.25), 1, 20000);
    return this.freecam.speed;
  }

  updateFreecam(dt, input, groundHeight) {
    const cam = this.freecam;
    const forward = (input.forward ? 1 : 0) - (input.back ? 1 : 0);
    const strafe = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    const lift = (input.jump ? 1 : 0) - (input.crouch ? 1 : 0);
    const boost = input.sprint ? 4 : 1;

    const sin = Math.sin(cam.yaw);
    const cos = Math.cos(cam.yaw);
    const cosPitch = Math.cos(cam.pitch);
    const target = new THREE.Vector3(
      (sin * cosPitch * forward + cos * strafe) * cam.speed * boost,
      (Math.sin(cam.pitch) * forward + lift) * cam.speed * boost,
      (-cos * cosPitch * forward + sin * strafe) * cam.speed * boost,
    );

    cam.velocity.x = damp(cam.velocity.x, target.x, 9, dt);
    cam.velocity.y = damp(cam.velocity.y, target.y, 9, dt);
    cam.velocity.z = damp(cam.velocity.z, target.z, 9, dt);
    cam.position.addScaledVector(cam.velocity, dt);
    // Do not let the freecam bury itself in the ground.
    cam.position.y = Math.max(cam.position.y, groundHeight + 0.5);
  }

  update(player, dt, terrain, input) {
    const camera = this.camera;
    // The strafe keys, or a stick as far as it is pushed (camera/gamepad.js).
    const lateral = !input ? 0
      : Number.isFinite(input.axisX) && input.axisX ? clamp(input.axisX, -1, 1)
        : (input.right ? 1 : 0) - (input.left ? 1 : 0);
    this.barrel = this.barrelActive(player);
    if (this.barrel) {
      // Do a Barrel Roll: the mouse turn arrives smoothly, the strafe keys yaw,
      // and a bank stays where you put it — an aircraft does not level its own
      // wings. See steerBarrel.
      const take = 1 - Math.exp(-BARREL_SMOOTH * dt);
      const dPitch = this.pendingPitch * take;
      const dRoll = this.pendingRoll * take;
      this.pendingPitch -= dPitch;
      this.pendingRoll -= dRoll;
      this.steerBarrel(player, dPitch, lateral * BARREL_YAW_RATE * dt, dRoll);
    } else {
      this.pendingPitch = 0;
      this.pendingRoll = 0;
      // Out of the wings — landed, stowed, in the water — the horizon comes
      // back level, the short way round, and the pitch back inside the limit
      // ordinary looking keeps. In a headset with the setting on, the stick
      // banks the wings as it always has; otherwise nothing rolls at all,
      // which is Minecraft's own elytra.
      const headsetBank = settings.get('barrelRoll') === true && this.forceFirst;
      this.updateRoll(dt, headsetBank ? lateral : 0, headsetBank && player.mode === 'glide', !headsetBank);
      if (Math.abs(player.pitch) > PITCH_LIMIT) player.pitch = clamp(player.pitch, -PITCH_LIMIT, PITCH_LIMIT);
    }
    // How fast you are actually going, and nothing else.
    //
    // There used to be a flat six degrees on top while speed mode was running,
    // because `horizontalSpeed` was the bare velocity and did not know about
    // it. It does now — it is the speed you travel at, multiplier included — so
    // the bonus counted the same boost twice and the view lurched wider than
    // the speed justified.
    const speedKick = settings.get('speedFovKick')
      ? clamp(player.horizontalSpeed / 90, 0, 1) * 16
      : 0;
    const targetFov = (this.freecam.active ? settings.get('freecamFov') : settings.get('fov'))
      + speedKick - this.footDrop(player);
    // Opens quickly and closes slowly.
    //
    // One rate for both meant the view took about six tenths of a second to
    // widen — and a rocket has already done most of its work by then: lit from
    // 8 m/s, a Rocket I puts you at 20.8 by the first tick and 30.4 by the
    // third. The acceleration was over before the camera acknowledged it, which
    // is why it read as no kick at all rather than as a fast one.
    //
    // Asymmetric is also just how it should feel: speed arriving is a shove,
    // and speed bleeding away is a drift.
    const opening = targetFov > this.fov;
    this.fov = damp(this.fov, targetFov, opening ? 14 : 4, dt);
    if (Math.abs(camera.fov - this.fov) > 0.01) {
      camera.fov = this.fov;
      camera.updateProjectionMatrix();
    }

    if (this.freecam.active) {
      camera.position.copy(this.freecam.position);
      this._euler.set(this.freecam.pitch, -this.freecam.yaw, 0, 'YXZ');
      camera.quaternion.setFromEuler(this._euler);
      return;
    }

    const eye = player.eyeHeight;
    // The drawn position, not the physics one — see Player.renderPosition.
    const at = player.renderPosition;
    this._target.set(at.x, at.y + eye, at.z);

    // Your eyes are in your face, not on your spine.
    //
    // Sitting the first-person camera on the body's own axis puts the chest
    // directly beneath it, so looking down is a wall of jacket rather than a
    // view of yourself — which is why the body used to be cut in half to get
    // out of the way. Moving the camera forward to where a face is instead
    // keeps the whole body and still leaves the chest a comfortable distance
    // below and behind. Horizontal only, and along the compass heading rather
    // than the look vector, so pitching down does not walk the camera through
    // your own ribs.
    //
    // And only while you are standing in it. The lean exists because your
    // chest sits directly under your eye when you are upright; face down in a
    // glide your chest is behind you instead, so it buys nothing there — and
    // it costs eighteen centimetres of the thirty-six an arm can reach in
    // front of the camera at all, which is what left a first-person glide with
    // no hands, no arms and no firework anywhere on the screen. Damped rather
    // than switched, so opening the wings does not jog the view.
    this.prone = damp(this.prone, player.elytraDeployed && !player.onGround ? 1 : 0, 6, dt);
    // Not in a headset: there the head turns the bearing every frame, and an
    // eye pushed forward along it swung round the body as the head turned -
    // eighteen centimetres either way, on top of the neck's own swing, which
    // the headset already gives. Movement you did not make is what makes
    // people ill in one.
    if (this.perspective === 'first' && !this.forceFirst) {
      const lean = player.height * EYE_FORWARD * (1 - this.prone);
      this._target.x += Math.sin(player.yaw) * lean;
      this._target.z += -Math.cos(player.yaw) * lean;
    }

    const perspective = this.perspective;
    if (perspective === 'third' || perspective === 'second') {
      // Second person is the same rig turned around: the camera sits in front
      // of you looking back, so you fly toward it and can see your own face.
      const behind = perspective === 'third' ? 1 : -1;
      // Minecraft's chase camera sits four blocks off a 1.8 m player, which
      // puts the figure at roughly a third of the frame height. Ours was at
      // 3.4 heights and put it at a sixth — far enough that you were watching
      // a distant doll rather than steering yourself.
      const distance = 2.6 * player.height;
      const cosPitch = Math.cos(player.pitch);
      if (this.barrel) {
        // Flying the mod, "behind and a little above" is yours rather than the
        // world's: rolled over, the camera stays over your back, so the
        // horizon turns and you stay put in the frame, the way it is drawn in
        // first person.
        this.attitude(player, this._q);
        this._offset.set(0, 0.28 * behind, behind).applyQuaternion(this._q);
      } else {
        this._offset.set(
          -Math.sin(player.yaw) * cosPitch * behind,
          (-Math.sin(player.pitch) + 0.28) * behind,
          Math.cos(player.yaw) * cosPitch * behind,
        );
      }
      this._offset.normalize().multiplyScalar(distance);

      // Come in closer when the hill is in the way, rather than climbing it.
      //
      // The camera used to be pushed straight up out of any ground it landed
      // in. On flat country that is right and invisible. On a slope it is
      // neither: standing on a hillside puts the camera a couple of metres
      // back and, once raised, about sixty centimetres above the slope looking
      // straight along it — and a photograph seen at a grazing angle is
      // stretched to hundreds of texels a pixel. That is the smeared dark band
      // across half the frame whenever you stand on anything steep, and no
      // amount of filtering fixes it because the geometry is what is wrong.
      //
      // So the line from you to where the camera wants to be is walked, and it
      // stops short of whatever gets in the way. Which is what a chase camera
      // in anything else does: it comes closer, it does not climb the scenery.
      let reach = 1;
      // On a scanned street below the height field, that field is not ground.
      // And where snow lies on it, the snow is.
      const under = (player.floorDrop ?? 0) - (player.snowLaid ?? 0);
      if (terrain) {
        const clearance = player.height * 0.35;
        for (let step = 1; step <= CHASE_PROBES; step += 1) {
          const t = step / CHASE_PROBES;
          const ground = terrain.heightAt(
            this._target.x + this._offset.x * t,
            this._target.z + this._offset.z * t,
          ) - under;
          if (this._target.y + this._offset.y * t < ground + clearance) {
            reach = (step - 1) / CHASE_PROBES;
            break;
          }
        }
      }
      // Never all the way in: inside your own head is worse than a grazing
      // hillside. Damped for the same reason the floor was — heightAt steps as
      // the terrain LOD swaps under it, and a raw value turns every step into
      // a jolt.
      reach = Math.max(CHASE_MIN_REACH, reach);
      this._reach = Number.isFinite(this._reach) ? damp(this._reach, reach, 8, dt) : reach;
      const desired = this._target.clone().addScaledVector(this._offset, this._reach);
      // And a floor underneath all of it, for the case the probe cannot see:
      // ground that rose after the camera was already there.
      const floor = terrain ? terrain.heightAt(desired.x, desired.z) - under + player.height * 0.35 : -Infinity;
      this._floor = Number.isFinite(this._floor) ? damp(this._floor, floor, 6, dt) : floor;
      desired.y = Math.max(desired.y, this._floor);
      // Tight enough that the view is where you pointed it, not trailing it —
      // and tighter the faster you go. A fixed rate lags a fast-moving target
      // and then catches up, and lag-then-catch-up at eighty metres a second
      // is exactly the third-person jitter: the figure swims about in the
      // frame instead of sitting in it. At speed the camera is rigid.
      const chase = 24 + clamp(player.horizontalSpeed, 0, 90) * 0.9;
      camera.position.lerpVectors(camera.position, desired, 1 - Math.exp(-chase * dt));
      if (this.barrel) {
        // Looking at you with your own up, not the sky's, so it never flips
        // over as you pass the vertical in a loop.
        this.attitude(player, this._q);
        this._axis.set(0, 1, 0).applyQuaternion(this._q);
        this._m.lookAt(camera.position, this._target, this._axis);
        camera.quaternion.setFromRotationMatrix(this._m);
      } else {
        camera.lookAt(this._target);
        if (this.roll) camera.rotateZ(-this.roll);
      }
    } else {
      camera.position.copy(this._target);
      this._euler.set(player.pitch, -player.yaw, -this.roll, 'YXZ');
      camera.quaternion.setFromEuler(this._euler);
    }

    // The rocket kick used to be a fresh random offset every frame, which is
    // the definition of jitter — and third person compounded it, because the
    // camera is also chasing a lerp target that the shake keeps moving. It is
    // now a smooth decaying oscillation: continuous frame to frame, so it
    // reads as a shove rather than a glitch.
    this.sinceKick += dt;
    if (this.shake > 0.001) {
      this.shakeTime += dt;
      // The chase camera is already easing toward a moving target, so a shove
      // applied on top of that reads as twice the disturbance it does from
      // inside your own head. Third and second person get a third of it.
      const amount = this.shake * (perspective === 'first' ? 1 : 0.34);
      const t = this.shakeTime * SHAKE_HZ * Math.PI * 2;
      camera.position.x += Math.sin(t * 1.0) * amount * 0.5;
      camera.position.y += Math.sin(t * 1.7 + 1.1) * amount * 0.5;
      camera.position.z += Math.sin(t * 1.3 + 2.3) * amount * 0.5;
      this.shake = damp(this.shake, 0, 6, dt);
    }
  }

  kick(amount) {
    // One shove per ignition, and a held key is one burn rather than a string
    // of them. See SHAKE_REFRACTORY_S.
    if (this.sinceKick < SHAKE_REFRACTORY_S) return;
    this.sinceKick = 0;
    // The larger of the two rather than their sum: past the refractory gap the
    // old shove has decayed to a twentieth, so this is the same number for
    // presses a person makes, and it cannot accumulate for ones they do not.
    this.shake = Math.min(0.6, Math.max(this.shake, amount));
  }
}

/**
 * The bearing `to` written as close to `from` as it can be, a whole number of
 * turns away: a loop reads its yaw back inside one turn, and a yaw that jumps
 * from 359 degrees to minus one is a spin everywhere something eases toward it.
 */
function wrapTurn(from, to) {
  const turn = Math.PI * 2;
  return to + Math.round((from - to) / turn) * turn;
}
