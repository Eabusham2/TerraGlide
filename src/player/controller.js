import * as THREE from '../../vendor/three/three.module.js';
import { cheats } from '../core/cheats.js';
import { clamp, damp } from '../core/math.js';
import { FixedStep, catchUpSteps } from '../core/perf.js';
import { settings } from '../core/settings.js';
import { ON_EARTH, aeroFactor, gravityRatio, terminalSpeed } from '../geo/bodies.js';
import { TICK, stepGlide, stepRocket } from './elytra.js';
import { SPRINT_MPS, WALK_MPS } from './player.js';

/**
 * Movement, collision and the two flight modes.
 *
 * Physics run on a fixed 20 Hz clock so the elytra constants behave the same on
 * a 30 Hz laptop and a 240 Hz monitor. Speed mode multiplies displacement rather
 * than forces, so a 2x burst covers twice the ground without making the aircraft
 * handle like a different machine.
 */

const GRAVITY = 32; // metres / second^2, Minecraft-flavoured rather than 9.81
/**
 * Sneaking, as Minecraft has it: three tenths of a walk. It was 1.30 m/s
 * against a walk of 4.32, and left there it would have been a walk.
 */
const CROUCH_SPEED = WALK_MPS * 0.3;
/** 0.42 blocks per tick off the ground, which clears a block and a quarter. */
const JUMP_SPEED = 8.4;
/**
 * Minecraft's vertical drag: velocity is multiplied by 0.98 every tick after
 * gravity, which is what stops a fall accelerating forever and puts terminal
 * velocity at 3.92 blocks a tick — 78.4 m/s. Without it a long drop reached
 * speeds nothing in the game could survive or render, and the ground arrived
 * as a single frame.
 */
const FALL_DRAG_PER_TICK = 0.98;
const GROUND_ACCEL = 14;
const AIR_ACCEL = 2.4;
const SWIM_SPEED = 2.4;
const SWIM_SINK = 0.9;
const SWIM_RISE = 3.2;
const WATER_DRAG = 5.5;
/**
 * How soon after one jump press the next one may touch the wings.
 *
 * Only there to keep a single press from doing both jobs. The press that
 * launches you off the ground is spent on the jump; a hundredth of a second
 * later the feet have left the floor, and without this the *same* press would
 * come back round as an airborne press and open the wings from standing. Short
 * enough that a deliberate second tap is never swallowed.
 */
const WING_LOCKOUT_S = 0.12;
/** How long a jump press waits for a tick that finds you on the ground. */
const JUMP_BUFFER_S = 0.16;
/**
 * Further than a tick could possibly move you, so a gap this big means the
 * ground moved rather than you did — a teleport or a frame rebase. Terminal
 * velocity is 78 m/s and a tick is a twentieth of a second, so four metres is
 * the real ceiling; this leaves room for speed mode and every cheat at once.
 */
/**
 * How hard a fully banked wing turns you, radians a second.
 *
 * A quarter-turn every couple of seconds on its side, which is a wide, readable
 * arc rather than a pivot.
 */
const BANK_TURN = 0.8;
/**
 * How much of a fall past terminal — what a rocket left behind — survives each
 * tick once the rocket is out: about a second to come back to terminal.
 */
const TERMINAL_EASE = 0.85;
const RESYNC_M = 200;
/** How far a hole in the scanned street is bridged at the height of its edge, metres. */
const SCAN_CRACK_M = 2;
/** How far the feet can be lifted per second when walking up a slope. */
const STEP_SMOOTHING = 12;
/** Creative flight, metres per second, cruise and sprint. */
const FLY_SPEED = 18;
const FLY_SPRINT = 46;

/**
 * Which way the controls push, forward and to the right, and how hard from 0
 * to 1: a key is all or nothing, a controller's stick (`axisX`/`axisY`, see
 * camera/gamepad.js) as far as it is pushed.
 */
export function moveAxes(input) {
  if (Number.isFinite(input.axisX) || Number.isFinite(input.axisY)) {
    const strafe = Number.isFinite(input.axisX) ? input.axisX : 0;
    const forward = Number.isFinite(input.axisY) ? input.axisY : 0;
    const push = Math.min(1, Math.hypot(forward, strafe));
    if (push > 0) return [forward, strafe, push];
  }
  const forward = (input.forward ? 1 : 0) - (input.back ? 1 : 0);
  const strafe = (input.right ? 1 : 0) - (input.left ? 1 : 0);
  return [forward, strafe, 1];
}

export class PlayerController {
  constructor({ player, terrain, buildings }) {
    this.player = player;
    this.terrain = terrain;
    this.buildings = buildings;
    /**
     * The scanned city, when there is one, so you can stand on it and not walk
     * through it. Set by the game when photorealistic 3D loads, and cleared
     * when it is switched off — it is an optional dependency fetched on demand,
     * so it cannot be a constructor argument. See world/tiles3d.js.
     */
    this.scanned = null;
    /**
     * What is lying on the ground, when something is: you stand on it, or as
     * far down in it as you have sunk. Set by the game. See world/snow.js.
     */
    this.snow = null;
    /** How high the ground under you is without it, and how far above that the floor is. */
    this.bareGround = 0;
    this.snowLift = 0;
    /** Whether the floor is ground that can have any on it: not a roof, and not the scan's streets. */
    this.onSnow = false;
    /**
     * The world's gravity and air, as fractions of Earth's — one and one on
     * Earth, where every number below is Minecraft's own. The world is fixed
     * for the life of the page (see core/boot.js), so this never changes.
     */
    this.env = Object.freeze({
      gravity: gravityRatio(),
      air: aeroFactor(),
      // The glide's own speed stops at terminal; see stepGlide.
      glideLimit: ON_EARTH ? Infinity : terminalSpeed(),
    });
    /**
     * The fastest a fall gets in this world's air; see terminalSpeed. Earth's
     * comes out of the flight model by itself, at Minecraft's 78.4, so it is
     * only enforced elsewhere — in thin air, where drag in proportion to
     * speed is far too weak, and never in a vacuum.
     */
    this.terminal = ON_EARTH ? Infinity : terminalSpeed();
    this.fixed = new FixedStep(TICK);
    this.look = new THREE.Vector3();
    this.tmp = new THREE.Vector3();
    /** Where the player was at the start of the most recent physics tick. */
    this.prevPosition = new THREE.Vector3();
    this.lastGroundContact = 0;
    this.landedThisFrame = false;
    /** Jump-key bookkeeping, read at frame rate rather than tick rate. */
    this.clock = 0;
    this.jumpHeld = false;
    this.jumpQueued = false;
    this.jumpQueuedAt = -Infinity;
    this.lastJumpTap = -Infinity;
    /**
     * The last floor height that came from data rather than from a guess.
     *
     * Held so that flying into a square whose elevation has not arrived does
     * not drop the floor to sea level under you. See groundHeightAt.
     */
    this.lastKnownFloor = NaN;
    /** The last scanned street stood on, for the cracks in it. See groundHeightAt. */
    this.scanFloor = { x: NaN, y: NaN, z: NaN };
    /** Whether the floor last answered with was the scan's. */
    this.onScan = false;
  }

  /**
   * @param {number} dt seconds
   * @param {object} input {forward, back, left, right, jump, sprint, crouch}
   */
  update(dt, input) {
    const player = this.player;
    this.landedThisFrame = false;
    player.tickTimers(dt);

    // Jump is read here, once a frame, and not inside the fixed step. Physics
    // run at 20 Hz, so on a 60 Hz screen only one frame in three carries a
    // tick: an edge detected in there misses any press shorter than about
    // fifty milliseconds, and a *double* tap has to get two edges past the
    // same sieve. That is why tapping twice sometimes did nothing at all.
    this.readJumpEdges(dt, input);

    // A stretched clock needs proportionally more catch-up ticks per frame, or
    // the substep cap quietly swallows the extra speed on a slow machine.
    //
    // Sized from the same ceiling the frame clock clamps to, rather than from
    // a number of its own. It was five ticks — a quarter of a second — while
    // the frame clock allowed a second and a half, so below four frames a
    // second the game threw the difference away and ran in slow motion: at two
    // frames a second gravity was doing exactly half its job. See MAX_FRAME_S.
    this.fixed.maxSteps = catchUpSteps(TICK, cheats.gameSpeed);
    this.fixed.run(dt, (step) => this.tick(step, input));

    // Draw somewhere between the last two ticks rather than on the last one.
    // A tick moves you at most a few metres, so anything further apart than
    // that is a teleport or a rebase rather than motion, and is not something
    // to interpolate across.
    if (this.prevPosition.distanceToSquared(player.position) > RESYNC_M * RESYNC_M) {
      player.snapRender();
    } else {
      player.renderPosition.lerpVectors(
        this.prevPosition,
        player.position,
        clamp(this.fixed.alpha, 0, 1),
      );
    }

    player.syncGeo();
    player.groundHeight = this.groundHeightAt(player.position.x, player.position.z, player.position.y);
    player.floorDrop = this.onScan
      ? Math.max(0, this.terrain.heightAt(player.position.x, player.position.z) - player.groundHeight)
      : 0;
    this.readGroundSlope(player);
    // Under water the useful floor is the sea bed, not the surface above you.
    if (player.swimming) {
      player.groundHeight = Math.min(
        player.groundHeight,
        this.terrain.bedAt(player.position.x, player.position.z),
      );
    }
  }

  /**
   * How steep the ground is along the way you are facing.
   *
   * Measured over a couple of metres either side of you rather than from a
   * surface normal, because the mesh normal is per-vertex and a person is
   * longer than a vertex: what you want is the grade a walker feels, not the
   * tilt of the polygon under one boot.
   */
  readGroundSlope(player) {
    if (!player.onGround) {
      player.groundSlope = damp(player.groundSlope, 0, 6, 1 / 60);
      player.groundBank = damp(player.groundBank, 0, 6, 1 / 60);
      return;
    }
    const reach = Math.max(1, player.height * 0.8);
    const fx = Math.sin(player.yaw) * reach;
    const fz = -Math.cos(player.yaw) * reach;
    const ahead = this.terrain.heightAt(player.position.x + fx, player.position.z + fz);
    const behind = this.terrain.heightAt(player.position.x - fx, player.position.z - fz);
    const target = clamp(Math.atan2(ahead - behind, reach * 2), -0.7, 0.7);
    player.groundSlope = damp(player.groundSlope, target, 8, 1 / 60);

    // And the grade *across* you, which is the other half of standing on a
    // hillside and the half that was missing.
    //
    // Only the fore-and-aft grade was measured, so walking along a contour —
    // which is what anyone does on a steep slope, because it is the only way
    // up one — read as flat: the figure stood bolt upright out of the hill
    // with one boot in the air and the other buried. A person standing across
    // a slope tilts, and one foot is higher than the other. Same fraction as
    // the lean, for the same reason: a walker takes up some of the grade in
    // their ankles rather than all of it in their spine.
    const rx = Math.cos(player.yaw) * reach;
    const rz = Math.sin(player.yaw) * reach;
    const right = this.terrain.heightAt(player.position.x + rx, player.position.z + rz);
    const left = this.terrain.heightAt(player.position.x - rx, player.position.z - rz);
    const bank = clamp(Math.atan2(right - left, reach * 2), -0.7, 0.7);
    player.groundBank = damp(player.groundBank, bank, 8, 1 / 60);
  }

  tick(step, input) {
    const player = this.player;
    this.prevPosition.copy(player.position);
    const scale = player.scale;
    player.lookVector(this.look);

    const flying = cheats.fly;
    const gliding = !flying && player.elytraDeployed && !player.onGround;
    player.mode = flying ? 'fly' : gliding ? 'glide' : player.onGround ? 'walk' : 'fall';

    // Only tickGround can say otherwise.
    player.sprinting = false;
    if (flying) this.tickFly(step, input, scale);
    else if (gliding) this.tickGlide(step, input);
    else this.tickGround(step, input, scale);
    this.holdTerminal(player);

    // Speed mode stretches distance covered, not the handling model.
    const multiplier = player.speedMultiplier;
    player.position.x += player.velocity.x * step * multiplier;
    player.position.y += player.velocity.y * step * multiplier;
    player.position.z += player.velocity.z * step * multiplier;
    player.distanceTravelled += player.velocity.length() * step * multiplier;
    // How far this tick's gravity dropped the feet. The ground resolve needs
    // it to tell a step in the terrain apart from its own settling; see the
    // note there.
    this.fallThisTick = Math.max(0, -player.velocity.y * step * multiplier);

    this.resolveCollisions(step, input);
  }

  /**
   * No faster than terminal, falling — but only falling. A rocket aimed down
   * through Titan's air goes where it is aimed; when it burns out, the air
   * takes the extra back over a second or so rather than in one tick, as
   * thick air would. Earth's terminal is infinite here: its own drag does it.
   */
  holdTerminal(player) {
    const v = player.velocity;
    if (!(v.y < -this.terminal)) {
      this.overTerminal = 0;
      return;
    }
    if (player.rocketTicksLeft > 0) {
      this.overTerminal = -v.y - this.terminal;
      return;
    }
    const allowed = (this.overTerminal ?? 0) * TERMINAL_EASE;
    if (v.y < -(this.terminal + allowed)) v.y = -(this.terminal + allowed);
    this.overTerminal = -v.y - this.terminal;
  }

  tickGlide(step, input) {
    const player = this.player;

    // One push per firework still burning, not one for the last one lit. See
    // Player.burnRockets — this is what makes spamming them worth anything.
    player.burnRockets((power, spent, steer) => {
      stepRocket(player.velocity, this.look, power, spent, steer);
    });

    // One set of wings. See src/player/elytra.js.
    stepGlide(player.velocity, this.look, player.pitch, this.env);
    // And a firework still burning beats the air, up to the speed it was lit
    // at. See rocketHoldPush.
    const speed = player.velocity.length();
    const short = (player.rocketHoldSpeed ?? 0) - speed;
    if (short > 0 && speed > 1e-6) {
      player.velocity.multiplyScalar((speed + Math.min(short, player.rocketHold ?? 0)) / speed);
    }
    player.airborneSeconds += step;

    // A banked wing turns you, which is the whole reason to roll one.
    //
    // Lift acts along the wing's own up, so tipping it over points part of that
    // lift sideways and the flight path curves — that is what an aircraft does,
    // and it is what the mod this is copied from does. Without it a roll is a
    // camera trick: the horizon tilts and you carry on in a straight line.
    //
    // Scaled by how fast you are going, because a wing with no air over it
    // turns nothing, and capped so a full inversion does not spin you.
    if (player.roll) {
      // And by the air, which on Earth is one: in a vacuum a banked wing has
      // nothing to lean on and turns nothing.
      const bite = Math.min(1, player.horizontalSpeed / 28) * Math.min(1, this.env.air);
      const swing = Math.sin(player.roll) * BANK_TURN * bite * step;
      player.yaw += swing;
      /*
        And the velocity comes round with it. This is the whole of the turn.

        It used to move `yaw` alone — where you are *looking* — and leave the
        momentum pointing wherever it already pointed. A banked wing does not
        turn your head, it curves your flight path; turning only the head means
        you end up looking one way and travelling another, which is a slip, not
        a turn. Driving the real tickGlide through two seconds of a 0.6 rad
        bank at 40 m/s, and measuring the angle between the look vector and the
        velocity:

                        before            after
          t=0.4          7.8 deg          2.9 deg
          t=0.8         11.0              4.0
          t=1.2         12.2              4.5
          t=1.6         12.8              4.7
          t=2.0         13.0              4.8
          speed      40.0 -> 33.5      40.0 -> 35.2

        Thirteen degrees of permanent slip, and the speed goes with it: the
        glide is computing lift and drag for a wing that is not pointing along
        the airflow. What is left afterwards is the glider's own sink angle,
        which is not slip at all — a wing in a steady glide always meets the
        air slightly nose-up, and 4.8 degrees is that, settling rather than
        growing.

        It compounded with the firework, too. A rocket lit while looking far
        enough off your line of travel used to brake you hard, and a turn was
        what put you at that angle — so banking and then lighting one hit both
        faults at once, which is "turning breaks".

        A pure rotation about the vertical, so it redirects and never adds:
        lift turns a flight path, it does not do work on it. The vertical
        component is left alone because a yaw turn is horizontal.
      */
      const cos = Math.cos(swing);
      const sin = Math.sin(swing);
      const vx = player.velocity.x;
      const vz = player.velocity.z;
      player.velocity.x = vx * cos - vz * sin;
      player.velocity.z = vx * sin + vz * cos;
    }

    // Crouch pulls the nose down a touch — handy for shedding altitude.
    if (input.crouch) player.velocity.y -= 4 * step;
  }

  /**
   * Creative flight (a cheat). No gravity, no wings: you move along your look
   * vector, jump and crouch trade height, and sprint makes it a cruise missile.
   */
  tickFly(step, input, scale) {
    const player = this.player;
    const strideScale = Math.pow(scale, 0.75);
    const speed = (input.sprint ? FLY_SPRINT : FLY_SPEED) * strideScale;

    const [forward, strafe, push] = moveAxes(input);
    const sin = Math.sin(player.yaw);
    const cos = Math.cos(player.yaw);

    let tx = this.look.x * forward + cos * strafe;
    let ty = this.look.y * forward;
    let tz = this.look.z * forward + sin * strafe;
    const length = Math.hypot(tx, ty, tz);
    if (length > 0) {
      tx = (tx / length) * speed * push;
      ty = (ty / length) * speed * push;
      tz = (tz / length) * speed * push;
    }
    if (input.jump) ty += speed * 0.7;
    if (input.crouch) ty -= speed * 0.7;

    player.velocity.x = damp(player.velocity.x, tx, 9, step);
    player.velocity.y = damp(player.velocity.y, ty, 9, step);
    player.velocity.z = damp(player.velocity.z, tz, 9, step);

    player.airborneSeconds = 0;
    player.stopRockets();
  }

  tickGround(step, input, scale) {
    const player = this.player;
    const strideScale = Math.pow(scale, 0.75);
    const swimming = player.swimming;

    let speed = swimming ? SWIM_SPEED : WALK_MPS;
    if (!swimming && input.sprint) speed = SPRINT_MPS;
    if (!swimming && input.crouch) speed = CROUCH_SPEED;
    if (swimming && input.sprint) speed = SWIM_SPEED * 1.7;
    speed *= strideScale;

    const [forward, strafe, push] = moveAxes(input);
    player.sprinting = Boolean(input.sprint) && !input.crouch && !swimming
      && (forward !== 0 || strafe !== 0);
    let targetX = 0;
    let targetZ = 0;
    if (forward !== 0 || strafe !== 0) {
      // A whole push, or as much of one as a controller's stick gives.
      const length = Math.hypot(forward, strafe) / push;
      const sin = Math.sin(player.yaw);
      const cos = Math.cos(player.yaw);
      const fx = (sin * forward) / length;
      const fz = (-cos * forward) / length;
      const sx = (cos * strafe) / length;
      const sz = (sin * strafe) / length;
      targetX = (fx + sx) * speed;
      targetZ = (fz + sz) * speed;
    }

    const accel = swimming ? WATER_DRAG : player.onGround ? GROUND_ACCEL : AIR_ACCEL;
    player.velocity.x = damp(player.velocity.x, targetX, accel, step);
    player.velocity.z = damp(player.velocity.z, targetZ, accel, step);

    if (swimming) {
      // Treading water: rise on jump, sink on crouch, otherwise float.
      const target = input.jump
        ? SWIM_RISE * strideScale
        : input.crouch
          ? -SWIM_RISE * strideScale
          : -SWIM_SINK;
      player.velocity.y = damp(player.velocity.y, target, WATER_DRAG, step);
    } else {
      player.velocity.y -= GRAVITY * this.env.gravity * step;
      // Drag on the fall, so terminal velocity exists. Raised to the power of
      // the step so it is the same 0.98 a tick whatever the frame rate. In
      // thinner air there is less of it, and in a vacuum none: on the Moon
      // you fall until you land.
      player.velocity.y *= Math.pow(1 - (1 - FALL_DRAG_PER_TICK) * this.env.air, step / TICK);
      if (player.onGround && (input.jump || this.jumpQueued)) {
        player.velocity.y = JUMP_SPEED * Math.sqrt(scale);
        player.onGround = false;
        this.jumpQueued = false;
      }
    }

    if (player.onGround) {
      player.airborneSeconds = 0;
      player.stopRockets();
    } else {
      player.airborneSeconds += step;
    }
  }

  /**
   * The jump key's edges: buffer one press for the next ground tick, and let a
   * press made in the air open the wings — or close them again.
   *
   * This is Minecraft's own rule, and it is worth spelling out because the
   * obvious reading of "double jump" is the wrong one. Pressing jump on the
   * ground jumps; pressing it *again while off the ground* opens the wings.
   * Two presses in total, which is what a double jump is — not two presses
   * after you are already airborne, which is four presses from standing and is
   * why the wings would not come out.
   *
   * Holding the key does nothing on its own: only the press edge counts, and
   * an ordinary jump ends with the key still held, so the wings never snap out
   * unasked. Pressing it once more in a glide stows them.
   */
  readJumpEdges(dt, input) {
    const player = this.player;
    this.clock += dt;
    if (this.jumpQueued && this.clock - this.jumpQueuedAt > JUMP_BUFFER_S) this.jumpQueued = false;

    const edge = !!input.jump && !this.jumpHeld;
    this.jumpHeld = !!input.jump;
    // The input layer counts presses, so a frame slow enough to hold two taps
    // reports two rather than one. Falling back to the edge keeps this working
    // for anything that feeds the controller a plain snapshot — the autopilot,
    // the touch pad, and the tests.
    const presses = Math.max(edge ? 1 : 0, input.jumpPresses ?? 0);

    for (let i = 0; i < presses; i++) {
      if (cheats.fly) {
        // While the fly cheat is on, jump is the ascend key and nothing else.
        //
        // Without this it was also the wings key, because the branch below only
        // asks whether you are off the ground and flying always is: one press
        // of ascend deployed the elytra behind your back. You could not see it
        // — the fly tick draws and moves you the same either way — but it made
        // rockets lightable in a mode that has no use for them, and the moment
        // you turned the cheat off you were gliding instead of falling, from
        // wherever you happened to be.
        this.lastJumpTap = this.clock;
        continue;
      }
      if (!player.onGround) {
        // A press made in the air is about the wings, never about jumping.
        // Guard the frame you leave the ground on: the buffered jump has not
        // been spent yet, and toggling on the same press that launched you
        // would open the wings from standing.
        if (this.clock - this.lastJumpTap < WING_LOCKOUT_S) continue;
        // Opens the wings, and a press while gliding stows them again, so
        // Space alone takes you into a glide and out of one.
        player.toggleElytra(!player.elytraDeployed);
        this.lastJumpTap = this.clock;
        continue;
      }
      this.lastJumpTap = this.clock;
      // Held for the next tick that finds you on the ground, so a tap made
      // between ticks — or a fraction of a second before you land — still
      // jumps.
      this.jumpQueued = true;
      this.jumpQueuedAt = this.clock;
    }
  }

  resolveCollisions(step, input) {
    const player = this.player;
    const radius = player.radius;
    const height = player.height;
    const stepUp = Math.max(0.35, height * 0.3);


    if (cheats.noclip) {
      // Nothing stops you: no walls, no floor, not even the sea.
      player.groundHeight = this.terrain.heightAt(player.position.x, player.position.z);
      player.onGround = false;
      player.swimming = false;
      return;
    }

    const colliders = this.buildings
      ? this.buildings.collidersNear(player.position.x, player.position.z, radius + 1.5)
      : [];

    // Walls: push the capsule out of any segment it has entered.
    for (const collider of colliders) {
      const feet = player.position.y;
      const head = feet + height;
      if (head < collider.base || feet > collider.top) continue;

      for (const seg of collider.segments) {
        const closest = closestPointOnSegment(
          player.position.x,
          player.position.z,
          seg[0],
          seg[1],
          seg[2],
          seg[3],
        );
        const dx = player.position.x - closest.x;
        const dz = player.position.z - closest.z;
        const distance = Math.hypot(dx, dz);
        if (distance >= radius || distance === 0) continue;
        // Do not push through a wall segment we are standing above.
        if (feet > collider.top - 0.2) continue;
        const push = (radius - distance) / distance;
        player.position.x += dx * push;
        player.position.z += dz * push;
        const normalDot = (player.velocity.x * dx + player.velocity.z * dz) / distance;
        if (normalDot < 0) {
          player.velocity.x -= (normalDot * dx) / distance;
          player.velocity.z -= (normalDot * dz) / distance;
        }
      }

      // A building is solid. Standing inside the footprint below the roof can
      // only happen by being put there, so it lifts you out onto the roof
      // rather than trapping you in a box with no door.
      if (
        player.position.y < collider.top
        && pointInPolygon(player.position.x, player.position.z, collider.polygon)
      ) {
        player.position.y = collider.top;
        if (player.velocity.y < 0) player.velocity.y = 0;
      }
    }

    // The scanned city's walls, on the same footing as the extruded ones.
    this.resolveScanned(player, radius);

    const ground = this.groundHeightAt(
      player.position.x,
      player.position.z,
      player.position.y + stepUp,
      colliders,
    );
    player.groundHeight = ground;

    if (cheats.fly) {
      // Flying still lands on solid ground rather than sinking into it.
      if (player.position.y < ground) {
        player.position.y = ground;
        if (player.velocity.y < 0) player.velocity.y = 0;
      }
      player.onGround = false;
      player.swimming = false;
      return;
    }

    // Swimming: the sea sits at height zero, so anything below it is water.
    // Once you are in it the floor becomes the sea bed rather than the surface,
    // which is what lets you dive instead of standing on the water.
    const bed = this.terrain.bedAt(player.position.x, player.position.z);
    player.swimming = -bed > 0.6 && player.position.y < height * 0.55 && !player.elytraDeployed;
    const floor = player.swimming ? Math.min(ground, bed) : ground;
    if (player.swimming) player.groundHeight = floor;

    if (player.position.y <= floor + 0.001) {
      // Walking uphill lifts the feet over a step or two rather than snapping,
      // which is what made short slopes feel like stairs before.
      const rise = floor - player.position.y;
      // Standing perfectly still, gravity still pulls the feet a few
      // centimetres under the floor every tick and this resolve puts them
      // back. That is not a step, and smoothing it was why you stood a hand's
      // width *into* the ground for as long as you stood anywhere: the damp
      // recovered less than half the drop, the next tick took it again, and
      // the pair settled about ten centimetres down. Only the part of the rise
      // that this tick's fall cannot account for is a step to be climbed.
      const settling = (this.fallThisTick ?? 0) + 0.01;
      if (player.onGround && rise > settling && rise < stepUp) {
        player.position.y = damp(player.position.y, floor, STEP_SMOOTHING, step);
        if (floor - player.position.y < 0.02) player.position.y = floor;
      } else {
        player.position.y = floor;
      }
      if (player.velocity.y < 0) player.velocity.y = 0;
      if (!player.onGround) this.landedThisFrame = true;
      player.onGround = true;
      if (player.elytraDeployed) player.toggleElytra(false);
      // Friction on touchdown so a fast landing does not skate forever.
      if (!input.forward && !input.back && !input.left && !input.right) {
        player.velocity.x = damp(player.velocity.x, 0, 8, step);
        player.velocity.z = damp(player.velocity.z, 0, 8, step);
      }
    } else {
      player.onGround = false;
    }
  }

  /** Highest walkable surface under a point: the terrain, or a building roof. */
  groundHeightAt(x, z, referenceY, colliders) {
    let ground = this.terrain.heightAt(x, z);
    let drawnHere = false;
    this.onScan = false;

    // Stand on the ground you can see.
    //
    // Two different things go wrong here and they need the same answer. The
    // small one: the elevation field is finer than the mesh built from it, so
    // on broken ground the drawn surface sits a little above the sampled
    // height, and standing at the sample leaves you shin-deep in a hill. The
    // large one: the field for a square can be *missing* — never fetched, or
    // evicted from under you — and a missing sample reads back as exactly sea
    // level while the mesh you are looking at is still four hundred metres up.
    //
    // This used to only trust the mesh when the two agreed to within
    // twenty-five metres, which handled the first case and made the second one
    // worse: the bigger the disagreement, the more certain it is that the
    // field is the one that is wrong, and that is precisely when the clamp
    // gave up and dropped you through the world. The mesh is what exists.
    if (this.terrain.meshHeightAt) {
      const drawn = this.terrain.meshHeightAt(x, z);
      // Where there is a drawn surface, that *is* the ground. Not the higher of
      // the two, which is what it used to be.
      //
      // The two answers are the same data at different ages. The field steps to
      // new elevation the instant a tile lands; the mesh is rebuilt from it
      // afterwards and then walks to the new heights over a third of a second.
      // So the field is always the one running ahead, and "take the higher"
      // meant "take the one that has not been drawn yet" every time the ground
      // was getting taller.
      //
      // Traced live over a stationary player while the relief streamed in,
      // sampling both twice a second:
      //
      //   t=35.9  field 227.25   mesh 172.16   elevation zoom 7
      //   t=37.4  field 397.87   mesh 227.25   elevation zoom 7
      //   t=57.8  field 377.03   mesh 384.70   elevation zoom 9
      //   t=85.5  field 374.00   mesh 375.23   elevation zoom 13
      //   t=119.2 field 373.88   mesh 374.00   elevation zoom 14
      //
      // The mesh is one refinement behind the field at every step, and the
      // field's biggest single jump was 170.62 m. Under the old rule the player
      // stood at 397.87 while the ground beneath them was drawn at 227.25 —
      // a hundred and seventy metres up, on nothing. Then the mesh caught up
      // and they dropped. That is "the ground moves up and down", "terrain goes
      // away then moves back up", and the small steps at the end of that trace
      // — 375.23, 374.00, 373.88 — are the "small height gaps".
      //
      // Standing on the drawn surface cannot produce that gap in either
      // direction, because there is only one surface left in the answer. When
      // the mesh refines it morphs, and the player rides the morph.
      if (drawn !== null) {
        ground = drawn;
        drawnHere = true;
        this.lastKnownFloor = ground;
      }
      // Nothing drawn here at all — the tile has not been built yet. Sea level
      // is a guess, and it is the one guess that drops you inside a mountain,
      // so carry the last floor we actually stood on instead until the ground
      // arrives. Only while it is genuinely unknown: real sea is measured, and
      // measured sea reads as data.
      else if (!this.terrain.hasElevationAt(x, z)) {
        if (Number.isFinite(this.lastKnownFloor)) ground = Math.max(ground, this.lastKnownFloor);
      } else {
        this.lastKnownFloor = ground;
      }
    }
    // The scanned city is a surface too, and until now it was scenery you fell
    // through: the terrain under a photogrammetric city is its bare landform,
    // so standing on the heightfield in the middle of San Francisco puts you
    // under the pavement and inside the buildings. Where there is a scanned
    // surface at or below where you could step, that is the floor.
    //
    // At or below, because that is what makes it a floor rather than a roof —
    // in the street outside a tower every surface of the tower is over your
    // head and none of them is what you are standing on.
    if (this.scanned?.floorAt && Number.isFinite(referenceY)) {
      let scanned = this.scanned.floorAt(x, z, referenceY);
      const last = this.scanFloor;
      if (scanned !== null) {
        last.x = x;
        last.y = scanned;
        last.z = z;
      } else if (!drawnHere
        && Math.hypot(x - last.x, z - last.z) < SCAN_CRACK_M
        && Math.abs(referenceY - last.y) < SCAN_CRACK_M) {
        // A crack between two tiles is not a place to be lifted out of.
        scanned = last.y;
      }
      // And where the scan is all there is to see, it is the floor whichever
      // side of the height field it falls.
      //
      // The terrain steps aside under the scan, so nothing is drawn at the
      // field's height there, but the field was still the least the floor
      // could be. The two are lined up by one lift for the whole view and
      // agree only on average: a survey sampled every ten or thirty metres,
      // with half the rooftops smeared into it, runs metres over a street as
      // often as under it. Over it, you stood on nothing at the field's height
      // and looked down at the pavement from there — two metres of error is an
      // eye at 3.7 m, and every car and doorway half the size it should be.
      if (scanned !== null && (scanned > ground || !drawnHere)) {
        ground = scanned;
        this.onScan = true;
      }
    }

    // The scan's streets have nothing on them to stand in: they are a photograph
    // of a day without any.
    this.bareGround = ground;
    this.onSnow = Boolean(this.snow) && !this.onScan;
    this.snowLift = this.onSnow ? this.snow.footing(ground) : 0;
    ground += this.snowLift;

    const list =
      colliders ?? (this.buildings ? this.buildings.collidersNear(x, z, this.player.radius + 1) : []);

    for (const collider of list) {
      if (!pointInPolygon(x, z, collider.polygon)) continue;
      // Solid: the ground inside a footprint is its roof, at any height.
      // On a roof you are out of the snow round the house.
      if (collider.top > ground) {
        this.snowLift = 0;
        this.onSnow = false;
      }
      ground = Math.max(ground, collider.top);
    }
    return ground;
  }

  /**
   * Do not walk through the scanned city.
   *
   * The floor above answers "what am I standing on"; this answers "is there
   * something in the way", which a downward ray cannot see — a wall is thin,
   * vertical, and entirely above the floor on both sides of it.
   *
   * Pushed out along the face's own normal rather than straight back along the
   * approach, so sliding along a wall stays sliding instead of stopping dead,
   * and only the part of the velocity going *into* the surface is taken away.
   * A face turned the same way you are travelling is the back of something you
   * are already past and is ignored, or being spawned inside a shell would
   * mean never getting out of it.
   */
  resolveScanned(player, radius) {
    if (!this.scanned?.wallAt) return;
    // Swept, from where this tick started rather than from where it ended.
    //
    // A push-out on overlap alone is not enough: these walls are a few
    // centimetres of shell, and anything faster than a walk crosses one inside
    // a single tick. Ending the tick beyond it, the only face still ahead is
    // the far side, which points away and is correctly ignored — so you would
    // be through. Casting along the step actually taken cannot miss it however
    // fast the step was.
    const from = this.prevPosition;
    const moveX = player.position.x - from.x;
    const moveZ = player.position.z - from.z;
    const travel = Math.hypot(moveX, moveZ);
    if (travel < 1e-4) return;
    const dx = moveX / travel;
    const dz = moveZ / travel;
    const hit = this.scanned.wallAt(from.x, from.y, from.z, dx, dz, travel + radius);
    if (!hit) return;
    // Where the capsule may stand: its own radius short of the face.
    const allowed = Math.max(0, hit.distance - radius);
    if (allowed >= travel) return;
    player.position.x = from.x + dx * allowed;
    player.position.z = from.z + dz * allowed;
    const length = Math.hypot(hit.nx, hit.nz) || 1;
    const nx = hit.nx / length;
    const nz = hit.nz / length;
    const into = player.velocity.x * nx + player.velocity.z * nz;
    if (into < 0) {
      // Only the part going into the surface: sliding along a wall stays
      // sliding rather than stopping dead against it.
      player.velocity.x -= into * nx;
      player.velocity.z -= into * nz;
    }
  }
}

function closestPointOnSegment(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const lengthSq = dx * dx + dz * dz;
  if (lengthSq === 0) return { x: ax, z: az };
  let t = ((px - ax) * dx + (pz - az) * dz) / lengthSq;
  t = clamp(t, 0, 1);
  return { x: ax + dx * t, z: az + dz * t };
}

function pointInPolygon(x, z, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const zi = polygon[i][1];
    const xj = polygon[j][0];
    const zj = polygon[j][1];
    const intersects = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

export { pointInPolygon };
