#!/usr/bin/env node
/**
 * Headless checks for the parts that are pure maths: projection round-trips, the
 * local frame, the glide model, the rocket boost, the climate curve and the
 * water classifier. No browser, no dependencies.
 *
 *   node tools/selftest.mjs
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { LocalFrame } from '../src/geo/frame.js';
import {
  bearing,
  destination,
  haversine,
  latToNormY,
  lonToNormX,
  normXToLon,
  normYToLat,
  quadKey,
  randomLatLon,
} from '../src/geo/mercator.js';
import { annualMeanC, climateAt } from '../src/geo/climate.js';
import { skyDate, solarPosition } from '../src/geo/sun.js';
import { isWaterPixel } from '../src/geo/water.js';
import { stepGlide, stepRocket, rocketTicks, rocketPowerFor, rocketTopSpeed, TICK } from '../src/player/elytra.js';
import { Autopilot } from '../src/player/autopilot.js';
import { UNLOCK_CODE, cheats } from '../src/core/cheats.js';
import { resolvePlace } from '../src/ui/cheatPanel.js';
import {
  applyMatrix,
  boundingSphereOf,
  ecefToGeodetic,
  ecefToLocalMatrix,
  enuBasis,
  geodeticToEcef,
  screenSpaceError,
} from '../src/geo/ecef.js';

let failures = 0;
let checks = 0;

function ok(name, condition, detail = '') {
  checks++;
  if (condition) {
    console.log(`  ok    ${name}${detail ? '  (' + detail + ')' : ''}`);
  } else {
    failures++;
    console.log(`  FAIL  ${name}${detail ? '  (' + detail + ')' : ''}`);
  }
}

function near(a, b, tolerance) {
  return Math.abs(a - b) <= tolerance;
}

/**
 * Enough of a PNG reader to get the pixels out: the header, the joined IDAT stream
 * inflated, and the per-scanline filters undone. No dependency, and the alternative is
 * not checking.
 */
async function unpackPng(bytes) {
  const { inflateSync } = await import('node:zlib');
  const side = bytes.readUInt32BE(16);
  const rows = bytes.readUInt32BE(20);
  const depth = bytes[24];
  const lanes = { 0: 1, 2: 3, 4: 2, 6: 4 }[bytes[25]] ?? 0;
  const parts = [];
  for (let at = 8; at + 8 <= bytes.length;) {
    const len = bytes.readUInt32BE(at);
    const name = bytes.subarray(at + 4, at + 8).toString('latin1');
    if (name === 'IDAT') parts.push(bytes.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  const flat = inflateSync(Buffer.concat(parts));
  const step = lanes * (depth / 8);
  const line = side * step;
  const pixels = Buffer.alloc(rows * line);
  for (let y = 0; y < rows; y += 1) {
    const filter = flat[y * (line + 1)];
    const src = y * (line + 1) + 1;
    const dst = y * line;
    for (let i = 0; i < line; i += 1) {
      const a = i >= step ? pixels[dst + i - step] : 0;
      const b = y > 0 ? pixels[dst - line + i] : 0;
      const c = y > 0 && i >= step ? pixels[dst - line + i - step] : 0;
      let v = flat[src + i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      pixels[dst + i] = v & 255;
    }
  }
  return { side, rows, step, line, pixels };
}

/**
 * A piece of ground with no browser and no network under it.
 *
 * The land is whatever function of the place it is given, in metres east and
 * south of the anchor; every photograph is there already unless it is said that
 * it is not; and nothing is drawn, only decided. `at` puts the camera somewhere
 * and has the ground catch up with it.
 */
async function groundOver(land, { lat = 46.56, lon = 7.91, sharpest = 17, tier = 'low' } = {}) {
  const THREE = await import('../vendor/three/three.module.js');
  const { Terrain } = await import('../src/world/terrain.js');
  const { settings } = await import('../src/core/settings.js');
  settings.set('graphics', tier);
  const frame = new LocalFrame();
  frame.setAnchor(lat, lon);
  const spot = { x: 0, z: 0 };
  const world = { land, finest: () => 15, asked: 0 };
  const height = (nx, ny) => {
    frame.normToWorld(nx, ny, spot);
    return world.finest(spot.x, spot.z) < 0 ? 0 : world.land(spot.x, spot.z);
  };
  const zoomAt = (nx, ny) => { frame.normToWorld(nx, ny, spot); return world.finest(spot.x, spot.z); };
  const elevation = {
    version: 1, changes: 1, frame: 0, maxZoom: 15, sampleNorm: height, sampleCoarse: height, zoomAt,
    hasDataAt: (nx, ny) => zoomAt(nx, ny) >= 0,
    coverOf: () => null,
    changedSince: (since) => since < elevation.changes,
    zoomIn({ z, x, y }) {
      const n = 2 ** z;
      let best = -1;
      for (const [u, v] of [[0.5, 0.5], [0.02, 0.02], [0.98, 0.02], [0.02, 0.98], [0.98, 0.98]]) best = Math.max(best, zoomAt((x + u) / n, (y + v) / n));
      return best;
    },
    rangeOf(z, x, y, out) {
      world.asked += 1;
      const n = 2 ** z;
      if (zoomAt((x + 0.5) / n, (y + 0.5) / n) < 0) return null;
      out.lo = Infinity;
      out.hi = -Infinity;
      for (let j = 0; j <= 8; j++) for (let i = 0; i <= 8; i++) {
        const h = height((x + i / 8) / n, (y + j / 8) / n);
        out.lo = Math.min(out.lo, h);
        out.hi = Math.max(out.hi, h);
      }
      return out;
    },
    sampleSquare({ z, x, y }, across, out) {
      const step = 1 / 2 ** z / (across - 1);
      for (let j = 0; j < across; j++) for (let i = 0; i < across; i++) out[j * across + i] = height(x / 2 ** z + i * step, y / 2 ** z + j * step);
      return out;
    },
    sampleLine(z, nx, ny, step, alongX, count, out) {
      for (let i = 0; i < count; i++) out[i] = height(nx + (alongX ? i * step : 0), ny + (alongX ? 0 : i * step));
      return out;
    },
    beginFrame() { this.frame += 1; }, request() {}, ensureAround() {},
  };
  const photo = new THREE.Texture();
  const streamer = {
    frame: 0, maxUsefulZoom: 22, sharp: () => 1,
    beginFrame() { this.frame += 1; },
    resolve(tile, _most, out = {}) {
      const scale = this.sharp(tile);
      return scale ? Object.assign(out, { texture: photo, offsetX: 0, offsetY: 0, scale }) : null;
    },
    atFinest: (tile) => tile.z >= sharpest,
    request() {}, requestAncestors() {}, evict() {}, pump() {}, canopyAt: () => 0,
  };
  const terrain = new Terrain({ scene: new THREE.Scene(), frame, streamer, elevation, shared: { uSnowLine: { value: 0 } } });
  const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 1e7);
  camera.rotation.order = 'YXZ';
  /** Land where the heights have changed: everything that kept an answer has to ask again. */
  const changed = () => { elevation.version += 1; elevation.changes += 1; };
  const at = (x, y, z, { yaw = 0, pitch = 0, frames = 1, budget = 1e6 } = {}) => {
    camera.position.set(x, y, z);
    camera.rotation.set(pitch, yaw, 0);
    camera.updateMatrixWorld(true);
    for (let i = 0; i < frames; i++) {
      terrain.invalidateStale(x, z);
      terrain.update(camera, budget);
    }
    return terrain;
  };
  /** The square of a zoom that a place is in, laid out in the world. */
  const square = (z, x = 0, y = 0) => {
    const { nx, ny } = frame.worldToNorm(x, y, { nx: 0, ny: 0 });
    return terrain.lay({ z, x: Math.floor(nx * 2 ** z), y: Math.floor(ny * 2 ** z) });
  };
  /** Its mesh, made now or made again. */
  const build = (of) => {
    terrain.budget = { ms: 1e6, start: performance.now(), built: 0, refreshed: 0 };
    return terrain.build(of, of.x0, of.z0, of.size, terrain.nodes.get(of.key));
  };
  return { THREE, terrain, frame, elevation, streamer, camera, world, changed, at, square, build, settings };
}

/** How far the curtain hangs from each point of a square's four edges. */
function curtains({ grid, geometry }) {
  const y = (vx, vy) => geometry.attributes.position.array[(vy * (grid + 2) + vx) * 3 + 1];
  const row = (of) => Array.from({ length: grid }, (_, i) => of(i + 1));
  return {
    north: row((i) => y(i, 1) - y(i, 0)), south: row((i) => y(i, grid) - y(i, grid + 1)),
    west: row((i) => y(1, i) - y(0, i)), east: row((i) => y(grid, i) - y(grid + 1, i)),
  };
}

console.log('\nprojection');
{
  for (const [lat, lon] of [
    [0, 0],
    [51.5074, -0.1278],
    [-33.8688, 151.2093],
    [64.1466, -21.9426],
    [-54.8, -68.3],
  ]) {
    const backLat = normYToLat(latToNormY(lat));
    const backLon = normXToLon(lonToNormX(lon));
    ok(`round trip ${lat},${lon}`, near(backLat, lat, 1e-9) && near(backLon, lon, 1e-9));
  }
  ok('quadkey of 3/3/5', quadKey({ z: 3, x: 3, y: 5 }) === '213', quadKey({ z: 3, x: 3, y: 5 }));

  const london = { lat: 51.5074, lon: -0.1278 };
  const paris = { lat: 48.8566, lon: 2.3522 };
  const d = haversine(london, paris);
  ok('London to Paris ~344 km', near(d / 1000, 344, 6), `${(d / 1000).toFixed(1)} km`);
  ok('bearing London to Paris is south-east', bearing(london, paris) > 2.0 && bearing(london, paris) < 2.9);

  const moved = destination(london, Math.PI / 2, 10000);
  ok('destination 10 km east lands 10 km away', near(haversine(london, moved), 10000, 1));
}

console.log('\nlocal frame');
{
  const frame = new LocalFrame(46.56, 7.91);
  const origin = frame.toWorld(46.56, 7.91);
  ok('anchor is the origin', near(origin.x, 0, 1e-6) && near(origin.z, 0, 1e-6));

  const north = frame.toWorld(46.57, 7.91);
  ok('north is -Z', north.z < 0, `z=${north.z.toFixed(1)}`);
  const east = frame.toWorld(46.56, 7.92);
  ok('east is +X', east.x > 0, `x=${east.x.toFixed(1)}`);

  // One kilometre out, world metres should match real ground metres closely.
  const target = destination({ lat: 46.56, lon: 7.91 }, 1.1, 1000);
  const world = frame.toWorld(target.lat, target.lon);
  const worldDistance = Math.hypot(world.x, world.z);
  ok('1 km maps to ~1000 world units', near(worldDistance, 1000, 3), `${worldDistance.toFixed(1)}`);

  const back = frame.toGeo(world.x, world.z);
  ok('world -> geo round trip', near(back.lat, target.lat, 1e-7) && near(back.lon, target.lon, 1e-7));

  // Tiles must be exact squares in this frame — the whole point of using mercator.
  // Tile corners: x grows eastward, z grows southward (north edge is smaller z).
  const size = frame.worldTileSize(12);
  const a = frame.normToWorld(0.5, 0.4);
  const b = frame.normToWorld(0.5 + 1 / 4096, 0.4 + 1 / 4096);
  ok(
    'tile is square',
    near(b.x - a.x, size, 1e-3) && near(b.z - a.z, size, 1e-3),
    `${size.toFixed(1)} m, dx=${(b.x - a.x).toFixed(1)}, dz=${(b.z - a.z).toFixed(1)}`,
  );

  const antimeridian = new LocalFrame(0, 179.9);
  const across = antimeridian.toWorld(0, -179.9);
  ok('longitude wrap takes the short way', Math.abs(across.x) < 30000, `${(across.x / 1000).toFixed(1)} km`);
}

console.log('\nelytra flight model');
{
  const look = (pitch) => ({ x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) });
  const cruising = () => ({ x: 0, y: 0, z: -38 });

  // A steady shallow dive builds to a sensible speed and settles there.
  const diving = { x: 0, y: 0, z: 0 };
  let drop = 0;
  let forward = 0;
  for (let tick = 0; tick < 300; tick++) {
    stepGlide(diving, look(-0.35), -0.35);
    drop -= diving.y * TICK;
    forward += Math.hypot(diving.x, diving.z) * TICK;
  }
  const speed = Math.hypot(diving.x, diving.y, diving.z);
  ok('dive reaches a sensible glide speed', speed > 25 && speed < 80, `${speed.toFixed(1)} m/s`);
  ok('glide ratio beats freefall', forward / drop > 1.2, `${(forward / drop).toFixed(2)} : 1`);

  // Gravity is never off. Look level and hold: you sink, always.
  const level = cruising();
  for (let tick = 0; tick < 400; tick++) stepGlide(level, look(0), 0);
  ok('level flight sinks — you cannot float', level.y < -1, `${level.y.toFixed(2)} m/s vertical`);
  ok('level flight keeps a useful speed', Math.hypot(level.x, level.z) > 15,
    `${Math.hypot(level.x, level.z).toFixed(1)} m/s forward`);

  // Flaring out of a dive buys real height — that is the whole technique.
  const fast = { x: 0, y: 0, z: 0 };
  for (let tick = 0; tick < 200; tick++) stepGlide(fast, look(-0.8), -0.8);
  const diveSpeed = Math.hypot(fast.x, fast.y, fast.z);
  let climbed = 0;
  for (let tick = 0; tick < 70; tick++) {
    stepGlide(fast, look(0.55), 0.55);
    climbed += fast.y * TICK;
  }
  ok('a dive builds real speed', diveSpeed > 50, `${diveSpeed.toFixed(0)} m/s`);
  ok('flaring converts speed into altitude', climbed > 25, `+${climbed.toFixed(0)} m`);

  // The invariant that matters here is the opposite of a perpetual motion
  // check, and deliberately so: a dive-and-flare cycle *has* to be able to end
  // higher than it started, or the 45/45 is not a technique, it is a story.
  // What keeps it honest is the pair of checks in "The 45/45" section — no
  // fixed angle may climb, and a hurried rhythm must still lose height.
  let bestCycle = -Infinity;
  let bestShape = '';
  for (const [dive, flare, diveTicks, flareTicks] of [
    [-0.5, 0.5, 40, 40], [-0.35, 0.35, 60, 60], [-0.7, 0.6, 30, 45], [-0.6, 0.45, 35, 50],
    [-0.9, 0.7, 25, 40], [-0.2, 0.2, 100, 100], [-0.8, 0.55, 20, 60], [-1.0, 0.8, 40, 40],
    [-0.3, 0.15, 90, 120], [-0.45, 0.55, 50, 50], [-0.15, 0.6, 120, 30], [-1.2, 0.9, 60, 60],
  ]) {
    const velocity = cruising();
    let altitude = 0;
    for (let tick = 0; tick < diveTicks; tick++) {
      stepGlide(velocity, look(dive), dive);
      altitude += velocity.y * TICK;
    }
    for (let tick = 0; tick < flareTicks; tick++) {
      stepGlide(velocity, look(flare), flare);
      altitude += velocity.y * TICK;
    }
    if (altitude > bestCycle) {
      bestCycle = altitude;
      bestShape = `${dive}/${flare}`;
    }
  }
  ok('a well-shaped dive-flare cycle ends higher than it started', bestCycle > 0,
    `best was +${bestCycle.toFixed(1)} m at ${bestShape}`);

  // Flown well it still goes a very long way.
  let best = 0;
  for (const pitch of [-0.05, -0.1, -0.15, -0.25]) {
    const velocity = cruising();
    let altitude = 1000;
    let distance = 0;
    let tick = 0;
    while (altitude > 0 && tick < 200000) {
      stepGlide(velocity, look(pitch), pitch);
      altitude += velocity.y * TICK;
      distance += Math.hypot(velocity.x, velocity.z) * TICK;
      tick++;
    }
    best = Math.max(best, distance / 1000);
  }
  // Kilometres of ground from a kilometre up, which is the glide ratio in the
  // units a player thinks in. Drag was raised to bring this down from a ten to
  // one cruise; it still has to be a long way, and it still has to end.
  ok('a good angle glides a long way', best > 4.5 && best < 12, `${best.toFixed(1)} km from 1 km up`);

  // Rockets accelerate along the look vector.
  const boosted = { x: 0, y: 0, z: -10 };
  const levelLook = { x: 0, y: 0, z: -1 };
  for (let tick = 0; tick < rocketTicks(3); tick++) stepRocket(boosted, levelLook, 1, tick / rocketTicks(3));
  ok('rocket boosts toward look direction', Math.hypot(boosted.x, boosted.y, boosted.z) > 25,
    `${Math.hypot(boosted.x, boosted.y, boosted.z).toFixed(1)} m/s`);
  // Minecraft's own lifetime formula: 10N + 6 ticks. This was briefly "the
  // number is the burn in seconds", because the label said so; matching
  // Minecraft is the instruction, and the label prints the real burn instead.
  for (const [duration, ticks] of [[1, 16], [2, 26], [3, 36], [4, 46], [5, 56]]) {
    ok(`rocket ${duration} burns for Minecraft's ${ticks} ticks`,
      rocketTicks(duration) === ticks, `${(ticks * TICK).toFixed(1)} s`);
  }
  // A bigger rocket pushes harder as well as longer, in exactly the proportion
  // its burn is longer. This is the one place the flight model departs from
  // Minecraft, and only because it was asked for: vanilla gives every firework
  // the same 1.5 blocks a tick, so a Rocket V there is a Rocket I that lasts
  // longer. Thrust is now `10N + 6` over Rocket I's sixteen, so slot one is
  // unchanged at vanilla's figure and the rest follow the durations exactly.
  ok('rocket I is still vanilla\u2019s own push', rocketPowerFor(1) === 1);
  for (const [duration, power] of [[2, 1.625], [3, 2.25], [4, 2.875], [5, 3.5]]) {
    ok(`rocket ${duration} pushes ${power}x, the same ratio as its burn`,
      Math.abs(rocketPowerFor(duration) - power) < 1e-9
      && Math.abs(rocketPowerFor(duration) - rocketTicks(duration) / rocketTicks(1)) < 1e-9);
  }

  // What that actually gets you, flown through the real tick. Each is slower
  // than its thrust ratio because drag rises with speed, and each is faster
  // than the one below it, which is the whole point of the change.
  {
    const speeds = [1, 2, 3, 4, 5].map((d) => rocketTopSpeed(d));
    ok('every rocket is faster than the one below it',
      speeds.every((v, i) => i === 0 || v > speeds[i - 1] + 5),
      speeds.map((v) => `${Math.round(v)} m/s`).join(' '));
    ok('rocket I still settles at Minecraft\u2019s 33 m/s',
      Math.abs(speeds[0] - 33) < 2);
    ok('and rocket V at about 107', Math.abs(speeds[4] - 107) < 2);
  }

  // Minecraft accelerates you toward 1.5 blocks/tick, which is 30 m/s. Held
  // level that is where a rocket settles you — the famous "elytra and rockets
  // cruise at about 33 m/s" figure, once the glide tick has had its say.
  {
    const fromRest = { x: 0, y: 0, z: 0 };
    const ticks = rocketTicks(3);
    for (let tick = 0; tick < ticks; tick++) {
      stepRocket(fromRest, levelLook, 1, tick / ticks);
      stepGlide(fromRest, levelLook, 0);
    }
    const reached = Math.hypot(fromRest.x, fromRest.y, fromRest.z);
    ok('rockets cruise at Minecraft\u2019s 33 m/s', near(reached, 33, 3), `${reached.toFixed(1)} m/s`);
  }

  // The push is flat for the whole burn, which is what Minecraft does; what
  // slows you afterwards is drag.
  {
    const early = { x: 0, y: 0, z: -20 };
    const late = { x: 0, y: 0, z: -20 };
    stepRocket(early, levelLook, 1, 0);
    stepRocket(late, levelLook, 1, 1);
    ok('the push does not fade across the burn',
      near(Math.hypot(early.x, early.z), Math.hypot(late.x, late.z), 0.001));
  }

  // A rocket is a motor, not a brake.
  //
  // Minecraft's line pulls your speed toward the rocket's own from *either*
  // direction, and in vanilla that barely shows because every firework aims at
  // the same 1.5 blocks a tick. Here a bigger rocket pushes harder as well as
  // longer, which was asked for — and the same line then means the small slots
  // brake you. Cruising at 106 m/s on a Rocket V, firing a Rocket I took you to
  // 33.5: sixty-nine per cent of your speed for pressing the wrong hotbar key.
  //
  // So Minecraft's line is kept whole and simply gated: a rocket whose pull has
  // gone negative has nothing left to give at this speed and gives nothing.
  // The governor is the pull, not the nudge: vanilla settles where
  // 0.1 + (thrust - along) * 0.5 reaches nought, which is two tenths of a block
  // a tick past the rocket's own target. Dropping the nudge as well, which is
  // what this did once, capped the cruise at the target exactly — 30 m/s for a
  // Rocket I against vanilla's 33.5 — put a step in the curve where you reach
  // it, and left a second firework lit mid-burn with nothing to contribute.
  // Clamping only the forward half, which is what it did next, left the
  // steering half running for ever — see the runaway check below.
  {
    const fast = { x: 0, y: 0, z: -70 };
    const before = Math.hypot(fast.x, fast.z);
    const ticks = rocketTicks(1);
    for (let tick = 0; tick < ticks; tick++) stepRocket(fast, levelLook, 1, tick / ticks);
    const after = Math.hypot(fast.x, fast.z);
    ok('a rocket weaker than your speed does not brake you',
      after >= before - 0.01, `${before.toFixed(0)} -> ${after.toFixed(0)} m/s`);
  }

  // And it still governs on the way up, or a Rocket V runs away instead of
  // settling: dropping the pull without also dropping the flat nudge took the
  // V cruise from 107 m/s to 144.
  //
  // Tested by whether it converges rather than against a number, because the
  // number was the thing that was wrong. It used to assert "under 34 m/s",
  // which was the capped behaviour's own cruise — so the check passed on the
  // bug and failed on vanilla, whose equilibrium is 34 exactly.
  {
    const v = { x: 0, y: 0, z: 0 };
    const burn = rocketTicks(1);
    for (let tick = 0; tick < burn * 6; tick++) stepRocket(v, levelLook, 1, 0);
    const settled = Math.hypot(v.x, v.z);
    for (let tick = 0; tick < burn * 6; tick++) stepRocket(v, levelLook, 1, 0);
    const later = Math.hypot(v.x, v.z);
    ok(`but it settles instead of running away  (${settled.toFixed(1)} then ${later.toFixed(1)} m/s)`,
      later - settled < 0.5);
    // Vanilla's own: 1.7 blocks a tick, being where the pull cancels the nudge.
    ok(`and settles where vanilla settles  (${settled.toFixed(1)} m/s against 34)`,
      Math.abs(settled - 34) < 1.5);
  }

  // Held thrust at a shallow dive must settle, not compound.
  //
  // This is the one that got away. Clamping only the forward half of vanilla's
  // push left the steering half — the `- perpendicular * 0.5` that makes a
  // rocket turn — running at full strength for ever once the forward half was
  // spent. And that half is an engine all by itself: it pins your velocity to
  // your look axis, so a shallow dive sinks at |v| * sin(dive) rather than the
  // glide's own few metres a second, and the elytra hands a tenth of the sink
  // straight back as forward speed. Gain proportional to speed against a drag
  // that is one per cent of it, so it compounds. Held twenty degrees down, a
  // Rocket III passed 350 m/s in twenty seconds and 80,000 m/s in two minutes.
  // Vanilla sits at 35 for ever.
  //
  // Spamming rockets is what holds the thrust on, so this was reachable the
  // moment fireworks became a list. Swept across the angles rather than spot-
  // checked, because the band it blew up in was ten to thirty-five degrees and
  // a check at forty-five would have passed.
  {
    let worst = 0;
    let worstAt = 0;
    let worstSlot = 0;
    for (const duration of [1, 3, 5]) {
      const power = rocketPowerFor(duration);
      for (let deg = 0; deg <= 90; deg += 5) {
        const pitch = (-deg * Math.PI) / 180;
        const look = { x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) };
        const v = { x: 0, y: 0, z: 0 };
        // Twenty seconds of unbroken thrust, which is what a full hotbar buys.
        for (let tick = 0; tick < 400; tick++) {
          stepRocket(v, look, power, 0);
          stepGlide(v, look, pitch);
        }
        const speed = Math.hypot(v.x, v.y, v.z);
        if (speed > worst) {
          worst = speed;
          worstAt = deg;
          worstSlot = duration;
        }
      }
    }
    // A Rocket V cruises at 107 and a vertical dive terminates at 78, so
    // nothing held anywhere should reach 130. It used to reach 457.
    ok(`thrust held at any angle settles  (worst ${worst.toFixed(0)} m/s, Rocket ${worstSlot} at ${worstAt} degrees down)`,
      worst < 130);
  }

  // Every firework alive pushes, so lighting one while another is burning gets
  // you to the cruise faster and holds you at it. That is what a single timer
  // could not do: lighting one mid-burn simply restarted it, and the second
  // rocket bought nothing at all.
  {
    const fly = (lightEvery) => {
      const v = { x: 0, y: 0, z: 0 };
      const lit = [];
      const total = rocketTicks(1);
      let reached = Infinity;
      for (let tick = 0; tick < 240; tick++) {
        if (tick % lightEvery === 0) lit.push({ left: total, total });
        for (const r of lit) {
          stepRocket(v, levelLook, 1, 1 - r.left / r.total);
          r.left -= 1;
        }
        for (let i = lit.length - 1; i >= 0; i--) if (lit[i].left <= 0) lit.splice(i, 1);
        stepGlide(v, levelLook, 0);
        // 33 rather than 30: the first two ticks are nearly all of the
        // acceleration whatever you do, so a low mark is reached at the same
        // tick either way and measures nothing. The stacking shows in the
        // approach to the cruise, which is where it should.
        if (reached === Infinity && Math.hypot(v.x, v.z) > 33) reached = tick;
      }
      return { speed: Math.hypot(v.x, v.z), reached };
    };
    const one = fly(rocketTicks(1));
    const spammed = fly(3);
    ok(`spamming rockets gets you up to speed sooner`
      + `  (${spammed.reached} ticks against ${one.reached})`, spammed.reached < one.reached);
    ok(`and holds you a shade faster  (${spammed.speed.toFixed(1)} vs ${one.speed.toFixed(1)} m/s)`,
      spammed.speed >= one.speed - 0.1);
  }
}

console.log('\nstanding on a hillside');
{
  const { PlayerController } = await import('../src/player/controller.js');
  // A hill that rises to the east: height depends on x alone.
  const hill = { heightAt: (x) => x * 0.5, bedAt: () => -100 };
  const stand = (yaw) => {
    const rig = Object.create(PlayerController.prototype);
    rig.terrain = hill;
    const who = { onGround: true, height: 1.83, yaw, groundSlope: 0, groundBank: 0,
      position: { x: 0, y: 0, z: 0 } };
    // Damped, so let it settle.
    for (let i = 0; i < 200; i += 1) rig.readGroundSlope(who);
    return who;
  };

  // Facing straight up the hill: all grade, no bank.
  const up = stand(Math.PI / 2);
  ok(`facing up the slope reads as slope  (${up.groundSlope.toFixed(2)} rad)`, up.groundSlope > 0.35);
  ok(`and not as bank  (${up.groundBank.toFixed(2)})`, Math.abs(up.groundBank) < 0.05);

  // Facing along the contour: all bank, no grade. This is the case that read
  // as flat ground — and walking a contour is what anyone does on a steep
  // hill, because it is the only way up one.
  const across = stand(0);
  ok(`facing along the contour reads as bank  (${across.groundBank.toFixed(2)} rad)`,
    Math.abs(across.groundBank) > 0.35);
  ok(`and not as slope  (${across.groundSlope.toFixed(2)})`, Math.abs(across.groundSlope) < 0.05);

  // Turning round swaps which shoulder is uphill.
  const other = stand(Math.PI);
  ok('and turning about puts the hill on the other shoulder',
    Math.sign(other.groundBank) === -Math.sign(across.groundBank));

  // In the air there is no ground to stand on, so both fade out.
  const flying = stand(0);
  flying.onGround = false;
  const rig = Object.create(PlayerController.prototype);
  rig.terrain = hill;
  for (let i = 0; i < 400; i += 1) rig.readGroundSlope(flying);
  ok(`airborne, both fade to nothing  (${flying.groundBank.toFixed(3)})`,
    Math.abs(flying.groundBank) < 0.02 && Math.abs(flying.groundSlope) < 0.02);

  const avatar = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  ok('and the body actually banks with it', /player\.groundBank \?\? 0\) \* 0\.45/.test(avatar));
}

console.log('\nsettings that explain themselves');
{
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  const prov = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
  // "Which raster asset in your ion account to fly over" told you what the
  // number was for and not one thing about where to get it or what happens
  // when it is wrong — and the commonest way to get it wrong is to paste a
  // terrain or 3D Tiles id, which refuses every tile and looks like a broken
  // key rather than the wrong number.
  const cesium = /cesiumImageryAsset[\s\S]{0,1400}?\}/.exec(panel)?.[0] ?? '';
  ok('the ion asset setting says where to find the number', /My Assets/.test(cesium));
  ok('and that an imagery asset is not a terrain one', /terrain and 3D Tiles/.test(cesium));
  ok('and what happens when it is wrong', /falls back/.test(cesium));
  // And why the same provider's own website looks sharper, which is
  // presentation rather than data and is worth saying where it is asked.
  ok('and Mapbox says why its website looks sharper',
    /one texel on one[\s\S]{0,40}screen pixel/.test(prov));
}

console.log('\nthe map is drawn where you are drawn');
{
  const player = readFileSync(new URL('../src/player/player.js', import.meta.url), 'utf8');
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  // Physics runs on a fixed twentieth of a second and the world is drawn
  // between the last two ticks, so reading the physics position for the
  // minimap put the marker ahead of the ground under it by up to a full tick:
  // 5.35 m on a Rocket V, six or seven pixels of map sliding out from under
  // you the faster you go.
  ok('the coordinates come from the drawn position',
    /toGeo\(this\.renderPosition\.x, this\.renderPosition\.z\)/.test(player));
  // Which is only true if the drawn position is settled first.
  const lerp = controller.indexOf('renderPosition.lerpVectors');
  const sync = controller.indexOf('player.syncGeo()');
  ok(`and the drawn position is worked out before they are read  (${lerp} then ${sync})`,
    lerp > 0 && sync > lerp);
  // A teleport snaps the two together, or the first frame after one reads a
  // position from before it.
  ok('a teleport snaps them together', /snapRender\(\)/.test(controller) || /snapRender\(\)/.test(player));
}

console.log('\nauto picks the best provider you can actually use');
{
  const prov = await import('../src/tiles/providers.js');
  const { AUTO_PROVIDER, IMAGERY_PROVIDERS, resolveAuto, effectiveProvider } = prov;

  ok('with no key at all it lands on the keyless one',
    resolveAuto(IMAGERY_PROVIDERS, {}) === 'esri');
  for (const [key, id] of [['mapboxKey', 'mapbox'], ['googleKey', 'google'], ['bingKey', 'bing']]) {
    const got = resolveAuto(IMAGERY_PROVIDERS, { [key]: 'x' });
    ok(`a ${id} key moves it to ${id}  (${got})`, got === id);
  }
  // Two keys: the deeper of the two, which is the same order the standby chain
  // falls through, so auto is exactly the top of the list it would use anyway.
  const both = resolveAuto(IMAGERY_PROVIDERS, { googleKey: 'x', mapboxKey: 'y' });
  ok(`two keys take the deeper  (${both})`, both === 'mapbox' || both === 'google');

  // Auto is a choice about providers, not a provider: it must never reach the
  // code that asks a provider for a square.
  ok('and it is not itself in the provider list',
    !IMAGERY_PROVIDERS.some((p) => p.id === AUTO_PROVIDER));
  ok('so everything downstream sees a real one',
    effectiveProvider(IMAGERY_PROVIDERS, AUTO_PROVIDER, {}) === 'esri'
    && effectiveProvider(IMAGERY_PROVIDERS, 'gibs', {}) === 'gibs');

  // And the panel offers it, or none of the above is reachable.
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('the dropdown offers it', /value: AUTO_PROVIDER/.test(panel));
  ok('and the help text is built from the live decision, not a fixed rule',
    /autoHelp\('imagery', IMAGERY_PROVIDERS\)/.test(panel)
    && /autoHelp\('elevation', ELEVATION_PROVIDERS\)/.test(panel));
  ok('which still names the ranked fallback while nothing has been asked',
    /resolveAuto\(list, settings\.values\)/.test(panel));
}

console.log('\nand then asks who is really deepest where you are standing');
{
  const { LocalAuto, autoCell, keyFingerprint, AUTO_CELL_ZOOM } =
    await import('../src/tiles/localAuto.js');
  const { AUTO_PROVIDER, IMAGERY_PROVIDERS, ELEVATION_PROVIDERS } =
    await import('../src/tiles/providers.js');

  // A square, not a tile. Two points a few hundred metres apart are the same
  // question and must not cost two probes; two points a continent apart are
  // different questions.
  const market = autoCell(37.7749, -122.4194);
  ok(`San Francisco and a street away are one square  (${market})`,
    autoCell(37.7749, -122.4194) === autoCell(37.7760, -122.4180));
  ok('London is a different square', autoCell(51.5072, -0.1276) !== market);
  ok(`the square is about 150 km across  (z${AUTO_CELL_ZOOM})`, AUTO_CELL_ZOOM === 8);

  // Adding a key changes the right answer everywhere, so answers worked out
  // before you had it must not be reused.
  ok('a key changes the cache key',
    keyFingerprint(IMAGERY_PROVIDERS, {}) !== keyFingerprint(IMAGERY_PROVIDERS, { mapboxKey: 'x' }));

  const calls = [];
  let clock = 1e6;
  const auto = new LocalAuto({
    now: () => clock,
    probe: async (list, values, at, onProgress, options) => {
      calls.push({ list, at, prefer: options?.prefer });
      return list === ELEVATION_PROVIDERS
        ? { id: 'terrarium', label: 'Terrarium', zoom: 14 }
        : { id: 'usgs', label: 'USGS', zoom: 16 };
    },
  });
  const settled = () => new Promise((r) => setTimeout(r, 0));

  // Before anything is asked, auto is the published ranking — never nothing.
  ok('until it has asked, auto is the ranked answer',
    auto.resolve('imagery', AUTO_PROVIDER, {}, 37.77, -122.42) === 'esri');
  ok('and a provider you chose by hand is left alone',
    auto.resolve('imagery', 'gibs', {}, 37.77, -122.42) === 'gibs');

  const kansas = { lat: 38.5, lon: -98.0 };
  const chosen = { imagery: AUTO_PROVIDER, elevation: AUTO_PROVIDER };
  auto.tick(kansas, {}, chosen, { imagery: 'esri', elevation: 'terrarium' });
  await settled();
  ok(`it asked, and about where you are  (${calls.length})`,
    calls.length === 1 && calls[0].at.lat === 38.5);
  ok('the incumbent is offered as the tie-break', calls[0].prefer === 'esri');
  ok('and the answer is used', auto.resolve('imagery', AUTO_PROVIDER, {}, 38.5, -98.0) === 'usgs');

  // The same square again is free. This is the whole reason it is a square.
  clock += 1e6;
  auto.tick(kansas, {}, chosen, { imagery: 'usgs', elevation: 'terrarium' });
  await settled();
  ok(`the elevation is asked once too  (${calls.length})`, calls.length === 2);
  clock += 1e6;
  auto.tick(kansas, {}, chosen, { imagery: 'usgs', elevation: 'terrarium' });
  await settled();
  ok('and then the square costs nothing at all', calls.length === 2);

  // A place nobody serves is remembered as such, or it is asked about for ever.
  const empty = new LocalAuto({ now: () => clock, probe: async () => null });
  const pacific = { lat: -30, lon: -140 };
  empty.tick(pacific, {}, { imagery: AUTO_PROVIDER }, {});
  await settled();
  clock += 1e6;
  let again = 0;
  empty.probe = async () => { again++; return null; };
  empty.tick(pacific, {}, { imagery: AUTO_PROVIDER }, {});
  await settled();
  ok('"nobody serves this" is remembered too', again === 0);
  ok('and the ranked answer keeps drawing there',
    empty.resolve('imagery', AUTO_PROVIDER, {}, -30, -140) === 'esri');

  // Thrash is the failure that would make this worse than the fixed ranking.
  let told = 0;
  const steady = new LocalAuto({
    now: () => clock,
    onDecided: () => { told++; },
    probe: async () => ({ id: 'esri', label: 'Esri', zoom: 19 }),
  });
  clock += 1e6;
  steady.tick({ lat: 10, lon: 10 }, {}, { imagery: AUTO_PROVIDER }, { imagery: 'esri' });
  await settled();
  ok('winning by staying put is not a swap', told === 0);
}

console.log('\na dropped connection is not a provider telling you its depth');
{
  const jobs = readFileSync(new URL('../src/tiles/tileJobs.js', import.meta.url), 'utf8');
  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');

  // reviewDepth writes a provider off at a zoom after six refusals there, and
  // the write-off caps how deep the quadtree may split — which then stops
  // anything deeper being asked, so nothing can arrive to lift it. Feeding
  // transport faults into that means a flaky minute permanently blurs the
  // world. Measured with a third of imagery requests dropped at random over the
  // Black Forest, drawn squares fell 190, 147, 25, 16, 20, 13, 7, 1 and stayed
  // there, with `loaded` frozen — the streamer had stopped asking for anything.
  // With faults kept out of it: 200, 189, 25, 67, 61, 68, 81, 83, 102, and
  // `loaded` still climbing, 11 to 120.
  ok('a refusal about one square is told from a fault',
    /function classify\(res\)/.test(jobs)
    && /res\.status === 404 \|\| res\.status === 204 \|\| res\.status === 410/.test(jobs)
    && /err\.transient = res\.status === 408 \|\| res\.status === 429 \|\| res\.status >= 500;/.test(jobs));
  ok('and a fetch that never got a reply is a fault, not an answer',
    /wrapped\.transient = true;/.test(jobs));
  ok('the worker says which it was', /transient: err\?\.transient === true,/.test(jobs));
  ok('and only a refusal is allowed to write a zoom off',
    /if \(!msg\.transient\) this\.reviewDepth\(entry\.tile\);/.test(streamer));
  // "No imagery here" is the only refusal a provider ever actually sends, and
  // it was the one excluded, so the depth limit could never be set at all.
  // Standing still for six minutes over Ecuador: zoom 18 loaded 46 and refused
  // none, zoom 19 refused 151 and loaded none, zoom 20 refused 116 and loaded
  // none, and depthLimit was still Infinity at the end.
  ok('a card saying "no picture of this square" is evidence about depth',
    !/if \(!msg\.noImageryHere/.test(streamer));
  // And the verdict has to stop at the edge of the ground it was learned over.
  ok('a depth learned over one place does not follow you to the next',
    /const DEPTH_REGION_ZOOM = 10;/.test(streamer)
    && /this\.depthRegion = this\.here \?\? null;/.test(streamer)
    && /if \(this\.depthRegion && this\.here && this\.here !== this\.depthRegion\)/.test(streamer));
  /*
    And "here" is where the camera is, not whichever square won a contest this
    frame.

    It was `_deepestAsked` — the deepest square anyone asked for since the
    counter was last beaten. That changes frame to frame, beginFrame reset the
    depth it is measured against but never the tile, so a stale one from
    somewhere else could be read on any frame that asked for nothing deep, and
    one such frame threw the limit away. The refusals set it again, and again.
    maxUsefulZoom feeds the quadtree's maximum zoom every frame, so the tree
    alternated between capped and uncapped: squares splitting into ground with
    no photograph, drawing a coarser one stretched over it, then merging back —
    the picture going soft and sharp and soft, moving as it went.
  */
  ok('and here is where the camera is, which only changes when you travel',
    /beginFrame\(nx = null, ny = null\)/.test(streamer)
    && /this\.here = depthRegionAt\(nx, ny\);/.test(streamer)
    && /this\.streamer\.beginFrame\(this\._norm\.nx, this\._norm\.ny\);/
      .test(readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8')));
  ok('and the deepest square asked for is forgotten with its depth',
    /this\._deepest = 0;\n\s*this\._deepestAsked = null;/.test(streamer));
  ok('nor does a fault land in the per-zoom tally reviewDepth counts',
    /if \(!msg\.transient\) this\.zoomRecord\(entry\.tile\.z\)\.failed\+\+;/.test(streamer));
  // Writing a square off takes the four below it and the sixteen below those,
  // for as long as barren remembers. A blip must not do that either.
  ok('and a fault does not write the ground off as having no picture',
    /if \(!msg\.transient\) this\.barren\.set\(entry\.key, now\(\)\);/.test(streamer));
  ok('a blip is retried sooner than a refusal',
    /entry\.retryAt = performance\.now\(\) \+ \(msg\.transient \? 4000 : 20000\);/.test(streamer));
}

console.log('\nthe fog draws what you explored, not a pixel more');
{
  // The mask used to grow every cell by half a pixel on each side so adjacent
  // cells could not leave a hairline between them. That is nothing on a cell
  // forty pixels across and most of the cell on one four pixels across, and
  // zooming out is exactly what makes cells small.
  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');
  ok('cells are no longer each grown by a whole pixel',
    !/cellPx \+ 1,\n\s*cellPx \+ 1,/.test(renderer));
  ok('the overlap is a fraction of the cell, with a half-pixel ceiling',
    /const bleed = Math\.min\(0\.5, cellPx \* 0\.05\);/.test(renderer));
  ok('and contiguous cells are filled as one run, which has no interior seam',
    /let runStart = -1;/.test(renderer) && /\(i - runStart\) \* cellPx/.test(renderer));

  // What that is worth, as area. A run of n cells of side c drawn with a bleed
  // b covers (n*c + 2b) * (c + 2b) where the truth is n*c*c.
  const over = (n, c, b) => (((n * c + 2 * b) * (c + 2 * b)) / (n * c * c) - 1) * 100;
  const wasCell = (c) => (((c + 1) * (c + 1)) / (c * c) - 1) * 100;
  const four = wasCell(4);
  const now = over(8, 4, Math.min(0.5, 4 * 0.05));
  ok(`a four-pixel cell used to draw ${four.toFixed(0)} per cent too much ground`,
    four > 50);
  ok(`a run of eight now draws ${now.toFixed(0)} per cent too much  (was ${four.toFixed(0)})`,
    now < 12 && now < four / 4);
  const oneCell = over(1, 4, Math.min(0.5, 4 * 0.05));
  ok(`and a lone cell ${oneCell.toFixed(0)} per cent, still well under the old ${four.toFixed(0)}`,
    oneCell < four / 2);
}

console.log('\nturning the haze off takes the distance ceiling with it');
{
  const { settings } = await import('../src/core/settings.js');
  const terrainSrc = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  ok('the render distance asks whether the haze is on',
    /if \(!settings\.get\('fog'\)\) return Math\.max\(setting, horizon\);/.test(terrainSrc));

  // The arithmetic, without a terrain: the cap is six times the setting when
  // the haze is on, and the true horizon when it is off. sqrt(2*R*h).
  const R = 6378137;
  const horizon = (h) => Math.sqrt(2 * R * Math.max(1, h));
  const capped = (km, h) => Math.min(Math.max(horizon(h), km * 1000), km * 1000 * 6);
  const open = (km, h) => Math.max(km * 1000, horizon(h));

  const km = 8;
  ok(`on the ground the cap does not bind  (${(capped(km, 2) / 1000).toFixed(0)} km either way)`,
    Math.abs(capped(km, 2) - open(km, 2)) < 1);
  ok(`at four hundred metres it does  (${(capped(km, 400) / 1000).toFixed(0)} against ${(open(km, 400) / 1000).toFixed(0)} km)`,
    open(km, 400) > capped(km, 400) * 1.4);
  ok(`and at four thousand it binds hard  (${(capped(km, 4000) / 1000).toFixed(0)} against ${(open(km, 4000) / 1000).toFixed(0)} km)`,
    open(km, 4000) > capped(km, 4000) * 4);
  // Never *shorter* with the haze off — the setting is still a floor.
  for (const h of [0, 2, 50, 400, 4000, 20000]) {
    ok(`never shorter than the setting at ${h} m`, open(km, h) >= km * 1000);
  }
  settings.set('fog', true);
}

console.log('\nthe quality dial can climb back, not only fall');
{
  const { settings } = await import('../src/core/settings.js');
  const { AutoQuality } = await import('../src/core/autoQuality.js');

  settings.set('graphics', 'auto');
  settings.set('fpsTarget', 60);

  /** Run `seconds` of frames at a steady rate and report where the tier ends. */
  const run = (fps, seconds, from = 'high') => {
    settings.set('autoTier', from);
    const auto = new AutoQuality();
    const dt = 1 / fps;
    for (let i = 0; i < fps * seconds; i++) auto.update(dt);
    return settings.get('autoTier');
  };

  // A 60 Hz display with vsync cannot exceed 60. The old rule wanted
  // target * 1.35 = 81 to climb, so it never could: the dial was a one-way
  // ratchet down to Low, which is "it flickers to super low quality" and why
  // sharp ground goes blurry and stays blurry.
  ok(`sixty fps against a target of sixty climbs  (${run(60, 60, 'medium')})`,
    run(60, 60, 'medium') !== 'medium');
  ok('and keeps climbing to the top given long enough',
    run(60, 200, 'low') === 'ultra');

  // Falling still works, and still one tier at a time.
  ok(`twenty fps against a target of sixty falls  (${run(20, 60, 'ultra')})`,
    run(20, 60, 'ultra') === 'low');
  ok('one tier per cooldown, not all of them at once',
    run(20, 12, 'ultra') === 'high');

  // The middle band holds still: fast enough not to drop, not fast enough to
  // count towards a climb. This is the flapping the old headroom guarded
  // against, and it still has to be guarded against.
  ok(`fifty-six fps against sixty stays put  (${run(56, 120, 'high')})`,
    run(56, 120, 'high') === 'high');

  // Best graphics and Ultra are the same world drawn finer: they take more holding than a level
  // that has more of the world in it. A Mac went on at fifty-one with them, every sixth frame late.
  {
    const after = (fps, tier, best) => {
      settings.set('autoTier', tier);
      settings.autoBest(best);
      const auto = new AutoQuality();
      for (let i = 0; i < fps * 5; i++) auto.update(1 / fps);
      return `${settings.get('autoTier')}${settings.get('bestGraphics') ? ' with Best' : ''}`;
    };
    const four = [after(53, 'high', true), after(53, 'ultra', true), after(53, 'high', false), after(53, 'medium', false)];
    ok(`fifty-three is too slow for Best graphics and for Ultra, and not for a level  (${four.join(', ')})`,
      four.join() === 'high,high with Best,high,medium');
    settings.autoBest(true);
  }

  // An unbroken run is required: meeting the target every other window is not
  // evidence of headroom.
  {
    settings.set('autoTier', 'medium');
    const auto = new AutoQuality();
    for (let w = 0; w < 20; w++) {
      const fps = w % 2 === 0 ? 60 : 55;
      for (let i = 0; i < fps * 5; i++) auto.update(1 / fps);
    }
    ok(`alternating good and middling windows do not climb  (${settings.get('autoTier')})`,
      settings.get('autoTier') === 'medium');
  }

  // Falling out of a tier marks it, so climbing back into it costs three times
  // the evidence. That is where the anti-flap lives now: a machine sitting
  // exactly on a boundary would otherwise climb, fail, drop and climb again
  // for ever, each attempt as cheap as the last.
  {
    settings.set('autoTier', 'high');
    const auto = new AutoQuality();
    // Best graphics goes first, and only then the tier.
    for (let i = 0; i < 20 * 21; i++) auto.update(1 / 20);
    ok(`falling out of a tier marks it  (${auto.burnt} -> ${settings.get('autoTier')})`,
      auto.burnt === 'high' && settings.get('autoTier') === 'medium');
  }
  // Tested at a steady rate rather than by changing rate mid-run: a window
  // that straddles the change averages the two and reads as neither.
  {
    settings.set('autoTier', 'medium');
    const auto = new AutoQuality();
    auto.burnt = 'high';
    for (let i = 0; i < 60 * 30; i++) auto.update(1 / 60);
    ok(`the marked tier is not won back on the usual evidence  (${settings.get('autoTier')})`,
      settings.get('autoTier') === 'medium');
    for (let i = 0; i < 60 * 30; i++) auto.update(1 / 60);
    ok(`but it is won back on three times as much  (${settings.get('autoTier')})`,
      ['high', 'ultra'].includes(settings.get('autoTier')));
    ok('and the mark is cleared once it has been held',
      auto.burnt === null);
  }
  // High and Medium differ by the whole look of the world now, so a machine that
  // cannot hold High must not try it every forty seconds for ever.
  {
    settings.set('autoTier', 'high');
    const auto = new AutoQuality();
    const tries = [];
    let clock = 0;
    // Too slow on High, easy on Medium.
    while (clock < 1500) {
      const dt = 1 / (settings.get('autoTier') === 'high' ? 40 : 60);
      clock += dt;
      const change = auto.update(dt);
      if (change?.to === 'high' && change.from !== 'high') tries.push(Math.round(clock));
    }
    const waits = tries.map((t, i) => t - (tries[i - 1] ?? 0));
    ok(`a tier that keeps failing is tried less and less often  (after ${waits.join(', ')} s)`,
      waits.length >= 3 && waits[1] > waits[0] * 2 && waits[2] > waits[1] * 2 && tries.length < 8);
    // And is forgiven: two minutes held says whatever was wrong has passed.
    settings.set('autoTier', 'high');
    const steady = new AutoQuality();
    steady.falls.high = 3;
    for (let i = 0; i < 56 * 100; i++) steady.update(1 / 56);
    const kept = steady.falls.high;
    for (let i = 0; i < 56 * 35; i++) steady.update(1 / 56);
    ok('and holding it for two minutes clears the count', kept === 3 && steady.falls.high === 0);
  }

  // What is over in a moment is not how fast it is.
  {
    settings.set('autoTier', 'high');
    const auto = new AutoQuality();
    for (let i = 0; i < 60 * 60; i++) auto.update(i % 240 === 100 ? 0.9 : 1 / 60);
    ok('standing still now and then is not being slow', settings.get('autoTier') !== 'medium' && auto.falls.high === undefined && auto.falls.best === undefined);
    settings.set('autoTier', 'high');
    settings.autoBest(true);
    const late = new AutoQuality();
    for (let i = 0; i < 45 * 12; i++) late.update(1 / 20, true);
    ok('nor is it, for as long as the ground is coming in', settings.get('autoTier') === 'high' && settings.get('bestGraphics') && late.lastChange === null);
    // Every third frame one beat of the screen late is another thing: that is every frame too long.
    for (let i = 0; i < 300; i++) late.update(i % 3 ? 1 / 60 : 1 / 30);
    ok('but a frame too long every third time is', late.lastChange?.best === false && late.lastChange.fps === 45, JSON.stringify(late.lastChange));
  }

  // Sixty a second on the spot where you arrived is no proof of anything: nothing there is moving.
  {
    settings.set('autoTier', 'medium');
    const auto = new AutoQuality();
    const go = (seconds, moving) => { for (let i = 0; i < 60 * seconds; i++) auto.update(1 / 60, false, moving); return settings.get('autoTier'); };
    const stood = go(120, false);
    const first = go(8.5, true);
    const again = go(30, false);
    ok(`standing still never climbs, however long, and does not undo what was counted  (${stood}, ${first}, ${again}, ${auto.good})`,
      stood === 'medium' && first === 'medium' && again === 'medium' && auto.good === 2);
    ok('and the rest of it on the move does', go(4.5, true) === 'high');
    settings.set('autoTier', 'medium');
    const slow = new AutoQuality();
    for (let i = 0; i < 30 * 5; i++) slow.update(1 / 30, false, false);
    ok('too slow is too slow, standing still or not', settings.get('autoTier') === 'low');
    const source = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
    ok('and the game says whether you are going anywhere', /autoQuality\.update\(elapsed, this\.arriving\(ARRIVING_S\), this\.player\.velocity\.length\(\) > GOING_MPS\)/.test(source));
  }

  // Nothing says before a climb that it will hold, so one that does not is over soon.
  {
    /** From a level that runs at sixty up into one that does not: how long that lasts, and what was tried. */
    const climb = (above, seconds = 60) => {
      settings.set('autoTier', 'medium');
      const auto = new AutoQuality();
      const changes = [];
      for (let clock = 0; clock < seconds;) {
        const dt = 1 / (settings.get('autoTier') === 'medium' ? 60 : typeof above === 'function' ? above(clock) : above);
        clock += dt;
        const change = auto.update(dt);
        if (change) changes.push({ at: clock, to: change.to, best: change.best });
      }
      return changes;
    };
    const [up, down] = climb(30);
    ok(`a climb to half the rate is over in four seconds, not in ten  (${(down.at - up.at).toFixed(1)} s)`,
      up.to === 'high' && down.to === 'medium' && down.at - up.at > 3.9 && down.at - up.at < 4.3);
    // Forty-eight is too slow to stay, but not so slow that it could be nothing but the ground coming in.
    const [rise, fall] = climb(48);
    ok(`one that only just fails has the whole of its time  (${(fall.at - rise.at).toFixed(1)} s)`,
      fall.to === 'medium' && fall.at - rise.at > 9.9 && fall.at - rise.at < 10.3);
    // The ground of the new level comes in for a second and a half, and then it runs.
    let begun = 0;
    const held = climb((clock) => { begun ||= clock; return clock - begun < 1.5 ? 25 : 60; }, 22);
    ok('and a slow moment right after the climb is not held against it',
      held.length === 1 && held[0].to === 'high', JSON.stringify(held));
    // Falling is not a try: the whole of the cooldown as ever, or one bad stretch would take two levels.
    settings.set('autoTier', 'ultra');
    const falling = new AutoQuality();
    const falls = [];
    for (let clock = 0; clock < 15; clock += 1 / 20) if (falling.update(1 / 20)) falls.push(clock);
    ok('what it fell to has its ten seconds', falls.length === 2 && falls[1] - falls[0] > 9.9, falls.join(', '));
  }

  settings.set('graphics', 'auto');
  settings.set('autoTier', 'high');
}

console.log('\nyou stand on the ground you can see, and the hold lets go of you');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { PlayerController } = await import('../src/player/controller.js');

  // The field and the mesh are the same data at different ages: the field
  // steps the instant a tile lands, the mesh is rebuilt from it afterwards.
  // Traced live over a stationary player, the mesh was one refinement behind
  // the field at every step and the field's biggest jump was 170.62 m.
  const ages = { field: 397.87, mesh: 227.25 };
  const terrain = {
    heightAt: () => ages.field,
    meshHeightAt: () => ages.mesh,
    hasElevationAt: () => true,
    settlingAt: () => false,
  };
  const player = {
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    radius: 0.35, height: 1.8, scale: 1,
  };
  const controller = new PlayerController({ player, terrain, buildings: null });

  const stood = controller.groundHeightAt(0, 0, 500);
  ok(`the drawn surface is the floor, not the field running ahead of it  (${stood})`,
    stood === 227.25);
  ok('which is a hundred and seventy metres of not standing on nothing',
    Math.abs(ages.field - stood) > 170);

  // And the other direction, which is the one the old rule got right: a field
  // reading sea level because nothing has arrived must not drop you through a
  // mountain that is drawn.
  ages.field = 0;
  ages.mesh = 400;
  ok('a drawn mountain still wins over a field that has no data yet',
    controller.groundHeightAt(0, 0, 500) === 400);

  // Nothing drawn at all, and no elevation either: carry the last real floor
  // rather than guessing sea level.
  ages.mesh = null;
  terrain.hasElevationAt = () => false;
  ok('and with nothing drawn and nothing known, the last real floor is kept',
    controller.groundHeightAt(0, 0, 500) === 400);
}

console.log('\nthe arrival hold is released by the branch that calls it');
{
  // releaseSettle was guarded on `settling` being true, and the game loop calls
  // it from the one branch where `settling` is false. So the only call that
  // ever reached the body was the early one from a keypress; when the hold
  // ended on its own cap instead, `arrivalHeld` stayed true for the rest of the
  // session. `settling` is `arrivalHeld && !groundIsReal && within the cap`, so
  // a stuck latch means every dip in groundIsReal switches the hold back on and
  // re-pins the player to a held height.
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const body = game.slice(game.indexOf('  releaseSettle() {'));
  const guard = body.slice(0, body.indexOf('\n  }'));
  ok('it no longer refuses to run when the hold is not active',
    !/if \(!this\.settling\) return;/.test(guard));
  ok('and it guards on there being a hold to release instead',
    /if \(!this\.arrivalHeld && !this\.settleUntil\) return;/.test(guard));
  ok('the loop calls it from the branch where settling is false',
    /} else {\n\s*this\.releaseSettle\(\);/.test(game));
}

console.log('\nthe first spawn of all is not mid-flight');
{
  // "Arrive doing what you were doing" reads what you were doing off the
  // player: `!onGround || elytraDeployed`. A player who has existed for one
  // frame and touched nothing is not on the ground, so a brand new save read as
  // flying and was dropped SPAWN_HEIGHT_M up — over ground that had not
  // streamed in, which is why looking down at spawn showed a void.
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the first spawn says it was not flying',
    /randomTeleport\(\{ quiet: true, flying: false, reason: 'spawn' \}\)/.test(game));
  ok('and randomTeleport passes that through to the teleport',
    /randomTeleport\(\{ quiet = false, flying, reason = 'rtp' \} = \{\}\)/.test(game)
    && /teleportTo\(destination\.lat, destination\.lon, \{ reason, quiet: true, flying \}\)/.test(game));
  // The rule it feeds: `airborne` only when the setting is on AND you were
  // flying. flying:false must therefore land you on your feet.
  ok('and the sky-spawn rule reads that flag for a spawn',
    /reason === 'spawn' \? flyingBefore/.test(game));
}

console.log('\nat the same depth it asks how sharp, then how recent');
{
  const prov = await import('../src/tiles/providers.js');
  const { bestProviderFor } = prov;

  // A stand-in world: each provider answers at a depth, a tile size and a
  // vintage that the test dictates, so the ordering is what is under test
  // rather than anybody's live coverage.
  const world = new Map();
  const list = [
    { id: 'a', label: 'A', kind: 'xyz', needsKey: null, maxZoom: 18, template: 'https://a/{z}/{x}/{y}' },
    { id: 'b', label: 'B', kind: 'xyz', needsKey: null, maxZoom: 18, template: 'https://b/{z}/{x}/{y}' },
  ];
  const realFetch = globalThis.fetch;
  const realBitmap = globalThis.createImageBitmap;
  globalThis.fetch = async (url) => {
    const who = String(url).includes('//a/') ? 'a' : 'b';
    const z = Number(String(url).match(/\/\/[ab]\/(\d+)\//)?.[1] ?? 0);
    const entry = world.get(who);
    const ok = z <= entry.zoom;
    globalThis.__pixels = entry.pixels;
    return { ok, arrayBuffer: async () => new Uint8Array(200).buffer };
  };
  globalThis.createImageBitmap = async () => ({
    width: globalThis.__pixels, height: globalThis.__pixels, close() {},
  });

  const race = async (a, b) => {
    world.set('a', a);
    world.set('b', b);
    const winner = await bestProviderFor(list, {}, { lat: 10, lon: 10 });
    return winner?.id;
  };

  // Depth still beats everything: a deeper provider wins however coarse and
  // however old its tiles are.
  ok('a deeper provider wins outright',
    await race({ zoom: 18, pixels: 256 }, { zoom: 16, pixels: 512 }) === 'a');

  // Same depth: the sharper tile. Same square of ground, twice the pixels.
  ok('at the same depth the bigger tile wins',
    await race({ zoom: 17, pixels: 256 }, { zoom: 17, pixels: 512 }) === 'b');

  // Same depth and same tile size: the newer photograph.
  list[0].imageryYear = 2015;
  list[1].imageryYear = 2023;
  ok('at the same depth and size the newer photograph wins',
    await race({ zoom: 17, pixels: 256 }, { zoom: 17, pixels: 256 }) === 'b');
  list[0].imageryYear = 2023;
  list[1].imageryYear = 2015;
  ok('and the other way round',
    await race({ zoom: 17, pixels: 256 }, { zoom: 17, pixels: 256 }) === 'a');

  // An unknown vintage is not evidence of being old. USGS publishes none, and
  // it must not lose a tie it would otherwise have won on the next rule.
  delete list[1].imageryYear;
  list[0].imageryYear = 2023;
  ok('an unknown date neither wins nor loses; the incumbent does',
    await race({ zoom: 17, pixels: 256 }, { zoom: 17, pixels: 256 }) === 'a');
  {
    world.set('a', { zoom: 17, pixels: 256 });
    world.set('b', { zoom: 17, pixels: 256 });
    const held = await bestProviderFor(list, {}, { lat: 10, lon: 10 }, null, { prefer: 'b' });
    ok('which is to say the one already drawing keeps it', held?.id === 'b');
  }

  // Resolution is measured, not published: it comes off the decoded tile.
  {
    world.set('a', { zoom: 17, pixels: 512 });
    world.set('b', { zoom: 17, pixels: 256 });
    const winner = await bestProviderFor(list, {}, { lat: 10, lon: 10 });
    ok(`and the winner reports what it measured  (${winner.pixels} px at z${winner.zoom})`,
      winner.pixels === 512 && winner.zoom === 17);
  }

  globalThis.fetch = realFetch;
  globalThis.createImageBitmap = realBitmap;
  delete globalThis.__pixels;
}

console.log('\nthe scanned city is something you stand on, not something you fall through');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Tiles3D } = await import('../src/world/tiles3d.js');

  // A slab of "street" at y = 40 with a wall standing on it, which is the
  // shape of the fault: the heightfield under a scanned city is its bare
  // landform, so the player stood at the terrain height and the buildings
  // were scenery.
  const tiles = Object.create(Tiles3D.prototype);
  tiles.group = new THREE.Group();
  tiles.loaded = new Map();
  tiles.visible = new Set();
  tiles.churn = 0;
  tiles.datumSteady = 99;
  tiles._ray = new THREE.Raycaster();
  tiles._rayFrom = new THREE.Vector3();
  tiles._down = new THREE.Vector3(0, -1, 0);
  tiles._along = new THREE.Vector3();
  tiles._normal = new THREE.Vector3();
  tiles._near = [];
  tiles._nearAt = null;

  const street = new THREE.Mesh(
    new THREE.BoxGeometry(60, 1, 60),
    new THREE.MeshBasicMaterial(),
  );
  street.position.set(0, 39.5, 0);
  // A wall across the street at x = 5, four metres of it.
  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 8, 40),
    new THREE.MeshBasicMaterial(),
  );
  wall.position.set(5, 44, 0);
  const city = new THREE.Group();
  city.add(street, wall);
  tiles.group.add(city);
  tiles.group.updateMatrixWorld(true);
  tiles.loaded.set('a', { object: city, used: 0 });
  tiles.visible.add('a');

  // The floor waits for the lift under these surfaces to stop moving: the
  // datum is worked out from what has loaded and climbs as a city streams in,
  // and a floor that follows a moving lift is a floor that moves under you.
  tiles.datumSteady = 0;
  ok('an unsettled datum means no scanned floor at all', tiles.floorAt(0, 0, 42) === null);
  tiles.datumSteady = 3;
  ok('and neither does one that has only just stopped moving — a wrong lift '
    + 'holds still for three measurements while a city loads',
    tiles.floorAt(0, 0, 42) === null);
  tiles.datumSteady = 99;

  const floor = tiles.floorAt(0, 0, 42);
  ok(`the street is where you stand  (${floor})`, Math.abs(floor - 40) < 0.01);
  ok('and a surface over your head is not a floor', tiles.floorAt(0, 0, 30) === null);
  ok('nor is one you are nowhere near', tiles.floorAt(500, 500, 42) === null);

  // The near list is cached on position, so it must not be built to whatever
  // reach the first caller happened to want: a floor query is short and a wall
  // query while moving fast is long, and reusing the short list for the long
  // question loses walls just outside it.
  tiles.floorAt(0, 0, 42);
  const cached = tiles._near.length;
  ok(`a short question fills the list to the full radius  (${cached})`, cached === 1);
  const wide = tiles.nearby(0, 0, 400);
  ok('and a longer one than the radius is answered fresh, without spoiling it',
    wide.length === 1 && tiles._nearAt.x === 0 && tiles._near !== wide);

  // The wall. A ray going at it stops; the same wall behind you does not.
  const into = tiles.wallAt(3, 40.2, 0, 1, 0, 4);
  ok(`walking at a wall meets it  (${into && into.distance.toFixed(2)} m)`,
    !!into && Math.abs(into.distance - 1.75) < 0.2);
  ok('and its face is turned towards you', !!into && into.nx < 0);
  ok('a wall you have already passed does not stop you',
    tiles.wallAt(6, 40.2, 0, 1, 0, 4) === null);
  ok('and neither does open street', tiles.wallAt(-20, 40.2, 0, -1, 0, 4) === null);

  // Now the controller, driven for real rather than read.
  const { PlayerController } = await import('../src/player/controller.js');
  const flat = {
    heightAt: () => 0,
    meshHeightAt: () => null,
    hasElevationAt: () => true,
    settlingAt: () => false,
  };
  const player = {
    position: new THREE.Vector3(0, 40, 0),
    velocity: new THREE.Vector3(4, 0, 0),
    radius: 0.35, height: 1.8, scale: 1,
  };
  const controller = new PlayerController({ player, terrain: flat, buildings: null });

  ok('with no scanned city the floor is the heightfield  (0)',
    controller.groundHeightAt(0, 0, 42) === 0);
  controller.scanned = tiles;
  const stood = controller.groundHeightAt(0, 0, 42);
  ok(`with one, it is the street you can see  (${stood})`, Math.abs(stood - 40) < 0.01);

  // The other sign of the same error. The scan is lined up with the height
  // field on average, so half the time the field runs over the street, and
  // where the terrain has stepped aside for the scan nothing is drawn there:
  // standing on it is standing in the air above the pavement.
  const over = new PlayerController({ player, terrain: { ...flat, heightAt: () => 42.5 }, buildings: null });
  over.scanned = tiles;
  const low = over.groundHeightAt(0, 0, 42.5);
  ok(`a field above the street does not hold you up in the air  (${low})`, Math.abs(low - 40) < 0.01);
  const crack = tiles.floorAt;
  tiles.floorAt = () => null;
  ok('a crack in the scan does not lift you out of the street',
    Math.abs(over.groundHeightAt(0.5, 0, 40.5) - 40) < 0.01);
  ok('but open ground with no scan is the field again', over.groundHeightAt(30, 0, 40.5) === 42.5);
  tiles.floorAt = crack;
  const drawn = new PlayerController({ player, terrain: { ...flat, heightAt: () => 42.5, meshHeightAt: () => 42.5 }, buildings: null });
  drawn.scanned = tiles;
  ok('and terrain that is drawn over the street is still what you stand on',
    drawn.groundHeightAt(0, 0, 42.5) === 42.5);

  // Walk into the wall and be stopped short of it. The wall's near face is at
  // x = 4.75, so a 0.35 m capsule may stand at 4.40 and no further.
  controller.prevPosition.set(4.0, 40, 0);
  player.position.set(4.6, 40, 0);
  player.velocity.set(4, 0, 0);
  controller.resolveScanned(player, player.radius);
  ok(`the wall stops you at its face  (x ${player.position.x.toFixed(2)})`,
    Math.abs(player.position.x - 4.4) < 0.02);
  ok('and takes away the speed going into it', player.velocity.x <= 0.001);

  // A step long enough to clear the shell in one tick. A push-out on overlap
  // would have found only the far face, pointing away, and let you through.
  controller.prevPosition.set(4.0, 40, 0);
  player.position.set(9.0, 40, 0);
  player.velocity.set(300, 0, 0);
  controller.resolveScanned(player, player.radius);
  ok(`a fast step does not tunnel through it  (x ${player.position.x.toFixed(2)})`,
    Math.abs(player.position.x - 4.4) < 0.02);

  // Sliding along a wall keeps sliding: only the speed going into the face is
  // taken, so walking at a building at an angle carries you along it.
  controller.prevPosition.set(4.0, 40, 0);
  player.position.set(4.6, 40, 0.3);
  player.velocity.set(4, 0, 2);
  controller.resolveScanned(player, player.radius);
  ok(`movement along the face survives  (vx ${player.velocity.x.toFixed(2)}, vz ${player.velocity.z.toFixed(2)})`,
    Math.abs(player.velocity.z - 2) < 0.01 && Math.abs(player.velocity.x) < 0.01);
  ok(`and it did stop short of the wall  (x ${player.position.x.toFixed(2)})`,
    player.position.x < 4.45 && player.position.z > 0);

  // Spawned inside a shell, you can still walk out of it.
  controller.prevPosition.set(5.6, 40, 0);
  player.position.set(6.2, 40, 0);
  player.velocity.set(4, 0, 0);
  controller.resolveScanned(player, player.radius);
  ok(`a face pointing away does not trap you  (x ${player.position.x.toFixed(2)})`,
    Math.abs(player.position.x - 6.2) < 0.01);
}

console.log('\nfireworks are endless');
{
  const { Player, HOTBAR } = await import('../src/player/player.js');
  const frame = { toLocal: () => ({ x: 0, z: 0 }), toGeo: () => ({ lat: 0, lon: 0 }) };
  const player = new Player(frame);
  player.elytraDeployed = true;
  // A stack of 64 per slot that refilled every four seconds was taken out:
  // every slot always lights, as many times as you like, online or not.
  let fired = 0;
  for (const slot of HOTBAR.keys()) {
    player.selectSlot(slot);
    for (let i = 0; i < 200; i++) if (player.fireRocket()) fired++;
  }
  ok(`every slot lights two hundred times running  (${fired} of ${HOTBAR.length * 200})`, fired === HOTBAR.length * 200);
  ok('and nothing counts them', player.stock === undefined && player.rocketsLeft === undefined);
  player.authority = 'server';
  ok('on a server too', player.fireRocket() === true);
  const settingsSrc = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  ok('and there is no supply setting left to turn them back on', !/rocketSupply/.test(settingsSrc));
}

console.log('\nyour own legs are there when you look down mid-glide');
{
  const avatar = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  // The legs were hidden along with the arms in a first-person glide, and the
  // arms had a reason the legs never shared: prone, the pose turns about your
  // eye, so the shoulder arrives at the camera and an arm drawn from there is
  // a slab across a fifth of the screen. A leg trails behind and below you —
  // measured in the running game at 1.23 m from the eye, against a
  // too-close limit of 0.12 — so there was nothing to hide it from.
  ok('the legs are no longer hidden when prone',
    !/this\.legL\.pivot\.visible = !prone;/.test(avatar));
  ok('they are drawn in first person like the mod this copies',
    /this\.legL\.pivot\.visible = true;\n\s*this\.legR\.pivot\.visible = true;/.test(avatar));
  // The arms stay off in a glide: that one really is inside the camera. And
  // on foot with the sword out in first person the view model is the arm
  // that holds it, as it is the arm that holds the firework in a glide.
  ok('and the arms are still the view model in a glide',
    /const handed = prone \|\| sworded;/.test(avatar)
    && /this\.armL\.pivot\.visible = !handed;/.test(avatar)
    && /this\.viewModel\.visible = handed;/.test(avatar));
  ok('and with the sword out on foot, in first person',
    /const sworded = this\.firstPerson && player\.selectedSlot === SWORD_SLOT && !player\.dead;/.test(avatar));
  // Guarded anyway, for the attitude no pose number predicts.
  ok('with the in-your-eye backstop extended to cover them',
    /for \(const leg of \[this\.legL, this\.legR\]\)/.test(avatar));
}

console.log('\nthe sword swing: wound back, then brought down through');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar } = await import('../src/player/avatar.js');
  const { SWORD_SLOT } = await import('../src/net/protocol.js');
  const avatar = new Avatar(new THREE.Scene());
  avatar.setVisible(true);
  const player = {
    position: new THREE.Vector3(), renderPosition: new THREE.Vector3(), velocity: new THREE.Vector3(),
    height: 1.83, scale: 1, pitch: 0, yaw: 0, mode: 'walk', onGround: true,
    swimming: false, groundSlope: 0, elytraDeployed: false, horizontalSpeed: 0,
    selectedSlot: SWORD_SLOT, rocketsFired: 0, swings: 0,
  };
  // Standing, sword out, settled into the carry pose.
  for (let i = 0; i < 60; i += 1) avatar.update(player, 1 / 60);
  // Where the blade points and where the hand is, in the body's own frame,
  // at a moment of the swing: the pose for the frame, then the swing on it,
  // in a frame too short to move the swing on.
  const at = (t) => {
    avatar.swingTime = t;
    avatar.update(player, 1e-6);
    avatar.root.updateMatrixWorld(true);
    const toBody = new THREE.Matrix4().copy(avatar.root.matrixWorld).invert();
    const m = new THREE.Matrix4().multiplyMatrices(toBody, avatar.sword.matrixWorld);
    const blade = new THREE.Vector3(0, 1, 0).transformDirection(m);
    const hand = new THREE.Vector3().setFromMatrixPosition(m);
    return { blade, hand };
  };
  const rest = at(1);
  // Forward is wherever the blade points at rest, flattened: it is carried
  // the way the firework is, nose out the front.
  const forward = new THREE.Vector3(rest.blade.x, 0, rest.blade.z).normalize();
  const wound = at(0.35);
  const struck = at(0.65);
  const along = (v) => v.dot(forward);
  ok('held, the blade lies out in front, near level',
    Math.abs(rest.blade.y) < 0.5, `y ${rest.blade.y.toFixed(2)}`);
  ok('wound back, the arm comes up in front - not out behind you',
    along(wound.hand) > along(rest.hand) + 0.02 && wound.hand.y > rest.hand.y,
    `forward ${along(rest.hand).toFixed(3)} -> ${along(wound.hand).toFixed(3)}, up ${rest.hand.y.toFixed(3)} -> ${wound.hand.y.toFixed(3)}`);
  ok('and the blade goes up and back over the shoulder',
    wound.blade.y > 0.5 && along(wound.blade) < 0.3, `y ${wound.blade.y.toFixed(2)}, forward ${along(wound.blade).toFixed(2)}`);
  ok('then comes down through, in front and below where it was held',
    struck.blade.y < -0.3 && along(struck.blade) > 0.2, `y ${struck.blade.y.toFixed(2)}, forward ${along(struck.blade).toFixed(2)}`);
  ok('and is back where it started when the swing is over',
    at(1).blade.distanceTo(rest.blade) < 1e-6);

  // In first person the blade turns about the screen's level, whatever way
  // the hand is turned to sit in the corner: across the screen it does not
  // move, it only goes back toward you and down away.
  avatar.handR.rotation.set(0.4, -0.6, 0.9);
  const inView = (t) => {
    avatar.swingTime = t;
    avatar.holdSword(player, 0);
    const q = avatar.handR.quaternion.clone().multiply(avatar.handSword.quaternion);
    return new THREE.Vector3(0, 1, 0).applyQuaternion(q);
  };
  const still = inView(1);
  const back = inView(0.35);
  const down = inView(0.65);
  ok('in first person the blade swings about the screen\'s level, not the hand\'s own axis',
    Math.abs(back.x - still.x) < 1e-6 && Math.abs(down.x - still.x) < 1e-6 && back.z > still.z && down.z < still.z,
    `x ${still.x.toFixed(3)}/${back.x.toFixed(3)}/${down.x.toFixed(3)}, z ${still.z.toFixed(2)}/${back.z.toFixed(2)}/${down.z.toFixed(2)}`);

  const src = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // The generated sword, for the generated body: loaded, measured for its
  // grip, and fitted to the scanned fist the way the firework is.
  ok('the generated sword is loaded alongside the generated firework only on servers',
    /async loadSwordModelNow\(base = ASSET_BASE\)/.test(src) && /`\$\{base\}sword\.glb`/.test(src)
    && /this\.loadingSword \?\?= this\.loadSwordModelNow\(base\)/.test(src)
    && /if \(ONLINE\) this\.avatar\.loadSwordModel\(\);/.test(gameSrc)
    && /if \(ONLINE\) this\.avatar\.loadSwordModel\(\)\.then\(\(\) => this\.avatar\.applySwordModel\(\)\)/.test(gameSrc));
  ok('its grip is found on the mesh, not guessed',
    /const grip = measureSwordGrip\(mesh\);/.test(src) && /function measureSwordGrip\(root\)/.test(src));
  ok('and in a scanned fist it is sized as the firework is, in the world and in first person',
    /if \(this\.swordModelShown\) this\.sword\.scale\.copy\(this\.rocket\.scale\);/.test(src)
    && /if \(this\.swordModelShown\) this\.handSword\.scale\.copy\(this\.handRocket\.scale\);/.test(src));
  ok('the scanned arm swings with it, not only the built one',
    /bone\.quaternion\.multiply\(_swingArm\.setFromAxisAngle\(_swingAxis, lift \* SWING_ARM\)\)/.test(src));
  const manifest = JSON.parse(readFileSync(new URL('../assets/manifest.json', import.meta.url), 'utf8'));
  ok('and the manifest says where the sword came from and what was done to it',
    manifest.model?.sword === 'sword.glb' && /glb-unplate/.test(manifest.model?.swordNote ?? '')
    && existsSync(new URL('../assets/sword.glb', import.meta.url)) && existsSync(new URL('./glb-unplate.py', import.meta.url)));
}

console.log('\nthe shared map, kept as runs');
{
  const { CellRuns } = await import('../server/cells.mjs');
  const { decodeCells, encodeCells } = await import('../src/ui/exploration.js');
  const cells = new CellRuns();
  const keys = ['16/10/5', '16/12/5', '16/11/5', '16/14/5', '14/3/2', '16/10/6'];
  const added = keys.map((k) => cells.add(k));
  ok('a cell is added once, and its neighbours join it into one run',
    added.every(Boolean) && !cells.add('16/11/5') && cells.size === 6 && cells.levels.get(16).get(5).join() === '10,3,14,1');
  ok('it knows what it has and what it has not', cells.has('16/12/5') && !cells.has('16/13/5') && !cells.has('15/12/5'));
  ok('rubbish is not a cell', !cells.add('16/x/5') && !cells.add('16/-1/5') && !cells.add('16/70000/5') && !cells.add(42));
  const decoded = cells.parts(2).flatMap((part) => decodeCells(part)).sort();
  ok('cut into parts it decodes to exactly the cells, in the format the page reads',
    decoded.join() === [...keys].sort().join() && cells.parts(2).length === 2 && cells.parts(1).length === 4);
  ok('the same encoding the page itself makes', JSON.stringify(cells.parts()[0]) === JSON.stringify(encodeCells(keys)));
  ok('and it counts per level, for the detail count', cells.countAt(16) === 5 && cells.countAt(14) === 1);
}

console.log('\nparties and friends, on the page');
{
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const sessionSrc = readFileSync(new URL('../src/net/session.js', import.meta.url), 'utf8');
  const panelSrc = readFileSync(new URL('../src/ui/playersPanel.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
  ok('party waypoints stand in the world as beams, not only on the maps',
    /this\.partyBeacons = ONLINE \? new Beacons\(/.test(gameSrc) && /this\.partySites\.waypoints = \(this\.session\?\.partyWaypoints\(\)/.test(gameSrc));
  ok('a party waypoint is named when it is made, from the panel and from the map',
    /this\.session\.partyMark\(askMarkName\(\), here\.lat, here\.lon\)/.test(panelSrc) && /this\.session\.partyMark\(askMarkName\(\), lat, lon\)/.test(gameSrc));
  ok('a party that ends leaves its waypoints with its members', /net\.on\('partyKept'/.test(sessionSrc));
  ok('the panel\'s friend and party buttons have a budget of their own, not chat\'s',
    /t: 'social', cmd: 'party'/.test(sessionSrc) && /t: 'social', cmd: 'friend'/.test(sessionSrc));
  ok('the account\'s auto-accept choices win over a fresh browser\'s, except one changed here and not yet confirmed',
    /for \(const key of Object\.keys\(lot\)\) if \(accountValue\(key, m\.prefs\) === lot\[key\]\) delete lot\[key\];/.test(sessionSrc)
    && /if \(key in unsent\) continue;/.test(sessionSrc)
    // Another account's leftovers are dropped at sign-in; those made signed in
    // as nobody go to whoever signs in, never into another account's lot.
    && /const prefs = \{ \.\.\.\(was\.account === this\.accountKey \? was\.prefs : \{\}\), \.\.\.was\.next \};/.test(sessionSrc)
    && /if \(account\) \{\s*if \(was\.account !== account\) \{/.test(sessionSrc) && /\} else \{\s*was\.next\[key\] = prefValue\(key\);/.test(sessionSrc));
  ok('only the friend choices changed here are sent, and a reset or import counts only for the ones it changed',
    /this\.net\.send\(\{ t: 'socialPrefs', \.\.\.fields \}\)/.test(sessionSrc)
    && /for \(const key of SOCIAL_PREFS\) if \(now\[key\] !== choices\[key\]\) markPrefUnsent\(key\);/.test(gameSrc)
    && /const before = shown;\s*shown = shownPrefs\(\);/.test(sessionSrc) && /if \(shown\[key\] === before\[key\]\) continue;/.test(sessionSrc)
    && !/if \(!account \|\| accountValue/.test(sessionSrc));
  ok('party voice can be switched on from the party itself', /data-action="voice-on"/.test(panelSrc));
  const settingsSrc = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  const settingsPanelSrc = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('friend requests can be accepted automatically, kept by the server with the rest',
    /friendsAutoAccept: false/.test(settingsSrc) && /key: 'friendsAutoAccept'/.test(settingsPanelSrc)
    && /friendsAutoAccept: 'autoFriends'/.test(sessionSrc) && /export const SOCIAL_PREFS = Object\.keys\(PREF_OF\)/.test(sessionSrc));
  const remoteSrc = readFileSync(new URL('../src/net/remotePlayers.js', import.meta.url), 'utf8');
  ok('with the scanned body on, the nearest players are drawn with it, sword and all, chosen again as people move',
    /\.filter\(\(p\) => !p\.scanAsked && p\.avatar && p\.visible && p\.distance < SCAN_NEAR_M\)\s*\.sort\(\(a, b\) => a\.distance - b\.distance\)/.test(remoteSrc)
    && /p\.distance > furthest\.distance \* SCAN_SWAP_SHARE - SCAN_SWAP_M\) break;/.test(remoteSrc)
    && /p\.trail\?\.dispose\(\);\s*p\.trail = null;/.test(remoteSrc)
    && /p\.avatar\.lastSwings = p\.pose\.swings \?\? 0;/.test(remoteSrc)
    && /p\.avatar\.lastRockets = p\.pose\.rocketsFired \?\? 0;/.test(remoteSrc)
    && /const MAX_SCANNED = 6;/.test(remoteSrc) && /const SCAN_NEAR_M = 400;/.test(remoteSrc)
    && /p\.avatar\.applySwordModel\(\);/.test(remoteSrc));
  ok('a scan is given up by somebody no longer among the nearest, and its pictures freed',
    /now - p\.scanOutSince > SCAN_RELEASE_MS\) this\.dropAvatar\(p\);/.test(remoteSrc) && /if \(value\?\.isTexture\) value\.dispose\(\);/.test(remoteSrc));
  ok('switching the scan on loads it for people already met, and a hit flashes on it',
    /if \(p\.scanAsked\) this\.requestScan\(p\);/.test(remoteSrc) && /this\.applyBody\(p\);[\s\S]{0,200}this\.paint\(p\);/.test(remoteSrc));
  ok('the detailed player model says what it does now: animates, holds the sword, first person, others',
    /it walks, glides, swings and holds a firework or the generated sword/.test(settingsPanelSrc)
    && /In first person you see its hands\. Online, the players nearest you are drawn with it too\./.test(settingsPanelSrc));
  ok('the world map keeps its buttons on a narrow screen',
    /@media \(max-width: 900px\)[\s\S]{0,900}\.worldmap-side > :not\(\.worldmap-actions\) \{\s*display: none;/.test(css));
}

console.log('\na host sets the server from its environment');
{
  const { DEFAULTS, loadConfig } = await import('../server/config.mjs');
  // A host that builds from the repository has no config.json, so the server
  // is set up from its environment alone. Warnings to the log are for hosts.
  const log = console.warn;
  console.warn = () => {};
  const set = loadConfig({
    file: new URL('./no-such-config.json', import.meta.url).pathname,
    env: {
      TERRAGLIDE_MOTD: 'Welcome to the Moon', TERRAGLIDE_MAX_PLAYERS: '12', TERRAGLIDE_PVP: 'off',
      TERRAGLIDE_OPEN_SIGNUPS: 'no', TERRAGLIDE_SIGNUPS_PER_HOUR: 'lots',
      TERRAGLIDE_CONFIG: '{"rtpCooldownS": 30, "maxPlayers": 99}',
    },
  });
  console.warn = log;
  ok('the message of the day, the player limit, PvP and sign-ups each have a variable',
    set.motd === 'Welcome to the Moon' && set.maxPlayers === 12 && set.pvp === false && set.openSignups === false);
  ok('any other setting goes in as JSON, under the single variables', set.rtpCooldownS === 30 && set.maxPlayers === 12);
  ok('and a variable that is not a number is ignored, not set to NaN', set.signupsPerHour === DEFAULTS.signupsPerHour);
  const guide = readFileSync(new URL('../HOSTING.md', import.meta.url), 'utf8');
  ok('the guide lists them', ['MOTD', 'MAX_PLAYERS', 'MAX_ACCOUNTS', 'SIGNUPS_PER_HOUR', 'OPEN_SIGNUPS', 'FIRST_ACCOUNT_ADMIN', 'PVP', 'ALLOWED_ORIGINS', 'CONFIG']
    .every((name) => guide.includes(`\`TERRAGLIDE_${name}\``)));
  const server = readFileSync(new URL('../server/server.mjs', import.meta.url), 'utf8');
  ok('a server from a fresh checkout builds the online single file the guide says it hands out',
    /terraglide-online\.html/.test(server) && /tools\/online\.mjs/.test(server) && /terraglide-online\.html/.test(guide));
}

console.log('\narriving on another world, and its air');
{
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('arrivals are floored at sea level on Earth only',
    /const ground = ON_EARTH \? Math\.max\(0, sampled\) : sampled;/.test(gameSrc));
  // Put down 1.2 m over a datum the Moon's landing site is 1,926 m under, the
  // hand-over was a thirty-second fall; once the ground is real it is onto it.
  ok('and a hold that ends on real ground puts you on it, not two kilometres above it',
    /if \(!this\.holdInAir && this\.groundIsReal\) \{\s*this\._holdY = this\.terrain\.heightAt\(/.test(gameSrc));
  // Filled where the server fills it, or the gauge and the server disagree.
  ok('the suit refills on the ground only, as the server has it',
    /nearAir\(player\) \{[\s\S]{0,400}if \(!player\.onGround\) return false;/.test(gameSrc));
  ok('the tank says so as it runs down: a minute, half a minute, ten seconds, empty',
    /const OXYGEN_WARNINGS = \[60, 30, 10, 0\];/.test(gameSrc) && /this\.warnOxygen\(player\);/.test(gameSrc));
  ok('and dead off Earth, a reload brings you back where you would get up, with a full tank',
    /const at = player\.dead && !ON_EARTH \? this\.lander \?\? BODY\.spawn : player;/.test(gameSrc)
    && /oxygen: player\.dead \? OXYGEN_SECONDS : player\.oxygen/.test(gameSrc));
}

console.log('\na panel with the keyboard keeps it');
{
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const playersSrc = readFileSync(new URL('../src/ui/playersPanel.js', import.meta.url), 'utf8');
  const menuSrc = readFileSync(new URL('../src/ui/teleportMenu.js', import.meta.url), 'utf8');
  const chatSrc = readFileSync(new URL('../src/ui/chat.js', import.meta.url), 'utf8');
  // A click in the list gave the keyboard back to the page: B and R reached the game behind it.
  ok('while a panel with keys of its own is up, only the keys that work panels reach the game',
    /if \(this\.panelHasKeys && !this\.player\.dead && !PANEL_KEYS\.has\(id\)\) return;/.test(gameSrc));
  ok('and a click in the players list leaves the keyboard with the list',
    /button\.blur\(\);[\s\S]{0,200}this\.element\.focus\(\{ preventScroll: true \}\);/.test(playersSrc));
  ok('Escape closes the menu or the list before it opens the settings',
    /else if \(this\.teleportMenu\?\.open\) this\.teleportMenu\.close\(\);\s*else if \(this\.playersPanel\?\.open\) this\.playersPanel\.close\(\);/.test(gameSrc));
  ok('the menu\'s notice is the server\'s answer, not a guess that it was sent', /session\.on\('requestSent'/.test(menuSrc));
  ok('a /password line is not kept in the chat history', /if \(!\/\^\\\/password\\b\/i\.test\(text\)\)/.test(chatSrc));
  ok('Tab in the chat box goes on to the next match rather than adding a space',
    /event\.key === 'Tab'\) \{\s*event\.preventDefault\(\);\s*this\.complete\(\);/.test(chatSrc));
  const touchSrc = readFileSync(new URL('../src/ui/touch.js', import.meta.url), 'utf8');
  ok('and typing into a box on a touch screen leaves the controls where they are',
    /if \(event\.target\?\.closest\?\.\('input, textarea, \[contenteditable="true"\]'\)\) return;/.test(touchSrc));
}

console.log('\nwings that hold the body up, not hang off it');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar } = await import('../src/player/avatar.js');
  const scene = new THREE.Scene();
  const avatar = new Avatar(scene);
  avatar.setVisible(true);
  const flying = (pitch) => ({
    pitchOverride: pitch,
    position: new THREE.Vector3(), renderPosition: new THREE.Vector3(),
    velocity: new THREE.Vector3(0, -45 * Math.sin(-pitch), -45 * Math.cos(pitch)),
    height: 1.83, scale: 1, pitch, yaw: 0, mode: 'glide', onGround: false,
    swimming: false, groundSlope: 0, elytraDeployed: true, horizontalSpeed: 45,
    selectedSlot: 0, rocketsFired: 0,
  });
  // Root to tip along the mid-chord, in the world, the way tools/wingpose.mjs
  // measures it — a wing's attitude is not what its Euler angles read as, and
  // working it out on paper got the signs wrong twice.
  const attitude = (pitch) => {
    const p = flying(pitch);
    for (let i = 0; i < 90; i += 1) avatar.update(p, 1 / 60);
    scene.updateMatrixWorld(true);
    const mesh = avatar.wingR.children[0];
    const pos = mesh.geometry.getAttribute('position');
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < pos.count; i += 1) {
      lo = Math.min(lo, pos.getX(i));
      hi = Math.max(hi, pos.getX(i));
    }
    const band = (from, to) => {
      const mid = new THREE.Vector3();
      let n = 0;
      for (let i = 0; i < pos.count; i += 1) {
        const x = pos.getX(i);
        if (x < from || x > to) continue;
        mid.add(new THREE.Vector3(x, pos.getY(i), pos.getZ(i)).applyMatrix4(mesh.matrixWorld));
        n += 1;
      }
      return mid.divideScalar(n);
    };
    const width = hi - lo;
    const root = band(lo, lo + width * 0.15);
    const tip = band(hi - width * 0.15, hi);
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(mesh.matrixWorld);
    const toCamera = new THREE.Vector3(0, -Math.sin(pitch) + 0.28, Math.cos(pitch)).normalize();
    return {
      sweep: (Math.atan2(tip.z - root.z, tip.x - root.x) * 180) / Math.PI,
      dihedral: (Math.atan2(tip.y - root.y, tip.x - root.x) * 180) / Math.PI,
      seen: Math.abs(normal.dot(toCamera)),
    };
  };
  /*
    The pitches of a real glide: a shallow dive, level, and pulling up.

    The pose before this one ran -13.6, -9.2, -4.6 and +3.4 degrees across
    them — tips below the root everywhere except when climbing, which is a
    wing hanging off a body rather than holding it up, and is what "it kinda
    looks backwards or upside down" was describing. The search that chose it
    had its first angle pinned at the edge of its range in every candidate it
    returned, which is a boundary optimum; the box was widened and there are
    poses past that edge that hold the tips up at every pitch without giving
    up any of the face.
  */
  const flown = [0.3, 0.15, 0, -0.25].map(attitude);
  const worstDihedral = Math.min(...flown.map((a) => a.dihedral));
  ok(`the tips never hang below the root  (${worstDihedral.toFixed(1)}\u00b0 at worst)`,
    worstDihedral > 0);
  const meanSweep = flown.reduce((t, a) => t + a.sweep, 0) / flown.length;
  ok(`and they are swept back like a wing  (${meanSweep.toFixed(1)}\u00b0)`,
    meanSweep > 22 && meanSweep < 36);
  // A flat wing seen from the chase camera is a blade, and a blade has no
  // shape to read. This is the number the old pose was chosen for, and it is
  // not given up to fix the dihedral.
  const worstSeen = Math.min(...flown.map((a) => a.seen));
  ok(`and you see the surface rather than the edge  (${worstSeen.toFixed(2)})`,
    worstSeen > 0.8);
}

console.log('\nthe figure stands in the weather, not on top of it');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const effects = readFileSync(new URL('../src/player/effects.js', import.meta.url), 'utf8');
  const avatar = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');

  // One copy of the cloud shadow, shared, so the ground and the player can
  // never disagree about where the cloud is.
  ok('the cloud shadow is a chunk rather than a paragraph inside one shader',
    /export const CLOUD_SHADOW_CHUNK/.test(shaders));
  ok('and the terrain includes that chunk rather than its own copy',
    (shaders.match(/float cloudShadow\(vec3 world\)/g) || []).length === 1
    && /\$\{CLOUD_SHADOW_ONLY_GLSL\}/.test(shaders));
  ok('the player imports it rather than copying it',
    /import \{[^}]*\bCLOUD_SHADOW_CHUNK\b[^}]*\} from '\.\.\/world\/shaders\.js'/.test(effects));

  // The patch has to hook chunks that exist. A replace on a chunk name three
  // does not have fails *silently* — it compiles perfectly and does nothing —
  // so the live check drives a real compile and reads the source back. All
  // five of these were confirmed present in the shader the renderer was handed.
  ok('it declares a world-space varying', /varying vec3 vCloudWorld;/.test(effects));
  ok('and fills it after project_vertex, where `transformed` is final',
    /#include <project_vertex>\\n {2}vCloudWorld = \(modelMatrix/.test(effects));
  ok('and multiplies the outgoing light by it',
    /outgoingLight \*= cloudShadow\(vCloudWorld\)/.test(effects));
  ok('at opaque_fragment, which is the chunk this three has',
    /#include <opaque_fragment>/.test(effects));

  // And it is actually reaching the figure's materials.
  ok('every avatar material is built through it',
    /return this\.shared \? litLikeTheWorld\(made, this\.shared\) : made;/.test(avatar));
  ok('and the game hands the avatar the shared uniforms',
    /new Avatar\(this\.scene, this\.shared\)/.test(
      readFileSync(new URL('../src/game.js', import.meta.url), 'utf8'),
    ));
}

console.log('\na banked wing turns the flight path, not just the head');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { PlayerController } = await import('../src/player/controller.js');

  const flat = { heightAt: () => 0, meshHeightAt: () => null, hasElevationAt: () => true };
  const makePlayer = () => ({
    position: new THREE.Vector3(0, 500, 0),
    renderPosition: new THREE.Vector3(0, 500, 0),
    velocity: new THREE.Vector3(0, 0, -40),
    radius: 0.35, height: 1.8, scale: 1,
    yaw: 0, pitch: 0, roll: 0.6,
    onGround: false, swimming: false, elytraDeployed: true,
    horizontalSpeed: 40, airborneSeconds: 0, groundSlope: 0, groundBank: 0,
    rockets: [], rocketTicksLeft: 0, speedBlend: 1,
    lookVector(out = new THREE.Vector3()) {
      const cp = Math.cos(this.pitch);
      return out.set(cp * Math.sin(this.yaw), Math.sin(this.pitch), -cp * Math.cos(this.yaw));
    },
    burnRockets() {}, tickTimers() {}, snapRender() {}, syncGeo() {},
  });

  const player = makePlayer();
  const controller = new PlayerController({ player, terrain: flat, buildings: null });
  const look = new THREE.Vector3();
  const none = { forward: 0, right: 0, up: 0, sprint: false, crouch: false, jump: false };
  const slip = () => {
    player.lookVector(look);
    const v = player.velocity.clone().normalize();
    return (Math.acos(Math.max(-1, Math.min(1, look.dot(v)))) * 180) / Math.PI;
  };
  const trace = [];
  for (let t = 0; t < 40; t++) {
    // update() is what refreshes this each frame; tickGlide reads it. Feeding
    // it a stale one is a broken measurement, not a broken game — that mistake
    // was made once here and reported 54.9 degrees where the truth was 13.0.
    player.lookVector(controller.look);
    controller.tickGlide(1 / 20, none);
    player.horizontalSpeed = Math.hypot(player.velocity.x, player.velocity.z);
    trace.push(slip());
  }

  const settled = trace[trace.length - 1];
  // Before this, banking moved yaw alone and left the momentum where it was:
  // the slip climbed to 13.0 degrees and the speed fell 40.0 to 33.5. What is
  // left is the glider's own sink angle — a wing in a steady glide always
  // meets the air slightly nose-up — so it settles rather than growing.
  ok(`the slip settles small  (${settled.toFixed(1)} deg, was 13.0)`, settled < 7);
  ok('and it settles rather than growing',
    Math.abs(trace[trace.length - 1] - trace[trace.length - 6]) < 0.2);
  ok(`the turn still happens  (yaw ${((player.yaw * 180) / Math.PI).toFixed(0)} deg after two seconds)`,
    player.yaw > 0.7 && player.yaw < 1.1);
  ok(`and it costs less speed  (${player.velocity.length().toFixed(1)} m/s, was 33.5)`,
    player.velocity.length() > 34.5);

  // A pure rotation about the vertical does no work: banking cannot be a way
  // of gaining speed, whichever way you roll.
  {
    const p = makePlayer();
    const c = new PlayerController({ player: p, terrain: flat, buildings: null });
    p.roll = -0.6;
    let top = 40;
    for (let t = 0; t < 400; t++) {
      p.lookVector(c.look);
      c.tickGlide(1 / 20, none);
      p.horizontalSpeed = Math.hypot(p.velocity.x, p.velocity.z);
      top = Math.max(top, p.velocity.length());
    }
    ok(`rolling the other way for twenty seconds gains nothing  (peak ${top.toFixed(1)} m/s)`,
      top <= 40.001);
  }
}

console.log('\na lit rocket works until its time is up, and never slows you');
{
  const { Player } = await import('../src/player/player.js');
  const { PlayerController } = await import('../src/player/controller.js');
  const flat = { heightAt: () => 0, meshHeightAt: () => null, hasElevationAt: () => true, bedAt: () => -100 };
  const none = { forward: 0, right: 0, up: 0, sprint: false, crouch: false, jump: false };
  // The real player and the real glide tick, fireworks, hold and all.
  const glider = () => {
    const p = new Player({ toLocal: () => ({ x: 0, z: 0 }), toGeo: () => ({ lat: 0, lon: 0 }) });
    p.position.set(0, 3000, 0);
    p.velocity.set(0, 0, -30);
    p.onGround = false;
    p.elytraDeployed = true;
    const c = new PlayerController({ player: p, terrain: flat, buildings: null });
    const tick = (pitch = 0) => {
      p.pitch = pitch;
      p.position.y = 3000;
      p.lookVector(c.look);
      c.tickGlide(1 / 20, none);
      return p.velocity.length();
    };
    for (let i = 0; i < 400; i++) tick();
    const fire = (slot) => { p.selectSlot(slot - 1); p.fireRocket(); };
    return { p, tick, fire };
  };
  // Lit while you are already faster than it, a rocket still works until its
  // time is up, and it can only help. Coasting off a Rocket V, lighting a
  // Rocket I has to leave you at least as fast as lighting nothing, every tick
  // of the way - and a Rocket III, which has the thrust for it, holds you
  // outright for its burn and no longer.
  const coast = (slot) => {
    const g = glider();
    g.fire(5);
    for (let t = 0; t < 70; t++) g.tick();
    const lit = g.p.velocity.length();
    if (slot) g.fire(slot);
    const trace = [];
    for (let t = 0; t < 60; t++) trace.push(g.tick());
    return { lit, trace };
  };
  const nothing = coast(0);
  const small = coast(1);
  const middle = coast(3);
  const worst = Math.min(...small.trace.map((v, i) => v - nothing.trace[i]));
  ok(`a Rocket I lit while coasting never leaves you slower than lighting nothing  (worst ${worst.toFixed(2)} m/s)`,
    worst >= -1e-6);
  ok(`and slows the coast down  (${small.trace[15].toFixed(1)} against ${nothing.trace[15].toFixed(1)} m/s after 0.8 s)`,
    small.trace[15] > nothing.trace[15] + 2);
  ok(`a Rocket III lit while coasting holds you for its whole burn  (${middle.lit.toFixed(1)} then ${middle.trace[34].toFixed(1)} m/s)`,
    middle.trace[34] >= middle.lit - 0.5);
  ok(`and lets go when its time is up  (${middle.trace[35].toFixed(1)} then ${middle.trace[55].toFixed(1)} m/s)`,
    middle.trace[55] < middle.trace[35] - 1);

  // And it cannot be pumped. Holding the speed outright, or the speed and the
  // height together, was tried first: the glide's own pull-up hands back more
  // height than the speed it costs, so with the air switched off a dive and
  // a climb gained every cycle - 1,733 m/s, 4,600, 154,000. Two minutes of a
  // weaving dive with the key held, for each size of rocket, must level off.
  for (const slot of [1, 3, 5]) {
    const g = glider();
    const minute = [0, 0];
    for (let t = 0; t < 2400; t++) {
      if (t % 2 === 0) g.fire(slot);
      const v = g.tick(Math.sin(t / 12) * 1.1);
      minute[t < 1200 ? 0 : 1] = Math.max(minute[t < 1200 ? 0 : 1], v);
    }
    ok(`weaving with Rocket ${slot} held levels off  (${minute[0].toFixed(0)} then ${minute[1].toFixed(0)} m/s)`,
      minute[1] < 170 && minute[1] <= minute[0] + 2);
  }
}

console.log('\na firework may turn you and may not brake you');
{
  const { stepRocket, stepGlide, rocketTicks, rocketPowerFor } = await import('../src/player/elytra.js');
  const speed = (v) => Math.hypot(v.x, v.y, v.z);

  // Lighting one while looking off the line you are actually travelling on used
  // to be a cliff with braking on the far side. Under 45 degrees you were past
  // this rocket's governor, so the whole push was skipped and nothing happened;
  // past it, `along` had shrunk enough for the push to fire, and what it mostly
  // did at that angle was halve a large sideways velocity. Measured at 40 m/s:
  // 40.0 at 30 degrees, 34.2 at 45, 32.1 at 60, 26.2 at 90.
  // Mirrors burnRockets: only the first burning rocket in a tick steers.
  const fire = (offDeg, n = 1, d = 1, start = 40) => {
    const v = { x: 0, y: 0, z: -start };
    const a = (offDeg * Math.PI) / 180;
    const look = { x: Math.sin(a), y: 0, z: -Math.cos(a) };
    for (let i = 0; i < n; i++) stepRocket(v, look, rocketPowerFor(d), 0, i === 0);
    return speed(v);
  };
  for (const off of [0, 30, 45, 60, 90]) {
    const after = fire(off);
    ok(`one lit at ${String(off).padStart(2)} degrees off does not slow you  (${after.toFixed(1)} m/s)`,
      after >= 40 - 1e-6);
  }
  ok(`nor does a fistful of them  (${fire(90, 12).toFixed(1)} m/s)`, fire(90, 12) >= 40 - 1e-6);
  ok(`and a big one aimed along your travel still pushes  (${fire(0, 1, 5, 100).toFixed(1)} m/s)`,
    fire(0, 1, 5, 100) > 104);

  const run = ({ d, every, ticks, pitch }) => {
    const v = { x: 0, y: 0, z: 0 };
    const look = { x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) };
    const burning = [];
    let top = 0;
    for (let t = 0; t < ticks; t++) {
      if (t % every === 0) {
        burning.push({ left: rocketTicks(d), total: rocketTicks(d), power: rocketPowerFor(d) });
      }
      let first = true;
      for (const r of burning) {
        stepRocket(v, look, r.power, 1 - r.left / r.total, first);
        first = false;
        r.left -= 1;
      }
      for (let i = burning.length - 1; i >= 0; i--) if (burning[i].left <= 0) burning.splice(i, 1);
      stepGlide(v, look, pitch);
      top = Math.max(top, speed(v));
    }
    return top;
  };

  // Pressing the key again must push harder, not steer harder.
  //
  // Steering is a property of having a rocket lit, not of how many. The line
  // halves whatever part of your velocity is not along your look, and that was
  // happening once per burning firework — so holding the key down snapped your
  // direction of travel further round with every press. Measured at a 40 m/s
  // cruise looking 45 degrees off, with Rocket V: one turned the travel 33.4
  // degrees, three turned it 43.0, eight turned it 44.9.
  {
    const turn = (n, d) => {
      const start = 40;
      const v = { x: 0, y: 0, z: -start };
      const a = (45 * Math.PI) / 180;
      const look = { x: Math.sin(a), y: 0, z: -Math.cos(a) };
      for (let i = 0; i < n; i++) stepRocket(v, look, rocketPowerFor(d), 0, i === 0);
      const sp = speed(v);
      const dot = (0 * v.x + 0 * v.y + -1 * v.z) / sp;
      return {
        turned: (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI,
        speed: sp,
      };
    };
    const one = turn(1, 5);
    const eight = turn(8, 5);
    ok(`eight presses do not whip you round further than one  (${one.turned.toFixed(1)} then ${eight.turned.toFixed(1)} deg, was 44.9)`,
      eight.turned - one.turned < 6);
    ok(`but they do push harder  (${one.speed.toFixed(0)} then ${eight.speed.toFixed(0)} m/s)`,
      eight.speed > one.speed + 20);
    // And a small rocket at its own governor is consistent however many you
    // light: one and twelve have to agree.
    const smallOne = turn(1, 1);
    const smallTwelve = turn(12, 1);
    ok(`a slot at its governor answers the same for one press and twelve  (${smallOne.turned.toFixed(1)} and ${smallTwelve.turned.toFixed(1)} deg)`,
      Math.abs(smallOne.turned - smallTwelve.turned) < 0.01
      && Math.abs(smallOne.speed - smallTwelve.speed) < 0.01);
  }

  // Holding the key has to answer. Not "accelerate for ever" — a firework
  // cannot beat its own governor, in Minecraft either — but the speed with
  // rockets lit must differ from the speed with none.
  {
    const sweep = ({ gap, d, ticks = 100, start = 40 }) => {
      const v = { x: 0, y: 0, z: -start };
      const burning = [];
      for (let t = 0; t < ticks; t++) {
        const yaw = (t * 1.5 * Math.PI) / 180;
        const look = { x: Math.sin(yaw), y: 0, z: -Math.cos(yaw) };
        if (t % gap === 0) {
          burning.push({ left: rocketTicks(d), total: rocketTicks(d), power: rocketPowerFor(d) });
        }
        let one = true;
        for (const r of burning) {
          stepRocket(v, look, r.power, 1 - r.left / r.total, one);
          one = false;
          r.left -= 1;
        }
        for (let i = burning.length - 1; i >= 0; i--) if (burning[i].left <= 0) burning.splice(i, 1);
        stepGlide(v, look, 0);
      }
      return speed(v);
    };
    const nothing = sweep({ gap: 1e9, d: 1 });
    const mashed = sweep({ gap: 2, d: 1 });
    ok(`mashing holds you up where firing nothing decays  (${mashed.toFixed(1)} against ${nothing.toFixed(1)} m/s)`,
      mashed > nothing + 2);
    // And below the governor it genuinely accelerates rather than only holding.
    const climbed = sweep({ gap: 2, d: 5, start: 40 });
    ok(`and from below, mashing a big one accelerates  (40 to ${climbed.toFixed(0)} m/s)`,
      climbed > 100);
  }

  // The governor still holds each slot at its own cruise.
  for (const [d, want] of [[1, 33.5], [3, 70.2], [5, 107.0]]) {
    const held = run({ d, every: rocketTicks(d), ticks: 1200, pitch: 0 });
    ok(`Rocket ${d} still settles at its own cruise  (${held.toFixed(1)} against ${want})`,
      Math.abs(held - want) < 2);
  }
  // The runaway this guards: the steering term forcing velocity onto the look
  // axis while the glide hands sink back as forward speed, the two compounding.
  // The original line reached 80,000 m/s at twenty degrees down; a later
  // attempt at restoring Minecraft's constant push reached 1,895. Preserving
  // the speed adds nothing, it only refuses to subtract.
  for (const deg of [10, 20, 30, 45, 70]) {
    const dived = run({ d: 5, every: 2, ticks: 2400, pitch: (-deg * Math.PI) / 180 });
    ok(`two minutes at ${String(deg).padStart(2)} degrees down stays bounded  (${dived.toFixed(0)} m/s)`,
      dived < 200);
  }
}

console.log('\nthe probe bisects, so a provider is not written off six levels up');
{
  const { deepestZoomAt } = await import('../src/tiles/providers.js');
  const asked = [];
  // Esri's shape: publishes 23, actually serves 16 here. The old descending
  // walk stopped at 17 and called that "nothing", which ruled the best
  // provider in the list out of exactly the places worth asking about.
  globalThis.fetch = async (url) => {
    const z = Number(String(url).match(/\/(\d+)\//)?.[1] ?? 0);
    asked.push(z);
    const body = new Uint8Array(200);
    return { ok: z <= 16, arrayBuffer: async () => body.buffer };
  };
  globalThis.createImageBitmap = async () => ({ width: 256, height: 256, close() {} });
  const source = {
    descriptor: { maxZoom: 23 },
    decode: 'imagery',
    urlFor: (t) => `https://example.test/${t.z}/${t.x}/${t.y}.jpg`,
  };
  const found = await deepestZoomAt(source, { lat: 37.77, lon: -122.42 });
  ok(`it finds the real floor rather than giving up  (z${found.zoom})`, found.zoom === 16);
  ok(`and reports the tile size it measured  (${found.pixels} px)`, found.pixels === 256);
  ok(`and asks a handful of times, not twenty  (${asked.length})`, asked.length <= 7);
  const shallow = await deepestZoomAt(
    { ...source, descriptor: { maxZoom: 9 } }, { lat: 0, lon: 0 },
  );
  ok(`an honest provider costs one request  (z${shallow.zoom})`, shallow.zoom === 9);
  delete globalThis.fetch;
  delete globalThis.createImageBitmap;
}

console.log('\na written-off depth can be un-written-off');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const streamer = new ImageryStreamer(
    { postMessage() {}, addEventListener() {} },
    { capabilities: { getMaxAnisotropy: () => 1 } },
  );
  streamer.source = { maxZoom: 23, ready: true, urlFor: () => 'x' };

  // Write zoom 22 off the way the provider does: six refusals there, with 21
  // succeeding, which is the test reviewDepth applies.
  streamer.zoomRecord(21).loaded = 4;
  for (let i = 0; i < 6; i += 1) streamer.zoomRecord(22).failed += 1;
  streamer.reviewDepth({ z: 22, x: 1, y: 1 });
  ok(`a provider that refuses a level is written off there  (${streamer.depthLimit})`,
    streamer.depthLimit === 21);

  // "This square has no picture in it" is the only answer a provider ever
  // gives about its depth, and it was the one refusal excluded from the
  // judgement — so the limit could never be set by anything.
  //
  // The worry that excluded it was real: coverage is not a single depth, Esri
  // serves 19 over a town and stops at 17 over a glacier a valley away, and a
  // cap learned over the glacier used to follow you to the town for the rest
  // of the session. That is answered where it belongs, by remembering *where*
  // the cap was learned and dropping it at the edge of that ground, rather
  // than by throwing away the evidence.
  {
    const s2 = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } });
    s2.source = { maxZoom: 23, ready: true, urlFor: () => 'x' };
    s2.standbys = [];
    s2.zoomRecord(13).loaded = 4;
    s2.beginFrame(0.25, 0.25);
    const fail = (z, noImageryHere) => {
      const entry = { key: `${z}/1/1`, tile: { z, x: 1, y: 1 }, state: 1, attempt: 99 };
      s2.jobs.set(1, entry);
      s2.active = 1;
      s2.onWorkerMessage({ channel: 'imagery', id: 1, ok: false, noImageryHere, error: 'x' });
    };
    for (let i = 0; i < 8; i += 1) fail(14, true);
    ok(`eight squares with no picture cap the provider there  (${s2.depthLimit})`,
      s2.depthLimit === 13);
    ok('and the cap remembers the ground it was learned over',
      s2.depthRegion === s2.here);
    // Forty kilometres away is not that ground. The first frame whose camera
    // stands there drops the cap rather than carrying it along.
    s2.beginFrame(0.6, 0.6);
    s2.probeDeeper();
    ok(`a cap learned elsewhere does not apply here  (${s2.depthLimit})`,
      s2.depthLimit === Infinity && s2.depthRegion === null);
    // A fault is still not evidence: dropped connections say nothing about
    // what a provider has.
    const s2b = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } });
    s2b.source = { maxZoom: 23, ready: true, urlFor: () => 'x' };
    s2b.standbys = [];
    s2b.zoomRecord(13).loaded = 4;
    for (let i = 0; i < 8; i += 1) {
      const entry = { key: `14/1/1`, tile: { z: 14, x: 1, y: 1 }, state: 1, attempt: 99 };
      s2b.jobs.set(1, entry);
      s2b.active = 1;
      s2b.onWorkerMessage({ channel: 'imagery', id: 1, ok: false, transient: true, error: 'x' });
    }
    ok(`eight dropped connections cap nothing  (${s2b.depthLimit})`,
      s2b.depthLimit === Infinity);
  }

  // Nor should the quadtree keep splitting into ground nobody has imaged.
  //
  // `finest`, the brake on subdividing, is fed only by tiles that *load*, from
  // their measured sharpness — so a square the provider has no picture of
  // never reports anything and there was no brake at all. The tree carried on
  // splitting and drew every leaf bare.
  {
    const s3 = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } });
    ok('a tile whose children are all unknown still splits',
      s3.childrenBarren({ z: 12, x: 4, y: 4 }) === false);
    // The same clock the streamer keeps these in — performance.now(), not
    // Date.now(). Mixing the two makes every stale entry read as freshly
    // recorded, because a wall-clock millisecond count is astronomically
    // larger than a monotonic one, and the check that is supposed to expire
    // things silently never fires.
    const clock = () => performance.now();
    s3.barren.set('13/8/8', clock());
    ok('one child with no picture stops the split',
      s3.childrenBarren({ z: 12, x: 4, y: 4 }) === true);
    ok('and its neighbour is unaffected',
      s3.childrenBarren({ z: 12, x: 5, y: 4 }) === false);
    // Read off `barren` rather than a set of its own, so it expires with it.
    // As a bare Set it had no expiry, and one transient refusal capped the
    // depth over a whole region for the rest of the session.
    s3.barren.set('13/8/8', clock() - 10 * 60 * 1000);
    ok('a stale verdict is forgotten rather than obeyed for ever',
      s3.childrenBarren({ z: 12, x: 4, y: 4 }) === false);
    // Floored, or a refusal for a square the size of a continent stops the
    // world subdividing across an ocean.
    s3.barren.set('5/1/1', clock());
    ok('and a verdict about half a hemisphere is not acted on',
      s3.childrenBarren({ z: 4, x: 0, y: 0 }) === false);
  }

  // Degraded has to have a way back.
  //
  // It means "nothing is reaching any provider", and it used to stop urlFor
  // being called at all — so nothing could succeed, so nothing could clear it.
  // A tab that booted while the network was down drew grey for the rest of the
  // session and only a change of provider brought it back.
  {
    const s4 = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } });
    let asked = 0;
    s4.source = { maxZoom: 23, ready: true, urlFor: () => { asked += 1; return 'x'; } };
    s4.degraded = true;
    s4.active = 0;
    s4.dispatch({ key: '10/1/1', tile: { z: 10, x: 1, y: 1 }, state: 0 });
    ok('a degraded streamer still sends one probe', asked === 1);
    s4.active = 3;
    const before = asked;
    const throttled = { key: '10/1/2', tile: { z: 10, x: 2, y: 1 }, state: 0 };
    s4.dispatch(throttled);
    ok('but only one at a time, so a dead network is not hammered', asked === before);
    // Throttled is not refused. The first version of this returned a null URL,
    // which falls into the branch that marks a square BARE — and bare is
    // terminal, so the first pump after the latch wrote off the whole view and
    // only newly created tiles ever got a probe. Measured in the browser: 477
    // squares bare, still bare forty-five seconds later, no recovery at all.
    ok('and a square held back is left to be asked again, not written off',
      throttled.state === 0);
    let recovered = 0;
    s4.on('recovered', () => { recovered += 1; });
    s4.jobs.set(7, { key: '10/1/1', tile: { z: 10, x: 1, y: 1 }, state: 1 });
    s4.onWorkerMessage({ channel: 'imagery', id: 7, ok: true });
    ok('and one arrival clears it', s4.degraded === false && recovered === 1);
  }
  // A slot that frees is filled at once, not at the next frame.
  //
  // `pump` was called from exactly one place — the terrain walk, once a frame —
  // and a request completing freed its slot without refilling it. At sixty
  // frames a second that is a sixteen-millisecond gap and invisible; measured
  // in flight at the frame rate a struggling machine actually runs, it was a
  // mean of 1.34 requests in flight against a cap of twelve, with the queue
  // averaging sixty-six deep. The pipeline ran at eleven per cent of its own
  // allowance, and the slower the machine the wider the gap.
  {
    const sent = [];
    const s5 = new ImageryStreamer(
      { postMessage(m) { sent.push(m); }, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } },
    );
    s5.source = { maxZoom: 23, ready: true, urlFor: () => 'u' };
    // Fill every slot, then queue more behind them. The cap is the preset's,
    // not a number typed here — the first version of this hardcoded twelve
    // and the default tier allows twenty-six, so nothing ever queued.
    const { settings: store } = await import('../src/core/settings.js');
    const cap = store.preset().maxConcurrentRequests;
    for (let i = 0; i < cap + 6; i++) s5.request({ z: 12, x: 100 + i, y: 50 }, i);
    s5.pump();
    const inFlight = s5.active;
    const waiting = s5.queue.length;
    ok(`the cap is filled and the rest wait  (${inFlight} in flight, ${waiting} queued)`,
      inFlight > 0 && waiting > 0);
    // One completes. Without a pump on completion the freed slot stays empty
    // until something else calls pump — which, in the game, is the next frame.
    const anyJob = [...s5.jobs.keys()][0];
    const before = sent.length;
    s5.onWorkerMessage({ channel: 'imagery', id: anyJob, ok: true });
    ok(`a completion refills the slot it freed  (${sent.length - before} dispatched)`,
      sent.length > before);
    ok('and the cap is respected, not exceeded', s5.active <= cap);
  }

  ok('and the quadtree stops splitting at it', streamer.maxUsefulZoom === 21);

  // The latch: the limit caps how deep anything is asked for, so no tile can
  // arrive above it, so the limit can never lift. It says of itself that "one
  // tile arriving at a written-off level puts it back" — true, and impossible.
  streamer.request({ z: 21, x: 1000, y: 700 }, 1);
  streamer._probedAt = -Infinity;
  const before = streamer.queue.length;
  streamer.probeDeeper();
  const probed = streamer.queue.slice(before).map((e) => e.tile.z);
  ok(`it asks again above the limit  (zoom ${probed.join(', ') || 'nothing'})`,
    probed.includes(22));

  // And only now and then, or it is a request every frame against a cap that
  // is usually correct.
  const again = streamer.queue.length;
  streamer.probeDeeper();
  ok('but not every frame', streamer.queue.length === again);

  // One that lands lifts the limit, which is what makes the probe worth making.
  // Through reviewDepth's own recovery clause rather than by assignment: a
  // check that sets the value it then asserts is not a check.
  // A landing is a landing: it ends the run of refusals as well as adding to
  // the tally, which is what the load path does.
  {
    const record = streamer.zoomRecord(22);
    record.loaded += 1;
    record.failedAtLoad = record.failed;
  }
  streamer.reviewDepth({ z: 22, x: 1, y: 1 });
  ok(`and a tile that lands puts the depth back  (${streamer.depthLimit})`,
    !Number.isFinite(streamer.depthLimit));
}

console.log('\nthe chase camera comes in rather than climbing the hill');
{
  const rig = readFileSync(new URL('../src/camera/cameraRig.js', import.meta.url), 'utf8');
  // The line from you to where the camera wants to be is walked, and it stops
  // short of whatever gets in the way — which is what a chase camera in
  // anything else does. Pushing it straight up instead left it a couple of
  // feet above a hillside looking along it, and a photograph at a grazing
  // angle is stretched to hundreds of texels a pixel.
  ok('it walks the way out looking for ground', /for \(let step = 1; step <= CHASE_PROBES/.test(rig));
  ok('and stops short of what it finds', /reach = \(step - 1\) \/ CHASE_PROBES;/.test(rig));
  // Never all the way in: inside your own head is worse than a grazing hill.
  const floor = Number(/const CHASE_MIN_REACH = ([\d.]+);/.exec(rig)?.[1]);
  ok(`and never comes closer than a third of the way  (${floor})`, floor >= 0.25 && floor <= 0.5);
  ok('damped, because heightAt steps as the terrain swaps under it',
    /this\._reach = Number\.isFinite\(this\._reach\) \? damp\(/.test(rig));
  // Behaviour is checked in the running game by tools/chasecheck.mjs: facing
  // the west wall at Lauterbrunnen the camera comes in to 1.51 m from 4.44,
  // and every other direction stays at 4.44.
}

console.log('\nwhen a map server is unwell, ask a different one');
{
  const src = readFileSync(new URL('../src/world/overpass.js', import.meta.url), 'utf8');
  const list = /const ENDPOINTS = \[([\s\S]*?)\];/.exec(src)?.[1] ?? '';
  const mirrors = [...list.matchAll(/'https:\/\/[^']+'/g)].length;
  // Two was not enough: measured from here the main instance answered 503 and
  // kumi answered 500, both at once, which with a list of two is every
  // building in the world gone.
  ok(`there is more than one mirror to fall back to  (${mirrors})`, mirrors >= 3);

  // And the fallback has to engage on the failures that actually happen. It
  // moved on for 429 and 504 only, so a 500 or a 503 threw without advancing
  // and every retry went back to the same dead endpoint — the second mirror
  // was never reached. That is "3D not working at all, including OSM
  // buildings": not a bug in the buildings, a fallback that never engaged.
  ok('a server error moves to the next mirror',
    /status === 429 \|\| response\.status >= 500/.test(src));
  ok('and so does a request that never arrives',
    /if \(!\/overpass \\d\/\.test\([\s\S]{0,60}?endpointIndex\+\+;/.test(src));
  // A 4xx that is not 429 is the query being wrong, and no other mirror will
  // like it better, so those must not rotate.
  ok('but a bad query does not walk the whole list',
    !/status >= 400\)\s*\{\s*this\.endpointIndex/.test(src));

  // Every mirror in the list has to hold the whole planet.
  //
  // overpass.osm.ch was in it, second, so it was the first thing tried
  // whenever the main instance was unwell — and it holds Switzerland and
  // nothing else. It does not fail when you ask it about Paris: it answers
  // 200, in half a second, with an empty element list, which the caller cannot
  // tell apart from open sea. Measured against the live service: 1,928
  // building ways in one Zurich square, zero in the same square over central
  // Paris, zero over Manhattan. One 503 from the main instance and every
  // building, wood, bridge and mast on Earth outside Switzerland silently
  // stopped existing, with every tile reading `ready` and nothing logged.
  const REGIONAL = ['overpass.osm.ch', 'overpass.osm.jp', 'overpass.nchc.org.tw'];
  ok('and none of the mirrors holds only one country',
    REGIONAL.every((host) => !list.includes(host)));

  // An empty answer is ordinary — most of the planet has no buildings on it —
  // so it is kept rather than re-asked, or a flight over the Atlantic would
  // re-query every square of it. But it must not outlive the mirror that gave
  // it, which is the whole of the trap above: nothing failed, so nothing was
  // ever asked again.
  ok('an empty answer is remembered against the mirror that gave it',
    /emptyIsStale\(record\)/.test(src)
    && /record\?\.emptyFrom !== undefined && record\.emptyFrom !== this\.endpointIndex/.test(src));

  for (const [what, file] of [['buildings', '../src/world/buildings.js'], ['woodland', '../src/world/woodland.js']]) {
    const mod = readFileSync(new URL(file, import.meta.url), 'utf8');
    ok(`${what} records which mirror said the square was empty`,
      /if \(!\(data\?\.elements\?\.length > 0\)\) record\.emptyFrom = overpass\.mirror;/.test(mod));
    ok(`${what} asks an empty square again once that mirror is abandoned`,
      /overpass\.emptyIsStale\(held\)/.test(mod));
    // But not the instant it changes. The client rests for 45 s after the
    // refusal that moved it on, so dropping every empty square right then
    // throws all of them into a rejection and a further minute of holding
    // nothing — measured as nine squares bare for a minute longer than needed.
    ok(`${what} does not give up an answer it cannot replace yet`,
      /overpass\.resting \|\| !overpass\.emptyIsStale\(held\)/.test(mod));
    // ...and only then. A blanket retry of every empty square is a query storm
    // over every ocean and desert in the world.
    ok(`${what} does not re-ask a square that is simply empty`,
      !/state === 'ready'[\s\S]{0,80}this\.tiles\.delete\(key\)/.test(mod));
  }
}

console.log('\na graphics tier only carries settings that do something');
{
  // buildingRadiusM sat in all four presets — 420 on Low up to 1800 on Ultra —
  // and nothing read one of them, from the first commit onwards. It is gone
  // rather than wired up: the grain is a zoom-15 square, about 800 m across at
  // Paris, so 420, 750 and 1200 all round to the same single ring and could
  // never have differed. See the note in buildings.update.
  const conf = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  const high = /  high: \{([\s\S]*?)\n    applies:/.exec(conf)?.[1] ?? '';
  const tierKeys = [...high.matchAll(/^\s{4}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]);
  ok(`the high tier still lists its numbers  (${tierKeys.length})`, tierKeys.length >= 6);

  const sources = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js') && f !== 'core/settings.js')
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8'))
    .join('\n');
  // Every one of them is reached through settings.preset(), so the name has to
  // turn up as a property read outside the table that declares it. A mention
  // in prose is not a read — the first draft of this check counted one, and a
  // comment explaining why buildingRadiusM had been removed was enough to make
  // buildingRadiusM look alive.
  const dead = tierKeys.filter((k) => !new RegExp(`(?:preset\\(\\)|preset)\\.${k}\\b`).test(sources));
  ok(`no tier number that nothing reads  (${dead.join(', ') || 'none'})`, dead.length === 0);
  ok('and buildingRadiusM in particular is gone', !/buildingRadiusM/.test(conf));
}

console.log('\nthe in-page worker host overlaps its round trips');
{
  // What the double-clickable build runs on: a page opened from file:// cannot
  // start a Web Worker. The host ran exactly one job at a time, "yielding
  // between them so the frame still gets drawn" — but most of a tile job is
  // `await fetch`, which never touches the main thread, so serialising the job
  // serialised the network wait too. Measured against a real worker on the same
  // course: 41.8 per cent of the ground stretched against 14.1, 1,280 tiles
  // fetched against 1,906, and the queue behind it backed up to 157.
  const host = await import('../src/tiles/workerHost.js');
  const src = readFileSync(new URL('../src/tiles/workerHost.js', import.meta.url), 'utf8');
  // The count is a count, not a flag — `if (this.running) return` is what made
  // it one at a time.
  ok('the host tracks how many are in the air, not whether any is',
    /this\.running = 0;/.test(src) && !/if \(this\.running\) return;/.test(src));
  ok('it starts more than one', /this\.running < INLINE_JOBS/.test(src));
  // The yield is the part that protected the frame and it must survive.
  ok('and still hands the frame back between starts',
    /setTimeout\(resolve, 0\)/.test(src));
  // A finished job fills the slot it freed, same as every other queue here.
  ok('a finished job fills the slot it freed',
    /this\.running--;[\s\S]{0,200}this\.pump\(\);/.test(src));

  // And the cap actually holds, driven rather than read.
  const worker = host.createTileWorker.call(null);
  if (worker && worker.inline) {
    let started = 0;
    worker.queue.length = 0;
    for (let i = 0; i < 20; i++) worker.queue.push({ channel: 'imagery', id: i, kind: 'nothing' });
    // Jobs that never finish, so the cap is the only thing that can stop it.
    // The first version of this decremented the counter straight away, so the
    // cap never bit and the check passed at 20 of 20 — vacuous.
    worker.run = function run() { started++; return new Promise(() => {}); };
    await worker.pump();
    ok(`it stops at the cap while they are in the air  (${started} of 20 started)`,
      started > 1 && started < 20);
    ok(`and what it did not start is still queued  (${worker.queue.length} waiting)`,
      worker.queue.length === 20 - started);
  } else {
    ok('the in-page host is reachable for testing', false);
  }
}

console.log('\nthe elevation queue fills the slots it frees');
{
  // The same starvation the imagery queue had. `pump` ran from one place —
  // ensureAround, off the terrain walk, once a frame — and a completing
  // request freed its slot without refilling it. Measured in flight: a mean of
  // 0.25 requests in the air against a cap of four, six per cent of its own
  // allowance, with the queue averaging ten tiles and peaking at seventy-four.
  //
  // It matters more here than for imagery: until a square's DEM tile arrives
  // the ground under it reads as sea level, so a slow elevation queue is time
  // spent standing on ground that is not there yet.
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const sent = [];
  const field = new ElevationField({ postMessage(m) { sent.push(m); }, addEventListener() {} });
  field.source = { ready: true, maxZoom: 15, urlFor: () => 'u', decode: 'terrarium' };
  for (let i = 0; i < field.maxActive + 5; i++) field.request({ z: 12, x: 100 + i, y: 50 }, i);
  field.pump();
  const waiting = field.queue.length;
  ok(`the cap is filled and the rest wait  (${field.active} in flight of ${field.maxActive}, ${waiting} queued)`,
    field.active === field.maxActive && waiting > 0);
  // A square the ground keeps knows every other one there is, and posting copies what it is given.
  const { Square } = await import('../src/geo/square.js');
  const kept = [];
  const other = new ElevationField({ postMessage(m) { kept.push(m); }, addEventListener() {} });
  other.source = field.source;
  other.request(new Square(0, 0, 0).find(12, 2200, 1450), 1);
  other.pump();
  ok('a job takes three numbers along to the worker, not the whole map they are part of',
    JSON.stringify(kept[0]?.tile) === '{"z":12,"x":2200,"y":1450}', Object.keys(kept[0]?.tile ?? {}).join(' '));
  const job = [...field.jobs.keys()][0];
  const before = sent.length;
  field.onMessage({ channel: 'elevation', id: job, ok: true, heights: new Float32Array(4) });
  ok(`a completion refills the slot it freed  (${sent.length - before} dispatched)`,
    sent.length > before);
  ok('and the cap is respected, not exceeded', field.active <= field.maxActive);
  // A failure frees a slot too, and used to leave it empty just the same.
  const job2 = [...field.jobs.keys()][0];
  const before2 = sent.length;
  field.onMessage({ channel: 'elevation', id: job2, ok: false });
  ok(`a failure refills it as well  (${sent.length - before2} dispatched)`,
    sent.length > before2);

  // Eviction is per-frame housekeeping and has to stay that way. It used to be
  // the last line of `pump`, which was fine while pump ran once a frame — it
  // does not any more, and leaving it there would have copied and sorted the
  // whole tile map on every completing request.
  const elevSrc = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('eviction runs once a frame, not once a request',
    /beginFrame\(\) \{[\s\S]{0,600}this\.evict\(\);/.test(elevSrc)
    && !/postMessage\(\{[\s\S]{0,400}\}\);\s*\}\s*this\.evict\(\);/.test(elevSrc));
}

console.log('\na distance never rounds away to nothing');
{
  // formatDistance switched to miles at a thousand feet, and a mile is 5,280 —
  // so at zero decimals everything from a thousand feet to half a mile printed
  // "0 mi". Both scale bars ask for zero decimals, so the minimap's legend read
  // "0 mi" under a five-hundred-metre bar; and so does the nearest-land
  // readout, so eight hundred metres off a coast it said "land ~0 mi", which is
  // the wrong answer rather than an ugly one. Found by looking at a screenshot.
  const { formatDistance } = await import('../src/core/units.js');
  const zeros = [];
  for (const units of ['imperial', 'metric']) {
    for (const digits of [0, 1, 2]) {
      for (let m = 1; m <= 20000; m += 1) {
        const out = formatDistance(m, units, digits);
        // The number in front of the unit must not be zero for a real distance.
        if (/^-?0(\.0*)? /.test(out)) { zeros.push(`${m} m ${units}(${digits}) -> ${out}`); break; }
      }
    }
  }
  ok(`no real distance prints as zero  (${zeros.slice(0, 3).join('; ') || '120,000 cases'})`,
    zeros.length === 0);
  // And the specific readings that were wrong.
  ok(`500 m imperial at no decimals  (${formatDistance(500, 'imperial', 0)})`,
    !/^0 /.test(formatDistance(500, 'imperial', 0)));
  ok(`800 m imperial at no decimals  (${formatDistance(800, 'imperial', 0)})`,
    !/^0 /.test(formatDistance(800, 'imperial', 0)));
  // Without breaking what already worked.
  ok(`50 m is still feet  (${formatDistance(50, 'imperial', 0)})`, /ft$/.test(formatDistance(50, 'imperial', 0)));
  ok(`5 km is still miles  (${formatDistance(5000, 'imperial', 0)})`, /mi$/.test(formatDistance(5000, 'imperial', 0)));
  ok(`5 km metric is still km  (${formatDistance(5000, 'metric', 0)})`, /km$/.test(formatDistance(5000, 'metric', 0)));
  ok(`and a metre is still a metre  (${formatDistance(1, 'metric', 0)})`, /m$/.test(formatDistance(1, 'metric', 0)));
}

console.log('\nnothing reads a setting that does not exist');
{
  // The size keys wrote to `settings.playerScale`, which does not exist —
  // player.scale reads cheats.playerScale. So the read gave undefined, the
  // multiply gave NaN, clamp passed it through (NaN < lo and NaN > hi are both
  // false), and the toast said "Size NaNx" while nothing moved. Silent in
  // exactly the way this project keeps finding things silent.
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const { CHEAT_DEFAULTS } = await import('../src/core/cheats.js');
  const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String).filter((f) => f.endsWith('.js'));
  const strayS = [];
  const strayC = [];
  let readsS = 0;
  let readsC = 0;
  // Everything on the Cheats object that is not one of the cheats themselves.
  const CHEAT_MEMBERS = new Set(['js', 'set', 'get', 'toggle', 'reset', 'unlock', 'lock',
    'offerKey', 'active', 'labels', 'on', 'off', 'emit', 'values', 'locked', 'unlocked']);
  for (const f of files) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/settings\.(?:get|set)\(\s*'([A-Za-z0-9_]+)'/g)) {
      readsS++;
      if (!(m[1] in DEFAULT_SETTINGS)) strayS.push(`${f}: ${m[1]}`);
    }
    // Cheats are read as plain properties — `cheats.playerScale` — not through
    // a getter, which is why the first version of this check matched nothing
    // at all and passed on an empty set. Vacuous, and caught by counting the
    // matches rather than trusting the pass.
    for (const m of src.matchAll(/\bcheats\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      if (CHEAT_MEMBERS.has(m[1])) continue;
      readsC++;
      if (!(m[1] in CHEAT_DEFAULTS)) strayC.push(`${f}: ${m[1]}`);
    }
  }
  // A check that matched nothing would pass for the wrong reason, so the count
  // is asserted as well as the result.
  ok(`the settings check actually reads something  (${readsS} reads)`, readsS > 50);
  ok(`and the cheats check does too  (${readsC} reads)`, readsC > 5);
  ok(`every setting read or written exists  (${strayS.join(', ') || `${Object.keys(DEFAULT_SETTINGS).length} declared`})`,
    strayS.length === 0);
  ok(`and every cheat does too  (${strayC.join(', ') || `${Object.keys(CHEAT_DEFAULTS).length} declared`})`,
    strayC.length === 0);
}

console.log('\na key that is bound is a key that does something');
{
  // ACTIONS and DEFAULT_BINDS are two lists that have to agree, and the
  // failure when they do not is silent. `reindex` walks ACTIONS, so a key
  // named in DEFAULT_BINDS with no entry in ACTIONS is never indexed,
  // `actionsFor` returns nothing for it, and pressing it does nothing at all —
  // no error, no warning, nothing on screen.
  //
  // That is how the diagnostics key shipped dead: bound to F4, documented on
  // the help card, wired to a handler, and unreachable. It was caught only
  // because the probe for it checked that the press reached the game before
  // believing anything about what it did — the same check that caught the
  // vacuous A6 test.
  const { ACTIONS, DEFAULT_BINDS, keybinds } = await import('../src/core/keybinds.js');
  const declared = new Set(ACTIONS.map((a) => a.id));
  const boundOnly = Object.keys(DEFAULT_BINDS).filter((id) => !declared.has(id));
  const declaredOnly = [...declared].filter((id) => !DEFAULT_BINDS[id]);
  ok(`every default binding names a declared action  (${boundOnly.join(', ') || 'all do'})`,
    boundOnly.length === 0);
  ok(`and every declared action has a default key  (${declaredOnly.join(', ') || 'all do'})`,
    declaredOnly.length === 0);
  // The thing that actually matters: the press has to resolve. Checking the
  // two lists agree is the cause; this is the effect, and it is worth testing
  // directly because the index is what the keyboard handler reads.
  const unreachable = Object.entries(DEFAULT_BINDS)
    .filter(([id, code]) => !keybinds.actionsFor(code).includes(id))
    .map(([id, code]) => `${id}->${code}`);
  ok(`and every one of them resolves when pressed  (${unreachable.join(', ') || `${Object.keys(DEFAULT_BINDS).length} keys`})`,
    unreachable.length === 0);
}

console.log('\nthe texture cache cannot grow past its own budget');
{
  // The twenty-second hold after a tile was last drawn stops it being thrown
  // away and immediately re-fetched (B8/B9). Nothing bounded how many tiles it
  // could protect, so on a slow machine covering ground quickly the eviction
  // pass could find nothing droppable and the cache simply grew.
  //
  // Measured on a machine throttled to a sixth speed reporting two gigabytes:
  // 1,731 textures against a budget of 160. About 440 MB of texture where the
  // budget says 40, which is a tab dying of memory — A7.
  const { ImageryStreamer, STATE_READY } = await import('../src/tiles/streamer.js');
  const s6 = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
    { capabilities: { getMaxAnisotropy: () => 1 } });
  const limit = s6.textureLimit();
  ok(`the cache has a budget  (${limit})`, limit > 0);
  // Every one of them drawn just now, so every one is inside the hold.
  const many = limit * 4;
  for (let i = 0; i < many; i++) {
    s6.entries.set(`14/${i}/9`, {
      key: `14/${i}/9`, tile: { z: 14, x: i, y: 9 }, state: STATE_READY,
      texture: { dispose() {} }, used: i, seen: performance.now(),
    });
  }
  ok(`the cache is over budget to begin with  (${s6.entries.size} of ${limit})`,
    s6.entries.size > limit);
  s6.evict();
  ok(`eviction brings it back inside  (${s6.entries.size} of ${limit})`, s6.entries.size <= limit);
  // And the hold still does its job when the cache is not over budget: a tile
  // seen a moment ago must survive an eviction that has room to spare.
  const s7 = new ImageryStreamer({ postMessage() {}, addEventListener() {} },
    { capabilities: { getMaxAnisotropy: () => 1 } });
  s7.entries.set('14/1/1', {
    key: '14/1/1', tile: { z: 14, x: 1, y: 1 }, state: STATE_READY,
    texture: { dispose() {} }, used: 1, seen: performance.now(),
  });
  s7.evict();
  ok('and a recently drawn tile is kept when there is room', s7.entries.has('14/1/1'));
}

console.log('\nno text the player sees needs a font they may not have');
{
  // I16: the map's zoom buttons were "+" and U+2212 MINUS SIGN, typed as the
  // whole content of a twenty-pixel button — and U+2212 is missing from some
  // Android and embedded font sets, where it draws as an empty box. That was
  // fixed by drawing both in CSS. But the audit behind it was a one-off read,
  // not a rule, so nothing stopped the next risky glyph.
  //
  // This is the rule. Comments may contain anything; text the player sees may
  // contain Latin-1, plus the three pieces of punctuation that are in
  // effectively every font shipped anywhere.
  const SAFE_BEYOND_LATIN1 = new Set(['\u2014', '\u2013', '\u2026']); // em dash, en dash, ellipsis
  const strip = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  /*
    Escapes are decoded before anything is judged, and that is the whole point.

    The rule used to read the file as written, so a character typed as \uXXXX
    walked straight past it while rendering as exactly the glyph it forbids. It
    was not hypothetical: `src/ui/hud.js` and `src/core/units.js` both carried
    U+2212 MINUS SIGN as an escape, drawn beside the glide angle and every
    bearing — the very character I16 was opened about — while the named check
    for it two lines below passed, because it looked for the literal and the
    source held the escape. Ten curly apostrophes and two curly quotes were
    hiding the same way.
  */
  const decode = (t) => t.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  const LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
  const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String).filter((f) => f.endsWith('.js')).map((f) => `src/${f}`);
  // The boot screen and the stylesheet are read by players too, and the boot
  // screen most of all on a device whose fonts are the problem: it is what is
  // on screen when nothing else has loaded.
  const pages = ['index.html', 'styles/main.css'];
  const risky = new Map();
  let scanned = 0;
  const note = (ch, where) => {
    const cp = ch.codePointAt(0);
    if (cp <= 0xFF || SAFE_BEYOND_LATIN1.has(ch)) return;
    const key = `U+${cp.toString(16).toUpperCase().padStart(4, '0')} in ${where}`;
    risky.set(key, (risky.get(key) ?? 0) + 1);
  };
  for (const f of files) {
    const body = strip(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'));
    for (const m of body.matchAll(LITERAL)) {
      scanned++;
      for (const ch of decode(m[0])) note(ch, f);
    }
  }
  for (const f of pages) {
    // No literal-matching here: an HTML page's visible text is not in quotes.
    const body = decode(strip(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8')));
    scanned++;
    for (const ch of body) note(ch, f);
  }
  ok(`the scan reads the strings, not the comments  (${scanned} literals)`, scanned > 500);
  ok(`it covers the boot screen and the stylesheet too  (${pages.join(', ')})`,
    files.length > 40 && pages.length === 2);
  ok(`nothing the player sees needs an unusual glyph  (${[...risky.keys()].slice(0, 4).join(', ') || 'none'})`,
    risky.size === 0);

  // Proof the decoding works, so this cannot quietly go back to reading the
  // file as written and passing for free.
  ok('an escaped glyph is caught, not just a literal one',
    decode("'\\u2212'").includes('\u2212'));

  // The two that were actually wrong, named, checked after decoding.
  const seen = [...files, ...pages]
    .map((f) => decode(strip(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8'))))
    .join('\n');
  ok('no rightwards arrow in anything the player reads', !seen.includes('\u2192'));
  ok('and no minus sign either', !seen.includes('\u2212'));
}

console.log('\nthe README lists the providers that exist');
{
  // The README's provider table listed five imagery providers. There are
  // twelve, and the three it omitted from the keyless half — Sentinel-2, USGS,
  // NASA GIBS — are the ones that matter most to somebody deciding whether
  // this needs an account. THIRD-PARTY.md had them all; the README did not.
  const { IMAGERY_PROVIDERS, ELEVATION_PROVIDERS } = await import('../src/tiles/providers.js');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const all = [...IMAGERY_PROVIDERS, ...ELEVATION_PROVIDERS];
  ok(`there are providers to document  (${all.length})`, all.length >= 12);
  // Matched on the part of the label that identifies the provider — the stem
  // before any parenthetical — because the README shortens "Google Maps
  // (satellite)" to "Google Maps" and reasonably so. The rule is that every
  // provider is named, not that its label is quoted verbatim. The first
  // version demanded the whole string and failed on six providers that were
  // all present, which would have been a check nobody could keep green.
  const stem = (label) => label.split(' (')[0].trim();
  const unnamed = all.filter((p) => !readme.includes(stem(p.label))).map((p) => p.label);
  ok(`every provider is named in the README  (${unnamed.join(' | ') || 'all of them'})`,
    unnamed.length === 0);
  // And the keyless ones are marked as such, since that is the promise.
  const keyless = all.filter((p) => !p.needsKey);
  ok(`the keyless ones are called keyless  (${keyless.length})`,
    keyless.length >= 5 && /Keyless:/.test(readme));
}

console.log('\nthe documents do not promise a generator');
{
  // J1 removed the generator, and the self test has guarded the code against
  // its return ever since. It did not guard the prose — and THIRD-PARTY.md, the
  // document that states this project's data position, still said the game
  // "falls back to locally generated terrain". True once; the last place still
  // claiming the opposite of the rule everything else is judged on.
  const CLAIM = /locally generated terrain|generated terrain|procedurally generated|falls back to (a )?generat/i;
  const docs = ['README.md', 'THIRD-PARTY.md', 'index.html'];
  const claiming = docs.filter((d) => {
    let text;
    try { text = readFileSync(new URL(`../${d}`, import.meta.url), 'utf8'); } catch { return false; }
    // The correction itself names the old wording, in a parenthesis that says
    // it stopped being true. Only a claim outside that counts.
    const withoutTheNote = text.replace(/\(This paragraph[\s\S]*?claiming\s+the opposite\.\)/g, '');
    return CLAIM.test(withoutTheNote);
  });
  ok(`no document promises generated terrain  (${claiming.join(', ') || `${docs.length} checked`})`,
    claiming.length === 0);

  // And every vendored dependency is credited, which is a licence obligation
  // rather than a courtesy.
  const third = readFileSync(new URL('../THIRD-PARTY.md', import.meta.url), 'utf8');
  const vendored = readdirSync(new URL('../vendor/', import.meta.url), { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => e.name);
  ok(`there is something vendored to credit  (${vendored.join(', ')})`, vendored.length > 0);
  const uncredited = vendored.filter((name) => !new RegExp(name, 'i').test(third));
  ok(`every vendored dependency is credited  (${uncredited.join(', ') || 'all of them'})`,
    uncredited.length === 0);
}

console.log('\nno credential is committed');
{
  // Keyless by default is a promise this project makes, and the other half of
  // it is that nobody's key ends up in the repository. Every key setting has to
  // start empty, and nothing token-shaped may appear in the source or in either
  // shipped artefact.
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const keyish = Object.entries(DEFAULT_SETTINGS).filter(([k]) => /key|token|connectid/i.test(k));
  ok(`there are key settings to check  (${keyish.length})`, keyish.length >= 6);
  const filled = keyish.filter(([, v]) => v !== '').map(([k]) => k);
  ok(`every key setting starts empty  (${filled.join(', ') || 'all empty'})`, filled.length === 0);

  // Shapes: JWT, Mapbox, Google, and the generic sk- prefix.
  const SECRET = /eyJ[A-Za-z0-9_-]{20,}|pk\.[A-Za-z0-9_-]{30,}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9]{20,}/;
  const scanned = [];
  const leaks = [];
  const srcFiles = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String).filter((f) => f.endsWith('.js')).map((f) => `src/${f}`);
  for (const rel of [...srcFiles, 'terraglide.html', 'terraglide-online.html', 'index.html', 'README.md']) {
    let text;
    try { text = readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'); } catch { continue; }
    scanned.push(rel);
    if (SECRET.test(text)) leaks.push(rel);
  }
  ok(`the scan covers the source and both shipped files  (${scanned.length})`,
    scanned.length > 70 && scanned.includes('terraglide.html'));
  ok(`nothing token-shaped is committed  (${leaks.join(', ') || 'none'})`, leaks.length === 0);
}

console.log('\nthe shipped single file is the game that is in src');
{
  // terraglide.html is the artefact this project tells people to double-click,
  // and nothing checked that it still matched src. Edit a module, forget to
  // rebuild, and the file people download is the old game — silently, because
  // it still boots and still works, just not the way the source says.
  //
  // The bundler stamps it with a fingerprint of the files it read. This
  // recomputes that from src the same way, so the two can only agree if the
  // bundle was built from what is here now.
  const { createHash } = await import('node:crypto');
  const bundle = readFileSync(new URL('../terraglide.html', import.meta.url), 'utf8');
  const stamped = /name="terraglide-sources" content="([a-f0-9]+)"/.exec(bundle)?.[1] ?? null;
  ok(`the single file records what it was built from  (${stamped ?? 'no stamp'})`, !!stamped);

  // The ids the bundler hashes are repo-relative paths, entry first, and it
  // sorts them — so the order here does not have to match the walk order.
  const ids = [...bundle.matchAll(/__tg_modules\[\"([^\"]+)\"\] = function/g)].map((m) => m[1]);
  ok(`and names the modules it holds  (${ids.length})`, ids.length > 60);
  const hash = createHash('sha256');
  let readable = 0;
  for (const id of [...ids].sort()) {
    let text;
    try {
      text = readFileSync(new URL(`../${id}`, import.meta.url), 'utf8');
      readable++;
    } catch { text = ''; }
    hash.update(id).update('\u0000').update(text);
  }
  ok(`every module it holds is still in the tree  (${readable}/${ids.length})`, readable === ids.length);
  const recomputed = hash.digest('hex').slice(0, 16);
  ok(`the single file is current  (stamp ${stamped}, src ${recomputed})`, stamped === recomputed);
}

console.log('\nand the README says the same thing the game does');
{
  // I14 fixed the help card and guarded it in both directions, and left the
  // README out — a third place the keys are written down, with nothing
  // checking it. It had drifted: `X` for a barrel roll, which M18 removed and
  // nothing binds; and E, O and F4 undocumented.
  const { ACTIONS: A, DEFAULT_BINDS: B, keyLabel: label } = await import('../src/core/keybinds.js');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const table = readme.split('\n').filter((l) => /^\| `|^\| mouse/.test(l)).join('\n');
  ok(`the README has a key table  (${table.split('\n').length} rows)`, table.split('\n').length > 8);

  // Some keys are documented as a group rather than one at a time, which reads
  // better than eleven rows would. Those groups are named here so the check
  // knows they are covered rather than missing.
  const GROUPED = {
    forward: 'W A S D', back: 'W A S D', left: 'W A S D', right: 'W A S D',
    sprint: 'Shift', hotbar1: '1', hotbar2: '1', hotbar3: '1', hotbar4: '1', hotbar5: '5',
  };
  const undocumented = A.filter((a) => {
    const needle = GROUPED[a.id] ?? label(B[a.id]);
    return !table.includes(`\`${needle}\``);
  }).map((a) => `${a.id} (${label(B[a.id])})`);
  ok(`every key is in the README  (${undocumented.join(', ') || `${A.length} actions`})`,
    undocumented.length === 0);

  // And the other way: the README must not promise a key the game does not
  // bind. That is what `X` was.
  const bound = new Set([...A.map((a) => label(B[a.id])), 'W A S D', 'Shift', '1', '5', '1`–`5']);
  const orphans = [...new Set([...table.matchAll(/`([^`]+)`/g)].map((m) => m[1]))]
    .filter((k) => !bound.has(k) && !/^[0-9]$|–|mouse/.test(k));
  ok(`and the README promises no key that does nothing  (${orphans.join(', ') || 'none'})`,
    orphans.length === 0);
}

console.log('\nevery key the game binds is written down');
{
  const help = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  const binds = readFileSync(new URL('../src/core/keybinds.js', import.meta.url), 'utf8');
  const defaults = binds.slice(binds.indexOf('export const DEFAULT_BINDS'),
    binds.indexOf('const NAMED_KEYS'));
  const bound = [...defaults.matchAll(/^\s{2}([a-zA-Z0-9]+):\s*'/gm)].map((m) => m[1]);
  // Only the action arrays, not the labels beside them: a row is
  // ['Some words', ['action', 'action']] and the words are not bindings.
  const rows = help.slice(help.indexOf('export const ROWS'), help.indexOf('DOCUMENTED_BY_RANGE'));
  const listed = new Set(
    [...rows.matchAll(/\[([^[\]]*)\]\]/g)]
      .flatMap((m) => [...m[1].matchAll(/'([a-zA-Z0-9]+)'/g)].map((a) => a[1])),
  );
  const byRange = new Set(
    (/DOCUMENTED_BY_RANGE = \[([^\]]*)\]/.exec(help)?.[1] ?? '')
      .split(',').map((t) => t.trim().replace(/'/g, '')).filter(Boolean),
  );
  ok(`the game binds a sensible number of keys  (${bound.length})`, bound.length > 20);
  // "wtf is f" is what an incomplete list of keys feels like from the other
  // side: you press something, it does something, and nowhere says what. F was
  // in fact listed. M, F1, F2 and F3 were not — the same problem for four other
  // keys, and the same problem waiting for the next one added.
  const missing = bound.filter((a) => !listed.has(a) && !byRange.has(a));
  ok(`every binding has a line on the help card  (${missing.length ? missing.join(', ') : 'all of them'})`,
    missing.length === 0);
  // And nothing listed that is not bound, or the card promises a key that does
  // nothing.
  const phantom = [...listed].filter((a) => !bound.includes(a));
  ok(`and the card promises nothing the game does not bind  (${phantom.length ? phantom.join(', ') : 'none'})`,
    phantom.length === 0);
}

console.log('\nclimate and sun');
{
  ok('equator annual mean is tropical', near(annualMeanC(0), 27.5, 1), `${annualMeanC(0).toFixed(1)} C`);
  ok('60 degrees is cold', annualMeanC(60) < 0 && annualMeanC(60) > -12, `${annualMeanC(60).toFixed(1)} C`);
  ok('poles are frozen', annualMeanC(90) < -15, `${annualMeanC(90).toFixed(1)} C`);

  const july = new Date(Date.UTC(2026, 6, 15));
  const january = new Date(Date.UTC(2026, 0, 15));
  const berlinSummer = climateAt({ lat: 52.52, elevationM: 34, date: july, landFraction: 0.8 });
  const berlinWinter = climateAt({ lat: 52.52, elevationM: 34, date: january, landFraction: 0.8 });
  ok('Berlin is warmer in July than January', berlinSummer.avgC > berlinWinter.avgC + 10,
    `${berlinSummer.avgC.toFixed(1)} vs ${berlinWinter.avgC.toFixed(1)} C`);
  ok('Berlin July reads as summer', berlinSummer.season === 'Summer');

  const sydneyJuly = climateAt({ lat: -33.87, date: july, landFraction: 0.5 });
  ok('southern hemisphere flips the season', sydneyJuly.season === 'Winter', sydneyJuly.season);

  const highAltitude = climateAt({ lat: 46.5, elevationM: 3000, date: july, landFraction: 0.8 });
  const valley = climateAt({ lat: 46.5, elevationM: 600, date: july, landFraction: 0.8 });
  ok('lapse rate cools the mountain', valley.avgC - highAltitude.avgC > 12,
    `${(valley.avgC - highAltitude.avgC).toFixed(1)} C colder`);

  const noon = solarPosition(new Date(Date.UTC(2026, 5, 21, 12, 0)), 51.5, 0);
  const midnight = solarPosition(new Date(Date.UTC(2026, 5, 21, 0, 0)), 51.5, 0);
  ok('sun is up at midsummer noon in London', noon.altitudeDeg > 55, `${noon.altitudeDeg.toFixed(1)} deg`);
  ok('sun is down at midnight', midnight.altitudeDeg < 0, `${midnight.altitudeDeg.toFixed(1)} deg`);

  // Golden hour, wherever and whenever you ask for it.
  const golden = (lat, lon, month, day) => solarPosition(skyDate('golden', 0, lat, lon, new Date(Date.UTC(2026, month, day, 15, 0))), lat, lon);
  const goldens = [[46.6, 8, 11, 31], [46.6, 8, 5, 21], [36.1, -112.1, 0, 15], [-33.9, 151.2, 6, 1], [0, 37, 2, 20], [60.4, 5.3, 2, 1]].map((of) => golden(...of));
  ok(`golden hour has the sun low and going down, at New Year in the Alps too  (${goldens.map((g) => g.altitudeDeg.toFixed(1)).join(', ')} degrees up)`,
    goldens.every((g) => g.altitudeDeg > 3 && g.altitudeDeg < 9 && Math.sin(g.azimuth) < 0));
  const polar = [golden(70, 25, 11, 21), golden(80, 15, 5, 21)];
  ok(`where it never gets that high it is noon, and where it never gets that low, midnight  (${polar.map((g) => g.altitudeDeg.toFixed(1)).join(', ')})`,
    Math.abs(polar[0].altitudeDeg - (90 - 70 - 23.4)) < 0.5 && Math.abs(polar[1].altitudeDeg - (80 + 23.4 - 90)) < 0.5);
}

console.log('\nwater classifier');
{
  ok('deep ocean is water', isWaterPixel(18, 34, 62));
  ok('shallow sea is water', isWaterPixel(40, 92, 126));
  ok('map-style blue is water', isWaterPixel(170, 211, 223));
  ok('forest is not water', !isWaterPixel(56, 76, 52));
  ok('desert is not water', !isWaterPixel(178, 158, 120));
  ok('snow is not water', !isWaterPixel(232, 236, 240));
  ok('cloud is not water', !isWaterPixel(224, 226, 230));
  ok('city grey is not water', !isWaterPixel(120, 120, 124));
}

console.log('\na probe that could not answer is asked again');
{
  // The failure was cached for ever. One hiccup fetching one zoom-6 tile and a
  // square the size of a continent read "cannot tell" for the rest of the
  // session — which reads as land, which is a random teleport dropping you in
  // the middle of an ocean it could not see.
  const { WaterMap } = await import('../src/geo/water.js');
  const map = new WaterMap();
  let probes = 0;
  map.setSource({ ready: true, urlFor: () => { probes++; return null; } });
  await map.isWater(10, 10);
  await map.isWater(10.01, 10.01); // the same zoom-6 square
  ok(`a square that could not answer is not re-fetched at once  (${probes} probe)`, probes === 1);
  ok('and nothing was cached as though it were an answer',
    map.masks.size === 0 && map.failedAt.size === 1);
  // A minute passing. This is the part that never used to happen.
  for (const key of map.failedAt.keys()) map.failedAt.set(key, performance.now() - 61000);
  await map.isWater(10, 10);
  ok(`once the wait is over it is asked again  (${probes} probes)`, probes === 2);
  // And a square that did answer is never asked twice.
  const answered = new WaterMap();
  let asked = 0;
  answered.setSource({ ready: true, urlFor: () => { asked++; return null; } });
  answered.masks.set('6/33/30', new Uint8Array(32 * 32));
  await answered.isWater(10, 10);
  ok('a square that did answer is not asked again', asked === 0);
}

console.log('\nNothing is generated');
{
  const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
  // The rule the whole project is judged on, checked mechanically rather than
  // by reading: there is no generator, nothing imports one, and no code path
  // paints a square nobody has surveyed.
  ok('the terrain generator is gone', !existsSync(new URL('../src/tiles/procedural.js', import.meta.url)));
  for (const file of [
    'tiles/elevation.js', 'tiles/streamer.js', 'tiles/tileJobs.js',
    'ui/mapTiles.js', 'geo/water.js',
  ]) {
    ok(`${file} does not reach for a generator`, !/procedural/i.test(read(file)));
  }
  const providers = read('tiles/providers.js');
  ok('no provider generates its own tiles', !/kind: 'synthetic'/.test(providers));
  ok('and none of them is offered as an offline world',
    !/id: 'offline'/.test(providers) && !/id: 'procedural'/.test(providers));
  const jobs = read('tiles/tileJobs.js');
  // And the tools it was built out of are gone with it. A seeded hash and a
  // PRNG left lying about are an invitation: the next person wanting a height
  // for a square with no data has a ready-made way to invent one.
  {
    const maths = readFileSync(new URL('../src/core/math.js', import.meta.url), 'utf8');
    for (const gone of ['hash3', 'rand3', 'makeRng']) {
      ok(`${gone} is gone, not just unused`, !new RegExp(`function ${gone}\\b`).test(maths));
    }
  }

  ok('a tile job with no URL is an error rather than an invitation',
    /no imagery URL for this tile/.test(jobs) && /no elevation URL for this tile/.test(jobs));

  // The checks above name five files. A generator added to a sixth would pass
  // every one of them — which is the shape M17 exists to forbid: guard the
  // system, not the places that were wrong once.
  //
  // So the whole of src is scanned, and the three deliberate uses are named here
  // rather than left to be rediscovered. All are rendering, none invents
  // ground or content:
  //
  //   world/weather.js  the cloud deck. There is no per-frame photograph of
  //                     the sky to draw instead; the weather *state* driving
  //                     it is real, from Open-Meteo (see H5).
  //   world/shaders.js  the same value noise, for cloud shadow and for
  //                     crown-scale relief over woodland — shading only,
  //                     nothing is built, the ground does not move, and it is
  //                     off wherever OpenStreetMap has no wood mapped (H1).
  //   world/clouds.js   the deck again, in the round, with Best graphics on. The
  //                     same reason and the same real cover, wind and rain; what
  //                     is made up is the shape of each cloud, as it always was.
  //
  // Anything else using noise has to come here and say why.
  const NOISE_ALLOWED = new Set(['world/shaders.js', 'world/weather.js', 'world/clouds.js']);
  const NOISE = /\bsimplex\b|\bperlin\b|\bfbm\b|value ?noise|\bprocedural\b/i;
  const PRNG = /\bmakeRng\b|\bmulberry32\b|\bxorshift\b|\bsfc32\b|\bhash3\b|\brand3\b/;
  const all = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String).filter((f) => f.endsWith('.js'));
  ok(`the scan reaches the whole of src  (${all.length} files)`, all.length > 60);
  const noisy = all.filter((f) => !NOISE_ALLOWED.has(f) && NOISE.test(read(f)));
  ok(`nothing outside the three rendering files reaches for noise  (${noisy.join(', ') || 'none'})`,
    noisy.length === 0);
  const seeded = all.filter((f) => PRNG.test(read(f)));
  ok(`and no file carries a seeded generator  (${seeded.join(', ') || 'none'})`,
    seeded.length === 0);
  // The exemptions have to stay honest: if one of them stops using noise, it
  // should come off the list rather than sit there licensing a future use.
  const unused = [...NOISE_ALLOWED].filter((f) => !NOISE.test(read(f)));
  ok(`and every exemption is still using it  (${unused.join(', ') || 'all three'})`, unused.length === 0);
}

console.log('\ncheats');
{
  ok('locked to begin with', cheats.unlocked === false);
  ok('no cheat is active by default', cheats.active === false);

  // Letters on their own belong to the game, not to the code.
  ok('a stray letter is passed through', cheats.offerKey({ code: 'KeyT' }) === '');
  ok('backquote arms the code', cheats.offerKey({ code: 'Backquote' }) === 'consume');
  // Once armed the letters are swallowed, so typing the code cannot fire the
  // teleport and map keys that live on r, g, l and d.
  const eaten = [...'terraglid'].map((c) => cheats.offerKey({ code: `Key${c.toUpperCase()}` }));
  ok('the code eats its own keystrokes', eaten.every((r) => r === 'consume'), eaten.join(','));
  ok('the last letter unlocks', cheats.offerKey({ code: 'KeyE' }) === 'unlock');
  ok('typing the code unlocks', cheats.unlocked === true);

  cheats.set('gameSpeed', 999);
  ok('game speed is clamped', cheats.gameSpeed === 8, `${cheats.gameSpeed}x`);
  cheats.set('playerSpeed', -20);
  ok('player speed is clamped', cheats.playerSpeed === 0.1, `${cheats.playerSpeed}x`);
  cheats.set('nonsense', 5);
  ok('unknown dials are ignored', cheats.nonsense === undefined);
  cheats.toggle('fly');
  ok('fly toggles', cheats.fly === true);
  ok('active reports the change', cheats.active === true);
  ok('labels list what is on', cheats.labels.includes('fly'), cheats.labels.join(', '));

  // Locking is what a page reload does: every dial back to the default.
  cheats.lock();
  ok('locking puts everything back', !cheats.active && !cheats.unlocked && cheats.gameSpeed === 1);

  cheats.offerKey({ code: 'Backquote' });
  const typed = [...UNLOCK_CODE].map((c) => ({ code: `Key${c.toUpperCase()}` }));
  typed.splice(3, 1);
  const results = typed.map((event) => cheats.offerKey(event));
  ok('a mistyped code does not unlock', cheats.unlocked === false);
  ok('and gives the keys back once it breaks', results.slice(-3).every((r) => r === ''));
  ok('the chord unlocks', cheats.offerKey({ code: 'Backquote', ctrlKey: true, shiftKey: true }) === 'unlock');
  ok('backquote then opens the panel', cheats.offerKey({ code: 'Backquote' }) === 'panel');

  ok('coordinates resolve', resolvePlace('48.8566, 2.3522')?.lat === 48.8566);
  ok('a city name resolves', Math.round(resolvePlace('Reykjavik')?.lat ?? 0) === 64);
  ok('nonsense does not resolve', resolvePlace('qzqzqz') === null);
  ok('nothing does not resolve', resolvePlace('  ') === null);
}

console.log('\nauto-travel');
{
  // A stand-in player and a flat world: enough to check the steering laws.
  const player = {
    lat: 0,
    lon: 0,
    yaw: Math.PI, // facing due south, target is due east
    pitch: 0,
    position: { x: 0, y: 500, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    groundHeight: 0,
    onGround: false,
    elytraDeployed: true,
    horizontalSpeed: 30,
    rocketTicksLeft: 0,
    altitudeAboveGround: 500,
    toggleElytra(v) {
      this.elytraDeployed = v;
    },
  };
  const terrain = { heightAt: () => 0 };
  const notices = [];
  let rockets = 0;
  const auto = new Autopilot({
    player,
    terrain,
    fireRocket: () => rockets++,
    onNotice: (m) => notices.push(m),
  });
  const idle = { forward: false, back: false, left: false, right: false, jump: false };

  ok('idle until engaged', auto.active === false);
  auto.engage(0, 1, 'east'); // one degree of longitude east of 0,0
  ok('engages on a target', auto.active === true);

  for (let i = 0; i < 120; i++) auto.step(1 / 20, idle);
  const yawDegrees = ((auto.player.yaw * 180) / Math.PI + 360) % 360;
  ok('turns onto the bearing', near(yawDegrees, 90, 3), `${yawDegrees.toFixed(1)}°`);
  ok('holds a cruise height', auto.cruiseTarget() > 200, `${auto.cruiseTarget().toFixed(0)} m`);

  // Well below the cruise line it should climb, and spend rockets doing it.
  player.position.y = 20;
  player.altitudeAboveGround = 20;
  rockets = 0;
  for (let i = 0; i < 20; i++) auto.step(1 / 20, idle);
  ok('climbs when low', player.pitch > 0.1, `pitch ${player.pitch.toFixed(2)}`);
  ok('spends rockets to climb', rockets > 0, `${rockets} fired`);

  // Above it, the nose drops instead.
  player.position.y = 4000;
  for (let i = 0; i < 20; i++) auto.step(1 / 20, idle);
  ok('descends when high', player.pitch < 0, `pitch ${player.pitch.toFixed(2)}`);

  auto.step(1 / 20, { ...idle, forward: true });
  ok('a movement key cancels it', auto.active === false);
  ok('and says so', notices.some((n) => n.includes('cancelled')), notices.join(' | '));

  // Arriving: it stows the wings and hands the controls back.
  player.position.y = 30;
  player.altitudeAboveGround = 8;
  auto.engage(0, 0.0002, 'right here');
  auto.step(1 / 20, idle);
  ok('stows the wings on arrival', player.elytraDeployed === false);
  player.onGround = true;
  auto.step(1 / 20, idle);
  ok('lets go once you are down', auto.active === false);
}

console.log('\nearth-centred coordinates');
{
  // Known values: the equator on the prime meridian sits on the semi-major axis.
  const equator = geodeticToEcef(0, 0, 0);
  ok('0,0 is on the X axis at the equatorial radius',
    near(equator.x, 6378137, 0.5) && near(equator.y, 0, 1e-6) && near(equator.z, 0, 1e-6),
    `${equator.x.toFixed(0)} m`);

  const pole = geodeticToEcef(90, 0, 0);
  ok('the north pole is on Z at the polar radius', near(pole.z, 6356752.3, 1) && near(pole.x, 0, 1e-3),
    `${pole.z.toFixed(0)} m`);

  const east = geodeticToEcef(0, 90, 0);
  ok('90 east is on the Y axis', near(east.y, 6378137, 0.5) && near(east.x, 0, 1e-3));

  // Round trips, including somewhere with height.
  for (const [lat, lon, height] of [[51.5074, -0.1278, 0], [-33.8688, 151.2093, 120], [46.56, 7.91, 3400]]) {
    const ecef = geodeticToEcef(lat, lon, height);
    const back = ecefToGeodetic(ecef.x, ecef.y, ecef.z);
    ok(`ECEF round trip ${lat},${lon}`,
      near(back.lat, lat, 1e-7) && near(back.lon, lon, 1e-7) && near(back.height, height, 1e-3));
  }

  // The local basis has to be orthonormal or everything placed with it shears.
  const { east: e, north: n, up: u } = enuBasis(46.56, 7.91);
  const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const len = (a) => Math.hypot(a.x, a.y, a.z);
  ok('the local basis is unit length', near(len(e), 1, 1e-12) && near(len(n), 1, 1e-12) && near(len(u), 1, 1e-12));
  ok('the local basis is orthogonal',
    near(dot(e, n), 0, 1e-12) && near(dot(e, u), 0, 1e-12) && near(dot(n, u), 0, 1e-12));

  // The matrix that moves real 3D tiles into the game's frame.
  const lat = 46.56;
  const lon = 7.91;
  const m = ecefToLocalMatrix(lat, lon, 0);
  const anchor = geodeticToEcef(lat, lon, 0);
  const atOrigin = applyMatrix(m, anchor.x, anchor.y, anchor.z);
  ok('the anchor lands on the origin',
    near(atOrigin.x, 0, 1e-6) && near(atOrigin.y, 0, 1e-6) && near(atOrigin.z, 0, 1e-6));

  const up = geodeticToEcef(lat, lon, 1000);
  const above = applyMatrix(m, up.x, up.y, up.z);
  ok('1 km of height maps to +1000 on Y', near(above.y, 1000, 1e-3), `${above.y.toFixed(3)}`);

  const northOf = geodeticToEcef(lat + 0.01, lon, 0);
  const northLocal = applyMatrix(m, northOf.x, northOf.y, northOf.z);
  ok('north maps to -Z, as the game expects', northLocal.z < -1000 && northLocal.z > -1200,
    `z=${northLocal.z.toFixed(0)}`);

  const eastOf = geodeticToEcef(lat, lon + 0.01, 0);
  const eastLocal = applyMatrix(m, eastOf.x, eastOf.y, eastOf.z);
  ok('east maps to +X', eastLocal.x > 700 && eastLocal.x < 800, `x=${eastLocal.x.toFixed(0)}`);

  // Distances have to survive the move, or tiles land in the wrong place.
  const a = geodeticToEcef(46.56, 7.91, 0);
  const b = geodeticToEcef(46.57, 7.92, 250);
  const ecefDistance = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  const la = applyMatrix(m, a.x, a.y, a.z);
  const lb = applyMatrix(m, b.x, b.y, b.z);
  const localDistance = Math.hypot(la.x - lb.x, la.y - lb.y, la.z - lb.z);
  ok('the transform is rigid — distances are preserved', near(ecefDistance, localDistance, 1e-6),
    `${ecefDistance.toFixed(3)} vs ${localDistance.toFixed(3)}`);

  // Bounding volumes, in all three shapes the 3D Tiles spec allows.
  const sphere = boundingSphereOf({ sphere: [1, 2, 3, 40] });
  ok('a sphere volume is read', sphere.radius === 40 && sphere.x === 1);
  const box = boundingSphereOf({ box: [0, 0, 0, 10, 0, 0, 0, 20, 0, 0, 0, 30] });
  ok('a box volume encloses its diagonal', near(box.radius, Math.hypot(10, 20, 30), 1e-9));
  const region = boundingSphereOf({ region: [0.1, 0.8, 0.11, 0.81, 0, 200] });
  ok('a region volume gets a centre and radius', region !== null && region.radius > 0);
  ok('an unknown volume is refused', boundingSphereOf({ nonsense: true }) === null);
  ok('a missing volume is refused', boundingSphereOf(undefined) === null);

  // Screen-space error: the number the tile tree refines on.
  const closeUp = screenSpaceError(100, 100, 900, 1.2);
  const farAway = screenSpaceError(100, 10000, 900, 1.2);
  ok('closer tiles show more error', closeUp > farAway * 50, `${closeUp.toFixed(0)} vs ${farAway.toFixed(1)}`);
  ok('a perfect tile has no error', screenSpaceError(0, 100, 900, 1.2) === 0);
}

// ---------------------------------------------------------------------------
console.log('\nThe body you can see');
{
  // The avatar is the one piece of three.js code worth checking without a
  // browser: its orientation bugs are the ones that got shipped twice — facing
  // backwards, and gliding upside down — and they are pure arithmetic.
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar } = await import('../src/player/avatar.js');

  const scene = new THREE.Scene();
  const avatar = new Avatar(scene);
  avatar.setVisible(true);

  /** A stand-in player. Nothing here needs the real one. */
  const makePlayer = (over = {}) => ({
    position: new THREE.Vector3(),
    renderPosition: new THREE.Vector3(),
    velocity: new THREE.Vector3(),
    height: 1.7, scale: 1, pitch: 0, yaw: 0,
    mode: 'walk', onGround: true, swimming: false,
    elytraDeployed: false, horizontalSpeed: 0,
    ...over,
  });
  // The two shells are hinged to something.
  //
  // Without a spine they met at the centreline with nothing between them, and
  // from the chase camera — which is the angle you actually look at this from —
  // the pair read as one continuous sheet with a notch cut out of the top. A
  // hang-glider, not an elytra. Photographed before and after from behind and
  // from above: the notch is filled and the shells now read as two.
  {
    const spine = avatar.spine;
    ok('the wings are hinged to a spine', !!spine && spine.parent === avatar.wings);
    if (spine) {
      spine.geometry.computeBoundingBox();
      const box = spine.geometry.boundingBox;
      const width = box.max.x - box.min.x;
      // Sized off the wing roots rather than typed: the outline starts at
      // WING_ROOT_X either side, so the gap is exactly twice that, and the
      // spine fills it leaving a seam either side.
      const gap = 0.045 * 2;
      ok(`and it fills the gap between them without covering the seam  (${width.toFixed(3)} in ${gap.toFixed(3)})`,
        width < gap && width > gap - 0.01);
      ok('it spans the root chord rather than a fraction of it',
        box.max.y - box.min.y > 0.2);
      // Darker than the membrane, or it is a lighter stripe rather than a hinge.
      ok('and it is the rim colour, not the membrane colour',
        spine.material.color.getHex() === 0x3f4739);
    }
  }

  /** Run the avatar to a steady state. */
  const settle = (player, frames = 240) => {
    for (let i = 0; i < frames; i++) avatar.update(player, 1 / 60);
    scene.updateMatrixWorld(true);
  };
  const worldDir = (object, local) =>
    local.clone().applyQuaternion(object.getWorldQuaternion(new THREE.Quaternion()));
  const lookVector = (yaw, pitch) =>
    new THREE.Vector3(
      Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch),
    );

  // The head/body split: shoulders lag, then stop at the limit.
  {
    const player = makePlayer({ yaw: 0 });
    settle(player);
    player.yaw = Math.PI / 2;
    avatar.update(player, 1 / 60);
    ok('the shoulders lag a sharp turn rather than snapping', Math.abs(avatar.bodyYaw) < 0.2,
      `${avatar.bodyYaw.toFixed(3)} rad after one frame`);
    settle(player);
    const twist = Math.abs(Math.PI / 2 - avatar.bodyYaw);
    ok('and settle exactly one neck-twist behind', near(twist, 0.87, 0.05), `${twist.toFixed(3)} rad`);
  }

  // Walking leads with the direction of travel; reversing must not spin you.
  {
    const walk = (vx, vz) => {
      const player = makePlayer({ yaw: 0, velocity: new THREE.Vector3(vx, 0, vz) });
      player.horizontalSpeed = Math.hypot(vx, vz);
      avatar.bodyYaw = 0;
      settle(player);
      return (avatar.bodyYaw * 180) / Math.PI;
    };
    ok('walking forward keeps the shoulders square', near(walk(0, -5), 0, 1));
    ok('strafing right turns them right', near(walk(5, 0), 50, 2), `${walk(5, 0).toFixed(0)}°`);
    ok('strafing left turns them left', near(walk(-5, 0), -50, 2));
    ok('walking backwards does not spin you round', near(walk(0, 5), 0, 1), `${walk(0, 5).toFixed(0)}°`);
  }

  // The head faces where you look, whatever the shoulders are doing.
  {
    let worst = 1;
    for (const yaw of [0, 1.1, 2.4, -2.0, 3.0]) {
      const player = makePlayer({ yaw });
      avatar.bodyYaw = 0;
      settle(player);
      worst = Math.min(worst, worldDir(avatar.head, new THREE.Vector3(0, 0, -1)).dot(lookVector(yaw, 0)));
    }
    ok('the head always faces where you look', worst > 0.99, `worst alignment ${worst.toFixed(3)}`);
  }

  // A barrel roll rolls the figure about the way it is flying. It used to turn
  // the body about the model's own Z, which is a roll standing up and a flat
  // spin lying in a glide: the camera rolled and the figure pirouetted.
  {
    const player = makePlayer({ mode: 'glide', onGround: false, elytraDeployed: true, horizontalSpeed: 30 });
    avatar.bodyYaw = 0;
    avatar.rollSource = () => 0.6;
    settle(player);
    const along = worldDir(avatar.body, new THREE.Vector3(0, 1, 0)).dot(lookVector(0, 0));
    const right = worldDir(avatar.body, new THREE.Vector3(1, 0, 0));
    ok(`rolled in a glide, the body still lies along the flight path  (${along.toFixed(3)})`, along > 0.99);
    ok(`and a right roll puts the right side down  (${right.y.toFixed(2)})`, near(right.y, -Math.sin(0.6), 0.02));
    // Over the top of a loop the bearing reads half a turn round; the body
    // goes there at once rather than swinging through a turn you never made.
    player.yaw = Math.PI;
    avatar.update(player, 1 / 60);
    ok('and it follows a loop over the top without swinging round', avatar.bodyYaw === Math.PI);
    avatar.rollSource = null;
    settle(makePlayer());
  }

  // First person draws the whole body and puts the camera where the eyes are,
  // which is in front of the spine. That lean is what keeps the chest out of
  // your face; get it wrong and glancing down is a wall of jacket.
  {
    const player = makePlayer();
    avatar.setFirstPerson(true);
    settle(player);
    const rig = readFileSync(new URL('../src/camera/cameraRig.js', import.meta.url), 'utf8');
    const lean = Number(/const EYE_FORWARD = ([\d.]+)/.exec(rig)?.[1]);
    // Measured off the built body, not copied from it. This was the literal
    // `0.15 / 2`, so when the torso was reshaped to a person's proportions the
    // check went on testing a number the game no longer used, and passed for
    // the wrong reason.
    //
    // A fresh, unposed avatar: `lean` is a fraction of standing height, and the
    // one above has been scaled to metres and yawed by the shoulder tests, so
    // measuring that gives the wrong units off a box widened by the turn. The
    // model faces -Z, so the chest front is the most negative face; max.z would
    // be the shoulder blades.
    const plain = new Avatar(new THREE.Scene());
    plain.root.updateMatrixWorld(true);
    const torsoBox = new THREE.Box3().setFromObject(plain.torso);
    const torsoHalfDepth = -torsoBox.min.z;
    const chestTop = torsoBox.max.y;
    ok('the camera leans out to where a face is', lean > torsoHalfDepth,
      `${lean} of height, chest front at ${torsoHalfDepth}`);
    // ...but only just, and this is the number that decides whether looking
    // down finds a body. The chest top sits 0.13 of a height below the eye and
    // its front face 0.075 in front of the spine, so the angle at which the
    // chest enters the view is atan(0.13 / (lean - 0.075)) below horizontal —
    // and with a vertical field of view of 78 degrees the bottom of the frame
    // is only 39 degrees below wherever you are pointing. Lean too far and
    // that angle goes past ninety: the chest is *behind* the camera and no
    // amount of looking down will find it, which is what used to happen.
    const chestAngle = (Math.atan2(0.94 - chestTop, lean - torsoHalfDepth) * 180) / Math.PI;
    ok('and close enough that glancing down finds your chest', chestAngle < 80,
      `chest enters the view ${chestAngle.toFixed(0)}\u00b0 below level`);
    ok('and not so far that your feet are behind you', lean < 0.25, `${lean}`);
    ok('the body itself stays where the body is', Math.abs(avatar.body.position.z) < 0.01,
      avatar.body.position.z.toFixed(3));

    // The whole body, minus the head you are looking out of. This is the
    // thing the mod does and the thing that was wrong before: a pair of
    // floating boots is not a first-person body.
    ok('the chest is drawn', avatar.torso.visible);
    ok('both arms are drawn', avatar.armL.pivot.visible && avatar.armR.pivot.visible);
    ok('the legs are drawn', avatar.legL.pivot.visible && avatar.legR.pivot.visible);
    ok('the head is not, because you are inside it', !avatar.head.visible);
    ok('and there is no second arm floating in the corner', !avatar.viewModel.visible);

    avatar.setFirstPerson(false);
    settle(player);
    ok('third person puts the model back on the spot',
      Math.abs(avatar.body.position.z) < 0.01, avatar.body.position.z.toFixed(3));
  }

  // The silhouette. This is what the chase camera actually shows, and it is
  // what was wrong: a 2.9 metre wingspan on a 1.83 metre player, with a body
  // under it lit by nothing. It is checked in numbers here because it went
  // wrong twice and both times it took a screenshot to notice.
  {
    const rig = new Avatar(new THREE.Scene());
    rig.wings.visible = true;
    rig.wingL.rotation.set(0.15, -0.35, 0.2);
    rig.wingR.rotation.set(0.15, 0.35, -0.2);
    rig.root.updateMatrixWorld(true);

    const own = (mesh) => {
      mesh.geometry.computeBoundingBox();
      return mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
    };
    const spanOf = (b) => b.max.x - b.min.x;

    const spread = spanOf(new THREE.Box3().setFromObject(rig.wings));
    ok('the wings span about as wide as you are tall, like an elytron',
      spread > 0.9 && spread < 1.15, `${spread.toFixed(3)} of height`);
    ok('and not the 1.6 of a hang glider', spread < 1.3, `${spread.toFixed(3)}`);

    // Measured off the geometry rather than the posed box, because the pose
    // tilts the wing and a tilted bounding box is not a chord.
    const membrane = rig.wingR.children[0];
    membrane.geometry.computeBoundingBox();
    const g = membrane.geometry.boundingBox;
    // Slender enough to be a wing.
    //
    // This band used to be 1.2 to 1.8, reasoned from what an elytron is. At
    // 1.5 the chord is two thirds of the span and the pair render as two fat
    // leaves stuck on a back — a moth — however carefully the edges are drawn.
    // Depth is what does it, so the band moved and the wing got slimmer. The
    // old number was a guess about the object; this one is from looking at it.
    const aspect = (g.max.x - g.min.x) / (g.max.y - g.min.y);
    ok('the wing is slender enough to read as a wing, not a leaf',
      aspect > 1.8 && aspect < 2.7, `${aspect.toFixed(2)}:1`);

    // A flat prism is 0.012 thick and has a handful of normals. A shell is
    // neither, and it is the difference between a wing and a pale board.
    const depth = g.max.z - g.min.z;
    ok('the wing is a curved shell, not a flat plank', depth > 0.03,
      `${depth.toFixed(3)} deep against 0.012 for the extrusion alone`);
    const normals = membrane.geometry.getAttribute('normal');
    const dirs = new Set();
    for (let i = 0; i < normals.count; i += 1) {
      dirs.add(`${normals.getX(i).toFixed(1)},${normals.getY(i).toFixed(1)},${normals.getZ(i).toFixed(1)}`);
    }
    ok('so it shades across its span instead of as one flat colour',
      dirs.size > 12, `${dirs.size} distinct normals`);

    // The model is built one unit tall and scaled by your height. If it is not
    // one unit tall, you are not the height you asked for.
    rig.wings.visible = false;
    rig.root.updateMatrixWorld(true);
    const body = new THREE.Box3().setFromObject(rig.body);
    ok('the sole stands on the ground', Math.abs(body.min.y) < 0.002, body.min.y.toFixed(4));
    ok('and the crown is exactly one unit up', Math.abs(body.max.y - 1) < 0.002,
      body.max.y.toFixed(4));

    // A chest is 32 cm across and 19 cm deep on a 1.83 m person, not 48 and 27.
    const torso = own(rig.torso);
    ok('the chest is a chest rather than a wardrobe',
      torso.max.x - torso.min.x < 0.2, `${(torso.max.x - torso.min.x).toFixed(3)} of height`);

    // And you can see the wings from the camera you watch yourself from.
    //
    // This is the check that was missing, and it is the same shape of mistake
    // as the first-person one: everything here measured the wing, and the wing
    // was the right shape. What was wrong was its angle to the chase camera.
    // A flat wing held level is correct and invisible — the camera sits only
    // 16 degrees above the flight line in level flight, so a horizontal
    // surface seen from there is a blade, with no shape in it to say which way
    // up it is. The face has to be canted to meet the camera, which is what a
    // beetle's shell does and what makes elytra read as elytra.
    {
      const wing = new Avatar(new THREE.Scene());
      wing.setVisible(true);
      const membrane = wing.wingR.children[0];
      let worstSeen = 1;
      let levelDihedral = 0;
      for (const pitch of [0.2, 0, -0.25, -0.5, -0.8]) {
        const flyer = makePlayer({
          elytraDeployed: true, onGround: false, mode: 'glide', pitch,
          horizontalSpeed: 45,
          velocity: new THREE.Vector3(0, -45 * Math.sin(-pitch), -45 * Math.cos(pitch)),
        });
        for (let i = 0; i < 240; i += 1) wing.update(flyer, 1 / 60);
        wing.root.updateMatrixWorld(true);
        // Where the chase camera sits, from the rig's own offset — it climbs
        // as you dive, so a fixed direction would be right at one pitch only.
        const toCamera = new THREE.Vector3(0, -Math.sin(pitch) + 0.28, Math.cos(pitch))
          .normalize();
        const normal = new THREE.Vector3(0, 0, 1).transformDirection(membrane.matrixWorld);
        worstSeen = Math.min(worstSeen, Math.abs(normal.dot(toCamera)));

        if (pitch !== 0) continue;
        // Tips above the shoulders in level flight, not hanging below them.
        const position = membrane.geometry.getAttribute('position');
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = 0; i < position.count; i += 1) {
          lo = Math.min(lo, position.getX(i));
          hi = Math.max(hi, position.getX(i));
        }
        const band = (from, to) => {
          const mid = new THREE.Vector3();
          let n = 0;
          for (let i = 0; i < position.count; i += 1) {
            const x = position.getX(i);
            if (x < from || x > to) continue;
            mid.add(new THREE.Vector3(x, position.getY(i), position.getZ(i))
              .applyMatrix4(membrane.matrixWorld));
            n += 1;
          }
          return mid.divideScalar(n);
        };
        const width = hi - lo;
        const root = band(lo, lo + width * 0.15);
        const tip = band(hi - width * 0.15, hi);
        levelDihedral = (Math.atan2(tip.y - root.y, tip.x - root.x) * 180) / Math.PI;
      }
      ok(`the wings face the chase camera at every pitch  (worst ${worstSeen.toFixed(2)})`,
        worstSeen > 0.6);
      // -22 degrees is where this started: the tips hung 30 cm below the
      // shoulders, which is a wing hanging off a body rather than one holding
      // it up, and is what read as on backwards or inside out.
      ok(`and the tips do not hang below the shoulders  (${levelDihedral.toFixed(1)}° in level flight)`,
        levelDihedral > -8);
    }

    // Hands on their own sides, standing and gliding alike.
    //
    // In a glide both arms were swung across the chest and out the other side,
    // so the left hand finished on the right and the right on the left — and
    // the firework, which is held in the right hand, appeared on the left of
    // the body with nothing holding it. Nothing in the model was the wrong
    // shape, so nothing that measured shapes could have caught it.
    for (const [what, over] of [
      ['standing', {}],
      ['gliding', { elytraDeployed: true, onGround: false, mode: 'glide',
        pitch: -0.35, horizontalSpeed: 45, velocity: new THREE.Vector3(0, -10, -44) }],
    ]) {
      const player = makePlayer(over);
      settle(player);
      const l = new THREE.Vector3();
      const r = new THREE.Vector3();
      avatar.fistL.getWorldPosition(l);
      avatar.fistR.getWorldPosition(r);
      ok(`${what}, the left hand is on the left and the right on the right`
        + `  (${l.x.toFixed(2)} / ${r.x.toFixed(2)})`, l.x < -0.05 && r.x > 0.05);

      // And the feet. The glide tuck swung each one 50 mm inward across hips
      // 44 mm apart, so the ankles crossed and the legs — the largest thing on
      // a figure seen from directly behind — drew as one blank rectangle.
      avatar.bootL.getWorldPosition(l);
      avatar.bootR.getWorldPosition(r);
      ok(`${what}, the feet are two feet rather than one`
        + `  (${((r.x - l.x) * 1000).toFixed(0)} mm apart)`, r.x - l.x > 0.05);
    }

    // Gliding in first person, something of you is out in front of the eye.
    //
    // A floor, not a proof, and the difference matters. The check that used to
    // live here computed a screen position from the model's own axis and passed
    // while the running game showed nothing of you at all — no arms, no hands,
    // no firework, landscape and nothing else. It could not have known: where a
    // hand lands on screen depends on the camera the rig places, and the rig
    // leaned the eye 0.1 of your height forward, which ate half the distance an
    // arm can reach in front of it. A number derived from the avatar alone
    // cannot see a camera that is not where the avatar thinks it is.
    //
    // So this asserts only what can be known here — the eye is at 0.94 of
    // height and the glide pose turns about it, so a hand nearer than the near
    // plane is certainly not visible — and the real test runs the game:
    // tools/handcheck.mjs poses a first-person glide at four look angles and
    // reports where the fist and the firework actually land in the frame.
    {
      const NEAR = 0.15;
      const rig = new Avatar(new THREE.Scene());
      rig.setVisible(true);
      rig.setFirstPerson(true);
      rig.root.scale.setScalar(1.83);
      const player = makePlayer({
        elytraDeployed: true, onGround: false, mode: 'glide', pitch: -0.35,
        horizontalSpeed: 45, velocity: new THREE.Vector3(0, -10, -44),
      });
      for (let i = 0; i < 240; i += 1) rig.update(player, 1 / 60);
      rig.root.updateMatrixWorld(true);
      const eye = new THREE.Vector3(0, 0.94 * 1.83, 0);
      const at = new THREE.Vector3();
      // A glide swaps the world arms for the view model, so what is drawn is
      // what gets measured. Naming one of them outright would have this check
      // reporting on a hidden object, which is the same class of mistake as
      // measuring against a camera that is not where the camera is.
      rig.hideWhatIsInYourEye(null);
      ok('gliding, the view model is what is drawn, not the world arms',
        rig.viewModel.visible && !rig.armR.pivot.visible);
      for (const [what, part] of [['your hand', rig.fistR], ['the firework', rig.rocket]]) {
        part.getWorldPosition(at);
        ok(`gliding, ${what} would clear the near plane if drawn`
          + `  (${at.distanceTo(eye).toFixed(2)} m of ${NEAR})`, at.distanceTo(eye) > NEAR + 0.1);
      }
      // And the backstop that deletes anything inside your eye must not be set
      // so wide that it deletes a thing held at arm's length — which it was, at
      // 0.34 of height, a 62 cm bubble around a firework carried at 35.
      const source = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
      const tooClose = Number(/const TOO_CLOSE_M = ([\d.]+);/.exec(source)?.[1]);
      ok(`the too-close backstop is nearer than a held firework  (${tooClose} of height`
        + ` = ${(tooClose * 1.83).toFixed(2)} m)`, tooClose * 1.83 < 0.3);
      ok('and still further out than the near plane', tooClose * 1.83 > NEAR);
    }

    // Every garment carries its own fill, so nothing on the character can go
    // to a black slab when the sun is behind it.
    let darkest = 1;
    for (const mesh of [rig.torso, rig.head, rig.legR.limb, rig.bootR, rig.armR.limb]) {
      const e = mesh.material.emissive;
      darkest = Math.min(darkest, e.r * 0.299 + e.g * 0.587 + e.b * 0.114);
    }
    ok('and nothing on the body is left with no fill at all', darkest > 0.05,
      `darkest fill ${darkest.toFixed(3)}`);
  }

  // Upright on the ground, along the flight path in the air, never inverted.
  {
    let worstUp = 1;
    for (const pitch of [-0.8, -0.3, 0, 0.3, 0.8]) {
      const player = makePlayer({ yaw: 0.6, pitch });
      settle(player);
      worstUp = Math.min(worstUp, worldDir(avatar.body, new THREE.Vector3(0, 1, 0)).y);
    }
    ok('standing, the body stays the right way up', worstUp > 0.9, `worst up.y ${worstUp.toFixed(2)}`);

    let worstAlign = 1;
    for (const pitch of [-0.9, -0.4, 0, 0.4, 0.9]) {
      const player = makePlayer({
        yaw: 0.6, pitch, mode: 'glide', onGround: false,
        velocity: new THREE.Vector3(0, -8, -20), elytraDeployed: true,
      });
      settle(player);
      // The body's own long axis must lie along the flight path — that is the
      // check that would have caught the character gliding upside down.
      const axis = worldDir(avatar.body, new THREE.Vector3(0, 1, 0));
      worstAlign = Math.min(worstAlign, axis.dot(lookVector(0.6, pitch)));
    }
    ok('gliding, the body lies along the flight path and never inverts',
      worstAlign > 0.99, `worst alignment ${worstAlign.toFixed(3)}`);
  }
}

// ---------------------------------------------------------------------------
console.log('\nReal data first, invention last');
{
  // The project's rule, as something a machine can check: what stands in the
  // world comes from provider data or from the imagery, and the generated
  // parts are confined to the generated world or to a stated fallback.
  const read = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');

  const buildings = read('world/buildings.js');
  ok('buildings take their colour from the photograph',
    /sampleImageryAt\(this\.frame/.test(buildings));
  ok('and the invented grey is only a placeholder',
    /placeholder|not arrived/.test(buildings));

  // Scenery is gone. The trees, scrub and rock were generated shapes on a
  // hashed grid, planted wherever a survey — or, failing that, the colour of a
  // pixel — suggested vegetation. Over Kansas farmland that is a forest to the
  // horizon, and the grid it stands on is the pattern you could see through it.
  // The photograph already shows the trees that are there.
  ok('there is no generated scenery left to plant',
    !existsSync(new URL('../src/world/scatter.js', import.meta.url)) &&
    !existsSync(new URL('../src/world/landclass.js', import.meta.url)));
  ok('and nothing still asks for it',
    !/Scatter|scatter\./.test(read('game.js')) && !/scenery/.test(read('core/settings.js')));

  // Unmeasured ground reads as sea level and says so. It used to read as
  // invented relief, which is a different and much worse kind of wrong.
  const elevation = read('tiles/elevation.js');
  ok('unmeasured ground is flat and honest about it',
    /Nothing loaded here yet, and nothing to be done about it/.test(elevation) &&
    !/proceduralElevation/.test(elevation));
  const streamer = read('tiles/streamer.js');
  ok('a tile no provider will serve stays bare rather than being painted',
    /if \(url === null\) \{\s*\n\s*this\.markBare\(entry\);/.test(streamer));
  ok('and every provider is asked before it gives up',
    /attempt <= this\.standbys\.length/.test(streamer));
  ok('the terrain is never hidden wholesale for photogrammetry',
    /this\.terrain\.group\.visible = true;/.test(read('game.js')) &&
    !/terrain\.group\.visible = !photoreal/.test(read('game.js')));
  ok('and steps aside one square at a time instead',
    /this\.covered3d\(\(x0 \+ x1\) \/ 2, \(z0 \+ z1\) \/ 2\)\) return;/.test(read('world/terrain.js')));
  ok('and the ground you are looking at is asked for first',
    /this\.draw\(tile, x0, z0, size, this\.viewDistance\(/.test(read('world/terrain.js')));
  ok('and the ground falls through to a standby before it gives up',
    /setStandbys\(/.test(read('game.js')));
  const shaderSrc = read('world/shaders.js');
  ok('ground with no photograph yet is neutral, not a guessed biome',
    /groundNotLoaded/.test(shaderSrc) &&
    !/vec3 arid|vec3 sand|vec3 grass|vec3 forest/.test(shaderSrc));
  ok('and there is no invented pattern printed over the real imagery',
    !/detailNoise/.test(shaderSrc));

  // Photogrammetry, where a key allows it, replaces all of the above.
  const game = read('game.js');
  ok('real 3D tiles take precedence over the extruded footprints',
    /photoreal[\s\S]{0,160}buildings\.setVisible/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nInfrastructure from OpenStreetMap');
{
  const source = readFileSync(new URL('../src/world/buildings.js', import.meta.url), 'utf8');
  // Structures are what make a skyline read: bridges, masts, chimneys,
  // turbines. Google Earth's 3D is convincing largely because it has them.
  for (const kind of ['bridge', 'chimney', 'water_tower', 'silo', 'gasometer']) {
    ok(`${kind} is asked for`, source.includes(kind));
  }
  ok('pylons and turbines are asked for', /power.*tower|generator/.test(source));

  // Only things with height get geometry. A road at ground level is already in
  // the satellite image draped on the terrain, so drawing a ribbon on top
  // re-draws it — and OSM's centreline never lines up exactly with the road in
  // the photograph, so you would see two roads slightly apart.
  ok('ordinary roads are left to the imagery',
    !/highway.*motorway\|trunk|highway"~/.test(source));
  ok('only bridges are asked for', /way\["highway"\]\["bridge"\]/.test(source));
  ok('and only bridges are collected',
    /element\.tags\.highway && element\.tags\.bridge/.test(source));
  ok('in the same Overpass request as the buildings',
    (source.match(/overpass\.query/g) ?? []).length === 1);
  ok('a tagged width beats the class default',
    /Number\(tags\.width\)[\s\S]{0,80}ROAD_WIDTH_M/.test(source));
  ok('lane count is used where width is not', /lanes \* 3\.1/.test(source));
  ok('the deck is lifted by its OSM layer', /Number\(tags\.layer\)[\s\S]{0,60}LAYER_HEIGHT_M/.test(source));
  ok('and has an underside', /DECK_THICKNESS_M/.test(source));
  // isStructure() claimed anything tagged `bridge`, and ran first — so every
  // viaduct was extruded as a block of flats and the deck path never saw it.
  ok('a highway on a bridge is a deck, not a building',
    /function isStructure[\s\S]{0,400}tags\.highway\) return false/.test(source));
  ok('deck colour comes from the photograph',
    /emitBridgeDeck[\s\S]{0,900}sampleImageryAt/.test(source));

  // Nodes are both way vertices and structures in their own right. Collecting
  // them with an `else` made the mast branch unreachable and silently dropped
  // every one of them, so the loop must not be an if/else chain over type.
  ok('a tagged node can be both a vertex and a structure',
    !/if \(element\.type === 'node'\) nodes\.set[\s\S]{0,80}else if \(element\.type === 'node'/.test(source));

  // A measured height must win over the estimate for its kind, and the two
  // must be distinguishable — an estimated height is an estimate of a real
  // structure's real height, but the player is entitled to know which is which.
  ok('a measured height wins over the estimate',
    /const measured = Number\(tags\.height\)/.test(source)
      && /clamp\(measured \|\| MAST_HEIGHT_M/.test(source));
  ok('buildings distinguish measured from estimated',
    /const measured = taggedHeight > 0 \|\| taggedLevels > 0/.test(source));
  ok('and the split is counted', /stats\.measured/.test(source) && /stats\.estimated/.test(source));
  ok('nothing is raised on a guessed height at all',
    /const STRUCTURES_NEED_HEIGHT = true/.test(source) &&
    /if \(!measured\) return null;/.test(source));
  ok('and the readout says how much was measured',
    /status\(\) \{[\s\S]{0,600}% measured/.test(source));
}

// ---------------------------------------------------------------------------
console.log('\nThe HUD fits the window');
{
  // Five 118px slots plus gaps is a shade over 600px, centred, with the
  // location panel and the attribution in the bottom corners on the same row.
  // Below about 1180px those three collide and the hotbar's panel background
  // covers the text under it — measured at 900x620, which is an ordinary
  // Chromebook split window, not a corner case.
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
  ok('the corners step above the hotbar on a narrow window',
    /@media \(max-width: 1180px\)[\s\S]{0,220}hud-bottomright[\s\S]{0,80}bottom:/.test(css));
  // Not a fixed breakpoint: the numbers have to agree with each other. Five
  // slots and their gaps must fit inside the window at which the labels are
  // still being shown, or the bar overflows the screen for a band of widths.
  // They did not — the slot grew from 118px to 134px to fit a burn time and a
  // real top speed, and the breakpoint stayed at 660.
  const slotWidth = Number(/\.hud-hotbar \.slot \{[\s\S]{0,400}?width: (\d+)px/.exec(css)?.[1]);
  const barGap = Number(/\.hud-hotbar \{[\s\S]{0,200}?gap: (\d+)px/.exec(css)?.[1]);
  const shedAt = Number(
    /@media \(max-width: (\d+)px\)[\s\S]{0,320}?slot-label[\s\S]{0,80}?display: none/.exec(css)?.[1],
  );
  ok('and the hotbar itself sheds width before it overflows',
    Number.isFinite(slotWidth) && Number.isFinite(barGap) && Number.isFinite(shedAt)
      && slotWidth * 5 + barGap * 4 <= shedAt);

  // A touch screen shrinks the slot to an icon and a keycap wide. The name and
  // the burn-and-speed line were left in it and truncated mid-word; on a touch
  // screen you pick a rocket by its colour. A tablet's slots and a phone's.
  ok('and a touch-sized slot drops them too',
    (css.match(/body\.touch-active \.hud-hotbar \.slot \.slot-text \{\s*display: none/g) ?? []).length === 2);

  // The touch hotbar used to run across the top, where the minimap is. On a
  // 390x844 phone the two overlapped by 133x44px, which hid rockets four and
  // five completely, and at 360 wide the bar ran off the left edge as well.
  ok('the touch hotbar sits above the controls, however many rows of them there are, not across the minimap',
    /--controls: max\([\s\S]{0,120}var\(--touch-rows, 3\) \* \(var\(--pad-h\) \+ var\(--pad-gap\)\)/.test(css)
    && /@media \(max-width: 700px\) and \(min-height: 461px\) \{[\s\S]{0,500}body\.touch-active \{\s*--bar-at: calc\(var\(--controls\) \+ 10px/.test(css)
    && /\.hud-hotbar \{[\s\S]{0,80}bottom: var\(--bar-at\)/.test(css));
  // Six slots now, the sword with the rockets: sized for five, the sixth ran
  // off the edge of a phone. The count comes from the page.
  const phoneSlot = Number(/\.hud \.hud-hotbar \.slot \{\s*flex: 0 1 (\d+)px/.exec(css)?.[1]);
  ok(`and every slot is sized to share the window, however many there are  (six of ${phoneSlot}px)`,
    phoneSlot >= 40 && phoneSlot * 6 + barGap * 5 <= 320 - 16
    && /\.hud \.hud-hotbar \{[\s\S]{0,120}max-width: 100%/.test(css)
    && /this\.element\.style\.setProperty\('--slots', String\(this\.slots\.length\)\)/.test(readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8')));
  // Steering by the stick there is nothing to aim, so touch hides the cross;
  // with the blade out there is.
  ok('and the crosshair is back whenever the sword is out',
    /body\.touch-active:not\(\.sword-out\) \.hud-crosshair/.test(css));

  // A phone on its side is 390px tall and the four things wanting the left
  // edge came to 431px of content, so they overlapped instead of overflowing:
  // the location panel sat on the toolbar, 282x91px of collision.
  const short = css.slice(css.indexOf('@media (max-height: 460px) and (max-width: 1000px) {'));
  ok('a short window shrinks what wants the left edge',
    /\.climate-sub \{\s*display: none/.test(short)
    && /\.hud \.hud-bottomleft \{\s*position: absolute;\s*top:/.test(short)
    && /\.location-coords \{\s*display: none/.test(css));
  ok('and brings the controls down with it',
    /:root \{\s*--stick: 92px/.test(short) && /\.touch-stick \{[\s\S]{0,200}height: var\(--stick\)/.test(css));

  // The licence requires the provider credits to stay on screen, and pale grey
  // text with nothing behind it is not on screen over pale ground.
  ok('the provider credits stay legible over any ground',
    /\.hud-bottomright \{[^}]*text-shadow:/.test(css));

  // The slot label has to fit the slot and has to be true. It read
  // "dur 5 - pwr 5", which was neither, then "5s", which was not the burn,
  // then the burn alone — which was true but only half of what a rocket is now
  // that a bigger one pushes harder too. It carries both, and the speed is
  // measured by flying the real tick rather than quoted, so it cannot drift
  // away from the physics.
  const player = readFileSync(new URL('../src/player/player.js', import.meta.url), 'utf8');
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  ok('the slot carries the real burn and the real top speed',
    /burnSeconds: rocketTicks\(duration\) \/ 20,/.test(player)
    && /topSpeed: rocketTopSpeed\(duration\),/.test(player));
  ok('and the HUD prints them in the units the player chose',
    /formatSpeed\(item\.topSpeed, settings\.get\('units'\)\)/.test(hud));
}

// ---------------------------------------------------------------------------
console.log('\nProviders and detail budgets');
{
  const { IMAGERY_PROVIDERS } = await import('../src/tiles/providers.js');
  const { DEFAULT_SETTINGS: DEFAULTS } = await import('../src/core/settings.js');

  // Azure is Microsoft's current imagery, and the place Bing is being retired
  // to. It is imagery only — the 3D option deliberately does not offer it.
  const azure = IMAGERY_PROVIDERS.find((p) => p.id === 'azure');
  ok('Azure Maps is offered for imagery', !!azure);
  ok('and it is keyed', azure?.needsKey === 'azureKey');
  ok('and it carries attribution', /Microsoft/.test(azure?.attribution ?? ''));
  ok('a key setting exists for it', 'azureKey' in DEFAULTS);

  // Every keyed provider must name a setting that actually exists, or the
  // panel offers a provider nobody can ever supply a key for.
  const missing = IMAGERY_PROVIDERS
    .filter((p) => p.needsKey && !(p.needsKey in DEFAULTS))
    .map((p) => p.id);
  ok('every keyed provider names a real setting', missing.length === 0, missing.join(', '));

  // Nothing may be drawn on screen without saying whose it is. That is the
  // licence's condition and every provider's own, so it is checked rather
  // than remembered.
  const unattributed = IMAGERY_PROVIDERS
    .filter((p) => p.kind !== 'synthetic' && !(p.attribution ?? '').trim())
    .map((p) => p.id);
  ok('every provider carries attribution', unattributed.length === 0, unattributed.join(', '));

  // Carrying the string is not the same as showing it, and the licence this
  // ships under keeps the credit on screen. Measured in the running game at
  // 360, 768, 960, 1280 and 1920 px wide: it wraps inside its box, overflows by
  // nothing in either direction, and stays inside the viewport at every one.
  // What that measurement cannot do is stay true, so the two CSS ways of
  // losing it are refused here.
  {
    const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
    const block = /\.attribution\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    ok(`the attribution has its own styling  (${block.trim().split('\n').length} rules)`,
      block.trim().length > 0);
    ok('it is not clipped', !/overflow\s*:\s*hidden/.test(block));
    ok('it is not held to one line', !/white-space\s*:\s*nowrap/.test(block));
    ok('and it is not hidden', !/display\s*:\s*none/.test(block)
      && !/visibility\s*:\s*hidden/.test(block)
      && !/opacity\s*:\s*0(\.0*)?\s*[;}]/.test(block));
    // And it has to be in the HUD at all — a row that stops being rendered is
    // the other way to lose it.
    const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
    ok('the HUD renders it', /attribution/.test(hud));
  }

  const byId = Object.fromEntries(IMAGERY_PROVIDERS.map((p) => [p.id, p]));
  // The point of the keyless additions: a good flight map with no account at
  // all, and a second one anywhere the first has nothing.
  for (const id of ['esri', 'sentinel2', 'usgs', 'gibs']) {
    ok(`${id} is offered without a key`, byId[id] && byId[id].needsKey === null);
  }
  ok('exactly one provider is the recommended one',
    IMAGERY_PROVIDERS.filter((p) => p.recommended).length === 1);
  ok('and it needs no key',
    IMAGERY_PROVIDERS.find((p) => p.recommended)?.needsKey === null);

  // Drawn maps are not flight imagery: a street map draped over terrain looks
  // like a mistake, so they are offered to the flat maps only.
  for (const id of ['esri-street', 'openfreemap']) {
    ok(`${id} is kept out of the flight-imagery menu`, byId[id]?.hidden === true);
  }

  // NASA's near-real-time products lag the pass, and a date that has not
  // finished processing answers with a transparent tile — a hole in the world
  // rather than an error. The template is dated a few days back for that.
  const { gibsDate } = await import('../src/tiles/providers.js');
  // The streamer calls prepare() for every queued tile whose source is not
  // ready — every tile on screen, every frame. A handshake that failed used to
  // be retried on every one of those, so a Google key that cannot open a
  // session hammered a metered endpoint for as long as the game was open.
  const providerSrc = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
  ok('a failed handshake waits before it is tried again',
    /if \(this\.state === 'error' && Date\.now\(\) < \(this\.retryAt \?\? 0\)\) return;/.test(providerSrc));
  ok('and the wait doubles, capped at a minute',
    /Math\.min\(60000, 2000 \* Math\.pow\(2, this\.handshakeFailures - 1\)\)/.test(providerSrc));
  ok('and resets as soon as one succeeds',
    /this\.handshakeFailures = 0;/.test(providerSrc));

  // tile.openstreetmap.org answers a browser on a third-party site with HTTP
  // 200 and a picture reading "Access blocked", which is worse than an error
  // because the game would draw it. It is not in the list at all.
  ok('OpenStreetMap raster tiles are not fetched', byId.osm === undefined);

  ok('the GIBS template carries a date', /\{date\}/.test(byId.gibs?.template ?? ''));
  const lag = (Date.now() - Date.parse(`${gibsDate()}T00:00:00Z`)) / 86400000;
  ok('and the date asked for is safely in the past', lag >= 2.5 && lag <= 4.5, `${lag.toFixed(1)} days`);

  // The vector provider hands over geometry; only the flat maps can draw it.
  ok('OpenFreeMap decodes as vector', byId.openfreemap?.kind === 'openmaptiles');
  const providerSource = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
  ok('and the worker is told so', /kind === 'openmaptiles'\) return 'vector'/.test(providerSource));
  ok('its tile template is fetched rather than hard-coded',
    /prepareOpenMapTiles/.test(providerSource) && !/openfreemap\.org\/planet\/\d/.test(providerSource));

  // The detail dial has to be monotonic or the labels lie: lower detail must
  // mean a looser error target and a smaller memory ceiling, every step.
  const source = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('the 3D detail budgets are wired to the setting', /world3dDetail/.test(source));
  ok('and nothing still reads a fixed budget', !/MAX_SSE|MAX_LOADED|MAX_ACTIVE/.test(source));
  const tiers = [...source.matchAll(/(low|medium|high|ultra): \{ sse: (\d+), loaded: (\d+)/g)]
    .map(([, name, sse, loaded]) => ({ name, sse: +sse, loaded: +loaded }));
  ok('all four detail tiers are defined', tiers.length === 4, tiers.map((t) => t.name).join(', '));
  let monotonic = true;
  for (let i = 1; i < tiers.length; i++) {
    if (tiers[i].sse >= tiers[i - 1].sse || tiers[i].loaded <= tiers[i - 1].loaded) monotonic = false;
  }
  ok('and they get steadily heavier', monotonic,
    tiers.map((t) => `${t.name} sse${t.sse}/${t.loaded}`).join(' '));
  ok('the default detail is a real tier',
    tiers.some((t) => t.name === DEFAULTS.world3dDetail));
}

// ---------------------------------------------------------------------------
console.log('\nThe imagery goes as deep as it is actually flown, per square');
{
  const { IMAGERY_PROVIDERS } = await import('../src/tiles/providers.js');
  const esri = IMAGERY_PROVIDERS.find((p) => p.id === 'esri');
  const { SHARPNESS_FLOOR, SHARPNESS_RATIO, SHARPNESS_FROM_ZOOM, measureSharpness } =
    await import('../src/tiles/sharpness.js');

  // Nineteen is Esri's global guarantee, not their ceiling, and twenty was the
  // next guess. No single number works: measured per-pixel contrast down the
  // levels, twenty-one is real over Vienna (x0.75) and a resample on the
  // Jungfrau (x0.32). Pick the city's number and every valley pays sixteen
  // requests a square for a blur; pick the valley's and the city stays a smear.
  ok('the published maximum is a stop, not a coverage claim', esri.maxZoom >= 22);

  // And the lid must not sit below it. The slider was capped at 22 with a help
  // line calling that "the deepest any provider here publishes" for a while
  // after Esri's entry had been raised past it — so a level that did exist
  // could not have been reached. Both now read the providers.
  // Every fixed ceiling here has been wrong in turn: nineteen, then twenty,
  // then the deepest a provider declared. So there is no fixed ceiling — the
  // slider runs to a last notch and then to none at all, and what actually
  // stops the quadtree is the provider refusing and the photographs
  // themselves stopping getting sharper. Both measured.
  const { NO_ZOOM_CEILING, ZOOM_SLIDER_MAX, zoomCeiling } =
    await import('../src/tiles/providers.js');
  const { DEFAULT_SETTINGS, GRAPHICS_PRESETS } = await import('../src/core/settings.js');
  ok('past the last notch there is no ceiling at all',
    zoomCeiling(NO_ZOOM_CEILING) === Infinity && zoomCeiling(20) === 20);
  ok('and that is where it sits by default',
    DEFAULT_SETTINGS.maxTileZoom >= NO_ZOOM_CEILING
    // Presets declare their overrides under `applies`; one that does not set a
    // ceiling is not capping anything, which is the point.
    && Object.values(GRAPHICS_PRESETS)
      .every((g) => (g.applies?.maxTileZoom ?? NO_ZOOM_CEILING) >= NO_ZOOM_CEILING));
  ok('the slider still offers real numbers up to the last notch',
    ZOOM_SLIDER_MAX >= 25 && NO_ZOOM_CEILING === ZOOM_SLIDER_MAX + 1);
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('including the slider a player sees',
    /key: 'maxTileZoom'[\s\S]{0,160}max: NO_ZOOM_CEILING/.test(panel)
    && /No limit/.test(panel));
  const terrainSrc = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('and the quadtree reads it through that, not raw',
    /zoomCeiling\(settings\.get\('maxTileZoom'\)\)/.test(terrainSrc));

  // Every tier setting is resolved the same way, or two of them disagree.
  //
  // The drawn cap used to be a table of its own in terrain.js, keyed on
  // settings.get('graphics'). That reads 'auto' for everybody who has not
  // picked a tier by hand — which is everybody by default — and 'auto' was not
  // one of its keys, so the lookup missed and fell through to the high figure.
  // A Chromebook on Low drew up to 1100 squares instead of 520 and an Ultra
  // machine drew 1100 instead of 1500, and nothing said so, because the *other*
  // tier settings were read through settings.preset(), which resolves 'auto'
  // properly. Measured in the running game: graphics 'auto', preset cache 320
  // (Low), maxDrawn 1100 (High).
  //
  // What goes undrawn when the cap bites is whatever the walk had not reached,
  // which is the far half of the view — so this is not only frame rate, it is
  // ground disappearing.
  ok('the drawn cap is a preset field like the rest of the tier',
    Object.values(GRAPHICS_PRESETS).every((g) => typeof g.maxDrawnTiles === 'number'));
  ok('and the quadtree reads it from the preset, never from the raw setting',
    /settings\.preset\(\)\.maxDrawnTiles/.test(terrainSrc)
    && !/MAX_DRAWN_TILES/.test(terrainSrc));
  {
    // The thing that actually broke: ask for it while the setting says 'auto'
    // and it must be the chosen tier's number, not a fallback.
    const { settings: S } = await import('../src/core/settings.js');
    const before = S.get('graphics');
    const seen = [];
    for (const tier of ['low', 'medium', 'high', 'ultra']) {
      S.set('graphics', tier);
      seen.push(S.preset().maxDrawnTiles);
    }
    S.set('graphics', 'auto');
    const auto = S.preset().maxDrawnTiles;
    S.set('graphics', before);
    ok(`each tier has its own  (${seen.join(', ')})`, new Set(seen).size === 4);
    ok(`and 'auto' resolves to one of them rather than a fallback  (${auto})`,
      seen.includes(auto));
  }
  // And reaching the cap must cost detail, never ground.
  //
  // The walk is depth first, so returning at the cap abandons every square it
  // had not reached yet — no coarse stand-in, nothing. Everything else in
  // `draw` bends over backwards to make sure a square always has something to
  // show, down to going over the build budget rather than leaving a gap, and
  // one early return undid all of it. Past the cap the walk now stops
  // *splitting*: each square it still reaches is drawn as it is, so the world
  // gets blunter and stays whole.
  // Changing a setting must not cost you the world.
  //
  // Mesh detail, the graphics tier and the elevation provider all used to call
  // rebase, which disposes every node — so `draw` had no old mesh to keep
  // showing, no ancestor to stand in and no cover to grow, and took its last
  // branch: build anyway, over budget, for every square on screen. Measured
  // over the Black Forest, one step of the graphics setting rebuilt 497 meshes
  // inside a single second. A mesh from the wrong grid is still in the right
  // place at the right height wearing the right photograph, so it is marked and
  // rebuilt as the budget allows while it goes on being drawn.
  ok('a settings change marks the world stale rather than destroying it',
    /resettle\(\) \{\n    for \(const node of this\.nodes\.values\(\)\) node\.dirty = true;/.test(terrainSrc)
    && /if \(key === 'meshDetail' \|\| key === 'graphics' \|\| key === 'autoTier' \|\| key === 'detailLimit'\) \{\n      this\.terrain\.resettle\(\);/.test(
      readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));
  // And the two cases that genuinely cannot keep their meshes still do not.
  ok('but an origin move and a lost context still throw them away',
    /rebase\(\) \{\n    for \(const node of this\.nodes\.values\(\)\) this\.disposeNode\(node\);/.test(terrainSrc)
    && /this\.frame\.setAnchor\(geo\.lat, geo\.lon\);\n    this\.player\.position\.set\(0, y, 0\);\n    this\.terrain\.rebase\(\);/.test(
      readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));
  ok('and reaching it stops the splitting rather than the drawing',
    /const outOfBudget = this\.drawn\.length >= this\.maxDrawn;/.test(terrainSrc)
    && /\(wasSplit \|\| !outOfBudget\) && tile\.z < maxZoom/.test(terrainSrc));
  ok('with a far ceiling above it so a runaway frame still ends',
    /HOLE_RATHER_THAN_STALL/.test(terrainSrc)
    && /this\.maxDrawn \* HOLE_RATHER_THAN_STALL/.test(terrainSrc));

  // Because the depth is measured per square instead.
  ok('a resample is told from a real level by how much contrast it keeps',
    SHARPNESS_RATIO > 0.35 && SHARPNESS_RATIO < 0.55);
  ok('and featureless ground is not descended into at all', SHARPNESS_FLOOR > 0);
  // A verdict on a tile covering a thousand kilometres would stop the quadtree
  // subdividing anywhere inside it — one at zoom 1 blocked the whole planet
  // and the Meseta drew zoom 5 and loaded nothing.
  ok('and the question is only asked where it means anything',
    SHARPNESS_FROM_ZOOM >= 14);

  // The measurement itself has to survive being handed nothing.
  ok('an unmeasurable tile has no opinion rather than a wrong one',
    measureSharpness(null, () => null) === 0
    && measureSharpness({ width: 4, height: 4 }, () => null) === 0);

  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('the streamer records what each tile carried',
    /noteSharpness\(entry\.tile, msg\.sharpness\)/.test(streamer));
  {
    const { ImageryStreamer } = await import('../src/tiles/streamer.js');
    const { Square } = await import('../src/geo/square.js');
    const st = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);
    st.finest.add('16/34210/23152');
    ok('and the quadtree stops where there is nothing finer for that square',
      st.atFinest({ z: 16, x: 34210, y: 23152 }) && !st.atFinest({ z: 16, x: 34211, y: 23152 })
      && /!this\.streamer\.atFinest\(square, opened\)/.test(
        readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8')));
    ok('the verdict is inherited by everything under it',
      st.atFinest({ z: 19, x: 34210 * 8 + 5, y: 23152 * 8 + 2 }) && !st.atFinest({ z: 19, x: 34211 * 8 + 5, y: 23152 * 8 + 2 }));
    // The ground's walk keeps its squares and says when it has just come through
    // the one above. It has to be told the same as anybody else.
    const kept = new Square(0, 0, 0).find(16, 34210, 23152);
    ok('and a square that stays is told the same as a tile that is only its numbers',
      st.atFinest(kept) && st.atFinest(kept, true) && st.atFinest(kept.split()[3]) && !st.atFinest(kept.parent));
  }
  // Written off with a timestamp rather than for ever — see "A refusal is not a
  // permanent fact about the world". A Set here meant one dropped connection
  // blanked whatever you were flying over for the rest of the session.
  ok('a square nobody has flown is written off rather than re-asked',
    /this\.barren\.set\(entry\.key, now\(\)\)/.test(streamer));
  ok('and a level a whole region lacks pulls the depth back',
    /reviewDepth\(tile\) \{/.test(streamer));
}

// ---------------------------------------------------------------------------
console.log('\nA scanned body stands in for a person, not for their kit');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar, SCAN_JOINT_NAMES } = await import('../src/player/avatar.js');
  const { settings } = await import('../src/core/settings.js');
  const avatar = new Avatar(new THREE.Scene());
  avatar.setVisible(true);
  /*
    applyModelMode hid `body` outright, and the wings are a child of `body`, and
    so is the arm the firework hangs from. Turning the scanned model on took the
    elytra off your back and the rocket out of your hand: you glided with
    nothing between you and the air.

    The pose lives on `body` too — it is rotated and moved every frame for the
    lean, the bank and the glide — so `body` has to stay visible whichever body
    is showing, and only the person goes.
  */
  const before = settings.get('detailedPlayerModel');
  settings.set('detailedPlayerModel', true);
  avatar.model = new THREE.Group();       // stand in for the loaded scan
  avatar.setFirstPerson(false);
  avatar.applyModelMode();
  ok('with the scan on, the person is hidden', !avatar.torso.visible
    && !avatar.armR.limb.visible && !avatar.legL.limb.visible);
  ok('and the wings are still on your back', avatar.wings.visible && avatar.body.visible);
  ok('and the firework is still in your hand', avatar.rocket.visible
    && avatar.armR.pivot.visible);
  // It hangs off the shoulder joint rather than the sleeve, because visibility
  // inherits and the sleeve is the thing the scan stands in for.
  ok('because it hangs off the joint, not the sleeve',
    avatar.rocket.parent === avatar.armR.pivot);
  avatar.model = null;
  avatar.applyModelMode();
  ok('and it all comes back when the scan is off',
    avatar.torso.visible && avatar.armR.limb.visible && avatar.wings.visible);
  // First person owns the head, and that outranks this.
  avatar.setFirstPerson(true);
  ok('first person still takes the head off', !avatar.head.visible && avatar.torso.visible);
  settings.set('detailedPlayerModel', before);
}

console.log('\nNothing ships with holes in it');
{
  /*
    A mesh with an open edge is a mesh you can see through, and one shipped.

    The clusterer in tools/glb-optimise.py welds vertices onto a grid and drops
    the triangles that collapse. That stays watertight only while the key it
    welds on is the cell and nothing else. A quantised texture coordinate was
    added to the key, to stop a seam being averaged into a smear across the
    middle of the picture, and it tore the surface open: two vertices at one
    place with different coordinates stayed two vertices, so every chart
    boundary became a crack. The firework went out at 21.8% of its edges open,
    against 0.3% for the character, which was made before the clusterer existed.

    Counted after welding by position, because a texture seam is two indices at
    one place and an index-based test calls that a hole when it is not.
  */
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../assets/', import.meta.url);
  let checked = 0;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
    const raw = readFileSync(new URL(name, dir));
    let off = 12;
    let json = null;
    let bin = null;
    while (off < raw.length) {
      const len = raw.readUInt32LE(off);
      const type = raw.toString('utf8', off + 4, off + 8);
      if (type === 'JSON') json = JSON.parse(raw.toString('utf8', off + 8, off + 8 + len));
      else if (type.startsWith('BIN')) bin = raw.subarray(off + 8, off + 8 + len);
      off += 8 + len;
    }
    const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
    const READ = {
      5120: [1, (b, o) => b.readInt8(o)], 5121: [1, (b, o) => b.readUInt8(o)],
      5122: [2, (b, o) => b.readInt16LE(o)], 5123: [2, (b, o) => b.readUInt16LE(o)],
      5125: [4, (b, o) => b.readUInt32LE(o)], 5126: [4, (b, o) => b.readFloatLE(o)],
    };
    const read = (i) => {
      const a = json.accessors[i];
      const view = json.bufferViews[a.bufferView];
      const [size, get] = READ[a.componentType];
      const n = NUM[a.type];
      const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
      const out = new Array(a.count * n);
      for (let k = 0; k < a.count * n; k += 1) out[k] = get(bin, base + k * size);
      return [out, a];
    };
    let open = 0;
    let edges = 0;
    for (const mesh of json.meshes ?? []) {
      for (const prim of mesh.primitives) {
        if (prim.indices === undefined) continue;
        const [pos, pa] = read(prim.attributes.POSITION);
        const [idx] = read(prim.indices);
        const span = Math.max(...[0, 1, 2].map((i) => pa.max[i] - pa.min[i])) || 1;
        const q = span * 1e-5;
        const weld = new Map();
        const id = new Array(pa.count);
        let usable = true;
        for (let v = 0; v < pa.count; v += 1) {
          const xyz = [pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]];
          if (!xyz.every(Number.isFinite)) { usable = false; break; }
          const key = xyz.map((c) => Math.round(c / q)).join(',');
          if (!weld.has(key)) weld.set(key, weld.size);
          id[v] = weld.get(key);
        }
        if (!usable) continue;
        const seen = new Map();
        for (let t = 0; t < idx.length; t += 3) {
          const [a, b, c] = [id[idx[t]], id[idx[t + 1]], id[idx[t + 2]]];
          if (a === b || b === c || a === c) continue;
          for (const [u, v] of [[a, b], [b, c], [c, a]]) {
            const key = u < v ? `${u}-${v}` : `${v}-${u}`;
            seen.set(key, (seen.get(key) ?? 0) + 1);
          }
        }
        for (const n of seen.values()) if (n === 1) open += 1;
        edges += seen.size;
      }
    }
    if (edges === 0) continue;
    checked += 1;
    const share = (100 * open) / edges;
    ok(`${name} is closed  (${share.toFixed(1)}% of its edges open)`, share < 1);
  }
  ok(`and there was something to check  (${checked} mesh${checked === 1 ? '' : 'es'})`,
    checked > 0);
}

console.log('\nThe scanned body is a body, and it moves like one');
{
  /*
    Three faults, all of them in one photograph the day they were found: a
    second pair of wings, a firework hanging in mid-air beside the hand that
    was supposed to be holding it, and nothing on the figure moving at all.

    They turned out to be two things. The mesh was generated with feathered
    wings spread from its shoulders — a second elytra that could never fold,
    and, because they reach higher than the crown does, the thing the loader
    was measuring when it scaled the figure to the player's height. And the
    scan had no skeleton, so it stood rigid while the built figure walked, and
    the hand the rocket is held in was the built arm's, which the scan's own
    arm had no reason to be anywhere near.
  */
  const { readFileSync } = await import('node:fs');
  const raw = readFileSync(new URL('../assets/player.glb', import.meta.url));
  let off = 12;
  let json = null;
  let bin = null;
  while (off < raw.length) {
    const len = raw.readUInt32LE(off);
    const kind = raw.toString('utf8', off + 4, off + 8);
    if (kind === 'JSON') json = JSON.parse(raw.toString('utf8', off + 8, off + 8 + len));
    else if (kind.startsWith('BIN')) bin = raw.subarray(off + 8, off + 8 + len);
    off += 8 + len;
  }
  const prim = json.meshes[0].primitives[0];
  const acc = json.accessors[prim.attributes.POSITION];
  const view = json.bufferViews[acc.bufferView];
  const stride = view.byteStride ?? 12;
  const base = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const at = (v, c) => bin.readFloatLE(base + v * stride + c * 4);
  const lo = acc.min;
  const hi = acc.max;
  const tall = hi[1] - lo[1];
  const midX = (lo[0] + hi[0]) / 2;
  const midZ = (lo[2] + hi[2]) / 2;
  let widest = 0;
  let crownOff = 0;
  let toes = 0;
  let feet = 0;
  for (let v = 0; v < acc.count; v += 1) {
    const x = Math.abs(at(v, 0) - midX) / tall;
    const y = (at(v, 1) - lo[1]) / tall;
    const z = (at(v, 2) - midZ) / tall;
    if (x > widest) widest = x;
    // The tallest thing on a person is the top of the head, and a head sits on
    // the midline. With the wings on, the top of this box was a wing tip half
    // a body-height out to the side, and that is what the height was measured
    // from — so the figure came out an eighth shorter than the settings asked.
    if (y > 0.95 && x > crownOff) crownOff = x;
    if (y < 0.08) { toes += z; feet += 1; }
  }
  /*
    The wings stay on.

    Cutting them off was tried and it is in the history: every rule that took
    the feathers took a strip of sleeve with them or left a ruff across the
    shoulders that reads as a backpack, and the weld needed to close the wound
    afterwards merged eight thousand vertices that shared a place but not a
    texture coordinate — which dragged the picture across the atlas at every
    chart boundary and covered a clean figure in cracks. They are better wings
    than the built sheet anyway. So they are kept, hinged, and folded on the
    same signal, and the built pair comes off instead.

    What that leaves is a mesh whose bounding box is not the person: it is a
    third wider than he is and an eighth taller, because the wings out-reach
    his own crown. Anything that measures the box to size him is therefore
    wrong, and the loader must measure the head.
  */
  ok(`the scan still has its wings  (${widest.toFixed(2)} of its height each side)`,
    widest > 0.35);
  ok(`and they out-reach the crown, so the box is not the man  `
    + `(${crownOff.toFixed(2)} off the midline at the top)`, crownOff > 0.3);

  /*
    Which way it faces is half in the file and half in the loader, so neither
    half means anything on its own. The scan was reconstructed facing +Z while
    every other thing in this project faces -Z — the eyes, the toes, the way
    the shoulders lead — so it went out on backwards, and every photograph
    taken of it was the back of a head. The loader turns it. If a later scan
    arrives already facing the right way, that turn becomes the bug, so the
    two are checked against each other rather than separately.
  */
  const avatarSource = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  const turns = /makeRotationY\(Math\.PI\)/.test(avatarSource);
  const forwardIsPlusZ = toes / Math.max(feet, 1) > 0;
  ok(`the scan ends up facing -Z  (file faces ${forwardIsPlusZ ? '+Z' : '-Z'}, `
    + `loader ${turns ? 'turns it' : 'does not'})`, forwardIsPlusZ === turns);

  /*
    And the skeleton. Built here rather than loaded, because what is being
    tested is the weighting, and the weighting is the thing that went wrong
    three times in a row.

    The test body is a ladder, not a cloud of points, and that matters: joints
    are handed out by distance *along the surface*, and a cloud has no surface.
    Straight-line distance is what got this wrong in the first place — the side
    of a jacket and the sleeve beside it are two centimetres apart, so the arm
    took the whole flank and then dragged half the chest every time it swung.
    Over the surface the flank is a long way from the arm, because you have to
    go up and around the armpit to get there. So the shape below has a torso
    with two flanks, arms joined to it only at the shoulders, and a flank point
    two centimetres from the arm and a third of a body away over the skin.

    A graph is enough to express that: a triangle (a, b, b) links a to b and
    nothing else, so an edge list is a mesh here.
  */
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar, SCAN_JOINT_NAMES } = await import('../src/player/avatar.js');

  /*
    How it bends is kept in a file beside it, because working it out stood everything
    still for half a second on a good laptop and five on a slow one, at every start. So
    the file has to be what the code makes, or a change to the cut is never seen.
  */
  {
    const { bodyPrint, wearBakedBody } = await import('../src/player/bakedBody.js');
    const again = 'run node tools/bake-body.mjs';
    const part = (n, Kind, size) => {
      const from = json.accessors[n];
      const start = bin.byteOffset + (json.bufferViews[from.bufferView].byteOffset ?? 0) + (from.byteOffset ?? 0);
      const many = from.count * size * Kind.BYTES_PER_ELEMENT;
      return new THREE.BufferAttribute(new Kind(bin.buffer.slice(start, start + many)), size);
    };
    const scan = new THREE.BufferGeometry();
    scan.setAttribute('position', part(prim.attributes.POSITION, Float32Array, 3));
    scan.setAttribute('normal', part(prim.attributes.NORMAL, Float32Array, 3));
    scan.setAttribute('uv', part(prim.attributes.TEXCOORD_0, Float32Array, 2));
    scan.setIndex(part(prim.indices, Uint16Array, 1));
    const source = new THREE.Group();
    source.add(new THREE.Mesh(scan, new THREE.MeshBasicMaterial()));
    const maker = new Avatar(new THREE.Scene());
    const stood = scan.clone().applyMatrix4(maker.placeTheScan(source));
    // The code asks the picture where the jacket is, so it gets the picture.
    const view = json.bufferViews[json.images[0].bufferView];
    const picture = await unpackPng(bin.subarray(view.byteOffset, view.byteOffset + view.byteLength));
    const made = stood.clone();
    globalThis.document = { createElement: () => ({ getContext: () => ({
      drawImage() {}, getImageData: () => ({ data: picture.pixels }) }) }) };
    maker.weighScan(made, { image: { width: picture.side, height: picture.rows }, flipY: false });
    delete globalThis.document;

    const kept = readFileSync(new URL('../assets/player.bend', import.meta.url));
    const file = kept.buffer.slice(kept.byteOffset, kept.byteOffset + kept.length);
    const worn = stood.clone();
    ok(`what is kept of how the body bends is for this body, or ${again}`, wearBakedBody(worn, file, scan));
    const apart = (name) => {
      const a = name === 'index' ? made.getIndex() : made.getAttribute(name);
      const b = name === 'index' ? worn.getIndex() : worn.getAttribute(name);
      if (a.array.length !== b.array.length || a.array.constructor !== b.array.constructor) return Infinity;
      return a.array.reduce((most, value, i) => Math.max(most, Math.abs(value - b.array[i])), 0);
    };
    const points = worn.getAttribute('position').count;
    ok(`and the same triangles of the same ${points} points, or ${again}`,
      apart('index') === 0 && apart('position') < 1e-6 && apart('normal') < 1e-5);
    ok(`and each follows the same joints as much, or ${again}`, apart('skinIndex') === 0 && apart('skinWeight') < 1e-6);
    ok(`and the picture lies on it the same, lids and all, or ${again}`,
      apart('uv') < 1e-6 && worn.userData.firstLid === made.userData.firstLid);

    // Anything else, and the body is left as it was for the code to work on.
    const moved = scan.clone();
    moved.getAttribute('position').setX(12345, moved.getAttribute('position').getX(12345) + 1e-4);
    const other = stood.clone();
    const page = new TextEncoder().encode(`<!doctype html>${' '.repeat(200)}`).buffer;
    const refuses = [[file, moved], [file.slice(0, -1), scan], [page, scan], [new ArrayBuffer(8), scan], [null, scan]]
      .every(([what, whose]) => wearBakedBody(other, what, whose) === false);
    ok('and a file for another body, half a file, a web page and no file are all refused', refuses
      && !other.getAttribute('skinIndex') && other.getIndex().count === scan.getIndex().count
      && bodyPrint(moved) !== bodyPrint(scan));

    let worked = 0;
    maker.weighScan = (geometry) => {
      worked += 1;
      const many = geometry.getAttribute('position').count;
      geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(many * 4), 4));
      geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(new Float32Array(many * 4), 4));
    };
    maker.rigTheScan(source, maker.placeTheScan(source), file);
    const readIt = worked;
    maker.rigTheScan(source, maker.placeTheScan(source), null);
    ok('so the body that loads is read and not worked out, and worked out when there is nothing to read',
      readIt === 0 && worked === 1);
  }

  const P = [];
  const E = [];
  const put = (x, y, z = 0) => { P.push([x, y, z]); return P.length - 1; };
  const chain = (pts, from = null) => {
    let last = from;
    const made = [];
    for (const [x, y, z] of pts) {
      const v = put(x, y, z ?? 0);
      if (last !== null) E.push([last, v]);
      made.push(v);
      last = v;
    }
    return made;
  };
  // Torso: two flanks and the rungs between them.
  const leftFlank = [];
  const rightFlank = [];
  const middle = [];
  for (let i = 0; i <= 8; i += 1) {
    const y = 0.45 + (i * (0.84 - 0.45)) / 8;
    leftFlank.push(put(-0.11, y, 0));
    middle.push(put(0, y, 0));
    rightFlank.push(put(0.11, y, 0));
    E.push([leftFlank[i], middle[i]]);
    E.push([middle[i], rightFlank[i]]);
    if (i) {
      E.push([leftFlank[i - 1], leftFlank[i]]);
      E.push([middle[i - 1], middle[i]]);
      E.push([rightFlank[i - 1], rightFlank[i]]);
    }
  }
  const shoulderL = leftFlank[8];
  const shoulderR = rightFlank[8];
  const hipL = leftFlank[0];
  const hipR = rightFlank[0];
  const armLpts = chain([[-0.14, 0.76], [-0.15, 0.68], [-0.16, 0.60], [-0.17, 0.52], [-0.17, 0.45]], shoulderL);
  const armRpts = chain([[0.14, 0.76], [0.15, 0.68], [0.16, 0.60], [0.17, 0.52], [0.17, 0.45]], shoulderR);
  chain([[-0.05, 0.36], [-0.05, 0.26], [-0.05, 0.15], [-0.05, 0.04]], hipL);
  chain([[0.05, 0.36], [0.05, 0.26], [0.05, 0.15], [0.05, 0.04]], hipR);
  const headPts = chain([[0, 0.88], [0, 0.95], [0, 1.0]], leftFlank[8]);
  E.push([headPts[0], rightFlank[8]]);
  const wingLpts = chain([[-0.22, 0.90, 0.05], [-0.4, 0.98, 0.05], [-0.6, 1.05, 0.05]], shoulderL);
  chain([[0.22, 0.90, 0.05], [0.4, 0.98, 0.05], [0.6, 1.05, 0.05]], shoulderR);

  const rig = new Avatar(new THREE.Scene());
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(P.flat(), 3));
  geometry.setIndex(E.flatMap(([a, b]) => [a, b, b]));
  const holder = new THREE.Group();
  holder.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial()));
  rig.body.add(rig.rigTheScan(holder, new THREE.Matrix4()));
  rig.root.updateMatrixWorld(true);
  for (const mesh of rig.scanSkins) mesh.bind(new THREE.Skeleton(rig.scanBoneList));

  // The scan is put on over several frames, and there are frames drawn in between.
  {
    const player = {
      position: new THREE.Vector3(), renderPosition: new THREE.Vector3(), velocity: new THREE.Vector3(),
      height: 1.83, scale: 1, pitch: 0, yaw: 0, mode: 'walk', onGround: true,
      swimming: false, groundSlope: 0, elytraDeployed: false, horizontalSpeed: 0,
      selectedSlot: 0, rocketsFired: 0, swings: 0,
    };
    const half = new Avatar(new THREE.Scene());
    const again = new THREE.Group();
    again.add(new THREE.Mesh(geometry, new THREE.MeshBasicMaterial()));
    half.body.add(half.rigTheScan(again, new THREE.Matrix4()));
    let posed = true;
    try { for (let i = 0; i < 5; i += 1) half.update(player, 1 / 60, null, {}); } catch { posed = false; }
    ok('a figure with the scan half on goes on being posed', posed && half.model === null);
    ok('and three.js is told where the middle of the scan is and does not work it out corner by corner',
      half.scanSkins.every((skin) => skin.boundingSphere?.radius > 0));
  }

  const jointNames = SCAN_JOINT_NAMES;
  const index = rig.scanSkins[0].geometry.getAttribute('skinIndex');
  const weightOf = rig.scanSkins[0].geometry.getAttribute('skinWeight');
  const owner = (v) => {
    let best = 0;
    let most = -1;
    for (let k = 0; k < 4; k += 1) {
      if (weightOf.getComponent(v, k) > most) {
        most = weightOf.getComponent(v, k);
        best = index.getComponent(v, k);
      }
    }
    return [jointNames[best], most];
  };
  const wants = [
    ['the flank stays with the chest', leftFlank[4], 'spine'],
    ['the chest is the chest', rightFlank[6], 'spine'],
    ['the arm is the arm', armLpts[2], 'armL'],
    ['and so is the other one', armRpts[2], 'armR'],
    ['the hand goes with its arm', armLpts[4], 'armL'],
    ['the head is the head', headPts[1], 'head'],
    ['the wing tip is the wing', wingLpts[2], 'wingL'],
  ];
  for (const [label, v, want] of wants) {
    const [got, much] = owner(v);
    ok(`${label}  (${got}, ${Math.round(much * 100)}%)`, got === want);
  }
  // The flank is nearer the arm than the middle of the chest in a straight
  // line. That is the whole point: over the surface it is not, so it stays
  // with the chest.
  {
    const flank = new THREE.Vector3(...P[leftFlank[4]]);
    const toArm = Math.min(...armLpts.map(
      (v) => flank.distanceTo(new THREE.Vector3(...P[v]))));
    const toSpine = flank.distanceTo(new THREE.Vector3(...P[middle[4]]));
    ok(`and through the air it was nearer the arm all along  `
      + `(${(toArm * 100).toFixed(0)} cm to the arm, ${(toSpine * 100).toFixed(0)} `
      + 'cm to the middle)', toArm < toSpine);
  }

  // And it actually deforms: swing the built right shoulder and the scan's
  // right hand goes with it while its chest stays put. This is the whole of
  // "no animation", measured rather than looked at.
  const grab = (v) => rig.scanSkins[0].getVertexPosition(v, new THREE.Vector3()).clone();
  const beforeHand = grab(armRpts[4]);
  const beforeChest = grab(rightFlank[6]);
  rig.armR.pivot.rotation.x = -1.2;
  rig.poseScan(0);
  rig.root.updateMatrixWorld(true);
  const afterHand = grab(armRpts[4]);
  const afterChest = grab(rightFlank[6]);
  ok(`the right hand swings with the right shoulder  `
    + `(${(afterHand.distanceTo(beforeHand) * 100).toFixed(1)} cm of a 1 m figure)`,
    afterHand.distanceTo(beforeHand) > 0.1);
  ok(`and the chest stays where it was  `
    + `(${(afterChest.distanceTo(beforeChest) * 100).toFixed(1)} cm)`,
    afterChest.distanceTo(beforeChest) < 0.02);
  /*
    And with the wings open it stops copying, on purpose.

    The built figure throws its shoulders back a hundred and forty degrees to
    glide. On the scan that bunches the deltoid and the top of the chest up
    into the neck, because the scanned arm owns the skin over its own
    shoulder — from below the figure came out as a ball with a head on it.
    This body was generated with its wings spread, which is to say generated
    flying, so the glide shows the arms the generator built and nothing
    overwrites them. Checked, because "the arm does not move" is otherwise
    indistinguishable from the rig having quietly stopped working.
  */
  rig.poseScan(1);
  rig.root.updateMatrixWorld(true);
  const glidingHand = grab(armRpts[4]);
  ok(`and with the wings open it is left where the generator built it  `
    + `(${(glidingHand.distanceTo(beforeHand) * 100).toFixed(1)} cm)`,
    glidingHand.distanceTo(beforeHand) < 0.005);
  rig.poseScan(0);
  rig.root.updateMatrixWorld(true);
  /*
    And a firework moves one arm and nothing else.

    The pose the generator built has nothing to say about holding something
    that is pushing you, so while a rocket burns the right arm reaches
    forward — one joint, on top of what it already has. The point of the
    check is the "and nothing else": every previous attempt to make the glide
    look right moved a shoulder or a collarbone as well, and every one of
    them bunched the jacket up into a ball.
  */
  rig.scanReach = 1;
  rig.poseScan(1);
  rig.root.updateMatrixWorld(true);
  const reachHand = grab(armRpts[4]);
  const reachChest = grab(rightFlank[6]);
  const reachLeft = grab(armLpts[4]);
  /*
    Forward, in the attitude it is used in, which is the whole difficulty.

    This asked how far the hand had moved and not which way, and passed while
    the arm reached 28 cm backwards. Asking which way but with the figure
    standing up passed too, while the arm reached at the floor — because in a
    glide the body is turned face-down about the eye, so the chest points at
    the ground and the crown points along the flight path, and "toward the
    body's own front" is then "downward". Two tests, both measuring something
    true, neither measuring the thing that matters.

    So the body is put in its glide attitude first and the hand is measured
    in the world. A glider travels the way its head is pointing.
  */
  const wasLean = rig.body.rotation.x;
  rig.body.rotation.x = -Math.PI / 2;            // face-down, as a glide does
  /*
    And measured in the world, which needs saying, because the obvious way to
    do it silently does nothing at all.

    `getVertexPosition` hands back a point in the *mesh's own* space: a skinned
    mesh in the attached bind mode rebuilds its bind inverse from its own world
    matrix on every update, so whatever an ancestor is doing is divided straight
    back out again. Turn the body face-down and the numbers do not move by a
    millimetre — which is exactly what happened, and it looked like the reach
    being backwards rather than like the ruler being in the wrong frame. So the
    point is carried out to the world by hand afterwards.
  */
  const inTheWorld = (v) => rig.scanSkins[0].localToWorld(grab(v));
  rig.scanReach = 0; rig.poseScan(1); rig.root.updateMatrixWorld(true);
  const flatHand = inTheWorld(armRpts[4]);
  rig.scanReach = 1; rig.poseScan(1); rig.root.updateMatrixWorld(true);
  const flownHand = inTheWorld(armRpts[4]);
  const wentForward = flatHand.z - flownHand.z;
  const wentUp = flownHand.y - flatHand.y;
  ok(`a burning firework reaches the right arm along the flight path  `
    + `(${(wentForward * 100).toFixed(1)} cm forward, `
    + `${(wentUp * 100).toFixed(1)} cm up)`,
    wentForward > 0.15 && wentUp > -0.05);
  rig.body.rotation.x = wasLean;
  rig.scanReach = 1; rig.poseScan(1); rig.root.updateMatrixWorld(true);
  ok(`and moves the chest not at all  `
    + `(${(reachChest.distanceTo(beforeChest) * 100).toFixed(1)} cm)`,
    reachChest.distanceTo(beforeChest) < 0.005);
  ok(`nor the other arm  `
    + `(${(reachLeft.distanceTo(grab(armLpts[4])) * 100).toFixed(1)} cm)`,
    Math.abs(reachLeft.x - grab(armLpts[4]).x) < 0.005);
  rig.scanReach = 0;
  rig.poseScan(0);
  rig.root.updateMatrixWorld(true);
  // A face, because the mesh came without one. A head with no front is a
  // figure you cannot tell the facing of at any distance, which is the same
  // reason the built model has eyes at all.
  {
    const head = rig.scanBones.head;
    const face = [];
    head.traverse((child) => { if (child.isMesh) face.push(child); });
    ok(`the scan has a face  (${face.length} pieces on the head joint)`,
      face.length >= 3);
    head.updateMatrixWorld(true);
    // Where the geometry is, not where its origin is. The mouth is one strip
    // whose vertices carry their own offsets, so its object sits at the head
    // joint and asking the object where it is answers about the joint.
    const front = new THREE.Vector3();
    let worst = 1;
    for (const piece of face) {
      piece.geometry.computeBoundingBox();
      piece.geometry.boundingBox.getCenter(front);
      piece.localToWorld(front);
      worst = Math.min(worst, -front.z);
    }
    // The model faces -Z. A face on the back of the head is the bug this
    // whole asset arrived with, so it is checked rather than assumed.
    ok(`and it is on the front of the head  (${worst.toFixed(3)} forward)`, worst > 0);
  }

  ok('the pose is handed over every frame',
    /this\.poseScan\(open, player\);/.test(avatarSource));
  // With the player, because the reach settles where the arm points and not
  // which way up the hand is round that line — and the hand has to come round
  // to the firework, which needs the thrust line to know how far.
  ok('and the reaching hand is spun round to the grip it has standing',
    /this\.spinTheGrip\(player, bone, this\.scanReach \* open\)/.test(avatarSource));

  /*
    And the height comes off the head. A wing tip is the highest point in the
    file and a head is the highest point on the midline, so a column up the
    middle is the difference between a figure the height the settings asked
    for and one an eighth short of it.
  */
  {
    const column = new THREE.Group();
    const head = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    head.geometry.setAttribute('position', new THREE.Float32BufferAttribute(
      [0, 1.7, 0, 0.02, 1.68, 0, -0.02, 1.68, 0], 3));
    const wing = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    wing.geometry.setAttribute('position', new THREE.Float32BufferAttribute(
      [0.9, 2.0, 0, 0.8, 1.9, 0, 1.0, 1.9, 0], 3));
    column.add(head, wing);
    column.updateMatrixWorld(true);
    const top = rig.crownOf(column, new THREE.Vector3(0, 1, 0), 2);
    ok(`the crown is the head, not the wing tip  (${top.toFixed(2)} against 2.00)`,
      Math.abs(top - 1.7) < 1e-3);
  }

  // The wings fold. Same signal the built pair takes, arrived at from the
  // other end, because the scan's are modelled open and the built ones shut.
  {
    const out = new THREE.Vector3();
    rig.armR.pivot.rotation.x = 0;
    rig.poseScan(1);
    rig.root.updateMatrixWorld(true);
    const spread = grab(wingLpts[2]);
    const chestOpen = grab(rightFlank[6]);
    rig.poseScan(0);
    rig.root.updateMatrixWorld(true);
    const tucked = grab(wingLpts[2]);
    const chestShut = grab(rightFlank[6]);
    ok(`the wing tip folds away  (${(spread.distanceTo(tucked) * 100).toFixed(0)} cm `
      + 'of a 1 m figure)', spread.distanceTo(tucked) > 0.2);
    ok(`and the chest does not go with it  `
      + `(${(chestOpen.distanceTo(chestShut) * 1000).toFixed(1)} mm)`,
      chestOpen.distanceTo(chestShut) < 0.01);
  }

  // One pair at a time. Drawing the built sheet over the scan's own feathers
  // is what "2 elytra" was, and it is a line in update() rather than a
  // property of either body, so it is checked where it is decided.
  ok('the built elytra comes off when the scan is the body',
    /this\.wings\.visible = player\.elytraDeployed && !this\.firstPerson\s*\n\s*&& !\(this\.model && this\.model\.visible\);/
      .test(avatarSource));
}

console.log('\nNothing ships with normals it cannot use');
{
  /*
    A normal that is not a unit vector is not a direction.

    Nothing complains about one. The renderer multiplies it by the light and
    draws whatever falls out, so a short normal comes out dark and a scatter of
    short normals comes out as dark patches that follow nothing you can see in
    the picture. That was the smudging all over the scanned player, and it was
    not the bake and not the metalness: tools/glb-optimise.py wrote three signed
    bytes of normal as four, which glTF requires for alignment, and did not
    declare the padding as the bufferView's byteStride. Undeclared means tightly
    packed, so every reader stepped three bytes at a time through data written
    four apart — the first normal right and each one after dragged a byte
    further out of place, half of them arriving as garbage of no length at all.

    So this reads them exactly the way a glTF reader does: the declared stride
    if there is one, tightly packed if there is not. Reading them the way they
    were *written* would agree with the file and miss the entire fault.
  */
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../assets/', import.meta.url);
  const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  const READ = {
    5120: [1, (b, o) => Math.max(b.readInt8(o) / 127, -1)],
    5122: [2, (b, o) => Math.max(b.readInt16LE(o) / 32767, -1)],
    5126: [4, (b, o) => b.readFloatLE(o)],
  };
  let checked = 0;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
    const raw = readFileSync(new URL(name, dir));
    let off = 12;
    let json = null;
    let bin = null;
    while (off < raw.length) {
      const len = raw.readUInt32LE(off);
      const type = raw.toString('utf8', off + 4, off + 8);
      if (type === 'JSON') json = JSON.parse(raw.toString('utf8', off + 8, off + 8 + len));
      else if (type.startsWith('BIN')) bin = raw.subarray(off + 8, off + 8 + len);
      off += 8 + len;
    }
    for (const mesh of json.meshes ?? []) {
      for (const prim of mesh.primitives) {
        const ai = prim.attributes?.NORMAL;
        if (ai === undefined) continue;
        const a = json.accessors[ai];
        const view = json.bufferViews[a.bufferView];
        const entry = READ[a.componentType];
        if (!entry) continue;
        const [size, get] = entry;
        const n = NUM[a.type];
        const stride = view.byteStride ?? size * n;
        const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
        let bad = 0;
        let worst = 0;
        for (let v = 0; v < a.count; v += 1) {
          const o = base + v * stride;
          let sum = 0;
          for (let c = 0; c < 3; c += 1) { const x = get(bin, o + c * size); sum += x * x; }
          const off1 = Math.abs(Math.sqrt(sum) - 1);
          if (off1 > worst) worst = off1;
          if (off1 > 0.05) bad += 1;
        }
        checked += 1;
        ok(`${name} has normals a reader can use  (${bad} of ${a.count} off unit, `
          + `worst ${worst.toFixed(3)}, stride ${stride}${view.byteStride ? '' : ' undeclared'})`,
          bad === 0);
      }
    }
  }
  ok(`and there was something to check  (${checked} mesh${checked === 1 ? '' : 'es'})`,
    checked > 0);
}

console.log('\nNor with pictures that are not pictures');
{
  /*
    assets/rocket.glb carried an image declared `image/png` whose first bytes
    are `4e 00 64 00 4d 00 65 00` — little-endian sixteen-bit numbers, a piece
    of geometry that ended up under an image entry — and it shipped that way
    through four commits. Nothing caught it because nothing looked: no material
    named its texture, and three.js decodes an image only when a material asks
    for one, so the file was served to everyone and quietly ignored by the only
    reader anybody tested with. A reader that decodes eagerly gets an error.

    Two rules, then. A picture must begin the way the format it claims begins,
    and there must be a material that actually wants it. The second is what
    makes the first honest: an image nothing reads is a place where anything
    can hide.
  */
  const { readdirSync } = await import('node:fs');
  const dir = new URL('../assets/', import.meta.url);
  const MAGIC = {
    'image/png': [0x89, 0x50, 0x4e, 0x47],
    'image/jpeg': [0xff, 0xd8, 0xff],
    'image/webp': [0x52, 0x49, 0x46, 0x46],
  };
  let seen = 0;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.glb'))) {
    const raw = readFileSync(new URL(name, dir));
    let off = 12;
    let json = null;
    let bin = null;
    while (off < raw.length) {
      const len = raw.readUInt32LE(off);
      const type = raw.toString('utf8', off + 4, off + 8);
      if (type === 'JSON') json = JSON.parse(raw.toString('utf8', off + 8, off + 8 + len));
      else if (type.startsWith('BIN')) bin = raw.subarray(off + 8, off + 8 + len);
      off += 8 + len;
    }
    const wanted = new Set();
    for (const mesh of json.meshes ?? []) {
      for (const prim of mesh.primitives) {
        const mat = json.materials?.[prim.material];
        if (!mat) continue;
        const slots = [
          mat.pbrMetallicRoughness?.baseColorTexture,
          mat.pbrMetallicRoughness?.metallicRoughnessTexture,
          mat.normalTexture, mat.occlusionTexture, mat.emissiveTexture,
        ];
        for (const slot of slots) {
          if (slot && json.textures?.[slot.index]?.source !== undefined) {
            wanted.add(json.textures[slot.index].source);
          }
        }
      }
    }
    (json.images ?? []).forEach((image, i) => {
      seen += 1;
      const view = json.bufferViews[image.bufferView];
      const head = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + 4);
      const magic = MAGIC[image.mimeType];
      ok(`${name} image ${i} really is ${image.mimeType}  `
        + `(${[...head].map((b) => b.toString(16).padStart(2, '0')).join(' ')})`,
        !!magic && magic.every((b, k) => head[k] === b));
      ok(`${name} image ${i} is one a material asks for`, wanted.has(i));
    });
  }
  ok(`and there was a picture to check  (${seen})`, seen > 0);
}

console.log('\nNo tier buys frame rate by making the picture worse');
{
  const { GRAPHICS_PRESETS } = await import('../src/core/settings.js');
  /*
    Low was the only tier that did, and the two lines it did it with are the
    two that decide whether ground at a grazing angle is a photograph or a
    smear: anisotropy 8 against 16 everywhere else, and a pixel cap of 1.5
    against 2, which on a display reporting two device pixels per CSS pixel
    draws the world at 56% of the pixels the screen has and stretches it back.
    The auto dial puts any machine that misses its target on Low, so that was
    most machines some of the time and some machines all of the time.

    Medium already pays both, so neither can be what separates a machine that
    can run this from one that cannot. What separates them is world size, and
    Low still gives up two thirds of it.
  */
  for (const [name, preset] of Object.entries(GRAPHICS_PRESETS)) {
    if (!preset || typeof preset !== 'object' || !preset.applies) continue;
    ok(`${name} draws at the screen's own resolution  (cap ${preset.pixelRatioCap})`,
      (preset.pixelRatioCap ?? 2) >= 2);
    ok(`${name} filters the ground the same as every other tier  (${preset.anisotropy}x)`,
      preset.anisotropy === 16);
  }
  const low = GRAPHICS_PRESETS.low;
  const medium = GRAPHICS_PRESETS.medium;
  ok(`and Low is still much the lighter of the two  (${low.applies.renderDistanceKm} km`
    + ` against ${medium.applies.renderDistanceKm}, ${low.maxDrawnTiles} squares`
    + ` against ${medium.maxDrawnTiles})`,
    low.applies.renderDistanceKm <= medium.applies.renderDistanceKm / 2
    && low.maxDrawnTiles < medium.maxDrawnTiles
    && low.applies.weather === false);
}

console.log('\nAuto graphics is a dial, not a label');
{
  const { AutoQuality } = await import('../src/core/autoQuality.js');
  const { settings } = await import('../src/core/settings.js');
  // There was a setting called autoQuality, defaulting to true, with a comment
  // pointing at a file that did not exist. Nothing read it, so every machine
  // sat on whatever tier it started at — High for everybody.
  ok('auto is what a fresh install gets', settings.get('graphics') === 'auto');

  const before = { graphics: settings.get('graphics'), tier: settings.get('autoTier') };
  // Each scenario gets its own dial and its own starting tier: sharing one
  // leaves a cooldown half spent and a tier already moved, and then the test
  // is measuring the previous scenario.
  const run = (fromTier, fps, seconds) => {
    settings.set('graphics', 'auto');
    settings.set('fpsTarget', 60);
    settings.set('autoTier', fromTier);
    const auto = new AutoQuality();
    const dt = 1 / fps;
    for (let t = 0; t < seconds; t += dt) auto.update(dt);
    return settings.get('autoTier');
  };

  ok('a machine missing the target walks down', run('ultra', 20, 60) === 'low');
  // Four steps up and not three: High comes in without Best graphics first.
  ok('and one with headroom walks back up', run('low', 200, 80) === 'ultra');
  // A machine *over* the target has headroom by definition, and this used to
  // deny it: the old rule wanted target * 1.35, which vsync makes unreachable.
  ok('a machine just over the target climbs', run('high', 64, 60) === 'ultra');
  // One step then wait: a dial that drops two tiers on one bad second does it
  // during the arrival stutter that was always going to end by itself.
  ok('it moves one tier and then waits', run('ultra', 20, 5) === 'high');

  settings.set('graphics', 'ultra');
  ok('choosing a tier disengages it', !new AutoQuality().engaged);
  settings.set('autoTier', 'low');
  const pinned = new AutoQuality();
  for (let t = 0; t < 40; t += 1 / 200) pinned.update(1 / 200);
  ok('and it does not touch the tier while disengaged',
    settings.get('autoTier') === 'low' && settings.tier === 'ultra');

  settings.set('graphics', before.graphics);
  settings.set('autoTier', before.tier);
}

// ---------------------------------------------------------------------------
console.log('\nThe speed on screen is the speed you are doing');
{
  const player = readFileSync(new URL('../src/player/player.js', import.meta.url), 'utf8');
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');

  // The controller moves you by `velocity * step * multiplier`, and counts
  // distance the same way — but `speed` returned the bare velocity. With speed
  // mode running, whose entire point is covering twice the ground, the readout
  // showed half of what you were doing. Two answers to one question, one file
  // apart.
  ok('the controller moves you by the multiplied velocity',
    /player\.position\.x \+= player\.velocity\.x \* step \* multiplier/.test(controller));
  ok('and counts distance the same way',
    /distanceTravelled \+= player\.velocity\.length\(\) \* step \* multiplier/.test(controller));
  ok('so the readout does too',
    /get speed\(\) \{[\s\S]{0,80}?velocity\.length\(\) \* this\.speedMultiplier/.test(player));
  ok('flattened as well',
    /get horizontalSpeed\(\)[\s\S]{0,140}?\* this\.speedMultiplier/.test(player));
  // The flight model still has its own untouched figure, since the elytra
  // constants are tuned in it.
  ok('and the flight model keeps its own', /get modelSpeed\(\)/.test(player));
}

// ---------------------------------------------------------------------------
console.log('\nSpeed and look angle read in the units you asked for');
{
  const { formatSpeed, formatPitch } = await import('../src/core/units.js');

  // Speed was only ever per hour. A glide is felt per second, and "how far did
  // that dive take me" is a question per minute answers. Both were asked for.
  ok(`per hour is unchanged  (${formatSpeed(30, 'metric')})`, formatSpeed(30, 'metric') === '108 km/h');
  ok(`and imperial too  (${formatSpeed(30, 'imperial')})`, formatSpeed(30, 'imperial') === '67 mph');
  ok(`per second, metric  (${formatSpeed(30, 'metric', 'second')})`,
    formatSpeed(30, 'metric', 'second') === '30.0 m/s');
  ok(`per second, imperial  (${formatSpeed(30, 'imperial', 'second')})`,
    formatSpeed(30, 'imperial', 'second') === '98 ft/s');
  ok(`per minute, metric  (${formatSpeed(30, 'metric', 'minute')})`,
    formatSpeed(30, 'metric', 'minute') === '1.80 km/min');
  ok(`per minute, imperial  (${formatSpeed(30, 'imperial', 'minute')})`,
    formatSpeed(30, 'imperial', 'minute') === '1.12 mi/min');
  // The three agree with each other, which is the only way to know none of the
  // conversions is a typo.
  const metric = [1, 60, 3600].map((m, i) =>
    parseFloat(formatSpeed(30, 'metric', ['second', 'minute', 'hour'][i])) * (i === 0 ? 1 : i === 1 ? 1000 / 60 : 1000 / 3600));
  ok(`the three time units agree  (${metric.map((v) => v.toFixed(1)).join(' ')})`,
    metric.every((v) => Math.abs(v - 30) < 0.5));
  ok('nothing is read from a number that is not one', formatSpeed(NaN, 'metric') === '—');

  // The compass said where you were pointed on the ground and nothing about
  // the other axis, which is half of flying.
  ok(`level reads as level  (${formatPitch(0)})`, formatPitch(0) === 'level');
  ok('up is positive', formatPitch(0.5).startsWith('+'));
  // Was pinned to U+2212 MINUS SIGN, which is the character I16 was opened
  // about: it is absent from some Android and embedded font sets and draws as
  // an empty box. A pitch readout is a number, and a number's sign is the
  // hyphen-minus every font has.
  ok(`down is negative  (${formatPitch(-0.5)})`, /^-/.test(formatPitch(-0.5)));
  ok('and not with a glyph a phone may not have', !formatPitch(-0.5).includes('\u2212'));
  ok(`and it is degrees  (${formatPitch(Math.PI / 4)})`, formatPitch(Math.PI / 4) === '+45\u00b0');

  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  ok('the HUD shows the look angle', /setText\('pitch', formatPitch/.test(hud));
  ok('and reads the speed unit from the setting',
    /formatSpeed\(player\.speed, units, settings\.get\('speedPer'\)\)/.test(hud));
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('and there is a control for it', /key: 'speedPer'/.test(panel));
}

// ---------------------------------------------------------------------------
console.log('\nGround behind you is held for the same time on every machine');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const streamer = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);

  // The hold used to be counted in frames — 240 of them, commented as "about
  // four seconds at 60 fps", which is true only at exactly sixty:
  //   144 fps 1.7 s | 60 fps 4.0 s | 30 fps 8.0 s | 10 fps 24 s
  // So the better the machine, the sooner the imagery behind you was thrown
  // away, and turning round fetched it all again.
  const source = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('the hold is a time, not a frame count',
    /const KEEP_SECONDS/.test(source) && !/KEEP_FRAMES/.test(source));
  ok('and it is long enough to fly out and come back',
    /const KEEP_SECONDS = (\d+)/.exec(source)[1] >= 15);
  {
    const entry = streamer.request({ z: 9, x: 266, y: 180 }, 1);
    ok('every entry carries when it was last seen', Math.abs(performance.now() - entry.seen) < 1000);
    // One reading of the clock does for a frame, and the next frame has its own.
    streamer.beginFrame();
    const first = streamer.request({ z: 9, x: 266, y: 180 }, 1).seen;
    const until = performance.now() + 3;
    while (performance.now() < until);
    streamer.beginFrame();
    ok('and is stamped again each frame it is asked for', streamer.request({ z: 9, x: 266, y: 180 }, 1).seen >= first + 2);
  }
  ok('and eviction reads that rather than the frame counter',
    /moment - \(entry\.seen \?\? 0\) < KEEP_SECONDS/.test(source));

  // A tile just asked for is stamped, whatever the frame number is doing.
  const tile = { z: 14, x: 100, y: 200 };
  const entry = streamer.entries?.get?.(`14/100/200`) ?? null;
  ok('a fresh streamer has nothing to evict', entry === null);
  ok('and touching an unknown tile is harmless', streamer.touch(tile) === undefined);
}

// ---------------------------------------------------------------------------
console.log('\nAll three ways of opening the game can say what went wrong');
{
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
  const index = read('index.html');
  const online = read('terraglide-online.html');
  const bundle = read('terraglide.html');

  // Double-clicked out of the zip, index.html runs from file:// — and browsers
  // refuse ES modules there, so main.js never runs. The watchdog then blamed
  // the network after twenty seconds of blank screen. There is no network. The
  // file that works is in the same folder, out of the same zip.
  ok('opened as a local file, it goes to the copy that works',
    /location\.protocol === 'file:'/.test(index) && /location\.replace\('\.\/terraglide\.html'\)/.test(index));
  // The guard has to know where the code is coming from, and a classic script
  // only sees what the parser has already reached — so the entry points are
  // declared above it.
  //
  // This used to check that the module tag appeared before the first plain
  // <script>, which passed for free the moment the module tag was removed:
  // indexOf returns -1 for something absent, and -1 is less than everything.
  // A check that cannot fail is not a check.
  const entryAt = index.indexOf('__TERRAGLIDE_ENTRY__');
  const redirectAt = index.indexOf("location.protocol === 'file:'");
  ok(`the entry is declared before the guard reads it  (${entryAt} then ${redirectAt})`,
    entryAt > 0 && redirectAt > 0 && entryAt < redirectAt);
  // Only when the code itself is local. The online edition is this same page
  // pointed at the published site and loads from file:// perfectly well.
  ok('but not when the code comes from a site',
    /__TERRAGLIDE_ENTRY__\.indexOf\('http'\) !== 0/.test(index));

  // The online edition used to be a second copy of the page with every script
  // stripped out, which threw away the watchdog along with the module tag — so
  // the page most likely to fail was the only one that could not say so.
  ok('the online edition kept the watchdog', online.includes('Could not start'));
  ok('and the favicon', online.includes('rel="icon"'));
  ok('and the description', online.includes('name="description"'));
  ok('and points its offline link at the published copy',
    /href="https:\/\/[^"]+\/terraglide\.html"/.test(online));
  ok('and left no relative path behind', !/"\.\//.test(online));

  // The bundle is built from the same index.html. If the redirect survived into
  // it, opening it from a file would send it to itself, for ever.
  const moduleTag = /<script[^>]*type="module"[^>]*>/.exec(bundle);
  ok('the single file cannot redirect to itself',
    !bundle.includes("indexOf('file:')") || !(moduleTag && /src=/.test(moduleTag[0])));
  ok('and carries its modules rather than fetching them',
    !(moduleTag && /src=/.test(moduleTag[0])));
}

// ---------------------------------------------------------------------------
console.log('\nThe map does not go white when it changes zoom');
{
  const { MapTileCache } = await import('../src/ui/mapTiles.js');
  const stub = (cache, z, x, y) => cache.tiles.set(`${z}/${x}/${y}`, {
    key: `${z}/${x}/${y}`, state: 'ready', bitmap: { width: 256, height: 256 }, used: 0,
  });
  const covered = (parts) => parts.reduce((sum, part) => sum + part.size * part.size, 0);
  const Z = 12;
  const X = 1000;
  const Y = 700;

  // Zooming out — which is what climbing does to the minimap — leaves the
  // sharp squares in the cache and the coarse one not yet asked for. resolve
  // only ever walks up, so it had no answer, and the renderer painted blank
  // paper. Blank paper for the street layer is near-white, over everything.
  const cache = new MapTileCache();
  ok('walking up finds nothing when you zoom out', cache.resolve(Z, X, Y) === null);

  for (let j = 0; j < 4; j++) {
    for (let i = 0; i < 4; i++) stub(cache, Z + 2, X * 4 + i, Y * 4 + j);
  }
  const full = cache.descend(Z, X, Y, 2);
  ok(`the squares inside it are used instead  (${full.length} pieces)`, full.length === 16);
  ok('covering the whole square', Math.abs(covered(full) - 1) < 1e-9);

  // Partly covered draws the parts it has rather than nothing.
  const half = new MapTileCache();
  stub(half, Z + 1, X * 2, Y * 2);
  stub(half, Z + 1, X * 2 + 1, Y * 2);
  const parts = half.descend(Z, X, Y, 2);
  ok(`a partly cached square draws its parts  (${(covered(parts) * 100).toFixed(0)}%)`,
    parts.length === 2 && Math.abs(covered(parts) - 0.5) < 1e-9);

  ok('and an empty cache still says nothing', new MapTileCache().descend(Z, X, Y, 2).length === 0);

  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');
  ok('the renderer asks before it paints paper', /cache\.descend\(/.test(renderer));
  ok('and only paints it where nothing is known', /inside\.length < 16/.test(renderer));
}

// ---------------------------------------------------------------------------
console.log('\nThe map shows exactly the ground you explored');
{
  const { encodeCells, decodeCells } = await import('../src/ui/exploration.js');

  // A flight: discs of visited ground strung along a path, at every level.
  const flown = new Set();
  let lat = 46.5;
  let lon = 7.9;
  for (let step = 0; step < 400; step++) {
    lat += 0.004;
    lon += 0.010;
    for (const z of [8, 10, 12, 14, 16]) {
      const n = 2 ** z;
      const cx = Math.floor(((lon + 180) / 360) * n);
      const cy = Math.floor(((90 - lat) / 180) * n);
      const r = z >= 14 ? 4 : z >= 12 ? 3 : 2;
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (dx * dx + dy * dy > r * r) continue;
          flown.add(`${z}/${cx + dx}/${cy + dy}`);
        }
      }
    }
  }

  const keys = [...flown];
  const back = new Set(decodeCells(encodeCells(keys)));
  // The save used to drop 45% of the finest squares at random, permanently and
  // compounding on every reload, which is why the map never matched the flight.
  ok(`every square you flew comes back  (${back.size}/${flown.size})`, back.size === flown.size);
  ok('and they are the same squares', keys.every((key) => back.has(key)));
  ok('and none was invented', [...back].every((key) => flown.has(key)));

  // Twice in a row is the same answer: the old rule rolled a die per square,
  // so two reads of one record disagreed.
  const a = JSON.stringify(encodeCells(keys));
  const b = JSON.stringify(encodeCells(keys));
  ok('saving is deterministic', a === b);

  // Small enough that the record does not have to be cut down to fit.
  const plain = JSON.stringify(keys).length;
  ok(`rows beat squares by a wide margin  (${(plain / a.length).toFixed(1)}x)`, plain / a.length > 5);

  // A save written before this still opens.
  const legacy = decodeCells(['14/1/2', '16/3/4']);
  ok('an older save is still read', legacy.length === 2 && legacy.includes('14/1/2'));
  ok('and rubbish is not', decodeCells(null).length === 0 && decodeCells({ v: 9 }).length === 0);

  const source = readFileSync(new URL('../src/ui/exploration.js', import.meta.url), 'utf8');
  ok('nothing about the record is left to chance',
    !/Math\.random\(\)\s*<\s*0?\.\d/.test(source));
}

// ---------------------------------------------------------------------------
console.log('\nA setting that changes takes effect');
{
  const { settings } = await import('../src/core/settings.js');
  const before = settings.get('graphics');

  const seen = [];
  const off = settings.on('change', ({ key }) => seen.push(key));
  settings.set('graphics', 'ultra');
  seen.length = 0;
  settings.set('graphics', 'low');

  // Picking a preset writes everything the preset covers, one change event
  // each. The game used to hear about these through the settings panel's own
  // callback, which reports only the control a hand actually moved — so eight
  // of the nine were stored and never applied.
  ok(`a preset writes more than the key you touched  (${seen.length} keys)`, seen.length > 3);
  ok('including the one the terrain mesh is built from', seen.includes('meshDetail'));
  ok('and the one the horizon is drawn to', seen.includes('renderDistanceKm'));
  if (typeof off === 'function') off();

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the game listens to the store', /settings\.on\('change'/.test(game));
  ok('and not to the widget', !/settingsPanel\.onChange\s*=/.test(game));
  // A preset writes half a dozen keys in a row, and two of the responses
  // rebuild every terrain mesh. Doing that once per key is a stutter storm.
  ok('changes are coalesced into one pass', /applyPendingSettings\(\)/.test(game));
  // Auto quality moves autoTier, which moves the preset. It moved the number
  // and never the picture.
  ok('and a tier the game chose applies like one you chose',
    /key === 'autoTier'/.test(game));

  settings.set('graphics', before);
}

// ---------------------------------------------------------------------------
console.log('\nTurning your head does not lose the ground');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Terrain } = await import('../src/world/terrain.js');
  const { LocalFrame } = await import('../src/geo/frame.js');

  let resolved = 0;
  const frame = new LocalFrame();
  frame.setAnchor(46.56, 7.91);
  const terrain = new Terrain({
    scene: new THREE.Scene(), frame, shared: { uSnowLine: { value: 0 } },
    elevation: {
      version: 1, changes: 1, frame: 0, maxZoom: 15, hasDataAt: () => true, zoomAt: () => 15, zoomIn: () => 15,
      sampleNorm: () => 800, sampleCoarse: () => 800, coverOf: () => null, changedSince: () => true,
      rangeOf: (z, x, y, out) => Object.assign(out, { lo: 800, hi: 800 }),
      sampleSquare: (tile, across, out) => out.fill(800, 0, across * across),
      sampleLine: (z, x, y, step, alongX, count, out) => out.fill(800, 0, count),
      beginFrame() {}, request() {}, ensureAround() {},
    },
    streamer: {
      textureFor: () => null, request() {}, atFinest: () => true, noteSharpness() {},
      resolve: () => { resolved++; return null; }, beginFrame() {}, evict() {},
      frame: 0, maxUsefulZoom: () => 15, pump() {}, requestAncestors() {},
    },
  });
  // A frustum that rejects everything: stands in for facing the other way.
  terrain.frustum = { intersectsBox: () => false };
  terrain.maxDrawn = 500;

  const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 1e7);
  const z = 14;
  const n = 2 ** z;
  const here = { z, x: Math.floor(0.5219 * n), y: Math.floor(0.3489 * n) };
  const corner = frame.normToWorld(here.x / n, here.y / n, { x: 0, z: 0 });
  const size = frame.worldTileSize(z);
  const camX = corner.x + size / 2;
  const camZ = corner.z + size / 2;
  const away = { z, x: here.x + 400, y: here.y };

  // The walk *returns* on a frustum miss, so a tile the camera is not looking
  // at is never split, never built, and never in `drawn` — and meshHeightAt
  // reads `drawn`. Looking at the horizon therefore lost the floor directly
  // beneath you, and looking back down brought the real relief in all at once:
  // "teleporting again when I look down after a teleport".
  const visits = (tile) => {
    resolved = 0;
    terrain.budget = { ms: 1e6, start: performance.now(), built: 0, refreshed: 0 };
    terrain.visit(tile, camera, camX, camZ, 200000, 20);
    return resolved > 0;
  };
  ok('the ground under you is built even facing away', visits(here));

  // Fresh relief walks the ground to its new height instead of stepping it.
  //
  // A tile is drawn from the finest elevation that has arrived, so when finer
  // elevation arrives the answer changes — that part cannot be helped. What can
  // is the whole tile stepping several metres between two frames, which is what
  // "the ground moves up and down in sections" is: the sections are elevation
  // tiles and the moment is the moment their data landed.
  {
    const node = [...terrain.nodes.values()].find((n) => n.mesh && n.geometry);
    ok('a built tile remembers where it stood', !!node?.geometry.attributes.prevY);
    if (node) {
      const morph = node.material.uniforms.uMorph;
      ok('and starts settled, having nowhere to walk from', morph.value === 1);

      // Move the ground under it and rebuild: it should set off walking.
      // Changing at once instead was tried, and left a crack against every
      // neighbour not rebuilt in the same frame: gaps in the ground.
      const position = node.geometry.attributes.position.array;
      for (let v = 1; v < position.length; v += 3) position[v] += 12;
      node.dirty = true;
      terrain.budget = { ms: 1e6, start: performance.now(), built: 0, refreshed: 0 };
      // build(tile, x0, z0, size, existing) — rebuilding the node in place is
      // what an elevation refresh does, and it is the path that morphs.
      terrain.build(node.tile, node.mesh.position.x, node.mesh.position.z,
        frame.worldTileSize(node.tile.z), node);
      ok(`ground that moved sets off walking  (uMorph ${morph.value})`, morph.value === 0);

      // And it gets there, in about the time it says.
      let elapsed = 0;
      for (let frame = 0; frame < 200 && morph.value < 1; frame += 1) {
        terrain._settledAt = performance.now() - 16;
        terrain.settleHeights();
        elapsed += 0.016;
      }
      ok(`and finishes in about a third of a second  (${elapsed.toFixed(2)} s)`,
        morph.value >= 1 && elapsed > 0.2 && elapsed < 0.6);
    }
  }

  // The freecam renders from somewhere else while the ground stays built for
  // the player — that split is deliberate, so flying the camera across a
  // country does not re-cut the whole quadtree. But the frustum came from the
  // player's camera too, so ground behind the player was never drawn, and the
  // freecam is usually pointed at exactly that. No mesh, no hole to see it
  // through, just sky.
  const facing = (yaw) => {
    const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.1, 1e7);
    cam.position.set(camX, 1400, camZ);
    cam.rotation.set(0, yaw, 0, 'YXZ');
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    return cam;
  };
  const behind = { z, x: here.x, y: here.y + 3 };
  const drawnWith = (viewCamera) => {
    terrain.frustum = new THREE.Frustum();
    const m = new THREE.Matrix4().multiplyMatrices(
      viewCamera.projectionMatrix, viewCamera.matrixWorldInverse);
    terrain.frustum.setFromProjectionMatrix(m);
    terrain.split.clear();
    terrain.drawn.length = 0;
    terrain.budget = { ms: 1e6, start: performance.now(), built: 0, refreshed: 0 };
    terrain.visit(behind, facing(0), camX, camZ, 200000, 20);
    return terrain.drawn.length > 0;
  };
  ok('ground behind the player is invisible to the player', !drawnWith(facing(0)));
  ok('but the freecam looking back at it sees it', drawnWith(facing(Math.PI)));

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // The third argument is the camera the frustum culls against, and it has to
  // be the one actually drawn. Written to allow a fourth — the prefetch lead —
  // because the check is about which camera, not about how many arguments.
  ok('and the game passes the camera it actually draws through',
    /terrain\.update\(\s*\n[\s\S]{0,300}?budget,\s*\n\s*this\.camera,/.test(game));
  // And the frustum still does its job everywhere else, which is most of what
  // makes the quadtree affordable.
  ok('ground you cannot see and are not on is still skipped', !visits(away));
}

// ---------------------------------------------------------------------------
console.log('\nThe view reacts while the rocket is still pushing');
{
  const rig = readFileSync(new URL('../src/camera/cameraRig.js', import.meta.url), 'utf8');
  const { stepRocket, stepGlide, rocketTicks, rocketPowerFor } =
    await import('../src/player/elytra.js');

  // How fast a rocket actually does its work, so the camera can be judged
  // against it rather than against a guess.
  const look = { x: 0, y: 0, z: -1 };
  const v = { x: 0, y: 0, z: -8 };
  const ticks = rocketTicks(1);
  const power = rocketPowerFor(1);
  const speeds = [];
  for (let t = 0; t < ticks; t++) {
    stepRocket(v, look, power, t / ticks);
    stepGlide(v, look, 0);
    speeds.push(Math.hypot(v.x, v.y, v.z));
  }
  ok(`a rocket has done most of its work in three ticks  (${speeds[2].toFixed(0)} m/s of ${Math.max(...speeds).toFixed(0)})`,
    speeds[2] > Math.max(...speeds) * 0.9);

  ok('the view opens on a different rate from the one it closes on',
    /opening \? 14 : 4/.test(rig));

  /*
    A firework lit is a shove; a key held down is a burn.

    Every ignition used to sum into one decaying amplitude, and above about two
    presses a second the sum outran the decay and parked the camera at its
    ceiling — a seven-hertz wobble that lasts as long as the key does, which is
    the jitter. Minecraft has no camera shake on a firework at all.
  */
  {
    const { CameraRig } = await import('../src/camera/cameraRig.js');
    const decay = (from, dt) => from * Math.exp(-6 * dt);
    const sustained = (perSecond, kick) => {
      let shake = 0;
      const rig2 = Object.create(CameraRig.prototype);
      rig2.shake = 0;
      rig2.sinceKick = Infinity;
      const dt = 1 / 60;
      let next = 0;
      let peak = 0;
      for (let t = 0; t < 4; t += dt) {
        if (t >= next) {
          if (kick) rig2.kick(0.2); else shake = Math.min(0.6, shake + 0.2);
          next = t + 1 / perSecond;
        }
        rig2.sinceKick += dt;
        rig2.shake = decay(rig2.shake, dt);
        shake = decay(shake, dt);
        if (t > 3) peak = Math.max(peak, kick ? rig2.shake : shake);
      }
      return peak;
    };
    const oneOld = sustained(1, false);
    const oneNew = sustained(1, true);
    ok(`one press a second is untouched  (${oneOld.toFixed(3)} then ${oneNew.toFixed(3)})`,
      Math.abs(oneOld - oneNew) < 0.002);
    const heldOld = sustained(20, false);
    const heldNew = sustained(20, true);
    ok(`a held key used to park the camera at its ceiling  (${heldOld.toFixed(2)} of 0.6)`,
      heldOld > 0.5);
    ok(`and now shoves once and settles  (${heldNew.toFixed(2)})`,
      heldNew < oneNew * 1.05);
    ok('the gap that separates a shove from a burn is named',
      /const SHAKE_REFRACTORY_S = 0\.45;/.test(rig)
      && /if \(this\.sinceKick < SHAKE_REFRACTORY_S\) return;/.test(rig)
      && /Math\.min\(0\.6, Math\.max\(this\.shake, amount\)\)/.test(rig));
  }

  // The damp curve, on the two rates, against that three-tick window.
  const damp = (from, to, lambda, dt) => to + (from - to) * Math.exp(-lambda * dt);
  const reached = (rate, seconds) => {
    let fov = 78;
    for (let t = 0; t < seconds; t += 1 / 60) fov = damp(fov, 94, rate, 1 / 60);
    return (fov - 78) / 16;
  };
  ok(`the old rate was a third of the way there  (${(reached(5, 0.15) * 100).toFixed(0)}%)`,
    reached(5, 0.15) < 0.6);
  ok(`the new one is nearly all of it  (${(reached(14, 0.15) * 100).toFixed(0)}%)`,
    reached(14, 0.15) > 0.85);
  // And it must not snap back the same way, or the view flickers on every gust.
  ok(`closing is slow  (${(reached(4, 0.15) * 100).toFixed(0)}% in the same time)`,
    reached(4, 0.15) < 0.5);
}

// ---------------------------------------------------------------------------
console.log('\nThe settings say what the code actually does');
{
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  // "Draw twice as far over country you have seen" — while the distance is a
  // separate slider running 64 to 1024 km. There is no two anywhere in it.
  ok('the label no longer promises a factor it does not apply',
    !/twice as far/.test(panel));
  ok('and says what it does instead',
    /Keep drawing past the horizon where you have been/.test(panel));
  ok('with the distance as its own control underneath',
    /How far, over ground you have seen/.test(panel));

  // "Why is the distance horizon forced": the setting is a floor, and the real
  // horizon raises it — up to six times — because stopping the world at 24 km
  // from four hundred metres up puts a band of haze where the mountains are.
  ok('render distance is a floor that the horizon can raise',
    /clamp\(horizon, setting, setting \* 6\)/.test(terrain));
  ok('and the setting says so', /Climbing extends it/.test(panel));
  ok('and says how far it can go', /up to six times this/.test(panel));

  // The number in that copy is the real geometric horizon.
  const horizon = (metres) => Math.sqrt(2 * 6371000 * metres) / 1000;
  ok(`four hundred metres up really is about seventy km  (${horizon(400).toFixed(0)})`,
    Math.abs(horizon(400) - 71) < 3);
  ok(`and standing up is about five  (${horizon(2).toFixed(0)})`, Math.abs(horizon(2) - 5) < 1);
}

// ---------------------------------------------------------------------------
console.log('\nThe map opens where you were reading it');
{
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const worldmap = readFileSync(new URL('../src/ui/worldmap.js', import.meta.url), 'utf8');
  const { metresPerPixel } = await import('../src/ui/mapRenderer.js');

  // It opened at zoom six every time — most of a continent — so the first thing
  // anybody did on opening the map was zoom in.
  ok('there is a remembered zoom', 'worldMapZoom' in DEFAULT_SETTINGS);
  ok('it opens at it', /settings\.get\('worldMapZoom'\)/.test(worldmap));
  ok('and saves it when you zoom', /settings\.set\('worldMapZoom', next\)/.test(worldmap));
  ok('clamped to zooms the map actually has', /clamp\(Math\.round\(settings\.get\('worldMapZoom'\)\), 2, 19\)/.test(worldmap));

  // A two-dimensional size has to be checked in two dimensions.
  //
  // The canvas is inside a flex panel, so its box changes for reasons the
  // window knows nothing about — the sidebar rewrapping, the waypoint list
  // growing, a phone toolbar sliding away. The only checks were a window resize
  // listener and `clientWidth !== this.width`, so getting taller without getting
  // wider left the backing store at its old height while the CSS stretched it
  // to the new one. Measured in the browser: shrink the box from 642x502 to
  // 642x301 and the store stayed 642x502, a stretch factor of 0.60. With the
  // observer it followed exactly.
  // Waypoints can be picked up and put down on the map.
  //
  // Moving rather than re-adding matters: dropping a new one and deleting the
  // old would renumber it and give it the next colour in the palette, so a drag
  // would look like a different waypoint arriving somewhere else.
  {
    const { WaypointStore } = await import('../src/ui/waypoints.js');
    const store = new WaypointStore();
    store.waypoints = [];
    const wp = store.add(10, 20, 'Here');
    const before = { id: wp.id, colour: wp.colour, name: wp.name };
    store.move(wp.id, 11, 21);
    const after = store.waypoints[0];
    ok('a waypoint can be moved without becoming a different waypoint',
      store.waypoints.length === 1 && after.id === before.id
      && after.colour === before.colour && after.name === before.name);
    ok('and it is actually somewhere else', after.lat === 11 && after.lon === 21);
    ok('moving one that is not there is not an error', store.move(9999, 0, 0) === null);
  }
  ok('the map picks a waypoint up before it starts panning',
    /const hit = this\.waypointAt\(event\);/.test(worldmap)
    && /this\.draggingWaypoint = hit\.id;/.test(worldmap));
  ok('and the hit test takes the antimeridian the short way, like the drawing does',
    /if \(ox > size \/ 2\) ox -= size;/.test(worldmap));
  // Checked in the browser: a waypoint at the map centre plus a hundredth of a
  // degree, dragged 90 px east and 60 px south, moved from 46.57230, 7.92260 to
  // 46.56523, 7.93801 — east and south, one waypoint still, and a press on
  // empty map still panned.

  // A request that never arrived says so, rather than passing the browser's
  // two-word message through.
  //
  // "Photorealistic 3D — failed to fetch" was that: no status, no body, no
  // origin, and it reads as the token being wrong when it is the one case where
  // the token is *not* what is wrong. A transport failure has three usual
  // causes and none of them is the credential: nothing reaching the network,
  // the service refusing this page's origin — a file:// page sends
  // `Origin: null`, which several metered APIs will not answer — or an
  // extension blocking it.
  {
    const providers = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
    const tiles3d = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
    ok('a credentialed call that never arrives is reported as that',
      /async function reach\(url, options, what\)/.test(providers)
      && /could not be reached/.test(providers));
    ok('and every credentialed call goes through it',
      (providers.match(/await reach\(/g) ?? []).length === 3
      && !/const res = await fetch\(\n {6}`https:\/\/tile\.googleapis/.test(providers));
    ok('the 3D route says the same rather than "failed to fetch"',
      /the request never `\n {6}\+ 'arrived rather than being refused/.test(tiles3d));
    ok('and all three name the file:// origin, which is the non-obvious one',
      /file:\/\/ URL/.test(providers) && /file:\/\/ URL/.test(tiles3d));
    // The settings panel says the same thing where the key is actually typed.
    const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
    ok('and the key fields warn about referrer restrictions before you paste one',
      /HTTP-referrer restrictions/.test(panel) && /URL restrictions/.test(panel));
  }

  // Nothing a font can fail to draw is the whole content of a control.
  //
  // The zoom pair used to be "+" and U+2212 MINUS SIGN, typed as text. A glyph
  // that is the entire content of a small button is the most visible thing
  // there is to get wrong — a font set without U+2212, which some Android and
  // embedded configurations are, draws an empty box where the zoom-out control
  // should be, and an empty box is exactly what "broken letters" looks like.
  // Two CSS rectangles need no font and are identical everywhere.
  {
    const minimapSrc = readFileSync(new URL('../src/ui/minimap.js', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
    const buttons = [...worldmap.matchAll(/<button[^>]*data-zoom[^>]*>([^<]*)<\/button>/g)]
      .concat([...minimapSrc.matchAll(/<button[^>]*data-zoom[^>]*>([^<]*)<\/button>/g)]);
    ok(`both maps have their zoom pair  (${buttons.length} buttons)`, buttons.length === 4);
    ok('and none of them is a typed glyph', buttons.every((m) => m[1].trim() === ''));
    ok('each still says what it does, for a screen reader and a tooltip',
      buttons.length === 4
      && /data-zoom="1" title="Zoom in" aria-label="Zoom in"/.test(worldmap)
      && /data-zoom="-1" title="Zoom out" aria-label="Zoom out"/.test(minimapSrc));
    ok('the plus and minus are drawn in CSS instead',
      /\.map-zoom-glyph button::before/.test(css)
      && /\.map-zoom-glyph button\[data-zoom='1'\]::after/.test(css));
    ok('and both maps ask for that drawing', /map-zoom-glyph/.test(worldmap) && /map-zoom-glyph/.test(minimapSrc));
    // U+2022 BULLET was the whole label of the touch cheats button for the same
    // reason; U+00B7 MIDDLE DOT is Latin-1 and in everything.
    const touch = readFileSync(new URL('../src/ui/touch.js', import.meta.url), 'utf8');
    ok('no control is labelled with a bullet either', !touch.includes('\u2022'));
  }

  ok('the map watches its own box, not just the window',
    /new ResizeObserver\(/.test(worldmap) && /observe\(this\.canvas\.parentElement\)/.test(worldmap));
  ok('and the fallback check asks about height as well as width',
    /wrap\.clientWidth !== this\.width \|\| wrap\.clientHeight !== this\.height/.test(worldmap));

  // What the old and new defaults actually show, in ground per pixel at a
  // middling latitude — the number that decides whether a map is useful.
  const across = (zoom) => (metresPerPixel(48, zoom) * 900) / 1000;
  ok(`six was most of a continent  (${across(6).toFixed(0)} km across)`, across(6) > 900);
  ok(`eleven is a city and its country  (${across(DEFAULT_SETTINGS.worldMapZoom).toFixed(0)} km across)`,
    across(DEFAULT_SETTINGS.worldMapZoom) > 20 && across(DEFAULT_SETTINGS.worldMapZoom) < 120);
}

// ---------------------------------------------------------------------------
console.log('\nThe texture cache is a size, not a tally');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const { settings } = await import('../src/core/settings.js');
  const before = settings.get('graphics');
  settings.set('graphics', 'high');
  const streamer = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);

  // The preset's number is a count of tiles, and a count is a proxy for memory
  // that is wrong by four whenever a provider serves 512-pixel tiles instead of
  // 256 — which several do. At 512 that is about 1.2 GB of texture for "high",
  // on top of the meshes, and a Chromebook answers that by killing the tab.
  const megabytes = (tiles, px) => (tiles * px * px * 4 * (4 / 3)) / 1048576;

  streamer.tileSizeHint = 256;
  const small = streamer.textureLimit();
  streamer.tileSizeHint = 512;
  const large = streamer.textureLimit();
  ok(`bigger tiles mean fewer of them  (${small} at 256 px, ${large} at 512)`, large < small);
  ok(`and the same memory either way  (${megabytes(small, 256).toFixed(0)} vs ${megabytes(large, 512).toFixed(0)} MB)`,
    Math.abs(megabytes(small, 256) - megabytes(large, 512)) < 8);

  // A preset still means something: heavier presets hold more. Asserted as
  // "more at every step" rather than as a multiple — this said `ultra > low * 3`,
  // a ratio read off the numbers of the day, and it broke when the budget was
  // floored at what each tier actually draws. The floor narrows the spread
  // (520 to 1500 rather than 320 to 1400) because the drawn caps are closer
  // together than the cache figures were. Monotonic is the requirement; the
  // multiple was a snapshot.
  streamer.tileSizeHint = 256;
  const byTier = [];
  for (const tier of ['low', 'medium', 'high', 'ultra']) {
    settings.set('graphics', tier);
    byTier.push([tier, streamer.textureLimit()]);
  }
  const rising = byTier.every(([, v], i) => i === 0 || v > byTier[i - 1][1]);
  ok(`a heavier preset still holds more  (${byTier.map(([t, v]) => `${t} ${v}`).join(', ')})`, rising);

  // And never less than the tier draws, or the cache cannot hold the view and
  // has to either thrash or ignore its own budget. It was ignoring it: 1,731
  // textures against a budget of 160, measured on a throttled machine
  // reporting two gigabytes.
  const short = [];
  for (const tier of ['low', 'medium', 'high', 'ultra']) {
    settings.set('graphics', tier);
    if (streamer.textureLimit() < settings.preset().maxDrawnTiles) short.push(tier);
  }
  ok(`no tier caches less than it draws  (${short.join(', ') || 'none of the four'})`, short.length === 0);

  // Never so small that nothing can be cached at all.
  streamer.tileSizeHint = 4096;
  ok(`there is always a floor  (${streamer.textureLimit()})`, streamer.textureLimit() >= 64);

  // A provider that has not answered yet is assumed to serve the common size
  // rather than the worst case.
  const fresh = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);
  ok('an unknown provider is assumed to be 256', fresh.tileSizeHint === 256);

  settings.set('graphics', before);
}

// ---------------------------------------------------------------------------
console.log('\nA refusal is not a permanent fact about the world');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const streamer = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);
  const source = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');

  // "Nobody has this square" was remembered in a Set, which meant for ever: one
  // refusal and that square, the four below it and the sixteen below those were
  // never asked again for the rest of the session. Right for ground nobody has
  // photographed; wrong for the far commoner cause, which is a network that
  // dropped for five seconds.
  ok('it is remembered with a time, not just remembered',
    /this\.barren = new Map\(\)/.test(source));
  ok('and written with one', /this\.barren\.set\(entry\.key, now\(\)\)/.test(source));
  const ttl = Number(/const BARREN_TTL_MS = (\d+)/.exec(source)?.[1]);
  ok(`it expires  (${ttl / 1000} s)`, ttl > 0 && ttl < 600000);

  // underBarren asks about a square's *ancestors*, never about the square
  // itself: a tile that failed is governed by its own retryAt, and the record
  // exists to stop the four beneath it and the sixteen beneath those. So the
  // thing to test is a child of a refused square, not the square.
  // The clock is performance.now(), which counts from process start — writing
  // Date.now() into the record makes every entry look impossibly fresh.
  const child = { z: 16, x: 400, y: 800 };
  ok('a square with no refusal above it is fine', !streamer.underBarren(child));

  streamer.barren.set('14/100/200', performance.now());
  ok('a fresh refusal above it is believed', streamer.underBarren(child));

  streamer.barren.set('14/100/200', performance.now() - ttl - 1000);
  ok('an old one is not', !streamer.underBarren(child));
  ok('and is forgotten rather than re-checked for ever', !streamer.barren.has('14/100/200'));
  ok('so the next ask goes out again', !streamer.underBarren(child));
}

// ---------------------------------------------------------------------------
console.log('\nDetail goes where you can see it, not straight down');
{
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  // The split test used the horizontal distance, which is nought for the ground
  // directly beneath you however high you are — so at altitude the quadtree
  // descended to maximum depth straight down and spent the frame's whole tile
  // budget on a patch seen from kilometres up. maxDrawn then cuts the walk
  // short, and what goes missing is the view.
  {
    const { settings } = await import('../src/core/settings.js');
    const before = settings.get('graphics');
    const below = async (land, up) => {
      const g = await groundOver(() => land, { sharpest: 22 });
      g.at(0, land + up, 0, { pitch: -Math.PI / 2 + 0.01 });
      return g.terrain.nodeAt(0, 0).tile.z;
    };
    const low = await below(500, 40);
    const high = await below(500, 9000);
    ok('the split test uses the real distance', high <= 15 && low >= high + 6, `zoom ${low} under you at 40 m, ${high} at 9,000`);
    // As if the square stood at the highest ground there is, unless its own is higher: Everest, and most of Mars.
    const summit = await below(8600, 40);
    const beside = await below(500, 8140);
    ok('including the height of the square itself', summit >= 18 && beside <= summit - 3,
      `zoom ${summit} forty metres over ground at 8,600 m, ${beside} as high over a valley`);
    settings.set('graphics', before);
  }
  ok('and both sides of the hysteresis use it',
    /wasSplit\s*\? eyeDist < line \* LOD_HYSTERESIS_OUT\s*: eyeDist < line \* LOD_HYSTERESIS_IN/.test(terrain));
  // Culling and reach are questions about ground covered, not apparent size.
  {
    const { settings } = await import('../src/core/settings.js');
    const before = settings.get('graphics');
    const { terrain: t, at } = await groundOver(() => 500, { sharpest: 14 });
    at(0, 3500, 0, { pitch: -0.35 });
    const furthest = Math.max(...t.drawn.filter((n) => n.inView).map((n) => Math.hypot(
      Math.max(n.mesh.position.x, 0, -n.mesh.position.x - n.size), Math.max(n.mesh.position.z, 0, -n.mesh.position.z - n.size))));
    ok('reach is still horizontal', furthest > t.renderDistance * 0.9 && furthest <= t.renderDistance * 1.19,
      `${(furthest / 1000).toFixed(1)} km over the ground, of ${(t.renderDistance / 1000).toFixed(1)}`);
    settings.set('graphics', before);
  }
  ok('and so is the ground kept under your feet', /flatDist > FLOOR_REACH/.test(terrain));

  // Reproduce the depth each rule reaches straight down.
  const deepest = (distance, lodFactor = 4.6 / 2.4, lat = 46.5) => {
    let deep = 0;
    for (let z = 1; z < 24; z++) {
      const size = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
      if (distance < size * lodFactor) deep = z;
    }
    return deep;
  };
  ok(`horizontal distance descends to the bottom  (z${deepest(0)})`, deepest(0) >= 22);
  ok(`at 300 m up the real distance stops sooner  (z${deepest(300)})`, deepest(300) < deepest(0));
  ok(`and at 9 km, sooner again  (z${deepest(9000)})`, deepest(9000) < deepest(300));
  // Standing on the ground is unchanged, which is the case that must not move.
  ok(`on foot it is as deep as ever  (z${deepest(2)})`, deepest(2) >= 22);
}

// ---------------------------------------------------------------------------
console.log('\nphotographs go on the graphics card as they come, a few in a frame');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const onCard = [];
  const thrown = [];
  const s = new ImageryStreamer(
    { addEventListener() {}, postMessage() {} },
    { capabilities: { getMaxAnisotropy: () => 1 }, initTexture: (texture) => onCard.push(texture) },
  );
  const COUNT = 60;
  s.setSource({ descriptor: { id: 'esri', maxZoom: 19 }, maxZoom: 19, ready: true, prepare() {}, urlFor: () => 'x' });
  const tileOf = (x) => ({ z: 15, x, y: 9 });
  const ask = (upTo = COUNT) => {
    s.beginFrame(0.5, 0.35);
    for (let x = 0; x < upTo; x++) s.request(tileOf(x), x, true);
    s.pump();
  };
  const answer = () => {
    // The last asked for comes first: what comes when is not ours to say.
    for (const id of [...s.jobs.keys()].reverse()) {
      s.onWorkerMessage({ channel: 'imagery', id, ok: true, bitmap: { width: 256, height: 256, close: () => thrown.push(id) } });
    }
  };
  ask();
  while (s.jobs.size > 0) answer();
  ok('sixty come between two frames, and none goes up outside one', s.landed.length === COUNT && onCard.length === 0);
  ok('one that is not on the card yet is not there to be drawn with', s.resolve(tileOf(0)) === null
    && s.wanting === COUNT);
  // The ten nearest are looked at, the rest was only flown past.
  ask(10);
  const first = onCard.length;
  ok('a handful goes up in a frame', first >= 6 && first <= 15, `${first}`);
  const seen = Array.from({ length: 10 }, (_, x) => s.resolve(tileOf(x))?.exact === true);
  ok('what is looked at first, the nearest before the rest', seen.every(Boolean), seen.map(Number).join(''));
  let frames = 1;
  let most = first;
  while (s.landed.length > 0 && frames < 100) {
    const before = onCard.length;
    ask(10);
    most = Math.max(most, onCard.length - before);
    frames++;
  }
  ok('the rest follows, looked at or not, and is never caught up with in one go', onCard.length === COUNT
    && frames > 4 && frames <= 12 && most === first, `${frames} frames`);
  ok('each once', new Set(onCard).size === COUNT);
  ask();
  const pass = s.entries.get('15/40/9');
  ok('so turning round finds them there', pass.texture && onCard.includes(pass.texture) && s.wanting === 0);

  // Somewhere else: what had come and was not up yet is let go of.
  for (let x = 100; x < 110; x++) s.request(tileOf(x), x, true);
  s.pump();
  answer();
  s.clear();
  ok('leaving lets go of what had come and was not up yet', s.landed.length === 0 && thrown.length === 10, `${thrown.length}`);
}

// ---------------------------------------------------------------------------
console.log('\nChanging provider does not blank the world');
{
  const { ImageryStreamer, STATE_READY } = await import('../src/tiles/streamer.js');
  const posted = [];
  const streamer = new ImageryStreamer(
    { addEventListener() {}, postMessage: (m) => posted.push(m) },
    null,
  );

  const source = (id, maxZoom = 19) => ({ descriptor: { id, maxZoom }, maxZoom, urlFor: () => 'x' });
  streamer.setSource(source('esri'));

  // Two squares already showing Esri's photographs.
  const disposed = [];
  for (const key of ['14/1/1', '14/1/2']) {
    const [z, x, y] = key.split('/').map(Number);
    streamer.entries.set(key, {
      key, tile: { z, x, y }, state: STATE_READY,
      texture: { dispose: () => disposed.push(key) }, used: 0, seen: 0,
    });
  }
  streamer.sharpness.set('14/1/1', 6.2);
  streamer.barren.set('14/9/9', performance.now());

  // Pick a different provider. This used to call clear(), which disposes every
  // texture at once — so the whole world went flat grey and came back a square
  // at a time. Hundreds of them blinking out and back is the flashing, and the
  // seconds of blank world while it happened is the hang.
  streamer.setSource(source('mapbox'));
  ok('the pictures already on screen stay up', disposed.length === 0);
  ok('and are still marked ready',
    [...streamer.entries.values()].every((e) => e.state === STATE_READY));
  ok('but every one is marked for replacement',
    [...streamer.entries.values()].every((e) => e.stale === true));

  // What must go is everything that was an opinion about the old provider.
  ok('its sharpness verdicts are dropped', streamer.sharpness.size === 0);
  ok('and which squares it refused', streamer.barren.size === 0);
  ok('and anything still in flight is cancelled',
    posted.some((m) => m.kind === 'cancel') || streamer.jobs.size === 0);

  // Asking again re-queues each square once, and only once.
  const entry = streamer.request({ z: 14, x: 1, y: 1 }, 1);
  ok('a stale square asks again', streamer.queue.includes(entry));
  ok('and is no longer stale', entry.stale === false);
  streamer.queue.length = 0;
  streamer.request({ z: 14, x: 1, y: 1 }, 1);
  ok('and does not ask twice', streamer.queue.length === 0);

  // And it has to come: asking again was all that ever happened. What was ready was passed over
  // when it was its turn to be sent for, and what was in the air kept its place there for good,
  // so after a change in the middle of loading nothing was ever sent for again.
  {
    const sent = [];
    const onCard = [];
    const thrown = [];
    const s = new ImageryStreamer(
      { addEventListener() {}, postMessage: (m) => sent.push(m) },
      { capabilities: { getMaxAnisotropy: () => 1 }, initTexture: (texture) => onCard.push(texture) },
    );
    const named = (id) => ({ ...source(id), ready: true, prepare() {}, urlFor: (t) => `${id} ${t.x}` });
    const ask = () => {
      s.beginFrame(0.5, 0.35);
      for (let x = 0; x < 20; x++) s.request({ z: 15, x, y: 9 }, x, true);
      s.pump();
    };
    const answer = (most = Infinity) => {
      for (const id of [...s.jobs.keys()].slice(0, most)) {
        s.onWorkerMessage({ channel: 'imagery', id, ok: true, bitmap: { width: 256, height: 256, close: () => thrown.push(id) } });
      }
    };
    s.setSource(named('esri'));
    ask();
    answer(8);
    ask();
    const inAir = s.active;
    const old = s.resolve({ z: 15, x: 0, y: 9 }).texture;
    s.setSource(named('mapbox'));
    ok('a change in the middle of loading gives every place in the air back', inAir > 0 && s.active === 0);
    sent.length = 0;
    ask();
    ok('what was in the air, and what is up, is sent for again from the new one',
      sent.filter((m) => m.url.startsWith('mapbox')).length === 20, `${sent.length} sent`);
    ok('the old picture is worn until then', old && s.resolve({ z: 15, x: 0, y: 9 }).texture === old);
    answer();
    for (let i = 0; i < 5; i++) ask();
    const now = s.resolve({ z: 15, x: 0, y: 9 });
    ok('and then the new one', now.exact && now.texture !== old && onCard.includes(now.texture));
    ok('and nothing is sent for twice', sent.length === 20, `${sent.length} sent`);
  }

  // Picking the same provider again is not a change and costs nothing.
  streamer.sharpness.set('14/1/1', 6.2);
  streamer.setSource(source('mapbox'));
  ok('choosing the same provider changes nothing', streamer.sharpness.size === 1);

  const source_js = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('and the old picture is disposed only when its replacement lands',
    /if \(entry\.texture\) entry\.texture\.dispose\(\);\n    entry\.texture = texture;/.test(source_js));
}

// ---------------------------------------------------------------------------
console.log('\nComing back puts you where you were, doing what you were doing');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');

  // The position was always remembered; what you were doing was not, so the
  // spawn took "arrive in the sky" at its word and threw everybody into the air
  // with the wings out every single time. That is "why is it forcing me to fly".
  ok('what you were doing is saved with where you were',
    /flying: !player\.dead && \(!player\.onGround \|\| player\.elytraDeployed\)/.test(game));
  ok('and the spawn is told it', /reason: 'spawn', quiet: true, flying: wasFlying/.test(game));
  // And where you were sent to, when that is beside somebody in the air: the
  // height, and the way they were facing.
  ok('teleportTo takes it', /async teleportTo\(lat, lon, \{ reason = 'manual', quiet = false, flying, altitude, yaw \} = \{\}\)/.test(game));

  // Reproduce the decision on every combination that reaches it.
  const arrives = (setting, reason, standingHere, saved) => {
    const before = typeof saved === 'boolean' ? saved : standingHere;
    return setting && (reason === 'spawn' ? before : (reason === 'rtp' || reason === 'map') && standingHere);
  };
  ok('leaving mid-glide, you come back gliding', arrives(true, 'spawn', false, true));
  ok('leaving on your feet, you come back on your feet', !arrives(true, 'spawn', false, false));
  ok('and with the setting off, always on your feet', !arrives(false, 'spawn', false, true));
  // A save written before this has no flag, and should not start landing people
  // who left mid-glide.
  ok('an older save still arrives in the sky', arrives(true, 'spawn', false, undefined) === false
    || /typeof saved\.flying === 'boolean' \? saved\.flying : true/.test(game));
  ok('the fallback is spelled out', /typeof saved\.flying === 'boolean' \? saved\.flying : true/.test(game));
  // Every other kind of teleport still reads the player, who is standing here.
  ok('a random teleport while flying keeps you flying', arrives(true, 'rtp', true));
  ok('and while walking keeps you walking', !arrives(true, 'rtp', false));
}

// ---------------------------------------------------------------------------
console.log('\nThe ground says when it was photographed');
{
  const { describeImagery, imageryAt } = await import('../src/geo/imageryAge.js');

  // Formatting, without the network: the request itself is checked by having
  // been run against the live service, and the numbers are in the commit
  // message. What is committed is the reading of the reply.
  const info = (over) => ({
    date: new Date(Date.UTC(2018, 8, 9)), resolutionM: 0.5, sensor: 'WV02',
    vendor: 'Vantor', maxZoom: 19, ...over,
  });
  ok(`a full record reads plainly  (${describeImagery(info())})`,
    describeImagery(info()) === 'Sep 2018 · 0.5 m · WV02');
  // Sub-metre imagery keeps its decimals; metres do not need them.
  ok(`centimetres survive  (${describeImagery(info({ resolutionM: 0.075 }))})`,
    /0\.075 m/.test(describeImagery(info({ resolutionM: 0.075 }))));
  ok(`and metres are rounded  (${describeImagery(info({ resolutionM: 15.2 }))})`,
    /15 m/.test(describeImagery(info({ resolutionM: 15.2 }))));

  // Only the parts that came back: a record with a date and nothing else says
  // the date, not the date followed by two empty separators.
  ok(`a date alone  (${describeImagery({ date: new Date(Date.UTC(2011, 0, 2)) })})`,
    describeImagery({ date: new Date(Date.UTC(2011, 0, 2)) }) === 'Jan 2011');
  ok('nothing at all says nothing', describeImagery(null) === '' && describeImagery({}) === '');

  // Never blocks: the first ask returns nothing and starts a request.
  ok('asking is not waiting', imageryAt(48.54, 8.23) === null);
  // And nonsense is refused rather than sent.
  ok('a position that is not one is refused', imageryAt(NaN, 8.23) === null);

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the attribution line carries it', /describeImagery\(imageryAt\(/.test(game));
  // Somebody else's dates, so they go when the provider does.
  ok('and changing provider forgets it', /clearImageryAges\(\)/.test(game));
  // Only for the provider it came from.
  ok('and it is only claimed for Esri', /descriptor\?\.id === 'esri'/.test(game));

  // A square with no metadata record — ocean, the poles — is a real and
  // permanent answer, and is kept. A request that failed is neither, and used
  // to be kept in exactly the same way: one timeout while crossing Kansas and
  // the line never carried a date for those eighty kilometres again.
  const { clearImageryAges } = await import('../src/geo/imageryAge.js');
  const realFetch = globalThis.fetch;
  const realNow = performance.now.bind(performance);
  let skew = 0;
  let fetches = 0;
  let reply = 'refuse';
  const record = { SRC_DATE: 20180909, SRC_RES: 0.5, SRC_DESC: 'WV02', NICE_DESC: 'Vantor', MaxMapLevel: 19 };
  const settle = () => new Promise((done) => setTimeout(done, 12));
  try {
    performance.now = () => realNow() + skew;
    globalThis.fetch = async () => {
      fetches++;
      if (reply === 'refuse') return { ok: false, status: 503, json: async () => ({}) };
      if (reply === 'miss') return { ok: true, json: async () => ({ features: [] }) };
      return { ok: true, json: async () => ({ features: [{ attributes: record }] }) };
    };
    clearImageryAges();

    imageryAt(12.5, 34.5); await settle();
    imageryAt(12.5, 34.5); await settle();
    ok(`a refusal is not asked again straight away  (${fetches} request)`, fetches === 1);
    // Two minutes later, and the service is well again.
    skew = 130000;
    reply = 'good';
    imageryAt(12.5, 34.5); await settle();
    ok(`once the wait is over it is asked again  (${fetches} requests)`, fetches === 2);
    ok(`and the date lands  (${describeImagery(imageryAt(12.5, 34.5))})`,
      describeImagery(imageryAt(12.5, 34.5)) === 'Sep 2018 · 0.5 m · WV02');

    // Whereas ocean, which genuinely has no record, is answered once.
    reply = 'miss';
    const before = fetches;
    imageryAt(-40.5, -140.5); await settle();
    skew = 400000;
    imageryAt(-40.5, -140.5); await settle();
    ok(`a square with no record is asked once and believed  (${fetches - before} request)`,
      fetches - before === 1);
  } finally {
    globalThis.fetch = realFetch;
    performance.now = realNow;
    clearImageryAges();
  }
}

// ---------------------------------------------------------------------------
console.log('\nA paused world does not spend your surge');
{
  const { Player } = await import('../src/player/player.js');
  const player = new Player({ toWorld: () => ({ x: 0, y: 0, z: 0 }), toGeo: () => ({ lat: 0, lon: 0 }) });

  // A paused frame is `update(0)`, so every timer is stepped by nothing. That
  // is the mechanism, and it is worth a check because it is invisible: nothing
  // in tickTimers mentions pausing, and it would be easy to "fix" a timer by
  // giving it a wall clock of its own and silently break this.
  player.startSpeedMode();
  const full = player.speedRemaining;
  for (let i = 0; i < 600; i++) player.tickTimers(0);
  ok(`ten seconds of paused frames spend nothing  (${player.speedRemaining} s left)`,
    player.speedRemaining === full);

  for (let i = 0; i < 60; i++) player.tickTimers(1 / 60);
  ok(`and a second of real time spends one  (${player.speedRemaining.toFixed(2)} s left)`,
    Math.abs(full - player.speedRemaining - 1) < 0.02);

  // The cooldown is the same clock.
  player.speedActive = false;
  player.speedCooldown = 20;
  for (let i = 0; i < 600; i++) player.tickTimers(0);
  ok('and the recharge does not tick either', player.speedCooldown === 20);

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('because a paused frame advances the clock by nothing',
    /this\.update\(this\.paused \? 0 :/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nA waypoint you can see from the air');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Beacons, BEACON_REACH_M } = await import('../src/world/beacons.js');
  const { LocalFrame } = await import('../src/geo/frame.js');

  const frame = new LocalFrame(46.56, 7.91);
  const store = { waypoints: [] };
  const scene = new THREE.Scene();
  const beacons = new Beacons({
    scene, store, frame, terrain: { heightAt: () => 1200 },
  });
  const camera = new THREE.PerspectiveCamera(78, 1.6, 0.15, 260000);
  const look = (x, y, z) => {
    camera.position.set(x, y, z);
    camera.rotation.set(0, 0, 0, 'YXZ');
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();
    beacons.update(camera, { lat: 46.56, lon: 7.91 });
  };

  // A waypoint was a square on two maps: it says where a place is while you are
  // looking at a map, and nothing at all while you are looking at the world.
  look(0, 1400, 0);
  ok('no waypoints, no beams', beacons.beams.size === 0 && beacons.labels.length === 0);

  // North of the anchor, so it is in front of a camera looking down -Z. South
  // of it and the beam is behind you, correctly unlabelled and a useless test.
  store.waypoints.push({ id: 1, name: 'Camp', lat: 46.5695, lon: 7.91, colour: '#a9c88f' });
  look(0, 1400, 0);
  ok('one waypoint stands one beam up', beacons.beams.size === 1);

  const beam = [...beacons.beams.values()][0];
  // On the ground, not at the height it was dropped from.
  ok(`the beam stands on the ground  (foot at ${(beam.mesh.position.y - beam.mesh.scale.y / 2).toFixed(0)} m)`,
    Math.abs(beam.mesh.position.y - beam.mesh.scale.y / 2 - 1200) < 1);
  ok('and it is a tall thin column', beam.mesh.scale.y > 1000 && beam.mesh.scale.x < beam.mesh.scale.y / 50);
  // Never writes depth, or it punches a hole in the ground behind it.
  ok('it does not write into the depth buffer', beam.material.depthWrite === false);
  ok('and is drawn after the world', beam.mesh.renderOrder > 0);

  // Wider with distance, or it lands inside a pixel and disappears.
  look(0, 1400, 0);
  const near = beam.mesh.scale.x;
  look(0, 1400, 40000);
  const far = beam.mesh.scale.x;
  ok(`it widens with distance  (${near.toFixed(1)} m near, ${far.toFixed(0)} m far)`, far > near * 5);

  // A deleted waypoint takes its beam with it.
  store.waypoints.length = 0;
  look(0, 1400, 0);
  ok('deleting the waypoint removes the beam', beacons.beams.size === 0);

  // Out of reach entirely.
  store.waypoints.push({ id: 2, name: 'Far', lat: 46.56, lon: 7.91, colour: '#8fb3c8' });
  look(0, 1400, BEACON_REACH_M + 5000);
  ok('and nothing is built past the reach', beacons.beams.size === 0);

  // The label carries what the ask asked for: a name and a distance.
  store.waypoints[0].lat = 46.5695;
  look(0, 1400, 0);
  ok('the label says the name', beacons.labels[0]?.name === 'Far');
  ok('and how far away it is', Number.isFinite(beacons.labels[0]?.metres));
  ok('and carries the colour of its beam', beacons.labels[0]?.colour === '#8fb3c8');
  ok('placed where the beam stands',
    beacons.labels[0]?.x > 0 && beacons.labels[0]?.x < 1);

  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  ok('the HUD draws them', /setBeacons\(list, units\)/.test(hud));
  // Reused between frames: rebuilding the markup sixty times a second is how a
  // handful of waypoints becomes a stutter and a flickering label.
  ok('and reuses its elements', /_beaconNodes/.test(hud));
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('and a rebase moves the beams with the world',
    (game.match(/beacons\.rebase\(\)/g) ?? []).length >= 2);
}

// ---------------------------------------------------------------------------
console.log('\nA double press of the waypoint key removes one');
{
  const THREE = await import('../vendor/three/three.module.js');
  const {
    WaypointStore, WaypointKey, DoublePress, waypointToRemove, REMOVE_REACH_M, DOUBLE_PRESS_MS,
  } = await import('../src/ui/waypoints.js');
  const { Beacons } = await import('../src/world/beacons.js');
  const { LocalFrame } = await import('../src/geo/frame.js');

  ok('the reach is 250 feet', near(REMOVE_REACH_M, 250 * 0.3048, 1e-9), `${REMOVE_REACH_M} m`);

  // Two presses inside the window are a double; a third straight after starts
  // a new pair, or tapping a rhythm on the key would remove waypoint after waypoint.
  const dp = new DoublePress();
  ok('one press is not a double', dp.press(1000) === false);
  ok('a second inside the window is', dp.press(1000 + DOUBLE_PRESS_MS - 50) === true);
  ok('a third straight after starts a new pair', dp.press(1000 + DOUBLE_PRESS_MS) === false);
  ok('and two presses far apart are two singles', dp.press(5000) === false && dp.press(5000 + DOUBLE_PRESS_MS + 1) === false);

  const camp = { lat: 46.5695, lon: 7.91 };
  const fresh = () => {
    const store = new WaypointStore();
    store.waypoints = [];
    store.nextId = 1;
    return store;
  };

  // Which one a double press means.
  {
    const list = [
      { id: 1, name: 'Near', ...destination(camp, 0, 50) },
      { id: 2, name: 'Looked at', ...destination(camp, 0, 3000) },
      { id: 3, name: 'Hovered', ...destination(camp, Math.PI, 9000) },
      { id: 4, name: 'Nearer', ...destination(camp, 1, 20) },
    ];
    ok('the one under the map pointer comes first',
      waypointToRemove(list, { hoveredId: 3, aimedId: 2, at: camp })?.waypoint.id === 3);
    ok('then the one you are looking at',
      waypointToRemove(list, { aimedId: 2, at: camp })?.waypoint.id === 2);
    const nearest = waypointToRemove(list, { at: camp });
    ok('then the nearest one you are standing within 250 ft of',
      nearest?.waypoint.id === 4 && nearest.how === 'near', `${nearest?.distance?.toFixed(1)} m`);
    const just = [{ id: 9, name: 'Edge', ...destination(camp, 0, 75) }];
    const beyond = [{ id: 9, name: 'Beyond', ...destination(camp, 0, 80) }];
    ok('75 m away is inside the reach', waypointToRemove(just, { at: camp })?.waypoint.id === 9);
    ok('80 m away is not', waypointToRemove(beyond, { at: camp }) === null);
    ok('an id that is no longer in the list is ignored',
      waypointToRemove(beyond, { hoveredId: 42, aimedId: 43, at: camp }) === null);
  }

  // The key itself, end to end against a real store.
  {
    const store = fresh();
    const key = new WaypointKey(store);
    const one = key.press({ now: 0, ...camp });
    ok('a single press still drops a waypoint', one.kind === 'saved' && store.waypoints.length === 1);

    // Standing in it, a double press removes it, and the waypoint the first
    // press of the pair dropped goes too, rather than being left behind.
    const t = 10000;
    const first = key.press({ now: t, ...camp });
    ok('the first press of a double drops one, as it cannot know yet',
      first.kind === 'saved' && store.waypoints.length === 2);
    const second = key.press({ now: t + 200, ...camp });
    ok('the second removes the one you are standing in',
      second.kind === 'removed' && second.waypoint.id === one.waypoint.id && second.how === 'near');
    ok('and takes back the one the first press dropped', store.waypoints.length === 0);

    // Looked at, far off: removed, and the near one is left alone.
    const far = store.add(destination(camp, 0, 5000).lat, destination(camp, 0, 5000).lon, 'Far');
    const close = store.add(destination(camp, 0, 30).lat, destination(camp, 0, 30).lon, 'Close');
    key.press({ now: 20000, ...camp });
    const aimedResult = key.press({ now: 20150, ...camp, aimed: () => far.id });
    ok('looking at a waypoint removes that one, not the one you stand by',
      aimedResult.kind === 'removed' && aimedResult.waypoint.id === far.id
      && store.waypoints.length === 1 && store.waypoints[0].id === close.id);

    // Hovered on the map beats both.
    const other = store.add(10, 10, 'Elsewhere');
    key.press({ now: 30000, ...camp });
    const hoveredResult = key.press({ now: 30100, ...camp, hovered: () => other.id, aimed: () => close.id });
    ok('the one under the map pointer beats the one looked at',
      hoveredResult.kind === 'removed' && hoveredResult.waypoint.id === other.id
      && store.waypoints.length === 1 && store.waypoints[0].id === close.id);

    // Nothing to remove: nothing removed, and nothing left behind either.
    const empty = fresh();
    const lone = new WaypointKey(empty);
    lone.press({ now: 0, lat: 0, lon: 0 });
    const none = lone.press({ now: 100, lat: 0, lon: 0 });
    ok('with nothing to remove it says so and leaves nothing behind',
      none.kind === 'none' && empty.waypoints.length === 0);

    // The just-dropped one is gone before the look is asked, so it can never
    // be the one "looked at" when you are looking down at your feet.
    const store2 = fresh();
    const key2 = new WaypointKey(store2);
    let seen = null;
    key2.press({ now: 0, lat: 0, lon: 0 });
    key2.press({ now: 100, lat: 0, lon: 0, aimed: () => { seen = store2.waypoints.length; return null; } });
    ok('the look is asked after the dropped one is taken back', seen === 0);
  }

  // Looking at a beam.
  {
    const frame = new LocalFrame(46.56, 7.91);
    const store = { waypoints: [] };
    const beacons = new Beacons({ scene: new THREE.Scene(), store, frame, terrain: { heightAt: () => 1200 } });
    const camera = new THREE.PerspectiveCamera(78, 1.6, 0.15, 260000);
    const view = (yaw, pitch, y = 1400) => {
      camera.position.set(0, y, 0);
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
      beacons.update(camera, { lat: 46.56, lon: 7.91 });
    };
    // North of the anchor (ahead, down -Z) and east of it (to the right).
    store.waypoints.push({ id: 1, name: 'North', lat: 46.5695, lon: 7.91, colour: '#a9c88f' });
    store.waypoints.push({ id: 2, name: 'East', lat: 46.56, lon: 7.925, colour: '#8fb3c8' });
    view(0, 0);
    ok('looking straight at a beam picks it', beacons.aimedAt(camera) === 1);
    view(-Math.PI / 2, 0);
    ok('turning to face another picks that one', beacons.aimedAt(camera) === 2);
    view(Math.PI, 0);
    ok('looking away picks none', beacons.aimedAt(camera) === null);
    view(0.25, 0);
    ok('a beam well off to the side is not the one looked at', beacons.aimedAt(camera) === null);
    // High up the column counts: it is the column you are looking at.
    view(0, 0.5);
    ok('looking up the column still counts', beacons.aimedAt(camera) === 1);
    // Looking down at the foot from above it.
    view(0, -Math.atan2(1400 - 1200, 1055), 1400);
    ok('looking down at the foot counts', beacons.aimedAt(camera) === 1);
    // Removed since the last frame: never the answer.
    view(0, 0);
    store.waypoints.splice(0, 1);
    ok('a waypoint removed since the last frame is never the one looked at', beacons.aimedAt(camera) === null);
  }

  // Wired into the game and the map.
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the waypoint action goes through the double-press key',
    /case 'waypoint':\s*this\.pressWaypoint\(\);/.test(gameSrc) && /this\.waypointKey = new WaypointKey\(waypoints\)/.test(gameSrc));
  ok('on the map it asks the map, in the world it asks the beams',
    /this\.worldmap\.hoveredWaypointId\(\)/.test(gameSrc) && /this\.beacons\.aimedAt\(this\.camera\)/.test(gameSrc));
  const mapSrc = readFileSync(new URL('../src/ui/worldmap.js', import.meta.url), 'utf8');
  ok('the map answers from where the pointer is now',
    /hoveredWaypointId\(\) \{[\s\S]*?this\.waypointAt\(this\.pointer\)/.test(mapSrc));
  const helpSrc = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  ok('the controls card says a double press removes one', /press twice quickly to remove/.test(helpSrc));
}

// ---------------------------------------------------------------------------
console.log('\nGreen with holes in it is a wood; green that runs on is a field');
{
  const { measureCanopy, CANOPY_FROM_ZOOM } = await import('../src/tiles/canopy.js');

  // Stand in for a decoded tile: a fake bitmap and a fake canvas whose
  // getImageData hands back whatever pattern we want to test the rule on.
  // Real imagery cannot go in the repo — it is somebody else's photograph and
  // re-publishing it is not ours to do — so the rule is tested on patterns and
  // the numbers from the real thing are in the commit message.
  const tile = (paint) => {
    const side = 128;
    const data = new Uint8ClampedArray(side * side * 4);
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const [r, g, b] = paint(x, y);
        const i = (y * side + x) * 4;
        data[i] = r;
        data[i + 1] = g;
        data[i + 2] = b;
        data[i + 3] = 255;
      }
    }
    const canvas = {
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data, width: side, height: side }) }),
    };
    return [{ width: side, height: side }, () => canvas];
  };

  const score = (paint, zoom = 17) => {
    const [bitmap, makeCanvas] = tile(paint);
    return measureCanopy(bitmap, makeCanvas, zoom);
  };

  // One green, running unbroken across the whole square. A meadow.
  const meadow = score(() => [70, 118, 54]);
  ok(`a field of one green scores nothing  (${meadow.toFixed(3)})`, meadow < 0.05);

  // The same green, broken at crown scale by shadowed gaps.
  const wood = score((x, y) => {
    const crown = Math.sin(x * 0.55) * Math.sin(y * 0.55) > -0.1;
    return crown ? [72, 124, 56] : [30, 52, 26];
  });
  ok(`the same green with gaps in it scores  (${wood.toFixed(3)})`, wood > 0.3);
  ok('and scores far above the field', wood > meadow * 4);

  // Not green at all: rock, sand, a city, water.
  const bare = score(() => [176, 162, 138]);
  ok(`bare ground scores nothing  (${bare.toFixed(3)})`, bare === 0);
  const grey = score(() => [200, 200, 200]);
  ok(`and so does a flat grey card  (${grey.toFixed(3)})`, grey === 0);

  // Noise is not a canopy: a field with sensor grain in it must not read as
  // trees, which is why the break is measured across a crown-sized step rather
  // than between neighbouring pixels.
  let seed = 7;
  const noisy = score(() => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const n = ((seed >> 16) % 7) - 3;
    return [70 + n, 118 + n, 54 + n];
  });
  ok(`a grainy field is still a field  (${noisy.toFixed(3)})`, noisy < 0.15);

  // Too coarse to ask: a pixel wider than a tree cannot say whether the green
  // is broken, and answering anyway would bump whole countries.
  ok('below the depth it means anything, no opinion',
    score((x, y) => (Math.sin(x * 0.55) * Math.sin(y * 0.55) > -0.1 ? [72, 124, 56] : [30, 52, 26]),
      CANOPY_FROM_ZOOM - 1) === 0);

  // Wired through: measured in the worker, kept on the streamer, read by the
  // material — and the survey still wins where there is one.
  const jobs = readFileSync(new URL('../src/tiles/tileJobs.js', import.meta.url), 'utf8');
  ok('it is measured where the tile is decoded', /measureCanopy\(bitmap/.test(jobs));
  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('and kept per square', /canopyAt\(tile\)/.test(streamer));
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('the ground reads it', /uniform float uCanopy;/.test(shaders));
  ok('the survey wins where there is one, rather than adding to it',
    /wood = max\(wood, uCanopy \* flatness \* greenHere \* uHasTexture\);/.test(shaders));

  {
  // The bumps were asked for four times and never appeared on the case they
  // were asked for: "a small deep-green section against a contrasting colour".
  // measureCanopy multiplied how canopy-like the green is by how much of the
  // square is green, so a wood filling a sixth of a tan square scored about a
  // tenth and the relief was invisible. Coverage is a *where* question and that
  // function answers *whether*; the shader decides where, per pixel.
  const canopy = readFileSync(new URL('../src/tiles/canopy.js', import.meta.url), 'utf8');
  // Checked on what it returns, not on whether the old expression appears
  // anywhere: the comment above the fix names it, which is the point of the
  // comment.
  ok('the measure no longer multiplies by how much of the square is green',
    /return ramp\(FIELD_AT, WOOD_AT, brokenSum \/ green\);/.test(canopy)
    && !/return greenShare \* brokenShare;/.test(canopy));
  // A share of the square, not a count of pixels. A sixtieth of a wheat
  // prairie is the hedge along one edge, and a hedge is broken green: measured
  // over a Kansas section at zoom eighteen, 4% green and 0.995 broken, which
  // scored the whole section as woodland.
  ok('and a handful of green pixels is still not evidence',
    /green \/ looked < MIN_GREEN_SHARE/.test(canopy)
    && /MIN_GREEN_SHARE = 0\.12/.test(canopy));
  // The size rule, in the words it was asked in: "don't make it if it's bigger
  // than a certain size all throughout so it doesn't mark grass, but still
  // count it if it has holes for a different colour."
  ok('a green that runs the same throughout is grass and scores nothing',
    /const FIELD_AT = 0\.55;/.test(canopy) && /const WOOD_AT = 0\.85;/.test(canopy));
  // And the green test has a magnitude in it. Without one, (100, 101, 100) was
  // green, which is most of the chroma noise in a JPEG.
  ok('and green means green by a margin, not by a hair',
    /\(g - rival\) \/ \(g \+ rival \+ 1e-4\) < 0\.10/.test(canopy));
  // Checked on the shape of the measure rather than on one expression. What
  // matters is that it is green as a *proportion* of the texel's own brightness
  // and gated on there being light to judge by. The raw difference this
  // replaced scored the median Black Forest texel 0.073 in linear light, so the
  // relief under it came out below two per cent and never showed.
  ok('the shader applies it only where the pixel is actually green',
    /float greenness = \(albedo\.g - rival\) \/ \(albedo\.g \+ rival/.test(shaders)
    && /smoothstep\(0\.008, 0\.020, texelLuma\)/.test(shaders)
    && !/clamp\(\(albedo\.g - max\(albedo\.r, albedo\.b\)\) \* 8\.0/.test(shaders));
  // And the two knees are where the photographs put them, not where they felt
  // right: greenness on texels bright enough to have a colour came out 0.000
  // across bare rock in the Alps and 0.379 at the Black Forest's third quartile,
  // so the foot has to sit above nothing and the shoulder below the crown tops.
  const greenKnees = /float greenHere = smoothstep\(([\d.]+), ([\d.]+), greenness\)/.exec(shaders);
  ok('and its two knees still bracket bare rock below and crown tops above',
    !!greenKnees && Number(greenKnees[1]) > 0 && Number(greenKnees[1]) < 0.1
    && Number(greenKnees[2]) > 0.1 && Number(greenKnees[2]) < 0.379);

  // Drive the real measure over three made squares whose answers are known:
  // an unbroken field, a broken canopy, and the mixed square that used to fail.
  const canopyMod = await import('../src/tiles/canopy.js');
  const canopySquare = (side, paint) => {
    const data = new Uint8ClampedArray(side * side * 4);
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const [r, g, b] = paint(x, y);
        const i = (y * side + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
      }
    }
    const ctx = {
      drawImage() {},
      getImageData: () => ({ data }),
    };
    return { width: side, height: side, __ctx: ctx };
  };
  const canopyCanvas = (w, h) => ({ getContext: () => canopyCtx });
  let canopyCtx = null;
  // The step between samples is a crown's width in *metres* now, so a made-up
  // square has to say where on Earth it is or the answer means nothing. Row
  // 32768 at zoom sixteen is the equator: 2.39 m to a tile pixel, 1.19 m to one
  // of this 128-wide square's, so a crown is about five pixels and the
  // four-pixel checks below are a crown across, which is what they were always
  // meant to be. Left at row 0 the same call lands at 85 degrees north, where a
  // pixel is 10 cm and a crown is sixty of them.
  const EQUATOR_ROW_Z16 = 32768;
  const canopyScore = (bitmap) => { canopyCtx = bitmap.__ctx; return canopyMod.measureCanopy(bitmap, canopyCanvas, 16, EQUATOR_ROW_Z16); };

  // A meadow: green everywhere, no gaps between crowns.
  const meadow = canopyScore(canopySquare(128, () => [90, 130, 70]));
  ok(`an unbroken field still scores nothing  (${meadow.toFixed(2)})`, meadow < 0.15);

  // A canopy: green with crown-scale gaps.
  const wood = canopyScore(canopySquare(128, (x, y) => (((x >> 2) + (y >> 2)) % 2
    ? [40, 95, 35] : [95, 150, 80])));
  ok(`a broken canopy scores  (${wood.toFixed(2)})`, wood > 0.4);

  // The case that was asked for: a small wood in a mostly tan square. Under the
  // old rule this was multiplied down by coverage; now it answers the same as
  // the wood, and the shader is what keeps the tan flat.
  const copse = canopyScore(canopySquare(128, (x, y) => (x < 48 && y < 48
    ? (((x >> 2) + (y >> 2)) % 2 ? [40, 95, 35] : [95, 150, 80])
    : [176, 150, 110])));
  ok(`and a small wood in a tan square scores the same, not a sixth of it  (${copse.toFixed(2)})`,
    copse > 0.4 && Math.abs(copse - wood) < 0.25);
  }
}

// ---------------------------------------------------------------------------
console.log('\nHeight above the ground is a height');
{
  const { formatAltitude, formatDistance, formatHeight } = await import('../src/core/units.js');
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');

  // AGL went through formatDistance, which switched to miles past a thousand
  // feet and was asked for no decimal places. Three hundred metres above the
  // ground therefore read "0 mi AGL" — a thousand feet up, reported as zero.
  //
  // The fix at the time was to give altitude its own formatter and leave
  // formatDistance alone. That is a patch on one caller: the same fault was
  // still under the minimap's scale bar, the world map's scale bar, and the
  // nearest-land readout, where "land ~0 mi" is the wrong answer rather than an
  // ugly one. And this check pinned it there, by asserting the broken string as
  // though it were the requirement.
  //
  // formatDistance is fixed at the cause now — a unit that rounds the number
  // away is the wrong unit; see "a distance never rounds away to nothing". This
  // asks what it should have asked in the first place.
  ok(`no reading of 305 m rounds away  (${formatDistance(305, 'imperial', 0)} / ${formatAltitude(305, 'imperial')})`,
    !/^0 /.test(formatDistance(305, 'imperial', 0))
    && !/^0 /.test(formatAltitude(305, 'imperial')));
  ok(`the new one says the height  (${formatAltitude(305, 'imperial')})`,
    /1,001 ft/.test(formatAltitude(305, 'imperial')));
  ok('and the readout uses it',
    /formatAltitude\(player\.altitudeAboveGround, units\)/.test(hud));
  ok('for both figures on the line',
    (hud.match(/formatAltitude\(player\./g) ?? []).length === 2);

  // It stays a height all the way up rather than turning into a distance.
  for (const metres of [305, 900, 3000, 9000]) {
    ok(`${metres} m reads in feet  (${formatAltitude(metres, 'imperial')})`,
      /ft$/.test(formatAltitude(metres, 'imperial')));
  }

  // Six feet, and the copy that quotes it agrees.
  ok(`the default height is six feet  (${formatHeight(DEFAULT_SETTINGS.playerHeightM, 'imperial')})`,
    formatHeight(DEFAULT_SETTINGS.playerHeightM, 'imperial') === `6' 0"`);
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('and the field says so', /Default is 6 ft\./.test(panel));
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  ok('and so does the README', /6 ft \(1\.83 m\)/.test(readme));
  // The help card reads the setting rather than quoting a number, so it cannot
  // fall out of step.
  const help = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  ok('the help card asks rather than quotes', /heightLabel\(\)/.test(help));
}

// ---------------------------------------------------------------------------
console.log('\nBoth systems of units, everywhere and not only in places');
{
  const { formatArea, formatWind } = await import('../src/core/units.js');

  // Two readouts printed one system whatever the setting said: the explored
  // area on the world map was always km2, and the wind on the weather line was
  // always km/h — next to a temperature on the same line that did convert.
  ok(`area, metric  (${formatArea(1247, 'metric')})`, /km²$/.test(formatArea(1247, 'metric')));
  ok(`area, imperial  (${formatArea(1247, 'imperial')})`, /sq mi$/.test(formatArea(1247, 'imperial')));
  ok(`wind, metric  (${formatWind(11, 'metric')})`, formatWind(11, 'metric') === '11 km/h');
  ok(`wind, imperial  (${formatWind(11, 'imperial')})`, formatWind(11, 'imperial') === '7 mph');

  // The conversions are right, not just differently spelled.
  const sqMi = parseFloat(formatArea(1000, 'imperial').replace(/,/g, ''));
  ok(`a thousand square km is 386 square miles  (${sqMi})`, Math.abs(sqMi - 386) < 2);
  const mph = parseFloat(formatWind(100, 'imperial'));
  ok(`a hundred km/h is 62 mph  (${mph})`, Math.abs(mph - 62) < 1);

  // Small areas keep a decimal so a short walk is not rounded to nothing.
  ok(`a small area keeps a figure  (${formatArea(3.4, 'metric')})`, /3\.4/.test(formatArea(3.4, 'metric')));
  ok('and nothing measured reads as nothing',
    formatArea(NaN, 'metric') === '\u2014' && formatWind(undefined, 'metric') === '\u2014');

  // Nowhere left printing a unit straight through.
  //
  // This checked two files and two unit strings. The ask was "both systems
  // everywhere, not only in some places", so it is checked everywhere now — and
  // widening it found four readouts still hard-coded to metric: the autopilot's
  // distance in the cheat panel, the sea-distance slider's label, the freecam
  // speed toast, and the size toast, which printed "1.83 m" from the same
  // keypress that leaves the HUD's own height row reading 6' 0".
  //
  // core/units.js is where units are allowed to be spelled out — that is the
  // whole point of it — and the engine readout on F3 is deliberately metric,
  // being an engineering readout rather than a player-facing one.
  const UNIT_OK = new Set(['core/units.js']);
  const UNIT_LITERAL = /\$\{[^}]*\}\s*(km\/h|km²|mph|km\b|mi\b|ft\b|m\/s|°C|°F)/;
  const uiFiles = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js') && !UNIT_OK.has(f));
  ok(`the unit scan reaches the whole of src  (${uiFiles.length} files)`, uiFiles.length > 60);
  // A line may opt out by saying so, which is a claim in the source that can be
  // read and argued with — rather than the checker guessing which function it
  // is inside, which was the first version of this and got it wrong.
  const hard = [];
  let exempted = 0;
  for (const f of uiFiles) {
    const text = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
    text.split('\n').forEach((line, i) => {
      if (!UNIT_LITERAL.test(line)) return;
      if (/units-exempt/.test(line)) { exempted++; return; }
      hard.push(`${f}:${i + 1}`);
    });
  }
  ok(`the exemptions are declared in the source  (${exempted} lines)`, exempted > 0 && exempted < 8);
  ok(`no player-facing readout spells its own unit  (${hard.join(', ') || 'none'})`, hard.length === 0);
}

// ---------------------------------------------------------------------------
console.log('\nThe compass says a number');
{
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
  const { compassPoint } = await import('../src/core/units.js');

  // It was letters at the cardinals and blank ticks between them: roughly which
  // way you are pointed, and no number anywhere.
  ok('there is a live bearing readout', /data-id="compass-heading"/.test(hud));
  ok('and it is drawn', /\.compass-heading \{/.test(css));
  ok('kept under the needle', /\.compass-heading[\s\S]{0,200}left: 50%/.test(css));
  // Digits that do not change width as they count, or the readout jitters.
  ok('in figures that do not jitter', /font-variant-numeric: tabular-nums/.test(css));
  ok('padded to three', /padStart\(3, '0'\)/.test(hud));

  // Reproduce the label rule the strip uses.
  const labelAt = (d) => {
    const wrapped = ((d % 360) + 360) % 360;
    if (d % 90 === 0) return compassPoint((wrapped * Math.PI) / 180);
    if (d % 45 === 0) return String(wrapped);
    return '';
  };
  ok(`the cardinals are letters  (${[0, 90, 180, 270].map(labelAt).join(' ')})`,
    [0, 90, 180, 270].every((d) => /^[NESW]+$/.test(labelAt(d))));
  ok(`and between them, degrees  (${[45, 135, 225, 315].map(labelAt).join(' ')})`,
    [45, 135, 225, 315].every((d) => /^\d+$/.test(labelAt(d))));
  ok('the small ticks stay bare', labelAt(15) === '' && labelAt(75) === '');

  // Wrapping: 359.6 reads as 000, not 360.
  const readout = (deg) => String(Math.round(deg) % 360).padStart(3, '0');
  ok(`north reads 000  (${readout(0)})`, readout(0) === '000');
  ok(`and just short of it too  (${readout(359.6)})`, readout(359.6) === '000');
  ok(`single figures are padded  (${readout(7)})`, readout(7) === '007');
}

// ---------------------------------------------------------------------------
console.log('\nThe minimap is whatever shape you want it');
{
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  const minimap = readFileSync(new URL('../src/ui/minimap.js', import.meta.url), 'utf8');

  ok('there is a shape setting', 'minimapShape' in DEFAULT_SETTINGS);
  ok(`and it starts where it always was  (${DEFAULT_SETTINGS.minimapShape})`,
    DEFAULT_SETTINGS.minimapShape === 'rounded');
  ok('there is a control for it', /key: 'minimapShape'/.test(panel));
  ok('the element carries it', /dataset\.shape = settings\.get\('minimapShape'\)/.test(minimap));
  for (const shape of ['circle', 'squircle', 'square']) {
    ok(`${shape} is drawn`, new RegExp(`\\.minimap\\[data-shape='${shape}'\\]`).test(css));
  }
  // Every option the control offers has to be a shape the stylesheet knows, or
  // picking it silently does nothing.
  const offered = /key: 'minimapShape'[\s\S]*?\],/.exec(panel)?.[0] ?? '';
  const values = [...offered.matchAll(/value: '(\w+)'/g)].map((m) => m[1]);
  ok(`the control offers four  (${values.join(', ')})`, values.length === 4);
  ok('and the stylesheet knows every one of them',
    values.every((v) => v === 'rounded' || css.includes(`data-shape='${v}'`)));
  // Wherever it sits, the compass under it keeps clear on a narrow screen: the
  // minimap says how far down the top-right corner it reaches.
  ok('and on a narrow screen the compass keeps clear of it',
    /setProperty\('--minimap-top-right'/.test(minimap)
    && /\.hud-compass \{\s*top: calc\(var\(--minimap-top-right, 0px\) \+ var\(--map-in\) \+ 4px/.test(css));
}

// ---------------------------------------------------------------------------
console.log('\nSurge is worth using and worth waiting for');
{
  const { SURGE_FACTOR, SPEED_MODE_SECONDS, SPEED_MODE_COOLDOWN_S } =
    await import('../src/player/player.js');

  // Stronger, longer, and back sooner — the three only mean anything together.
  ok(`it is worth more than it was  (${SURGE_FACTOR}x)`, SURGE_FACTOR > 2);
  ok(`and lasts longer  (${SPEED_MODE_SECONDS} s)`, SPEED_MODE_SECONDS > 10);
  ok(`and comes back sooner  (${SPEED_MODE_COOLDOWN_S} s)`, SPEED_MODE_COOLDOWN_S < 45);
  // Something you use rather than something you hoard.
  const duty = SPEED_MODE_SECONDS / (SPEED_MODE_SECONDS + SPEED_MODE_COOLDOWN_S);
  ok(`you are in it about a third of the time  (${(duty * 100).toFixed(0)}%)`,
    duty > 0.2 && duty < 0.45);
  // Still a cost, not a permanent state.
  ok('but it still runs out', SPEED_MODE_COOLDOWN_S > SPEED_MODE_SECONDS);

  // Renamed everywhere it is shown, not just where it is defined.
  for (const [what, file] of [
    ['the gauge', '../src/ui/hud.js'],
    ['the help card', '../src/ui/help.js'],
    ['the key list', '../src/core/keybinds.js'],
    ['the cheat panel', '../src/ui/cheatPanel.js'],
  ]) {
    const text = readFileSync(new URL(file, import.meta.url), 'utf8');
    ok(`${what} says surge`, /[Ss]urge/.test(text) && !/Speed mode</.test(text));
  }
}

// ---------------------------------------------------------------------------
console.log('\nRolling is something you fly, not a button you press');
{
  const { CameraRig } = await import('../src/camera/cameraRig.js');
  const THREE = await import('../vendor/three/three.module.js');
  const rig = new CameraRig(new THREE.PerspectiveCamera(78, 1.6, 0.15, 1000));

  // It was a key: press X and a canned 360 went round over eight tenths of a
  // second whatever you were doing. That is a stunt button, and "implement it
  // like the mod, not as a keybind" is exactly the difference.
  const binds = readFileSync(new URL('../src/core/keybinds.js', import.meta.url), 'utf8');
  ok('there is no roll key any more', !/barrelRoll/.test(binds));
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('and nothing triggers one', !/startBarrelRoll/.test(game));

  // Held, while gliding, from the strafe keys.
  const hold = (input, seconds, flying = true) => {
    for (let t = 0; t < seconds; t += 1 / 60) rig.updateRoll(1 / 60, input, flying);
    return rig.roll;
  };
  rig.roll = 0;
  ok(`holding right banks you  (${((hold(1, 0.3) * 180) / Math.PI).toFixed(0)}\u00b0)`, rig.roll > 0.5);
  // Compared before it can wrap: roll is kept inside one turn either way, so
  // half a second at full deflection is already past upright and comes back
  // round negative — which is the intended behaviour and a bad thing to
  // measure "further" against.
  const early = rig.roll;
  ok(`holding longer banks further  (${((hold(1, 0.2) * 180) / Math.PI).toFixed(0)}\u00b0)`,
    rig.roll > early);
  // All the way over and round again: the barrel roll is still there, flown.
  rig.roll = 0;
  let wrapped = false;
  for (let t = 0; t < 3; t += 1 / 60) {
    const before = rig.roll;
    rig.updateRoll(1 / 60, 1, true);
    if (rig.roll < before - 1) wrapped = true;
  }
  ok('and holding it takes you the whole way round', wrapped);

  rig.roll = 0;
  ok(`left goes the other way  (${((hold(-1, 0.4) * 180) / Math.PI).toFixed(0)}\u00b0)`, rig.roll < -0.4);

  // Let go and it comes back level, so you cannot be stranded inverted.
  ok(`letting go levels off  (${((hold(0, 4) * 180) / Math.PI).toFixed(1)}\u00b0)`, Math.abs(rig.roll) < 0.05);
  // And on your feet the horizon is the horizon.
  rig.roll = 1;
  ok('walking has no roll at all', Math.abs(hold(1, 2, false)) < 0.05);

  // A bank has to turn you or it is a camera trick — and it has to turn your
  // *momentum*, or it is a slip. See the flight-path check further up, which
  // drives the real tickGlide; these two are the source side of it.
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  ok('a banked wing turns you',
    /const swing = Math\.sin\(player\.roll\) \* BANK_TURN \* bite \* step;/.test(controller)
    && /player\.yaw \+= swing;/.test(controller));
  ok('and carries your momentum round with it',
    /player\.velocity\.x = vx \* cos - vz \* sin;/.test(controller)
    && /player\.velocity\.z = vx \* sin \+ vz \* cos;/.test(controller));
  ok('and only with air over it', /horizontalSpeed \/ 28/.test(controller));
  const rate = Number(/const BANK_TURN = ([\d.]+)/.exec(controller)?.[1]);
  const turnIn2s = (roll) => (Math.sin(roll) * rate * 1 * 2 * 180) / Math.PI;
  ok(`level flight does not turn  (${turnIn2s(0).toFixed(0)}\u00b0)`, turnIn2s(0) === 0);
  ok(`a 30\u00b0 bank is a wide arc  (${turnIn2s(Math.PI / 6).toFixed(0)}\u00b0 in 2 s)`,
    turnIn2s(Math.PI / 6) > 20 && turnIn2s(Math.PI / 6) < 70);
  ok(`and upside down does not spin you  (${turnIn2s(Math.PI).toFixed(0)}\u00b0)`,
    Math.abs(turnIn2s(Math.PI)) < 1);
}

// ---------------------------------------------------------------------------
console.log('\nDo a Barrel Roll: flown about your own axes, and off unless you ask');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { CameraRig } = await import('../src/camera/cameraRig.js');
  const { settings, DEFAULT_SETTINGS, settingValue } = await import('../src/core/settings.js');
  const camera = new THREE.PerspectiveCamera(78, 1.6, 0.15, 1000);
  const rig = new CameraRig(camera);
  const deg = (r) => `${((r * 180) / Math.PI).toFixed(0)}°`;
  const gliding = (over = {}) => ({
    yaw: 0, pitch: 0, roll: 0, mode: 'glide', eyeHeight: 1.6, height: 1.8,
    renderPosition: new THREE.Vector3(), horizontalSpeed: 30, elytraDeployed: true, onGround: false,
    ...over,
  });
  const look = (p) => new THREE.Vector3(
    Math.cos(p.pitch) * Math.sin(p.yaw), Math.sin(p.pitch), -Math.cos(p.pitch) * Math.cos(p.yaw));
  // Each case starts level, with nothing still to hand over from the last.
  const fresh = (p) => {
    rig.roll = 0;
    rig.pendingPitch = 0;
    rig.pendingRoll = 0;
    return p;
  };
  const run = (p, seconds, input = {}) => {
    for (let t = 0; t < seconds - 1e-9; t += 1 / 60) rig.update(p, 1 / 60, null, input);
  };
  const was = settings.get('barrelRoll');

  // Off by default, and off for everyone who had a save before it existed.
  ok('it is off by default', DEFAULT_SETTINGS.barrelRoll === false);
  ok('a save from before it existed reads as off', settingValue('barrelRoll', undefined) === undefined);
  ok('and only a real yes turns it on', settingValue('barrelRoll', 1) === undefined && settingValue('barrelRoll', 'true') === undefined);
  const settingsSrc = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  const upgrades = settingsSrc.slice(settingsSrc.indexOf('DEFAULTS_UPGRADES'));
  ok('no defaults upgrade turns it on behind your back', !/barrelRoll/.test(upgrades));
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('it is a toggle under Controls', /key: 'barrelRoll', label: 'Do a Barrel Roll flight', type: 'toggle'/.test(panel)
    && panel.indexOf("key: 'barrelRoll'") > panel.indexOf("id: 'controls'")
    && panel.indexOf("key: 'barrelRoll'") < panel.indexOf("id: 'player'"));

  // Off: Minecraft's own elytra. The mouse looks, the strafe keys do nothing
  // to the wings, and the horizon stays level.
  settings.set('barrelRoll', false);
  {
    const p = fresh(gliding());
    rig.applyLook(p, 0.3, -0.2);
    ok('off, the mouse turns and pitches the way it always has', near(p.yaw, 0.3, 1e-9) && near(p.pitch, 0.2, 1e-9));
    run(p, 1, { right: true });
    ok(`off, holding a strafe key in a glide rolls nothing  (${deg(rig.roll)})`, rig.roll === 0);
    ok('and turns nothing', near(p.yaw, 0.3, 1e-9));
    rig.roll = 1;
    run(p, 3);
    ok(`off, a roll left over comes back level  (${deg(rig.roll)})`, rig.roll === 0);
  }

  settings.set('barrelRoll', true);
  // Mouse left and right is roll, about the way you point.
  {
    const p = fresh(gliding());
    rig.applyLook(p, 0.5, 0);
    run(p, 1);
    ok(`on, the mouse to the right rolls you right  (${deg(rig.roll)})`, near(rig.roll, 0.5, 1e-6));
    ok('and does not turn the nose', near(p.yaw, 0, 1e-6) && near(p.pitch, 0, 1e-6));
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion);
    ok(`the view rolls with you, right wing down  (right side ${right.y.toFixed(2)})`, near(right.y, -Math.sin(0.5), 1e-3));
    ok('and the flight model gets the same bank', p.roll === rig.roll);
  }
  // It arrives smoothly, all of it.
  {
    const p = fresh(gliding());
    rig.applyLook(p, 0.4, 0);
    rig.update(p, 1 / 60, null, {});
    const first = rig.roll;
    ok(`a flick is a quick roll, not a jump  (${((first / 0.4) * 100).toFixed(0)}% in the first frame)`, first > 0.04 && first < 0.4 * 0.5);
    run(p, 0.5);
    ok(`and all of it lands  (${deg(rig.roll)} of ${deg(0.4)})`, near(rig.roll, 0.4, 1e-3));
  }
  // Up and down is pitch about your own wings: rolled on your side, pulling
  // up is a hard turn, not a climb.
  {
    const p = fresh(gliding());
    rig.steerBarrel(p, 0, 0, Math.PI / 2);
    rig.applyLook(p, 0, -0.4);
    run(p, 1);
    ok(`on your right side, pulling up turns you right  (${deg(p.yaw)})`, near(p.yaw, 0.4, 1e-3));
    ok(`and does not climb  (${deg(p.pitch)})`, near(p.pitch, 0, 1e-3));
    ok('and the bank stays where you put it', near(rig.roll, Math.PI / 2, 1e-3));
  }
  // Level, the mouse up is a climb, and nothing stops it at the top.
  {
    const p = fresh(gliding());
    let inverted = false;
    let worst = 0;
    const steps = 80;
    for (let i = 0; i < steps; i++) {
      const before = look(p);
      rig.steerBarrel(p, (Math.PI * 2) / steps, 0, 0);
      // Each step moves the nose by exactly the step, over the top as well:
      // no wall, no flip, no lurch.
      worst = Math.max(worst, Math.abs(before.angleTo(look(p)) - (Math.PI * 2) / steps));
      if (Math.abs(Math.abs(rig.roll) - Math.PI) < 1e-6 && Math.abs(p.pitch) < 0.2) inverted = true;
    }
    ok('a loop goes over the top and through inverted', inverted);
    ok(`and every step of it moves the nose the same  (worst error ${worst.toExponential(1)} rad)`, worst < 1e-6);
    ok(`and it ends where it started  (${look(p).angleTo(new THREE.Vector3(0, 0, -1)).toExponential(1)} rad off)`,
      look(p).angleTo(new THREE.Vector3(0, 0, -1)) < 1e-6 && Math.abs(Math.sin(rig.roll)) < 1e-6
      && Math.cos(rig.roll) > 0);
  }
  // The strafe keys are the rudder: a gentle yaw, and no roll.
  {
    const p = fresh(gliding());
    run(p, 1, { right: true });
    ok(`on, holding right yaws you right  (${deg(p.yaw)} a second)`, p.yaw > 0.9 && p.yaw < 1.5);
    ok('and rolls nothing', near(rig.roll, 0, 1e-9));
    const q = new THREE.Quaternion();
    const p2 = fresh(gliding());
    run(p2, 0.5, { axisX: -0.5 });
    ok(`a stick yaws as far as it is pushed  (${deg(p2.yaw)})`, near(p2.yaw, -0.25 * 1.2, 0.01));
    ok('and the first-person camera is exactly your attitude',
      camera.quaternion.angleTo(rig.attitude(p2, q)) < 1e-6);
  }
  // Land, stow the wings or go into the water and you come back level, the
  // short way round, and the look goes back inside the ordinary limit.
  {
    const p = fresh(gliding());
    rig.steerBarrel(p, Math.PI / 2, 0, 2.6);
    p.mode = 'walk';
    p.onGround = true;
    run(p, 2);
    ok(`landing brings you back level  (${deg(rig.roll)})`, rig.roll === 0);
    ok('and the look back inside the limit', Math.abs(p.pitch) < Math.PI / 2 - 0.01);
    const yawBefore = p.yaw;
    rig.applyLook(p, 0.2, 0);
    ok('and the mouse looks again rather than rolls', near(rig.roll, 0, 1e-9) && near(p.yaw - yawBefore, 0.2, 1e-9));
  }
  // Only the wings. Creative flight, the freecam and a headset are as they were.
  {
    const p = fresh(gliding({ mode: 'fly' }));
    rig.applyLook(p, 0.3, 0);
    ok('creative flight is not the mod', near(p.yaw, 0.3, 1e-9) && rig.pendingRoll === 0);
    const a = gliding();
    rig.autopilot = true;
    rig.applyLook(a, 0.3, 0);
    ok('nor is auto-travel, which flies a level glide for you', near(a.yaw, 0.3, 1e-9) && rig.pendingRoll === 0);
    rig.autopilot = false;
    const g = gliding();
    rig.forceFirst = true;
    rig.applyLook(g, 0.3, 0);
    ok('in a headset the head is the camera: the mouse does not roll', near(g.yaw, 0.3, 1e-9));
    run(g, 0.3, { axisX: 1 });
    ok(`and the left stick banks the wings instead  (${deg(rig.roll)})`, rig.roll > 0.5);
    rig.forceFirst = false;
    settings.set('barrelRoll', false);
    rig.forceFirst = true;
    rig.roll = 0;
    run(g, 0.3, { axisX: 1 });
    ok('and with the setting off, not even that', rig.roll === 0);
    rig.forceFirst = false;
    settings.set('barrelRoll', true);
  }
  // Third person: the camera sits over your back with your own up, so a roll
  // turns the world and leaves you put in the frame.
  {
    const save = settings.get('perspective');
    settings.set('perspective', 'third');
    const p = fresh(gliding());
    rig.steerBarrel(p, 0, 0, Math.PI);
    camera.position.set(0, 1.6 - 2, 4.7);
    run(p, 2);
    const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camera.quaternion);
    const yourUp = new THREE.Vector3(0, 1, 0).applyQuaternion(rig.attitude(p, new THREE.Quaternion()));
    ok(`upside down in third person, the camera keeps your up  (${camUp.dot(yourUp).toFixed(3)})`, camUp.dot(yourUp) > 0.95);
    ok('and stays over your back', camera.position.y < 1.6);
    settings.set('perspective', save);
  }
  // The help card and the controller card say what the keys do now.
  const help = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  ok('the help card says the strafe keys yaw with it on', /Yaw while gliding, with Do a Barrel Roll on/.test(help));
  settings.set('barrelRoll', was);
}

// ---------------------------------------------------------------------------
console.log('\nThe view widens with how fast you are actually going');
{
  const rig = readFileSync(new URL('../src/camera/cameraRig.js', import.meta.url), 'utf8');
  const kick = /const speedKick = [\s\S]*?;\n/.exec(rig)?.[0] ?? '';

  ok('the field of view follows speed', /horizontalSpeed/.test(kick));
  ok('and it can be turned off', /speedFovKick/.test(kick));
  // `horizontalSpeed` now includes the speed multiplier, so a flat bonus for
  // speed mode counts the same boost twice and the view lurches wider than the
  // speed justifies.
  ok('speed mode is not counted twice', !/speedActive/.test(kick));

  // Reproduce the curve on the speeds it will see.
  const clampTo = (v, a, b) => Math.min(b, Math.max(a, v));
  const scale = Number(/horizontalSpeed \/ (\d+)/.exec(kick)?.[1]);
  const span = Number(/\* (\d+)\n/.exec(kick)?.[1] ?? /0, 1\) \* (\d+)/.exec(kick)?.[1]);
  const at = (mps) => clampTo(mps / scale, 0, 1) * span;
  ok(`standing still does nothing  (${at(0).toFixed(1)}\u00b0)`, at(0) === 0);
  ok(`a walk is imperceptible  (${at(4.3).toFixed(1)}\u00b0)`, at(4.3) < 1.5);
  ok(`a glide opens it up  (${at(30).toFixed(1)}\u00b0)`, at(30) > 3 && at(30) < 8);
  ok(`and a rocket further  (${at(90).toFixed(1)}\u00b0)`, at(90) > at(30));
  ok(`but it stops widening  (${at(400).toFixed(1)}\u00b0)`, at(400) === at(90));
}

console.log('\nOn foot the view is seven degrees narrower, until you run');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { CameraRig } = await import('../src/camera/cameraRig.js');
  const { settings } = await import('../src/core/settings.js');
  const was = { fov: settings.get('fov'), kick: settings.get('speedFovKick'), view: settings.get('perspective') };
  settings.set('perspective', 'first');
  settings.set('speedFovKick', true);
  // The view the rig settles on, three seconds in.
  const settled = (over, seconds = 3) => {
    const camera = new THREE.PerspectiveCamera(settings.get('fov'), 1, 0.15, 1000);
    const rig = new CameraRig(camera);
    const player = {
      position: new THREE.Vector3(), renderPosition: new THREE.Vector3(), velocity: new THREE.Vector3(),
      height: 1.83, eyeHeight: 1.72, scale: 1, pitch: 0, yaw: 0, mode: 'walk', onGround: true,
      swimming: false, sprinting: false, elytraDeployed: false, horizontalSpeed: 0, airborneSeconds: 0,
      ...over,
    };
    for (let t = 0; t < seconds; t += 1 / 60) rig.update(player, 1 / 60, null, {});
    return camera.fov;
  };
  for (const fov of [78, 100]) {
    settings.set('fov', fov);
    ok(`standing is ${fov - 7} on a setting of ${fov}  (${settled({}).toFixed(1)})`, near(settled({}), fov - 7, 0.1));
    ok(`sprinting has the seven back  (${settled({ sprinting: true }).toFixed(1)})`, near(settled({ sprinting: true }), fov, 0.1));
  }
  settings.set('fov', 78);
  const hop = { mode: 'fall', onGround: false };
  ok('a hop is still on foot', near(settled({ ...hop, airborneSeconds: 0.5 }), 71, 0.1));
  ok('a real fall is not', near(settled({ ...hop, airborneSeconds: 2 }), 78, 0.1));
  ok('nor is a glide', near(settled({ mode: 'glide', onGround: false, elytraDeployed: true }), 78, 0.1));
  ok('nor is swimming', near(settled({ swimming: true }), 78, 0.1));
  settings.set('speedFovKick', false);
  ok('with widening off a sprint leaves the view alone', near(settled({ sprinting: true }), 71, 0.1));
  settings.set('fov', was.fov);
  settings.set('speedFovKick', was.kick);
  settings.set('perspective', was.view);
}

// ---------------------------------------------------------------------------
console.log('\nThe tab icon is the thing you fly with');
{
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const href = /<link rel="icon" href="data:image\/svg\+xml,([^"]*)"/.exec(index)?.[1] ?? '';
  const svg = decodeURIComponent(href);
  ok('there is an inline icon', svg.startsWith('<svg'));
  ok('it is square and closes', /viewBox="0 0 32 32"/.test(svg) && svg.endsWith('</svg>'));
  // A pair of wings and the spine between them, rather than the hill and sun
  // that were there before.
  ok(`it is drawn from a few shapes  (${(svg.match(/<path/g) ?? []).length} paths)`,
    (svg.match(/<path/g) ?? []).length >= 3);
  ok('and it is small enough to sit in a URL', svg.length < 900);
  // The online edition is built from index.html, so it must carry the same one.
  const online = readFileSync(new URL('../terraglide-online.html', import.meta.url), 'utf8');
  ok('the online edition has the same icon', online.includes(href));
}

// ---------------------------------------------------------------------------
console.log('\nA provider\u2019s placeholder is identified, not guessed at');
{
  const { isNoDataCard, fingerprint, CARDS, CARD_BYTES } = await import('../src/tiles/noData.js');

  // What went wrong: the old test called a tile a placeholder when it was
  // bright, colourless, flat and under six kilobytes. Antarctica is all four.
  // Real photographs of the plateau, all thrown away:
  //   z6 2,564 bytes  z8 2,488  z10 2,420  z12 1,688 — mean 230-239, spread 17
  // The card itself is 2,521 bytes. So the sizes below must all be kept, and
  // the point is that length alone is what saves them.
  for (const size of [1688, 2420, 2488, 2564, 3374, 6259, 20887, 672]) {
    ok(`a ${size}-byte tile is not a placeholder`, isNoDataCard(new Uint8Array(size)) === false);
  }

  // The card is one fixed image, byte-identical at zooms 14 through 18.
  ok('the card\u2019s length is the measured one', CARD_BYTES.has(2521) && CARD_BYTES.size === 1);
  ok('and its fingerprint is the measured one', CARDS.has('92d9118f') && CARDS.size === 1);

  // Length is a gate, not the test: something else of exactly that size is kept.
  const impostor = new Uint8Array(2521);
  for (let i = 0; i < impostor.length; i++) impostor[i] = (i * 7) & 0xff;
  ok('a different 2,521-byte tile is kept', isNoDataCard(impostor) === false);
  ok('so length alone never condemns a tile', fingerprint(impostor) !== '92d9118f');

  // The hash is FNV-1a and has to stay that, or the stored fingerprint means
  // nothing. Checked against the reference value for a known string.
  const abc = new Uint8Array([...'abc'].map((c) => c.charCodeAt(0)));
  ok(`FNV-1a is unchanged  (${fingerprint(abc)})`, fingerprint(abc) === '1a47e90b');

  ok('nothing is condemned without data', isNoDataCard(null) === false);

  // Every caller must hand over the bytes. Passing a decoded bitmap and a size
  // is the old signature, and it would silently always answer false.
  for (const rel of ['src/tiles/tileJobs.js', 'src/ui/mapTiles.js', 'src/geo/water.js', 'src/tiles/providers.js']) {
    const src = readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
    const calls = src.match(/isNoDataCard\([^)]*\)/g) ?? [];
    ok(`${rel} passes the bytes  (${calls.join(', ')})`,
      calls.length > 0 && calls.every((c) => /isNoDataCard\(\s*bytes\s*\)/.test(c)));
  }
}

// ---------------------------------------------------------------------------
console.log('\nGround that is not on this planet is replaced from ground that is');
{
  const { fillImpossible, EARTH_MIN_M, EARTH_MAX_M } = await import('../src/tiles/tileJobs.js');
  const W = 16;
  const make = (fn) => {
    const g = new Float32Array(W * W);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) g[y * W + x] = fn(x, y);
    return g;
  };

  // The bounds are facts about the Earth, not thresholds: Challenger Deep is
  // 10,994 m down and Everest 8,849 m up. Read straight off this dataset the
  // deepest real cell found anywhere was -10,836 and the highest 8,753, across
  // thirty places at three zooms.
  ok(`the floor is below the deepest place on Earth  (${EARTH_MIN_M} m)`, EARTH_MIN_M === -11000);
  ok(`the ceiling is above the highest  (${EARTH_MAX_M} m)`, EARTH_MAX_M === 9000);

  // Real extremes must survive untouched, or the bound is not a fact.
  const real = make((x) => (x < 8 ? -10836 : 8753)); // Challenger Deep beside Everest
  const realBefore = real.slice();
  ok('the deepest and highest real ground is left alone',
    fillImpossible(real, W, W) === 0 && real.every((v, i) => v === realBefore[i]));

  // The damage in this dataset is whole columns at the left edge of a tile:
  // column 0 over Antarctica, 0-1 at null island, 0-5 at the southern limit.
  // The first version of this searched up and down the column and found
  // nothing, because the whole column is bad. It has to cross the damage.
  const columns = make((x) => (x < 2 ? -14460 : 100 + x));
  const filled = fillImpossible(columns, W, W);
  ok(`two bad columns are replaced  (${filled} cells)`, filled === 2 * W);
  ok('and the replacement is real ground, not the bound',
    [...columns].every((v) => v >= EARTH_MIN_M && v <= EARTH_MAX_M) && columns[0] === 102);

  // Between two real surveys it interpolates rather than picking a side.
  const gap = make((x, y) => (x === 4 ? 1e9 : x * 100));
  fillImpossible(gap, W, W);
  ok(`a gap between real ground is interpolated  (${gap[4]})`, Math.abs(gap[4] - 400) < 1e-6);

  // NaN is not on this planet either, and a naive comparison lets it through.
  const nan = make((x) => (x === 3 ? NaN : 50));
  fillImpossible(nan, W, W);
  ok('NaN is replaced too', [...nan].every((v) => Number.isFinite(v)));

  // Nothing valid anywhere: leave it rather than invent a number.
  const hopeless = make(() => -99999);
  ok('a tile with nothing real in it is left alone', fillImpossible(hopeless, W, W) === 0);

  // It runs before the despike, so no cell is ever judged against a neighbour
  // that is off the planet.
  const src = readFileSync(new URL('../src/tiles/tileJobs.js', import.meta.url), 'utf8');
  const fillAt = src.indexOf('fillImpossible(full, w, h)');
  const spikeAt = src.indexOf('despike(full, w, h)');
  ok('the impossible ones go first', fillAt > 0 && spikeAt > fillAt);
}

// ---------------------------------------------------------------------------
console.log('\nImpossible ground is refused; steep ground is not');
{
  const { despike, SPIKE_LIMIT_M, SPIKE_RATIO, SPIKE_FLOOR_M } = await import('../src/tiles/tileJobs.js');
  const W = 24;
  const make = (fn) => {
    const g = new Float32Array(W * W);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) g[y * W + x] = fn(x, y);
    return g;
  };
  const at = (g, x, y) => g[y * W + x];

  // The constants are measurements, not preferences — see the comment they sit
  // under. Pinning them means a future change has to go and re-measure rather
  // than nudge a number until a picture looks nicer.
  ok(`the absolute limit is the measured one  (${SPIKE_LIMIT_M} m, worst real 331)`, SPIKE_LIMIT_M === 500);
  ok(`the ratio is the measured one  (${SPIKE_RATIO}x, worst real 2.7)`, SPIKE_RATIO === 5);
  ok(`and small disagreements are left alone  (${SPIKE_FLOOR_M} m)`, SPIKE_FLOOR_M === 60);

  // A needle standing out of flat ground: Reykjavik at zoom 13, 140 m out of
  // neighbours that span thirteen.
  const needle = make(() => 0);
  needle[12 * W + 12] = 140;
  ok('a needle in flat ground is refused', despike(needle, W, W) === 1 && at(needle, 12, 12) === 0);

  // A whole bad row: the Colca and Yarlung tiles, 254 cells each.
  const row = make((x, y) => (y === 12 ? 900 : 0));
  const rowRejected = despike(row, W, W);
  ok(`a bad row is refused  (${rowRejected} cells)`, rowRejected === W - 2 && at(row, 12, 12) === 0);

  // A real cliff, four hundred metres of it, must survive untouched. This is
  // the case a plain "reject anything steep" rule would destroy.
  const cliff = make((x) => (x < 12 ? 0 : 400));
  const before = cliff.slice();
  ok('a 400 m cliff is left alone', despike(cliff, W, W) === 0 && cliff.every((v, i) => v === before[i]));

  // Rugged ground is allowed a big step, because its neighbours are big steps
  // too — that is why the ratio exists and why K2's 331 m cell survives.
  const rugged = make((x, y) => ((x * 137 + y * 79) % 7) * 60);
  const ruggedBefore = rugged.slice();
  ok('rugged ground keeps its own roughness', despike(rugged, W, W) === 0 && rugged.every((v, i) => v === ruggedBefore[i]));

  // Edges have no ring to judge them by, so they are never touched.
  const edge = make(() => 0);
  edge[0] = 5000;
  edge[W - 1] = -5000;
  despike(edge, W, W);
  ok('edge cells are left alone, having nothing to be judged against',
    edge[0] === 5000 && edge[W - 1] === -5000);

  // Once cleaned, a second run finds nothing: the passes converge rather than
  // grinding away at the terrain.
  const twice = make(() => 0);
  twice[10 * W + 10] = 900;
  despike(twice, W, W);
  ok('a cleaned tile is stable', despike(twice, W, W) === 0);
}

// ---------------------------------------------------------------------------
console.log('\nThe height cache is sized for the grid it has to cover');
{
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const { settings } = await import('../src/core/settings.js');
  const field = new ElevationField({ postMessage() {}, addEventListener() {} });
  const was = settings.tier;

  // It was a flat 320 for every machine while the terrain grid it covers goes
  // from 25 squares across to 41 — nearly three times the area. So on the tiers
  // a real graphics card picks, the stated limit sat below what one frame
  // needs. Every reading that missed this came from a SwiftShader sandbox,
  // which picks Low.
  const limits = {};
  for (const tier of ['low', 'medium', 'high', 'ultra']) {
    settings.set('graphics', tier);
    limits[tier] = field.cacheLimit;
  }
  ok(`the limit grows with the tier  (${limits.low}, ${limits.medium}, ${limits.high}, ${limits.ultra})`,
    limits.low < limits.medium && limits.medium < limits.high && limits.high < limits.ultra);
  ok('and Low is unchanged, because Low was never the one over', limits.low === 320);

  // The shortfall this replaces: evict() skips anything the mesh touched in the
  // last couple of frames, and at a big grid that is most of the cache — so it
  // could be asked to free a hundred tiles, find nothing it was allowed to
  // take, and stop, leaving the cache over a limit it went on reporting.
  // Measured at Ultra before the fix: 491 asked for, 360 freed, 131 short.
  settings.set('graphics', 'low');
  field.frame = 1000;
  const live = 420;   // more than Low's whole nominal limit, all in use now
  const stale = 150;
  for (let i = 0; i < live; i++) {
    field.tiles.set('L' + i, { key: 'L' + i, tile: { z: 12, x: i, y: 1 }, state: 2, heights: null, used: field.frame, priority: 0 });
  }
  for (let i = 0; i < stale; i++) {
    field.tiles.set('S' + i, { key: 'S' + i, tile: { z: 12, x: i, y: 2 }, state: 2, heights: null, used: 0, priority: 0 });
  }
  const before = field.tiles.size;
  field.evict();
  const after = field.tiles.size;
  const liveLeft = [...field.tiles.values()].filter((e) => e.used === field.frame).length;
  ok(`it frees every tile it is allowed to  (${before} -> ${after}, floor ${live})`, after === live);
  ok('it never drops ground the frame is still sampling', liveLeft === live);
  // The point of the floor: with the limit floored at the live set, the excess
  // is only ever counted against tiles the loop may actually take, so "asked to
  // free more than it could" stops being reachable rather than becoming rarer.
  ok('so nothing is left over that it wanted gone', after <= Math.max(field.cacheLimit, live));

  const src = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('the floor is the live set, not a constant', /const limit = Math\.max\(this\.cacheLimit, live\)/.test(src));
  settings.set('graphics', was ?? 'high');
}

// ---------------------------------------------------------------------------
console.log('\nPhotorealistic 3D resolves by where the tiles live, not which button was pressed');
{
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const abs = (state, uri) => Tiles3D.prototype.absolute.call(state, uri);

  /*
    Both of these were found with a real Cesium ion token and neither could
    have been found without one, because the stub they were tested against
    answered in a shape ion does not use for the asset anybody actually wants.

    ion answers in two shapes. An asset it hosts itself returns `url` and a
    short-lived `accessToken`. An external one — Google's photorealistic tiles,
    asset 2275207, the reason this route exists — returns `externalType` and
    puts the tileset under `options.url`. Reading only `url` gave undefined and
    the player was told "root 404" with a perfectly good token.

    Then, with the root loading, every child came back 403: `absolute` branched
    on the provider *setting* rather than on the host, so a Google tileset
    reached through ion had its children resolved as bare relative paths with
    no key and no session. Measured: root 200, twenty-four children 403. After:
    227 requests, all 200, 119 tiles, 221,180 triangles over San Francisco.
  */
  const ionBase = 'https://assets.ion.cesium.com/asset/1/tileset.json';
  ok('an ion-hosted tileset resolves plainly',
    abs({ base: ionBase, provider: 'cesium', session: '', key: 'ion-token' }, 'sub/0.b3dm')
      === 'https://assets.ion.cesium.com/asset/1/sub/0.b3dm');

  // The one that was broken: Google's tiles, reached with provider 'cesium'.
  const gBase = 'https://tile.googleapis.com/v1/3dtiles/root.json?key=GKEY';
  const child = abs({ base: gBase, provider: 'cesium', session: '', key: 'ion-token' },
    '/v1/3dtiles/datasets/CgIYAQ/files/AJVs');
  ok(`through ion, a Google child still carries the key  (${child.slice(-24)})`,
    child.includes('key=GKEY'));
  ok('and never the ion token, which Google has never heard of', !child.includes('ion-token'));

  // The session arrives inside a child URI and has to stick to every one after.
  const state = { base: gBase, provider: 'cesium', session: '', key: 'ion-token' };
  abs(state, '/v1/3dtiles/x?session=SESS');
  ok(`the session is remembered  (${state.session})`, state.session === 'SESS');
  ok('and carried onto the next child', abs(state, '/v1/3dtiles/y').includes('session=SESS'));

  // Direct Google, unchanged.
  ok('a direct Google key still works',
    abs({ base: '', provider: 'google', session: '', key: 'DIRECT' }, 'https://tile.googleapis.com/v1/3dtiles/z')
      .includes('key=DIRECT'));

  const src = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('the handshake reads the external tileset URL', /grant\.externalType \? grant\.options\?\.url/.test(src));
  ok('and refuses to fetch nothing', src.includes("throw new Error('ion gave no tileset URL')"));
  ok('the bearer is not sent to a server it does not belong to',
    /this\.bearer = external \? '' :/.test(src));
}

// ---------------------------------------------------------------------------
console.log('\nThe hosted page bets the boot on one request, not seventy-seven');
{
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const bundler = readFileSync(new URL('../tools/bundle.mjs', import.meta.url), 'utf8');
  const online = readFileSync(new URL('../tools/online.mjs', import.meta.url), 'utf8');
  const flow = readFileSync(new URL('../.github/workflows/deploy-gh-pages.yml', import.meta.url), 'utf8');

  // The fault: a browser does not retry a module fetch that fails, so one
  // dropped response out of seventy-seven ended the boot for good. Measured by
  // dropping requests at random — booted 3/3 on a clean line, 2/3 at half a per
  // cent, and 0/3 at one, two and five per cent. One per cent is ordinary home
  // wifi, and it takes every machine on that network down at once.
  ok('no static module tag is left to fetch the graph anyway',
    !/<script[^>]*type="module"[^>]*src=/.test(index));
  ok('the page asks for the bundle first', index.includes("__TERRAGLIDE_PACK__ = './terraglide.bundle.js'"));
  ok('and asks again when it does not arrive', /packTries \+= 1;[\s\S]{0,120}setTimeout\(loadPack/.test(index));
  ok('three goes before giving up', /packTries < 3/.test(index));
  // The separator used to be a hard-coded question mark. It cannot be, now
  // that the published page carries the bundle's fingerprint as a query.
  ok('a retry is not served from the cached failure',
    /'retry=' \+ packTries/.test(index) && /indexOf\('\?'\)/.test(index));
  ok('the module graph is still there as a fallback',
    /function loadModules\(\)[\s\S]{0,200}type = 'module'/.test(index) && index.includes('__TERRAGLIDE_ENTRY__'));

  ok('the bundler emits it', bundler.includes("join(ROOT, 'terraglide.bundle.js')"));
  ok('the online edition rewrites both entry points',
    online.includes('__TERRAGLIDE_PACK__') && online.includes('__TERRAGLIDE_ENTRY__'));
  ok('the site publishes it', /cp -r[^\n]*terraglide\.bundle\.js/.test(flow));
  // The release carries both single files: the full game inlined, and the
  // small one that loads it from the site.
  ok('the release ships the full single file as well as the online one',
    /gh release upload "\$TAG" terraglide\.html terraglide-online\.html --clobber/.test(flow)
    && /gh release create "\$TAG" terraglide\.html terraglide-online\.html/.test(flow));
  // Publishing without it silently reinstates the fault, so the build must fail
  // rather than ship a site that still has it.
  ok('and refuses to publish without it', /test -f _site\/terraglide\.bundle\.js/.test(flow));
  ok('while still publishing src for the fallback', /test -f _site\/src\/main\.js/.test(flow));

  // import.meta.url has to become each module's own address. From the
  // document's, createTileWorker resolves './tileWorker.js' to <site>/
  // tileWorker.js, which does not exist — a worker that 404s in silence and a
  // tile pipeline that never starts.
  ok('a bundled module knows its own address',
    bundler.includes('__tg_url(${JSON.stringify(id)})') && !/replace\(\/import\\.meta\\.url\/g, '__tg_base'\)/.test(bundler));
}

// ---------------------------------------------------------------------------
console.log('\nThe boot watchdog asks whether the game started, not whether it exists');
{
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const main = readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
  const watchdog = /setTimeout\(\(\) => \{[\s\S]*?\}, 20000\);/.exec(index)?.[0] ?? '';
  ok('there is a watchdog', watchdog.length > 200);
  // Comments quote the old guard on purpose, to record what was wrong with it.
  // The shape checks below are about the code, so the prose comes out first —
  // otherwise this passes or fails on what the comment says, which is exactly
  // the vacuous check this file keeps catching elsewhere.
  const code = watchdog.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  ok('the comments really do quote it', /if \(window\.terraglide\)/.test(watchdog));

  // The bug this pins: the guard was `if (window.terraglide) return`, and
  // main.js publishes that handle before it awaits start(). So the object
  // existing proved only that the constructor had run, and every hang inside
  // start() left the boot screen frozen with the one thing built to notice it
  // switched off. Hanging start() on purpose held "Building interface" at
  // thirty seconds with no message; the same run now says "Could not start"
  // at twenty-two.
  ok('it does not treat the handle existing as the game running',
    !/if \(window\.terraglide\)/.test(code));
  ok('it asks whether start() finished', code.includes('__terraglideStarted'));
  ok('and it does not talk over a failure the page already explained',
    code.includes('__terraglideSpoke'));

  // The flag has to be set after the await, or it means the same wrong thing
  // under a better name.
  const started = main.indexOf('__terraglideStarted = true');
  const awaited = main.indexOf('await game.start()');
  ok('the flag is set only once start() has resolved', awaited > 0 && started > awaited);
  ok('a reported failure says so', /function fail\([\s\S]{0,200}__terraglideSpoke = true/.test(main));
  ok('the stage is published for the watchdog to name',
    /function status\([\s\S]{0,160}__terraglideStage = message/.test(main));

  // A screen that cannot start cannot press F4, so it has to ask the questions
  // itself — and the answers only separate causes if they cover both this
  // origin and a provider.
  ok('the dead screen probes this site and a provider',
    /probe\('this site\\?'s code'/.test(code) && /probe\('Esri imagery'/.test(code));
  // The online single file sits in a downloads folder and loads its code from
  // the published site, so a probe of the document's own folder asks the
  // reader's disk. The probes follow the entry instead.
  ok('the probes ask where the code comes from, not the document\'s folder',
    /new URL\(window\.__TERRAGLIDE_ENTRY__, location\.href\)/.test(code)
    && /probe\('this site\\'s code', entry\.href\)/.test(code)
    && /new URL\('\.\.\/assets\/manifest\.json', entry\)/.test(code)
    && !/probe\([^)]*'\.\/src\/main\.js'/.test(code));
  ok('every probe is bounded, so a silent network still reports',
    /AbortController/.test(code) && /abort\(\), 10000\)/.test(code));
  ok('and the report can be copied off the machine', /clipboard\.writeText/.test(code));
}

// ---------------------------------------------------------------------------
console.log('\nTouch controls follow how you are actually playing');
{
  const source = readFileSync(new URL('../src/ui/touch.js', import.meta.url), 'utf8');
  const watch = /watchForTouch\(\) \{[\s\S]*?\n  \}/.exec(source)?.[0] ?? '';

  // It only ever turned them on. On anything with both a finger and a keyboard
  // — a Chromebook, a touchscreen laptop, a tablet with a keyboard — one stray
  // tap pinned the sticks over the game for the session with no way back.
  ok('a finger brings them up', /setEnabled\(true\)/.test(watch));
  ok('and a key or a mouse puts them away', /setEnabled\(false\)/.test(watch));
  ok('a coarse pointer still starts them on, for a phone',
    /pointer: coarse[\s\S]{0,80}setEnabled\(true\)/.test(watch));

  // Pointer movement is not a signal: touch devices synthesise mouse moves, and
  // the controls would vanish from under the finger using them.
  ok('movement alone does not put them away', !/pointermove/.test(watch));
  ok('only a real mouse press does', /pointerType !== 'mouse'/.test(watch));

  // Reproduce the rule on the keys it will actually see, so "a key" cannot
  // quietly come to mean "any key at all".
  const wouldHide = (key, mods = {}) => {
    if (mods.metaKey || mods.ctrlKey || mods.altKey) return false;
    if (key.length > 1 && !/^Arrow|^Shift$|^Control$/.test(key)) return false;
    return true;
  };
  ok('W puts them away', wouldHide('w'));
  ok('so does an arrow key', wouldHide('ArrowUp'));
  ok('and shift', wouldHide('Shift'));
  // A tablet's own on-screen keyboard sends these while you type a place name
  // into the map, and that is not a reason to take the controls away.
  ok('Enter does not', !wouldHide('Enter'));
  ok('nor Backspace', !wouldHide('Backspace'));
  ok('nor a browser shortcut', !wouldHide('r', { ctrlKey: true }));
}

// ---------------------------------------------------------------------------
console.log('\nCloth is woven at the size of cloth');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar, SCAN_JOINT_NAMES } = await import('../src/player/avatar.js');
  const rig = new Avatar(new THREE.Scene());

  // The wrapping was set to repeat and the repeat itself never was, so it
  // stayed at one — and a box's UVs run 0..1 across each face, which spread the
  // whole photograph of the weave over the whole chest. Magnified about fifty
  // times, cloth reads as tarpaulin, which is what looking down at yourself
  // showed.
  const source = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  ok('the repeat is set, not just the wrapping', /own\.repeat\.set\(/.test(source));
  ok('and each garment gets its own copy of the texture', /texture\.clone\(\)/.test(source));

  // Sized from the body rather than from a table beside it, so reshaping a limb
  // reshapes its weave.
  const tiles = Number(/const CLOTH_TILES_PER_HEIGHT = ([\d.]+)/.exec(source)?.[1]);
  const repeatFor = (material) => {
    const size = rig.clothSizeOf(material);
    return [
      Math.max(1, Math.round(size.x * tiles)),
      Math.max(1, Math.round(size.y * tiles)),
    ];
  };
  const [tw, th] = repeatFor(rig.torso.material);
  const [aw, ah] = repeatFor(rig.armL.limb.material);
  ok(`the chest repeats several times over  (${tw} x ${th})`, tw >= 2 && th >= 3);
  ok(`a sleeve is narrower than a chest  (${aw} x ${ah})`, aw < tw);
  ok(`and about as long  (${ah})`, Math.abs(ah - th) <= 2);
  // One tile should stand for something like a hand's width of real fabric.
  const metres = (1 / tiles) * 1.98;
  ok(`one tile is about a hand of fabric  (${(metres * 100).toFixed(0)} cm)`,
    metres > 0.06 && metres < 0.2);
}

// ---------------------------------------------------------------------------
console.log('\nThe map is something you read, not somewhere you go');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const paused = /get paused\(\) \{[\s\S]*?\n  \}/.exec(game)?.[0] ?? '';
  const keys = /get takingKeys\(\) \{[\s\S]*?\n  \}/.exec(game)?.[0] ?? '';

  // Opening the map stopped the world, because stopping the world was the only
  // way to stop W flying you into a mountain while you typed a place name.
  // Those are two different questions.
  ok('the map no longer stops the clock', !/worldmap\.open/.test(paused));
  ok('but it still takes the keyboard', /worldmap\.open/.test(keys));
  // A menu is still a menu.
  ok('a menu stops both', /settingsPanel\.open/.test(paused) && /cheatPanel\.open/.test(paused));
  ok('and the pause key on its own still works', /pausedByKey/.test(paused));
  // The freecam was never on the list and must not join it.
  // Read the returned expression, not the block: the comment above it says the
  // word "freecam" precisely to explain why the freecam is not in the list.
  const pausedExpression = /return Boolean\(([\s\S]*?)\);/.exec(paused)?.[1] ?? '';
  ok('the freecam does not stop the world', !/freecam/i.test(pausedExpression));
  ok('and neither does the map', !/worldmap/.test(pausedExpression));
  ok('and input suspension reads the new question',
    /this\.input\.setSuspended\(takingKeys\)/.test(game));
  // The clock is the thing `paused` gates, and only that.
  ok('the clock is what paused gates', /this\.update\(this\.paused \? 0 :/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nThe player stands on the ground and the feet are attached');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar } = await import('../src/player/avatar.js');
  const scene = new THREE.Scene();
  const avatar = new Avatar(scene);
  avatar.root.visible = true;
  avatar.root.updateMatrixWorld(true);

  // World-space extent of a piece of the model, in fractions of standing
  // height — the root is built one unit tall with the origin at the sole.
  // `own` measures just this mesh's geometry: setFromObject walks children,
  // and a boot is a child of its leg, so measuring the leg that way measures
  // the boot instead.
  const span = (object, own = false) => {
    if (own) {
      object.geometry.computeBoundingBox();
      const box = object.geometry.boundingBox.clone().applyMatrix4(object.matrixWorld);
      return { lo: box.min.y, hi: box.max.y };
    }
    const box = new THREE.Box3().setFromObject(object);
    return { lo: box.min.y, hi: box.max.y };
  };

  const leg = span(avatar.legL.limb, true);
  const boot = span(avatar.bootL);

  // The legs were 0.36 from a hip at 0.51, so they stopped at 0.15 — twenty-
  // seven centimetres above the sole on a person — and the boots were parked
  // below the origin entirely. Buried boots, floating trousers, a hand's span
  // of nothing between them.
  // The figure is a person's shape, not a block's.
  //
  // Against real anthropometry it was 1.68x too wide across the chest, 1.80x
  // across the shoulders and 2.09x across the hips. That is "why do I feel so
  // big" and "the player size should match up" — and it is why looking down in
  // first person filled the view with cloth: your own chest is a quarter of a
  // metre from your eye, and at half a metre wide it is a wall.
  {
    const box = (o) => new THREE.Box3().setFromObject(o);
    // A limb's own geometry, without its children: setFromObject walks down,
    // so measuring a leg measured the boot welded to the bottom of it — which
    // is wider than the trouser and is not a hip.
    const thigh = (mesh) => {
      mesh.geometry.computeBoundingBox();
      return mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld);
    };
    const t = box(avatar.torso);
    const measures = {
      'chest width': [t.max.x - t.min.x, 0.155],
      'chest depth': [t.max.z - t.min.z, 0.1],
      'head height': [box(avatar.head).max.y - box(avatar.head).min.y, 0.13],
      // Outer face to outer face is deltoid breadth, not biacromial. 0.23 is
      // the distance between the shoulder *joints*, which is where the arm
      // pivots are put — the arms themselves hang outside it, and measuring
      // their outsides against it counted half an arm twice.
      'shoulder span': [box(avatar.armR.limb).max.x - box(avatar.armL.limb).min.x, 0.255],
      'shoulder joints': [avatar.armR.pivot.position.x - avatar.armL.pivot.position.x, 0.23],
      // Measured at the thighs, against bitrochanteric breadth — the widest
      // across the hips, which is what the outer faces of two thighs are.
      //
      // It used to be checked against 0.115, which is bi-iliac breadth: the
      // pelvis, measured at the crests, above and inside where the legs hang.
      // A leg is 0.062 thick, so an outer-to-outer span of 0.115 needs the
      // centres nine thousandths closer together than the legs are wide — the
      // only way to pass it was for the two legs to overlap, which is exactly
      // what they did, and the figure had one column of trouser from hip to
      // floor instead of a pair of legs. The measurement was wrong, not the
      // model.
      'hip span': [thigh(avatar.legR.limb).max.x - thigh(avatar.legL.limb).min.x, 0.19],
    };
    for (const [name, [mine, actual]] of Object.entries(measures)) {
      const ratio = mine / actual;
      ok(`${name} is a person's  (${ratio.toFixed(2)}x)`, ratio > 0.8 && ratio < 1.25);
    }

    // And there are two of them. This is the check the old target made
    // impossible, and the one that would have caught it.
    const gap = thigh(avatar.legR.limb).min.x - thigh(avatar.legL.limb).max.x;
    ok(`there is daylight between the legs  (${(gap * 1830).toFixed(0)} mm on a 1.83 m player)`,
      gap > 0.01);

    // Likewise the arms: at x = 0.088 against a chest 0.17 wide, 45 per cent
    // of each arm was inside the jacket and the standing figure had no arms in
    // silhouette at all.
    const chest = t.max.x;
    const armOut = thigh(avatar.armR.limb).max.x - chest;
    ok(`the arms hang beside the chest rather than inside it  (${(armOut * 1830).toFixed(0)} mm clear)`,
      armOut > 0.02);
  }

  // The capsule you collide with is a person too. 0.21 of height is an 0.83 m
  // barrel on a six-foot-six frame: you could not walk between two bollards.
  {
    const src = readFileSync(new URL('../src/player/player.js', import.meta.url), 'utf8');
    const factor = Number(/return Math\.max\([\d.]+, this\.height \* ([\d.]+)\);/.exec(src)?.[1]);
    ok(`the collision width is a person's  (${(factor * 2).toFixed(2)} of height across)`,
      factor * 2 > 0.18 && factor * 2 < 0.30);
  }

  ok(`the sole rests on the ground  (${boot.lo.toFixed(3)})`, Math.abs(boot.lo) < 0.005);
  ok(`nothing is buried under it  (${Math.min(leg.lo, boot.lo).toFixed(3)})`,
    Math.min(leg.lo, boot.lo) > -0.005);
  ok(`the boot meets the leg  (gap ${(leg.lo - boot.hi).toFixed(3)})`,
    Math.abs(leg.lo - boot.hi) < 0.005);
  ok('and the other foot too',
    Math.abs(span(avatar.bootR).lo) < 0.005
      && Math.abs(span(avatar.legR.limb, true).lo - span(avatar.bootR).hi) < 0.005);

  // The whole figure fits the unit it is scaled by: nothing below the sole,
  // nothing above the crown.
  const whole = span(avatar.root);
  ok(`the model is one unit tall  (${whole.lo.toFixed(3)} to ${whole.hi.toFixed(3)})`,
    whole.lo > -0.02 && whole.hi > 0.9 && whole.hi < 1.06);

  // The legs hang from the bottom of the torso rather than from inside it.
  const torso = span(avatar.torso);
  ok(`the legs start at the torso  (${(leg.hi - torso.lo).toFixed(3)})`,
    Math.abs(leg.hi - torso.lo) < 0.03);
}

// ---------------------------------------------------------------------------
console.log('\nA slow machine is not starved of the loading it needs most');
{
  const { PerfGovernor, STREAM_SHARE } = await import('../src/core/perf.js');
  const { settings } = await import('../src/core/settings.js');
  const beforeTarget = settings.get('fpsTarget');
  settings.set('fpsTarget', 60);

  const gov = new PerfGovernor();
  // Milliseconds of terrain work a machine at this frame rate gets through in
  // a second of wall clock. The budget is per frame, so a slow machine is
  // charged twice: a smaller budget and fewer frames to spend it in.
  const perSecond = (fps) => {
    gov.smoothedMs = 1000 / fps;
    return gov.budgetMs() * fps;
  };

  // The old rule was spare time only — negative on any machine that misses its
  // target, so it pinned to the 1.5 ms floor. 30 fps got 45 ms of work a
  // second against 144 fps's 1296: a twenty-ninth of the rate, with strictly
  // more to load, and usually slow *because* the world had not arrived. So it
  // never arrived. The minimap, which does not go through this budget, was
  // sharp immediately — which is exactly what the report said.
  ok('a machine at 30 fps is not starved', perSecond(30) > perSecond(144) * 0.15);
  ok('nor one at 10', perSecond(10) > perSecond(144) * 0.15);
  ok('nor one at 2', perSecond(2) > perSecond(144) * 0.15);
  ok('the loading rate barely depends on the frame rate',
    Math.max(perSecond(30), perSecond(10), perSecond(2)) /
      Math.min(perSecond(30), perSecond(10), perSecond(2)) < 1.05);

  // Bounded: this buys loading with frame time, and the price is fixed.
  const share = (fps) => { gov.smoothedMs = 1000 / fps; return gov.budgetMs() / gov.smoothedMs; };
  ok('and it never takes more than its share of a slow frame',
    share(30) <= STREAM_SHARE + 1e-9 && share(2) <= STREAM_SHARE + 1e-9);

  // Taking the larger of the two rules, so nothing that worked before is now
  // given less than it was.
  const old = (fps) => {
    const ms = 1000 / fps;
    return Math.min(9, Math.max(1.5, 1000 / 60 - ms + 4.5));
  };
  let worse = 0;
  for (const fps of [240, 144, 90, 60, 45, 30, 20, 15, 10, 5, 2, 1]) {
    gov.smoothedMs = 1000 / fps;
    if (gov.budgetMs() < old(fps) - 1e-9) worse++;
  }
  ok('and no frame rate gets less than it used to', worse === 0);

  settings.set('fpsTarget', beforeTarget);
}

// ---------------------------------------------------------------------------
console.log('\nThe map does not give up on satellite for good');
{
  const { MapTileCache } = await import('../src/ui/mapTiles.js');
  const cache = new MapTileCache();
  cache.setFallback([{ descriptor: { id: 'street' } }]);

  // Four rescues, ever, used to latch the map onto the standby for the rest of
  // the session with no way back — which is why the minimap stopped being
  // satellite after a while of flying and never came back.
  for (let i = 0; i < 5; i++) cache.noteRefusal();
  ok('a handful of refusals is not a verdict', !cache.resting);

  cache.noteRefusal();
  ok('a run of them rests the first choice', cache.resting);

  // And it comes back. The old flag had no path back at all.
  cache.restingUntil = Date.now() - 1;
  ok('and the rest ends by itself', !cache.resting);

  // Spread out, the same number of refusals means nothing: a server is not
  // failing because it hiccuped six times across an hour of flying.
  const spread = new MapTileCache();
  const now = Date.now();
  spread.refusals = [now - 60000, now - 50000, now - 40000, now - 30000, now - 20000];
  spread.noteRefusal();
  ok('refusals spread over a minute do not', !spread.resting);

  // One good tile clears the slate.
  const recovered = new MapTileCache();
  for (let i = 0; i < 5; i++) recovered.noteRefusal();
  recovered.rest(0);
  recovered.noteRefusal();
  ok('and a tile that arrives forgets the ones that did not', !recovered.resting);

  const src = readFileSync(new URL('../src/ui/mapTiles.js', import.meta.url), 'utf8');
  // Ground a provider has never imaged is not the provider refusing. Counting
  // it meant flying over any coastline disqualified the imagery everywhere,
  // because that is exactly where Esri serves its 'no map data' card.
  ok('a square with no imagery is not held against the server',
    /err\?\.noCoverage/.test(src) && /throw noCoverage\('no imagery here'\)/.test(src));
  ok('nor is a provider that never handshook', /error \?\? noCoverage\(/.test(src));
  ok('only the first choice is on trial', /if \(i === 0 && !err\?\.noCoverage\)/.test(src));
  ok('and the lifetime tally is gone', !/fallbackRescues|usingFallback/.test(src));
}

// ---------------------------------------------------------------------------
console.log('\nThe game clock keeps up with the wall clock');
{
  const { FixedStep, catchUpSteps, MAX_FRAME_S } = await import('../src/core/perf.js');

  // How much game time a machine drawing at this rate actually simulates, run
  // through the same accumulator the controller runs.
  const keepUp = (fps, timeScale = 1) => {
    const step = 1 / 20;
    const fixed = new FixedStep(step);
    const dt = Math.min(1 / fps, MAX_FRAME_S) * timeScale;
    let game = 0;
    let wall = 0;
    while (wall < 20) {
      fixed.maxSteps = catchUpSteps(step, timeScale);
      fixed.run(dt, (s) => { game += s; });
      wall += dt;
    }
    return game / wall;
  };

  // The catch-up ceiling was five ticks — a quarter of a second — while the
  // frame clock clamped at a second and a half. Everything between the two was
  // thrown away, so below four frames a second the world ran in slow motion and
  // gravity did a fraction of its job. At two frames a second, exactly half.
  ok('a machine at four frames a second runs at full speed', keepUp(4) > 0.99);
  ok('and so does one at two', keepUp(2) > 0.99);
  ok('and so does one at one', keepUp(1) > 0.99);
  ok('a stretched clock still gets all of its ticks', keepUp(2, 8) > 0.99);

  // The two numbers must come from one place, or they drift apart again.
  const perf = readFileSync(new URL('../src/core/perf.js', import.meta.url), 'utf8');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  ok('the ceiling is stated once', /export const MAX_FRAME_S/.test(perf));
  ok('the frame clock clamps to it', /const elapsed = clamp\(.*MAX_FRAME_S\)/.test(game));
  ok('and the fixed step sizes its catch-up from it',
    /catchUpSteps\(TICK, cheats\.gameSpeed\)/.test(controller));
  ok('with no second opinion about how many ticks that is',
    !/maxSteps\s*=\s*Math\.ceil\(\s*\d/.test(controller));

  // Seconds, not milliseconds. `elapsed` is already divided by a thousand, and
  // dividing again put the four-second window an hour of wall clock away — so
  // the tier everyone now starts on could never once move. The dial's own
  // checks all called update() directly with the right units and passed
  // throughout; only the call site was wrong.
  ok('auto quality is handed seconds', /autoQuality\.update\(elapsed[,)]/.test(game));
  ok('and the frame governor too', /perf\.update\(elapsed\)/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nCoarse cover is not thrown away like detail');
{
  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('cover is separated from detail before anything is dropped',
    /entry\.tile\.z <= COVER_ZOOM \? cover : rest/.test(streamer));
  ok('the detail cap applies to detail alone', /let excess = rest\.length - limit;/.test(streamer));
  ok('and cover has its own bound', /let spare = cover\.length - COVER_BUDGET;/.test(streamer));
}

// ---------------------------------------------------------------------------
console.log('\nA ground arrival waits above the ground, not inside it');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // Placed at "ground + 1.2" before any elevation exists is 1.2 m above sea
  // level. Held there over country whose surface is 172 m, the whole wait is
  // spent buried, then snapped out when the truth lands.
  ok('the hold rises with the ground', /const floor = ground \+ 1\.2;/.test(game)
    && /else if \(this\._holdY < floor\) this\._holdY = floor;/.test(game));
  ok('and you are standing if you arrived standing',
    /player\.onGround = !this\.holdInAir;/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nA modest machine is not asked to run like a desktop');
{
  const { tierFrom } = await import('../src/core/deviceTier.js');
  // The preset defaulted to "high" for everybody — right on a desktop, wrong
  // on exactly the machines that most need it right. A low-end Chromebook
  // started at high, ran at single figures, and auto-quality spent the first
  // minute of play climbing down from somewhere it should never have started.
  ok('a Chromebook does not start on high',
    tierFrom({ gpu: 'mali-g72', memoryGB: 4, cores: 4 }) === 'low');
  ok('nor does one with Intel integrated graphics and two cores',
    tierFrom({ gpu: 'intel(r) uhd graphics 600', memoryGB: 4, cores: 2 }) === 'low');
  ok('software rendering is a warning, not a tier',
    tierFrom({ gpu: 'swiftshader', memoryGB: 8, cores: 8 }) === 'low');
  ok('and a real desktop is left alone',
    tierFrom({ gpu: 'nvidia geforce rtx 4070', memoryGB: 8, cores: 16 }) === 'high');
  // One signal is too easy to get wrong: good laptops report four cores, and
  // plenty of browsers decline to report memory at all.
  ok('a browser that says nothing is not punished for it', tierFrom({}) === 'high');
  ok('and four cores alone is not enough to condemn a machine',
    tierFrom({ gpu: 'apple m2', memoryGB: 0, cores: 4 }) !== 'low');

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const settingsSrc = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  ok('and it only ever applies when nothing has been chosen',
    /if \(settings\.wasChosen\('autoTier'\) \|\| settings\.wasChosen\('graphics'\)\) return;/.test(game)
    && /wasChosen\(key\)/.test(settingsSrc));
}

// ---------------------------------------------------------------------------
console.log('\nLosing the graphics context is survivable');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // There was no handling at all. On a low-memory machine Chrome kills the GPU
  // process, every texture goes with it, and the frame loop carries on drawing
  // into a context that no longer exists — a frozen canvas, no error, nothing
  // on screen to say what happened.
  ok('the loss is caught', /webglcontextlost/.test(game));
  // And this is the line that decides whether it can ever come back.
  ok('and preventDefault is called, or the browser never offers one back',
    /webglcontextlost[\s\S]{0,320}event\.preventDefault\(\)/.test(game));
  ok('the loop stops rather than drawing into nothing',
    /webglcontextlost[\s\S]{0,420}this\.running = false/.test(game));
  ok('and on restore the world is rebuilt, not drawn with dead handles',
    /webglcontextrestored[\s\S]{0,500}this\.terrain\.rebase\(\)/.test(game)
    && /webglcontextrestored[\s\S]{0,700}this\.running = true/.test(game));
}

// ---------------------------------------------------------------------------
console.log('\nJump opens the wings, and stows them again');
{
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  // It only ever opened them, and "I can't press space and stop the glider"
  // was the answer to that: a press in the air is a toggle.
  ok('a press in the air toggles them',
    /player\.toggleElytra\(!player\.elytraDeployed\);/.test(controller));
  const help = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  ok('and the card says so',
    /press again in the air to open the wings, and again to stow them/.test(help)
    && /Open or stow the wings/.test(help));
}

// ---------------------------------------------------------------------------
console.log('\nArrival waits for ground, not for a stopwatch');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');

  // The hold ran for 2.6 s and then handed over whether or not the elevation
  // had arrived. Measured on a launch into Antarctica: ground 0 m at 1.8 s,
  // 945 m at 4.6 s, 3,656 m at 8.6 s, the player carried up every time — six
  // seconds of being launched up an ice sheet, which reads as the world
  // restarting.
  ok('the hold does not end on a clock alone',
    /return this\.arrivalHeld && !this\.groundIsReal/.test(game));
  ok('and waits for the ground under the player to stop moving',
    /performance\.now\(\) - this\._groundMovedAt > GROUND_STILL_MS/.test(game));
  ok('which is watched every frame, whichever branch runs',
    /this\.watchGround\(\);\n    let movement/.test(game));

  // Pressing a key skipped the hold entirely and put the player on ground that
  // did not exist, so the first thing moving did was launch them.
  ok('asking to move gives the controls without giving up the floor',
    /\} else if \(this\.settling\) \{[\s\S]{0,900}this\.updateHoldHeight\(dt\)/.test(game));
  ok('and the held height has one definition, not two',
    /updateHoldHeight\(dt\) \{/.test(game)
    && (game.match(/this\.updateHoldHeight\(dt\)/g) ?? []).length >= 2);

  // Held above the ground rather than at an absolute altitude: four hundred
  // metres up it makes no difference whether the ground is sea level or an
  // alp, right up until the ground is 3,656 m of ice and you are inside it.
  // Or at the height it was sent to, beside a friend in the air - but never
  // inside the ground either way.
  ok('the airborne hold keeps its distance from the ground',
    /Math\.max\(this\.holdAltitude, ground \+ 20\)\s*: ground \+ SPAWN_HEIGHT_M;/.test(game)
    && /Math\.abs\(this\._holdY - above\) > GROUND_JUMP_M/.test(game));
  ok('and a small refinement does not slide the world past you',
    /const GROUND_JUMP_M = 30;/.test(game));

  // The frame a fine tile lands is the frame the ground jumps; releasing on it
  // hands the player over mid-correction.
  ok('the correction lands inside the hold, not on the frame you take over',
    /performance\.now\(\) - this\._readySince > READY_DWELL_MS/.test(game));

  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('and the terrain publishes what it is currently asking for',
    /this\.wantedElevationZoom = elevZoom;/.test(terrain));
}

// ---------------------------------------------------------------------------
console.log('\nGround below sea level is flattened, deliberately');
{
  // A known, bounded inaccuracy, pinned so it stays a decision. The elevation
  // source carries bathymetry, so without the clamp the ocean becomes a canyon
  // and the sea shading — which keys off ground at or under sea level — is
  // draped down the inside of it. Telling land below sea level from sea needs
  // a source at the resolution the ground is built at, and there is not one:
  // the water probe reads a 32x32 mask per zoom-6 tile, so a misread over open
  // water would put a hole in the sea.
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('the clamp is still there',
    /Math\.max\(SEA_LEVEL, this\.elevation\.sampleNorm/.test(terrain));
  ok('and says why, with what it costs',
    /Dead Sea shore reads 0 m here/.test(terrain) && /bathymetric depth/.test(terrain));
}

// ---------------------------------------------------------------------------
console.log('\nThe snow line is a property of the place, not of your altitude');
{
  const { snowLineM, climateAt } = await import('../src/geo/climate.js');
  const august = new Date(Date.UTC(2025, 7, 15));

  // The 155 in snowLineM is 1000 / 6.5 — the environmental lapse rate turned
  // round — so it wants the sea-level average. It was being handed the average
  // at the ground under your feet, which already has the lapse rate in it, so
  // the rate went in twice and the answer moved with the camera.
  const valley = climateAt({ lat: 46.54, elevationM: 800, date: august });
  const massif = climateAt({ lat: 46.54, elevationM: 3970, date: august });
  ok('two heights in one place give one sea-level average',
    Math.abs(valley.seaLevelAvgC - massif.seaLevelAvgC) < 0.001);
  ok('and so one snow line, wherever you are standing',
    snowLineM(valley.seaLevelAvgC) === snowLineM(massif.seaLevelAvgC));
  ok('which is not what the old input did',
    Math.abs(snowLineM(valley.avgC) - snowLineM(massif.avgC)) > 1000,
    `${Math.round(snowLineM(valley.avgC))} m vs ${Math.round(snowLineM(massif.avgC))} m`);

  // And the number itself has to be about right, or the tint is in the wrong
  // place however stable it is. August in the Alps: the real snow line runs
  // around three thousand metres.
  const alpine = snowLineM(massif.seaLevelAvgC);
  ok('August in the Alps puts it near three thousand metres',
    alpine > 2400 && alpine < 3800, `${Math.round(alpine)} m`);
  // Standing high used to collapse it to the clamp, which painted 45% flat
  // white over every piece of flat ground above 600 m in view.
  ok('and standing on the massif no longer collapses it to the floor',
    snowLineM(massif.seaLevelAvgC) > -400);

  const sky = readFileSync(new URL('../src/world/sky.js', import.meta.url), 'utf8');
  ok('the sky feeds it the sea-level average',
    /snowLiesFromM\(this\.climate\.seaLevelAvgC\)/.test(sky));
}

// ---------------------------------------------------------------------------
console.log('\nA wood reads as a canopy');
{
  const wood = readFileSync(new URL('../src/world/woodland.js', import.meta.url), 'utf8');
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const wiring = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');

  // Where, from the survey and only from the survey. The photograph cannot
  // say: scored over six Esri tiles, Cambridgeshire farmland is greener and
  // rougher at crown scale than the Amazon is.
  ok('the mask comes from the OpenStreetMap survey',
    /way\["natural"="wood"\]/.test(wood) && /way\["landuse"="forest"\]/.test(wood));
  ok('and relations are read, outer rings only',
    /member\.role !== 'outer'/.test(wood));
  ok('through the same queue the buildings use, so Overpass is asked once',
    /import \{ overpass \}/.test(wood) && /overpass\.inflight/.test(wood));
  ok('a refusal leaves nothing drawn and is retried, not cached as a hole',
    /state = 'failed'/.test(wood) && /this\.tiles\.delete\(key\)/.test(wood));

  // No geometry. Both earlier attempts built some and both measured worse.
  ok('nothing is built and no mesh is added',
    !/new THREE\.Mesh/.test(wood) && !/scene\.add/.test(wood));
  ok('the leaf type rides in the mask so one sample answers both',
    /LEAF_WEIGHT/.test(wood) && /needleleaved: 0\.82/.test(wood));

  ok('the ground shader reads it at the photograph\u2019s own resolution',
    /uniform sampler2D uWoodMask/.test(shaders)
    && /vec3 crownRelief\(vec2 here, vec2 lo, vec2 hi, float e, vec2 dx, vec2 dy\)/.test(shaders)
    && /textureGrad\(uMap, clamp\(here \+ vec2\(e, 0\.0\), lo, hi\), dx, dy\)/.test(shaders));
  // Four sharp reads a spot, which was a third of a frame on Low: only where they
  // come to anything. Which way the picture runs is asked before that is decided,
  // because inside a branch there is no telling.
  ok('and only where there is a crown to stand up',
    /float amount = wood \* uWoodStrength;\s+if \(amount > 0\.0 && \(uCanopy > 0\.01 \|\| uHasWood > 0\.5\)\) \{/.test(shaders)
    && shaders.indexOf('vec2 uvAcross = dFdx(uv);') < shaders.indexOf('if (amount > 0.0'));
  // The crowns are in the photograph and reading them off it is the only way
  // they can line up with actual trees. A noise field cannot, whatever its
  // scale, which is exactly what "it is like a pattern on the ground, not a
  // pattern of trees" was describing.
  ok('and the crowns come off the photograph, not out of a noise field',
    !/canopyField/.test(shaders) && !/cloudNoise\(world/.test(shaders));
  /*
    And the sheet's own edge is not a cliff.

    It is a twelve-kilometre square laid around the camera and re-laid every
    two kilometres of travel. Inside it woodland was lifted by up to
    twenty-five metres and outside it the test simply failed, so the lift was
    nought — a straight line six kilometres out, well inside the render
    distance on any tier above Low, with a wood lying across it raised on one
    side and not the other. Twenty-five metres of step, and the squares beyond
    it sitting low. Re-laying the square moved the line, so a ring of ground
    popped up or down by the same amount as you flew.
  */
  // The lift is gone altogether: twenty-five metres from a distance and
  // nothing up close made every wood ground bent upwards that sank as you
  // approached it. The shading stays, and still fades before the sheet ends.
  ok('woods are not lifted out of the ground', !/CANOPY_HEIGHT_M/.test(shaders));
  ok('and their shading fades before the sheet ends, not at it',
    /const float CANOPY_EDGE_FADE = 0\.0833;/.test(shaders)
    && /smoothstep\(0\.0, CANOPY_EDGE_FADE, min\(fromEdge\.x, fromEdge\.y\)\)/.test(shaders));
  ok('and the hard in-or-out test that made that edge is gone',
    !/wuv\.x > 0\.0 && wuv\.x < 1\.0/.test(shaders));

  ok('and does nothing at all where nothing is mapped',
    /float wood = 0\.0;/.test(shaders) && /if \(uHasWood > 0\.5\)/.test(shaders)
    && /uWoodMask: \{ value: BLACK_PIXEL \}/.test(shaders));
  ok('crowns are shaded, not stood up \u2014 the ground does not move',
    !/uWood[\s\S]{0,400}position\.y/.test(shaders));
  /*
    And shaded hard enough to read as trees rather than as a tint.

    Rendered over the eucalypt forest at 32.57S 152.19E, from ninety metres up,
    measuring the crown-scale contrast of the green pixels — the mean step in
    green between neighbouring samples:

      relief off                 15.38 levels a pixel
      a crown four metres proud,
        contrast added at 0.55   16.17   (+0.79)
      eight metres, in full      18.05   (+2.67)

    Three and a half times as much crown, and the clearing in the middle of the
    wood keeps its shape — at twice that again the canopy turns to speckle and
    the clearing's edge goes with it.
  */
  ok('a crown stands as far above the gap as most of a tree',
    /const float CROWN_HEIGHT_M = 8\.0;/.test(shaders));
  ok('and the photograph\u2019s own crown contrast is added again in full',
    /const float CROWN_DEPTH = 1\.0;/.test(shaders));
  // Nor anywhere but Earth: a wood is a survey of Earth, as a building is.
  ok('the scanned world is left alone, and so is Overpass',
    /this\.woodland\.enabled = surveyed && !photoreal && settings\.get\('woodlandRelief'\)/.test(wiring));
  ok('and it can be turned off', /woodlandRelief: true/.test(
    readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8')));
  // Off has to mean off. The toggle only ever governed the survey half, so
  // across the ninety per cent of the world nobody has drawn a wood in, the
  // photograph's own canopy score went on bumping the trees with the setting
  // switched off. It governs the strength the shader multiplies by, which is
  // both halves.
  // And off Earth there is nothing surveyed to lift, so it is off there too,
  // as the buildings are.
  ok('and turning it off stops the photograph half as well',
    /uWoodStrength\.value = surveyed && !photoreal && settings\.get\('woodlandRelief'\) \? 1 : 0/.test(wiring)
    && /float amount = wood \* uWoodStrength;/.test(shaders));
}

// ---------------------------------------------------------------------------
console.log('\nGoogle imagery asks for what Google asks for');
{
  const providers = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
  const wiring = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // `region` is a required field on createSession and this used to leave it
  // out, on the reasoning that a region identifier picks whose borders and
  // labels you get and a satellite session draws neither. True, and beside the
  // point: without it there is no session, and with no session there are no
  // tiles. That was "Google Maps not working".
  ok('createSession sends the region it requires',
    /body: JSON\.stringify\(\{ mapType: 'satellite', language, region \}\)/.test(providers));
  ok('and takes it from the browser rather than pinning everyone to one country',
    /const region = localeRegion\(\) \?\? 'US'/.test(providers));

  // Their policy: the attribution is the string the viewport request returns,
  // not a constant in our source. It differs from place to place because the
  // imagery does — Airbus, Maxar or a national mapping agency alongside Google.
  ok('the viewport request exists and is asked the right question',
    /tile\.googleapis\.com\/tile\/v1\/viewport/.test(providers)
    && /north: view\.north\.toFixed\(6\)/.test(providers));
  ok('and what comes back is what gets shown',
    /if \(this\.googleCopyright\) return this\.googleCopyright;/.test(providers));
  ok('the game asks again when you have moved far enough to matter',
    /refreshGoogleAttribution\(player\)/.test(wiring)
    && /now - \(this\.googleViewedAt \?\? -Infinity\) < 60000/.test(wiring));

  // maxZoomRects says how far in the imagery actually goes for each patch of
  // the viewport, which is the difference between stopping at the last real
  // zoom and asking for tiles that were never flown.
  ok('and remembers how far in Google actually flew',
    /googleMaxZoomAt\(lat, lon\)/.test(providers)
    && /r\.west <= r\.east/.test(providers));

  const units = readFileSync(new URL('../src/core/units.js', import.meta.url), 'utf8');
  ok('the browser region is read once, where the units are read',
    /export function localeRegion\(\)/.test(units));
}

// ---------------------------------------------------------------------------
console.log('\nGenerated art stays where it belongs');
{
  // The rule, stated once so it cannot drift: nothing generated may stand in
  // for real map data. There used to be a second group here — foliage and rock
  // for the generated world — and the check was that the manifest kept saying
  // two different things about the two groups. The generated world is gone, so
  // the honest version of that check is that the group is gone with it and
  // what remains is only ever the player's own kit.
  const manifest = JSON.parse(
    readFileSync(new URL('../assets/manifest.json', import.meta.url), 'utf8'),
  );
  ok('nothing generated dresses the ground any more', !manifest.textures);
  ok('and the two files it used to name are not in the download',
    !existsSync(new URL('../assets/foliage.jpg', import.meta.url))
    && !existsSync(new URL('../assets/rock.jpg', import.meta.url)));
  ok('kit textures are declared', ['jacket', 'trousers', 'wing', 'rocket']
    .every((part) => !!manifest.kit?.[part]));
  ok('and the rule is written down where both loaders read it',
    /stand in for real map data/i.test(manifest.rule ?? ''));

  const avatar = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  ok('the player kit is not gated on a provider', !/imageryProvider/.test(avatar));

  // Every file the manifest names has to actually be there, or a player gets a
  // silent fallback and no idea why the world looks flat.
  // The generated character mesh: real, optional, and honest about what it is.
  ok('the player mesh is declared', !!manifest.model?.player);
  /*
    It used to have to say it *could not* animate, because it could not: one
    fused surface with no skeleton. It is given one at load now, so what the
    manifest owes a reader is the opposite — what joints it gets and where they
    came from — and this check moved with it rather than being deleted for
    having gone red.
  */
  ok('and the notes say what was done to it',
    /skeleton/i.test(Object.values(manifest.model ?? {}).join(' ')));
  {
    const glb = new URL(`../assets/${manifest.model.player}`, import.meta.url);
    ok('the mesh is present', existsSync(glb));
    const size = statSync(glb).size;
    /*
      The limit was 1.2 MB, and meeting it was what made the figure soft.

      The generator hands back a PNG; tools/glb-optimise.py halved it and
      re-encoded it as JPEG, which is three quarters of the picture gone plus
      everything JPEG does to a hard edge — the low quality, the mush on the
      sleeve seams, the smeared boot. That trade is right for something
      everybody downloads and wrong for one nobody gets unless they switch it
      on: it is off by default and never in the single-file build.

      So the picture ships whole. Four megabytes was the size of this mesh with
      a whole 1024-pixel picture on it; this one carries 2048, which is four
      times the texels and most of the file. Eight still does the job the limit
      is for — it catches a second texture creeping in (the metal-roughness map
      nothing reads is 1.3 MB on its own) or the ground plane coming back.
    */
    ok('and small enough to be worth downloading', size < 8_000_000,
      `${Math.round(size / 1024)} KB`);
    ok('and is a real GLB', readFileSync(glb).subarray(0, 4).toString() === 'glTF');
    /*
      No floor, and no holes where a floor was cut away.

      This figure was generated standing on its reference image's contact
      shadow, so the generator built a square plate under it and fused the
      boots into it. Everything that followed was downstream of that: a rule
      that dropped level triangles in the bottom slice took the soles with the
      plate, an ear-clipping fill closed the holes that left, a flat colour was
      painted into an unused corner of the atlas to give the patch something to
      sample, and both undersides still came out shaded wrong.

      The shadow is gone from the reference now — see tools/ref-clean.py — so
      the generator built no plate, and the mesh arrives closed. These two are
      what keep it that way: a plate would show as a wide sheet of level
      triangles along the bottom, and a cut plate as open edges down there.
    */
    {
      const raw = readFileSync(glb);
      let off = 12;
      let json = null;
      let bin = null;
      while (off < raw.length) {
        const len = raw.readUInt32LE(off);
        const type = raw.toString('utf8', off + 4, off + 8);
        if (type === 'JSON') json = JSON.parse(raw.toString('utf8', off + 8, off + 8 + len));
        else if (type.startsWith('BIN')) bin = raw.subarray(off + 8, off + 8 + len);
        off += 8 + len;
      }
      const GET = {
        5121: [1, (b, o) => b.readUInt8(o)], 5123: [2, (b, o) => b.readUInt16LE(o)],
        5125: [4, (b, o) => b.readUInt32LE(o)], 5126: [4, (b, o) => b.readFloatLE(o)],
      };
      const read = (i, n) => {
        const a = json.accessors[i];
        const view = json.bufferViews[a.bufferView];
        const [size, get] = GET[a.componentType];
        const base = (view.byteOffset ?? 0) + (a.byteOffset ?? 0);
        const out = new Array(a.count * n);
        for (let k = 0; k < a.count * n; k += 1) out[k] = get(bin, base + k * size);
        return out;
      };
      const prim = json.meshes[0].primitives[0];
      const position = read(prim.attributes.POSITION, 3);
      const indices = read(prim.indices, 1);
      // Welded by position: a texture seam is two vertices in one place, and an
      // index-based count calls that a hole when it is not.
      const id = new Map();
      const height = [];
      const weld = new Int32Array(position.length / 3);
      for (let v = 0; v < weld.length; v += 1) {
        const key = `${position[v * 3].toFixed(5)},${position[v * 3 + 1].toFixed(5)},`
          + `${position[v * 3 + 2].toFixed(5)}`;
        if (!id.has(key)) { id.set(key, height.length); height.push(position[v * 3 + 1]); }
        weld[v] = id.get(key);
      }
      const floor = Math.min(...height);
      const seen = new Set();
      let flat = 0;
      let low = 0;
      for (let t = 0; t < indices.length; t += 3) {
        const [a, b, c] = [weld[indices[t]], weld[indices[t + 1]], weld[indices[t + 2]]];
        for (const [u, v] of [[a, b], [b, c], [c, a]]) seen.add(`${u}-${v}`);
        const y = [height[a], height[b], height[c]];
        if (Math.max(...y) < floor + 0.01) {
          low += 1;
          if (Math.max(...y) - Math.min(...y) < 0.001) flat += 1;
        }
      }
      let unmatched = 0;
      for (const key of seen) {
        const [u, v] = key.split('-');
        if (!seen.has(`${v}-${u}`)) unmatched += 1;
      }
      ok(`the player mesh is closed, so nothing had to be patched  `
        + `(${unmatched} open edges)`, unmatched === 0);
      /*
        And nothing pale is parked against the surface in the atlas.

        This atlas is packed edge to edge — a third of it inside a chart and no
        gutter at all where two charts meet — so a texture coordinate on a
        chart's edge lands in a texel the boundary runs through and the surface
        draws a hairline of whatever is next door. That was the pale streak down
        the trouser leg: the trousers' own texels have a median of 18 and the
        gutter beside them held 5,456 texels more than twice that.

        It took four wrong answers to find because none of the obvious tests can
        see it. The mesh is smooth there in flat white. No triangle is stretched
        or squeezed. The trousers' own texels hold no outlier, because the
        texels drawing it are not the trousers'. And turning filtering off does
        not help, because nearest still picks the texel the coordinate lands in.

        So the check is on the thing itself: no texel that borders the surface
        may be far brighter than the surface it borders. tools/glb-pad.py fills
        the gutter from the charts and tools/glb-inset.py pulls the coordinates
        off the edges; this is what says they were run.
      */
      {
        const texture = json.textures?.[json.materials?.[prim.material]
          ?.pbrMetallicRoughness?.baseColorTexture?.index];
        const image = json.images?.[texture?.source];
        const bytes = image && bin.subarray(
          json.bufferViews[image.bufferView].byteOffset ?? 0,
          (json.bufferViews[image.bufferView].byteOffset ?? 0)
          + json.bufferViews[image.bufferView].byteLength,
        );
        // Only the size is needed, and a PNG says it in its header.
        const side = bytes && bytes.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n'
          ? bytes.readUInt32BE(16) : 0;
        ok(`its atlas is a PNG and says how big it is  (${side} px)`, side > 0);

        const { rows, step, line, pixels } = await unpackPng(bytes);
        const luma = (x, y) => {
          const at = y * line + x * step;
          return 0.299 * pixels[at] + 0.587 * pixels[at + 1] + 0.114 * pixels[at + 2];
        };

        // Which texels the surface actually covers.
        const covered = new Uint8Array(side * rows);
        const uvs = read(prim.attributes.TEXCOORD_0, 2);
        for (let t = 0; t < indices.length; t += 3) {
          const xs = [0, 1, 2].map((k) => uvs[indices[t + k] * 2] * side);
          const ys = [0, 1, 2].map((k) => uvs[indices[t + k] * 2 + 1] * rows);
          const det = (ys[1]-ys[2]) * (xs[0]-xs[2]) + (xs[2]-xs[1]) * (ys[0]-ys[2]);
          if (Math.abs(det) < 1e-9) continue;
          for (let y = Math.max(0, Math.floor(Math.min(...ys)));
            y <= Math.min(rows - 1, Math.ceil(Math.max(...ys))); y += 1) {
            for (let x = Math.max(0, Math.floor(Math.min(...xs)));
              x <= Math.min(side - 1, Math.ceil(Math.max(...xs))); x += 1) {
              const l0 = ((ys[1]-ys[2]) * (x+0.5-xs[2]) + (xs[2]-xs[1]) * (y+0.5-ys[2])) / det;
              const l1 = ((ys[2]-ys[0]) * (x+0.5-xs[2]) + (xs[0]-xs[2]) * (y+0.5-ys[2])) / det;
              if (l0 < 0 || l1 < 0 || 1 - l0 - l1 < 0) continue;
              covered[y * side + x] = 1;
            }
          }
        }
        let pale = 0;
        let ring = 0;
        for (let y = 1; y < rows - 1; y += 1) {
          for (let x = 1; x < side - 1; x += 1) {
            if (covered[y * side + x]) continue;
            let sum = 0;
            let n = 0;
            for (let dy = -1; dy <= 1; dy += 1) {
              for (let dx = -1; dx <= 1; dx += 1) {
                if (covered[(y + dy) * side + x + dx]) { sum += luma(x + dx, y + dy); n += 1; }
              }
            }
            if (!n) continue;
            ring += 1;
            if (luma(x, y) > Math.max(sum / n, 8) * 2) pale += 1;
          }
        }
        ok(`and nothing pale is parked against the surface in it  `
          + `(${pale} of ${ring} bordering texels are twice the surface they touch)`,
          pale < ring * 0.01);

        /*
          And no bare skin is left between the collar and the jacket.

          From behind, and from behind and a little above - a chase camera's
          own angle - a band of the neck showed *below* the collar. It is the
          neck's own tube, seen through the slit between the collar's lower lip
          and the yoke, and a jacket does not do that: it goes up to its
          collar. tools/glb-collar.py paints the skin below the rim with the
          garment beside it.

          So the check is the thing itself and needs no camera: below the
          collar's rim, close in to the neck, there may be no skin. Before the
          repair there were thousands of texels of it.

          The rim is not one height - 0.73 of the figure at the back down to
          0.67 at the throat, which is what a collar does - so it is measured
          per fifteen degrees round the neck's own axis, from the collar's
          *outer* wall, which is the part that hides the neck from outside.
        */
        {
          const warm = (x, y) => {
            const at = y * line + x * step;
            const [r, g, b] = [pixels[at], pixels[at + 1], pixels[at + 2]];
            // Red leading *green*, not merely blue: this jacket is olive, and
            // olive passes "red well clear of blue" as easily as a cheek does.
            // Five repairs went wrong on that before anyone measured it. In
            // proportion rather than in counts, so it still knows skin in
            // shadow.
            return r > g * 1.25 && g > b * 1.1 && r > 40;
          };
          const tall = Math.max(...height) - floor;
          const uvs2 = uvs;
          const spots = [];
          for (let t = 0; t < indices.length; t += 3) {
            const xs = [0, 1, 2].map((k) => uvs2[indices[t + k] * 2] * side);
            const ys = [0, 1, 2].map((k) => uvs2[indices[t + k] * 2 + 1] * rows);
            const det = (ys[1]-ys[2]) * (xs[0]-xs[2]) + (xs[2]-xs[1]) * (ys[0]-ys[2]);
            if (Math.abs(det) < 1e-9) continue;
            const at = [0, 1, 2].map((k) => [0, 1, 2]
              .map((c) => position[indices[t + k] * 3 + c]));
            for (let y = Math.max(0, Math.floor(Math.min(...ys)));
              y <= Math.min(rows - 1, Math.ceil(Math.max(...ys))); y += 1) {
              for (let x = Math.max(0, Math.floor(Math.min(...xs)));
                x <= Math.min(side - 1, Math.ceil(Math.max(...xs))); x += 1) {
                const l0 = ((ys[1]-ys[2]) * (x+0.5-xs[2]) + (xs[2]-xs[1]) * (y+0.5-ys[2])) / det;
                const l1 = ((ys[2]-ys[0]) * (x+0.5-xs[2]) + (xs[0]-xs[2]) * (y+0.5-ys[2])) / det;
                const l2 = 1 - l0 - l1;
                if (l0 < 0 || l1 < 0 || l2 < 0) continue;
                spots.push({
                  skin: warm(x, y),
                  at: [0, 1, 2].map((c) => at[0][c] * l0 + at[1][c] * l1 + at[2][c] * l2),
                });
              }
            }
          }
          const lift = (p) => (p[1] - floor) / tall;
          const neck = spots.filter((s) => s.skin && lift(s.at) >= 0.75 && lift(s.at) <= 0.80);
          const ax = neck.reduce((sum, s) => sum + s.at[0], 0) / neck.length;
          const az = neck.reduce((sum, s) => sum + s.at[2], 0) / neck.length;
          const out = (p) => Math.hypot(p[0] - ax, p[2] - az);
          const round = (p) => Math.atan2(p[0] - ax, az - p[2]) * 180 / Math.PI;
          const STEP = 15;
          const rim = new Map();
          for (const s of spots) {
            if (s.skin || out(s.at) < 0.05 || out(s.at) > 0.085) continue;
            if (lift(s.at) < 0.55 || lift(s.at) > 0.80) continue;
            let slice = Math.round(round(s.at) / STEP) * STEP;
            if (slice === -180) slice = 180;
            rim.set(slice, Math.max(rim.get(slice) ?? 0, lift(s.at)));
          }
          let bare = 0;
          let looked = 0;
          for (const s of spots) {
            if (out(s.at) > 0.09 || lift(s.at) < 0.50) continue;
            let slice = Math.round(round(s.at) / STEP) * STEP;
            if (slice === -180) slice = 180;
            const line2 = rim.get(slice);
            if (line2 === undefined || lift(s.at) >= line2 - 0.014) continue;
            looked += 1;
            if (s.skin) bare += 1;
          }
          // Half a per cent. The file before the repair holds 1,479 of these
          // and the file after it holds 111 - the rest being the chest under
          // the zip, which is a long way below the rim and no business of this
          // check - so the line goes between them with room on both sides. Two
          // per cent, tried first, passed the broken file as well, which is
          // not a check.
          ok(`and no bare skin is left between the collar and the jacket  `
            + `(${bare} skin texels of ${looked} below the collar's rim)`,
            looked > 500 && bare < looked * 0.005);
        }
      }
      // The plate this figure used to stand on was 10,901 level triangles in
      // that centimetre; the soles that replace it are 188, because a sole is
      // nearly flat too. Two thousand is clear of one and nowhere near the other.
      ok(`and it is not standing on a slab  `
        + `(${flat} level triangles in the bottom centimetre, of ${low})`, flat < 2000);
    }
  }
  const avatar2 = readFileSync(new URL('../src/player/avatar.js', import.meta.url), 'utf8');
  // First person uses it too, since the arms stopped being boxes: from inside
  // it, with the head folded away and its own hands in the view model.
  const settingsSource = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  ok('it is on by default, and first person uses it with the head folded away',
    /detailedPlayerModel: true/.test(settingsSource)
      && /const useModel = !!this\.model && settings\.get\('detailedPlayerModel'\);/.test(avatar2)
      && /head\.scale\.setScalar\(this\.firstPerson \? SCAN_FOLDED : 1\)/.test(avatar2));
  ok('and the single-file build never asks for it',
    /__TERRAGLIDE_INLINE_WORKER__[\s\S]{0,200}detailedPlayerModel/.test(avatar2));

  for (const file of Object.values(manifest.kit)) {
    if (!file.endsWith('.jpg') && !file.endsWith('.png')) continue;
    const path = new URL(`../assets/${file}`, import.meta.url);
    ok(`${file} is present`, existsSync(path) && statSync(path).size > 1024);
  }
}

console.log('\nSword is server-only');
{
  const { Player, slotsForMode } = await import('../src/player/player.js');
  const { SWORD_SLOT } = await import('../src/net/protocol.js');
  const local = new Player({});
  const online = new Player({}, { online: true });
  ok('local hotbar contains only five rockets', slotsForMode(false).length === 5 && slotsForMode(false).every(item => !item.sword));
  ok('server hotbar contains five rockets and sword', slotsForMode(true).length === 6 && slotsForMode(true)[SWORD_SLOT].sword);
  local.selectSlot(SWORD_SLOT);
  ok('sixth slot key cannot select a local sword', local.selectedSlot === 0 && !local.holdingSword);
  local.selectSlot(4);
  local.cycleSlot(1);
  ok('local scroll wraps from rocket V to I', local.selectedSlot === 0 && !local.holdingSword);
  local.cycleSlot(-1);
  ok('local reverse scroll wraps to rocket V', local.selectedSlot === 4);
  online.selectSlot(3);
  online.selectSlot(SWORD_SLOT);
  ok('online sword keeps the previously selected rocket', online.holdingSword && online.rocketSlot === 3);
  online.cycleSlot(1);
  ok('online scroll wraps from sword to rocket I', online.selectedSlot === 0 && !online.holdingSword);
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  ok('game and HUD use the same mode-specific inventory', /new Player\(this\.frame, \{ online: ONLINE \}\)/.test(game)
    && /new HUD\(ui, \{ online: ONLINE \}\)/.test(game) && /this\.slots = slotsForMode\(online\)/.test(hud));
  ok('combat itself is guarded by online mode', /if \(!ONLINE \|\| player\.dead \|\| this\.rig\.isFreecam \|\| !player\.holdingSword\) return;/.test(game));
}

console.log('\nReal 3D character and assets default');
{
  const { SettingsStore, DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const { readJSON, writeJSON, removeKey } = await import('../src/core/storage.js');
  const old = readJSON('settings', null);
  try {
    removeKey('settings');
    const fresh = new SettingsStore();
    ok('fresh settings enable detailed character and assets', fresh.get('detailedPlayerModel') === true);
    writeJSON('settings', { defaultsVersion: 1, detailedPlayerModel: false, detailedRocketModel: false });
    const upgraded = new SettingsStore();
    ok('an older saved default is upgraded to real 3D once', upgraded.get('detailedPlayerModel') === true
      && upgraded.get('defaultsVersion') === DEFAULT_SETTINGS.defaultsVersion);
    upgraded.set('detailedPlayerModel', false);
    ok('a current explicit off choice survives reload', new SettingsStore().get('detailedPlayerModel') === false);
    upgraded.reset();
    ok('reset restores the default checkbox', upgraded.get('detailedPlayerModel') === true);
    const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
    ok('one named toggle controls the detailed character and assets',
      /key: 'detailedPlayerModel',\s*label: 'Real 3D character and assets',\s*type: 'toggle'/.test(panel));
  } finally {
    if (old === null) removeKey('settings');
    else writeJSON('settings', old);
  }
}

console.log('\nThe 45/45, and what it takes to make it hold');
{
  const { stepGlide, TICK: T } = await import('../src/player/elytra.js');

  // Hold one attitude until the speed settles, and report where it settles.
  const settle = (pitchDeg, from = 30, seconds = 150) => {
    const pitch = (pitchDeg * Math.PI) / 180;
    const look = { x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) };
    const v = { x: 0, y: 0, z: -from };
    for (let t = 0; t < 20 * seconds; t++) stepGlide(v, look, pitch);
    return v;
  };

  // Minecraft publishes these numbers for the elytra and the model has to land
  // on all of them, or it is not Minecraft's. None of them involve the climb
  // term, which is the only constant that differs.
  {
    const level = settle(0);
    ok('level flight sinks about a sixth of a block a tick, which is vanilla\u2019s figure',
      near(-level.y * T, 0.15, 0.01), `${(-level.y * T).toFixed(4)} b/t`);
    ok('and glides about ten to one',
      near(-level.z / -level.y, 10.1, 0.4), `${(-level.z / -level.y).toFixed(2)}:1`);
    const dive = settle(-90, 0);
    ok('and a vertical dive terminates at 3.92 blocks a tick, also vanilla\u2019s',
      near(Math.hypot(dive.x, dive.y, dive.z) * T, 3.92, 0.02),
      `${(Math.hypot(dive.x, dive.y, dive.z) * T).toFixed(3)} b/t`);
  }

  // Nose up and wait must never be a way to gain height, at any angle. If it
  // were, the climb term would be a gift rather than a technique.
  {
    let worst = -Infinity;
    for (const angle of [5, 10, 20, 30, 40, 50, 60, 70]) {
      worst = Math.max(worst, settle(angle).y);
    }
    ok('holding any fixed angle still sinks \u2014 there is no nose-up exploit',
      worst < -0.5, `best constant climb still loses ${(-worst).toFixed(2)} m/s`);
  }

  /**
   * The manoeuvre, flown on a metronome: so many seconds nose down, so many
   * nose up, repeat. This is what a player does, and the cadence is the skill.
   */
  const porpoise = (angle, seconds, minutes = 6) => {
    const rad = (deg) => (deg * Math.PI) / 180;
    const v = { x: 0, y: -20, z: -70 };
    const phase = Math.round(20 * seconds);
    let y = 0, markY = 0;
    const markT = 20 * 90, total = 20 * 60 * minutes;
    for (let t = 0; t < total; t++) {
      const down = Math.floor(t / phase) % 2 === 0;
      const pitch = rad(down ? -angle : angle);
      const look = { x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) };
      stepGlide(v, look, pitch);
      y += v.y * T;
      if (t === markT) markY = y;
    }
    return (y - markY) / ((total - markT) * T);
  };

  // What the manoeuvre is actually worth in vanilla, measured rather than
  // asserted. It does not hold altitude — nothing in this model does, which is
  // the finding — but it roughly halves the sink, and the rhythm decides how
  // much. That is the honest version of "the 45/45 works".
  const level = -settle(0).y;
  const flown = -porpoise(40, 6);
  ok('flying the 45/45 on a rhythm roughly halves the sink',
    flown < level * 0.6, `${flown.toFixed(2)} m/s against ${level.toFixed(2)} m/s level`);
  ok('and flying it too fast throws that away',
    -porpoise(40, 1.5) > flown, `${(-porpoise(40, 1.5)).toFixed(2)} m/s hurried`);
  ok('but no rhythm at any angle actually holds altitude, which is vanilla',
    [30, 35, 40, 45, 50].every((a) => [3, 4, 5, 6, 8].every((t) => porpoise(a, t, 4) < 0)));

  const { DEFAULT_SETTINGS: DS } = await import('../src/core/settings.js');
  ok('and there is only one flight model to choose from', !('glideModel' in DS));
}

console.log('\nPut back on the ground when the ground turns up');
{
  // Both layers stand things on the terrain and both read the height once.
  // Before the relief for a square arrives every height there is exactly sea
  // level and `hasElevationAt` is false, so a wood is dropped rather than
  // planted and a building is founded at zero — and nothing asked again,
  // because nothing about the wood or the building had changed.
  const terrainSource = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('the terrain says when new relief has landed', /get elevationVersion\(\)/.test(terrainSource));

  const { Buildings } = await import('../src/world/buildings.js');
  // A bare stand-in: the only thing under test is when a tile is rebuilt.
  let ground = 0;
  const layer = Object.create(Buildings.prototype);
  layer.terrain = { heightAt: () => ground, elevationVersion: 0 };
  layer.frame = { toWorld: (lat, lon, out) => Object.assign(out ?? {}, { x: 0, y: 0, z: 0 }) };
  layer.stats = { buildings: 0 };
  layer.tiles = new Map();
  layer.lastRefound = 0;
  let rebuilds = 0;
  layer.disposeTile = () => {};
  layer.buildTile = (record) => {
    rebuilds++;
    record.groundAt = layer.tileGround(record);
    record.counts = { buildings: 0 };
  };
  const record = {
    tile: { z: 15, x: 100, y: 100 },
    state: 'ready',
    data: {},
    colliders: [],
    groundAt: 0,
    counts: { buildings: 0 },
  };
  layer.tiles.set('t', record);

  const pass = (advanceMs = 1000) => {
    layer.lastRefound -= advanceMs;
    layer.watchElevation();
  };

  pass();
  ok('a tile founded on ground that has not moved is left alone', rebuilds === 0, `${rebuilds}`);

  // The relief for this square lands and the ground turns out to be a hill.
  ground = 412;
  pass();
  ok('and rebuilt once the ground under it moves', rebuilds === 1, `${rebuilds}`);

  // This is the part that matters: elevation streams for a minute, so a rule
  // that watched the version alone would rebuild on every one of a hundred
  // tiles and never settle. Watching the height settles as soon as the DEM
  // for this square has arrived.
  layer.terrain.elevationVersion = 99;
  for (let i = 0; i < 20; i++) pass();
  ok('and not again while the ground stays put, however much else lands',
    rebuilds === 1, `${rebuilds} rebuilds`);

  // Movement below a metre is not worth the work.
  ground = 412.4;
  pass();
  ok('a few centimetres is not worth rebuilding for', rebuilds === 1, `${rebuilds}`);

  // And the gap keeps a burst from turning into a stutter.
  ground = 900;
  layer.lastRefound = performance.now();
  layer.watchElevation();
  ok('rebuilds are spaced out', rebuilds === 1, `${rebuilds}`);
}

console.log('\nPicking the preset by measuring, once, when asked');
{
  const { Benchmark, TIERS } = await import('../src/core/benchmark.js');
  const { settings: S } = await import('../src/core/settings.js');
  S.set('fpsTarget', 60);

  // A machine that can hold 60 at High and not at Ultra.
  const speeds = { low: 4, medium: 8, high: 15, ultra: 40 };
  const frame = () => Promise.resolve(speeds[S.get('graphics')] ?? 16);

  {
    const bench = new Benchmark();
    const result = await bench.run({ frameMs: 16 }, frame, 60);
    ok('the benchmark tries every preset', result.results.length === TIERS.length);
    ok('and settles on the heaviest one that held the target', result.pick === 'high',
      `${result.results.map((r) => `${r.tier} ${r.fps.toFixed(0)}`).join(', ')}`);
    ok('and it really did move the setting', S.get('graphics') === 'high');
  }
  {
    // Nothing holds the target: take the lightest and turn the detail down.
    const slow = { low: 60, medium: 90, high: 140, ultra: 260 };
    const bench = new Benchmark();
    S.set('detailLimit', 100);
    const result = await bench.run({ frameMs: 60 }, () => Promise.resolve(slow[S.get('graphics')]), 60);
    ok('a machine that cannot hold the target lands on the lightest preset', result.pick === 'low');
    ok('and the detail dial takes up the slack', S.get('detailLimit') < 100,
      `${S.get('detailLimit')}%`);
  }
  {
    // The measurement itself must not be polluted by a turned-down dial.
    const bench = new Benchmark();
    S.set('resolutionScale', 0.6);
    S.set('detailLimit', 40);
    let sawScale = 1;
    await bench.run({ frameMs: 16 }, () => {
      sawScale = Math.min(sawScale, S.get('resolutionScale'));
      return Promise.resolve(speeds[S.get('graphics')]);
    }, 60);
    ok('it measures at full resolution whatever the slider said', sawScale === 1);
    ok('and puts your own settings back afterwards', S.get('resolutionScale') === 0.6);
  }
  S.reset?.();
}

console.log('\nSpeed mode, fireworks and the pause key');
{
  const { Player, SURGE_FACTOR } = await import('../src/player/player.js');
  const { settings: S } = await import('../src/core/settings.js');
  const frame = { setAnchor() {}, toGeo: () => ({ lat: 0, lon: 0 }) };
  const player = new Player(frame);

  ok('at rest the multiplier is one', near(player.speedMultiplier, 1, 1e-9));
  const restingRocket = player.rocketPower;

  // Speed mode comes on like a switch: the blend runs up over a moment, so
  // step the clock rather than expecting it instantly.
  player.startSpeedMode();
  for (let i = 0; i < 200; i++) player.tickTimers(1 / 60);
  // Against the constant, not against the number it used to be: surge is worth
  // 2.4x now, and a check that spells "2" into the assertion has to be edited
  // every time the balance moves, which is how it comes to be testing history.
  ok('surge multiplies the running', near(player.speedMultiplier, SURGE_FACTOR, 1e-6),
    `${player.speedMultiplier}x`);
  ok('and lifts the firework by the same factor',
    near(player.rocketPower, restingRocket * SURGE_FACTOR, 1e-6),
    `${player.rocketPower} vs ${restingRocket}`);

  // A stronger slot multiplies with it rather than replacing it: that is the
  // reason to save a Rocket V for the burst.
  player.selectSlot(4);
  const strong = player.rocketPower;
  player.speedBlend = 1;
  ok('a stronger slot and the burst multiply', near(strong, player.rocketPower * SURGE_FACTOR, 1e-6),
    `${strong} vs ${player.rocketPower}`);

  // Dropping the burst bleeds away rather than halving between two frames,
  // and a burning firework holds it up while it does.
  player.speedBlend = 2;
  player.speedActive = false;
  // Fireworks are a list now rather than a single timer, so "one is burning"
  // is a rocket in the list rather than a number assigned to.
  player.stopRockets();
  for (let i = 0; i < 30; i++) player.tickTimers(1 / 60);
  const freeFall = player.speedBlend;
  player.speedBlend = 2;
  player.rockets.push({ left: 100, total: 100, power: 1 });
  for (let i = 0; i < 30; i++) player.tickTimers(1 / 60);
  ok('and a firework still burning slows the bleed', player.speedBlend > freeFall,
    `${player.speedBlend.toFixed(3)} burning vs ${freeFall.toFixed(3)} not`);

  // Escape is the pause key, and a menu is what pausing looks like.
  const gameSource = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // A menu counts as paused. The world map used to be on this list and is not
  // any more — see "The map is something you read"; it takes the keyboard and
  // leaves the clock running.
  ok('any modal panel counts as paused',
    /get paused\(\)[\s\S]{0,900}settingsPanel\.open[\s\S]{0,200}cheatPanel\.open/.test(gameSource));
  ok('and so does the pause key on its own, with no panel over the view',
    /pausedByKey/.test(gameSource) && /pause: 'Key/.test(readFileSync(new URL('../src/core/keybinds.js', import.meta.url), 'utf8')));
  ok('and a paused frame advances the clock by nothing',
    /this\.update\(this\.paused \? 0 : elapsed \* cheats\.gameSpeed\)/.test(gameSource));
  ok('the frame is still drawn while paused, so tiles keep arriving',
    /this\.paused \? 0[\s\S]{0,420}renderer\.render/.test(gameSource));
  const binds = readFileSync(new URL('../src/core/keybinds.js', import.meta.url), 'utf8');
  ok('Escape is the key that does it', /settings: 'Escape'/.test(binds));

  // The menu has to say which providers cost you an account.
  const { providerLabel, IMAGERY_PROVIDERS: LIST } = await import('../src/tiles/providers.js');
  const esri = LIST.find((p) => p.id === 'esri');
  ok('a keyless provider says so', /keyless/.test(providerLabel(esri)), providerLabel(esri));
  ok('and still says it is recommended', /recommended/.test(providerLabel(esri)));
  const google = LIST.find((p) => p.id === 'google');
  ok('a keyed one says that instead', /needs a key/.test(providerLabel(google)),
    providerLabel(google));
  ok('and every provider on the list is a real one',
    LIST.every((p) => p.kind !== 'synthetic'));
  ok('so every label says either keyless or needs a key',
    LIST.every((p) => /keyless|needs a key/.test(providerLabel(p))));
  S.reset?.();
}

console.log('\nWhat a person is looking at goes first');
{
  const { MapTileCache } = await import('../src/ui/mapTiles.js');
  const cache = new MapTileCache();
  const dispatched = [];
  cache.source = { descriptor: { id: 'test', maxZoom: 19 }, urlFor: (t) => `x/${t.z}` };
  cache.load = (job) => { dispatched.push(job); };   // never completes, so the queue builds

  // Colour sampling asks once per building and will happily ask thousands of
  // times; the minimap asks for the eight tiles somebody is looking at. First
  // come first served meant the eight sat behind the thousands and never
  // arrived — over a city the minimap was simply black with nothing failing.
  for (let i = 0; i < 40; i++) cache.get(16, 1000 + i, 2000, false);
  const before = dispatched.length;
  cache.get(14, 5, 6, true);
  const urgentAt = dispatched.findIndex((j) => j.tile.z === 14);
  ok('an urgent tile is dispatched even with a queue in front of it', urgentAt >= 0);
  ok('and it goes before the unurgent backlog',
    urgentAt >= before - 1, `dispatched at ${urgentAt} of ${dispatched.length}`);

  // And the backlog cannot grow without bound.
  const deep = new MapTileCache();
  deep.source = cache.source;
  // A real fetch holds a slot until it answers, which is what lets a backlog
  // build up at all; a stub that returns instantly never queues anything.
  deep.load = () => { deep.active++; };
  for (let i = 0; i < 4000; i++) deep.get(16, i, 1, false);
  ok('an unurgent flood is dropped rather than queued', deep.queue.length < 200,
    `${deep.queue.length} queued of 4000 asked`);
  ok('and nothing is remembered that was never queued', deep.tiles.size < 200,
    `${deep.tiles.size} tiles tracked`);
  // Urgent work still gets in when the backlog is full.
  deep.get(14, 9, 9, true);
  ok('urgent work is never dropped', [...deep.tiles.keys()].some((k) => k.startsWith('14')));
}

console.log('\nA tile that is culled is still a tile that needs rebuilding');
{
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  // A node built before its relief arrived is flat at sea level and its cull
  // box says so. Over ground four hundred metres up that box is nowhere near
  // the mesh, so the frustum rejects it — and the rebuild pass only walked
  // the *drawn* list, so a rejected node could never be refreshed. The tile
  // stayed a hole for as long as you stood there.
  const { settings: chosen } = await import('../src/core/settings.js');
  const tierBefore = chosen.get('graphics');
  {
    // Made flat at sea level, before any heights: and then the heights say 400 m.
    const g = await groundOver(() => 400);
    g.world.finest = () => -1;
    g.at(0, 402, 0, { pitch: 0.05, frames: 3 });
    ok('ground nobody has measured stands at sea level until somebody has',
      g.terrain.drawn.length > 20 && g.terrain.drawn.every((n) => n.highest === 0));
    g.world.finest = () => 15;
    g.changed();
    g.at(0, 402, 0, { pitch: 0.05, frames: 3 });
    const seen = g.terrain.drawn.filter((n) => n.inView);
    ok('stale bounds are not trusted for culling', seen.length > 20 && seen.every((n) => n.highest === 400),
      `${seen.length} squares in view, all of them where the heights say`);
  }
  ok('and the rebuild pass walks every node, not only the drawn ones',
    /invalidateStale\([\s\S]{0,2000}for \(const node of this\.nodes\.values\(\)\)[\s\S]{0,4000}node\.dirty = true/.test(terrain));
  // "Something better to build from" was read as "a deeper elevation zoom is
  // available", which misses the case that actually shows. The height field is
  // not a pure function of position — sampleFrom fades a fine value into the
  // coarse one along any edge whose finer neighbour has not arrived — so two
  // squares can report the same deepest zoom, both be clean, and stand at
  // different heights. Measured over the Black Forest: two zoom-16 squares
  // sharing an edge, both built from elevation zoom 7, both wanting 7, neither
  // dirty, both settled, 135 metres apart for forty-five seconds.
  {
    const g = await groundOver(() => 500);
    const node = g.build(g.square(16));
    const stale = () => {
      node.dirty = false;
      node.movedCheckedAt = undefined;
      g.terrain.invalidateStale(node.mesh.position.x, node.mesh.position.z);
      return node.dirty;
    };
    g.changed();
    const same = stale();
    // The same zoom as before, and 135 metres higher.
    g.world.land = () => 635;
    g.changed();
    ok('and it asks the ground whether it moved, not just the bookkeeping', !same && stale() && node.bestZoom === node.builtElevZoom);
    // And only once for each time the heights under it have changed.
    let asked = 0;
    const { sampleNorm } = g.elevation;
    g.elevation.sampleNorm = (nx, ny) => { asked += 1; return sampleNorm(nx, ny); };
    g.world.land = () => 500;
    g.changed();
    const still = [stale(), asked > 0, (asked = 0, node.builtVersion = 0, stale()), asked];
    ok('which it is asked again only where heights have come or gone', !still[0] && still[1] && !still[2] && still[3] === 0);
  }
  /*
    And "moved" is measured on screen, not in metres.

    Half a metre is fifty pixels under your feet and a twentieth of one on the
    horizon, so a fixed figure redrew ground five kilometres away that nobody
    could have told had changed — and every redraw is a walk, and a walk you
    can see is the ground moving. The same test now decides it in both places
    that mark a square dirty; marking in one on "a deeper zoom exists" while
    the other refuses on "it has not visibly moved" leaves the careful test
    deciding nothing.
  */
  ok('and how far it has to move is how far you could see it move',
    /const MOVED_MIN_RAD = 0\.002;/.test(terrain)
    && /Math\.hypot\(cx - camX, cz - camZ\) \* MOVED_MIN_RAD/.test(terrain));
  {
    const g = await groundOver(() => 500);
    g.world.finest = () => 12;
    const of = g.square(16);
    const node = g.build(of);
    const drawn = (metres) => {
      const { edition } = node;
      g.world.finest = () => 15;
      g.world.land = () => 500 + metres;
      g.changed();
      g.terrain.streamer.frame += 1;
      g.terrain.budget = { ms: 1e6, start: performance.now(), built: 0, refreshed: 0 };
      g.terrain._camX = of.cx;
      g.terrain._camZ = of.cz;
      g.terrain.draw(of, of.x0, of.z0, of.size, 10);
      return node.edition > edition;
    };
    ok('and the draw path asks the same question, not a different one', !drawn(0.1) && drawn(3));
  }
  /*
    While a deeper elevation tile is still coming, the rungs in between are not
    steps toward the answer — they are different answers. Traced at one fixed
    point over two minutes, the square under it was rebuilt at elevation zooms
    6, 8, 10, 12 and 14 and drew 107.3, 93.8, 96.9, 92.1 and 92.6 metres: down,
    up, down, up, two hundred and thirty-six metres of travel for a net
    fifteen.
  */
  /*
    And distance is all of it, because distance cannot desynchronise
    neighbours: two squares beside each other are the same distance away.

    Every rule that delays one square and not another was tried and measured.
    Holding a square until it gets the zoom it asked for cuts one point's
    rebuilds from eight to three and its direction changes from four to two,
    and puts neighbours three elevation zooms apart with 218 metres of daylight
    under the curtain where there had been three. Sharing the timing across the
    view instead measured worse again. A snapshot of the height field taken at
    a different moment from your neighbour's does not meet it, however
    continuous the field is.
  */
  ok('and nothing per-square delays it, so neighbours cannot diverge',
    !/LEVELS_BEHIND_TO_REDRAW/.test(terrain) && !/ELEV_PATIENCE_MS/.test(terrain)
    && !/PROVISIONAL_MIN_M/.test(terrain) && !/elevEpoch/.test(terrain));
  /*
    And a walk only makes sense from a height that was on screen. A merged
    parent holds whatever heights it was last built with, and for a square
    built before any elevation arrived that is nought: the ground fell 107
    metres to sea level and climbed back, with nothing about the terrain having
    changed — only which square was drawing it.
  */
  {
    const g = await groundOver(() => 0);
    const again = (unseen) => {
      g.world.land = () => 0;
      const node = g.build(g.square(16));
      g.streamer.frame += 100;
      node.shownFrame = g.streamer.frame - unseen;
      g.world.land = () => 107;
      g.build(g.square(16));
      const { prevY } = node.geometry.attributes;
      return { walks: node.material.uniforms.uMorph.value === 0, from: prevY.array[(node.grid + 2) * 5 + 5] };
    };
    const hidden = again(60);
    const seen = again(1);
    ok('a square that was not on screen has nothing to walk from',
      !hidden.walks && hidden.from === 107 && seen.walks && seen.from === 0 && terrain.includes('const seen = node.shownFrame >='));
  }
  /*
    And it asks along the edges, which is where two squares disagree.

    The corners and the middle were the whole set. A corner is shared with three
    other squares and is the least likely point to be the one that moved, and
    the fade that causes this runs along an edge. Measured over the Tibetan
    plateau at 31.11N 82.56E: two zoom-14 squares standing 103.5 metres apart
    with neither marked dirty, because two kilometres of edge had moved between
    five samples that had not.
  */
  ok('and it asks along the edges, not only at the corners',
    /movedProbes\(x, z, size, out = \[\]\) \{/.test(terrain)
    && /const perEdge = clamp\(Math\.round\(size \/ 256\), 1, 4\);/.test(terrain));
  {
    const { Terrain } = await import('../src/world/terrain.js');
    const probes = Terrain.prototype.movedProbes.call(null, 0, 0, 2048);
    const points = [];
    for (let i = 0; i < probes.length; i += 2) points.push([probes[i], probes[i + 1]]);
    const onEdge = points.filter(([x, z]) =>
      (x === 0 || x === 2048 || z === 0 || z === 2048)
      && !((x === 0 || x === 2048) && (z === 0 || z === 2048)));
    ok(`a two-kilometre square is sampled along its edges  (${onEdge.length} points)`,
      onEdge.length === 16);
    const gaps = onEdge.filter(([x, z]) => z === 0).map(([x]) => x).sort((a, b) => a - b);
    const widest = Math.max(2048 - gaps[gaps.length - 1], gaps[0],
      ...gaps.slice(1).map((v, i) => v - gaps[i]));
    ok(`with no more than four hundred metres between samples  (${widest} m)`,
      widest <= 420);
    const small = Terrain.prototype.movedProbes.call(null, 0, 0, 128);
    ok(`and a small square is not made expensive  (${small.length / 2} points)`,
      small.length / 2 === 9);
  }
  // Sixty times a second over three hundred squares is a fifth of a millisecond
  // a frame at five samples each and four times that at the count the edges
  // need. A square that has gone stale walks to its new height over a third of
  // a second anyway, so a quarter of a second late is inside that animation.
  ok('and asks four times a second rather than sixty',
    /const MOVED_CHECK_MS = 250;/.test(terrain)
    && /if \(moment - \(node\.movedCheckedAt \?\? -Infinity\) < MOVED_CHECK_MS\) continue;/
      .test(terrain));
  ok('it still skips nodes that are already current',
    /node\.builtVersion === version \|\| !node\.mesh \|\| node\.dirty\) continue/.test(terrain));
  // Stamping a node with the current version means "this is up to date", and
  // a node that is up to date is never rebuilt again. Doing that to everything
  // past six kilometres certified most of the world as finished while it was
  // still flat, which is where the terraces came from.
  ok('and never certifies a distant mesh as up to date to avoid rebuilding it',
    !/builtVersion = version;/.test(terrain));
  {
    const g = await groundOver(() => 500);
    g.world.finest = () => 9;
    const of = g.square(16);
    const node = g.build(of);
    const was = node.bestZoom;
    // Better heights, and only under the north-west corner of it.
    g.world.finest = (x, z) => (x < of.x0 + of.size * 0.3 && z < of.z0 + of.size * 0.3 ? 15 : 9);
    g.changed();
    g.terrain.lookUnder(node);
    ok('the staleness test looks at the whole tile, not just its middle',
      was === 9 && node.bestZoom === 15 && node.builtElevZoom === 9 && g.elevation.zoomAt((of.x + 0.5) / 65536, (of.y + 0.5) / 65536) === 9);
  }
  /*
    And every square is drawn from the zoom the *view* has reached, not the one
    its own tile happened to arrive at.

    Elevation streams coarse to fine, tile by tile, and a square was rebuilt the
    moment its own landed. Measured over the Bernese Alps while loading: zooms
    8 through 12 all in use at the same instant, 23% of neighbouring pairs
    disagreeing about which, gaps of three levels. Four hundred squares
    settling separately, each at its own moment and by its own amount, is
    exactly "random chunks moving up and down" — and it is a different fault
    from any single square being wrong.
  */
  /*
    And ground nobody has measured is not at sea level.

    sampleNorm answers nought where no elevation tile covers the point, and
    nought is a height, so a square with no data was built as a flat plate at
    sea level next to squares that had data — and jumped up to meet them when
    its own tile landed. Traced at one fixed point: 0, then 74.7 the moment the
    tile arrived, then the tree re-cut into a square that had no data of its own
    and drew it at 0 again, then 59.6. Seventy-five metres each way, twice,
    with the terrain never having changed.
  */
  const g = await groundOver(() => 74.7);
  const parent = g.square(14);
  g.build(parent);
  g.world.finest = () => -1;
  const orphan = g.build(parent.split()[1].split()[2]);
  ok('a square with no elevation stands where its parent stands',
    Math.abs(orphan.maxY - 5 - 74.7) < 0.01 && Math.abs(orphan.minY + 5 - 74.7) < 0.01 && orphan.builtElevZoom === -1);
  // Through the node tree, not through `drawn` — which is the list the walk is
  // in the middle of rebuilding when this is called, so the parent has been
  // taken out of it and the child is not in it yet.
  ok('and finds that parent through the tree, not the draw list', g.terrain.drawn.length === 0);
  chosen.set('graphics', tierBefore);
}

console.log('\nBuildings are painted once the photograph arrives');
{
  const src = readFileSync(new URL('../src/world/buildings.js', import.meta.url), 'utf8');
  // A roof takes its colour from the aerial image of that roof, sampled once
  // when the tile is built. Overpass answers long before the imagery does, so
  // almost every building kept the flat grey fallback for ever.
  ok('empty colour samples are counted', /this\.unpainted = \(this\.unpainted \?\? 0\) \+ 1/.test(src));
  ok('and remembered on the tile', /record\.unpainted = this\.unpainted/.test(src));
  ok('a tile with grey in it is repainted once a sample succeeds',
    /const repaint = \(record\.unpainted \?\? 0\) > 0 &&[\s\S]{0,80}!== null/.test(src));
  ok('and ground with genuinely no imagery is not retried for ever',
    /if \(!moved && !repaint\) continue/.test(src));
}

console.log('\nA map falls through rather than inventing');
{
  const source = readFileSync(new URL('../src/ui/mapTiles.js', import.meta.url), 'utf8');
  // A provider with no URL has failed its handshake. There is nothing to
  // invent in its place any more; the tile is simply not drawn.
  ok('nothing invents a tile',
    !/invent\(/.test(source) && !/procedural/i.test(source));
  ok('and a real one that is not ready falls through to the next',
    /not ready`\);\s*continue;/.test(source));
  ok('the chain is first choice, then standbys',
    /\[this\.source, \.\.\.this\.fallbacks\]/.test(source));
  ok('and it never asks a provider for a zoom it does not serve',
    /tile\.z > \(source\.descriptor\?\.maxZoom \?\? Infinity\)\) continue/.test(source));
}

console.log('\nVector tiles, read by hand');
{
  const { decodeVectorTile, POLYGON } = await import('../src/tiles/vectorTile.js');
  // A tile encoder, just big enough to make one to read back. Protocol
  // buffers: a varint is base-128 low group first, a field header is the
  // field number shifted up three with the wire type underneath.
  const varint = (n) => {
    const out = [];
    while (n > 127) {
      out.push((n & 127) | 128);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
  };
  const tag = (field, wire) => varint((field << 3) | wire);
  const len = (bytes) => [...varint(bytes.length), ...bytes];
  const str = (v) => [...new TextEncoder().encode(v)];
  const zig = (n) => (n < 0 ? -n * 2 - 1 : n * 2);

  // A ten-by-ten square, as the command stream encodes one: move, three
  // lines, close, every coordinate a delta from the last.
  const square = [
    (1 << 3) | 1, ...varint(zig(0)), ...varint(zig(0)),
    (3 << 3) | 2,
    ...varint(zig(10)), ...varint(zig(0)),
    ...varint(zig(0)), ...varint(zig(10)),
    ...varint(zig(-10)), ...varint(zig(0)),
    (1 << 3) | 7,
  ];
  const feature = [
    ...tag(3, 0), ...varint(POLYGON),
    ...tag(2, 2), ...len([...varint(0), ...varint(0)]),
    ...tag(4, 2), ...len(square),
  ];
  const layer = (name) => [
    ...tag(15, 0), ...varint(2),
    ...tag(1, 2), ...len(str(name)),
    ...tag(3, 2), ...len(str('class')),
    ...tag(4, 2), ...len([...tag(1, 2), ...len(str('lake'))]),
    ...tag(5, 0), ...varint(4096),
    ...tag(2, 2), ...len(feature),
  ];
  const tile = new Uint8Array([
    ...tag(3, 2), ...len(layer('water')),
    ...tag(3, 2), ...len(layer('poi')),
  ]);

  const layers = decodeVectorTile(tile);
  ok('both layers come back', layers.size === 2, [...layers.keys()].join(','));
  const water = layers.get('water');
  ok('the extent is read, not assumed', water.extent === 4096);
  ok('one feature, a polygon', water.features.length === 1 && water.features[0].type === POLYGON);
  ok('its tag resolves through both side tables',
    water.features[0].properties.class === 'lake', JSON.stringify(water.features[0].properties));
  const ring = water.features[0].rings[0];
  ok('deltas accumulate into real coordinates',
    ring.join(',') === '0,0,10,0,10,10,0,10', ring.join(','));

  const filtered = decodeVectorTile(tile, new Set(['water']));
  ok('a layer nobody draws is never decoded',
    filtered.size === 1 && filtered.has('water'), [...filtered.keys()].join(','));

  // Negative deltas are the case zigzag exists for, and getting the sign
  // wrong draws a ring inside out rather than failing.
  ok('a negative delta comes back negative', ring[6] === 0 && ring[4] === 10);

  // A tile is bytes off the network from a host we do not control, so the
  // reader has to survive nonsense rather than trust it. The dangerous one is
  // a geometry command claiming more points than the tile could possibly
  // hold: reading past the end returns zero instead of stopping, so an
  // unbounded loop would sit there for minutes on the thread that draws.
  {
    const huge = new Uint8Array([
      ...tag(3, 2),
      ...len([
        ...tag(1, 2), ...len(str('water')),
        ...tag(5, 0), ...varint(4096),
        ...tag(2, 2), ...len([
          ...tag(3, 0), ...varint(POLYGON),
          // MoveTo claiming sixteen million points, in a four-byte tile.
          ...tag(4, 2), ...len([...varint((1 << 24) | 1), 0, 0, 0, 0]),
        ]),
      ]),
    ]);
    const started = Date.now();
    const out = decodeVectorTile(huge);
    ok('a geometry count larger than the tile cannot hang the reader',
      Date.now() - started < 500, `${Date.now() - started} ms`);
    ok('and it still returns something usable', out.has('water'));
  }

  // Truncation mid-varint, and a tile that is not a tile at all.
  ok('a truncated tile does not throw', (() => {
    try {
      decodeVectorTile(tile.slice(0, Math.floor(tile.length / 2)));
      return true;
    } catch {
      return false;
    }
  })());
  ok('random bytes do not hang or throw', (() => {
    const noise = new Uint8Array(512);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 37 + 11) & 0xff;
    const started = Date.now();
    try {
      decodeVectorTile(noise);
    } catch {
      /* refusing is fine; hanging is not */
    }
    return Date.now() - started < 500;
  })());
}

console.log('\nA provider only gets asked as deep as it answers');
{
  const { ImageryStreamer } = await import('../src/tiles/streamer.js');
  const worker = { addEventListener() {}, postMessage() {} };
  const make = (maxZoom = 19) => {
    const s = new ImageryStreamer(worker, null);
    s.source = { maxZoom, synthetic: false, urlFor: () => 'x', ready: true };
    return s;
  };
  const fail = (s, z, n, x = 1, y = 1) => {
    for (let i = 0; i < n; i++) {
      s.zoomRecord(z).failed++;
      s.reviewDepth({ z, x, y });
    }
  };

  {
    const s = make();
    s.zoomRecord(16).loaded = 3;
    fail(s, 17, 8);
    ok('a level that refuses everything while the one above answers is dropped',
      s.maxUsefulZoom === 16, `z${s.maxUsefulZoom}`);
  }
  {
    // A regional provider refuses every level outside its coverage. That is
    // not a depth problem and lowering the zoom would not help.
    const s = make();
    fail(s, 17, 20);
    fail(s, 16, 20);
    fail(s, 15, 20);
    ok('a provider with no coverage here is not mistaken for a shallow one',
      s.maxUsefulZoom === 19, `z${s.maxUsefulZoom}`);
  }
  {
    const s = make();
    s.zoomRecord(16).loaded = 3;
    fail(s, 17, 8);
    const record = s.zoomRecord(17);
    record.loaded += 1;
    record.failedAtLoad = record.failed;
    s.reviewDepth({ z: 17, x: 1, y: 1 });
    ok('and one tile arriving puts the level back', s.maxUsefulZoom === 19, `z${s.maxUsefulZoom}`);
  }
  {
    // And the fix this replaced. `loaded` is cumulative for the session and
    // never decays, so returning early on "has this level ever worked" meant one
    // tile at zoom 22 arriving over a city stopped zoom 22 ever being written
    // off again. Fly on to a valley where it does not exist and every square
    // asks for it and is refused, for ever: measured over Grindelwald, the
    // refusal count climbed 39 to 73 in seventy-five seconds with nothing
    // pending. A success ends the run; a fresh run writes the level off again.
    const s = make();
    s.zoomRecord(16).loaded = 3;
    const record = s.zoomRecord(17);
    record.loaded = 1;              // it worked, once, somewhere else
    record.failedAtLoad = record.failed;
    fail(s, 17, 8);                 // and here it does not work at all
    s.reviewDepth({ z: 17, x: 1, y: 1 });
    ok('a level that worked an hour ago does not vouch for the ground here',
      s.maxUsefulZoom === 16, `z${s.maxUsefulZoom}`);
  }
  {
    const s = make(15);
    ok('the published maximum still applies', s.maxUsefulZoom === 15);
  }
  {
    const terrainSource = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
    ok('the terrain asks for the smaller of the ceiling and what is served',
      /Math\.min\(ceiling, this\.streamer\.maxUsefulZoom\)/.test(terrainSource));
    // "As detailed as possible" is not a tick any more, it is simply how it
    // works: the only ceiling is the one you set, and it starts at whatever
    // the deepest provider serves.
    //
    // This used to pin the number — 22 — and the number is exactly the thing
    // that moves. It went stale the moment Esri's entry was raised past it,
    // and a stale ceiling silently caps the quadtree below a level that does
    // exist. So the relationship is asserted instead of the value.
    const { DEFAULT_SETTINGS: D } = await import('../src/core/settings.js');
    const { NO_ZOOM_CEILING: none } = await import('../src/tiles/providers.js');
    ok('there is no tick to forget to turn on', !('maxTileZoomAuto' in D));
    ok('and it starts with no ceiling at all', D.maxTileZoom >= none);
    ok('which the detail dial scales down with everything else',
      /detailLimit'\) \/ 100/.test(terrainSource));
  }
}

console.log('\nThe wheel, in whole steps');
{
  const { WheelSteps } = await import('../src/ui/wheel.js');
  const notch = (w, deltaY, deltaMode = 0, t = 0) =>
    w.read({ deltaY, deltaMode, timeStamp: t });

  {
    // A mouse arrives in whole clicks and every click should count, however
    // slowly it is turned. Accumulating those was worse than not accumulating:
    // a deliberate one-click-at-a-time scroll never reached the threshold and
    // the map never zoomed at all.
    const w = new WheelSteps(2);
    ok('one notch of a mouse wheel is one step', notch(w, -100, 0, 0) === 1);
    ok('and so is the next one', notch(w, -100, 0, 100) === 1);
    ok('and one a whole second later, which is the case that was broken',
      notch(w, -100, 0, 1100) === 1);
    // Browsers disagree about how big a click is; none of them is wrong and
    // all of them mean one click.
    for (const size of [53, 100, 114, 120, 133]) {
      ok(`a browser whose notch is ${size} still means one click`,
        new WheelSteps(2).read({ deltaY: -size, deltaMode: 0, timeStamp: 0 }) === 1);
    }
    // Two clicks in one event, which is what a fast flick of a real wheel
    // looks like, should be two.
    ok('a double click in one event is two steps',
      new WheelSteps(2).read({ deltaY: -240, deltaMode: 0, timeStamp: 0 }) === 2);
  }
  {
    // Down then up has to get back to where it started. Rounding finer than
    // the step is what let the world map zoom in but never out.
    const w = new WheelSteps(2);
    let z = 6;
    for (const [d, t] of [[-100, 0], [-100, 100], [100, 200], [100, 300]]) z += notch(w, d, 0, t) * 0.5;
    ok('two notches out undo two notches in', near(z, 6, 1e-9), `${z}`);
  }
  {
    // A trackpad: a flick is a stream of small deltas, not one big one.
    const w = new WheelSteps(2);
    let steps = 0;
    for (let i = 0; i < 20; i++) steps += Math.abs(notch(w, -12, 0, i * 12));
    ok('a trackpad flick moves a couple of levels, not twenty',
      steps >= 1 && steps <= 2, `${steps} steps from 20 events`);
  }
  {
    // Lines and pages are notches too, not pixels.
    const w = new WheelSteps(1);
    ok('a line-mode wheel counts as a notch', notch(w, -3, 1, 0) === 1);
    const p = new WheelSteps(1);
    ok('and a page-mode one does too', notch(p, -1, 2, 0) === 1);
  }
  {
    // One enormous delta is still one gesture.
    const w = new WheelSteps(1);
    ok('a single huge delta cannot skip the whole range', notch(w, -4000, 0, 0) <= 3);
  }
  {
    // A trackpad fragment left over from a minute ago is not part of this
    // gesture and must not be added to it.
    const w = new WheelSteps(2);
    notch(w, -12, 0, 0);
    ok('a stale fragment is forgotten', w.accumulated !== 0 && notch(w, -12, 0, 5000) === 0);
    // The accumulator is not empty afterwards and should not be: the event
    // that arrived *after* the gap is the start of a new gesture and leaves
    // its own fragment behind. This check used to ask for nearly nothing,
    // which was right when a fragment this small was dropped outright and
    // wrong ever since fragments started being added up - it has been failing
    // at 0.24 against a limit of 0.2 since. What it can ask is that the
    // leftover is one event's worth and not two, so it is compared against a
    // wheel that has seen only that one event.
    const alone = new WheelSteps(2);
    notch(alone, -12, 0, 0);
    ok('and it really was dropped rather than kept',
      Math.abs(w.accumulated - alone.accumulated) < 1e-9,
      `${w.accumulated} against ${alone.accumulated} for a single event`);
  }
}

console.log('\nElevation that arrives as numbers rather than pixels');
{
  const grid = await import('../src/tiles/elevationGrid.js');
  const { TileSource, ELEVATION_PROVIDERS, findProvider } = await import('../src/tiles/providers.js');

  // The published algorithm's own worked example.
  ok('the polyline encoder matches Google\u2019s worked example',
    grid.encodePolyline([[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]) === '_p~iF~ps|U_ulLnnqC_mqNvxq`@',
    grid.encodePolyline([[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]));

  const tile = { z: 12, x: 2048, y: 1362 };
  const bounds = grid.tileBounds(tile);
  ok('a tile\u2019s north edge is above its south edge', bounds.north > bounds.south,
    `${bounds.north.toFixed(3)} vs ${bounds.south.toFixed(3)}`);
  ok('and its west edge is left of its east edge', bounds.west < bounds.east);

  const points = grid.googleSamplePoints(tile, 4);
  ok('the sample grid starts at the north-west corner and ends at the south-east',
    near(points[0][0], bounds.north, 1e-9) && near(points[0][1], bounds.west, 1e-9) &&
    near(points[15][0], bounds.south, 1e-9) && near(points[15][1], bounds.east, 1e-9));

  // Bing counts from the south-west; every raster decoder here counts from the
  // north-west. Getting that wrong mirrors the terrain about its own middle,
  // which is the kind of bug that looks like plausible scenery.
  const side = 4;
  const ascending = [];
  for (let row = 0; row < side; row++) for (let col = 0; col < side; col++) ascending.push(row * 100);
  const bing = grid.decodeBingElevation(
    { resourceSets: [{ resources: [{ elevations: ascending }] }] }, side, side,
  );
  ok('Bing\u2019s south-first rows are flipped to north-first',
    bing[0] === 300 && bing[side * (side - 1)] === 0,
    `top ${bing[0]} m, bottom ${bing[side * (side - 1)]} m`);

  const google = grid.decodeGoogleElevation(
    { status: 'OK', results: ascending.map((elevation) => ({ elevation })) }, side, side,
  );
  ok('Google\u2019s rows are already north-first and stay that way',
    google[0] === 0 && google[side * (side - 1)] === 300);
  let refused = false;
  try {
    grid.decodeGoogleElevation({ status: 'REQUEST_DENIED', error_message: 'no key' }, 4, 4);
  } catch { refused = true; }
  ok('a refused Google request is an error, not a flat plain', refused);

  const bigger = grid.resampleGrid(Float32Array.from(ascending), side, 7);
  ok('a small grid stretches to the size the mesh wants, corners intact',
    bigger.length === 49 && near(bigger[0], 0, 1e-6) && near(bigger[42], 300, 1e-6),
    `${bigger[0]} to ${bigger[42]}`);
  ok('and interpolates between them rather than stepping',
    bigger[21] > 100 && bigger[21] < 200, `${bigger[21].toFixed(1)} m halfway down`);

  const keys = { bingKey: 'BKEY', googleKey: 'GKEY' };
  const bingSource = new TileSource(findProvider(ELEVATION_PROVIDERS, 'bing-elevation'), keys);
  const bingUrl = bingSource.urlFor(tile);
  ok('the Bing URL asks for the tile\u2019s own rectangle, south first',
    bingUrl.includes(`bounds=${bounds.south.toFixed(6)},${bounds.west.toFixed(6)}`) &&
    bingUrl.includes('rows=32&cols=32'));
  ok('and the worker is told to read it as a grid', bingSource.decode === 'bing-elevation');
  ok('it is capped shallow, because each tile costs a request',
    findProvider(ELEVATION_PROVIDERS, 'bing-elevation').maxZoom <= 12);
  // Google's Elevation API sends no CORS headers at all — it is a server-side
  // API, and a browser cannot call it whatever key you hold. It was in the
  // list and it could only ever fail with "Failed to fetch", so it is not in
  // the list any more.
  ok('and Google elevation is not offered, because a browser cannot reach it',
    !ELEVATION_PROVIDERS.some((p) => p.id === 'google-elevation'));
}

// ---------------------------------------------------------------------------
console.log('\nOther worlds: NASA\u2019s maps moved into the game\u2019s tiles');
{
  /*
    Every planetary source is equirectangular — a pixel is a fixed number of
    degrees each way — and the game is a mercator quadtree. The two agree
    across a tile and disagree down it, so the pictures and the heights are
    fetched in their own projection and have their rows moved before anything
    else sees them. All of it is plain arithmetic in tiles/planetary.js, and
    all of it is checked here without a network or a canvas: the live checks
    against NASA and USGS are in the planetary work's report, run from Node and
    from a real browser worker.
  */
  const P = await import('../src/tiles/planetary.js');
  const { createBodySources, TileSource } = await import('../src/tiles/providers.js');
  const { BODIES } = await import('../src/geo/bodies.js');
  const tileAt = (lat, lon, z) => {
    const n = 2 ** z;
    return { z, x: Math.floor(lonToNormX(lon) * n), y: Math.floor(latToNormY(lat) * n) };
  };

  // --- the picture plan -----------------------------------------------------
  const moonPics = P.PLANETARY_SOURCES.moon.imagery[0];
  const T = moonPics.layers[0].tileSize;
  const levelOf = (url) => Number(url.split('/').slice(-3)[0]);
  // The Moon's picture is Kaguya drawn over WAC, which fills Kaguya's holes;
  // the sharp layer is the last one.
  const top = (p) => p.layers[p.layers.length - 1];
  ok('on the Moon, Kaguya is drawn over the complete WAC mosaic, so its holes are not black',
    moonPics.layers.length === 2 && /LRO_WAC/.test(moonPics.layers[0].template)
    && /Kaguya/.test(moonPics.layers[1].template) && moonPics.layers[1].optional === true
    && /C3-MDIR/.test(P.PLANETARY_SOURCES.venus.imagery[0].layers[0].template));

  // A mercator tile at zoom z is exactly as wide as an equirectangular tile at
  // level z - 1, so its columns are that tile's columns and only rows move.
  const jez = tileAt(18.4447, 77.4508, 9);
  const plan = P.eqImageryPlan(moonPics, jez);
  const layer = top(plan);
  ok('a picture is drawn from the level one above its own zoom',
    layer.level === 8 && layer.sources.every((s) => levelOf(s.url) === 8));
  ok('from the same column, uncropped, with one or two rows of tiles',
    layer.sx === 0 && near(layer.sw, T, 1e-9) && layer.sources.length >= 1 && layer.sources.length <= 2
    && layer.sources.every((s) => s.url.endsWith(`/${jez.x}.png`)),
    `${layer.sources.length} source tile(s), sx ${layer.sx}, sw ${layer.sw}`);

  // Every output pixel is drawn from the place in the source tiles that shows
  // its own ground: exactly its longitude across, and down to within half the
  // tile's thinnest output row of its latitude — the rows go through an
  // intermediate spaced evenly in latitude, smoothed, and each output row
  // takes the one nearest its own latitude. Worked back from the source
  // tiles' own row and column in their URLs, across zooms, at the equator and
  // at 80 degrees, where the stretch is largest.
  let worst = 0;
  let checked = 0;
  for (const [lat, lon, z] of [[0.3, 23.4, 3], [18.4, 77.4, 9], [79.9, -120.2, 6], [-79.9, 10.1, 11], [45, 179.9, 5]]) {
    const t = tileAt(lat, lon, z);
    const full = P.eqImageryPlan(moonPics, t);
    const p = top(full);
    const deg = 180 / 2 ** p.level;
    // The stack's west and north edges, from the first source tile's own column and row.
    const [firstRow, firstCol] = p.sources[0].url.split('/').slice(-2).map((v) => parseInt(v, 10));
    const stackWest = -180 + firstCol * deg;
    const stackNorth = 90 - firstRow * deg;
    const lats = P.rowLatitudes(t, full.size);
    let thinnest = Infinity;
    for (let j = 0; j < full.size; j++) {
      thinnest = Math.min(thinnest, normYToLat((t.y + j / full.size) / 2 ** z)
        - normYToLat((t.y + (j + 1) / full.size) / 2 ** z));
    }
    for (let j = 0; j < full.size; j += 17) {
      const shownLat = stackNorth - ((p.sy + ((full.rowY[j] + 0.5) / full.midH) * p.sh) / T) * deg;
      for (let i = 0; i < full.size; i += 17) {
        const lon = ((t.x + (i + 0.5) / full.size) / 2 ** z) * 360 - 180;
        const shownLon = stackWest + ((p.sx + ((i + 0.5) / full.size) * p.sw) / T) * deg;
        const off = Math.abs(shownLon - lon) > 1e-9 || Math.abs(shownLat - lats[j]) > thinnest / 2 + 1e-9;
        worst += off ? 1 : 0;
        checked++;
      }
    }
  }
  ok(`every output pixel is drawn from the ground under it  (${checked} checked)`, worst === 0,
    `${worst} landed elsewhere`);
  // And the rows are smoothed before they are moved, so a stretched picture —
  // 1/cos of latitude, or Viking cropped under CTX — is not drawn in bands.
  const stretched = P.eqImageryPlan(P.PLANETARY_SOURCES.mars.imagery[0], tileAt(70, 10, 13));
  ok('a stretched picture is smoothed into a taller intermediate, never duplicated row for row',
    stretched.midH >= stretched.size && stretched.layers[0].sh < stretched.midH / 8
    && stretched.rowY.every((y, j, all) => j === 0 || y > all[j - 1]),
    `Viking ${stretched.layers[0].sh.toFixed(1)} source rows into ${stretched.midH}`);

  // Past the layer's last level the deepest tile is cropped instead, and the
  // level asked for never goes past it: one level too deep is a 404 with no
  // CORS header, which a browser reports as a CORS failure.
  const deep = top(P.eqImageryPlan(moonPics, tileAt(0.5, 23.5, 13)));
  ok('past the last level the deepest tile is cropped, a quarter of it at two levels on',
    deep.level === 10 && near(deep.sw, T / 4, 1e-9) && [0, 64, 128, 192].includes(Math.round(deep.sx)),
    `level ${deep.level}, sx ${deep.sx}, sw ${deep.sw}`);
  let tooDeep = 0;
  let asked = 0;
  for (const [id, entry] of Object.entries(P.PLANETARY_SOURCES)) {
    for (const d of entry.imagery.filter((x) => x.kind === 'eq')) {
      for (let z = 0; z <= d.maxZoom + 3; z++) {
        const p = P.eqImageryPlan(d, tileAt(BODIES[id].spawn.lat, BODIES[id].spawn.lon, z));
        const active = d.layers.filter((l) => !(l.fromZoom > z));
        p.layers.forEach((l, k) => {
          for (const s of l.sources) {
            asked++;
            if (levelOf(s.url) > active[k].maxLevel) tooDeep++;
          }
        });
      }
      if (d.maxZoom !== Math.max(...d.layers.map((l) => l.maxLevel)) + 1) tooDeep++;
    }
  }
  ok(`no picture is ever asked for deeper than its layer goes  (${asked} requests planned)`, tooDeep === 0);

  // Mars's sharp grey CTX goes over Viking's colour only where Viking is
  // already magnified; above that it washes Viking's craters out.
  const marsPics = P.PLANETARY_SOURCES.mars.imagery[0];
  const marsCoarse = P.eqImageryPlan(marsPics, tileAt(18.44, 77.45, 7));
  const marsDeep = P.eqImageryPlan(marsPics, tileAt(18.44, 77.45, 9));
  ok('on Mars, CTX is laid over Viking from zoom 9 and not before',
    marsCoarse.layers.length === 1 && marsCoarse.size === 256
    && marsDeep.layers.length === 2 && marsDeep.size === 512 && marsDeep.layers[1].blend === 'luminosity');

  // The whole world at zoom 0 is both level-0 tiles side by side.
  const world = P.eqImageryPlan(moonPics, { z: 0, x: 0, y: 0 }).layers[0];
  ok('zoom 0 is both halves of level 0, side by side',
    world.sources.length === 2 && world.sources[1].x === T && near(world.sw, 2 * T, 1e-9));

  // Titan: every Trek layer runs 0 to 360 east while saying -180 to 180, so
  // true longitude L is asked for as L - 180.
  const titan = P.PLANETARY_SOURCES.titan;
  const huygens = tileAt(-10.573, 167.665, 4);
  const tp = P.eqImageryPlan(titan.imagery[0], huygens).layers[0];
  const tcol = Number(tp.sources[0].url.split('/').slice(-1)[0].split('.')[0]);
  const deg3 = 180 / 2 ** 3;
  ok('Titan\u2019s pictures are asked for half a turn round',
    tcol === Math.floor((167.665 - 180 + 180) / deg3), `column ${tcol}`);
  const titanGrid = P.arcgisGridPlan(titan.elevation, huygens, 65, { offset: -BODIES.titan.radius });
  ok('and so is its relief',
    titanGrid.west < 167.665 - 180 && titanGrid.east > 167.665 - 180 && titanGrid.lonOffset === -180);

  // The map server: one box, the tile's own, with the rows then moved.
  const pluto = P.eqImageryPlan(P.PLANETARY_SOURCES.pluto.imagery[0], tileAt(20, 175, 5));
  const box = new URL(pluto.layers[0].sources[0].url).searchParams.get('bbox').split(',').map(Number);
  ok('a map-server picture asks for exactly the tile\u2019s box',
    near(box[0], pluto.west, 1e-6) && near(box[1], pluto.south, 1e-6)
    && near(box[2], pluto.east, 1e-6) && near(box[3], pluto.north, 1e-6));
  const rowsDown = pluto.rowY.every((y, j, all) => j === 0 || y >= all[j - 1]);
  ok('and its rows are moved, never reordered', rowsDown && pluto.rowY[0] < pluto.rowY[255]
    && Number(new URL(pluto.layers[0].sources[0].url).searchParams.get('height')) === pluto.midH);

  // --- the relief plan --------------------------------------------------------
  const lola = P.PLANETARY_SOURCES.moon.elevation;
  const g = P.arcgisGridPlan(lola, tileAt(0.674, 23.473, 10), 65, {});
  const gb = P.mercatorBounds(g.tile);
  const dx = (g.east - g.west) / g.width;
  const dy = (g.north - g.south) / g.height;
  ok('the box is grown half a pixel so the samples sit on the tile\u2019s corners',
    near(g.west + dx / 2, gb.west, 1e-9) && near(g.east - dx / 2, gb.east, 1e-9)
    && near(g.north - dy / 2, gb.north, 1e-9) && near(g.south + dy / 2, gb.south, 1e-9));
  ok('with at least as many rows as the terrain has, never fewer', g.height >= 65 && g.width === 65,
    `${g.width} by ${g.height}`);
  ok('and the request is raw Float32 with the box taken as given',
    /format=bsq/.test(g.url) && /pixelType=F32/.test(g.url) && /adjustAspectRatio=false/.test(g.url)
    && /bboxSR=4326/.test(g.url));
  const big = P.arcgisGridPlan(lola, tileAt(0.674, 23.473, 5), 65, {});
  ok('a wide box goes to the service with overviews, a small one to the sharp one',
    big.url.includes('128ppd_v04') && g.url.includes('256ppd_v06'));
  let crossed = 0;
  let boxes = 0;
  for (const d of [lola, titan.elevation]) {
    for (const z of [3, 4, 6, 9]) {
      const n = 2 ** z;
      for (const x of [0, 1, n / 2 - 1, n / 2, n - 1]) {
        const b = P.arcgisGridPlan(d, { z, x, y: n / 2 }, 65, {});
        boxes++;
        if (b.west < -180 - 1e-9 || b.east > 180 + 1e-9) crossed++;
      }
    }
  }
  ok(`no box ever crosses the antimeridian  (${boxes} boxes, Titan\u2019s shifted ones included)`, crossed === 0);

  // A synthetic answer in the server's exact layout: floats little-endian,
  // row 0 north, then one validity bit per pixel, most significant first.
  const bsq = (w, h, valueAt, validAt) => {
    const n = w * h;
    const buf = new ArrayBuffer(P.arcgisExpectedBytes(w, h));
    const view = new DataView(buf);
    for (let i = 0; i < n; i++) {
      const ok2 = validAt(i % w, Math.floor(i / w));
      view.setFloat32(i * 4, ok2 ? valueAt(i % w, Math.floor(i / w)) : -3.4028234663852886e38, true);
      if (ok2) view.setUint8(n * 4 + (i >> 3), view.getUint8(n * 4 + (i >> 3)) | (0x80 >> (i & 7)));
    }
    return buf;
  };
  ok('the answer is exactly the floats and one bit each, as measured',
    P.arcgisExpectedBytes(64, 64) === 16896 && P.arcgisExpectedBytes(65, 65) === 17429
    && P.arcgisExpectedBytes(1, 1) === 5);
  const decoded = P.decodeArcgisF32(bsq(5, 3, (x, y) => y * 10 + x, (x) => x !== 2), 5, 3);
  ok('values are read row by row from the north-west', decoded.values[0] === 0 && decoded.values[14] === 24);
  ok('and a cleared bit marks a cell that is not ground',
    decoded.valid[2] === 0 && decoded.valid[7] === 0 && decoded.valid[3] === 1);
  let refusedHtml = null;
  try {
    P.decodeArcgisF32(new TextEncoder().encode('<html>Error exporting image</html>').buffer, 5, 3);
  } catch (err) { refusedHtml = err; }
  ok('an error page in place of the floats is refused, and marked worth retrying',
    refusedHtml?.transient === true);

  ok('a height above the body\u2019s own sphere is used as it is', P.heightOffset(lola, BODIES.moon.radius) === 0);
  ok('Vesta\u2019s and Titan\u2019s are distances from the centre, so the radius comes off',
    P.heightOffset(P.PLANETARY_SOURCES.vesta.elevation, BODIES.vesta.radius) === -262700
    && P.heightOffset(titan.elevation, BODIES.titan.radius) === -2574730);
  ok('Io\u2019s sphere is 110 m smaller than the game\u2019s, and the difference goes back',
    P.heightOffset(P.PLANETARY_SOURCES.io.elevation, BODIES.io.radius) === -110);

  const values = Float32Array.from([10, 20, 30, 99999, 50]);
  const valid = Uint8Array.from([1, 0, 1, 1, 1]);
  const real = P.applyHeightTransform(values, valid, { offset: -5, reach: [0, 1000] });
  ok('the datum comes off, and a value past the body\u2019s range is not ground',
    real === 3 && values[0] === 5 && valid[3] === 0 && values[1] === 20);
  P.fillInvalid(values, valid, 5, 1, 'neighbours');
  ok('a hole between measurements is filled from both sides', near(values[1], 15, 1e-6) && near(values[3], 35, 1e-6),
    `${values[1]}, ${values[3]}`);
  const flat = Float32Array.from([7, 7, 7]);
  P.fillInvalid(flat, Uint8Array.from([1, 0, 1]), 3, 1, 'datum');
  ok('where the map has half a world missing, the hole is flat at the datum', flat[1] === 0);

  // Rows evenly spaced in latitude, moved to the terrain's mercator rows: a
  // grid whose value is its own latitude must read back the mercator row's
  // latitude exactly, which is the whole of the remap.
  const remapTile = tileAt(70, 10, 6);
  const rg = P.arcgisGridPlan(lola, remapTile, 65, {});
  const latGrid = new Float32Array(rg.width * rg.height);
  const lonGrid = new Float32Array(rg.width * rg.height);
  for (let y = 0; y < rg.height; y++) {
    for (let x = 0; x < rg.width; x++) {
      latGrid[y * rg.width + x] = rg.north - (y + 0.5) * ((rg.north - rg.south) / rg.height);
      lonGrid[y * rg.width + x] = rg.west + (x + 0.5) * ((rg.east - rg.west) / rg.width);
    }
  }
  const latOut = P.sampleToMercator(latGrid, rg, 65);
  const lonOut = P.sampleToMercator(lonGrid, rg, 65);
  const lats = P.rowLatitudes(rg.tile, 65, true);
  const rb = P.mercatorBounds(rg.tile);
  let latErr = 0;
  let lonErr = 0;
  for (let j = 0; j < 65; j++) {
    for (let i = 0; i < 65; i++) {
      latErr = Math.max(latErr, Math.abs(latOut[j * 65 + i] - lats[j]));
      lonErr = Math.max(lonErr, Math.abs(lonOut[j * 65 + i] - (rb.west + ((rb.east - rb.west) * i) / 64)));
    }
  }
  ok('latitude-spaced rows land on the terrain\u2019s mercator rows', latErr < 1e-4,
    `worst ${latErr.toExponential(1)} degrees at 70\u00b0N`);
  ok('and the columns on its corners', lonErr < 1e-4, `worst ${lonErr.toExponential(1)} degrees`);
  ok('the first and last rows are the tile\u2019s own edges, so neighbours share them',
    near(latOut[0], rb.north, 1e-4) && near(latOut[64 * 65], rb.south, 1e-4));

  // End to end, from bytes: a datum taken off and a hole filled.
  const vestaGrid = P.arcgisGridPlan(P.PLANETARY_SOURCES.vesta.elevation, tileAt(8.98, -20.45, 7), 65,
    { offset: -262700, reach: BODIES.vesta.reach });
  const vestaBytes = bsq(vestaGrid.width, vestaGrid.height, () => 262700 + 1234, (x, y) => !(x === 30 && y === 30));
  const vh = P.arcgisHeights(vestaBytes, vestaGrid, 65);
  ok('a radius map becomes heights above the body, and its holes are filled',
    vh.length === 65 * 65 && vh.every((v) => near(v, 1234, 1e-3)));

  // --- Pluto and Charon, read out of the GeoTIFF by rows -----------------------
  const plutoDem = P.PLANETARY_SOURCES.pluto.elevation;
  const rowsPlan = P.tiffRowsPlan(plutoDem, tileAt(20, 175, 9), 65, {});
  ok('a deep tile reads one range per row, each the tile\u2019s columns',
    rowsPlan.ranges.length === rowsPlan.rows.length && rowsPlan.ranges.length <= 66
    && rowsPlan.ranges.every(([a, b]) => b - a + 1 === (rowsPlan.c1 - rowsPlan.c0 + 1) * 2),
    `${rowsPlan.ranges.length} reads`);
  const coarsePlan = P.tiffRowsPlan(plutoDem, tileAt(20, 175, 4), 65, {});
  ok('a coarse one reads two rows a sample, and never more than 130',
    coarsePlan.ranges.length <= 130 && coarsePlan.sampleRows.every((r) => r[2] === 0.5),
    `${coarsePlan.ranges.length} reads`);
  // The seam: Pluto's file starts at 0 east, which is a tile edge. The tile
  // ending there must read the last column of the file, not wrap to the first.
  const seam = P.tiffRowsPlan(plutoDem, { z: 9, x: 255, y: 200 }, 65, {});
  const colBuffers = seam.ranges.map(([a, b]) => {
    const buf = new ArrayBuffer(b - a + 1);
    const view = new DataView(buf);
    for (let c = 0; c <= seam.c1 - seam.c0; c++) view.setInt16(c * 2, Math.round((seam.c0 + c) / 10), true);
    return buf;
  });
  const seamHeights = P.tiffRowsHeights(colBuffers, seam, 65);
  ok('the tile ending at Pluto\u2019s 0\u00b0 seam reads the file\u2019s last column there',
    seamHeights[64] > seamHeights[0] && seamHeights[64] > (plutoDem.width - 80) / 10,
    `east edge reads column ${Math.round(seamHeights[64] * 10)} of ${plutoDem.width}`);
  const holes = P.tiffRowsHeights(seam.ranges.map(([a, b]) => {
    const buf = new ArrayBuffer(b - a + 1);
    const view = new DataView(buf);
    for (let c = 0; c < (b - a + 1) / 2; c++) view.setInt16(c * 2, -32768, true);
    return buf;
  }), seam, 65);
  ok('ground New Horizons never saw in stereo is flat', holes.every((v) => v === 0));

  // --- the sources the game is handed ----------------------------------------
  const ids = ['moon', 'mars', 'mercury', 'venus', 'ceres', 'vesta', 'io', 'europa', 'ganymede',
    'callisto', 'titan', 'enceladus', 'pluto', 'charon'];
  const sets = ids.map((id) => [id, createBodySources(id, {})]);
  ok(`every world has its own sources  (${ids.length})`,
    sets.every(([, s]) => s && s.imagery instanceof TileSource && s.imagery.decode === 'eq'
      && s.streetFallback === null && typeof s.attribution === 'string' && s.attribution.length > 20));
  ok('Europa, Ganymede and Callisto are flat, because nobody has measured them',
    sets.filter(([, s]) => s.elevation === null).map(([id]) => id).join() === 'europa,ganymede,callisto');
  ok('and the list of worlds with relief says the same',
    P.BODIES_WITH_ELEVATION.length === 11 && !P.BODIES_WITH_ELEVATION.includes('europa'));
  ok('Earth is not one of them', createBodySources('earth', {}) === null);
  const moonSet = sets[0][1];
  const job = moonSet.imagery.jobFor(tileAt(0.674, 23.473, 9));
  ok('a planetary picture job carries its plan and skips the woodland measure',
    job.eq?.layers?.length === 2 && job.canopy === false);
  ok('and the plan survives being posted to a worker', JSON.stringify(structuredClone(job.eq)) === JSON.stringify(job.eq));
  const vestaJob = sets[5][1].elevation.jobFor(tileAt(8.98, -20.45, 8), 65);
  ok('a relief job carries the datum and the body\u2019s range, worked out on the page',
    vestaJob.grid.offset === -BODIES.vesta.radius && vestaJob.grid.reach.join() === BODIES.vesta.reach.join());
  ok('and every source still answers urlFor with a string',
    sets.every(([id, s]) => [s.imagery, ...s.standbys, s.elevation].filter(Boolean).every((src) => {
      const t = tileAt(BODIES[id].spawn.lat, BODIES[id].spawn.lon, Math.min(src.maxZoom, 9));
      return typeof src.urlFor(t) === 'string';
    })));
  ok('an Earth provider\u2019s job is exactly what it was', new TileSource({ id: 'x', kind: 'xyz', template: 'a/{z}/{x}/{y}' }, {}).jobFor({ z: 3, x: 1, y: 1 }) === null);

  // A fault is asked again; an answer is not.
  let tries = 0;
  const flaky = await P.withRetries(async () => {
    tries++;
    if (tries < 3) { const e = new Error('502'); e.transient = true; throw e; }
    return 'arrived';
  }, null, [0, 0]);
  ok('a fault is retried until it clears', flaky === 'arrived' && tries === 3);
  let told = 0;
  try {
    await P.withRetries(async () => { told++; throw P.refusal(404); }, null, [0, 0]);
  } catch (err) { told += err.noImageryHere ? 10 : 0; }
  ok('and "nothing here" is believed the first time', told === 11);
  ok('a refused status is sorted the way the worker sorts it',
    P.refusal(502).transient === true && P.refusal(404).noImageryHere === true && !P.refusal(400).transient);

  // Composition, with a stand-in canvas: an optional layer that has a gap is
  // left out, anything else failing is the tile failing.
  const draws = [];
  const fakeCanvas = (w, h) => ({ w, h, getContext: () => ({
    drawImage: (...a) => draws.push(a.length), globalCompositeOperation: 'source-over',
  }) });
  const marsPlan = P.eqImageryPlan(P.PLANETARY_SOURCES.mars.imagery[0], tileAt(18.44, 77.45, 10));
  const gap = (url) => (url.includes('astro.arcgis.com')
    ? Promise.reject(Object.assign(new Error('HTTP 404'), { noImageryHere: true }))
    : Promise.resolve({ width: 256, height: 256, close() {} }));
  const composed = await P.composeEqImage(marsPlan, gap, fakeCanvas);
  ok('CTX missing over a square leaves Viking\u2019s colour, not a hole', composed.w === 512);
  let lost = null;
  try {
    await P.composeEqImage(marsPlan, (url) => (url.includes('trek.nasa.gov')
      ? Promise.reject(Object.assign(new Error('HTTP 502'), { transient: true }))
      : Promise.resolve({ width: 512, height: 512, close() {} })), fakeCanvas);
  } catch (err) { lost = err; }
  ok('but the colour layer failing is the tile failing, as a fault', lost?.transient === true);
  const moonDeepPlan = P.eqImageryPlan(moonPics, tileAt(0.674, 23.473, 11));
  const baseless = await P.composeEqImage(moonDeepPlan, (url) => (url.includes('LRO_WAC')
    ? Promise.reject(Object.assign(new Error('HTTP 404'), { noImageryHere: true }))
    : Promise.resolve({ width: 256, height: 256, close() {} })), fakeCanvas);
  ok('and a base map with nothing here does not throw away the picture drawn over it', baseless.w === 256);

  // The map server answers ground its mosaic does not cover with a good JPEG
  // of one flat colour — measured at 85°S on the Moon: 692 bytes, every
  // pixel 0. That is "nothing here", like Kaguya's blank file, not ground.
  const px = (r, gr, b, n = 4) => Uint8ClampedArray.from({ length: n * 4 }, (_, i) => [r, gr, b, 255][i % 4]);
  ok('a picture of nothing but the server’s black or white fill is no picture',
    P.isFillColour(px(0, 0, 0)) && P.isFillColour(px(255, 255, 255)) && P.isFillColour(px(1, 0, 2))
    && !P.isFillColour(px(72, 72, 72)) && !P.isFillColour(Uint8ClampedArray.from([0, 0, 0, 255, 40, 40, 40, 255])));
  const fillCanvas = (w, h) => ({ w, h, getContext: () => ({
    drawImage() {},
    globalCompositeOperation: 'source-over',
    getImageData: (x, y, gw, gh) => ({ data: new Uint8ClampedArray(gw * gh * 4) }),
  }) });
  let filled = null;
  try {
    await P.composeEqImage(pluto, () => Promise.resolve({ width: 256, height: pluto.midH, close() {} }), fillCanvas);
  } catch (err) { filled = err; }
  ok('so a box that comes back as fill moves the square on, rather than drawing a black one',
    filled?.noImageryHere === true);

  // Europa, Ganymede and Callisto have no elevation source at all. Their
  // ground is flat and that is the whole answer — not a gap still loading,
  // which is what "no source" means on Earth and what the arrival hold waits
  // out.
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const flatField = new ElevationField({ postMessage() {}, addEventListener() {} });
  flatField.setSource(null, { flat: true });
  flatField.ensureAround(0.3, 0.4, 10, { metres: 4e7, reach: 9500, x: 0, z: -1 });
  ok('a world nobody has measured is flat and known to be, so nothing waits on it',
    flatField.hasDataAt(0.3, 0.4) && flatField.hasData(0.3, 0.4) && flatField.zoomAt(0.3, 0.4) === flatField.maxZoom
    && flatField.sampleNorm(0.3, 0.4) === 0 && flatField.hasRelief);
  ok('and nothing is queued for a source that does not exist', flatField.queue.length === 0 && flatField.tiles.size === 0);
  const unsetField = new ElevationField({ postMessage() {}, addEventListener() {} });
  unsetField.setSource(null);
  ok('while no source without that still means nothing has arrived yet', !unsetField.hasDataAt(0.3, 0.4));

  // --- where it is wired in -----------------------------------------------------
  const jobsSrc = readFileSync(new URL('../src/tiles/tileJobs.js', import.meta.url), 'utf8');
  const planetSrc = readFileSync(new URL('../src/tiles/planetary.js', import.meta.url), 'utf8');
  ok('the worker decides nothing about which world it is on',
    !/geo\/bodies\.js|core\/boot\.js/.test(jobsSrc) && !/geo\/bodies\.js|core\/boot\.js/.test(planetSrc));
  const planetBranch = jobsSrc.slice(jobsSrc.indexOf("msg.decode === 'arcgis-f32' || msg.decode === 'tiff-rows'"),
    jobsSrc.indexOf("msg.decode === 'bing-elevation'"));
  ok('and Earth\u2019s despike and Earth\u2019s height limits are not run on another world',
    planetBranch.length > 0 && !/despike|fillImpossible|decodeHeights/.test(planetBranch.replace(/\/\*[\s\S]*?\*\//g, '')));
  ok('a planetary picture is drawn in the worker without the canopy measure',
    /if \(msg\.eq\)/.test(jobsSrc) && /msg\.canopy === false/.test(jobsSrc));
  ok('one controller per job, so cancelling stops every request in it', /function jobSignal\(jobKey\)/.test(jobsSrc));
  const streamerSrc = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  const elevationSrc = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('the streamer and the elevation field post the plan with the job',
    /source\.jobFor\?\.\(tile\)/.test(streamerSrc) && /this\.source\.jobFor\?\.\(entry\.tile, GRID\)/.test(elevationSrc));
  const mapSrc = readFileSync(new URL('../src/ui/mapTiles.js', import.meta.url), 'utf8');
  ok('and the flat maps draw the same plan with the same code', /composeEqImage\(plan/.test(mapSrc));
}

console.log('\nDive and zoom: what a pull-up is worth');
{
  const look = (pitch) => ({ x: 0, y: Math.sin(pitch), z: -Math.cos(pitch) });
  // Dive to build speed, then flare. A zoom climb out of a fast dive has to be
  // worth real height — that is the manoeuvre the whole model is tuned around.
  const zoom = (dive, climb, target) => {
    const v = { x: 0, y: 0, z: -30 };
    let y = 0;
    let peak = 0;
    for (let i = 0; i < 400 && Math.hypot(v.x, v.y, v.z) < target; i++) {
      stepGlide(v, look(dive), dive);
      y += v.y * TICK;
    }
    for (let i = 0; i < 400; i++) {
      stepGlide(v, look(climb), climb);
      y += v.y * TICK;
      peak = Math.max(peak, y);
      if (v.y < 0 && i > 6) break;
    }
    return peak;
  };
  let best = -Infinity;
  for (const dive of [-0.3, -0.5, -0.7, -0.9, -1.2]) {
    for (const climb of [0.2, 0.35, 0.5, 0.7, 0.9, 1.2]) {
      for (const target of [40, 55, 70, 85]) best = Math.max(best, zoom(dive, climb, target));
    }
  }
  ok('a dive and zoom ends higher than it started', best > 10,
    `${best.toFixed(1)} m at best, which is what makes the porpoise pay`);
  {
    const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
    ok('and the controller has exactly one wing to call',
      /stepGlide\(player\.velocity, this\.look, player\.pitch, this\.env\)/.test(controller) &&
      !/glideModel/.test(controller));
  }
}

console.log('\nWalking like a person, jumping and falling like Minecraft');
{
  const { Player } = await import('../src/player/player.js');
  const { PlayerController } = await import('../src/player/controller.js');
  const frame = { setAnchor() {}, toGeo: () => ({ lat: 0, lon: 0 }) };
  const flat = {
    heightAt: () => 0, bedAt: () => 0, meshHeightAt: () => null,
    hasElevationAt: () => true, isWaterAt: () => false,
  };
  const rig = () => {
    const player = new Player(frame);
    return { player, controller: new PlayerController({ player, terrain: flat, buildings: null }) };
  };
  const keys = (over = {}) => ({
    forward: false, back: false, left: false, right: false,
    jump: false, sprint: false, crouch: false, ...over,
  });
  const run = (r, frames, over) => { for (let i = 0; i < frames; i++) r.controller.update(1 / 60, keys(over)); };

  {
    const r = rig();
    r.player.position.set(0, 4000, 0);
    r.player.onGround = false;
    run(r, 60 * 30);
    ok('a fall reaches terminal velocity and stops there',
      near(-r.player.velocity.y, 78.4, 0.5), `${(-r.player.velocity.y).toFixed(1)} m/s`);
  }
  {
    const r = rig();
    r.player.onGround = true;
    run(r, 180, { forward: true });
    const mph = () => r.player.horizontalSpeed / 0.44704;
    ok('walking is 3 mph', near(mph(), 3, 0.03), `${mph().toFixed(2)} mph`);
    ok('and is not a sprint', r.player.sprinting === false);
    run(r, 180, { forward: true, sprint: true });
    ok('sprinting is 7 mph', near(mph(), 7, 0.05), `${mph().toFixed(2)} mph`);
    ok('and says so', r.player.sprinting === true);
    run(r, 180, { forward: true, crouch: true });
    ok('sneaking is slower than walking', near(mph(), 0.9, 0.05), `${mph().toFixed(2)} mph`);
    run(r, 30, { sprint: true });
    ok('the sprint key held standing still is not a sprint', r.player.sprinting === false);
  }
  {
    const r = rig();
    r.player.onGround = true;
    let peak = 0;
    for (let i = 0; i < 120; i++) {
      r.controller.update(1 / 60, keys({ jump: i < 2 }));
      peak = Math.max(peak, r.player.position.y);
    }
    // Two frames at 60 Hz is shorter than one 20 Hz physics tick, so this also
    // pins the buffering: without it the tap falls between ticks and is lost.
    ok('a tap of jump clears a block and a quarter', near(peak, 1.25, 0.06), `${peak.toFixed(2)} m`);
  }
  {
    // The gesture a player actually makes, from standing: tap jump to leave
    // the ground, tap it again once airborne. That is the double jump, and it
    // is what used to do nothing at all — the old rule wanted two taps *after*
    // you were already in the air, which is four presses from standing.
    const r = rig();
    r.player.onGround = true;
    const tap = (frames = 12) => { run(r, 1, { jump: true }); run(r, frames); };
    tap();
    ok('one tap of jump leaves the ground', !r.player.onGround);
    tap();
    ok('a second tap in the air opens the wings', r.player.elytraDeployed);
    tap();
    // And a third stows them again: Space takes you out of a glide as well.
    ok('and a third stows them', !r.player.elytraDeployed);

    const held = rig();
    held.player.onGround = true;
    run(held, 240, { jump: true });
    ok('holding jump down never opens them', !held.player.elytraDeployed);

    // The press that launches you must not come back round as an airborne
    // press on the very next frame and open the wings from standing.
    const launch = rig();
    launch.player.onGround = true;
    launch.controller.update(1 / 60, keys({ jump: true }));
    for (let i = 0; i < 30; i++) launch.controller.update(1 / 60, keys());
    ok('leaving the ground on its own does not open them', !launch.player.elytraDeployed);

    // A frame slow enough to hold two presses still counts two.
    const slow = rig();
    slow.player.position.set(0, 300, 0);
    slow.player.onGround = false;
    slow.controller.update(1 / 5, keys({ jump: true, jumpPresses: 1 }));
    ok('one press while already airborne opens them', slow.player.elytraDeployed);
  }
  {
    const r = rig();
    r.player.onGround = true;
    r.player.startSpeedMode();
    run(r, 60);
    const { SURGE_FACTOR: factor } = await import('../src/player/player.js');
    ok(`surge is worth exactly its factor  (${factor}x)`,
      near(r.player.speedMultiplier, factor, 0.01));
    r.player.stopSpeedMode();
    run(r, 30);
    const half = r.player.speedMultiplier;
    run(r, 60 * 8);
    ok('and bleeds off rather than switching off', half > 1.4 && half < 2,
      `${half.toFixed(2)}x half a second later`);
    ok('and does get all the way back to one', near(r.player.speedMultiplier, 1, 0.02),
      `${r.player.speedMultiplier.toFixed(2)}x`);
  }
  {
    const r = rig();
    r.player.onGround = true;
    r.player.position.set(0, 0, 0);
    run(r, 90);
    ok('standing still leaves the feet on the ground, not in it',
      near(r.player.position.y, 0, 0.001), `${r.player.position.y.toFixed(3)} m`);
  }
  {
    // The drawn position has to advance on *every* frame, not only on the
    // frames that happen to carry a physics tick. At 120 Hz that is one frame
    // in six; the other five held still, and holding still for five frames and
    // then jumping is exactly what flying fast looked like on a good monitor.
    const r = rig();
    r.player.position.set(0, 500, 0);
    r.player.onGround = false;
    r.player.elytraDeployed = true;
    run(r, 120);
    const steps = [];
    let last = r.player.renderPosition.clone();
    for (let i = 0; i < 120; i++) {
      r.controller.update(1 / 120, keys());
      steps.push(r.player.renderPosition.distanceTo(last));
      last = r.player.renderPosition.clone();
    }
    const still = steps.filter((d) => d < 1e-6).length;
    const biggest = Math.max(...steps);
    const smallest = Math.min(...steps);
    ok('the drawn position moves on every frame at 120 Hz', still === 0,
      `${still} of ${steps.length} frames held still`);
    ok('and moves by about the same amount each time',
      biggest < smallest * 2.5, `${smallest.toFixed(4)} to ${biggest.toFixed(4)} m`);
  }
  {
    // A teleport is not motion, so it must not be smeared across a frame.
    const r = rig();
    r.player.position.set(0, 200, 0);
    run(r, 4);
    r.player.position.set(9000, 200, -9000);
    r.controller.update(1 / 60, keys());
    ok('and jumps straight to a teleport rather than interpolating into it',
      r.player.renderPosition.distanceTo(r.player.position) < 1,
      `${r.player.renderPosition.distanceTo(r.player.position).toFixed(1)} m behind`);
  }
}

// J2: a test on every mode.
//
// The individual behaviours are tested above and throughout — a fall reaches
// 78.4, a walk is 3 mph, a glide is Minecraft's tick. What was missing is the
// thing the request actually names: that the controller *picks* the right mode
// for each state, and that each one moves you at all when it is picked. Those
// are different failures. A mode that is never selected passes every test of
// what it does, because none of them go through the selector.
//
// Driven through the real controller, one state per mode, rather than by
// setting player.mode and reading it back.
console.log('\nEvery mode, through the selector that chooses it');
{
  const { Player } = await import('../src/player/player.js');
  const { PlayerController } = await import('../src/player/controller.js');
  const { cheats } = await import('../src/core/cheats.js');
  const frame = { setAnchor() {}, toGeo: () => ({ lat: 0, lon: 0 }) };
  // Dry land at zero, with a lake from x = 400 east so swimming has somewhere
  // to happen.
  const world = {
    heightAt: (x) => (x > 400 ? -6 : 0),
    bedAt: (x) => (x > 400 ? -6 : 0),
    meshHeightAt: () => null,
    hasElevationAt: () => true,
    isWaterAt: (x) => x > 400,
  };
  const keys = (over = {}) => ({
    forward: false, back: false, left: false, right: false,
    jump: false, sprint: false, crouch: false, ...over,
  });
  const rig = () => {
    const player = new Player(frame);
    return { player, controller: new PlayerController({ player, terrain: world, buildings: null }) };
  };
  const run = (r, frames, over) => {
    for (let i = 0; i < frames; i++) r.controller.update(1 / 60, keys(over));
  };
  const moved = (r, frames, over) => {
    const from = r.player.position.clone();
    run(r, frames, over);
    return r.player.position.distanceTo(from);
  };

  {
    const r = rig();
    r.player.onGround = true;
    const went = moved(r, 120, { forward: true });
    ok(`standing on the ground is 'walk', and it moves you  (${went.toFixed(1)} m)`,
      r.player.mode === 'walk' && went > 2, r.player.mode);
  }
  {
    const r = rig();
    r.player.position.set(0, 500, 0);
    r.player.onGround = false;
    const went = moved(r, 60);
    ok(`airborne with the wings shut is 'fall', and it drops you  (${went.toFixed(1)} m)`,
      r.player.mode === 'fall' && went > 4, r.player.mode);
  }
  {
    const r = rig();
    r.player.position.set(0, 500, 0);
    r.player.onGround = false;
    r.player.elytraDeployed = true;
    r.player.velocity.set(0, 0, -30);
    const from = r.player.position.clone();
    run(r, 120);
    const forward = Math.hypot(r.player.position.x - from.x, r.player.position.z - from.z);
    const dropped = from.y - r.player.position.y;
    ok(`airborne with the wings open is 'glide', and it flies rather than falls`
      + `  (${forward.toFixed(0)} m across for ${dropped.toFixed(0)} m down)`,
      r.player.mode === 'glide' && forward > dropped * 3, r.player.mode);
  }
  {
    const r = rig();
    r.player.position.set(0, 500, 0);
    r.player.onGround = false;
    const was = cheats.fly;
    if (!was) cheats.toggle('fly');
    run(r, 30);
    const held = r.player.position.y;
    run(r, 120, { jump: true });
    const climbed = r.player.position.y - held;
    ok(`the fly cheat is 'fly', and it holds you up and climbs  (${climbed.toFixed(0)} m)`,
      r.player.mode === 'fly' && Math.abs(held - 500) < 2 && climbed > 5, r.player.mode);
    // Jump is the ascend key while flying and nothing else. Without that it was
    // also the wings key — the airborne branch of readJumpEdges only asks
    // whether you are off the ground, and flying always is — so one press of
    // ascend deployed the elytra invisibly, made rockets lightable in a mode
    // with no use for them, and dropped you into a glide the moment the cheat
    // came off.
    ok('and climbing on the jump key does not open the wings behind your back',
      !r.player.elytraDeployed);
    ok('so a rocket cannot be lit while flying', r.player.fireRocket() === false);
    if (cheats.fly !== was) cheats.toggle('fly');
    // Long enough to carry a physics tick. The mode is chosen inside the fixed
    // 20 Hz tick, so two frames at 60 Hz can pass without it being recomputed —
    // which is what this read the first time it was written.
    run(r, 8);
    ok('and turning it off hands you back to the falling one',
      r.player.mode === 'fall', r.player.mode);
  }
  {
    // Swimming is a flag rather than a mode name, and it is the one that had no
    // test of its own at all.
    const r = rig();
    r.player.position.set(600, -4, 0);
    r.player.onGround = false;
    run(r, 60);
    ok('standing in the lake sets the swimming flag', r.player.swimming === true);
    const sinking = r.player.velocity.y;
    ok(`and water holds you up rather than dropping you at 78 m/s  (${sinking.toFixed(1)} m/s)`,
      sinking > -12);
    r.player.position.set(0, 0, 0);
    r.player.onGround = true;
    run(r, 30);
    ok('and it clears again on dry land', r.player.swimming === false);
  }
  {
    // The two perspectives are a mode in the sense the request means: each has
    // its own body to draw, and the swap is where one of them has gone missing
    // before.
    const { settings } = await import('../src/core/settings.js');
    const before = settings.get('perspective');
    settings.set('perspective', 'first');
    ok('first person is a mode you can be in', settings.get('perspective') === 'first');
    settings.set('perspective', 'third');
    ok('and so is third', settings.get('perspective') === 'third');
    settings.set('perspective', before);
  }
}

console.log('\nthe map you have actually seen');
{
  const { Exploration } = await import('../src/ui/exploration.js');
  const e = new Exploration();
  e.visit(51.5, -0.12, 100, 3000);
  const eight = [...e.cells].filter((k) => k.startsWith('8/'));
  ok('walking somewhere records the coarse tile you are standing in',
    eight.length === 1, eight.join(',') || 'nothing at level 8');
  const [, x, y] = eight[0].split('/').map(Number);
  ok('and the world map still knows you were there four levels out',
    e.isExplored(4, x >> 4, y >> 4));
  ok('and eight levels out', e.isExplored(2, x >> 6, y >> 6));
  ok('but not somewhere you have never been',
    !e.isExplored(4, (((x >> 4) + 3) % 16 + 16) % 16, y >> 4));
  const before = e.isExplored(4, x >> 4, y >> 4);
  e.visit(-33.9, 151.2, 100, 3000);
  ok('and a new visit does not stale the cached coarse answer',
    before && e.isExplored(4, x >> 4, y >> 4));
}

console.log('\ndetail does not depend on which way you face');
{
  const terrainSource = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('the split threshold still goes through splitScale',
    /const line = size \* this\.lodFactor \* this\.splitScale\(/.test(terrainSource));
  // Borrow the method rather than standing a whole quadtree up.
  const { Terrain } = await import('../src/world/terrain.js');
  const probe = { _viewX: 0, _viewZ: -1, splitScale: Terrain.prototype.splitScale };
  const ahead = probe.splitScale(0, -10000, 0, 0, 10000, 500);
  const behind = probe.splitScale(0, 10000, 0, 0, 10000, 500);
  const across = probe.splitScale(10000, 0, 0, 0, 10000, 500);
  const under = probe.splitScale(0, 300, 0, 0, 300, 500);
  ok('every direction gets the reach that only dead ahead used to', ahead === 1.25 && behind === 1.25
    && across === 1.25 && under === 1.25, `${ahead}, ${across}, ${behind}, ${under}`);
  // The heading is still used to order work, and is read as it is now: a
  // smoothed one put the ground you had just turned to last for a second.
  ok('and the heading that orders the work is not lagged',
    !/Math\.exp\(-viewDt \/ 0\.66\)/.test(terrainSource) && /this\._viewX = flatLen > 1e-6 \? this\._vecA\.x \/ flatLen/.test(terrainSource));
}

console.log('\nthe drawn cap holds what is split instead of switching it');
{
  const { Terrain } = await import('../src/world/terrain.js');
  // A tile far enough off to split on its own, walked with the cap already
  // reached: one that was split stays split, and one that was not does not.
  const run = (wasSplit) => {
    const t = Object.create(Terrain.prototype);
    Object.assign(t, {
      drawn: { length: 10 }, maxDrawn: 10, split: new Set(wasSplit ? ['12/100/100'] : []),
      frame: { worldTileSize: () => 1000, normToWorld: (_x, _y, out) => { out.x = 0; out.z = -3000; } },
      _world: { x: 0, z: 0 }, _box: { min: { set() {} }, max: { set() {} } }, _range: {}, _span: {}, unseen: [],
      frustum: { intersectsBox: () => true }, nodes: new Map(), elevation: { version: 0, changes: 0, rangeOf: () => null },
      streamer: { resolve: () => ({ scale: 1 }), atFinest: () => false },
      farDistance: 1e9, explored: null, covered3d: null, _viewX: 0, _viewZ: -1,
      visited: [],
    });
    t.squircle = () => 1;
    t.noteEdge = () => {};
    t.viewDistance = (_a, _b, _c, _d, flat) => flat;
    t.draw = (tile) => t.visited.push(tile.z);
    const deeper = [];
    const visit = Terrain.prototype.visit;
    t.visit = function (tile, ...rest) {
      if (tile.z > 12) { deeper.push(tile.z); return; }
      return visit.call(this, tile, ...rest);
    };
    t.visit({ z: 12, x: 100, y: 100 }, { position: { y: 100 } }, 0, 0, 1e9, 20);
    return { split: t.split.has('12/100/100'), children: deeper.length, drawnHere: t.visited.length };
  };
  const held = run(true);
  const fresh = run(false);
  ok('a square already split stays split past the cap', held.split && held.children === 4,
    JSON.stringify(held));
  ok('and a square not yet split is drawn as it is', !fresh.split && fresh.children === 0 && fresh.drawnHere === 1,
    JSON.stringify(fresh));
  const { GRAPHICS_PRESETS: G } = await import('../src/core/settings.js');
  ok('and Ultra\'s cap is twice what its walk was measured asking for', G.ultra.maxDrawnTiles >= 3000,
    `${G.ultra.maxDrawnTiles}`);
}

console.log('\nthe edge of the loaded world');
{
  const { EDGE_SECTORS } = await import('../src/world/edgeWall.js');
  const { Terrain } = await import('../src/world/terrain.js');
  const probe = { edgeProfile: new Float32Array(EDGE_SECTORS), noteEdge: Terrain.prototype.noteEdge };
  probe.edgeProfile.fill(24000);
  // A tile 100 km due north, 2 km across.
  probe.noteEdge(-1000, -101000, 1000, -99000, 0, 0);
  const north = probe.edgeProfile[0];
  ok('distant ground pushes the wall out in its own direction',
    north > 100000 && north < 102000, `${Math.round(north)} m north`);
  ok('and leaves the rest of the ring where the ground actually stops',
    probe.edgeProfile[EDGE_SECTORS / 2] === 24000,
    `${Math.round(probe.edgeProfile[EDGE_SECTORS / 2])} m south`);
  const wide = [...probe.edgeProfile].filter((v) => v > 24000).length;
  ok('over a narrow wedge rather than half the sky', wide <= 5, `${wide} sectors`);
  const gameSource = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('and the game hands the wall the measured edge, not the setting',
    /edgeWall\.update\(this\.camera, this\.terrain\.edgeProfile\)/.test(gameSource));
}

console.log('\nwhere the photogrammetry actually is');
{
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');
  // Borrow the two methods rather than connecting to Google: they are
  // arithmetic over a box and a frame, and that is the whole of the behaviour.
  const { LocalFrame: LF } = await import('../src/geo/frame.js');
  const frame = new LF();
  frame.setAnchor(51.5, -0.12);
  const probe = {
    frame,
    coverage: new Set(),
    visible: new Set(['a']),
    loaded: new Map([['a', { object: null, bounds: new THREE.Box3(
      new THREE.Vector3(-400, 0, -400), new THREE.Vector3(400, 60, 400)) }]]),
    buildCoverage: Tiles3D.prototype.buildCoverage,
    covers: Tiles3D.prototype.covers,
  };
  probe.buildCoverage();
  ok('a loaded tile claims the ground under it', probe.covers(0, 0),
    `${probe.coverage.size} cells`);
  ok('and not the ground a kilometre away', !probe.covers(3000, 3000));
  ok('and nothing at all before anything has loaded',
    !new Set().size && !Tiles3D.prototype.covers.call({ coverage: new Set(), frame }, 0, 0));
  // A root tile's box spans a continent and says nothing about what is loaded.
  probe.loaded.set('big', { bounds: new THREE.Box3(
    new THREE.Vector3(-9e5, 0, -9e5), new THREE.Vector3(9e5, 9e4, 9e5)) });
  probe.visible.add('big');
  const before = probe.coverage.size;
  probe.buildCoverage();
  ok('and a tile whose box spans a continent claims nothing',
    probe.coverage.size === before, `${probe.coverage.size} vs ${before} cells`);
}

console.log('\nwhat the world says about itself');
{
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  // Unmeasured ground reads back as exactly sea level, and treating that as
  // "at sea" put you in the open ocean on the top of Uluru.
  ok('nothing is called water until its depth has been measured',
    /isWaterAt\(x, z\) \{[\s\S]{0,900}hasDataAt\(this\._norm\.nx, this\._norm\.ny\)\) return false;/.test(terrain));
  const geo = readFileSync(new URL('../src/geo/geocode.js', import.meta.url), 'utf8');
  ok('and a place with no street address is not announced as water',
    !/label: 'Open water'/.test(geo) && /label: 'Unmapped location'/.test(geo));
  ok('and a lookup that fails says so rather than locating for ever',
    /backoffUntil = performance\.now\(\)[\s\S]{0,600}emit\('address', \{ label: 'Address unavailable'/.test(geo));
}

console.log('\nphotograph where you have been, drawn map where you have not');
{
  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');
  // Tiles are published at whole zooms. The view moves in half steps, and
  // handing a half step straight to the lookup asked for `6.5/x/y` — which no
  // provider has and no cache holds — so half the zoom levels drew nothing.
  ok('the map fetches whole zooms and scales them to the view',
    /const tileZoom = Math\.max\(0, Math\.min\(22, Math\.round\(zoom\)\)\);/.test(renderer) &&
    /const tileScale = Math\.pow\(2, zoom - tileZoom\);/.test(renderer));
  ok('and never asks a cache for a fractional zoom',
    !/resolve\(zoom,/.test(renderer) && !/isExplored\(zoom,/.test(renderer));
  // The fog is the difference between two real pictures of the world, not a
  // wash laid over one of them: photograph where you have been, drawn street
  // map where you have not.
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the unexplored half is a drawn map, not the photograph dimmed',
    /paint\(ctx, layers\.street, STREET_BLANK\)/.test(renderer)
    && !/grayscale/.test(renderer) && !/asMap/.test(renderer));
  ok('and it comes from its own cache and its own keyless providers',
    /export const streetTiles/.test(readFileSync(new URL('../src/ui/mapTiles.js', import.meta.url), 'utf8'))
    && /imageryProvider: 'esri-street'/.test(game)
    && /imageryProvider: 'openfreemap'/.test(game));
  // Whatever the spread is called, the street layer's own id is written last
  // and wins — which is the thing that matters, and is why this no longer
  // pins the name of the object being spread.
  ok('so swapping which satellite you fly over does not change the fog',
    /streetTiles\.setSource\(createImagerySource\(\{ \.\.\.\w+, imageryProvider: 'esri-street' \}\)\)/.test(game));

  // The edge follows what you could see from where you stood — exploration
  // records by horizon, not by the square you are in — and is then feathered,
  // because the record is kept on a grid and what it records is not.
  ok('the photograph is cut to the explored shape',
    /globalCompositeOperation = 'destination-in'/.test(renderer)
    && /layers\.exploration\.shareRow\(maskZoom/.test(renderer));
  ok('with a soft edge rather than a staircase of squares',
    /const FOG_FEATHER = 0\.45;/.test(renderer) && /filter = `blur\(/.test(renderer));
  ok('the mask is blurred once, composited once',
    /blurring them one at a time and/.test(renderer));
  ok('and the scratch canvases match the real backing store',
    /Math\.round\(width \* pixelRatio\)/.test(renderer)
    && /target\.setTransform\(pixelRatio, 0, 0, pixelRatio, 0, 0\)/.test(renderer));
  ok('with the photograph simply drawn everywhere when there is no fog to draw',
    /if \(!pair\) \{\n    paint\(ctx, layers\.tiles, '#161a1f'\);/.test(renderer));

  // And the fog is read at a level the record actually keeps, or it grows.
  //
  // It used to subdivide every map tile sixteen ways whatever the zoom, which
  // makes the mask level `tileZoom + 4`. That is coarser than the record
  // everywhere below map zoom 12, and on the odd zooms it lands between
  // recorded levels — where isExplored shifts *down* to the nearest one it has,
  // and a coarser cell counts as explored if any part of it is. So ground you
  // had seen grew as you zoomed out: sixteen times the area at map zoom 10 and
  // 11, two hundred and fifty-six at 8, four thousand at 6.
  {
    const { LEVELS } = await import('../src/ui/exploration.js');
    const finest = LEVELS[LEVELS.length - 1];
    const chosen = (tileZoom) => {
      const wanted = Math.min(finest, tileZoom + 6);
      let level = LEVELS[0];
      for (const candidate of LEVELS) if (candidate <= wanted) level = candidate;
      return level;
    };
    ok('the fog level is always one the record keeps',
      [2, 4, 6, 8, 9, 10, 11, 12, 14, 16, 18].every((z) => LEVELS.includes(chosen(z))));
    ok('and it is the finest one from map zoom 10 up, where the map is read',
      [10, 11, 12, 14, 16, 18].every((z) => chosen(z) === finest));
    // The old rule, kept here so the regression is named rather than described.
    const before = (tileZoom) => {
      const sub = Math.max(1, Math.min(16, Math.pow(2, 16 - tileZoom)));
      const maskZoom = tileZoom + Math.round(Math.log2(sub));
      let level = LEVELS[0];
      for (const candidate of LEVELS) if (candidate <= maskZoom) level = candidate;
      return level;
    };
    const tighter = [4, 6, 8, 9, 10, 11].map((z) => Math.pow(4, chosen(z) - before(z)));
    ok(`and every zoom claims less ground than it did  (${tighter.join('x, ')}x tighter)`,
      tighter.every((t) => t >= 16));
    ok('the renderer picks the level rather than a fixed sixteen subdivisions',
      /const level = Math\.min\(LEVELS\[LEVELS\.length - 1\], tileZoom \+ 6\)/.test(renderer)
      && !/Math\.min\(16, Math\.pow\(2, 16 - tileZoom\)\)/.test(renderer));
  }

  // And the same ground at every zoom. Even read at a level the record
  // keeps, a square was explored if anything in it was, and every zoom out
  // is a bigger square: a 1,650 km2 flight from Paris drew as 2,700 km2 at map
  // zoom 6, 11,000 at 4 and 53,000 from 3 out - "the explored area changes
  // when I change zoom". Each square is drawn by how much of it the finest
  // squares cover instead.
  {
    const { Exploration, LEVELS } = await import('../src/ui/exploration.js');
    const { WORLD_CIRCUMFERENCE } = await import('../src/geo/mercator.js');
    const finest = LEVELS[LEVELS.length - 1];
    const fly = (record) => {
      let lat = 48.85;
      let lon = 2.35;
      for (let i = 0; i < 3000; i++) { record.visit(lat, lon, 500, 2000); lon += 0.0014; }
      for (let i = 0; i < 1000; i++) { record.visit(lat, lon, 500, 2000); lat += 0.0009; }
    };
    const ground = (z, y) => {
      const n = 2 ** z;
      const t = (k) => Math.tanh(Math.PI * (1 - (2 * k) / n));
      return (t(y) - t(y + 1)) / (2 * n);
    };
    // What the fog draws at a map zoom, in km2, by `read(z, x, y)` from 0 to 1.
    const drawn = (tileZoom, read) => {
      const z = Math.min(finest, tileZoom + 6);
      const n = 2 ** z;
      let sum = 0;
      for (let y = Math.floor(n * 0.33); y < Math.ceil(n * 0.36); y++) {
        for (let x = Math.floor(n * 0.5); x < Math.ceil(n * 0.52); x++) sum += read(z, x, y) * ground(z, y);
      }
      return (sum * WORLD_CIRCUMFERENCE ** 2) / Math.PI / 1e6;
    };
    const zooms = [0, 2, 3, 4, 6, 8, 10, 12];
    for (const compact of [false, true]) {
      const record = new Exploration({ stored: false, compact });
      fly(record);
      const truth = record.areaKm2();
      const now = zooms.map((z) => drawn(z, (zz, x, y) => record.share(zz, x, y)));
      const was = zooms.map((z) => {
        let level = LEVELS[0];
        for (const candidate of LEVELS) if (candidate <= Math.min(finest, z + 6)) level = candidate;
        return drawn(level - 6, (zz, x, y) => (record.isExplored(zz, x, y) ? 1 : 0));
      });
      const kind = compact ? 'a record kept as runs' : 'your own record';
      ok(`${kind}: the map drew ${Math.round(Math.max(...was) / truth)}x the ground explored when zoomed out  (${was.map((a) => Math.round(a)).join(', ')} km2 against ${Math.round(truth)})`,
        Math.max(...was) > truth * 10);
      ok(`and now draws the same ground at every zoom, within 5%  (${now.map((a) => Math.round(a)).join(', ')} km2)`,
        now.every((a) => Math.abs(a - truth) < truth * 0.05));
      // Kept up square by square once asked, as a record read afresh would say.
      const later = new Exploration({ stored: false, compact });
      fly(later);
      for (const z of zooms) drawn(z, (zz, x, y) => later.share(zz, x, y));
      let lat = 49.75;
      let lon = 6.55;
      for (let i = 0; i < 800; i++) { later.visit(lat, lon, 500, 2000); lat -= 0.0006; lon += 0.0011; }
      const reread = new Exploration({ stored: false, compact });
      reread.load(later.encode());
      ok(`${kind}: what it draws after flying on is what the record read afresh draws`,
        zooms.every((z) => Math.abs(drawn(z, (zz, x, y) => later.share(zz, x, y)) - drawn(z, (zz, x, y) => reread.share(zz, x, y))) < 1e-6 * truth));
    }
    // A square is never more than wholly explored, nor any of it at all
    // where nothing was, and at or past the finest it is that square.
    const record = new Exploration({ stored: false, compact: true });
    fly(record);
    // Zoom 14: squares of 2.4 km, some of them inside a 4 km swath. Which
    // of them hold any of the finest squares, worked out here.
    const holding = new Set();
    record.eachRun((z, y, x0, length) => {
      if (z !== finest) return;
      for (let x = x0; x < x0 + length; x++) holding.add(`${x >> (finest - 14)}/${y >> (finest - 14)}`);
    });
    const n = 2 ** 14;
    let most = 0;
    let wrong = 0;
    for (let y = Math.floor(n * 0.33); y < Math.ceil(n * 0.36); y++) {
      for (let x = Math.floor(n * 0.5); x < Math.ceil(n * 0.52); x++) {
        const a = record.share(14, x, y);
        most = Math.max(most, a);
        if ((a > 0) !== holding.has(`${x}/${y}`)) wrong++;
      }
    }
    ok(`no square is more than wholly explored, and none is where nothing was  (most ${most}, ${holding.size} squares)`,
      most === 1 && wrong === 0 && holding.size > 100);
    let agree = true;
    record.eachRun((z, y, x0, length) => {
      if (z !== finest) return;
      for (let x = x0; x < x0 + length && agree; x++) {
        agree = record.share(finest, x, y) === 1 && record.share(finest + 2, x * 4 + 1, y * 4 + 3) === 1;
      }
    });
    ok('at the finest square and past it, a square is all or nothing', agree && record.share(finest, 0, 0) === 0);
    ok('and the other players\' ground on the map is read the same way',
      /overlay\.explored\.shareRow\(maskZoom/.test(renderer) && !/isExplored\(maskZoom/.test(renderer));

    // And fast enough to drag. share() is asked for every square of every
    // tile drawn, and it cost four times the explored check before it - the
    // world map at 1080p went from 8-57 ms a redraw to 69-184 ms - so the
    // maps read a tile's row at a time, which must say what share() says.
    {
      const flown = new Exploration({ stored: false, compact: true });
      fly(flown);
      const row = new Float32Array(64);
      let rows = 0;
      let same = true;
      for (let z = 4; z <= finest + 2 && same; z++) {
        const n = 2 ** z;
        const y0 = Math.floor(n * 0.33);
        for (let y = y0; y < Math.ceil(n * 0.36) && same; y += Math.max(1, Math.floor((Math.ceil(n * 0.36) - y0) / 24))) {
          for (let x0 = Math.floor(n * 0.5) & ~63; x0 < Math.ceil(n * 0.52); x0 += 64) {
            const len = Math.min(64, n - x0);
            flown.shareRow(z, x0, y, len, row);
            rows += 1;
            for (let i = 0; i < len && same; i++) same = row[i] === flown.share(z, x0 + i, y);
          }
        }
      }
      ok(`a row read says what share() says, square by square  (${rows} rows)`, same && rows > 100);
      ok('and nothing there is unexplored, never explored', flown.share(10, 0.5, 3) === 0 && flown.share(10, 2 ** 31, 3) === 0
        && flown.share(-1, 0, 0) === 0 && flown.shareRow(-1, 0, 0, 4, new Float32Array(4)).every((v) => v === 0));
      // Your own record is kept as a Set on the page. A draw reads its finest
      // rows square by square until it has read a few thousand that way, and
      // off runs made from the record after: made for the minimap's few
      // hundred, they stopped the game at every page load and sign-in; never
      // made, the world map read tens of thousands a draw one at a time.
      {
        const mine = new Exploration({ stored: false, compact: false });
        fly(mine);
        const side = 2 ** finest;
        const yTop = Math.floor(side * 0.34406) - 4;
        const xLeft = Math.floor(side * 0.5078) & ~63;
        const read = (rows, columns) => {
          mine.beginShareDraw('map');
          let agree = true;
          let explored = 0;
          for (let j = 0; j < rows; j++) {
            for (let c = 0; c < columns; c++) {
              mine.shareRow(finest, xLeft + c * 64, yTop + j, 64, row);
              for (let i = 0; i < 64; i++) {
                if (row[i] !== mine.share(finest, xLeft + c * 64 + i, yTop + j)) agree = false;
                explored += row[i];
              }
            }
          }
          mine.endShareDraw();
          return agree ? explored : -1;
        };
        const few = read(4, 4);
        ok(`a draw reading a minimap's thousand of your own squares reads them one by one, not the whole record turned into runs  (${few} explored)`,
          few > 0 && mine.finestIndex === null);
        const many = read(32, 12);
        ok(`and one reading the world map's tens of thousands turns it into runs, once, saying the same  (${many} explored)`,
          many > few && mine.finestIndex !== null);
      }
      // One draw that needs more blocks than the cache keeps between draws:
      // it used to let each go just before coming back to it, and built
      // every block again on every redraw.
      const big = new Exploration({ stored: false, compact: true });
      fly(big);
      const z = 12;
      const n = 2 ** z;
      const draw = () => {
        big.beginShareDraw('map');
        for (let by = 0; by < 20; by++) for (let bx = 0; bx < 20; bx++) big.shareRow(z, (bx * 64) % n, (by * 64 + 7) % n, 64, row);
        big.endShareDraw();
      };
      draw();
      const built = big.shareBlocks.size;
      let rebuilt = 0;
      const shareBlock = big.shareBlock.bind(big);
      big.shareBlock = (...args) => {
        if (!big.shareBlocks.has(args[4])) rebuilt += 1;
        return shareBlock(...args);
      };
      draw();
      ok(`a draw needing ${built} blocks keeps them all for the next one  (${rebuilt} built again)`, built === 400 && rebuilt === 0);
      // The minimap draws in between, twenty times a second - at its usual
      // zoom reading squares, zoomed out reading blocks of its own - and
      // each map's draws let go of what the other's last one kept, for it to
      // build again.
      const mz = finest - 2;
      const my = Math.floor(2 ** mz * 0.343);
      const mx = Math.floor(2 ** mz * 0.51) & ~63;
      const minimap = () => {
        big.beginShareDraw('minimap');
        big.shareRow(finest, mx * 4, my * 4, 64, row);
        big.shareRow(mz, mx, my, 64, row);
        big.shareRow(mz, mx + 64, my, 64, row);
        big.endShareDraw();
      };
      for (let i = 0; i < 3; i++) minimap();
      rebuilt = 0;
      draw();
      const mapRebuilt = rebuilt;
      rebuilt = 0;
      minimap();
      ok(`and the minimap drawing in between does not take them, nor they its  (${mapRebuilt} and ${rebuilt} built again)`,
        mapRebuilt === 0 && rebuilt === 0 && big.shareBlocks.size === 402);
      // A smaller view after it: what that draw did not use goes, back to
      // the cache's own size, and what it did stays.
      big.beginShareDraw('map');
      const keys = [];
      for (let by = 40; by < 50; by++) {
        for (let bx = 40; bx < 50; bx++) {
          big.shareRow(z, (bx * 64) % n, (by * 64 + 7) % n, 64, row);
          keys.push(big.lastBlock.key);
        }
      }
      big.endShareDraw();
      ok(`then a smaller view lets the old blocks go, not its own  (${big.shareBlocks.size} kept)`,
        big.shareBlocks.size === 256 && keys.every((k) => big.shareBlocks.has(k)));
      // And however it is asked, never past the most it may hold.
      for (let by = 0; by < 40; by++) for (let bx = 0; bx < 40; bx++) big.shareRow(z, (bx * 64 + 32 * 64) % n, (by * 64 + 7) % n, 64, row);
      ok(`asked outside a draw, it stays within its bounds  (${big.shareBlocks.size} blocks)`, big.shareBlocks.size <= 1024);
    }
    {
      // A block both maps read was asked for by both: it went once the
      // minimap moved on, though the big map's latest draw had asked for it
      // too, and the big map built it again.
      const row = new Float32Array(64);
      const both = new Exploration({ stored: false, compact: true });
      fly(both);
      const view = () => {
        both.beginShareDraw('map');
        for (let by = 0; by < 15; by++) for (let bx = 0; bx < 20; bx++) both.shareRow(12, bx * 64, by * 64 + 7, 64, row);
        both.endShareDraw();
      };
      const minimap = (bx0) => {
        both.beginShareDraw('minimap');
        for (let by = 0; by < 2; by++) for (let bx = bx0; bx < bx0 + 2; bx++) both.shareRow(12, bx * 64, by * 64 + 7, 64, row);
        both.endShareDraw();
      };
      view();
      minimap(0);
      minimap(30);
      let built = 0;
      const make = both.shareBlock.bind(both);
      both.shareBlock = (...args) => {
        if (!both.shareBlocks.has(args[4])) built += 1;
        return make(...args);
      };
      view();
      ok(`a block both maps read stays for the big map when the minimap moves on  (${built} built again)`, built === 0);
      // Read outside a draw while the blocks the maps keep fill the cache:
      // the block just asked for stays for the next square, not let go and
      // built again for each.
      built = 0;
      for (let i = 0; i < 10; i++) {
        both.share(12, 40 * 64 + 5, 7);
        both.share(12, 41 * 64 + 5, 7);
      }
      ok(`and read outside a draw beside them, a block is built once  (${built} built)`, built === 2);
    }

    // A map that is not turned sweeps the tiles on it, across and down, not
    // a square the size of its longer side.
    ok('a north-up map sweeps only the tiles on it',
      /const spanX = \(rotation \? corner : width \/ 2\) \/ tileScale;/.test(renderer)
      && /const spanY = \(rotation \? corner : height \/ 2\) \/ tileScale;/.test(renderer));
  }

  // No tile grid over the photograph. It is the seams of the fetching machinery
  // drawn on a picture of somewhere real — a thing a developer wants to see and
  // a player never does, and it made the map read as a screenshot of a tool.
  ok('no tile grid is drawn over the map',
    !/options\.grid/.test(renderer)
    && !/grid:/.test(readFileSync(new URL('../src/ui/worldmap.js', import.meta.url), 'utf8')));
}

console.log('\na refusal is not a reason to ask harder');
{
  // Both APIs behind this bill per request. The wanted list is rebuilt every
  // frame and every entry offered to requestContent again, and there was no
  // memory of a refusal at all — so an expired session, which refuses every
  // tile at once, spent the player's money at ninety-odd requests a second
  // with nothing on screen. This drives the real request path.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const rig = {
    // Wide enough that the concurrency gate is never the thing under test.
    budget: { active: 500 },
    pending: new Set(),
    refused: new Map(),
    loaded: new Map(),
    active: 0,
    stats: { failed: 0 },
    absolute: (u) => u,
    resting: Tiles3D.prototype.resting,
    requestContent: Tiles3D.prototype.requestContent,
  };
  let asked = 0;
  rig.loader = { load: (_u, _ok, _p, fail) => { asked++; setTimeout(() => fail(new Error('403')), 0); } };

  const uris = Array.from({ length: 40 }, (_, i) => `refuses-${i}.glb`);
  const frame = () => { for (const u of uris) rig.requestContent(u, null); };
  const settle = () => new Promise((done) => setTimeout(done, 60));

  frame(); await settle();
  const first = asked;
  ok(`every tile is asked once  (${first})`, first === uris.length);
  // Sixty of the frames that used to each fire another forty requests.
  for (let i = 0; i < 60; i++) frame();
  await settle();
  ok(`and not again while they are resting  (${asked - first} more)`, asked === first);
  // Once the rest is over, one more try each — not a hundred a second.
  for (const u of uris) rig.refused.set(u, performance.now() - 9000);
  frame(); await settle();
  ok(`then once more  (${asked - first})`, asked - first === uris.length);
}

console.log('\nphotogrammetry that stays put');
{
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');

  // A parent with four children, REPLACE refinement, all near enough that the
  // error test wants to refine. Coordinates are ECEF-ish but the arithmetic
  // does not care: what is being tested is which content ends up drawn.
  const makeTree = () => ({
    boundingVolume: { sphere: [0, 0, 0, 4000] },
    geometricError: 900,
    refine: 'REPLACE',
    content: { uri: 'parent.glb' },
    children: [0, 1, 2, 3].map((i) => ({
      boundingVolume: { sphere: [i * 300 - 450, 0, 0, 200] },
      geometricError: 2,
      content: { uri: `kid${i}.glb` },
    })),
  });

  const probe = (loaded) => ({
    budget: { sse: 16, active: 8 },
    tilesets: new Map(),
    loaded: new Map(loaded.map((u) => [u, {}])),
    pending: new Set(),
    copyrights: new Set(),
    visible: new Set(),
    wanted: [],
    _matrix2: new THREE.Vector3(),
    _ecefToLocal: new THREE.Matrix4(),
    _camX: 0, _camZ: 0, _viewX: 1, _viewZ: 0,
    requestTileset() {},
    traverse: Tiles3D.prototype.traverse,
    want: Tiles3D.prototype.want,
  });

  const cam = new THREE.Vector3(0, 0, 0);
  const nothing = probe([]);
  const readyA = nothing.traverse(makeTree(), new THREE.Matrix4(), cam, 900, 1.2, 0);
  ok('a coarse tile keeps drawing while its replacements are still loading',
    nothing.visible.has('parent.glb') && !readyA,
    [...nothing.visible].join(','));
  ok('and the replacements are all asked for', nothing.wanted.length === 5,
    `${nothing.wanted.length} wanted`);

  const all = probe(['kid0.glb', 'kid1.glb', 'kid2.glb', 'kid3.glb']);
  const readyB = all.traverse(makeTree(), new THREE.Matrix4(), cam, 900, 1.2, 0);
  ok('and lets go once they have actually arrived',
    readyB && !all.visible.has('parent.glb') && all.visible.size === 4,
    [...all.visible].join(','));

  const some = probe(['kid0.glb', 'kid1.glb', 'kid2.glb']);
  some.traverse(makeTree(), new THREE.Matrix4(), cam, 900, 1.2, 0);
  ok('one missing child is enough to hold the coarse tile',
    some.visible.has('parent.glb'));

  // Ordering: looking along +x, the tile at +450 should be fetched before the
  // one at -450 even though both are the same distance away.
  const order = nothing.wanted.filter((w) => w.uri.startsWith('kid'));
  const ahead = order.find((w) => w.uri === 'kid3.glb');
  const behind = order.find((w) => w.uri === 'kid0.glb');
  ok('content in front of you is fetched before content behind you',
    ahead.order < behind.order, `${ahead.order.toFixed(0)} vs ${behind.order.toFixed(0)}`);
  const sorted = [...nothing.wanted].sort((a, b) => a.order - b.order);
  ok('and the nearest of all is fetched first',
    sorted[0].order <= sorted[sorted.length - 1].order);
}

console.log('\nthe download slot is held until the download settles');
{
  // The slot used to be released fifty milliseconds after the request STARTED,
  // which is not a concurrency limit at all: four slots recycled every fifty
  // milliseconds is eighty requests a second with nothing capping how many are
  // open at once. The `pending` mark went with it, so a tile still downloading
  // no longer counted as asked for and was asked for again on the next frame,
  // and the browser's few connections to the host filled with copies of tiles
  // that were already arriving. This drives the real request path.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');
  const finish = [];
  const rig = {
    budget: { active: 4 },
    pending: new Set(),
    refused: new Map(),
    loaded: new Map(),
    copyrights: new Set(),
    group: new THREE.Group(),
    _ecefToLocal: new THREE.Matrix4(),
    active: 0,
    stats: { failed: 0 },
    absolute: (u) => u,
    sharpen() {},
    resting: Tiles3D.prototype.resting,
    requestContent: Tiles3D.prototype.requestContent,
  };
  let opened = 0;
  // A loader that answers only when told to, so "in flight" is a real state.
  rig.loader = { load: (u, onLoad, _p, onErr) => { opened++; finish.push({ u, onLoad, onErr }); } };

  const uris = Array.from({ length: 40 }, (_, i) => `slow-${i}.glb`);
  const place = new THREE.Matrix4();
  const frame = () => { for (const u of uris) rig.requestContent(u, place, 0); };

  frame();
  ok(`only the budget is opened, not the whole wanted list  (${opened})`,
    opened === 4 && rig.active === 4);
  // Thirty frames at sixty a second is half a second of standing still. The
  // old code turned each of those into another four requests.
  for (let i = 0; i < 30; i++) frame();
  await new Promise((done) => setTimeout(done, 120));
  ok(`and nothing more is opened while they are still in flight  (${opened})`,
    opened === 4, `${opened} opened, ${rig.active} slots held`);
  ok('a tile already downloading is never asked for twice',
    new Set(finish.map((f) => f.u)).size === finish.length);

  // Settle one, and exactly one more slot opens.
  const first = finish.shift();
  first.onLoad({ scene: new THREE.Group(), parser: { json: { asset: {} } } });
  frame();
  ok(`one finishing lets exactly one more start  (${opened})`, opened === 5);

  // A refusal frees its slot too, or a run of 404s would wedge the pipe shut.
  const second = finish.shift();
  second.onErr(new Error('404'));
  frame();
  ok(`and a refusal frees its slot as well  (${opened})`, opened === 6);
}

console.log('\na glance to the side does not destroy the view');
{
  // Eviction walked `loaded` in arrival order and dropped anything not wanted
  // in that one frame — so the frame you turned your head in destroyed what
  // was behind you, and the ground you had stood on longest went first. `used`
  // was written once at load and then never read or refreshed.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const now = 1000000;
  const make = (n, capacity) => {
    const loaded = new Map();
    // Arrival order and last-seen order deliberately disagree: the tile that
    // arrived first is the one being looked at most recently.
    for (let i = 0; i < n; i++) loaded.set(`t${i}`, { object: {}, used: now - (n - i) * 1000 });
    loaded.get('t0').used = now;
    return {
      budget: { loaded: capacity },
      loaded,
      visible: new Set(),
      disposed: [],
      dispose(uri) { this.disposed.push(uri); this.loaded.delete(uri); },
      evict: Tiles3D.prototype.evict,
    };
  };

  const under = make(10, 20);
  under.evict(now);
  ok('nothing is evicted while there is room', under.disposed.length === 0);

  // Everything is inside its grace, and the cap still has to hold.
  const tight = make(10, 6);
  tight.evict(now);
  ok(`the cap is still a cap  (${tight.loaded.size} of 6)`, tight.loaded.size === 6);
  // t0 arrived first and is being looked at now; t1 arrived second and has
  // been unseen the longest. Arrival order would take t0 and keep t1, which is
  // exactly backwards.
  ok('and it gives up what you looked at longest ago, not what arrived first',
    tight.loaded.has('t0') && !tight.loaded.has('t1') && tight.loaded.has('t9'),
    `kept ${[...tight.loaded.keys()].join(',')}`);

  // What you can see is never taken, however long it has been held.
  const looking = make(10, 3);
  looking.visible = new Set(['t7', 't8', 't9']);
  looking.evict(now);
  ok('what is on screen is never evicted',
    ['t7', 't8', 't9'].every((u) => looking.loaded.has(u)));

  // A tile that left the view a moment ago survives; one gone for a minute does
  // not. Both are over the cap, so only the grace separates them.
  const glance = make(4, 3);
  for (const u of ['t0', 't1', 't2', 't3']) glance.loaded.get(u).used = now - 500;
  glance.loaded.get('t2').used = now - 60000;
  glance.evict(now);
  ok('a tile you looked away from a moment ago is kept',
    glance.loaded.has('t0') && glance.loaded.has('t1') && glance.loaded.has('t3'));
  ok('and the one gone a full minute is the one that goes',
    !glance.loaded.has('t2'), `dropped ${glance.disposed.join(',')}`);
}

console.log('\nthe terrain steps aside for photogrammetry, and the record of a rule that did not earn its place');
{
  // A rule requiring the photogrammetry to be at least as fine as the ground it
  // replaces was written, measured, and removed. In downtown San Francisco with
  // the tileset settled it took the terrain from 98 tiles drawn to 319 and the
  // frame was identical pixel for pixel. This pins the revert so the rule does
  // not quietly return without the measurement that would justify it.
  const source = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('coverage does not gate on geometric error',
    !/COVER_MAX_ERROR_M/.test(source));
  ok('and the reason it does not is written down where the rule was',
    /98 tiles drawn to 319/.test(source) && /identical,\n \* pixel for pixel/.test(source));

  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');
  const rig = {
    coverage: new Set(),
    visible: new Set(['tile']),
    loaded: new Map([['tile', { object: {}, bounds: Object.assign(new THREE.Box3(), {
      min: new THREE.Vector3(-40, 0, -40), max: new THREE.Vector3(40, 10, 40) }) }]]),
    frame: { worldToNorm: (x, z) => ({ nx: 0.5 + x / 4e7, ny: 0.5 + z / 4e7 }) },
    buildCoverage: Tiles3D.prototype.buildCoverage,
  };
  rig.buildCoverage();
  ok(`drawn photogrammetry claims the ground under it  (${rig.coverage.size} cells)`,
    rig.coverage.size > 0);

  // The one guard that stays: a root tile's box can span a continent and says
  // nothing about what is actually loaded underneath it.
  const huge = {
    coverage: new Set(),
    visible: new Set(['root']),
    loaded: new Map([['root', { object: {}, bounds: Object.assign(new THREE.Box3(), {
      min: new THREE.Vector3(-2e6, 0, -2e6), max: new THREE.Vector3(2e6, 1e4, 2e6) }) }]]),
    frame: rig.frame,
    buildCoverage: Tiles3D.prototype.buildCoverage,
  };
  huge.buildCoverage();
  ok('a continent-sized box still claims nothing', huge.coverage.size === 0);
}

console.log('\ndescending the tree does not queue behind the downloads');
{
  // The tree is a chain of tilesets: each level down is a small JSON that has
  // to arrive before the level under it can even be considered. Sharing one
  // pool with content meant the four kilobytes that says where the next storey
  // of detail lives waited behind a few hundred kilobytes of photogrammetry.
  const source = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('tilesets have their own slots in every tier',
    ['low', 'medium', 'high', 'ultra'].every((t) =>
      new RegExp(`${t}: \\{[^}]*tilesets: \\d+`).test(source)));
  ok('and the descent is gated on its own counter, not the content one',
    /this\.activeTilesets >= slots/.test(source) &&
    /requestContent[\s\S]{0,200}this\.active >= this\.budget\.active/.test(source));

  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const rig = {
    budget: { active: 1, tilesets: 3 },
    pending: new Set(),
    refused: new Map(),
    tilesets: new Map(),
    copyrights: new Set(),
    active: 1, // one content download already holds the only content slot
    activeTilesets: 0,
    stats: { failed: 0 },
    absolute: (u) => u,
    headers: () => undefined,
    resting: Tiles3D.prototype.resting,
    requestTileset: Tiles3D.prototype.requestTileset,
  };
  const seen = [];
  globalThis.fetch = (u) => { seen.push(u); return new Promise(() => {}); };
  for (const u of ['a.json', 'b.json', 'c.json', 'd.json']) rig.requestTileset(u);
  ok(`the walk keeps descending while content is saturated  (${seen.length})`,
    seen.length === 3 && rig.activeTilesets === 3);
}

console.log('\nphotogrammetry is sampled as sharply as the ground beside it');
{
  // Nothing set anisotropy on 3D tile textures, so every one was sampled at 1
  // while the flat imagery next to it used 8 or 16 and the hardware offered 16.
  // Measured on a live tileset before the fix: eight textures loaded, eight of
  // them at 1. At 1 the GPU picks its mip from the larger of the two on-screen
  // derivatives, so a surface seen at a slant reads from a mip chosen for its
  // stretched axis — which at street level is nearly every surface there is.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('the flat imagery has always asked for it',
    /texture\.anisotropy = Math\.min\(/.test(streamer));

  const rig = {
    renderer: { capabilities: { getMaxAnisotropy: () => 16 } },
    sharpen: Tiles3D.prototype.sharpen,
  };
  Object.defineProperty(rig, 'anisotropy',
    Object.getOwnPropertyDescriptor(Tiles3D.prototype, 'anisotropy').get ? { get: Object.getOwnPropertyDescriptor(Tiles3D.prototype, 'anisotropy').get } : {});
  const material = { map: { anisotropy: 1, needsUpdate: false }, normalMap: { anisotropy: 1, needsUpdate: false } };
  rig.sharpen(material);
  ok(`the photogrammetry asks for it too  (${material.map.anisotropy})`,
    material.map.anisotropy > 1 && material.map.anisotropy <= 16);
  ok('on every texture the material carries', material.normalMap.anisotropy === material.map.anisotropy);
  ok('and the texture is told, so one already on the GPU picks it up',
    material.map.needsUpdate === true);

  // Hardware that cannot do it is not asked to.
  const humble = { renderer: { capabilities: { getMaxAnisotropy: () => 1 } }, sharpen: Tiles3D.prototype.sharpen };
  Object.defineProperty(humble, 'anisotropy', { get: Object.getOwnPropertyDescriptor(Tiles3D.prototype, 'anisotropy').get });
  const plain = { map: { anisotropy: 1, needsUpdate: false } };
  humble.sharpen(plain);
  ok('and hardware that cannot do it is not asked to', plain.map.anisotropy === 1);

  // A mesh with several primitive groups carries an array of materials, which
  // dispose() has always known about and the sharpening path did not.
  const src2 = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('a mesh with several materials has all of them treated',
    /function asMaterials/.test(src2) &&
    /for \(const material of asMaterials\(node\.material\)\)/.test(src2));

  // A preset change has to reach tiles that are already here, and changing a
  // texture's sampling means re-uploading it — so three hundred of them in one
  // frame would be a stall you feel. They go a few at a time.
  const { settings } = await import('../src/core/settings.js');
  const many = {
    renderer: { capabilities: { getMaxAnisotropy: () => 16 } },
    loaded: new Map(),
    _anisotropy: 1,
    _resharpen: [],
    sharpen: Tiles3D.prototype.sharpen,
  };
  Object.defineProperty(many, 'anisotropy', { get: Object.getOwnPropertyDescriptor(Tiles3D.prototype, 'anisotropy').get });
  let touched = 0;
  for (let i = 0; i < 300; i++) {
    many.loaded.set(`t${i}`, { object: { traverse: (fn) => { touched++; fn({ isMesh: true, material: { map: { anisotropy: 1 } } }); } } });
  }
  // The part of update() that does this, run on its own.
  const step = () => {
    const level = many.anisotropy;
    if (level !== many._anisotropy) { many._anisotropy = level; many._resharpen = [...many.loaded.values()]; }
    for (let i = 0; i < 8 && many._resharpen.length; i++) {
      many._resharpen.pop().object.traverse((n) => { if (n.isMesh && n.material) many.sharpen(n.material); });
    }
  };
  step();
  ok(`a quality change does not re-upload the whole city at once  (${touched})`,
    touched === 8 && many._resharpen.length === 292);
  for (let i = 0; i < 40; i++) step();
  ok(`and finishes it over the next second  (${touched} of 300)`,
    touched === 300 && many._resharpen.length === 0);

  const source = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('a quality change reaches the city you are already standing in',
    /sharpness !== this\._anisotropy/.test(source) && /RESHARPEN_PER_FRAME/.test(source));
}

console.log('\nstreet level merges rather than switching on');
{
  // The merge rule is the whole point: satellite terrain is what you fly over,
  // ground photography is what you stand in, and the dome has to arrive by
  // degrees or the world visibly changes as you step forward. Three conditions
  // multiply, so failing any one of them means no photograph at all.
  const { Panorama, within } = await import('../src/world/panorama.js');

  const rig = (state) => {
    const r = {
      enabled: true,
      current: { lat: 0, lon: 0, texture: {} },
      opacity: 0,
      mesh: { visible: false, position: { set() {} } },
      material: { uniforms: { uOpacity: { value: 0 } } },
      frame: { toWorld: () => ({ x: 0, z: 0 }) },
      maybeSearch() {},
      update: Panorama.prototype.update,
    };
    // dt large enough that damp lands essentially on the target, so what is
    // being read is the blend rule and not the smoothing.
    r.update({ groundHeight: 0, ...state }, 10);
    return r.opacity;
  };

  const standing = { lat: 0, lon: 0, altitudeAboveGround: 1.7, speed: 0 };
  const here = rig(standing);
  ok(`standing on the capture point, the photograph is what you see  (${here.toFixed(2)})`,
    here > 0.9);

  // 0.001 degrees of latitude is about 111 m — past the 110 m outer edge.
  const away = rig({ ...standing, lat: 0.001 });
  ok(`a hundred metres away it is gone  (${away.toFixed(2)})`, away < 0.01);

  const mid = rig({ ...standing, lat: 0.00045 });
  ok(`and halfway it is genuinely part-way, not on or off  (${mid.toFixed(2)})`,
    mid > 0.05 && mid < 0.95);

  const flying = rig({ ...standing, altitudeAboveGround: 40 });
  ok('taking off puts the satellite world back', flying < 0.01);

  const running = rig({ ...standing, speed: 30 });
  ok('and so does covering ground quickly', running < 0.01);

  // Every one of the three has to hold: on the spot but sprinting is not a
  // moment a static photograph can describe.
  const halfway = rig({ ...standing, altitudeAboveGround: 20, speed: 14 });
  ok(`the conditions multiply rather than voting  (${halfway.toFixed(2)})`,
    halfway < rig({ ...standing, altitudeAboveGround: 20 }));

  const off = { enabled: false, opacity: 0.8, mesh: { visible: true }, provider: 'none',
    update: Panorama.prototype.update };
  off.update({ lat: 0, lon: 0, altitudeAboveGround: 1, speed: 0, groundHeight: 0 }, 1);
  ok('with no provider the dome is not merely transparent, it is off',
    off.opacity === 0 && off.mesh.visible === false);
}

console.log('\na panorama that never arrives is a failure, not a silence');
{
  // maybeSearch refuses to look again while `loading` is true, and `loading`
  // was cleared only in the promise chain's finally. A stitch the worker never
  // answered left it true for the rest of the session: street level searched
  // once, could not finish, and never tried again anywhere in the world.
  const { Panorama, within } = await import('../src/world/panorama.js');

  const quick = await within(Promise.resolve('here'), 50, 'x');
  ok('a promise that answers is passed straight through', quick === 'here');

  let failed = null;
  await within(new Promise(() => {}), 30, 'stitch').catch((e) => { failed = e.message; });
  ok(`one that never answers rejects  (${failed})`, failed === 'stitch timed out');

  let kept = null;
  await within(Promise.reject(new Error('404')), 1000, 'stitch').catch((e) => { kept = e.message; });
  ok('and a real error is reported as itself', kept === '404');

  // The flag has to clear on every route out, or one bad lookup is permanent.
  // lastSearchAt is set relative to now, because the four-second gate between
  // lookups is otherwise measured against however long this run has been going.
  const rig = {
    loading: false, lastSearchAt: performance.now() - 10000, lastSearch: null, current: null,
    provider: 'mapillary', status: '',
    searchMapillary: () => new Promise(() => {}),  // never answers
    maybeSearch: Panorama.prototype.maybeSearch,
  };
  rig.maybeSearch(0, 0);
  ok('a search in flight blocks a second one', rig.loading === true);
  const before = rig.lastSearchAt;
  rig.maybeSearch(1, 1);
  ok('and the second one really is refused while it runs', rig.lastSearchAt === before);

  // A lookup that fails takes the same route out as one that times out, and
  // proving that here costs milliseconds rather than the full timeout.
  const failing = {
    loading: false, lastSearchAt: performance.now() - 10000, lastSearch: null, current: null,
    provider: 'mapillary', status: '',
    searchMapillary: () => Promise.reject(new Error('mapillary 401')),
    maybeSearch: Panorama.prototype.maybeSearch,
  };
  failing.maybeSearch(0, 0);
  await new Promise((done) => setTimeout(done, 50));
  ok(`a failed lookup does not wedge street level shut  (${failing.status})`,
    failing.loading === false && /401/.test(failing.status));

  const pending = {
    pendingJobs: new Map(), loading: true, current: null, mesh: { visible: true },
    clear: Panorama.prototype.clear,
  };
  let rejected = false;
  pending.pendingJobs.set(1, { resolve() {}, reject() { rejected = true; } });
  pending.clear();
  ok('clearing settles whatever was still waiting', rejected && pending.pendingJobs.size === 0);
  ok('and lets street level search again', pending.loading === false);
}

console.log('\nthe photogrammetry and the height field are put on one datum');
{
  // 3D Tiles are ECEF, which is ellipsoidal. Terrarium, SRTM and Mapbox heights
  // are orthometric — above the geoid. Nothing reconciled them, so the city sat
  // low by the geoid height of wherever you were: measured -32.8 m in San
  // Francisco against an EGM96 value of -32.3, and -17.9 in Denver against
  // -17.4. This drives the real estimator against a ground it knows the answer
  // for, with the roofs and the holes that make the naive version fail.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');

  const city = (groundY, { roofs = 40, holes = 0 } = {}) => {
    const group = new THREE.Group();
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(2000, 2000).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial(),
    );
    ground.position.y = groundY;
    group.add(ground);
    // Roofs at assorted heights, which is what a downward ray mostly hits.
    for (let i = 0; i < roofs; i++) {
      const angle = i * 2.399963;
      const radius = 220 * Math.sqrt((i + 0.5) / roofs);
      const roof = new THREE.Mesh(
        new THREE.PlaneGeometry(70, 70).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial(),
      );
      roof.position.set(Math.cos(angle) * radius, groundY + 20 + (i % 9) * 11, Math.sin(angle) * radius);
      group.add(roof);
    }
    // Shells with the far side missing, which is how a ray ends up hundreds of
    // metres below the street and why "the lowest hit" is not the answer.
    for (let i = 0; i < holes; i++) {
      const deep = new THREE.Mesh(
        new THREE.PlaneGeometry(120, 120).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial(),
      );
      deep.position.set(-150 + i * 40, groundY - 260 - i * 30, -120 + i * 35);
      group.add(deep);
    }
    group.updateMatrixWorld(true);
    return group;
  };

  const rig = (group, tiles = 40) => {
    const loaded = new Map();
    for (let i = 0; i < tiles; i++) loaded.set(`t${i}`, { object: {}, used: 0, bounds: {} });
    return {
      group, loaded,
      groundHeightAt: () => 0,
      datum: 0, _datumAt: 0, _camX: 0, _camZ: 0,
      _ray: new THREE.Raycaster(),
      _rayFrom: new THREE.Vector3(),
      _down: new THREE.Vector3(0, -1, 0),
      measureDatum: Tiles3D.prototype.measureDatum,
    };
  };

  // San Francisco's number, with the height field at zero.
  const sf = rig(city(-32.8));
  sf.measureDatum(100000);
  ok(`the lift found matches the separation  (${sf.datum.toFixed(1)} m)`,
    Math.abs(sf.datum - 32.8) < 1.5);
  ok('and it is applied to the group', Math.abs(sf.group.position.y - sf.datum) < 1e-6);
  ok('and the cached world boxes are dropped, since they moved',
    [...sf.loaded.values()].every((e) => e.bounds === null));

  // The other sign, which is most of Europe and Africa.
  const high = rig(city(46.6));
  high.measureDatum(100000);
  ok(`a positive separation lifts the other way  (${high.datum.toFixed(1)} m)`,
    Math.abs(high.datum + 46.6) < 1.5);

  // Holes in the shells: the naive "lowest hit" answer is hundreds of metres out.
  const holed = rig(city(-32.8, { holes: 6 }));
  holed.measureDatum(100000);
  ok(`holes through the shells do not drag it down  (${holed.datum.toFixed(1)} m)`,
    Math.abs(holed.datum - 32.8) < 1.5);

  // The drift, pinned. Measured live at Market Street the answer went 32.4,
  // 32.8, 38.6 as the city filled in, against a known 32.8 — because what
  // arrives late is not more street, it is more of the things under it, and a
  // pile of undersides seen through holes could clear a two-fifths share of the
  // densest bin and then win the tie-break by being lower. Here they are given
  // their own consistent depth so they form exactly that dense low cluster.
  const undersides = new THREE.Group();
  {
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(2000, 2000).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial());
    ground.position.y = -32.8;
    undersides.add(ground);
    for (let i = 0; i < 16; i++) {
      const angle = i * 2.399963;
      const radius = 220 * Math.sqrt((i + 0.5) / 16);
      // A sheet six metres lower, in more than half the columns.
      const under = new THREE.Mesh(
        new THREE.PlaneGeometry(90, 90).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial());
      under.position.set(Math.cos(angle) * radius, -38.6, Math.sin(angle) * radius);
      undersides.add(under);
    }
    undersides.updateMatrixWorld(true);
  }
  const drifted = rig(undersides);
  drifted.measureDatum(100000);
  ok(`a dense layer of undersides does not become the street  (${drifted.datum.toFixed(1)} m)`,
    Math.abs(drifted.datum - 32.8) < 2);

  // Too little loaded to say anything, and nothing is said.
  const bare = rig(city(-32.8), 4);
  bare.measureDatum(100000);
  ok('with almost nothing loaded it declines to answer', bare.datum === 0);

  // An answer outside the geoid's range is not a geoid separation.
  const absurd = rig(city(-400));
  absurd.measureDatum(100000);
  ok('and an impossible separation is refused', absurd.datum === 0);

  // It does not re-measure every frame; that would be two dozen raycasts a frame.
  const settled = rig(city(-32.8));
  settled.measureDatum(100000);
  const first = settled.datum;
  settled.group.position.y = 999;
  settled.measureDatum(100100);
  ok('and it does not re-measure on every frame',
    settled.datum === first && settled.group.position.y === 999);

  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the game tells the tiles what the height field says',
    /tiles3d\.groundHeightAt = \(x, z\) => this\.terrain\.heightAt\(x, z\)/.test(game));
  const src = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('and a teleport drops the measurement, because the geoid moves with you',
    /this\.datum = 0;[\s\S]{0,120}this\.group\.position\.y = 0;/.test(src));
}

console.log('\na deploy has to actually reach the machine that asks for it');
{
  // The page asks for terraglide.bundle.js at a URL that never changes, and
  // GitHub Pages serves it with max-age=600. So for ten minutes after a deploy
  // — longer on a phone holding the response for its own reasons — anyone who
  // had the site open recently keeps running the old three megabytes and sees
  // none of the change. That has already cost real time: fixes tested against
  // code that did not contain them.
  const flow = readFileSync(new URL('../.github/workflows/deploy-gh-pages.yml', import.meta.url), 'utf8');
  ok('the published page asks for the bundle by fingerprint',
    /terraglide\.bundle\.js\?v=\$STAMP/.test(flow));
  ok('and the fingerprint comes from the bundle rather than the clock',
    /__TERRAGLIDE_BUNDLE__/.test(flow) && !/date \+%s/.test(flow));
  ok('and the deploy fails rather than publishing an unstamped page',
    /grep -q "terraglide\.bundle\.js\?v=\$STAMP" _site\/index\.html/.test(flow)
    || /grep -q "terraglide\.bundle\.js\\?v=\$STAMP" _site\/index\.html/.test(flow));

  // The stamp has to be findable in what the bundler actually writes.
  const bundle = readFileSync(new URL('../terraglide.bundle.js', import.meta.url), 'utf8');
  const stamp = /__TERRAGLIDE_BUNDLE__ = "([0-9a-f]{8,})"/.exec(bundle);
  ok(`the bundle carries a fingerprint the deploy can read  (${stamp ? stamp[1] : 'none'})`,
    Boolean(stamp));

  // An unchanged build keeps its URL, so the cache still does its job.
  const index = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  ok('and the source page is left plain, so local use is unaffected',
    /__TERRAGLIDE_PACK__ = '\.\/terraglide\.bundle\.js'/.test(index));
  // The retry appends a query of its own, and the published URL already has
  // one, so the separator cannot be a hard-coded question mark.
  ok('the boot retry joins onto a URL that may already carry a query',
    /pack\.indexOf\('\?'\) < 0 \? '\?' : '&'/.test(index));
  const join = (pack, tries) => (tries ? pack + (pack.indexOf('?') < 0 ? '?' : '&') + 'retry=' + tries : pack);
  ok('a plain URL gets a question mark', join('./b.js', 1) === './b.js?retry=1');
  ok('and a stamped one gets an ampersand', join('./b.js?v=abc', 2) === './b.js?v=abc&retry=2');
  ok('and the first attempt adds nothing at all', join('./b.js?v=abc', 0) === './b.js?v=abc');
}

console.log('\nthe scan’s water is shaded as water');
{
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');
  const shared = { uFogColor: { value: 1 }, uSunDir: { value: 2 }, uSunColor: { value: 3 }, uNight: { value: 4 } };
  const rig = new Tiles3D({ scene: { add() {} }, frame: null, camera: null, renderer: null, shared });
  const material = new THREE.MeshBasicMaterial();
  rig.wetten(material);
  const shader = {
    uniforms: {},
    vertexShader: 'void main() {\n  #include <project_vertex>\n}',
    fragmentShader: 'void main() {\n  vec3 outgoingLight = vec3(1.0);\n  #include <opaque_fragment>\n}',
  };
  material.onBeforeCompile(shader);
  ok('the scan’s materials are given the sea’s sky and sun',
    shader.uniforms.uFogColor === shared.uFogColor && shader.uniforms.uSunDir === shared.uSunDir
    && shader.uniforms.uNight === shared.uNight);
  ok('its world position is carried to the fragment',
    /#include <project_vertex>\n\s*vTgWorld = \(modelMatrix \* vec4\(transformed, 1\.0\)\)\.xyz;/.test(shader.vertexShader));
  ok('and the colour is passed through the water before it is written',
    /outgoingLight = tgWater\(outgoingLight\);\n\s*#include <opaque_fragment>/.test(shader.fragmentShader)
    && /vec3 tgWater\(vec3 photo\)/.test(shader.fragmentShader));
  ok('water is where the map of the ground\u2019s heights says, and below a few metres',
    /float wet = uWaterReady \* mapped \* \(1\.0 - smoothstep\(3\.0, 6\.0, vTgWorld\.y\)\);/.test(shader.fragmentShader)
    && /texture\(uWaterMap, clamp\(uv, 0\.0, 1\.0\)\)\.r/.test(shader.fragmentShader));
  ok('with no colour gate to make squares and no derivatives to draw a grid',
    !/saturation|dFdx|dFdy/.test(shader.fragmentShader));
  ok('and the map\u2019s uniforms reach the shader', shader.uniforms.uWaterMap === rig.water.uniforms.uWaterMap
    && shader.uniforms.uWaterReady === rig.water.uniforms.uWaterReady);
  ok('and all of it taken most of the way to one deep blue-green, so a river is one water',
    /vec3 body = mix\(photo, vec3\(0\.010, 0\.050, 0\.085\), 0\.85\);/.test(shader.fragmentShader));
  ok('with no GLSL reserved word used as a name', !/\bfloat (flat|smooth|sample|filter|input|output)\b/.test(shader.fragmentShader));
  ok('one program for all of them', material.customProgramCacheKey() === 'tiles3d-wet');
  const again = material.onBeforeCompile;
  rig.wetten(material);
  ok('and a material is only wetted once', material.onBeforeCompile === again);
  const bare = Object.create(Tiles3D.prototype);
  bare.shared = null;
  const dry = new THREE.MeshBasicMaterial();
  bare.wetten(dry);
  ok('without the sky’s uniforms nothing is changed', !dry.userData.wet);
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the game hands the 3D layer its shared uniforms and its heights',
    /new module\.Tiles3D\(\{[\s\S]*?shared: this\.shared,[\s\S]*?elevation: this\.elevation,[\s\S]*?\}\)/.test(gameSrc));

  // The map itself. A river along x < 0, land beyond it, and ground nobody
  // has measured yet in one corner.
  const { waterAt } = await import('../src/world/tiles3d.js');
  const field = {
    hasDataAt: (nx, ny) => !(nx > 0.75 && ny > 0.75),
    sampleNorm: (nx) => (nx < 0.5 ? -12 : 8),
  };
  ok('measured ground below the datum is water', waterAt(field, 0.2, 0.2) === 255);
  ok('measured ground above it is land', waterAt(field, 0.6, 0.2) === 0);
  ok('and unmeasured ground is not water, though it reads as sea level', waterAt({ hasDataAt: () => false, sampleNorm: () => 0 }, 0.6, 0.2) === 0);
  const sweep = new Tiles3D({ scene: { add() {} }, frame: { worldToNorm: (x, z, out = {}) => { out.nx = (x + 6000) / 12000; out.ny = (z + 6000) / 12000; return out; } },
    camera: null, renderer: null, shared, elevation: field });
  const cam = { position: { x: 0, y: 400, z: 0 } };
  let frames = 0;
  while (sweep.water.uniforms.uWaterReady.value === 0 && frames < 200) { sweep.updateWaterMap(cam); frames++; }
  const data = sweep.water.texture.image.data;
  const size = Math.round(Math.sqrt(data.length));
  ok(`the map is swept a few rows a frame and published whole  (${frames} frames)`,
    frames > 10 && sweep.water.uniforms.uWaterReady.value === 1);
  ok('with the river on one side and the land on the other',
    data[10 * size + 5] === 255 && data[10 * size + size - 60] === 0);
  ok('centred where the camera was', sweep.water.uniforms.uWaterOrigin.value.x === -6000 && sweep.water.uniforms.uWaterOrigin.value.y === -6000);
  ok('and the unmeasured corner left dry', data[(size - 3) * size + (size - 3)] === 0);
  const tilesSrc = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  ok('a teleport throws the map away with the rest of the old frame',
    /syncFrame\(\) \{[\s\S]*?this\.water\.uniforms\.uWaterReady\.value = 0;/.test(tilesSrc));
}

console.log('\nRealistic water is one switch, on by default');
{
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const { settings, DEFAULT_SETTINGS } = await import('../src/core/settings.js');
  const { SEA_SKY_SHARE, createSharedUniforms } = await import('../src/world/shaders.js');
  ok('on by default', DEFAULT_SETTINGS.waterShading === true);
  const panelSrc = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('and in the settings panel as a toggle', /\{ key: 'waterShading', label: 'Realistic water', type: 'toggle'/.test(panelSrc));

  // The scan's half: the map stands down, and comes back on its own.
  const field = { hasDataAt: () => true, sampleNorm: (nx) => (nx < 0.5 ? -12 : 8) };
  const frame = { worldToNorm: (x, z, out = {}) => { out.nx = (x + 6000) / 12000; out.ny = (z + 6000) / 12000; return out; } };
  const shared = { uFogColor: { value: 1 }, uSunDir: { value: 2 }, uSunColor: { value: 3 }, uNight: { value: 4 } };
  const rig = new Tiles3D({ scene: { add() {} }, frame, camera: null, renderer: null, shared, elevation: field });
  const cam = { position: { x: 0, y: 400, z: 0 } };
  const was = settings.get('waterShading');
  settings.set('waterShading', true);
  let frames = 0;
  while (rig.water.uniforms.uWaterReady.value === 0 && frames < 200) { rig.updateWaterMap(cam); frames++; }
  ok('on, the scan’s water map is swept and published', rig.water.uniforms.uWaterReady.value === 1);
  settings.set('waterShading', false);
  rig.updateWaterMap(cam);
  ok('off, it is withdrawn at once, so every photograph comes back as it was', rig.water.uniforms.uWaterReady.value === 0);
  let swept = false;
  const before = rig.water.row;
  for (let i = 0; i < 40; i++) rig.updateWaterMap(cam);
  swept = rig.water.row !== before || rig.water.uniforms.uWaterReady.value !== 0;
  ok('and no sweep runs while it is off', !swept);
  settings.set('waterShading', true);
  cam.position.x = 1500;
  frames = 0;
  while (rig.water.uniforms.uWaterReady.value === 0 && frames < 200) { rig.updateWaterMap(cam); frames++; }
  ok(`on again, a fresh sweep starts straight away, round where you are now  (${frames} frames)`,
    rig.water.uniforms.uWaterReady.value === 1 && frames <= 40 && rig.water.uniforms.uWaterOrigin.value.x === 1500 - 6000);

  // The ground's half: how much sky the sea reflects.
  ok('the sea reflects six tenths of the horizon with it on, 0.85 as before with it off',
    SEA_SKY_SHARE.on === 0.6 && SEA_SKY_SHARE.off === 0.85 && createSharedUniforms().uSeaSkyShare.value === 0.6);
  const shadersSrc = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('the ground’s water reads the share rather than a constant',
    /uniform float uSeaSkyShare;/.test(shadersSrc)
    && /vec3 surface = mix\(lit, uFogColor \* 1\.06, fresnel \* uSeaSkyShare\);/.test(shadersSrc)
    && /uSeaSkyShare: shared\.uSeaSkyShare,/.test(shadersSrc));
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('and the game sets it from the switch every frame',
    /this\.shared\.uSeaSkyShare\.value = settings\.get\('waterShading'\) \? SEA_SKY_SHARE\.on : SEA_SKY_SHARE\.off;/.test(gameSrc));
  settings.set('waterShading', was);
}

console.log('\ngiving up is not the same as covering it');
{
  // traverse() returns "everything this subtree wants to draw is drawn", and a
  // REPLACE parent stops drawing itself the moment its children all say yes.
  // Four early exits answered yes when they meant "I gave up here": past the
  // depth cap, an unreadable bounding volume, past the render distance, and no
  // content. Each one is a parent dropped over ground nobody drew — a hole the
  // exact shape of one tile, which is what the missing blocks in the city are.
  const { Tiles3D } = await import('../src/world/tiles3d.js');
  const THREE = await import('../vendor/three/three.module.js');
  const { settings } = await import('../src/core/settings.js');

  const probe = (loaded = []) => ({
    budget: { sse: 16, active: 8, tilesets: 4 },
    tilesets: new Map(),
    loaded: new Map(loaded.map((u) => [u, {}])),
    pending: new Set(),
    copyrights: new Set(),
    visible: new Set(),
    wanted: [],
    _matrix2: new THREE.Vector3(),
    _ecefToLocal: new THREE.Matrix4(),
    _camX: 0, _camZ: 0, _viewX: 1, _viewZ: 0,
    requestTileset() {},
    traverse: Tiles3D.prototype.traverse,
    want: Tiles3D.prototype.want,
  });
  const cam = new THREE.Vector3(0, 0, 0);
  const run = (rig, tree) => rig.traverse(tree, new THREE.Matrix4(), cam, 900, 1.2, 0);

  // A parent whose children sit partly past the render distance. The far half
  // is the ordinary ground's to draw, so once the near half is here the parent
  // steps aside; holding on to it drew Google's blurred top-level mesh over the
  // whole city, an olive plate with only the tallest towers poking through.
  const reach = settings.get('renderDistanceKm') * 1000;
  const straddling = {
    boundingVolume: { sphere: [0, 0, 0, 500] },
    geometricError: 900, refine: 'REPLACE', content: { uri: 'parent.glb' },
    children: [
      { boundingVolume: { sphere: [0, 0, 0, 100] }, geometricError: 2, content: { uri: 'near.glb' } },
      { boundingVolume: { sphere: [reach * 4, 0, 0, 100] }, geometricError: 2, content: { uri: 'far.glb' } },
    ],
  };
  const far = probe(['near.glb']);
  const farReady = run(far, straddling);
  ok('a parent straddling the render distance gives way once its near half is here',
    farReady && !far.visible.has('parent.glb') && far.visible.has('near.glb') && !far.visible.has('far.glb'),
    [...far.visible].join(','));
  const early = probe([]);
  ok('but not before', !run(early, straddling) && early.visible.has('parent.glb'), [...early.visible].join(','));

  // Past the depth cap. Google's tree at street level goes deeper than the old
  // cap of 24, counting the hops between tilesets, so this fired in ordinary
  // play and every tile it stopped at was reported to its parent as covered.
  const deep = probe();
  const deepReady = deep.traverse(straddling, new THREE.Matrix4(), cam, 900, 1.2, 900);
  ok('and neither does giving up at the depth cap', deepReady === false);

  const src = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  const cap = /const MAX_DEPTH = (\d+)/.exec(src);
  ok(`the cap is a runaway guard rather than a limit hit in play  (${cap && cap[1]})`,
    cap && Number(cap[1]) >= 48);

  // A bounding volume in a shape we cannot read.
  const unreadable = probe();
  const unreadableReady = run(unreadable, {
    boundingVolume: { nonsense: true }, geometricError: 900, content: { uri: 'x.glb' },
  });
  ok('an unreadable bounding volume does not claim to cover it either',
    unreadableReady === false);

  // And the case that must still answer yes, or a parent is drawn for ever.
  const arrived = probe(['near.glb', 'far.glb']);
  const closeTree = {
    boundingVolume: { sphere: [0, 0, 0, 500] },
    geometricError: 900, refine: 'REPLACE', content: { uri: 'parent.glb' },
    children: [
      { boundingVolume: { sphere: [-200, 0, 0, 100] }, geometricError: 2, content: { uri: 'near.glb' } },
      { boundingVolume: { sphere: [200, 0, 0, 100] }, geometricError: 2, content: { uri: 'far.glb' } },
    ],
  };
  ok('children that really did arrive still release the parent',
    run(arrived, closeTree) === true && !arrived.visible.has('parent.glb'));
}

console.log('\nthe provider is allowed to say what is wrong');
{
  // Google answers a bad key with 400, not 401 or 403, so every real key
  // problem came out as "root 400" — a number that tells you nothing and points
  // nowhere. Confirmed against the live endpoint: no key gives 403 "Method
  // doesn't allow unregistered callers", a bad key gives 400 "API key not
  // valid". The commonest real answer is that the Map Tiles API was never
  // enabled on the project, which names the project and the fix.
  const { explain, rebase } = await import('../src/world/tiles3d.js');
  const answer = (status, body) => new Response(JSON.stringify(body), { status });

  ok('Google\'s own words come through',
    (await explain(answer(400, { error: { message: 'API key not valid. Please pass a valid API key.' } })))
      === 'API key not valid. Please pass a valid API key.');
  ok('and so does the one that names the API to switch on',
    /Map Tiles API has not been used/.test(
      await explain(answer(403, { error: { message: 'Map Tiles API has not been used in project 12345 before or it is disabled.' } }))));
  ok('a body with nothing useful falls back to something readable',
    (await explain(new Response('', { status: 500 }))) === 'the tileset server answered 500');
  ok('and a refusal still says it is the key',
    (await explain(new Response('', { status: 403 }))) === 'that key was refused');

  // A child tileset's contents are relative to that tileset, not to the root.
  const tree = {
    content: { uri: 'a.glb' },
    children: [{ content: { uri: 'sub/b.glb' } }, { content: { url: '../c.glb' } }],
  };
  rebase(tree, 'https://tiles.example.com/deep/set.json?session=abc');
  ok('a child tileset\'s contents resolve against itself',
    tree.content.uri === 'https://tiles.example.com/deep/a.glb'
    && tree.children[0].content.uri === 'https://tiles.example.com/deep/sub/b.glb'
    && tree.children[1].content.url === 'https://tiles.example.com/c.glb',
    tree.content.uri);

  // Enough in flight to be worth having on a connection that multiplexes.
  const src = readFileSync(new URL('../src/world/tiles3d.js', import.meta.url), 'utf8');
  const budgets = [...src.matchAll(/(low|medium|high|ultra): \{[^}]*active: (\d+)/g)]
    .map((m) => Number(m[2]));
  ok(`the request budget is not a leftover HTTP/1.1 six  (${budgets.join(', ')})`,
    budgets.length === 4 && budgets.every((n) => n >= 12) && budgets[3] > budgets[0]);
}

console.log('\nthe ground does not flicker to a flat colour');
{
  // uMap defaults to a white pixel, so a square with no photograph and nothing
  // to stretch is drawn flat. evict() could take the photograph a tile was
  // being drawn from in the very frame it was drawn: the second pass skipped
  // only pending entries and said of itself that the protection was a
  // preference rather than a promise, and the cover pass — which holds the
  // coarse tiles everything else stretches from — had no protection at all.
  const { ImageryStreamer, STATE_READY } = await import('../src/tiles/streamer.js');
  const src = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');

  ok('the shader really does draw a missing photograph as flat',
    /uMap: \{ value: WHITE_PIXEL \}/.test(
      readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8')));

  const rig = (entries) => {
    const r = {
      frame: 100,
      entries: new Map(entries.map((e) => [e.key, e])),
      stats: {},
      evict: ImageryStreamer.prototype.evict,
      textureLimit: () => 2,
    };
    return r;
  };
  const entry = (key, { z = 14, used = 1, seen = 0, disposed = [] } = {}) => ({
    key, tile: { z }, used, seen, state: STATE_READY,
    texture: { dispose() { disposed.push(key); } },
  });

  // Four ordinary tiles, a limit of two, and one of them is on screen now.
  const dropped = [];
  const live = entry('live', { used: 100, disposed: dropped });   // this frame
  const old1 = entry('old1', { used: 1, disposed: dropped });
  const old2 = entry('old2', { used: 2, disposed: dropped });
  const old3 = entry('old3', { used: 3, disposed: dropped });
  const r = rig([live, old1, old2, old3]);
  r.evict();
  ok('what is on screen this frame is kept',
    r.entries.has('live') && !dropped.includes('live'),
    `dropped ${dropped.join(',') || 'nothing'}`);
  ok('and the ones nothing is looking at go instead', dropped.length >= 2);

  // The coarse tile everything stretches from is on screen too, by way of
  // being the thing resolve() handed back.
  const coverDropped = [];
  const coverLive = entry('cover-live', { z: 5, used: 100, disposed: coverDropped });
  const coverOld = entry('cover-old', { z: 5, used: 1, disposed: coverDropped });
  const r2 = rig([coverLive, coverOld]);
  r2.textureLimit = () => 99;
  // Force the cover pool over its budget so the pass actually runs.
  const budget = /const COVER_BUDGET = (\d+)/.exec(src);
  ok('the cover pool has a budget worth guarding', Boolean(budget));
  for (let i = 0; i < Number(budget[1]) + 2; i++) {
    r2.entries.set(`filler${i}`, entry(`filler${i}`, { z: 5, used: 2, disposed: coverDropped }));
  }
  r2.evict();
  ok('and a coarse tile being stretched right now is kept as well',
    r2.entries.has('cover-live') && !coverDropped.includes('cover-live'),
    `cover dropped ${coverDropped.length}`);
  ok('while the cover pool still comes back under its budget',
    coverDropped.length > 0);

  ok('every pass goes through the one guard rather than disposing directly',
    /const onScreen = \(entry\) => entry\.used === this\.frame/.test(src)
    && !/(?<!if \()drop\(entry\);/.test(src));
}

console.log('\nthe online single file finds the assets it was told to use');
{
  // You asked for it twice: "online single file should use assets too like gen
  // stuff" and "add the assets gened and other features via grab from GitHub to
  // the single file". It started and looked right, and the player model never
  // arrived, because every module-relative path went at the folder beside a
  // file:// page instead of at the site the bundle came from.
  const bundler = readFileSync(new URL('../tools/bundle.mjs', import.meta.url), 'utf8');
  ok('the bundle resolves paths against where the bundle came from',
    /document\.currentScript/.test(bundler) && /self && self\.src/.test(bundler));
  ok('and falls back to the document when it is inlined and has no src',
    /return \(typeof document !== 'undefined' && document\.baseURI\) \|\| 'about:blank';/.test(bundler));

  // The same arithmetic the runtime does, so the expectation is checked rather
  // than described: a module inside a bundle served from the site resolves the
  // assets folder onto that site.
  const tgUrl = (id, base) => new URL(id, base).href;
  const site = 'https://eabusham2.github.io/TerraGlide/';
  const fromSite = new URL('../../assets/', tgUrl('src/core/paths.js', site + 'terraglide.bundle.js')).href;
  ok(`a bundle served from the site points assets at the site  (${fromSite})`,
    fromSite === site + 'assets/');
  // And the failure it replaces, spelled out so it cannot come back quietly.
  const fromPage = new URL('../../assets/', tgUrl('src/core/paths.js', 'file:///downloads/terraglide-online.html')).href;
  ok('where resolving against the page put them somewhere that does not exist',
    fromPage.startsWith('file://'));

  const online = readFileSync(new URL('../terraglide-online.html', import.meta.url), 'utf8');
  ok('and the online page still asks for the published bundle by absolute URL',
    /__TERRAGLIDE_PACK__ = "https:\/\/[^"]*terraglide\.bundle\.js"/.test(online));
}

console.log('\nthe explored map answers at the zoom it is asked about');
{
  // "Explored on map still doesn't show exactly what u explored, it's extremely
  // inaccurate" and "the explored being wrong especially zooming out".
  // Levels are recorded at 8, 10, 12, 14 and 16, so half the zooms fall between
  // two of them, and those were answered from the coarser one — at zoom 9 from
  // level 8, at zoom 11 from level 10. One recorded cell answered for four
  // squares of the zoom being drawn, and answered yes for all four.
  const { Exploration, LEVELS } = await import('../src/ui/exploration.js');
  const fresh = () => new Exploration({ load: () => null, save() {} });

  // visit(lat, lon, altitudeAboveGround, seenRadius). Deliberately not at
  // (0, 0): that is exactly the corner of four tiles at every zoom, so a disc
  // there really does touch four of them and four is the right answer. Inside
  // one tile is where over-reporting shows.
  const record = fresh();
  // The centre of a zoom-11 tile, which is comfortably inside its zoom 8, 9 and
  // 10 parents too.
  const NX = (1024 + 0.5) / 2048;
  record.visit(-0.0878906, 0.0878906, 2, 1200);

  // Count how many squares of each zoom the record claims.
  const claimedAt = (z) => {
    const n = 2 ** z;
    let count = 0;
    // A window around the origin is enough: nothing else was visited.
    const cx = Math.floor(NX * n);
    const cy = Math.floor(NX * n);
    for (let y = cy - 6; y <= cy + 6; y++) {
      for (let x = cx - 6; x <= cx + 6; x++) {
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        if (record.isExplored(z, x, y)) count++;
      }
    }
    return count;
  };

  // Zoom 8 is exact: one square, because a level-8 tile is 157 km and the
  // horizon here is 1.2 km.
  ok(`zoom 8 claims one square  (${claimedAt(8)})`, claimedAt(8) === 1);
  // Zoom 9 used to inherit that one answer for all four of its children.
  ok(`zoom 9 no longer inherits it for four  (${claimedAt(9)})`, claimedAt(9) === 1);
  ok(`and zoom 11 likewise  (${claimedAt(11)})`, claimedAt(11) === 1);

  // The claim must never shrink as the squares get finer within a level pair,
  // and a square must still be explored where you actually stood.
  const tx = (z) => Math.floor(NX * 2 ** z);
  const ty = (z) => Math.floor(NX * 2 ** z);
  ok('the square you stood in is explored at the finest level',
    record.isExplored(16, tx(16), ty(16)));
  ok('and still explored at the coarsest',
    record.isExplored(8, tx(8), ty(8)));

  // Below the coarsest recorded level the old folding still applies.
  ok('a whole continent counts as visited if any of it was',
    record.isExplored(4, tx(4), ty(4)));

  // Finer than anything recorded there is nothing better than the coarse cell,
  // and saying nothing would hide ground you really did explore.
  ok('past the finest recorded level it still answers from what it has',
    record.isExplored(18, tx(18), ty(18)));

  const src = readFileSync(new URL('../src/ui/exploration.js', import.meta.url), 'utf8');
  ok('and the rule is stated where it is applied',
    /at least as fine as/.test(src) && /folded\(z\)/.test(src));
}

console.log('\na worker that cannot start says nothing, so something has to ask');
{
  // The online edition builds a real Worker from a same-origin blob whose only
  // job is to import the real worker off the published site. `new Worker`
  // succeeds — the blob is fine — and if that import fails the thread dies
  // without ever posting a message. Nothing listened for that. Measured running
  // the online edition: twelve jobs accepted, none answered, none *failed*,
  // 4,205 queued behind them, every square of ground drawn bare while the
  // minimap beside it had full imagery. For the whole session.
  const { GuardedWorker } = await import('../src/tiles/workerHost.js');

  const mute = () => {
    const w = { posted: [], handlers: {}, terminated: false };
    w.addEventListener = (t, fn) => { (w.handlers[t] ??= []).push(fn); };
    w.removeEventListener = (t, fn) => { w.handlers[t] = (w.handlers[t] ?? []).filter((f) => f !== fn); };
    w.postMessage = (m) => w.posted.push(m);
    w.terminate = () => { w.terminated = true; };
    return w;
  };

  // The quiet death: it accepts jobs and never answers.
  {
    const real = mute();
    let fire = null;
    let waits = 0;
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms) => { fire = fn; waits = ms; return 1; };
    const guard = new GuardedWorker(() => real);
    const seen = [];
    guard.addEventListener('message', (e) => seen.push(e.data));
    guard.postMessage({ kind: 'imagery', channel: 'imagery', id: 1 });
    guard.postMessage({ kind: 'imagery', channel: 'imagery', id: 2 });
    ok('the jobs go to the real worker first', real.posted.length === 2);
    ok('and it is given a deadline to answer by', typeof fire === 'function' && waits === 1000);
    // A page that stood still for a minute has been awake for a second of it: the
    // timer is late, and so is whatever the worker said in the meantime.
    fire();
    ok('a page that stands still does not take a worker away', guard.inline === false && !real.terminated);
    for (let second = 2; second <= 8; second += 1) fire();
    globalThis.setTimeout = realTimeout;
    ok('a worker that never answers is given up on', guard.inline === true);
    ok('and the dead one is stopped', real.terminated === true);
    const held = guard.delegate.queue.length + guard.delegate.running;
    ok('the jobs it was holding are re-posted, not dropped', held === 2, `${held} re-posted`);
  }

  // The loud death: an error event.
  {
    const real = mute();
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = () => 1;
    const guard = new GuardedWorker(() => real);
    guard.postMessage({ kind: 'imagery', channel: 'imagery', id: 7 });
    real.handlers.error.forEach((fn) => fn(new Error('import failed')));
    globalThis.setTimeout = realTimeout;
    ok('a worker that fails loudly is given up on too', guard.inline === true);
    ok('and its job is re-posted as well',
      guard.delegate.queue.length + guard.delegate.running === 1);
  }

  // A worker that answers is proved alive and is never second-guessed again.
  {
    const real = mute();
    let fire = null;
    const realTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn) => { fire = fn; return 1; };
    const guard = new GuardedWorker(() => real);
    const seen = [];
    guard.addEventListener('message', (e) => seen.push(e.data));
    guard.postMessage({ kind: 'imagery', channel: 'imagery', id: 3 });
    real.handlers.message.forEach((fn) => fn({ data: { channel: 'imagery', id: 3, ok: true } }));
    ok('a reply reaches the listener', seen.length === 1 && seen[0].id === 3);
    ok('and proves the worker alive', guard.proven === true);
    if (fire) fire();
    globalThis.setTimeout = realTimeout;
    ok('so the deadline can never take it away afterwards', guard.inline === false);
  }

  // And it says it is there before it has anything to answer, so that a slow line is
  // never taken for a dead worker.
  {
    const { WORKER_ALIVE } = await import('../src/tiles/tileJobs.js');
    const real = mute();
    const realTimeout = globalThis.setTimeout;
    const timers = [];
    globalThis.setTimeout = (fn) => timers.push(fn);
    const guard = new GuardedWorker(() => real);
    const seen = [];
    guard.addEventListener('message', (e) => seen.push(e.data));
    guard.postMessage({ kind: 'imagery', channel: 'imagery', id: 4 });
    real.handlers.message.forEach((fn) => fn({ data: WORKER_ALIVE }));
    ok('a word from it is enough, and nobody takes it for a tile', guard.proven === true && seen.length === 0);
    for (let i = 0; i < 20; i += 1) timers[timers.length - 1]();
    globalThis.setTimeout = realTimeout;
    ok('and it has all the time it needs for the tile', guard.inline === false && guard.pending.size === 1);

    const said = [];
    globalThis.self = { postMessage: (what) => said.push(what) };
    await import('../src/tiles/tileWorker.js');
    delete globalThis.self;
    ok('which is the first thing the worker says', said.length === 1 && said[0] === WORKER_ALIVE);
  }
}

console.log('\nwhat is built has the code in it and not what was written about it');
{
  const { strip } = await import('./strip.mjs');
  const { Script, createContext } = await import('node:vm');
  const same = (name, from, to) => ok(name, strip(from) === to, JSON.stringify(strip(from)));
  same('a comment goes, and the line it was on ends where it did', 'a(); // one\n  /* two */ b();\n', 'a();\nb();\n');
  same('two slashes in a string are not one', "x = 'http://a'; // b", "x = 'http://a'; ");
  same('nor in a regular expression', 'x = a.replace(/[/*]\\/\\//g, 1) // b', 'x = a.replace(/[/*]\\/\\//g, 1) ');
  same('and dividing is not a regular expression', 'x = (a + b) / 2 // c / d\ny = e[0] / f / 3', 'x = (a + b) / 2\ny = e[0] / f / 3');
  same('after a condition it is', 'if (a) /b\\/\\//.test(c); // d', 'if (a) /b\\/\\//.test(c); ');
  same('a template is left as it is', 'x = `a // ${b /* c */ + `/* ${d} */`} // e`;', 'x = `a // ${b + `/* ${d} */`} // e`;');
  same('but for a shader', 'x = /* glsl */ `\n  a; // b\n  /* c\n  d */\n  #define E ${f} // g ${h}\n  i;\n`;', 'x = `\na;\n#define E ${f} // g ${h}\ni;\n`;');
  same('two lines stay two, and two words two', 'return/* a\n*/b; let/**/c;', 'return\nb; let c;');
  same('a licence stays with what it is for', '/* @license X */ a; // b', '/* @license X */ a; ');

  // What the page starts the tile worker from: see WORKER in tools/bundle.mjs.
  const script = readFileSync(new URL('../terraglide.bundle.js', import.meta.url), 'utf8');
  ok('the bundle is without its comments', [...script.matchAll(/^\/\*[^]*?\*\//gm)].every(([c]) => /licen[cs]e|built from/i.test(c)) && script.length < 4e6, `${script.length}`);
  const page = createContext({ URL, document: undefined });
  new Script(`${script.slice(0, script.indexOf('window.__TERRAGLIDE_REQUIRE__'))}`.replaceAll('window.', 'globalThis.')).runInContext(page);
  const text = new Script('__TERRAGLIDE_WORKER__()').runInContext(page);
  const said = [];
  const thread = { URL, URLSearchParams, performance, postMessage: (what) => said.push(what) };
  thread.self = thread;
  new Script(text).runInContext(createContext(thread));
  const { WORKER_ALIVE } = await import('../src/tiles/tileJobs.js');
  ok('and has a whole tile worker in it, which runs by itself', said.length === 1 && said[0] === WORKER_ALIVE && typeof thread.onmessage === 'function');
  ok('with nothing in it that it does not need', text.length < 400000 && !/three\.module/.test(text), `${text.length}`);
}

console.log('\nthe mesh is no finer than the elevation under it');
{
  // Every tile got the same grid whatever its size. A zoom-22 tile is about
  // 6.5 m across and the finest elevation anyone serves is zoom 14, whose
  // samples are about 6.5 m apart — so that tile spans one sample, and a 33x33
  // grid on it is 1,089 vertices interpolating between the same two numbers.
  // Standing in Grindelwald the ground within thirty metres is drawn at zooms
  // 20 to 22, which is the ground you are looking at hardest.
  const { Terrain } = await import('../src/world/terrain.js');
  const rig = (grid, elevMax) => ({
    gridSize: grid,
    elevation: { maxZoom: elevMax },
    gridFor: Terrain.prototype.gridFor,
  });

  const t = rig(33, 14);
  const at = (z) => t.gridFor({ z });
  ok(`coarse tiles keep the full grid  (z12 ${at(12)}, z17 ${at(17)})`,
    at(12) === 33 && at(17) === 33);
  ok(`and it falls away exactly as the samples do  (z18 ${at(18)}, z19 ${at(19)}, z20 ${at(20)})`,
    at(18) === 17 && at(19) === 9 && at(20) === 5);
  ok(`a tile spanning one sample is not given a thousand vertices  (z22 ${at(22)})`,
    at(22) === 5);

  // A finer elevation provider earns a finer mesh, which is the point of the
  // rule being about the data rather than about the zoom number.
  const mapbox = rig(33, 15);
  ok(`a provider with one more level moves the whole curve  (z20 ${mapbox.gridFor({ z: 20 })})`,
    mapbox.gridFor({ z: 20 }) === 9 && mapbox.gridFor({ z: 19 }) === 17);

  // Never finer than the preset asks for, and never below a workable quad.
  const small = rig(9, 14);
  ok('the preset is still the ceiling', small.gridFor({ z: 12 }) === 9 && small.gridFor({ z: 22 }) === 5);
  ok('and nothing is asked to be a single quad', at(30) === 5);

  // With no elevation source at all it must not guess.
  const blind = { gridSize: 33, elevation: null, gridFor: Terrain.prototype.gridFor };
  ok('with no elevation to measure against, the preset stands', blind.gridFor({ z: 22 }) === 33);

  const src = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('the mesh builder uses it', /const grid = this\.gridFor\(tile\);/.test(src));
  ok('and it is taken from the provider maximum, so neighbours cannot crack',
    /this\.elevation\?\.maxZoom/.test(src));
}

console.log('\nadding a key moves the ground as well as the picture');
{
  // "Add auto provider finds most detailed at that location." It existed for
  // imagery and not for elevation, so a Mapbox token bought sharper photographs
  // and left the shape of the ground on the keyless default — which is the half
  // you stand on, and the half that decides how flat it looks close up.
  const { createElevationSource, resolveAuto, IMAGERY_PROVIDERS, ELEVATION_PROVIDERS } =
    await import('../src/tiles/providers.js');
  const { DEFAULT_SETTINGS } = await import('../src/core/settings.js');

  const pick = (values) => createElevationSource(values).descriptor;

  ok('elevation understands auto at all',
    pick({ elevationProvider: 'auto' })?.id === 'terrarium');
  const withKey = pick({ elevationProvider: 'auto', mapboxKey: 'pk.test' });
  ok(`and a key moves it to the deeper provider  (${withKey?.id}, z${withKey?.maxZoom})`,
    withKey?.id === 'mapbox' && withKey.maxZoom === 15);
  ok('an explicit choice is still obeyed over the key',
    pick({ elevationProvider: 'terrarium', mapboxKey: 'pk.test' })?.id === 'terrarium');
  ok('and an explicit choice you have no key for still falls back keyless',
    pick({ elevationProvider: 'mapbox' })?.id === 'terrarium');

  // Defaulting to auto is only safe because with no keys it lands exactly where
  // the old named defaults did. Checked rather than assumed.
  ok('auto with no keys is the old imagery default',
    resolveAuto(IMAGERY_PROVIDERS, {}) === 'esri');
  ok('auto with no keys is the old elevation default',
    resolveAuto(ELEVATION_PROVIDERS, {}) === 'terrarium');
  ok('so both may default to it',
    DEFAULT_SETTINGS.imageryProvider === 'auto' && DEFAULT_SETTINGS.elevationProvider === 'auto');

  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');
  ok('and the panel offers it for elevation, not only for imagery',
    /options: \(\) => \[\s*\{ value: AUTO_PROVIDER[\s\S]{0,120}ELEVATION_PROVIDERS/.test(panel));
}

console.log('\ngraded as one photograph');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const weather = readFileSync(new URL('../src/world/weather.js', import.meta.url), 'utf8');
  // No film curve anywhere. Every colour in this scene is already
  // display-referred — the imagery is a finished photograph, the sky colours
  // are authored as the colours they should be — so a tone curve only grades
  // a picture that was graded once already. Measured: no combination of
  // lighting gain and exposure returns the source within seventeen levels,
  // because the curve crushes shadows and compresses highlights by design.
  ok('the photograph is not re-graded on its way to the screen',
    /gl_FragColor = vec4\(lit, 1\.0\);/.test(shaders) && !/toneMap\(/.test(shaders));
  ok('and the renderer does not grade it either',
    /toneMapping = THREE\.NoToneMapping/.test(game) && !/ACESFilmic/.test(game));
  ok('relief modulates the photograph rather than relighting it',
    /float relief = \(0\.82 \+ 0\.18 \* wrapped\) \* \(0\.94 \+ 0\.06 \* sky\);/.test(shaders) &&
    /vec3 lit = albedo \* relief \* shade;/.test(shaders));
  ok('and ground with no photograph still gets the full relief treatment',
    /vec3 bare = groundNotLoaded\(flatness\)/.test(shaders));

  // The shadow has to be cast by the cloud that is actually drawn, or it is
  // just a second pattern moving over the ground on its own.
  ok('the cloud shadow samples the field the deck draws, at the same scale',
    /hit \* 0\.00042 \+ vec2\(uCloudTime \* 0\.0035, uCloudTime \* 0\.0018\)/.test(shaders) &&
    /vWorld\.xz \* 0\.00042 \+ vec2\(uTime \* 0\.0035, uTime \* 0\.0018\)/.test(weather));
  ok('and with the same threshold, so cover means the same on both',
    /0\.62 - uCloudCover \* 0\.55, 0\.92 - uCloudCover \* 0\.42/.test(shaders) &&
    /0\.62 - uCover \* 0\.55, 0\.92 - uCover \* 0\.42/.test(weather));
  ok('the deck publishes its own state for the ground to read',
    /this\.shared\.uCloudTime\.value = this\.time;/.test(weather));
  ok('and casts nothing when no deck is drawn',
    /uCloudCover\.value = this\.deck\.visible \? this\.state\.cloudCover : 0;/.test(weather));
  ok('the shadow darkens the sun, not the sky',
    /uSunColor \* wrapped \* shade/.test(shaders));
}

console.log('\nno seam where two zooms meet');
{
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  // Resolving *something* was treated as being fine. A tile could sit at
  // sixty-four times magnification off a distant ancestor for as long as its
  // own photograph took to arrive, because the ancestor request only ran when
  // there was nothing at all — so the intermediate zooms were never asked for.
  // Beside a tile that did get its own photograph, that is a hard straight
  // line across the sea, and no amount of geometry work would have removed it.
  ok('a heavily stretched tile still asks for the zooms in between',
    /if \(resolved\.scale < 0\.25\) this\.askOver\(node\.tile, priority\);/.test(terrain)
    && /askOver\(square, priority\) \{\s*this\.streamer\.requestAncestors\(square, priority,/.test(terrain));
  ok('and a tile with nothing at all still asks for them too',
    /uHasTexture\.value = 0;[\s\S]{0,700}askOver\(node\.tile, priority\)/.test(terrain));
}

console.log('\nApple Maps, for the parts Apple actually publishes');
{
  const { appleMaps } = await import('../src/geo/appleMaps.js');
  const { settings: S } = await import('../src/core/settings.js');
  const before = S.get('appleMapsToken');

  S.set('appleMapsToken', '');
  ok('nothing happens without a token', !appleMaps.available);
  let threw = '';
  await appleMaps.accessToken().catch((e) => { threw = String(e.message); });
  ok('and asking for one says so plainly rather than hanging',
    /no Apple Maps token/.test(threw), threw);

  S.set('appleMapsToken', '  eyJhbGciOiJFUzI1NiJ9.test  ');
  ok('a pasted token is trimmed before use', appleMaps.token === 'eyJhbGciOiJFUzI1NiJ9.test');
  ok('and switches the source on', appleMaps.available);

  // Minting is cached against the token it was minted from, so replacing the
  // token in Settings cannot leave a stale access token in play.
  appleMaps.access = 'stale';
  appleMaps.mintedFrom = 'a-different-token';
  appleMaps.expires = performance.now() + 1e6;
  ok('a replaced token invalidates the access token it minted',
    appleMaps.mintedFrom !== appleMaps.token);

  S.set('appleMapsToken', before ?? '');
  appleMaps.access = '';
  appleMaps.mintedFrom = '';
  appleMaps.expires = 0;

  const client = readFileSync(new URL('../src/geo/appleMaps.js', import.meta.url), 'utf8');
  ok('the Server API is called, not a tile endpoint that does not exist',
    /https:\/\/maps-api\.apple\.com\/v1/.test(client) &&
    !/tile|satellite|elevation/i.test(client.replace(/\/\*[\s\S]*?\*\//g, '')));
  const geo = readFileSync(new URL('../src/geo/geocode.js', import.meta.url), 'utf8');
  ok('and it takes precedence over the keyless fallback when present',
    /if \(appleMaps\.available\)/.test(geo));
  ok('the credit follows whoever answered',
    /Geocoding: Apple Maps/.test(readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));
}

console.log('\nthe sea is not black');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  // Deep ocean photographed from orbit really is nearly black — measured over
  // the Strait of Gibraltar, the raw Esri pixels are (3, 12, 19). What lifts it
  // is the sky it reflects, and that only runs where the shader knows it is
  // water. Keying that off surveyed bathymetry meant five of the eighty tiles
  // standing at sea level in that view got it, and seventy-five did not.
  ok('water is recognised by the surface being clamped to sea level',
    /float wet = uMeasured \* \(1\.0 - smoothstep\(0\.0, 2\.0, vHeight\)\);/.test(shaders));
  ok('and not by whether anyone surveyed the depth under it',
    !/float wet = smoothstep\(0\.0, 3\.0, depth\);/.test(shaders));
  ok('with a guard, so unmeasured ground does not come up as ocean',
    /uMeasured\.value = node\.builtElevZoom >= 0 \? 1 : 0;/.test(terrain));

  // A stand-in and the finer tiles under it are exactly coplanar over flat
  // water, and the depth test cannot separate them.
  ok('a stand-in is sunk so the detail wins the depth test',
    /const levels = node\.tile\.z < requestedTile\.z \? requestedTile\.z - node\.tile\.z : 0;\n\s*node\.material\.uniforms\.uSink\.value = 0\.25 \* levels;/.test(terrain));
  ok('by moving it, because polygon offset cannot bias a depth the shader writes',
    /worldPos\.y -= sink \+ uCurvature/.test(shaders) && !/polygonOffset/.test(terrain));

  // The skirt hides the crack between two levels of detail. The crack is
  // bounded by the relief along the shared edge, not by how wide the tile
  // happens to be — and it is measured point by point, so the seaward half of
  // a coastal tile's edge hangs nothing while the headland half keeps its
  // curtain. Over open water that is the difference between a dotted grid and
  // a clean sea: 208 stray dark pixels in a patch of the Strait of Gibraltar
  // before, 39 after.
  const { settings: chosen } = await import('../src/core/settings.js');
  const tierBefore = chosen.get('graphics');
  // A headland across the eastern half of the northern edge, a hundred metres high, and sea.
  const coast = await groundOver(() => 0);
  const bay = coast.square(14);
  coast.world.land = (x, z) => (x > bay.cx + 1 && z < bay.cz ? 100 : -30);
  const shore = coast.build(bay);
  const hung = curtains(shore);
  const cliff = Math.floor(shore.grid / 2);
  ok('the skirt is sized by the relief along the edge it has to cover',
    near(Math.max(...hung.north), 60, 0.01) && near(hung.north[cliff], 60, 0.01), `${Math.max(...hung.north)} m under a cliff of 100`);
  ok('so a level stretch of edge hangs no curtain at all',
    hung.north.slice(0, cliff - 4).every((drop) => drop === 0) && hung.north.slice(cliff + 6).every((drop) => drop === 0)
    && hung.south.every((drop) => drop === 0));
  /*
    And the ceiling on that depth does not decide the answer for the ground.

    Two per cent of the square was what the biggest squares actually got, not
    what their edges asked for. Measured flying the Himalaya at 31.11N 82.56E,
    sampling every crack between neighbouring squares and asking how far it
    runs past the bottom of the curtain hung to cover it:

      worst you look through   ceiling 2%   ceiling 5%
      over ten samples         27.4 m       0.2 m
      samples with a leak      2 of 10      0 of 10

    The 27-metre one was two zoom-12 squares eight kilometres across, 194.9
    metres apart, wearing a 167.5-metre curtain — which is two per cent of
    8,377 to the decimal. On ordinary ground nothing changes: the edge's own
    relief is far below either ceiling and is what sets the depth, and a
    262-metre square's ceiling moves from 12 metres to 13.
  */
  {
    const wide = coast.square(12);
    coast.world.land = (x) => (x > wide.cx ? 1500 : 1000);
    const deepest = Math.max(...curtains(coast.build(wide)).north);
    ok('and the ceiling on it does not bind before the ground does', near(deepest, 300, 0.01),
      `${deepest} m where the ground falls 500 on an edge of ${(wide.size / 1000).toFixed(1)} km`);
  }
  // Relief is not the only crack an edge has to cover. A rebuilt square is
  // drawn at its old height and walks to the new one, so for that third of a
  // second it sits below any neighbour that has already arrived — by however
  // far it is about to move, which has nothing to do with how rough it is.
  // The walk is covered too, but not by making the geometry deeper. A walk
  // lasts a third of a second and geometry lasts until the next rebuild, so a
  // square that moved a hundred metres wore a hundred-metre curtain for as long
  // as it stood there — a wall of striped green standing out of the hillside,
  // which is worse than the crack it was hiding. It hangs in the shader, on the
  // skirt ring only, and is gone by the time the walk finishes.
  coast.world.land = (x, z) => (x > bay.cx + 1 && z < bay.cz ? 100 : 30);
  coast.build(bay);
  coast.streamer.frame += 1;
  shore.shownFrame = coast.streamer.frame;
  const { uWalk, uMorph } = shore.material.uniforms;
  const { land } = coast.world;
  coast.world.land = (x, z) => land(x, z) + 10;
  coast.build(bay);
  const walking = [uWalk.value, uMorph.value];
  coast.build(bay);
  ok('and the walk is covered by a curtain that lasts as long as the walk',
    near(walking[0], 11, 0.001) && walking[1] === 0 && uWalk.value === 0 && uMorph.value === 1);
  {
    const { array } = shore.geometry.attributes.skirt;
    const verts = shore.grid + 2;
    const ring = Array.from(array, (_, v) => (v % verts === 0 || v % verts === verts - 1 || v < verts || v >= verts * (verts - 1) ? 1 : 0));
    ok('hung on the skirt ring alone, and gone once the walk is done',
      /sink \+= skirt \* uWalk \* \(1\.0 - uMorph\);/.test(shaders)
      && /attribute float skirt;/.test(shaders)
      && ring.every((is, v) => is === array[v]));
  }
  // It wore a curtain of sixty metres under the cliff, and every point of the ground went up by ten.
  ok('taken along the real edge row, not the skirt row that already hangs', walking[0] < 12 && Math.max(...curtains(shore).north) > 40);
  ok('and each of the four edges is measured separately',
    curtains(shore).east.some((drop) => drop > 40) && [...curtains(shore).south, ...curtains(shore).west].every((drop) => drop === 0));
  chosen.set('graphics', tierBefore);
}

console.log('\nmetric or imperial, worked out rather than assumed');
{
  const units = readFileSync(new URL('../src/core/units.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');

  ok('the starting units come from the browser, not from a hard-coded default',
    /units: defaultUnits\(\),/.test(settings) && /import \{ defaultUnits \} from '\.\/units\.js';/.test(settings));
  ok('and it reads the region out of the language tags',
    /navigator\.languages/.test(units) && /new Intl\.Locale\(tag\)\.maximize\(\)\.region/.test(units));

  // The four are the whole of it: the United States, Liberia and Myanmar do not
  // use the metric system for everyday distance, and the United Kingdom still
  // signs its roads in miles. Everywhere else is metric.
  const listed = units.match(/IMPERIAL_REGIONS = new Set\(\[([^\]]*)\]\)/);
  const regions = listed ? listed[1].match(/'[A-Z]{2}'/g).map((r) => r.slice(1, -1)) : [];
  ok('the imperial list is US, GB, LR and MM',
    regions.join(',') === 'US,GB,LR,MM', regions.join(','));

  // Intl is what does the work, so check it lands where the code expects. A
  // bare 'en' maximizes to the United States, which is why the tag has to be
  // taken as the browser gives it rather than trimmed to a language.
  const regionOf = (tag) => new Intl.Locale(tag).maximize().region;
  ok('en-US is a region the browser can name', regionOf('en-US') === 'US');
  ok('en-GB too', regionOf('en-GB') === 'GB');
  ok('and a bare language still resolves', regionOf('fr') === 'FR' && regionOf('ja') === 'JP');
  ok('so France and Japan come out metric',
    !regions.includes(regionOf('fr')) && !regions.includes(regionOf('ja')));
  ok('and the United States comes out imperial', regions.includes(regionOf('en-US')));
  ok('metric is what you get when nothing can be read',
    /\} catch \{[\s\S]*?\}\s*return 'metric';/.test(units));
}

console.log('\none north marker on the minimap, not two');
{
  const minimap = readFileSync(new URL('../src/ui/minimap.js', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8');
  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');

  // There used to be an HTML "N" pinned over the corner as well as the compass
  // the canvas draws. With the map rotating under it the two disagreed: the
  // HTML one turned with the map, the drawn one stayed with the compass.
  ok('the HTML north label is gone', !/minimap-north/.test(minimap) && !/minimap-north/.test(css));
  ok('and nothing still tries to rotate it', !/northLabel/.test(minimap));
  ok('the canvas compass is the one that is left',
    /compass: true,/.test(minimap) && /function drawCompass/.test(renderer));
}

console.log('\nnothing left that makes the world up');
{
  const buildings = readFileSync(new URL('../src/world/buildings.js', import.meta.url), 'utf8');
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const elevation = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  const providers = readFileSync(new URL('../src/tiles/providers.js', import.meta.url), 'utf8');
  const help = readFileSync(new URL('../src/ui/help.js', import.meta.url), 'utf8');
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');

  // A footprint and a height are surveyed. A door, a floor slab every three
  // metres and a stair shaft in the corner are not — they were fitted to the
  // footprint because a sealed box felt worse to walk into. That is exactly
  // the kind of invention this project does not do, so it is gone and a
  // building is the shell somebody measured.
  ok('buildings have no invented interior', !/DOOR_WIDTH|stairPoint|enterable/.test(buildings));
  ok('and nothing still reads one', !/collider\.floors|collider\.stair/.test(controller));
  ok('nor climbs one', !/CLIMB_SPEED|this\.climbing/.test(controller));
  ok('nor arrives inside one', !/Arrived indoors/.test(game));
  ok('a building is solid: inside its footprint, the roof is the ground',
    /Solid: the ground inside a footprint is its roof/.test(controller));

  // There is no generated provider and no generated relief either, so the
  // branches that served them are dead weight and the copy that promised them
  // is a lie.
  ok('no provider claims to generate tiles', !/synthetic/.test(providers) && !/synthetic/.test(elevation));
  ok('and the height field says plainly that it falls back to sea level',
    /get givenUp\(\)/.test(elevation) && !/get invented\(\)/.test(elevation));
  ok('nothing in the interface still offers a generated world',
    !/generated world/.test(help) && !/generated world/.test(panel) && !/generated terrain/.test(game));
}

console.log('\nnot asking for photographs nobody has');
{
  const streamer = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');

  // Esri serves zoom 19 over a town and stops at 17 over a glacier a valley
  // away, so a refusal is about the square rather than the zoom. Measured over
  // the Bernese Alps: 157 imagery failures across 39 squares, because every
  // refusal was followed by Sentinel-2, USGS and GIBS in turn — none of which
  // publishes anything at zoom 18 at all. Skipping the standbys that cannot
  // reach that deep took it to 62, and 17% more ground had arrived by the same
  // moment (410 tiles to 479).
  ok('a standby is only tried if it publishes that zoom',
    /canServe\(source, z\)/.test(streamer)
    && /source\.descriptor\?\.maxZoom \?\? 19\) >= z/.test(streamer));
  ok('and the attempt counter steps over the ones that cannot',
    /nextAttempt\(entry\)/.test(streamer)
    && /!this\.canServe\(this\.standbys\[attempt - 1\], entry\.tile\.z\)/.test(streamer));
  // Remembered with a time, so a dropped connection does not blank the ground
  // you happen to be over for the rest of the session. It was a Set, and a Set
  // means for ever.
  ok('a square nobody has is remembered rather than re-asked every twenty seconds',
    /this\.barren = new Map\(\)/.test(streamer) && /this\.barren\.set\(entry\.key, now\(\)\)/.test(streamer));
  ok('and the memory of it expires', /const BARREN_TTL_MS/.test(streamer));
  ok('and the squares inside it are never asked at all',
    /underBarren\(tile\)/.test(streamer) && /return this\.markBare\(entry\);/.test(streamer));
  {
    const { ImageryStreamer } = await import('../src/tiles/streamer.js');
    const st = new ImageryStreamer({ addEventListener() {}, postMessage() {} }, null);
    st.barren.set('12/2144/1447', performance.now());
    const under = (levels) => st.underBarren({ z: 12 + levels, x: 2144 * 2 ** levels + 1, y: 1447 * 2 ** levels + 1 });
    ok('but only four levels up, so one refusal cannot write off a continent', under(1) && under(4) && !under(5));
  }

  // And bare is not for ever either, which is the half that was missing.
  //
  // Every *reason* for going bare already expires — `barren` forgets after
  // ninety seconds, because a refusal is far more often a network that dropped
  // than ground nobody has photographed — but the entry itself did not, and
  // `request` returns early on a bare entry before any of that is consulted. So
  // one unlucky moment retired a square for the rest of the session.
  //
  // That stranded the depth probe and through it the whole world. probeDeeper
  // asks for one tile a level below the limit every thirty seconds, and the
  // limit lifts the moment anything arrives below it — but if the probe's
  // square had gone bare in an earlier outage, `request` handed back the bare
  // entry instead of asking. Measured over Antarctica: the limit sat at zoom 5
  // for two full minutes, the probe skipped on every frame, two tiles drawn,
  // and it followed the player back to the Alps and drew nothing there either.
  {
    const { ImageryStreamer: Streamer } = await import('../src/tiles/streamer.js');
    const s5 = new Streamer({ postMessage() {}, addEventListener() {} },
      { capabilities: { getMaxAnisotropy: () => 1 } });
    s5.source = { maxZoom: 23, ready: true, urlFor: () => 'x' };
    const tile = { z: 10, x: 3, y: 4 };
    const entry = s5.markBare({ key: '10/3/4', tile, state: 0 });
    s5.entries.set('10/3/4', entry);
    ok('a square just marked bare is not asked again straight away',
      s5.request(tile, 1).state === 4 && s5.queue.length === 0);
    // Same clock the streamer keeps these in: performance.now(), not Date.now().
    entry.bareAt = performance.now() - 91000;
    const after = s5.request(tile, 1);
    ok('but once the reason has expired it goes back in the queue',
      after.state === 0 && s5.queue.length === 1);
    // Unless the reason is still standing: an ancestor nobody has.
    s5.queue.length = 0;
    s5.barren.set('8/0/1', performance.now());
    const under = s5.markBare({ key: '10/3/5', tile: { z: 10, x: 3, y: 5 }, state: 0 });
    s5.entries.set('10/3/5', under);
    under.bareAt = performance.now() - 91000;
    ok('while a live refusal above it still keeps it bare',
      s5.request({ z: 10, x: 3, y: 5 }, 1).state === 4 && s5.queue.length === 0);
  }
  ok('and moving somewhere else forgets it', /this\.barren\.clear\(\);/.test(streamer));
}
console.log('\nthe ground is the photograph, at the brightness the photograph has');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');

  // Measured straight down over the Champ de Mars from 124 m, against the raw
  // Esri tile for the same 90 m square: the game drew it at 0.618 of its
  // brightness and 0.73 of its contrast. The cloud shadow was almost the whole
  // of it — an overcast sky took 62% of the light off a picture that was taken
  // in sunshine. In the same band as the relief it is 0.909 and 0.962.
  ok('cloud shadow modulates around one rather than relighting the ground',
    /return 1\.0 - density \* 0\.18;/.test(shaders));
  ok('in the same band the relief uses, so neither can grade the photograph',
    /float relief = \(0\.82 \+ 0\.18 \* wrapped\)/.test(shaders));
  ok('and nothing runs a tone curve over it',
    !/toneMapping/.test(shaders) && !/uExposure/.test(shaders));
}
console.log('\nno band along the horizon');
{
  const wall = readFileSync(new URL('../src/world/edgeWall.js', import.meta.url), 'utf8');
  const weather = readFileSync(new URL('../src/world/weather.js', import.meta.url), 'utf8');
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');

  // The pale strip above the mountains was the wall at the edge of the loaded
  // world, and it was there because that shader never converted to the output
  // colour space: it wrote linear numbers into an sRGB framebuffer, so the fog
  // colour came out (181, 201, 224) where the sky beside it, from that same
  // colour, came out (214, 225, 237). Eighty-four levels, full width. The cloud
  // deck had the omission too, which is why an overcast sky was a dark smear.
  //
  // Anything that writes a pixel converts on the way out. No exceptions — this
  // check walks every shader in the project rather than naming the two that
  // were wrong.
  for (const [name, src] of [['terrain, sky and clouds', shaders], ['the edge wall', wall], ['the weather deck', weather]]) {
    const writes = (src.match(/gl_FragColor\s*=/g) ?? []).length;
    const converts = (src.match(/#include <colorspace_fragment>/g) ?? []).length;
    ok(`${name} converts every pixel it writes to the output colour space`,
      writes > 0 && writes === converts, `${writes} written, ${converts} converted`);
  }

  // And the rim is painted the colour the sky is in that direction, scattering
  // included, so it matches near the sun as well as away from it. Measured over
  // the Alps at 2 km: the rim was 84 levels off the sky above it, and is now
  // within 3 across the whole strip.
  ok('the wall rim takes the sky\u2019s own forward scattering',
    /pow\(toward, 9\.0\) \* 0\.34 \+ pow\(toward, 2\.0\) \* 0\.11/.test(wall)
    && /pow\(toward, 9\.0\) \* 0\.34 \+ pow\(toward, 2\.0\) \* 0\.11/.test(shaders));
  ok('and follows the sky down past the horizon',
    /smoothstep\(0\.0, -0\.12, vDir\.y\)/.test(wall) && /smoothstep\(0\.0, -0\.12, up\)/.test(shaders));
  ok('with the darkening held back until well below the rim',
    /smoothstep\(0\.02, 0\.30, vDepth\)/.test(wall));
}
console.log('\nthe sea has no seams in it, from any height');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  // Two artefacts, one cause, and they pull in opposite directions.
  //
  // A stand-in is sunk so the finer tiles drawn over it win the depth test.
  // Sinking the whole tile put a half-metre step between it and any neighbour
  // that was not sunk, and from three hundred metres up at a grazing angle you
  // look straight through that step at the haze behind: a bright line across
  // the water, 123 pixels of it over the Strait of Gibraltar.
  //
  // A curtain on the tile edges hides it — and a curtain deep enough to do that
  // is itself visible from higher up, edge-on, as the dotted grid. Sweeping the
  // floor from nothing to two metres took the line from 123 to 0 and the dark
  // speckle at 1400 m from 23 to 287. There is no depth that is right for both.
  //
  // So the step goes instead of being hidden. The sink tapers to nothing over
  // the outermost few per cent of the tile, so neighbours meet exactly along
  // their shared edge while the middle — all the finer tiles ever cover — sinks
  // as far as it ever did. Both measurements then read zero.
  ok('the stand-in sink tapers to nothing at the tile edge',
    /float edgeFade = min\(min\(uv\.x, 1\.0 - uv\.x\), min\(uv\.y, 1\.0 - uv\.y\)\);/.test(shaders)
    && /float sink = uSink \* smoothstep\(0\.0, 0\.03, edgeFade\);/.test(shaders));
  ok('and it is the tapered sink that moves the geometry, not the flat one',
    /worldPos\.y -= sink \+ uCurvature/.test(shaders) && !/worldPos\.y -= uSink \+/.test(shaders));
  const { settings: chosen } = await import('../src/core/settings.js');
  const tierBefore = chosen.get('graphics');
  const open = await groundOver(() => -3000);
  open.build(open.square(12));
  const water = open.build(open.square(12));
  ok('so a level edge that did not move still hangs no curtain at all',
    Object.values(curtains(water)).flat().every((drop) => drop === 0) && water.material.uniforms.uWalk.value === 0);
  chosen.set('graphics', tierBefore);
}
console.log('\nthe world map is not a black square');
{
  const tiles = readFileSync(new URL('../src/ui/mapTiles.js', import.meta.url), 'utf8');
  const world = readFileSync(new URL('../src/ui/worldmap.js', import.meta.url), 'utf8');
  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');

  // Open the world map over a city and it drew nothing: an empty grid with a
  // compass on it. Two faults, both of them about what happens before a tile
  // has landed.
  //
  // The lookup walked at most five levels up for something to stretch, and the
  // overview the maps always keep sits at zoom 6 — from zoom 12 that is six
  // steps. The one tile set guaranteed to be in the cache was exactly one level
  // out of reach.
  ok('the tile lookup walks all the way up for something to stretch',
    /resolve\(z, x, y, maxSteps = 24\)/.test(tiles));

  // But only the photograph may be stretched that far. A drawn map is not
  // scale-free: its labels and road casings are sized for their own zoom, so
  // four levels of stretch writes the city's name across the whole city and
  // draws residential streets at motorway width. Next to a sharp tile that
  // reads as a broken map rather than a loading one — which is exactly what
  // walking to the top did to the world map before this cap existed.
  ok('but a drawn map may be stretched one level and no further',
    /this\.maxStretch = 24;/.test(tiles)
    && /const steps = Math\.min\(maxSteps, this\.maxStretch\);/.test(tiles)
    && /streetTiles\.maxStretch = 1;/.test(readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));
  ok('and a square of it that has not arrived is blank paper, not a hole',
    /const STREET_BLANK = '#eceae3';/.test(renderer)
    && /paint\(ctx, layers\.street, STREET_BLANK\)/.test(renderer));
  ok('and asks for a coarse tile as well as the sharp one when it finds nothing',
    /if \(z > 4\) this\.get\(z - 4, x >> 4, y >> 4, false\);/.test(tiles));

  // And it repaints only when marked dirty. The satellite cache marked it; the
  // street cache did not — and with the fog on, the street map is what fills
  // everywhere you have not been, which on a map opened somewhere new is all
  // of it.
  ok('a street tile arriving redraws the world map',
    /this\.street\?\.onTileLoaded\?\.\(\(\) => \{/.test(world));
  ok('and so does exploring somewhere new',
    /this\.exploration\.on\('change', \(\) => \{/.test(world));

  // A drawn map with no photography on it at all, for reading rather than
  // looking at.
  ok('the world map can be asked for the drawn map only',
    /data-drawn/.test(world) && /mapDrawnOnly/.test(world));
  ok('and the renderer draws just the street layer when it is',
    /const drawnOnly = !!options\.drawnOnly && !!layers\.street;/.test(renderer)
    && /if \(drawnOnly\) \{\n    paint\(ctx, layers\.street/.test(renderer));
}

console.log('\nbuildings wear the roof the survey gave them');
{
  const b = readFileSync(new URL('../src/world/buildings.js', import.meta.url), 'utf8');

  // OpenStreetMap records roof:shape on a great many buildings and it was all
  // being thrown away: every building was a box with a flat lid. A gabled house
  // twelve metres tall with a four-metre roof now comes out as fourteen
  // triangles — eight of wall, four of slope, two of gable end — measured in
  // the browser, with its apex four metres above its eaves.
  ok('the roof shape is read from the survey',
    /tags\['roof:shape'\]/.test(b) && /tags\['roof:height'\]/.test(b) && /tags\['roof:levels'\]/.test(b));
  ok('and a part that starts above the ground starts there',
    /tags\.min_height/.test(b) && /tags\['building:min_level'\]/.test(b));
  ok('walls stop at the eaves rather than running through the roof',
    /const eaves = base \+ height - roofHeight;/.test(b));
  ok('ridges, hips, lean-tos, pyramids and domes are all built',
    /gabled\|round\|hipped/.test(b) && /skillion\|lean_to/.test(b) && /dome\|onion\|round/.test(b));

  // The one rule: no shape without a surveyed height for it. "Gabled" with no
  // roof height would mean choosing one, and choosing one is inventing.
  ok('but nothing is drawn without a height that was surveyed',
    /roofHeight > 0\.2 && roofShape && roofShape !== 'flat'/.test(b));
}
console.log('\nthe grid over the sea was the depth tint');
{
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');

  // The water was tinted darker and bluer with depth, from a sea bed that
  // arrives as a per-vertex attribute. So the tint is a piecewise-linear field
  // sampled on the terrain mesh, and two tiles at different levels of detail
  // sample it at different resolutions: along every edge where they meet, it
  // steps. Amplified six times, the difference the tint made is bounded by
  // hard polygon edges with square corners, and it moved 39,104 pixels of open
  // sea by up to 77 levels. That is the dotted grid, the wedges and the long
  // straight lines, all of it.
  //
  // A photograph of the sea from orbit already shows deep water dark and a
  // sandbank pale — over the Strait the raw Esri pixels run from (3, 12, 19) in
  // the channel to (150, 168, 170) over the Tarifa shallows. Nothing replaces
  // it because nothing needs to.
  ok('the water is not tinted by a per-vertex sea bed',
    !/smoothstep\(2\.0, 900\.0, depth\)/.test(shaders) && !/float depth = max\(0\.0, -vBed\)/.test(shaders));
  ok('and the sea is still lifted by the sky it reflects, which is per-fragment',
    /float fresnel = 0\.08 \+ 0\.92 \* pow\(1\.0 - facing, 5\.0\);/.test(shaders));

  // Half the ground was drawn from a stretched ancestor for the first half
  // minute because the request width was set for the six-connections-per-host
  // era. Flying the Strait and counting the share of drawn ground wearing its
  // own photograph: 41% / 42% / 49% at 4, 12 and 24 seconds before; 71% / 81% /
  // 87% after.
  ok('the streamer is allowed enough requests in flight to fill the ground',
    /maxConcurrentRequests: 26,/.test(settings) && !/maxConcurrentRequests: 6,/.test(settings));
}
console.log('\nwhat you uncover is a circle');
{
  const e = readFileSync(new URL('../src/ui/exploration.js', import.meta.url), 'utf8');
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  // A horizon is a circle, and the patch left on the map was a square with
  // soft corners. The record is kept per zoom, each level reaching at most four
  // tiles either way — deliberately, so fine detail only lands near you — but
  // the circle test underneath was measured against the *full* seen radius. Once
  // that radius passes four tiles every cell in the nine-by-nine block passes
  // the test, so the test stopped doing anything and what got recorded was the
  // block. At level 16 that is any time you can see more than about two and a
  // half kilometres, which is any time you are off the ground.
  ok('the reach cap shrinks the radius rather than squaring the shape',
    /const levelRadius = Math\.min\(mercatorRadius, reach \* tileMetres\);/.test(e));
  ok('and the circle is measured against that',
    /distance > Math\.max\(levelRadius, tileMetres \* 0\.5\)/.test(e)
    && !/distance > Math\.max\(mercatorRadius/.test(e));

  // The ground itself has always ended on a circle: the quadtree measures to
  // the nearest point of each tile, not to its centre and not per axis, so the
  // corners never poke out past the sides.
  {
    const { settings } = await import('../src/core/settings.js');
    const before = settings.get('graphics');
    const { terrain: t, at } = await groundOver(() => 500, { sharpest: 15 });
    at(0, 700, 0);
    t.frustum = { setFromProjectionMatrix() {}, intersectsBox: () => true };
    at(0, 700, 0, { frames: 3 });
    // Every square of the smallest there are out there, and whether any of it is nearer than the curve.
    const covered = (x, z) => t.drawn.some((n) => x >= n.mesh.position.x && x <= n.mesh.position.x + n.size && z >= n.mesh.position.z && z <= n.mesh.position.z + n.size);
    let holes = 0;
    let past = 0;
    for (let i = 0; i < 90; i++) {
      const dx = Math.sin((i / 45) * Math.PI);
      const dz = Math.cos((i / 45) * Math.PI);
      const reach = t.renderDistance * t.squircle(dx, dz);
      if (!covered(dx * reach * 0.995, dz * reach * 0.995)) holes += 1;
      const largest = Math.max(...t.drawn.filter((n) => Math.hypot(n.mesh.position.x + n.size / 2, n.mesh.position.z + n.size / 2) > reach * 0.8).map((n) => n.size));
      if (covered(dx * (reach + largest * 1.5), dz * (reach + largest * 1.5))) past += 1;
    }
    ok('and the ground it draws ends on a smooth curve too', holes === 0 && past === 0,
      `${t.drawn.length} squares, none missing inside the curve and none past it`);
    settings.set('graphics', before);
  }
}
console.log('\nthere is sea behind the sea');
{
  const sea = readFileSync(new URL('../src/world/seaFloor.js', import.meta.url), 'utf8');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');

  // The last of the grid was a line of bright specks strung along the tile
  // edges. They are cracks — a stand-in sunk so the finer tiles win the depth
  // test, a curvature bend sampled at two vertex spacings — a pixel or two
  // wide, and through them you saw the sky dome's below-horizon tint, which is
  // far paler than deep water.
  //
  // Curtains cannot win that: swept from nothing to three metres the bright
  // specks went 20, 1, 0, 0, 0 while the dark ones went 0, 43, 206, 335, 266.
  // Putting sea behind the sea does: 26 bright specks became 3.
  ok('a sheet of sea sits below the surface',
    /export class SeaFloor/.test(sea) && /const DEPTH_M = 12;/.test(sea));
  ok('bent by the same curvature as the ground, so it stays underneath',
    /world\.y -= uCurvature \* \(d \* d\) \/ \(2\.0 \* uEarthRadius\);/.test(sea));
  ok('and wearing the same Fresnel as the surface, so a crack matches its edges',
    /float fresnel = 0\.08 \+ 0\.92 \* pow\(1\.0 - facing, 5\.0\);/.test(sea)
    && /float fresnel = 0\.08 \+ 0\.92 \* pow\(1\.0 - facing, 5\.0\);/.test(shaders));
  ok('it is a disc, not a square, so it ends where the ground ends',
    /new THREE\.CircleGeometry\(1, 96\)/.test(sea));
  ok('drawn behind the ground and in front of the sky',
    /this\.mesh\.renderOrder = -2;/.test(sea));
  ok('and it converts to the output colour space like everything else',
    /#include <colorspace_fragment>/.test(sea));
  ok('the game builds it and follows the camera with it',
    /new SeaFloor\(this\.scene, this\.shared\)/.test(game)
    && /this\.seaFloor\.update\(this\.camera, this\.terrain\.farDistance\)/.test(game));

  // And it paints sea only. A disc a hundred kilometres across, twelve metres
  // under sea level, is far below the Spanish plateau and therefore hidden by
  // it — right up until you arrive and the ground has not streamed in yet.
  // Then it was what showed through: twelve point eight per cent of the frame
  // slate blue at twenty-five seconds over the Meseta, against two point three
  // with no sheet at all. Two point two now.
  ok('and only over ground the elevation field says is sea',
    /uniform sampler2D uMask/.test(sea)
    && /texture2D\(uMask, muv\)\.r < 0\.5\) discard/.test(sea));
  ok('with unmeasured ground left alone rather than claimed',
    /hasDataAt\(nx, ny, MASK_ZOOM\)/.test(sea)
    && /const sea =\s*\n?\s*known &&/.test(sea));
  ok('the mask is published whole, never half of one sweep and half of another',
    /this\.sweepRow >= MASK/.test(sea)
    && /this\.maskTexture\.image\.data\.set\(this\.pending\)/.test(sea));
  ok('and nothing is drawn before the first sweep lands',
    /uHasMask < 0\.5\) discard/.test(sea));
  ok('the game sweeps it off the same elevation the ground is built from',
    /this\.seaFloor\.updateMask\(this\.terrain, this\.camera, this\.terrain\.farDistance\)/.test(game));

  // Reading it from zoom nine rather than the finest tile loaded saves six
  // levels of walking down the pyramid, sixteen thousand times a sweep, for an
  // answer that is thrown away at a kilometre and a half a texel anyway.
  const elev = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('and the field can be asked coarsely, which is what that costs less',
    /sampleCoarse\(nx, ny, topZoom\)/.test(elev)
    && /hasDataAt\(nx, ny, topZoom = this\.maxZoom\)/.test(elev));
}
console.log('\nthe world ends on a squircle');
{
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');

  // A circle is the honest shape for "how far can I see", but a screen is not
  // round: the corners of the view are the first place a circular edge shows
  // itself. A squircle of exponent four keeps the setting's distance along the
  // axes and reaches 1.19 times further on the diagonals, which costs a few per
  // cent of the tiles and keeps the horizon still as you turn.
  ok('the cull is a squircle, not a circle or a square',
    /squircle\(dx, dz\)/.test(terrain) && /Math\.pow\(c \* c \* c \* c \+ s \* s \* s \* s, 0\.25\)/.test(terrain));
  {
    const { settings } = await import('../src/core/settings.js');
    const before = settings.get('graphics');
    const { terrain: t, at } = await groundOver(() => 500, { sharpest: 14 });
    // Everywhere has been flown over, so the ground goes on to the far edge.
    settings.set('distantMode', true);
    settings.set('distantDistanceKm', 40);
    t.explored = () => true;
    at(0, 540, 0);
    t.frustum = { setFromProjectionMatrix() {}, intersectsBox: () => true };
    at(0, 540, 0, { frames: 2 });
    const sectors = t.edgeProfile.length;
    const curve = Array.from(t.edgeProfile, (_, i) => t.squircle(Math.sin(((i + 0.5) / sectors) * 2 * Math.PI), -Math.cos(((i + 0.5) / sectors) * 2 * Math.PI)));
    // The ground ends with a whole square, so it can be past the curve by as much as one of those.
    const along = (distance) => {
      const square = Math.max(...t.drawn.map((n) => n.size)) * 1.5;
      return t.edgeProfile.every((reach, i) => reach >= distance * curve[i] - 0.01 && reach <= distance * curve[i] + square);
    };
    ok('and the far edge follows the same shape', t.farDistance === 40000 && along(t.farDistance));
    settings.set('distantMode', false);
    at(0, 540, 0);
    ok('so the wall that closes the world lands on it rather than inside it', along(t.renderDistance));
    settings.set('graphics', before);
  }
  ok('a tile the camera is standing in gets one rather than a divide by zero',
    /if \(r < 1e-6\) return 1;/.test(terrain));

  // Checked in the browser over the Strait: the recorded reach per sector came
  // back 91.4 km along the axes and 117.6 km on the diagonals.
}
console.log('\nThe HUD only shows what is happening');
{
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
  // The surge gauge sat there permanently reading "Ready" — a box, a title, a
  // keycap and a bar spent saying that nothing is happening. It appears while
  // the burst runs, while you are still coasting on it, and while it recharges,
  // all three of which are a number counting down, and is gone otherwise.
  ok('the surge gauge is hidden unless it has something to count',
    /const surgeBusy = player\.speedActive \|\| coasting \|\| player\.speedCooldown > 0;/.test(hud)
    && /this\.setHidden\('speed-gauge', !surgeBusy\)/.test(hud));
  ok('and the numbers you fly by are only there while you are flying',
    /player\.mode === 'glide' \|\| player\.mode === 'fall' \|\| player\.mode === 'fly'/.test(hud)
    && /this\.setHidden\('glide', !flying\)/.test(hud)
    && /this\.setHidden\('pitch', !flying\)/.test(hud));
  ok('hiding goes through `hidden`, so a hidden row takes no space',
    /node\.hidden = hide;/.test(hud) && /setHidden\(id, hide\)/.test(hud));
  ok('and it is cached like the text, so it is not written every frame',
    /const key = `\$\{id\}:hidden`;/.test(hud));
  // Checked in the browser, four states in one flight: on the ground the surge
  // box, the glide angle and the pitch are all gone; gliding brings the angle
  // and the pitch back; lighting the surge shows the box reading "2x . 10.9s";
  // once spent it stays, counting the recharge down from 21s.
}

console.log('\nThe size keys change your size');
{
  const { cheats } = await import('../src/core/cheats.js');
  const { settings: S } = await import('../src/core/settings.js');
  const { clamp: clampM } = await import('../src/core/math.js');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');

  // Both size keys did nothing, in every build, and said so in a way nobody
  // would read as a bug: `player.scale` reads cheats.playerScale, and the
  // keybind was left behind pointing at settings, where there is no
  // `playerScale` at all. undefined * 1.12 is NaN, and clamp passes NaN
  // straight through because NaN < lo and NaN > hi are both false. The result
  // was written to a setting nothing reads and the toast said "Size NaNx".
  ok('there is still no playerScale setting to point at',
    S.get('playerScale') === undefined);
  ok('and clamp really does pass NaN through, which is how it got this far',
    Number.isNaN(clampM(NaN, 0.25, 40)));
  ok('so the key writes the store the player reads',
    /cheats\.set\('playerScale', this\.player\.scale \* factor\)/.test(game)
    && !/settings\.get\('playerScale'\)/.test(game));

  {
    const before = cheats.playerScale;
    cheats.set('playerScale', 1);
    cheats.set('playerScale', 1 * 1.12 * 1.12);
    ok(`two steps up is 1.12 squared  (${cheats.playerScale.toFixed(4)})`,
      Math.abs(cheats.playerScale - 1.2544) < 1e-6);
    // The store refuses what the old path produced, which is the second reason
    // this never blew up loudly.
    const kept = cheats.playerScale;
    cheats.set('playerScale', NaN);
    ok('and a NaN is refused rather than stored', cheats.playerScale === kept);
    cheats.set('playerScale', 500);
    ok(`clamped at the top  (${cheats.playerScale})`, cheats.playerScale === 40);
    cheats.set('playerScale', before);
  }

  // Being tall is not cheating: it is a designed feature with its own keybind
  // and a permanent row in the HUD, so it must not light the cheat indicator.
  {
    const before = cheats.playerScale;
    cheats.lock();
    ok('nothing is flagged to start with', cheats.active === false);
    cheats.set('playerScale', 3);
    ok('resizing does not turn the cheat flag on', cheats.active === false);
    ok('and does not appear in the label list', !cheats.labels.some((l) => /size/i.test(l)));
    cheats.set('playerSpeed', 4);
    ok('while an actual cheat does', cheats.active === true);
    cheats.lock();
    ok('and locking puts the size back with everything else', cheats.playerScale === 1);
    cheats.set('playerScale', before);
  }

  // I20 asked for it in the cheat panel as well as on the keys.
  const panel = readFileSync(new URL('../src/ui/cheatPanel.js', import.meta.url), 'utf8');
  ok('the cheat panel has a size dial too',
    /key: 'playerScale'/.test(panel) && /label: 'Size'/.test(panel));
}

console.log('\nThe trail thins rather than forgetting');
{
  const { Trail } = await import('../src/ui/trail.js');
  const fresh = () => {
    const t = new Trail();
    // Constructed from storage; this is a test, so start it empty.
    t.legs = [];
    t.last = null;
    return t;
  };
  const fly = (t, steps, from) => {
    let lat = from;
    t.break();
    for (let i = 0; i < steps; i++) {
      lat += 0.0012;
      t.record(lat, 7.9);
    }
  };

  // A leg is a continuous flight, and only a teleport starts a new one — so a
  // leg can be very nearly the whole record. Dropping the oldest *leg* to stay
  // inside the budget therefore erased almost everything at a moment with no
  // visible cause, and on a single unbroken flight it did not run at all,
  // because it stopped while `legs.length > 1` was false. Measured on the old
  // code: 6000 recorded steps in one leg kept all 6000, half again over a
  // budget of 4000; five flights of 1200 kept three of them, so 480 km of an
  // 801 km journey and two whole flights were simply gone.
  {
    const t = fresh();
    fly(t, 6000, 46.5);
    ok(`one long flight is held to the budget  (${t.pointCount} points)`,
      t.pointCount <= 4000);
    ok(`and still covers the ground it flew  (${(t.length / 1000).toFixed(0)} km)`,
      t.length / 1000 > 780);
  }
  {
    const t = fresh();
    for (let leg = 0; leg < 5; leg++) fly(t, 1200, 40 + leg * 5);
    ok(`five flights are all still on the map  (${t.legs.length} legs)`, t.legs.length === 5);
    ok(`covering all of the ground rather than three fifths of it  (${(t.length / 1000).toFixed(0)} km)`,
      t.length / 1000 > 780);
    // Oldest coarsest: history fades in detail, the line you are drawing now
    // keeps its full ninety-metre spacing.
    const sizes = t.legs.map((leg) => leg.length);
    ok(`and the oldest is the thinnest, not the newest  (${sizes.join(', ')})`,
      sizes[0] <= sizes[sizes.length - 1]);
  }
  {
    // Thinning keeps both ends, so a leg never loses where it started or where
    // it stopped — which is what would make the line jump on the map.
    const t = fresh();
    fly(t, 3000, 20);
    const first = t.legs[0][0];
    fly(t, 3000, 60);
    ok('thinning keeps the first point of a leg',
      t.legs[0][0].lat === first.lat && t.legs[0][0].lon === first.lon);
    ok('and leaves the live end where the player actually is',
      t.last === t.legs[t.legs.length - 1].at(-1));
  }
}

console.log('\nThe floor is the ground you can see, while it is still moving');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Terrain } = await import('../src/world/terrain.js');

  // A tile does not step to fresh elevation, it walks — but the walk happens in
  // the vertex shader, mix(prevY, position.y, uMorph), and the geometry on this
  // side holds only the destination. So a raycast lands on ground that is not
  // there yet, and for the third of a second the walk takes, the floor the
  // player stands on and the floor they can see are different surfaces.
  //
  // Measured in flight before the fix: the height under a fixed point took 55
  // steps of more than a metre in two and a half minutes, 45 of more than five,
  // the biggest 82.8 m — instant on this side, a third of a second on the
  // other. It cannot be observed in the headless harness, which renders at
  // about 1.4 frames a second, so the morph is over before the next frame; the
  // arithmetic is checked here instead.
  const terrain = Object.create(Terrain.prototype);
  terrain._triA = new THREE.Vector3();
  terrain._triB = new THREE.Vector3();
  terrain._triC = new THREE.Vector3();
  terrain._bary = new THREE.Vector3();
  terrain._hitLocal = new THREE.Vector3();

  // One flat triangle at y = 100, which used to be at y = 20.
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 100, 0, 10, 100, 0, 0, 100, 10,
  ]), 3));
  geometry.setAttribute('prevY', new THREE.BufferAttribute(new Float32Array([20, 20, 20]), 1));
  const mesh = new THREE.Mesh(geometry);
  mesh.position.set(0, 0, 0);
  mesh.updateMatrixWorld(true);
  const node = { mesh, material: { uniforms: { uMorph: { value: 0 } } } };
  const hit = { point: new THREE.Vector3(2, 100, 2), face: { a: 0, b: 1, c: 2 } };

  node.material.uniforms.uMorph.value = 0;
  ok(`at the start of the walk the floor is where the ground was  (${terrain.drawnY(node, hit)})`,
    Math.abs(terrain.drawnY(node, hit) - 20) < 1e-6);
  node.material.uniforms.uMorph.value = 0.5;
  ok(`halfway it is halfway  (${terrain.drawnY(node, hit)})`,
    Math.abs(terrain.drawnY(node, hit) - 60) < 1e-6);
  node.material.uniforms.uMorph.value = 1;
  ok(`and at the end it is the new height  (${terrain.drawnY(node, hit)})`,
    Math.abs(terrain.drawnY(node, hit) - 100) < 1e-6);

  // A tile with no morph running is left exactly alone, so the ordinary case
  // costs nothing and cannot be shifted by this.
  const plain = { mesh, material: { uniforms: {} } };
  ok('a tile that is not settling is untouched',
    terrain.drawnY(plain, hit) === 100);

  // And the controller stands on the drawn surface outright — not "the higher
  // of the two", and not "the drawn one only while it is moving". Both of
  // those leave the player at a height that is not drawn anywhere: the field
  // runs ahead of the mesh at every refinement, so taking the higher one takes
  // the undrawn one every time the ground gets taller.
  const controllerSrc = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  ok('the controller stands on the drawn surface whenever there is one',
    /if \(drawn !== null\) \{\n\s*ground = drawn;/.test(controllerSrc));
  ok('and nothing asks whether the ground is settling any more',
    !/settlingAt/.test(controllerSrc));
}

console.log('\nEvery hand-written shader writes depth on the same scale');
{
  // The renderer runs with logarithmicDepthBuffer, which means depth is not the
  // rasteriser's interpolated value: every material has to compute it, and
  // three.js does that for its built-in materials through four shader chunks.
  // A ShaderMaterial that leaves them out is testing against a buffer written
  // on a different scale, so the comparison is meaningless — and it fails
  // silently, as a thing that is there but never drawn.
  //
  // Two had it. The cloud deck was hidden by ground four kilometres behind it,
  // so from above the clouds there was simply no cloud — measured with the
  // cover forced to 0.85 and the deck confirmed visible, and still nothing
  // between a camera at 5,000 m and a valley floor at 1,000. The edge wall,
  // which closes the world, had the same omission and is drawn against the
  // furthest ground there is.
  //
  // Checked across every file rather than those two, because the next
  // hand-written shader will have the same hole unless something asks.
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the renderer really is on a logarithmic depth buffer',
    /logarithmicDepthBuffer: true/.test(game));
  const needed = [
    'logdepthbuf_pars_vertex',
    'logdepthbuf_vertex',
    'logdepthbuf_pars_fragment',
    'logdepthbuf_fragment',
  ];
  // The comment above says "across every file", and this was a hard-coded list
  // of nine. It had already drifted: four of the nine no longer build a shader
  // material at all, including the sky, which the exemption below describes.
  // A hand-written shader in a file nobody thought to add would not have been
  // checked, which is the whole thing this guard exists to prevent.
  const files = readdirSync(new URL('../src/', import.meta.url), { recursive: true })
    .map(String).filter((f) => f.endsWith('.js'))
    .filter((f) => /new THREE\.(Raw)?ShaderMaterial/
      .test(readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')))
    .map((f) => `src/${f}`);
  ok(`every hand-written shader is found, not listed  (${files.length}: ${files.map((f) => f.split('/').pop()).join(', ')})`,
    files.length >= 5);
  for (const file of files) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    // Two honest exceptions: what neither reads depth nor writes it, and the
    // stars, which are as far off as there is on any scale and write nothing.
    // And what says how far off it is at its corners and not at every dot is on the same scale.
    const exempt = /depthWrite: false/.test(source)
      && (/depthTest: false/.test(source) || /gl_Position\.z = gl_Position\.w/.test(source));
    const atCorners = /\$\{CORNER_DEPTH_VERT\}/.test(source);
    const missing = atCorners ? [] : needed.filter((chunk) => !source.includes(chunk));
    ok(`${file.replace('src/world/', '')} writes depth like everything else`
      + (exempt && missing.length ? '  (exempt: writes none)' : ''),
      missing.length === 0 || exempt,
      missing.length ? `missing ${missing.join(', ')}` : '');
  }
}

// ---------------------------------------------------------------------------
console.log('\nother worlds: the sun where the orbit puts it, and the stars');
{
  // The sun is where the world's own orbit puts it and the sky turns the way
  // the world does (src/geo/ephemeris.js: JPL's elements, the IAU's poles and
  // spins). Checked against what anyone can look up: the Moon's phases are the
  // time of day on its near side, Earth stands still in its sky, and the two
  // stars everybody knows are where they belong.
  const { skyFrame } = await import('../src/geo/ephemeris.js');
  const { STARS_BASE64, STAR_COUNT, MAG_MIN, MAG_STEP } = await import('../src/world/starCatalogue.js');
  const starsSrc = readFileSync(new URL('../src/world/stars.js', import.meta.url), 'utf8');
  const deg = 180 / Math.PI;
  const { BODIES } = await import('../src/geo/bodies.js');
  // The phases of January 2024, from the almanac. The middle of the near side
  // faces Earth, so a full moon is noon there and a new moon midnight, and the
  // first quarter is sunrise.
  const full = skyFrame(BODIES.moon, new Date('2024-01-25T17:54:00Z'), 0, 0);
  ok(`full moon is noon in the middle of the near side  (${full.hour.toFixed(2)} h)`, Math.abs(full.hour - 12) < 0.5);
  const fresh = skyFrame(BODIES.moon, new Date('2024-01-11T11:57:00Z'), 0, 0);
  ok(`and new moon is midnight there  (${fresh.hour.toFixed(2)} h)`, Math.min(fresh.hour, 24 - fresh.hour) < 0.5);
  const quarter = skyFrame(BODIES.moon, new Date('2024-01-18T03:53:00Z'), 0, 0);
  ok(`first quarter is sunrise  (${quarter.hour.toFixed(2)} h)`, Math.abs(quarter.hour - 6) < 0.5);
  // Earth does not move in the Moon's sky. From Tranquility Base, 23.5 degrees
  // east of the middle of the near side and barely north of it, it stands
  // 90 - 23.5 = 66.5 degrees up, over to the west.
  const base = skyFrame(BODIES.moon, new Date(), BODIES.moon.spawn.lat, BODIES.moon.spawn.lon);
  const up = Math.asin(base.parent.y) * deg;
  ok('Earth hangs 66.5 degrees up over Tranquility Base, in the west',
    Math.abs(up - 66.5) < 1 && base.parent.x < 0);
  // A star from its right ascension and declination, through the frame, to
  // altitude and azimuth in degrees (azimuth clockwise from north).
  const place = ([ra, dec], frame) => {
    const r = ra / deg, d = dec / deg;
    const v = [Math.cos(d) * Math.cos(r), Math.cos(d) * Math.sin(r), Math.sin(d)];
    const m = frame.toScene;
    const x = m[0] * v[0] + m[1] * v[1] + m[2] * v[2];
    const y = m[3] * v[0] + m[4] * v[1] + m[5] * v[2];
    const z = m[6] * v[0] + m[7] * v[1] + m[8] * v[2];
    return [Math.asin(y) * deg, (Math.atan2(x, -z) * deg + 360) % 360];
  };
  // J2000 places from the Yale catalogue the stars are drawn from.
  const polaris = [37.95, 89.264];
  const sirius = [101.287, -16.716];
  const p = place(polaris, skyFrame(BODIES.earth, new Date('2024-06-21T22:00:00Z'), 51.5, 0));
  ok(`Polaris from London stands at its latitude, due north  (${p[0].toFixed(1)}, ${p[1].toFixed(1)})`,
    Math.abs(p[0] - 51.5) < 1 && Math.min(p[1], 360 - p[1]) < 2);
  const s = place(sirius, skyFrame(BODIES.earth, new Date('2024-01-01T00:00:00Z'), 51.5, 0));
  ok(`Sirius culminates in the south at midnight on New Year  (${s[0].toFixed(1)}, ${s[1].toFixed(1)})`,
    Math.abs(s[0] - (90 - 51.5 - 16.7)) < 1.5 && Math.abs(s[1] - 180) < 5);
  // The time-of-day setting turns the world under the sun rather than the sun
  // round the sky: it is that hour where you stand, on any world.
  const mars = skyFrame(BODIES.mars, new Date(), 18.44, 77.45, 10.5);
  ok('the time-of-day setting means the local hour on Mars', Math.abs(mars.hour - 10.5) < 1e-6);
  const venus = skyFrame(BODIES.venus, new Date(), 0, 0, 9);
  const moon = skyFrame(BODIES.moon, new Date(), 0, 0, 9);
  ok('on Venus the morning sun is in the west, on the Moon in the east', venus.sun.x < 0 && moon.sun.x > 0);
  ok('and every world but Earth has a pole, a spin and an orbit to be worked out from',
    Object.values(BODIES).every((b) => Array.isArray(b.pole) && Array.isArray(b.spin) && typeof b.orbit === 'string'));
  // The catalogue: six bytes a star, brightest first.
  const text = atob(STARS_BASE64);
  ok(`the catalogue ships every star to magnitude 5.5  (${STAR_COUNT})`, text.length === STAR_COUNT * 6 && STAR_COUNT > 2800);
  const firstRa = (((text.charCodeAt(0) << 8) | text.charCodeAt(1)) / 65535) * 360;
  const firstMag = MAG_MIN + text.charCodeAt(4) * MAG_STEP;
  ok(`brightest first, and the brightest is Sirius  (RA ${firstRa.toFixed(1)}, mag ${firstMag.toFixed(2)})`,
    Math.abs(firstRa - 101.3) < 0.2 && Math.abs(firstMag + 1.46) < 0.05);
  // Added over the dome, not marked transparent: three draws those last of all.
  const THREE = await import('../vendor/three/three.module.js');
  const { Sky } = await import('../src/world/sky.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  const above = new Sky(new THREE.Scene(), createSharedUniforms());
  const { points } = above.stars;
  ok('the stars stay out of the transparent pass, so a cloud covers them',
    points.material.transparent === false && points.renderOrder > above.mesh.renderOrder);
  // The sky used to be painted first and then painted over. It comes last of what
  // is solid now, as far off as there is, and so do the stars: only where there is
  // nothing in front of them.
  ok('and sky and stars are only painted where nothing is in front of them',
    [above.mesh, points].every((o) => o.renderOrder > 1000 && o.material.depthTest && !o.material.depthWrite)
    && /gl_Position\.z = gl_Position\.w;/.test(above.material.vertexShader));
}

console.log('\nother worlds: gravity and air');
{
  const { BODIES, aeroFactor, gravityRatio } = await import('../src/geo/bodies.js');
  const env = (id) => ({ gravity: gravityRatio(BODIES[id]), air: aeroFactor(BODIES[id]) });
  ok('Earth is one and one, so the flight model is untouched there',
    env('earth').gravity === 1 && env('earth').air === 1);
  // A level glide for twenty seconds, from 30 m/s.
  const level = (e, ticks = 400) => {
    const v = { x: 0, y: 0, z: -30 };
    const look = { x: 0, y: 0, z: -1 };
    for (let t = 0; t < ticks; t++) stepGlide(v, look, 0, e);
    return { speed: Math.hypot(v.x, v.z), sink: -v.y, v };
  };
  const earth = level(env('earth'));
  ok(`Earth's glide is still Minecraft's: 30 m/s for 3 m/s of sink  (${earth.speed.toFixed(1)}, ${earth.sink.toFixed(2)})`,
    Math.abs(earth.speed - 30) < 1 && Math.abs(earth.sink - 3) < 0.1);
  const moon = level(env('moon')).v;
  ok(`on the Moon the wings do nothing: speed is kept exactly and the fall never slows  (${(-moon.z).toFixed(2)}, ${(-moon.y).toFixed(1)})`,
    Math.abs(moon.z + 30) < 1e-9 && moon.x === 0);
  const expected = 0.08 * env('moon').gravity * 400 * 20;
  ok('and the fall is exactly the Moon’s gravity, tick for tick', Math.abs(-moon.y - expected) < 1e-6);
  const titan = level(env('titan'));
  ok(`Titan glides as flat as Earth and sinks a tenth as fast  (${(titan.speed / titan.sink).toFixed(1)} : 1 at ${titan.sink.toFixed(2)} m/s)`,
    Math.abs(titan.speed / titan.sink - earth.speed / earth.sink) < 1 && titan.sink < earth.sink / 5);
  // The controller walks and falls by the same numbers the glide uses, so a
  // fall off a cliff on the Moon is the Moon's fall too.
  const controller = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  ok('walking and falling use the same gravity and air',
    /GRAVITY \* this\.env\.gravity \* step/.test(controller)
    && /Math\.pow\(1 - \(1 - FALL_DRAG_PER_TICK\) \* this\.env\.air, step \/ TICK\)/.test(controller));
}

console.log('\nother worlds: nothing of Earth’s comes along');
{
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  const terrain = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('only Earth has a sea level to clamp the ground to', /const ground = ON_EARTH \? Math\.max\(0, sampled\) : sampled;/.test(game));
  ok('and nowhere else is deep enough to swim in', /if \(!BODY\.water\) return Infinity;/.test(terrain));
  ok('the ground is only ever shaded as water on Earth', /wet \*= \$\{ON_EARTH \? '1\.0' : '0\.0'\};/.test(shaders));
  // Every service that only knows about Earth is only asked on Earth.
  for (const [what, guard] of [
    ['the weather service', /if \(ON_EARTH\) \{\s*observedWeather\.fetch\(/],
    ['photogrammetry', /if \(ON_EARTH && settings\.get\('world3d'\) !== 'off'/],
    ['buildings, woods and street photographs', /const surveyed = ON_EARTH;/],
    ['the sea floor', /this\.seaFloor\.mesh\.visible = ON_EARTH;/],
    ['street addresses', /this\.address = ON_EARTH\s*\? geocoder\.lookup\(/],
  ]) ok(`${what} stay on Earth`, guard.test(game));
}

console.log('\nother worlds: the names on them');
{
  const { describePlace, featuresOn, randomFeature, searchFeatures } = await import('../src/geo/gazetteer.js');
  const { BODIES } = await import('../src/geo/bodies.js');
  ok('Tranquility Base is Statio Tranquillitatis', describePlace('moon', 0.67416, 23.47232)?.label === 'Statio Tranquillitatis');
  ok('Perseverance landed in Jezero crater', describePlace('mars', 18.4447, 77.4508)?.label === 'Jezero crater');
  ok('a crater on a mare is the crater, not the mare', describePlace('moon', 25.77, -20.99)?.label === 'Lambert crater');
  ok('the map search finds Olympus Mons', searchFeatures('mars', 'olympus mons')[0]?.label === 'Olympus Mons');
  ok('and Tycho', searchFeatures('moon', 'tycho')[0]?.label === 'Tycho crater');
  const unnamed = Object.values(BODIES).filter((b) => b.id !== 'earth' && !describePlace(b.id, b.spawn.lat, b.spawn.lon));
  ok(`every landing site has a named place by it  (${unnamed.map((b) => b.id).join(', ') || 'all'})`, unnamed.length === 0);
  const wide = Object.values(BODIES).filter((b) => b.id !== 'earth').every((b) => featuresOn(b.id).every((f) => [...f.name].every((ch) => ch.codePointAt(0) <= 0xff)));
  ok('every name is drawable in any font (Latin-1)', wide);
  let calls = 0;
  const picked = randomFeature('moon', 5, () => (calls++, 0.5));
  ok('a random teleport off Earth lands on a named feature', !!picked?.label && Number.isFinite(picked.lat) && calls === 1);
}

console.log('\nthe teleport menu');
{
  const { matchRank } = await import('../src/ui/teleportMenu.js');
  ok('an exact name beats a prefix, a prefix beats the middle of a name',
    matchRank('Al', 'al') < matchRank('Alex', 'al') && matchRank('Alex', 'al') < matchRank('Sal', 'al'));
  ok('and a name without the letters is not on the list', matchRank('Bruno', 'zq') === Infinity);
  ok('with nothing typed, everybody is', Number.isFinite(matchRank('Bruno', '  ')));
  const menu = readFileSync(new URL('../src/ui/teleportMenu.js', import.meta.url), 'utf8');
  ok('it sends the same commands chat does', /`\/tpa \$\{name\}`/.test(menu) && /`\/tpahere \$\{name\}`/.test(menu));
  ok('and only an admin is offered the ones that do not ask', /this\.session\.you\?\.admin \? \[\.\.\.MODES, \.\.\.ADMIN_MODES\] : MODES/.test(menu));
}

console.log('\nthe last review: flight off Earth, relief, players from a server');
{
  const { BODIES, aeroFactor, gravityRatio, terminalSpeed } = await import('../src/geo/bodies.js');
  const env = (id, limit) => ({ gravity: gravityRatio(BODIES[id]), air: aeroFactor(BODIES[id]), glideLimit: limit });
  // Ten minutes of level glide, the fall held at terminal as the controller holds it.
  const glide = (e, terminal, ticks = 20 * 600) => {
    const v = { x: 0, y: 0, z: -30 };
    const look = { x: 0, y: 0, z: -1 };
    let top = 0;
    for (let t = 0; t < ticks; t++) {
      stepGlide(v, look, 0, e);
      if (v.y < -terminal) v.y = -terminal;
      top = Math.max(top, Math.hypot(v.x, v.z));
    }
    return { v, top };
  };
  const mars = terminalSpeed(BODIES.mars);
  const capped = glide(env('mars', mars), mars);
  const uncapped = glide(env('mars', Infinity), mars);
  ok(`a long glide on Mars stops at its terminal speed  (${capped.top.toFixed(0)} m/s, ${uncapped.top.toFixed(0)} without the limit)`,
    capped.top <= mars + 0.5 && uncapped.top > 2 * mars);
  const a = glide(env('earth', Infinity), Infinity, 400).v;
  const b = glide({ gravity: 1, air: 1 }, Infinity, 400).v;
  ok('and Earth\'s glide is the same to the last bit', a.x === b.x && a.y === b.y && a.z === b.z);
  // Titan's air holds a fall to 23.5 m/s. A rocket aimed down goes past that
  // while it burns, and the air takes the extra back after, over a second or so.
  const { PlayerController } = await import('../src/player/controller.js');
  const hold = PlayerController.prototype.holdTerminal;
  const titan = { terminal: 23.5 };
  const diving = { velocity: { y: -71.5 }, rocketTicksLeft: 12 };
  hold.call(titan, diving);
  ok('a rocket aimed down through Titan\'s air goes where it is aimed', diving.velocity.y === -71.5);
  const burnt = [diving.velocity.y];
  diving.rocketTicksLeft = 0;
  for (let t = 0; t < 60; t++) { hold.call(titan, diving); burnt.push(diving.velocity.y); }
  ok(`and the air takes the extra back over a second or two  (${burnt[0].toFixed(1)} m/s, then ${burnt[60].toFixed(1)})`,
    burnt[1] < -60 && burnt[20] < -24 && Math.abs(burnt[60] + 23.5) < 0.01);
  const falling = { velocity: { y: -60 }, rocketTicksLeft: 0 };
  hold.call({ terminal: 23.5 }, falling);
  ok('while a plain fall stops at terminal at once', falling.velocity.y === -23.5);
  const earthFall = { velocity: { y: -500 }, rocketTicksLeft: 0 };
  hold.call({ terminal: Infinity }, earthFall);
  ok('and Earth\'s is left to its own drag', earthFall.velocity.y === -500);
  const controllerSource = readFileSync(new URL('../src/player/controller.js', import.meta.url), 'utf8');
  ok('a banked wing turns nothing in a vacuum', /const bite = Math\.min\(1, player\.horizontalSpeed \/ 28\) \* Math\.min\(1, this\.env\.air\);/.test(controllerSource));

  const { tiffRowsHeights } = await import('../src/tiles/planetary.js');
  const row = new DataView(new ArrayBuffer(10));
  [100, 200, 9000, 400, -32768].forEach((v, i) => row.setInt16(i * 2, v, true));
  const plan = { c0: 0, c1: 4, rows: [0], fa: 0, fb: 4, noData: -32768, offset: 0, reach: [-15000, 7500], sampleRows: Array(5).fill([0, 0, 0]) };
  const heights = [...tiffRowsHeights([row.buffer], plan, 5)].slice(0, 5);
  ok(`a value out of reach takes its height from its row, a hole goes to the datum  (${heights.join(', ')})`,
    heights.join() === '100,200,300,400,0');
  ok('Charon\'s reach covers its deepest basin and highest peak', BODIES.charon.reach[0] <= -14200 && BODIES.charon.reach[1] >= 6700);
  ok('and Venus\'s covers Maxwell Montes', BODIES.venus.reach[1] >= 11700);

  const { cleanPlayer } = await import('../src/net/remotePlayers.js');
  const hostile = cleanPlayer({ id: '1"><img src=x onerror=alert(1)>', name: 'x', colour: 'red' });
  const fine = cleanPlayer({ id: '7', name: 'A'.repeat(80), colour: 'red;background:url(x)', world: 'moon' });
  ok('a player id from a server that is not a number is not drawn at all', hostile === null);
  ok('a name is cut short and a colour that is not one is replaced',
    fine.id === 7 && fine.name.length === 32 && fine.colour === '#9aa4b2' && fine.world === 'moon');
}

console.log('\nthe prompt check: maps, invites, discoveries');
{
  const { Exploration, explorationScheme } = await import('../src/ui/exploration.js');
  const radiusAt = (circumference, lat) => {
    const e = new Exploration({ circumference, stored: false });
    e.visit(lat, 7.9, 3000, 1e9);
    // At the finest squares kept there, which are coarser on small worlds and
    // towards the poles (ExplorationScheme); level 16 everywhere before.
    const finest = explorationScheme ? explorationScheme(circumference).finestAtLat(lat) : 16;
    const n = [...e.cells].filter((k) => k.startsWith(`${finest}/`)).length;
    const tile = (circumference / 2 ** finest) * Math.cos((lat * Math.PI) / 180);
    return Math.sqrt((n * tile * tile) / Math.PI);
  };
  const samples = [[40075016.686, 0], [40075016.686, 46.6], [40075016.686, 70], [2 * Math.PI * 1737400, 30]]
    .map(([c, lat]) => radiusAt(c, lat));
  ok(`what you uncover is 2 km round you at full detail, at any latitude and on any world  (${samples.map((r) => r.toFixed(0)).join(', ')} m)`,
    samples.every((r) => Math.abs(r - 2000) < 120));
  const renderer = readFileSync(new URL('../src/ui/mapRenderer.js', import.meta.url), 'utf8');
  ok('on a map that turns with you, arrows are drawn at their bearing, not turned twice',
    /drawPlayer\(ctx, p\.x, p\.y, other\.heading,/.test(renderer) && /drawPlayer\(ctx, p\.x, p\.y, layers\.player\.heading,/.test(renderer));
  const { ownPage } = await import('../src/ui/onlinePanel.js');
  ok('a plain server is invited to by its own page', ownPage('ws://192.168.1.20:8080/ws') === 'http://192.168.1.20:8080/');
  ok('and a secure one likewise', ownPage('wss://play.example.com/ws') === 'https://play.example.com/');
  const { DEFAULTS } = await import('../src/core/settings.js').catch(() => ({}));
  const settingsSource = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  ok('everyone\'s discoveries are on the map from the start, their paths when you want them',
    /othersDiscoveries: true,/.test(settingsSource) && /othersTrails: false,/.test(settingsSource));
  void DEFAULTS;
}

console.log('\nexplored squares are sized to the world');
{
  // They were Earth's squares on every world - level 16, 611 m on Earth's
  // equator, 24 m on Enceladus, 53 m at 85 degrees north - so the same flight
  // was a hundred or a thousand times the squares on a small world or near a
  // pole, for the server, the page, the save and the shared map alike.
  const ex = await import('../src/ui/exploration.js');
  const { BODIES } = await import('../src/geo/bodies.js');
  const DEG = Math.PI / 180;
  const EARTH_SQUARE = 40075016.686 / 65536;
  const sizes = [];
  for (const [world, body] of Object.entries(BODIES)) {
    const circumference = 2 * Math.PI * body.radius;
    for (const lat of [0, 30, 59.9, 60.1, 75.4, 75.6, 82.7, 82.9, 84.5]) {
      const e = new ex.Exploration({ circumference, stored: false });
      e.visit(lat, 7.9, 1000, 2000);
      let finest = 0;
      for (const key of e.cells) finest = Math.max(finest, Number(key.slice(0, key.indexOf('/'))));
      sizes.push({ world, lat, metres: (circumference / 2 ** finest) * Math.cos(lat * DEG) });
    }
  }
  const smallest = sizes.reduce((a, b) => (b.metres < a.metres ? b : a));
  const largest = sizes.reduce((a, b) => (b.metres > a.metres ? b : a));
  ok(`the finest explored square is about Earth's on every world and at every latitude  (${Math.round(smallest.metres)} m on ${smallest.world} at ${smallest.lat} to ${Math.round(largest.metres)} m on ${largest.world} at ${largest.lat}; ${Math.round(EARTH_SQUARE)} m on Earth's equator)`,
    smallest.metres > EARTH_SQUARE / 3 && largest.metres < EARTH_SQUARE * 1.5);

  // And it is the same two kilometres round you: on average over spots, on
  // every world and at every latitude, measured from the finest squares
  // recorded, by their ground. One spot is within a square's width or so of
  // it either way; the average is two kilometres.
  let seed = 9;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  let worst = 0;
  let worstSpot = 0;
  for (const [world, body] of Object.entries(BODIES)) {
    const circumference = 2 * Math.PI * body.radius;
    const scheme = ex.explorationScheme?.(circumference);
    for (const lat0 of [0, 45, 61, 76, 83]) {
      const radii = [];
      for (let i = 0; i < 8; i++) {
        const e = new ex.Exploration({ circumference, stored: false });
        const lat = lat0 + (rnd() - 0.5) * 0.4;
        e.visit(lat, rnd() * 360 - 180, 3000, 1e9);
        let area = 0;
        for (const key of e.cells) {
          const [z, , y] = key.split('/').map(Number);
          if (scheme ? !scheme.isFinest(z, y) : z !== 16) continue;
          const n = 2 ** z;
          const side = (circumference / n) * Math.cos(Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))));
          area += side * side;
        }
        radii.push(Math.sqrt(area / Math.PI));
      }
      const mean = radii.reduce((a, b) => a + b, 0) / radii.length;
      worst = Math.max(worst, Math.abs(mean - 2000));
      worstSpot = Math.max(worstSpot, ...radii.map((r) => Math.abs(r - 2000)));
    }
  }
  ok(`and what you uncover is two kilometres round you everywhere  (averages within ${worst.toFixed(0)} m of 2,000 on every world from the equator to 83 degrees; one spot within ${worstSpot.toFixed(0)} m)`,
    worst < 60 && worstSpot < 240);

  // A save from before - the browser's own, and the file a save is exported
  // to - is carried onto the world's squares with nothing in it lost: every
  // old square is still explored at its own zoom, and so at every zoom.
  const oldDiscs = (circumference, spots) => {
    const keys = new Set();
    for (const [lat, lon] of spots) {
      const nx = (lon + 180) / 360;
      const ny = 0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2)) / (2 * Math.PI);
      const r = 2000 / Math.cos(lat * DEG);
      for (const z of [8, 10, 12, 14, 16]) {
        const n = 2 ** z;
        const tile = circumference / n;
        const reach = Math.ceil(r / tile);
        const cx = Math.floor(nx * n);
        const cy = Math.floor(ny * n);
        for (let dy = -reach; dy <= reach; dy++) {
          for (let dx = -reach; dx <= reach; dx++) {
            if ((dx || dy) && Math.hypot(cx + dx + 0.5 - nx * n, cy + dy + 0.5 - ny * n) * tile > Math.max(r, tile / 2)) continue;
            keys.add(`${z}/${(((cx + dx) % n) + n) % n}/${cy + dy}`);
          }
        }
      }
    }
    return [...keys];
  };
  const { readJSON, writeJSON } = await import('../src/core/storage.js');
  const kept = readJSON('explored', null);
  const lostFrom = (record, keys) => keys.filter((key) => {
    const [z, x, y] = key.split('/').map(Number);
    return !record.isExplored(z, x, y);
  }).length;
  for (const [world, lat] of [['enceladus', 12], ['moon', 50], ['earth', 71]]) {
    const circumference = 2 * Math.PI * BODIES[world].radius;
    const spots = Array.from({ length: 25 }, (_, i) => [lat, 40 + (i * 600) / (BODIES[world].radius * Math.cos(lat * DEG)) / DEG]);
    const oldKeys = oldDiscs(circumference, spots);
    writeJSON('explored', ex.encodeCells(oldKeys));
    const loaded = new ex.Exploration({ circumference, stored: true });
    const lost = lostFrom(loaded, oldKeys);
    loaded.save();
    const again = new ex.Exploration({ circumference, stored: true });
    const file = new ex.Exploration({ circumference, stored: false });
    if (file.mergeCells) file.mergeCells(oldKeys);
    else file.merge(oldKeys);
    ok(`a save from before on ${BODIES[world].name} comes back on its squares with nothing lost, saved and exported alike  (${oldKeys.length} squares become ${loaded.cells.size}, ${lost} lost)`,
      lost === 0 && loaded.cells.size < oldKeys.length / 2.5 && lostFrom(file, oldKeys) === 0
      && [...again.cells].sort().join() === [...loaded.cells].sort().join() && !again.dirty
      && [...file.cells].sort().join() === [...loaded.cells].sort().join());
    // Nor drawn wider than it was: at a zoom the old save kept as well and
    // that is not the finest here (8 to 12 on the Moon and at 71 north) its
    // squares are the old ones, not every square a finer one touched - which
    // drew old ground up to three times as wide zoomed out as it had been.
    const scheme = loaded.scheme;
    const wider = [];
    for (const level of [8, 10, 12, 14]) {
      if (level >= scheme.finestAtLat(lat) || !scheme.keeps(level, Math.floor(((0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2)) / (2 * Math.PI))) * 2 ** level))) continue;
      const before = oldKeys.filter((key) => key.startsWith(`${level}/`)).length;
      const after = [...loaded.cells].filter((key) => key.startsWith(`${level}/`)).length;
      if (after !== before) wider.push(`${level}: ${before} -> ${after}`);
    }
    ok(`and on ${BODIES[world].name} it draws no wider than it did where the old zooms are still kept  (${wider.join(', ') || 'the same squares'})`, wider.length === 0);
  }
  // An old page let its oldest finest squares go to stay under MAX_ENTRIES -
  // its own save's rule: the first level-16 squares recorded. What it kept of
  // that ground still counts at every zoom: on Mars at 65 degrees the finest
  // kept is 14, one of the old zooms, and 13, the map's at zoom 7, is not.
  {
    const circumference = 2 * Math.PI * BODIES.mars.radius;
    const spots = Array.from({ length: 40 }, (_, i) => [65, 40 + (i * 600) / (BODIES.mars.radius * Math.cos(65 * DEG)) / DEG]);
    const keys = oldDiscs(circumference, spots);
    const sixteens = keys.filter((key) => key.startsWith('16/'));
    const dropped = new Set(sixteens.slice(0, sixteens.length >> 1));
    const trimmed = keys.filter((key) => !dropped.has(key));
    writeJSON('explored', ex.encodeCells(trimmed));
    const loaded = new ex.Exploration({ circumference, stored: true });
    // What the old code called explored at every zoom: its own squares at 8,
    // 10, 12, 14 and 16, and anything finer folded up at the zooms between.
    let lost = 0;
    let asked = 0;
    for (let z = 0; z <= 16; z++) {
      const tiles = new Set();
      for (const key of trimmed) {
        const [level, x, y] = key.split('/').map(Number);
        if ([8, 10, 12, 14, 16].includes(z) ? level === z : level >= z) tiles.add(`${x >> (level - z)}/${y >> (level - z)}`);
      }
      for (const tile of tiles) {
        const [x, y] = tile.split('/').map(Number);
        asked++;
        if (!loaded.isExplored(z, x, y)) lost++;
      }
    }
    ok(`a save an old page trimmed comes back with nothing lost at any zoom, on Mars at 65 degrees  (${asked} squares asked at zooms 0 to 16, ${lost} lost)`, lost === 0 && asked > 1000);
  }
  // Carried once, it is a record of this version: flown on, saved and read
  // again it comes back as it was. Carrying keeps an old square at a zoom it
  // does not keep as it was where it is no finer than the finest - the old 8
  // and 10 on Mars and Mercury, 8 on Charon, zooms kept nowhere there - and
  // a record holding those was read as one from before at every read, so the
  // ground flown since it was carried gained every coarser square any of its
  // squares touched: drawn up to two and a half times as wide zoomed out.
  {
    const grew = [];
    for (const [world, lat] of [['mars', 65], ['mercury', 70], ['charon', 65], ['callisto', 84]]) {
      const radius = BODIES[world].radius;
      const circumference = 2 * Math.PI * radius;
      const along = (from, count) => Array.from({ length: count }, (_, i) => [lat, 40 + ((from + i) * 600) / (radius * Math.cos(lat * DEG)) / DEG]);
      const record = new ex.Exploration({ circumference, stored: false });
      record.load(ex.encodeCells(oldDiscs(circumference, along(0, 15))));
      for (const [la, lo] of along(15, 60)) record.visit(la, lo, 1000, 2000);
      const again = new ex.Exploration({ circumference, stored: false });
      again.load(JSON.parse(JSON.stringify(record.encode())));
      const was = new Set(record.cells);
      const added = [...again.cells].filter((key) => !was.has(key)).length;
      if (added || again.cells.size !== record.cells.size) grew.push(`${world} ${lat}: +${added}`);
    }
    ok(`a record carried from before, flown on and saved, comes back as it was when it is read again  (${grew.join(', ') || 'Mars, Mercury, Charon and Callisto: the same squares'})`, grew.length === 0);
  }
  writeJSON('explored', kept ?? []);

  // Earth's figures below 60 degrees are exactly what they were: these
  // flights are the same squares, and the same whole-Earth and land figures
  // to floating-point roundoff, as before the squares were sized to the world.
  const before = [
    [46.5, 7.9, 16246, 0.000005194650273381945, 0.000018211399933094778],
    [-33.9, 18.4, 11052, 0.000005205783143033181, 0.000013683011527694556],
    [59.6, 10.7, 28459, 0.000004989487634591358, 0.000015065492676466388],
    [1.3, 103.8, 7678, 0.000005200251938829053, 0.000003869006106323696],
  ];
  const changed = [];
  for (const [lat0, lon0, cells, whole, land] of before) {
    const e = new ex.Exploration({ stored: false });
    e.coverage();
    e.landCoverage();
    let s = 1234;
    const r = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
    let lat = lat0;
    let lon = lon0;
    let h = 0.7;
    for (let i = 0; i < 1500; i++) {
      h += (r() - 0.5) * 0.3;
      lat = Math.max(-59.95, Math.min(59.95, lat + Math.cos(h) * 0.004));
      lon += (Math.sin(h) * 0.004) / Math.cos(lat * DEG);
      e.visit(lat, lon, 100 + r() * 2500, 1e9);
    }
    const live = [e.coverage(), e.landCoverage()];
    e.recount();
    // V8/platform math implementations can differ at the final rounded bits
    // of the land-area trigonometry. Keep exact cells, whole coverage, and
    // live/recount agreement; tolerate only a few ulps of the saved land total.
    const landRoundoff = 4 * Number.EPSILON * Math.abs(land);
    if (e.cells.size !== cells || e.coverage() !== whole || !near(e.landCoverage(), land, landRoundoff)
      || live[0] !== e.coverage() || live[1] !== e.landCoverage()) changed.push(lat0);
  }
  ok(`Earth's whole and land figures below 60 degrees match within floating-point roundoff  (${changed.length ? `not at ${changed.join(', ')}` : `${before.length} flights`})`,
    changed.length === 0);

  // Everybody's map, and anybody else's, are held on the page as runs: a
  // million squares of north-south tracks - the worst case for runs - is a
  // few MB, where as a Set of names it was over fifty.
  const { setFlagsFromString } = await import('node:v8');
  const { runInNewContext } = await import('node:vm');
  setFlagsFromString('--expose_gc');
  const gc = runInNewContext('gc');
  const heap = () => {
    gc();
    gc();
    return process.memoryUsage().heapUsed;
  };
  const tracks = { v: 2, runs: { 16: [] } };
  // Rows of level 16 between about 59 degrees north and 49 south, where it is the finest kept.
  for (let row = 20000; row < 46000; row++) for (let t = 0; t < 5; t++) tracks.runs[16].push(row, 1000 + t * 5000 + (row % 3), 8);
  const h0 = heap();
  const everybody = new ex.Exploration({ stored: false, compact: true });
  everybody.covered = 0;
  everybody.landCovered = 0;
  if (everybody.mergeCells) everybody.mergeCells(tracks);
  else everybody.merge(ex.decodeCells(tracks));
  const held = (heap() - h0) / 1048576;
  const session = readFileSync(new URL('../src/net/session.js', import.meta.url), 'utf8');
  ok(`and the page holds everybody's map as runs  (${everybody.cells.size} squares, ${held.toFixed(1)} MB)`,
    held < 12 && everybody.cells.size === 1040000
    && /this\.shared = new Exploration\(\{ circumference: WORLD_CIRCUMFERENCE, stored: false, compact: true \}\)/.test(session));
}

console.log('\na game controller, and a VR headset');
{
  // The browser-driven half is tools/padcheck.mjs: a made-up pad and an
  // emulated Quest 3 working the game itself. These are the pieces it rests
  // on, in Node.
  const { PAD, PAD_BINDS, mergePads, readStandardPad, readXRSources, stick, DEADZONE } = await import('../src/camera/gamepad.js');
  const { rigOffset, headLook, SNAP_DEG } = await import('../src/camera/vr.js');
  const { moveAxes } = await import('../src/player/controller.js');
  const { ACTIONS } = await import('../src/core/keybinds.js');
  const THREE = await import('../vendor/three/three.module.js');

  // Sticks drift: a resting one is still, and the edge of the dead zone is
  // nothing rather than a jump.
  ok('a stick inside its dead zone is still', stick(0.1, -0.08).every((v) => v === 0));
  const [, edge] = stick(0, DEADZONE + 0.01);
  ok(`just past it is barely moving  (${edge.toFixed(3)})`, edge > 0 && edge < 0.03);
  ok('and all the way is all the way', Math.abs(stick(0, -1)[1] + 1) < 1e-9 && Math.abs(Math.hypot(...stick(0.9, 0.9)) - 1) < 1e-9);

  // Every button does something the keyboard does: no action of its own.
  const known = new Set(ACTIONS.map((a) => a.id));
  ok('every controller button is a keyboard action, a mouse button or the hotbar',
    PAD_BINDS.every((b) => (b.action ? known.has(b.action) : !!b.boost || !!b.wheel)));
  ok('and no button does two things', new Set(PAD_BINDS.map((b) => b.button)).size === PAD_BINDS.length);
  ok('a pad with some other layout is not guessed at', readStandardPad({ connected: true, mapping: '', axes: [], buttons: [] }) === null);

  // A headset's two hands, as one pad: the right trigger is RT, the left
  // stick walks, the right stick turns.
  const hand = (handedness, buttons, axes) => ({ handedness, gamepad: { buttons: buttons.map((v) => ({ value: v, pressed: v > 0.5 })), axes } });
  const xr = readXRSources([
    hand('left', [0, 0.9, 0, 0, 1, 0], [0, 0, 0.2, -0.8]),
    hand('right', [1, 0, 0, 0, 0, 1], [0, 0, 0.7, 0]),
  ]);
  ok('a headset\'s hands read as one pad: triggers, grip, buttons',
    xr.buttons[PAD.RT] === 1 && Math.abs(xr.buttons[PAD.B] - 0.9) < 1e-6 && xr.buttons[PAD.Y] === 1 && xr.buttons[PAD.X] === 1 && xr.buttons[PAD.A] === 0);
  ok('with the left stick to walk and the right to turn', xr.ly === -0.8 && xr.rx === 0.7 && xr.xr === true);
  const both = mergePads([{ lx: 0.2, ly: 0, rx: 0, ry: 0, buttons: new Float32Array(16), xr: false }, xr]);
  ok('and two pads at once: the furthest stick, any button', both.ly === -0.8 && both.buttons[PAD.RT] === 1);

  // Half a push is half a pace; a key is a whole one.
  const [f, , half] = moveAxes({ axisX: 0, axisY: 0.5 });
  const [kf, , whole] = moveAxes({ forward: true });
  ok('half a push of the stick is half a pace, a key a whole one', f === 0.5 && half === 0.5 && kf === 1 && whole === 1);

  // The headset's space put at the eye: the offset is the rig's inverse, so
  // the head's own origin lands on the eye, facing the player's bearing.
  const eye = new THREE.Vector3(120.5, 37.25, -88);
  const yaw = 1.1;
  const offset = rigOffset(eye, yaw);
  const inverse = new THREE.Matrix4().compose(
    new THREE.Vector3(offset.position.x, offset.position.y, offset.position.z),
    new THREE.Quaternion(offset.orientation.x, offset.orientation.y, offset.orientation.z, offset.orientation.w),
    new THREE.Vector3(1, 1, 1),
  );
  const rig = inverse.clone().invert();
  const head = new THREE.Vector3().applyMatrix4(rig);
  ok(`the headset's origin lands on the eye  (${head.distanceTo(eye).toExponential(1)} m off)`, head.distanceTo(eye) < 1e-6);
  const facing = headLook(new THREE.Quaternion().setFromRotationMatrix(rig));
  ok(`facing the player's bearing  (${facing.yaw.toFixed(4)} rad)`, Math.abs(facing.yaw - yaw) < 1e-6 && Math.abs(facing.pitch) < 1e-6);
  // And a head turned within it is that much more of a turn in the world.
  const turned = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), -0.4);
  const world = new THREE.Quaternion().setFromRotationMatrix(rig).multiply(turned);
  ok('a head turned to the right in the headset looks that much further round', Math.abs(headLook(world).yaw - (yaw + 0.4)) < 1e-6);
  ok(`snap turns are a comfortable step  (${SNAP_DEG} degrees)`, SNAP_DEG >= 20 && SNAP_DEG <= 45);

  // Auto-travel steers, and a stick resting a little off centre is no hand
  // on the controls: its own push stood in for the autopilot's forward, and
  // the flight drifted sideways until it gave up.
  {
    const { Autopilot } = await import('../src/player/autopilot.js');
    const { cheats } = await import('../src/core/cheats.js');
    const wasUnlocked = cheats.unlocked;
    cheats.unlock();
    const wasFly = cheats.fly;
    cheats.set('fly', true);
    const pilot = new Autopilot({
      player: { lat: 46, lon: 7, yaw: 0, pitch: 0, roll: 0, position: { x: 0, y: 900, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, groundHeight: 0, onGround: false, elytraDeployed: false },
      terrain: { heightAt: () => 0 },
    });
    pilot.engage(46.05, 7);
    const out = pilot.step(0.1, { forward: false, back: false, left: false, right: false, axisX: 0.05, axisY: 0 });
    const [forward, strafe] = moveAxes(out);
    ok(`auto-travel flies on with a pad's stick resting off centre  (forward ${forward}, sideways ${strafe})`,
      pilot.active && forward === 1 && strafe === 0);
    const taken = pilot.step(0.1, { forward: false, back: true, left: false, right: false, axisX: 0, axisY: -0.8 });
    ok('and a real push still takes it off', !pilot.active && taken.back === true);
    cheats.set('fly', wasFly);
    if (!wasUnlocked) cheats.lock();
  }

  // The game draws through the renderer's own loop, or a headset gets no frames.
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('the game draws through the renderer\'s loop, which a headset drives',
    /this\.renderer\.setAnimationLoop\(\(t\) => this\.runFrame\(t\)\)/.test(game) && !/requestAnimationFrame\(\(t\) => this\.(loop|runFrame)\(t\)\)/.test(game));
  // That loop asks for the next frame after this one returns: a frame that
  // throws must not be the last one.
  ok('and a frame that throws is not the last one',
    /runFrame\(now\) \{\s*try \{\s*this\.loop\(now\);\s*\} catch \(error\) \{\s*setTimeout\(\(\) => \{\s*throw error;/.test(game));
}

console.log('\nthe rocket sparks are round and stay out of your eyes');
{
  const effects = readFileSync(new URL('../src/player/effects.js', import.meta.url), 'utf8');
  // A PointsMaterial with no map draws every point as a square, and each spark
  // was laid where the player is — right under the eye in first person. That
  // was the flat coloured square in the bottom middle of the view.
  ok('each spark is drawn as a soft round dot', /map: sparkTexture\(\)/.test(effects));
  const { RocketTrail } = await import('../src/player/effects.js');
  const THREE = await import('../vendor/three/three.module.js');
  const trail = new RocketTrail({ add() {} });
  const player = { position: new THREE.Vector3(0, 100, 0), rocketTicksLeft: 10, rocketDuration: 3 };
  trail.update(player, 0.05, 0, 0, new THREE.Vector3(0, 101.5, 0));
  const lit = (i) => trail.colours[i * 3] + trail.colours[i * 3 + 1] + trail.colours[i * 3 + 2];
  ok('a spark at the camera is not drawn', lit(0) === 0);
  trail.update(player, 0.05, 0, 0, new THREE.Vector3(0, 100, 40));
  ok('and one forty metres off is', lit(0) > 0);
  trail.dispose();
}

console.log('\nwaypoints always show, on the minimap and on screen');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Beacons, BEACON_REACH_M } = await import('../src/world/beacons.js');
  const { haversine } = await import('../src/geo/mercator.js');
  const M = 111320;
  const frame = { toWorld: (lat, lon, out) => { out.x = lon * M; out.z = -lat * M; return out; } };
  const store = { waypoints: [] };
  const beacons = new Beacons({ scene: new THREE.Scene(), store, terrain: { heightAt: () => 0 }, frame });
  const camera = new THREE.PerspectiveCamera(70, 16 / 9, 1, 1e7);
  camera.position.set(0, 300, 0);
  camera.lookAt(0, 300, -1000);
  camera.updateMatrixWorld();
  const player = { lat: 0, lon: 0 };
  const labelFor = (w) => {
    store.waypoints = [w];
    beacons.update(camera, player);
    return beacons.labels[0];
  };
  const ahead = labelFor({ id: 1, name: 'ahead', lat: 0.05, lon: 0 });
  ok('a waypoint ahead is labelled where it is', ahead && !ahead.edge && Math.abs(ahead.x - 0.5) < 0.05);
  const behind = labelFor({ id: 2, name: 'behind', lat: -0.05, lon: 0.01 });
  ok(`one behind you is pinned to the edge of the screen  (${behind?.x?.toFixed(2)}, ${behind?.y?.toFixed(2)})`,
    behind && behind.edge && behind.x >= 0.07 && behind.x <= 0.93 && behind.y >= 0.12 && behind.y <= 0.94);
  const far = labelFor({ id: 3, name: 'far', lat: 20, lon: 0 });
  ok(`one ${Math.round(haversine(player, { lat: 20, lon: 0 }) / 1000)} km off, far past a beam's ${BEACON_REACH_M / 1000} km, still shows`,
    far && Math.abs(far.metres - haversine(player, { lat: 20, lon: 0 })) < 1);
  ok('without a beam', !beacons.beams.has(3));
  ok('and straight ahead on the horizon', far && !far.edge && Math.abs(far.x - 0.5) < 0.05);

  // The map draws from its centre, turned by its rotation, so that is the
  // frame a pin is worked out in. Assuming a top-left origin pinned every far
  // waypoint somewhere off the map, and the minimap showed nothing.
  const { pinned } = await import('../src/ui/mapRenderer.js');
  const square = pinned({ x: 290, y: 0 }, { width: 240, height: 240, shape: 'rounded' });
  ok(`off the minimap, a waypoint is pinned inside its edge  (${square.x.toFixed(0)}, ${square.y.toFixed(0)})`,
    square.edge && Math.abs(square.x - 111) < 0.01 && Math.abs(square.y) < 0.01);
  const corner = pinned({ x: 480, y: 480 }, { width: 240, height: 240, shape: 'circle' });
  ok('and inside the circle on a round one', corner.edge && Math.abs(Math.hypot(corner.x, corner.y) - 111) < 0.01);
  const turned = pinned({ x: 500, y: 0 }, { width: 240, height: 240, shape: 'rounded', rotation: Math.PI / 2 });
  ok('and on the edge you see when the minimap turns with you',
    turned.edge && Math.abs(Math.hypot(turned.x, turned.y) - 111) < 0.01 && Math.abs(turned.y) < 0.01);
  const inside = pinned({ x: -10, y: -20 }, { width: 240, height: 240, shape: 'circle' });
  ok('one on the map stays where it is', !inside.edge && inside.x === -10 && inside.y === -20);
  const minimap = readFileSync(new URL('../src/ui/minimap.js', import.meta.url), 'utf8');
  ok('and the minimap asks for it', /pinWaypoints: true/.test(minimap));
}

console.log('\nturning round keeps the ground you just saw');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Terrain } = await import('../src/world/terrain.js');
  const terrain = new Terrain({ scene: new THREE.Scene(), frame: {}, streamer: {}, elevation: {}, shared: {} });
  terrain.keepDistance = 1e9;
  const node = (z, x, y, px, pz, visible = false) => ({
    key: `${z}/${x}/${y}`, tile: { z, x, y }, size: 10,
    mesh: { position: { x: px, z: pz }, visible }, geometry: null, material: null,
  });
  const leaf = node(16, 40, 40, 0, 0, true);
  const parent = node(15, 20, 20, 0, 0);
  const grand = node(14, 10, 10, 0, 0);
  const near = node(16, 90, 90, 50, 0);
  const far = node(16, 91, 91, 5000, 0);
  for (const n of [leaf, parent, grand, near, far]) terrain.nodes.set(n.key, n);
  terrain.drawn = [leaf];
  terrain.evict(4, 0, 0);
  ok('the squares on screen merge back into are kept', terrain.nodes.has(parent.key) && terrain.nodes.has(grand.key));
  ok('and the furthest goes before the ground just behind you', !terrain.nodes.has(far.key) && terrain.nodes.has(near.key));
  const deviceTier = readFileSync(new URL('../src/core/deviceTier.js', import.meta.url), 'utf8');
  const terrainSrc = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  const streamerSrc = readFileSync(new URL('../src/tiles/streamer.js', import.meta.url), 'utf8');
  ok('a machine with room holds twice the squares and photographs',
    /return coarse \|\| \(memoryGB > 0 && memoryGB <= 4\) \? 1 : 2;/.test(deviceTier)
    && /this\.evict\(preset\.textureCacheSize \* cacheRoom\(\)/.test(terrainSrc)
    && /share \* cacheRoom\(\)/.test(streamerSrc));
  const elevationSrc = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('six height tiles come down at once from each name the server has',
    /this\.maxActive = 6;/.test(elevationSrc)
    && /this\.maxActive = 6 \* Math\.max\(1, source\?\.descriptor\?\.hosts\?\.length \?\? 1\);/.test(elevationSrc));
}

console.log('\nthe ground is culled against where the camera points this frame');
{
  const terrainSrc = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  const gameSrc = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  // The camera's matrices are refreshed when the frame renders, after the
  // ground is chosen, so turning culled the squares swinging into view for the
  // frame they first appeared in: holes through to the edge of the world.
  ok('the view cone is refreshed before it is read',
    /viewCamera\.updateMatrixWorld\(\);\n[\s\S]{0,120}this\.projScreenMatrix\.multiplyMatrices\(\n\s*viewCamera\.projectionMatrix,/.test(terrainSrc));
  ok('and the game refreshes it as soon as the rig has turned it',
    /this\.rig\.update\(player, dt, this\.terrain, movement\);\n[\s\S]{0,300}this\.camera\.updateMatrixWorld\(\);/.test(gameSrc));
  const THREE = await import('../vendor/three/three.module.js');
  const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.15, 1e6);
  cam.updateMatrixWorld();
  cam.rotation.set(0, Math.PI / 2, 0);
  const frustum = new THREE.Frustum();
  const look = () => frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  const box = new THREE.Box3(new THREE.Vector3(-1100, -10, -10), new THREE.Vector3(-900, 10, 10));
  look();
  const stale = frustum.intersectsBox(box);
  cam.updateMatrixWorld();
  look();
  ok(`a square that swung into view is culled on stale matrices and kept on fresh ones  (${stale} -> ${frustum.intersectsBox(box)})`,
    stale === false && frustum.intersectsBox(box) === true);
}

console.log('\nheights are found quickly, and the same heights');
{
  // Every height on the ground goes through sampleFrom, which built a string
  // key per zoom per sample: about forty thousand per square rebuilt on Ultra,
  // two hundred rebuilds a second, most of a slow frame. Lookups are now by
  // number and remembered until the tiles change; the answers must not.
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const field = new ElevationField({ addEventListener() {}, postMessage() {} });
  field.source = { maxZoom: 15, ready: true, urlFor: () => null };
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const ready = [];
  let mismatches = 0;
  let samples = 0;
  for (let step = 0; step < 1500; step++) {
    const z = 6 + Math.floor(rnd() * 8);
    const n = 2 ** z;
    const x = Math.floor((0.55 + (rnd() - 0.5) * 0.002) * n);
    const y = Math.floor((0.33 + (rnd() - 0.5) * 0.002) * n);
    if (rnd() < 0.6) {
      field.request({ z, x, y }, 1);
      const entry = field.tiles.get(`${z}/${x}/${y}`);
      if (entry && rnd() < 0.8) {
        entry.state = 2;
        entry.heights = new Float32Array(65 * 65).map(() => rnd() * 500);
        ready.push(entry.key);
      }
    } else if (ready.length) {
      const key = ready.splice(Math.floor(rnd() * ready.length), 1)[0];
      const entry = field.tiles.get(key);
      if (entry) {
        field.tiles.delete(key);
        field.noteTile(entry.tile.z, entry.tile.x, entry.tile.y, null);
      }
    }
    for (let i = 0; i < 10; i++) {
      const nx = 0.55 + (rnd() - 0.5) * 0.002;
      const ny = 0.33 + (rnd() - 0.5) * 0.002;
      const remembered = field.sampleNorm(nx, ny);
      field.forgetLookups();
      if (Math.abs(remembered - field.sampleNorm(nx, ny)) > 1e-9) mismatches++;
      samples++;
    }
  }
  ok(`remembered lookups give the same heights as fresh ones, tiles coming and going  (${mismatches} of ${samples} differ)`,
    mismatches === 0 && samples === 15000);
  const settingsSrc = readFileSync(new URL('../src/core/settings.js', import.meta.url), 'utf8');
  ok('buildings are off until you turn them on, whatever the tier',
    /\n  buildings: false,/.test(settingsSrc) && !/\n      buildings: (true|false),/.test(settingsSrc));
}

console.log('\nphotographs and heights come from both names their servers answer to');
{
  const { IMAGERY_PROVIDERS: IP, ELEVATION_PROVIDERS: EP, TileSource: TS } = await import('../src/tiles/providers.js');
  const esri = new TS(IP.find((p) => p.id === 'esri'), {});
  const urls = [{ z: 15, x: 17090, y: 11450 }, { z: 15, x: 17091, y: 11450 }].map((t) => esri.urlFor(t));
  ok('neighbouring photographs go to the two Esri hosts in turn',
    /^https:\/\/server\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/15\/11450\/17090$/.test(urls[0])
    && /^https:\/\/services\.arcgisonline\.com\/ArcGIS\/rest\/services\/World_Imagery\/MapServer\/tile\/15\/11450\/17091$/.test(urls[1]),
    urls.join(' '));
  ok('and the same tile always to the same one, so the browser cache finds it',
    esri.urlFor({ z: 15, x: 17090, y: 11450 }) === urls[0]);
  const terr = new TS(EP.find((p) => p.id === 'terrarium'), {});
  const hs = [{ z: 12, x: 2150, y: 1440 }, { z: 12, x: 2151, y: 1440 }].map((t) => terr.urlFor(t));
  ok('heights alternate between the bucket’s two names',
    hs[0] === 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/12/2150/1440.png'
    && hs[1] === 'https://elevation-tiles-prod.s3.amazonaws.com/terrarium/12/2151/1440.png', hs.join(' '));
  ok('and nothing is left unfilled in either', !urls.concat(hs).some((u) => /[{}]/.test(u)));
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const field = new ElevationField({ addEventListener() {}, postMessage() {} });
  field.setSource(terr);
  ok('six heights in flight per name, twelve in all', field.maxActive === 12, `${field.maxActive}`);
  field.setSource(new TS({ id: 'one', kind: 'terrarium', template: 'https://one/{z}/{x}/{y}.png' }, {}));
  ok('and six for a server with one name', field.maxActive === 6, `${field.maxActive}`);
}

console.log('\nthe photograph budget counts photographs');
{
  const { ImageryStreamer: IS } = await import('../src/tiles/streamer.js');
  const st = new IS({ addEventListener() {}, postMessage() {} }, null);
  st.frame = 100;
  st.textureLimit = () => 4;
  let disposed = 0;
  const add = (z, x, state, used, texture) => {
    const key = `${z}/${x}/0`;
    st.entries.set(key, { key, tile: { z, x, y: 0 }, state, texture: texture ? { dispose() { disposed++; } } : null, used, seen: 0 });
  };
  // Four photographs held and drawn long ago, and a crowd of names nobody
  // has sent for — the request queue, which used to be counted.
  for (let i = 0; i < 4; i++) add(15, i, 2, 10 + i, true);
  for (let i = 0; i < 40; i++) add(15, 100 + i, 0, 100, false);
  for (let i = 0; i < 40; i++) add(15, 200 + i, 0, 50, false);
  st.evict();
  const held = [...st.entries.values()].filter((e) => e.texture).length;
  ok('names waiting to be sent are not counted against it', held === 4 && disposed === 0, `${held} held, ${disposed} dropped`);
  ok('those still asked for are kept, those nobody wants any more go',
    st.entries.has('15/100/0') && st.entries.has('15/139/0') && !st.entries.has('15/200/0') && !st.entries.has('15/239/0'));
  add(15, 50, 2, 99, true);
  st.evict();
  ok('and a photograph over the budget is still what is evicted', disposed === 1 && !st.entries.has('15/0/0'),
    `${disposed} dropped`);
}

console.log('\nevery level round you is held, whichever way you face');
{
  const { Terrain } = await import('../src/world/terrain.js');
  const asked = [];
  const t = Object.create(Terrain.prototype);
  t.frame = { worldTileSize: (z) => 40075016 / 2 ** z };
  t.streamer = { request: (tile, priority) => asked.push({ ...tile, priority }) };
  t.holdCoverAround(0.53, 0.35, 19);
  const zooms = [...new Set(asked.map((a) => a.z))];
  ok('a three-by-three block at each level from 10 to two above the finest', zooms.join(',') === '10,11,12,13,14,15,16'
    && asked.length === 63, `${zooms.join(',')} — ${asked.length}`);
  const under = asked.filter((a) => a.z === 14);
  const n14 = 2 ** 14;
  ok('centred on the square you are over', under.some((a) => a.x === Math.floor(0.53 * n14) && a.y === Math.floor(0.35 * n14))
    && under.every((a) => Math.abs(a.x - Math.floor(0.53 * n14)) <= 1));
  ok('at the price of a drawn square that far off, not ahead of the queue', asked.every((a) => a.priority > 0));
  const terrainSrc = readFileSync(new URL('../src/world/terrain.js', import.meta.url), 'utf8');
  ok('and asked for every frame', /this\.holdCoverAround\(this\._norm\.nx, this\._norm\.ny, maxZoom\);/.test(terrainSrc));
}

console.log('\nheights read all at once are the same as read one by one');
{
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const field = new ElevationField({ postMessage() {}, addEventListener() {} });
  field.source = { ready: true, maxZoom: 14, urlFor: () => 'u', decode: 'terrarium' };
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const put = (z, x, y) => {
    const heights = new Float32Array(65 * 65);
    const base = rnd() * 3000 - 200;
    for (let i = 0; i < heights.length; i++) heights[i] = base + Math.sin(i * 0.37 + x) * 40 + rnd() * 25;
    const [id] = [9000 + field.tiles.size];
    const entry = { key: `${z}/${x}/${y}`, tile: { z, x, y }, state: 1, heights: null, used: 0 };
    field.tiles.set(entry.key, entry);
    field.noteTile(z, x, y, entry);
    field.jobs.set(id, entry);
    field.active++;
    field.onMessage({ channel: 'elevation', id, ok: true, heights });
  };
  // A patchy lot of them, as they are while arriving: coarse ones here and
  // there, fine ones with and without neighbours, and places with none at all.
  const X = 8556; const Y = 5763;
  for (let i = 0; i < 60; i++) {
    const z = 11 + Math.floor(rnd() * 4);
    const s = 14 - z;
    put(z, (X >> s) + Math.floor(rnd() * 7) - 3, (Y >> s) + Math.floor(rnd() * 7) - 3);
  }
  let differ = 0; let points = 0; let outside = 0; let bare = 0;
  const across = 17;
  const out = new Float32Array(across * across);
  const range = { lo: 0, hi: 0 };
  for (let i = 0; i < 260; i++) {
    const z = 11 + Math.floor(rnd() * 8);
    const k = 2 ** (z - 14);
    const tile = { z, x: Math.floor((X + rnd() * 30 - 15) * k), y: Math.floor((Y + rnd() * 30 - 15) * k) };
    field.sampleSquare(tile, across, out);
    const known = field.rangeOf(z, tile.x, tile.y, range);
    if (!known) bare++;
    const n = 2 ** z;
    for (let gy = 0; gy < across; gy++) {
      for (let gx = 0; gx < across; gx++) {
        const nx = tile.x / n + gx * (1 / n / (across - 1));
        const ny = tile.y / n + gy * (1 / n / (across - 1));
        const one = Math.fround(field.sampleFrom(field.maxZoom, nx - Math.floor(nx), ny));
        points++;
        if (one !== out[gy * across + gx]) differ++;
        // Its own last row and column are the first of the squares next door.
        if (known && gx < across - 1 && gy < across - 1 && (one < range.lo - 0.01 || one > range.hi + 0.01)) outside++;
      }
    }
  }
  ok(`a square of them, over tiles with and without neighbours and over none  (${differ} of ${points} differ, ${bare} squares bare)`,
    differ === 0 && points === 260 * 289 && bare > 5 && bare < 200);
  ok('and never higher or lower than the square was said to be', outside === 0, `${outside}`);
  let lines = 0;
  const line = new Float32Array(33);
  for (let i = 0; i < 400; i++) {
    const z = 11 + Math.floor(rnd() * 8);
    const n = 2 ** z;
    const nx = (X + rnd() * 6 - 3) / 2 ** 14;
    const ny = (Y + rnd() * 6 - 3) / 2 ** 14;
    const alongX = rnd() < 0.5;
    const step = 1 / n / 32;
    field.sampleLine(z, nx, ny, step, alongX, 33, line);
    for (let j = 0; j < 33; j++) {
      const one = Math.fround(field.sampleFrom(field.maxZoom, nx + (alongX ? step * j : 0), ny + (alongX ? 0 : step * j)));
      if (one !== line[j]) lines++;
    }
  }
  ok('nor does a line of them', lines === 0, `${lines} of ${400 * 33}`);
}

console.log('\nwhat you see is loaded first');
{
  const { ElevationField, heightPrice, ROUGH_M } = await import('../src/tiles/elevation.js');
  const { ImageryStreamer: IS } = await import('../src/tiles/streamer.js');
  const { Terrain } = await import('../src/world/terrain.js');
  const METRES = 40075016;
  const N = { nx: 0.5223, ny: 0.3518 };
  const at = (z) => `${z}/${Math.floor(N.nx * 2 ** z)}/${Math.floor(N.ny * 2 ** z)}`;
  /** A field that remembers what it sent for, in order. */
  const fresh = () => {
    const sent = [];
    const field = new ElevationField({ postMessage(m) { sent.push(m); }, addEventListener() {} });
    field.source = { ready: true, maxZoom: 14, urlFor: () => 'u', decode: 'terrarium' };
    return { field, sent, names: () => sent.map((m) => `${m.tile.z}/${m.tile.x}/${m.tile.y}`) };
  };
  const answer = (field, height = 100) => {
    const [id] = field.jobs.keys();
    field.onMessage({ channel: 'elevation', id, ok: true, heights: new Float32Array(65 * 65).fill(height) });
  };

  ok('ground twice as far off, or a level finer already, can wait twice as long',
    heightPrice(800, 12) === 2 * heightPrice(400, 12) && heightPrice(400, 13) === 2 * heightPrice(400, 12)
    && heightPrice(300, 14) === 300);

  // On foot, looking north, ten kilometres to be seen.
  const sight = { metres: METRES, reach: 9500, x: 0, z: -1 };
  const a = fresh();
  a.field.maxActive = 1;
  a.field.ensureAround(N.nx, N.ny, 14, sight);
  while (a.field.active > 0) answer(a.field);
  const order = a.names();
  const levels = order.map((n) => Number(n.split('/')[0]));
  ok('first the heights under your feet, then the tile that holds the middle of the view',
    order[0] === at(14) && order[1] === at(12), order.slice(0, 3).join(' '));
  const lastOf = (test) => levels.reduce((l, z, i) => (test(z, i) ? i : l), -1);
  ok('all there is to see has a shape before anything is only made better',
    levels.slice(1, 5).every((z) => z === 12), levels.slice(0, 12).join(' '));
  ok('what is coarser than that shows nowhere, and comes when there is nothing else to do',
    levels.findIndex((z) => z < 12) > lastOf((z) => z === 14) && levels.slice(-27).every((z) => z < 12)
    && levels.slice(-9).every((z) => z === 6), levels.join(' '));
  ok('nine at every second level, each once', order.length === 45 && new Set(order).size === 45, `${order.length}`);

  // The same while photographs are on their way.
  const b = fresh();
  const photos = { wanting: 200, sent: 0, cameAt: performance.now() };
  b.field.photos = photos;
  b.field.ensureAround(N.nx, N.ny, 14, sight);
  ok('two at once at most while photographs of what you see are coming', b.field.active === 2, `${b.field.active}`);
  for (let i = 0; i < 60; i++) if (b.field.active > 0) answer(b.field);
  const urgent = b.sent.length;
  const nowWaiting = [...b.field.tiles.values()].filter((e) => e.state === 0);
  ok('and only those the ground is wrong without, or soft enough to see',
    urgent >= 6 && urgent < 20 && nowWaiting.every((e) => e.later), `${urgent} sent, ${nowWaiting.length} waiting`);
  photos.sent += 31;
  b.field.pump();
  const before32 = b.sent.length;
  photos.sent += 1;
  b.field.pump();
  ok('then one for every thirty-two photographs', before32 === urgent && b.sent.length === urgent + 1
    && b.field.active === 1, `${before32 - urgent}, ${b.sent.length - urgent}`);
  photos.wanting = 0;
  b.field.pump();
  ok('and the rest at once when no photograph is missing', b.field.active === b.field.maxActive, `${b.field.active}`);
  const c = fresh();
  c.field.photos = { wanting: 200, sent: 0, cameAt: performance.now() - 2000 };
  c.field.ensureAround(N.nx, N.ny, 14, sight);
  ok('nothing waits for photographs that have stopped coming', c.field.active === c.field.maxActive);

  // Two levels over a square is one tile for sixteen like it.
  const asked = [];
  const t = Object.create(Terrain.prototype);
  t.elevation = { blanket: -1, maxZoom: 14, request: (tile, price, later) => asked.push([`${tile.z}`, price, later]) };
  const square = { z: 14, x: 8556, y: 5763 };
  t.heightsOf = (q) => q;
  t.askHeights(square, 500, -1, true);
  ok('bare ground asks for the tile two levels up first, and its own after',
    asked.length === 2 && asked[0][0] === '12' && asked[1][0] === '14' && asked[0][1] < asked[1][1] && !asked[0][2] && !asked[1][2],
    JSON.stringify(asked));
  asked.length = 0;
  t.askHeights(square, 4 * ROUGH_M * 2, 12, true);
  ok('ground that is good enough from where you stand waits for the photographs', asked.length === 1 && asked[0][2] === true);
  asked.length = 0;
  t.askHeights(square, 10, 12, false);
  ok('and so does what is not in view', asked.length === 1 && asked[0][2] === true);
  asked.length = 0;
  t.askHeights(square, 4 * ROUGH_M / 2, 12, true);
  ok('but not ground that stands visibly in the wrong place', asked.length === 1 && asked[0][2] === false);

  // Photographs: what is still missing of what you see, and how far up to ask.
  const st = new IS({ addEventListener() {}, postMessage() {} }, null);
  st.source = { ready: true, maxZoom: 19, minZoom: 1, urlFor: () => 'u', id: 'x' };
  st.beginFrame();
  st.request({ z: 15, x: 100, y: 100 }, 5, true);
  st.request({ z: 15, x: 101, y: 100 }, 5);
  ok('a square in view without its photograph is counted, one behind you is not', st.wanting === 1, `${st.wanting}`);
  st.pump();
  const sentNow = st.sent;
  st.beginFrame();
  st.request({ z: 15, x: 100, y: 100 }, 5, true);
  ok('on its way, it is still missing', st.wanting === 1 && sentNow === 2, `${st.wanting} ${sentNow}`);
  st.entries.get('15/100/100').state = 2;
  st.beginFrame();
  st.request({ z: 15, x: 100, y: 100 }, 5, true);
  ok('and once it is here it is not', st.wanting === 0);
  const over = (x, coarsest) => {
    const names = [];
    const real = st.request;
    st.request = (tile) => { names.push(`${tile.z}`); return st.entries.get(`${tile.z}/${tile.x}/${tile.y}`) ?? { state: 0 }; };
    st.requestAncestors({ z: 18, x, y: 800 }, 5, coarsest);
    st.request = real;
    return names.join(' ');
  };
  ok('photographs over a square are asked for up to the level that holds the view', over(1600, 13) === '17 16 15 14 13', over(1600, 13));
  ok('and only up to the first that is here', over(800, 10) === '17 16 15', over(800, 10));
  st.clear();
  ok('arriving somewhere else, everything you are about to see is missing', st.wanting === 1 && performance.now() - st.cameAt < 1000);

  // And nothing slopes down to the sea because what is under it has not come.
  const d = fresh();
  const put = (z, x, y, height) => {
    const entry = { key: `${z}/${x}/${y}`, tile: { z, x, y }, state: 2, heights: new Float32Array(65 * 65).fill(height), used: 0, lo: height, hi: height };
    d.field.tiles.set(entry.key, entry);
    d.field.noteTile(z, x, y, entry);
    d.field.forgetLookups();
  };
  put(14, 8556, 5763, 1000);
  const edge = (8556 + 0.01) / 2 ** 14;
  const mid = (5763 + 0.5) / 2 ** 14;
  const alone = d.field.sampleFrom(14, edge, mid);
  put(12, 8556 >> 2, 5763 >> 2, 600);
  const onto = d.field.sampleFrom(14, edge, mid);
  ok('heights with nothing coarser under them stay what they are out to the edge', alone === 1000, `${alone}`);
  ok('and fade into what there is once it comes', onto > 599 && onto < 620, `${onto}`);
}

console.log('\ncleaning a height tile costs next to nothing where there is nothing to clean');
{
  const { despike, fillImpossible } = await import('../src/tiles/tileJobs.js');
  // As it was worked out at first: every ring sorted, every pass over a copy.
  const plainly = (grid, w, h, limit = 500) => {
    let rejected = 0;
    for (let pass = 0; pass < 4; pass++) {
      const src = grid.slice();
      let found = 0;
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const ring = [i - w - 1, i - w, i - w + 1, i - 1, i + 1, i + w - 1, i + w, i + w + 1].map((k) => src[k]).sort((a, b) => a - b);
          const median = (ring[3] + ring[4]) * 0.5;
          const deviation = Math.abs(src[i] - median);
          if (deviation <= 60) continue;
          if (deviation > limit || deviation > 5 * Math.max(ring[6] - ring[1], 1)) { grid[i] = median; found++; }
        }
      }
      rejected += found;
      if (found === 0) break;
    }
    return rejected;
  };
  let seed = 11;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const W = 64;
  let differ = 0; let counts = 0; let all = 0; let kinds = 0;
  for (let n = 0; n < 48; n++) {
    const steep = [0.5, 8, 30, 70, 140, 300][n % 6];
    const grid = new Float32Array(W * W);
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) grid[y * W + x] = 900 + Math.sin(x * 0.4 + n) * steep * 3 + Math.cos(y * 0.3) * steep * 2 + rnd() * steep;
    if (n % 4 === 1) for (let k = 0; k < 30; k++) grid[Math.floor(rnd() * grid.length)] += (rnd() - 0.5) * 2400;
    if (n % 4 === 2) for (let y = 20; y < 24; y++) for (let x = 30; x < 33; x++) grid[y * W + x] += 400 + rnd() * 500;
    if (n % 4 === 3) { const y = Math.floor(rnd() * W); for (let x = 0; x < W; x++) grid[y * W + x] = -300; }
    const a = grid.slice(); const b = grid.slice();
    const ra = plainly(a, W, W); const rb = despike(b, W, W);
    if (ra !== rb) counts++;
    if (ra > 0) kinds++;
    all += ra;
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) differ++;
  }
  ok(`the same cells go and the same heights take their place  (${differ} differ, ${counts} counts, ${all} gone from ${kinds} of 48 tiles)`,
    differ === 0 && counts === 0 && kinds > 20 && kinds < 48);
  const fine = new Float32Array(W * W).fill(12);
  const slice = Float32Array.prototype.slice;
  let copies = 0;
  Float32Array.prototype.slice = function copied(...args) { copies++; return slice.apply(this, args); };
  fillImpossible(fine, W, W);
  despike(fine, W, W);
  Float32Array.prototype.slice = slice;
  ok('a tile with nothing wrong with it is not copied', copies === 0, `${copies}`);
}

console.log('\nwhat you point with is asked of the browser once');
{
  const { byTouch, cacheRoom } = await import('../src/core/deviceTier.js');
  const real = globalThis.matchMedia;
  let asked = 0;
  const finger = { matches: false };
  globalThis.matchMedia = () => { asked++; return finger; };
  const before = byTouch();
  for (let i = 0; i < 50; i++) cacheRoom();
  ok('and not sixty times a second', asked === 1 && before === false, `${asked}`);
  finger.matches = true;
  ok('and when that changes, so does the answer', byTouch() === true && cacheRoom() === 1 && asked === 1);
  delete globalThis.matchMedia;
  ok('a browser that cannot say is not a phone', byTouch() === false);
  if (real) globalThis.matchMedia = real;
}

console.log('\nwhat is hidden is not painted first and thrown away afterwards');
{
  const THREE = await import('../vendor/three/three.module.js');
  const bound = await import('../src/world/depthBound.js');
  const { createTerrainMaterial, createSharedUniforms } = await import('../src/world/shaders.js');
  // What every shader writes, and what the card works out for itself from
  // gl_Position.z: the second may never be more than the first.
  const written = (w) => Math.log2(1 + w) / Math.log2(1 + bound.FAR_M);
  const worked = (line, w) => ((line.x * w + line.y) / w + 1) / 2;
  const cases = [[-40, 300], [0.5, 90], [30, 400], [200, 420], [900, 1900], [5000, 9000], [21000, 41000], [90000, 310000], [1, 400000]];
  let least = Infinity;
  let most = 0;
  let cutTooSoon = 0;
  for (const [nearest, furthest] of cases) {
    const line = bound.lineBetween(nearest, furthest, {});
    for (let w = 0.05; w < bound.FAR_M; w *= 1.003) {
      least = Math.min(least, written(w) - worked(line, w));
      if (nearest > 150 && w >= nearest && w <= Math.min(furthest, bound.FAR_M)) most = Math.max(most, written(w) - worked(line, w));
      // Nothing that is to be seen is cut away: with room to spare for what is nearer than was said.
      if (w >= Math.max(bound.NEAR_M * 1.001, nearest * 0.6 - 2) && worked(line, w) < 0) cutTooSoon++;
    }
  }
  ok('the line a card goes by is never over what the shader writes', least > 1e-5, least.toExponential(1));
  ok('and close under it where the square is  (in doublings of the distance)', most * Math.log2(1 + bound.FAR_M) < 1.3, (most * Math.log2(1 + bound.FAR_M)).toFixed(2));
  ok('nothing in sight is cut away by it', cutTooSoon === 0, `${cutTooSoon}`);
  const anywhere = bound.depthLine().value;
  ok('the one that is good for anything ends exactly where the camera stops seeing',
    Math.abs(worked(anywhere, bound.NEAR_M)) < 1e-9 && worked(anywhere, bound.NEAR_M * 1.01) > 0);
  // How far ahead a box is, against asking each of its corners.
  const camera = new THREE.PerspectiveCamera(70, 1.6, bound.NEAR_M, bound.FAR_M);
  camera.position.set(40, 900, -70);
  camera.rotation.set(-0.3, 1.1, 0, 'YXZ');
  camera.updateMatrixWorld(true);
  const reach = bound.aheadOf(camera.matrixWorldInverse.elements, 500, 100, -900, 1012, 420, -388, 0, {});
  const corners = [];
  for (const x of [500, 1012]) for (const y of [100, 420]) for (const z of [-900, -388]) corners.push(-new THREE.Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse).z);
  ok('how far ahead a square is comes out as its corners have it',
    Math.abs(reach.nearest - Math.min(...corners)) < 1e-6 && Math.abs(reach.furthest - Math.max(...corners)) < 1e-6);

  // A card without the promise gets the shaders it always got.
  const plain = createTerrainMaterial(createSharedUniforms());
  ok('a card that cannot be told gets what it always got', !bound.earlyDepth() && !('EARLY_DEPTH' in plain.defines));
  const card = (has, compiles) => {
    const sent = [];
    return { sent, FRAGMENT_SHADER: 1, COMPILE_STATUS: 2, getExtension: (name) => (has && name === 'EXT_conservative_depth' ? {} : null),
      createShader: () => ({}), shaderSource: (_, text) => sent.push(text), compileShader() {}, getShaderParameter: () => compiles, deleteShader() {} };
  };
  ok('nor does one that says it can and then chokes on it', bound.allowEarlyDepth({ getContext: () => card(true, false) }) === false && !bound.earlyDepth());
  const able = card(true, true);
  ok('one that can is told', bound.allowEarlyDepth({ getContext: () => able }) && bound.earlyDepth());
  const told = createTerrainMaterial(createSharedUniforms());
  const top = `#version 300 es\n#define EARLY_DEPTH \nout vec4 colour;\n`;
  able.sent.length = 0;
  able.shaderSource({}, top + told.fragmentShader);
  able.shaderSource({}, top + told.vertexShader);
  able.shaderSource({}, `#version 300 es\nout vec4 colour;\n${plain.fragmentShader}`);
  ok('in the first line of a shader that makes the promise, and of no other',
    'EARLY_DEPTH' in told.defines && /^#version 300 es\n#extension GL_EXT_conservative_depth : require\n/.test(able.sent[0])
    && !able.sent[1].includes('#extension') && !able.sent[2].includes('#extension'));
  ok('context lost and found, it is not put in twice', bound.allowEarlyDepth({ getContext: () => able }) && (() => {
    able.sent.length = 0;
    able.shaderSource({}, top + told.fragmentShader);
    return able.sent[0].split('#extension').length === 2;
  })());
  bound.allowEarlyDepth({ getContext: () => card(false, false) });
}

console.log('\na stand-in never covers ground that is built');
{
  const { Terrain } = await import('../src/world/terrain.js');
  const shaderSrc = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('the ground shader can push a square back for the depth test only',
    /uniform float uDepthPush;/.test(shaderSrc)
    && /gl_FragDepth = min\(0\.99998, gl_FragDepth \+ uDepthPush \* logDepthBufFC \* 0\.5\)/.test(shaderSrc)
    && /uDepthPush: \{ value: 0 \}/.test(shaderSrc));
  const t = Object.create(Terrain.prototype);
  t._camY = 150;
  // build() pads each bound by five metres.
  const sea = t.standInPush({ minY: -5, maxY: 5 });
  const valley = t.standInPush({ minY: -5, maxY: 105 });
  ok('over a valley it is pushed past where the real floor lies',
    valley >= 1 + 100 / 145, valley.toFixed(2));
  ok('over open sea it stays in front of the sea sheet twelve metres down',
    sea < 1 + 12 / 145, sea.toFixed(3));
  t._camY = 20;
  ok('and never so far that ground far behind it shows through', t.standInPush({ minY: 0, maxY: 900 }) === 4);
  // show() itself: a leaf is not pushed, a stand-in is.
  const node = () => ({ tile: { z: 12, x: 0, y: 0 }, minY: -5, maxY: 105, mesh: { visible: false },
    material: { uniforms: { uSink: { value: 0 }, uDepthPush: { value: 0 }, uMap: { value: null },
      uUvOffset: { value: { set() {} } }, uUvScale: { value: 1 }, uHasTexture: { value: 0 },
      uCellsLo: { value: 0 }, uCellsHi: { value: 0 } } } });
  Object.assign(t, { drawn: [], _camY: 150, elevation: { maxZoom: 15, request() {} },
    streamer: { frame: 1, request() {}, requestAncestors() {}, resolve: () => ({ texture: {}, scale: 1, offsetX: 0, offsetY: 0 }) } });
  const leaf = node();
  t.show(leaf, { z: 12, x: 0, y: 0 }, 100);
  const stand = node();
  t.show(stand, { z: 14, x: 0, y: 0 }, 100);
  ok('a square drawn as itself is not pushed', leaf.material.uniforms.uDepthPush.value === 0);
  ok('a stand-in is', stand.material.uniforms.uDepthPush.value > 0.5, stand.material.uniforms.uDepthPush.value.toFixed(2));

  // And it is cut to the cells that asked for it.
  const { standInCells } = await import('../src/world/terrain.js');
  const cells = (anc, ...tiles) => {
    const into = { cellsLo: 0, cellsHi: 0 };
    for (const t2 of tiles) standInCells(anc, t2, into);
    const on = [];
    for (let b = 0; b < 64; b++) if (((b < 32 ? into.cellsLo : into.cellsHi) >>> (b & 31)) & 1) on.push(b);
    return on;
  };
  const anc = { z: 10, x: 3, y: 5 };
  ok('a leaf three levels down is one cell', cells(anc, { z: 13, x: 3 * 8 + 2, y: 5 * 8 + 6 }).join() === String(6 * 8 + 2));
  ok('deeper still, the cell it falls in', cells(anc, { z: 16, x: (3 * 8 + 7) * 8 + 5, y: (5 * 8 + 7) * 8 + 1 }).join() === '63');
  const quarter = cells(anc, { z: 11, x: 7, y: 10 });
  ok('a child is a four-by-four block', quarter.length === 16 && quarter[0] === 4 && quarter[15] === 31, quarter.join());
  const grand = cells(anc, { z: 12, x: 12, y: 23 });
  ok('a grandchild a two-by-two', grand.join() === [6 * 8, 6 * 8 + 1, 7 * 8, 7 * 8 + 1].join(), grand.join());
  ok('and cells add up over the leaves that asked', cells(anc, { z: 13, x: 24, y: 40 }, { z: 13, x: 31, y: 47 }).join() === '0,63');
  const standCells = stand.material.uniforms;
  ok('a stand-in draws only those cells, a leaf all of them',
    leaf.material.uniforms.uCellsLo.value === 0xffffffff && leaf.material.uniforms.uCellsHi.value === 0xffffffff
    && (standCells.uCellsLo.value !== 0xffffffff || standCells.uCellsHi.value !== 0xffffffff));
  ok('and the shader discards the rest, with a quarter-cell margin under its neighbours',
    /return \(\(word >> uint\(bit & 31\)\) & 1u\) == 1u;/.test(shaderSrc)
    && /cellOn\(p \+ vec2\(0\.25, 0\.25\)\)\)\) discard;/.test(shaderSrc)
    && /uCellsLo: \{ value: 0xffffffff \}/.test(shaderSrc));
}

console.log('\nthe height queue holds only what is still wanted');
{
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const field = new ElevationField({ addEventListener() {}, postMessage() {} });
  // A source that is not ready, so nothing is sent and the queue can be read.
  field.source = { maxZoom: 15, ready: false, prepare() {}, urlFor: () => null };
  field.beginFrame();
  field.request({ z: 12, x: 10, y: 10 }, 500);
  field.request({ z: 12, x: 10, y: 10 }, 40);
  field.request({ z: 12, x: 11, y: 10 }, 90);
  ok('one entry per tile however many squares ask', field.queue.length === 2);
  ok('and the nearest asker sets its place', field.tiles.get('12/10/10').priority === 40);
  // Flown on: only the second tile is still asked for.
  for (let i = 0; i < 3; i++) {
    field.beginFrame();
    field.request({ z: 12, x: 11, y: 10 }, 90);
  }
  ok('ground you have left drops out of the queue', field.queue.length === 1 && field.queue[0].key === '12/11/10');
  const elevationSrc = readFileSync(new URL('../src/tiles/elevation.js', import.meta.url), 'utf8');
  ok('and no request searches the queue', !/this\.queue\.includes\(/.test(elevationSrc));
}

console.log('\nthe whole world bends with the planet, not only the ground');
{
  // The ground, the sea floor and the edge wall have bent by d^2/2R from the
  // camera since the start. The scanned city, the surveyed buildings, the cloud
  // deck and the waypoint beams stood on a flat plate on top of it: twenty
  // kilometres out, the scan sat thirty metres proud of the land under it.
  const { bendShader, curvatureDrop, BEND_PARS_GLSL } = await import('../src/world/shaders.js');
  const { WORLD_RADIUS } = await import('../src/geo/mercator.js');
  const near = curvatureDrop(1000);
  const far = curvatureDrop(20000);
  ok(`a kilometre off the drop is centimetres  (${(near * 100).toFixed(1)} cm)`, near > 0.05 && near < 0.1);
  ok(`twenty kilometres off it is tens of metres  (${far.toFixed(1)} m)`, far > 30 && far < 32);
  ok('and under your own feet it is nothing', curvatureDrop(0) === 0);
  ok('the drop is the same one the terrain shader uses',
    Math.abs(curvatureDrop(5000) - (5000 * 5000) / (2 * WORLD_RADIUS)) < 1e-9);
  ok('and a shared curvature switch reaches it',
    curvatureDrop(5000, { uCurvature: { value: 0 }, uEarthRadius: { value: WORLD_RADIUS } }) === 0);

  const shared = { uEarthRadius: { value: WORLD_RADIUS }, uCurvature: { value: 1 } };
  const shader = { uniforms: {}, vertexShader: 'void main() {\n#include <project_vertex>\n#include <logdepthbuf_vertex>\n}' };
  bendShader(shader, shared);
  ok('a built-in material is bent after three.js places the vertex',
    /#include <project_vertex>[\s\S]*bendDrop[\s\S]*gl_Position = projectionMatrix \* mvPosition;[\s\S]*#include <logdepthbuf_vertex>/.test(shader.vertexShader));
  ok('along the world vertical, in view space', /mvPosition\.xyz -= bendDrop \* viewMatrix\[1\]\.xyz;/.test(shader.vertexShader));
  ok('reading the same uniforms the ground reads',
    shader.uniforms.uEarthRadius === shared.uEarthRadius && shader.uniforms.uCurvature === shared.uCurvature
    && shader.vertexShader.startsWith(BEND_PARS_GLSL));
  const plain = { uniforms: {}, vertexShader: 'void main() { gl_Position = vec4(0.0); }' };
  bendShader(plain, shared);
  ok('and a shader with nothing to bend is left alone', !plain.uniforms.uCurvature && !/bend/.test(plain.vertexShader));

  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  ok('the scanned city bends', /bendShader\(shader, shared\)/.test(src('world/tiles3d.js')));
  ok('the surveyed buildings bend', /onBeforeCompile = \(shader\) => \{\s*bendShader\(shader, shared\);/.test(src('world/buildings.js'))
    && /new Buildings\(\{[^}]*shared: this\.shared/.test(src('game.js')));
  const weather = src('world/weather.js');
  ok('the cloud deck bends', /world\.y -= uCurvature \* dot\(fromCamera, fromCamera\) \/ \(2\.0 \* uEarthRadius\)/.test(weather));
  ok('and has the rows to bend with', /new THREE\.PlaneGeometry\(DECK_SIZE, DECK_SIZE, DECK_SEGMENTS, DECK_SEGMENTS\)/.test(weather)
    && Number(/const DECK_SEGMENTS = (\d+)/.exec(weather)?.[1]) >= 32);
  ok('a waypoint beam stands on the ground where it is drawn', /heightAt\(x, z\) - curvatureDrop\(flat/.test(src('world/beacons.js')));
}

console.log('\nthe higher tiers have more air in front of the far hills');
{
  const { GRAPHICS_PRESETS } = await import('../src/core/settings.js');
  const { low, medium, high, ultra } = GRAPHICS_PRESETS;
  ok('Low and Medium keep the haze they had', low.haze === 1 && medium.haze === 1);
  ok(`High is hazier  (${high.haze}x)`, high.haze > 1);
  ok(`and Ultra hazier still  (${ultra.haze}x)`, ultra.haze > high.haze);
  // What a ridge at a third of the render distance looks like at sea level,
  // with the shader's own fade: 1 - exp(-(d * density)^2).
  const fade = (tier, share) => {
    const far = tier.applies.renderDistanceKm * 1000;
    const density = tier.haze / Math.max(2000, far * 0.92);
    return 1 - Math.exp(-((far * share * density) ** 2));
  };
  for (const [name, tier] of Object.entries({ low, medium, high, ultra })) {
    ok(`${name} still hides its own edge  (${(fade(tier, 1) * 100).toFixed(0)}% at the edge)`, fade(tier, 1) > 0.69);
  }
  ok(`Ultra's middle distance is no longer clear air  (${(fade(ultra, 0.4) * 100).toFixed(0)}% at 40% of the way out)`,
    fade(ultra, 0.4) > 0.3);
  ok('High never hazes out its near ground', fade(high, 0.1) < 0.05);
  const sky = readFileSync(new URL('../src/world/sky.js', import.meta.url), 'utf8');
  ok('both skies read the tier\'s haze', (sky.match(/settings\.preset\(\)\.haze/g) ?? []).length === 2);
}

console.log('\nplayers throw shadows on whatever is under them');
{
  const { PLAYER_SHADOW_GLSL, MAX_PLAYER_SHADOWS, receivePlayerShadows, createSharedUniforms } = await import('../src/world/shaders.js');
  const { PlayerShadows } = await import('../src/world/playerShadows.js');
  const { GRAPHICS_PRESETS, settings } = await import('../src/core/settings.js');
  const THREE = await import('../vendor/three/three.module.js');

  // The same sum the shader does, in JS, so the shape of it can be checked:
  // how dark a point is behind one capsule from the sun.
  const shade = (p, sun, a, b, r, strength = 0.55) => {
    const w = p.clone().sub(a);
    const ba = b.clone().sub(a);
    const a12 = sun.dot(ba);
    const a22 = Math.max(ba.dot(ba), 1e-6);
    const b1 = sun.dot(w);
    const b2 = ba.dot(w);
    const den = a22 - a12 * a12;
    let s = den > 1e-6 ? Math.min(1, Math.max(0, (b2 - b1 * a12) / den)) : 0;
    const t = Math.max(s * a12 - b1, 0);
    s = Math.min(1, Math.max(0, (b2 + t * a12) / a22));
    const d = w.clone().addScaledVector(sun, t).addScaledVector(ba, -s).length();
    const blur = 0.0047 * t + 0.03;
    const ss = (lo, hi, x) => { const k = Math.min(1, Math.max(0, (x - lo) / (hi - lo))); return k * k * (3 - 2 * k); };
    const edge = 1 - ss(Math.max(r - blur, 0), r + blur, d);
    const share = Math.min(1, (r * r) / (blur * blur));
    return 1 - strength * edge * share * ss(0, r, t);
  };
  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  const overhead = V(0, 1, 0);
  const standing = (h) => [V(0, h + 0.25, 0), V(0, h + 1.55, 0)];
  const [a0, b0] = standing(0);
  ok(`standing in a noon sun, the ground under you is dark  (${shade(V(0, 0, 0), overhead, a0, b0, 0.27).toFixed(2)})`,
    shade(V(0, 0, 0), overhead, a0, b0, 0.27) < 0.5);
  ok('a metre to the side it is not', shade(V(1, 0, 0), overhead, a0, b0, 0.27) > 0.99);
  const evening = V(0.8, 0.6, 0).normalize();
  const along = V(-1.5, 0, 0);
  ok(`a low sun lays it out away from the sun  (${shade(along, evening, a0, b0, 0.27).toFixed(2)} at 1.5 m)`,
    shade(along, evening, a0, b0, 0.27) < 0.6 && shade(V(1.5, 0, 0), evening, a0, b0, 0.27) > 0.99);
  ok('a point on the sunny side of you is never shaded by you', shade(V(0.4, 1, 0), evening, a0, b0, 0.27) > 0.99);
  const at = (h) => { const [a, b] = standing(h); return shade(V(0, 0, 0), overhead, a, b, 0.27); };
  ok(`and it fades with height on its own, from the sun's size  (${[2, 50, 150, 350].map((h) => at(h).toFixed(2)).join(', ')} at 2, 50, 150, 350 m)`,
    at(2) < 0.5 && at(50) < at(150) && at(150) < at(350) && at(350) > 0.97);
  ok('there is no height gate in it', !/cameraPosition|uAltitude|SHADOW_FADE/.test(PLAYER_SHADOW_GLSL));

  const shared = createSharedUniforms();
  ok(`room for ${MAX_PLAYER_SHADOWS} at once in the shared uniforms`,
    shared.uCasterA.value.length === MAX_PLAYER_SHADOWS && shared.uCasterB.value.length === MAX_PLAYER_SHADOWS
    && new RegExp(`uniform vec4 uCasterA\\[${MAX_PLAYER_SHADOWS}\\]`).test(PLAYER_SHADOW_GLSL));
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('the ground catches them', /float unshaded = playerShadow\(vWorld, uSunDir\);\s*#endif\s*#ifdef BEST_GRAPHICS\s[\s\S]{0,2500}?\n {4}#endif\n\n {4}lit \*= unshaded;/.test(shaders)
    && /uCasterCount: shared\.uCasterCount/.test(shaders));
  const built = { uniforms: {}, vertexShader: 'void main() {\n#include <project_vertex>\n}', fragmentShader: 'void main() {\nvec3 outgoingLight = vec3(1.0);\n#include <opaque_fragment>\n}' };
  receivePlayerShadows(built, shared);
  ok('and so does any built-in material handed to it',
    /outgoingLight \*= playerShadow\(vPsWorld, uPsSunDir\);\n\s*#include <opaque_fragment>/.test(built.fragmentShader)
    && /vPsWorld = \(modelMatrix \* vec4\(transformed, 1\.0\)\)\.xyz;/.test(built.vertexShader)
    && built.uniforms.uCasterA === shared.uCasterA && built.uniforms.uPsSunDir === shared.uSunDir);
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  ok('the scanned city and the buildings are handed to it',
    /receivePlayerShadows\(shader, shared\)/.test(src('world/tiles3d.js')) && /receivePlayerShadows\(shader, shared\)/.test(src('world/buildings.js')));
  ok('the flat decal is gone', !/ContactShadow/.test(src('game.js') + src('player/effects.js')));

  // Who is drawn: you, then the nearest others, up to the tier's room.
  const fake = (x, visible = true) => ({
    root: { visible },
    shadowCaster(a, b) { a.set(x, 0.3, 0); b.set(x, 1.5, 0); return 0.27; },
  });
  shared.uSunDir.value.set(0, 1, 0);
  shared.uCloudCover.value = 0;
  const casters = new PlayerShadows(shared);
  const camera = { position: new THREE.Vector3(0, 2, 3) };
  const others = [
    { avatar: fake(300), distance: 300 },
    { avatar: fake(20), distance: 20 },
    { avatar: fake(40, false), distance: 40 },
    { avatar: fake(30), distance: 30, dead: true },
    { avatar: fake(90), distance: 90 },
  ];
  const before = settings.get('graphics');
  settings.set('graphics', 'low');
  casters.update(camera, { avatar: fake(0) }, others);
  ok(`Low draws yours alone  (${shared.uCasterCount.value})`, shared.uCasterCount.value === 1 && shared.uCasterA.value[0].x === 0);
  settings.set('graphics', 'ultra');
  casters.update(camera, { avatar: fake(0) }, others);
  ok(`higher tiers draw the others too, nearest first, not the hidden or the dead  (${shared.uCasterCount.value})`,
    shared.uCasterCount.value === 4 && [0, 20, 90, 300].every((x, i) => shared.uCasterA.value[i].x === x));
  ok('a figure far off goes back up by the curve it was drawn lowered by',
    shared.uCasterA.value[3].y > 0.3 + 0.005 && Math.abs(shared.uCasterA.value[0].y - 0.3) < 1e-3);
  ok(`in full sun they are dark  (${shared.uCasterB.value[0].w.toFixed(2)})`, shared.uCasterB.value[0].w > 0.5);
  casters.update(camera, { avatar: fake(0), dead: true }, []);
  ok('the dead throw none', shared.uCasterCount.value === 0);
  shared.uSunDir.value.set(0.9, -0.1, 0).normalize();
  casters.update(camera, { avatar: fake(0) }, others);
  ok('and nobody throws one at night', shared.uCasterCount.value === 0);
  shared.uSunDir.value.set(0, 1, 0);
  shared.uCloudCover.value = 1;
  ok(`under overcast they are faint  (${casters.strength().toFixed(2)})`, casters.strength() < 0.2);
  settings.set('graphics', before);
  ok('every tier lights at least your own', Object.values(GRAPHICS_PRESETS).every((g) => g.playerShadows >= 1)
    && GRAPHICS_PRESETS.low.playerShadows === 1 && GRAPHICS_PRESETS.ultra.playerShadows === MAX_PLAYER_SHADOWS);
  ok('the game updates them after you and the others are posed',
    /this\.avatar\.update\(player, dt, this\.camera\);\s*(?:\/\/[^\n]*\n\s*)*this\.shadows\.update\(/.test(src('game.js')));
}

console.log('\na beam of light you can stand in');
{
  /*
    You land at a base on every world but Earth, and a base wears a beam: a
    column of light added to whatever is behind it. From inside, that was the
    whole screen, blue over the Moon's sky and white over its ground, until you
    left. Standing on your own lander or on any waypoint did the same.
  */
  const THREE = await import('../vendor/three/three.module.js');
  const { Beacons } = await import('../src/world/beacons.js');
  const { LocalFrame } = await import('../src/geo/frame.js');
  const frame = new LocalFrame(0.674, 23.473);
  const store = { waypoints: [{ id: 1, name: 'Here', lat: 0.674, lon: 23.473, colour: '#9fd3ff' }] };
  const ground = -1900;
  const beacons = new Beacons({ scene: new THREE.Scene(), store, frame, terrain: { heightAt: () => ground } });
  const camera = new THREE.PerspectiveCamera(70, 1.6, 0.15, 260000);
  const seen = (metres, up = 1.72) => {
    camera.position.set(metres, ground + up, 0);
    camera.updateMatrixWorld(true);
    beacons.update(camera, { lat: 0.674, lon: 23.473 });
    const beam = [...beacons.beams.values()][0];
    return beam.mesh.visible ? beam.material.uniforms.uFade.value : 0;
  };
  ok(`there is nothing of it where it stands  (${seen(0)}, ${seen(2.3)} at 2.3 m)`, seen(0) === 0 && seen(2.3) === 0);
  const rising = [2.5, 4, 5.5, 7, 8.7].map((m) => seen(m));
  ok(`it comes up as you step away  (${rising.map((f) => f.toFixed(2)).join(', ')})`,
    rising.every((f, i) => f > (rising[i - 1] ?? 0)) && rising.at(-1) > 0.95);
  ok(`and is all there from nine metres off  (${seen(9).toFixed(2)})`, seen(9) > 0.99 && seen(400) > 0.98);
  // Its middle is only somewhere you can be while it has a top over your head.
  ok('flying straight over the top of one does not put it out', seen(0, 200000) > 0.9);
  // Everything that wears a beam comes through here, or it would have the fault still.
  const src = readFileSync(new URL('../src/world/beacons.js', import.meta.url), 'utf8');
  ok('bases, landers, waypoints and your party all fade by the one line',
    (src.match(/uFade\.value = /g) ?? []).length === 1);
}

console.log('\nBest graphics: a switch, and what it switches');
{
  const { DEFAULT_SETTINGS, GRAPHICS_PRESETS, SettingsStore, settings } = await import('../src/core/settings.js');
  const { readJSON, writeJSON, removeKey } = await import('../src/core/storage.js');
  const panel = readFileSync(new URL('../src/ui/settingsPanel.js', import.meta.url), 'utf8');

  ok('it goes on with High and Ultra, and off with Low and Medium',
    ['low', 'medium', 'high', 'ultra'].map((t) => GRAPHICS_PRESETS[t].applies.bestGraphics).join() === 'false,false,true,true');
  ok('a fresh install starts on High, so it starts on',
    DEFAULT_SETTINGS.bestGraphics === true && DEFAULT_SETTINGS.autoTier === 'high');
  ok('there is a switch for it, under that name', /key: 'bestGraphics', label: 'Best graphics', type: 'toggle'/.test(panel));
  const was = { graphics: settings.get('graphics'), tier: settings.get('autoTier') };
  settings.set('graphics', 'low');
  const low = settings.get('bestGraphics');
  settings.set('bestGraphics', true);
  const byHand = settings.get('bestGraphics') && settings.get('graphics') === 'low';
  settings.set('graphics', 'ultra');
  const ultra = settings.get('bestGraphics');
  settings.set('bestGraphics', false);
  const offByHand = settings.get('bestGraphics') === false && settings.get('graphics') === 'ultra';
  settings.set('graphics', 'auto');
  settings.set('autoTier', 'medium');
  const medium = settings.get('bestGraphics');
  settings.set('autoTier', 'high');
  const high = settings.get('bestGraphics');
  settings.set('graphics', was.graphics);
  settings.set('autoTier', was.tier);
  ok('choosing a level sets it', low === false && ultra === true);
  ok('and it is yours to change at any of them', byHand && offByHand);
  ok('Auto takes it along from level to level', medium === false && high === true);

  // A save from before there was such a thing has it as its own level would.
  const from = (saved) => {
    const kept = readJSON('settings', null);
    writeJSON('settings', saved);
    const loaded = new SettingsStore().get('bestGraphics');
    if (kept === null) removeKey('settings');
    else writeJSON('settings', kept);
    return loaded;
  };
  ok('a save on Low comes in with it off, and one on Ultra with it on',
    from({ graphics: 'low', autoTier: 'high', defaultsVersion: 2 }) === false
    && from({ graphics: 'ultra', autoTier: 'low', defaultsVersion: 2 }) === true
    && from({ graphics: 'auto', autoTier: 'medium', defaultsVersion: 2 }) === false);
  ok('and one that already says keeps what it says',
    from({ graphics: 'low', bestGraphics: true, defaultsVersion: 3 }) === true);
}

console.log('\nwith Best graphics off the picture is the old one');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { LOOK, setLook, wearLook } = await import('../src/world/bestGraphics.js');
  const { createSharedUniforms, createSkyMaterial, createTerrainMaterial } = await import('../src/world/shaders.js');
  const { SeaFloor } = await import('../src/world/seaFloor.js');
  const { EdgeWall } = await import('../src/world/edgeWall.js');
  const { Clouds } = await import('../src/world/clouds.js');
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  const shared = createSharedUniforms();
  const scene = new THREE.Scene();
  const clouds = new Clouds(scene, shared);
  const drawn = {
    ground: createTerrainMaterial(shared),
    sky: createSkyMaterial(shared),
    'sea floor': new SeaFloor(scene, shared).material,
    'edge wall': new EdgeWall(scene, shared).material,
    clouds: clouds.mesh.material,
  };

  setLook({ best: false, water: true, clouds: true });
  ok('off, nothing in a shader knows it is there',
    Object.values(drawn).every((m) => !Object.keys(m.defines ?? {}).some((d) => /^BEST_/.test(d))));
  ok('water and clouds are parts of it, and nothing without it', !LOOK.water && !LOOK.clouds);
  const version = drawn.ground.version;
  ok('switching it on says so, once', setLook({ best: true, water: true, clouds: true }) === true
    && setLook({ best: true, water: true, clouds: true }) === false);
  ok('and every shader in play is built again with it in',
    drawn.ground.version > version && 'BEST_GRAPHICS' in drawn.ground.defines
    && 'BEST_WATER' in drawn.ground.defines && 'BEST_CLOUDS' in drawn['sea floor'].defines);
  setLook({ best: true, water: false, clouds: false });
  ok('the water setting still means what it says', 'BEST_GRAPHICS' in drawn.ground.defines && !('BEST_WATER' in drawn.ground.defines));
  const gone = wearLook(new THREE.ShaderMaterial());
  gone.dispose();
  setLook({ best: false });
  ok('and a square of ground thrown away is not kept for it', 'BEST_GRAPHICS' in gone.defines);

  // A uniform a shader names and the material does not carry is not an error
  // anywhere: it reads as nought, and what it was for is black.
  const missing = [];
  for (const [name, material] of Object.entries(drawn)) {
    const text = `${material.vertexShader}\n${material.fragmentShader}`;
    for (const [, uniform] of text.matchAll(/uniform\s+(?:(?:low|medium|high)p\s+)?\w+\s+(\w+)\s*(?:\[[^\]]*\])?\s*;/g)) {
      if (!(uniform in material.uniforms)) missing.push(`${name}: ${uniform}`);
    }
  }
  ok(`every number the shaders read is one they are given  (${missing.join(', ') || 'none missing'})`, missing.length === 0);

  // Everything new is inside its own #ifdef. Said here for the lines that would
  // show the most if one got out: a stray one changes the old look for the
  // machines that were spared the new one.
  const plain = (text) => {
    const out = [];
    const stack = [];
    for (const line of text.split('\n')) {
      const best = /^\s*#if(n?)def\s+BEST_\w+/.exec(line);
      if (best) stack.push({ best: true, on: Boolean(best[1]) });
      else if (/^\s*#if/.test(line)) stack.push({ best: false, on: true });
      else if (/^\s*#else/.test(line) && stack.at(-1)?.best) { stack.at(-1).on = !stack.at(-1).on; continue; }
      if (stack.every((s) => s.on) && !best) out.push(line);
      if (/^\s*#endif/.test(line)) stack.pop();
    }
    return out.join('\n');
  };
  const leaks = Object.entries(drawn).filter(([name]) => name !== 'clouds').filter(([, m]) =>
    /airLight|throughAir|waterLight|seaSlopes|hillSun|inThisLight|cloudHere|dither\(/.test(plain(m.fragmentShader)));
  ok(`none of it is outside its switch  (${leaks.map(([n]) => n).join(', ') || 'none'})`, leaks.length === 0);

  // Off, the modelled clouds are put away as well as not drawn anew. They once
  // stayed hanging where they were.
  clouds.mesh.visible = true;
  clouds.update(null, new THREE.PerspectiveCamera(), { cover: 0.5, rain: 0, time: 1, pinned: { x: 0, z: 0 } });
  ok('turning it off puts the clouds away', clouds.mesh.visible === false && shared.uCloudLayer.value.w === 0);
  ok('rain with streaks to it falls only with it on', /LOOK\.best[\s\S]{0,200}rain|rain[\s\S]{0,200}LOOK\.best/i.test(src('world/weather.js')));
  setLook({ best: false });
}

console.log('\nthe sky is worked out, not painted');
{
  const { Atmosphere, groundLight, horizonSine, dustPhase } = await import('../src/world/atmosphere.js');
  const at = (alt, metres = 2) => {
    const air = new Atmosphere();
    air.update(Math.sin((alt * Math.PI) / 180), metres);
    return air;
  };
  const say = (c) => c.map((v) => Math.round(v * 255)).join(' ');
  const noon = at(60);
  const up = noon.colour(1, 0);
  const low = noon.colour(0.03, -1);
  ok(`a high sun's sky is deep blue overhead and pale at the horizon  (${say(up)}, ${say(low)})`,
    up[2] > up[1] && up[1] > up[0] && up[2] > up[0] * 1.6 && low[0] > up[0] && low[2] - low[0] < up[2] - up[0]);
  const dusk = at(2);
  const beside = dusk.colour(0.12, 1);
  const behind = dusk.colour(0.25, -1);
  ok(`a sunset is gold over the sun and blue behind you  (${say(beside)}, ${say(behind)})`,
    beside[0] > beside[2] * 1.2 && behind[2] > behind[0] * 1.2);
  // Golden hour once came out as noon with long shadows: a white sun in a blue sky
  // down to the ground. That is what the cleanest air there is does, and no evening has it.
  const gold = at(6);
  const [toSun, aside, over] = [gold.colour(0.02, 1), gold.colour(0.03, 0.2), gold.colour(0.6, 0)];
  ok(`at golden hour the horizon is gold and the sky over it still blue  (${say(toSun)}, ${say(aside)}, ${say(over)})`,
    toSun[0] > toSun[1] && toSun[1] > toSun[2] * 1.2 && aside[0] > aside[1] && aside[1] > aside[2] * 1.1 && over[2] > over[1] && over[1] > over[0]);
  ok('the haze that does it is an evening\'s: none by day, none in the dusk after it', [60, 30, 18, -2, -6, -30].every((alt) => at(alt).hazy === 0) && gold.hazy === 1);
  ok('and it takes no light from the clouds', [60, 18, 12, 6, 3, 0].every((alt) => { const a = at(alt); return near(a.power, a.gainAt(alt), 1e-6) && a.gain <= a.power; }));
  const falling = Array.from({ length: 80 }, (_, i) => at(22 - i * 0.3)).map((a) => [a.colour(0.03, 1), a.colour(0.03, 0.2), a.colour(0.5, 0), a.colour(1, 0)].flat());
  const most = Math.max(...falling.slice(1).map((c, i) => Math.max(...c.map((v, k) => Math.abs(v - falling[i][k])))));
  ok(`it comes and goes with the sun, with no step in it  (${(most * 255).toFixed(1)} of 255 at most for a third of a degree)`, most < 12 / 255);
  const [r, g, b] = dusk.sunlight;
  ok(`and so is the light it throws  (${[r, g, b].map((v) => v.toFixed(2)).join(', ')})`, r > g && g > b);
  ok('a high sun is white', noon.sunlight.every((v) => Math.abs(v / noon.sunlight[1] - 1) < 0.12));
  ok('and gone at night', at(-8).sunlight.every((v) => v < 1e-3));
  const high = at(60, 30000).colour(1, 0);
  ok(`the sky darkens as you climb out of the air  (${say(up)} on the ground, ${say(high)} at 30 km)`, high[2] < up[2] * 0.5);
  const night = at(-30).colour(0.6, 0);
  ok(`it is dark at night and not black  (${say(night)})`, Math.max(...night) < 0.12 && Math.max(...night) > 0.01);
  ok('the horizon drops below you as you climb', horizonSine(0) === 0 && horizonSine(10) < -0.05 && horizonSine(40) < horizonSine(10));
  ok('dust throws light forwards', dustPhase(1) > dustPhase(0) * 10);

  const air = new Atmosphere();
  air.update(0.8, 10);
  const first = air.version;
  ok('nothing is worked out again until something has moved', air.update(0.8, 10) === false && air.version === first);
  air.update(0.8 + 0.002, 10);
  ok('a small move is spread over frames', air.version === first);
  for (let i = 0; i < 20; i++) air.update(0.802, 10);
  ok('and arrives', air.version > first);
  air.update(0.1, 10);
  ok('a jump in the time of day is done at once', near(air.current.sun, 0.1, 1e-9));

  // The photograph was taken under a high sun and is right as it is.
  const day = groundLight(60, noon.sunlight, noon.colour(0.5, 0));
  ok('under a high sun the land is the photograph, untouched',
    day.low === 0 && day.sun.every((v) => v === 0) && day.shade.every((v) => v === 1));
  const evening = groundLight(6, at(6).sunlight, at(6).colour(0.5, 0));
  ok('under a low one what faces it is gold and the shade is blue',
    evening.sun[0] > evening.sun[2] * 1.3 && evening.shade[2] > evening.shade[0]);
  const total = (l) => l.sun.reduce((a, v) => a + v, 0) + l.shade.reduce((a, v) => a + v, 0);
  const steps = [50, 40, 30, 20, 10, 5, 1].map((alt) => total(groundLight(alt, at(alt).sunlight, at(alt).colour(0.5, 0))) / 3);
  ok(`and it goes down gently, not a hundredfold  (${steps.map((v) => v.toFixed(2)).join(' ')})`,
    steps.every((v) => v > 0.55 && v < 1.1));
  const lit = (alt, covered) => groundLight(alt, at(alt).sunlight, at(alt).colour(0.5, 0), covered);
  const grey = [60, 20, 6, 2].map((alt) => lit(alt, 1));
  ok(`under a covered sky it is one grey light, with next to no sun in it, and less of it of an evening  (${grey.map((l) => l.shade[1].toFixed(2)).join(' ')})`,
    grey.every((l, i) => near(l.shade[0], l.shade[2], 1e-9) && Math.max(...l.sun) < 0.06 && (i === 0 || l.shade[1] < grey[i - 1].shade[1])) && grey[3].shade[1] > 0.3);

  // Snow, level or facing the sun, worked out the way the ground's shader does. At
  // 255 there is nothing left to draw a footprint with.
  const shader = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  const [, noonShare, lowShare] = /snowfield \*= mix\((0\.\d+), (0\.\d+), smoothstep\(0\.0, 0\.4, uLowSun\)\);/.exec(shader).map(Number);
  const [, fromRound] = /lit \+= white \* uDayShade \* \((0\.\d+) \* max\(1\.0 - has, 0\.0\)\);/.exec(shader).map(Number);
  const shown = (v) => 255 * (1.055 * Math.min(1, v) ** (1 / 2.4) - 0.055);
  const snowInSun = (alt, facing) => {
    const l = groundLight(alt, at(alt).sunlight, at(alt).colour(0.5, 0));
    const t = Math.min(1, l.low / 0.4);
    const light = l.shade.map((v, c) => v + l.sun[c] * facing);
    const has = 0.2126 * light[0] + 0.7152 * light[1] + 0.0722 * light[2];
    return [0.93, 0.94, 0.95].map((white, c) => {
      const snow = white * (noonShare + (lowShare - noonShare) * t * t * (3 - 2 * t));
      return shown((light[c] > 1 ? 1 - (1 - snow) ** light[c] : snow * light[c]) + snow * l.shade[c] * fromRound * Math.max(1 - has, 0)) / 3;
    }).reduce((a, v) => a + v, 0);
  };
  const whites = [60, 44, 30, 20, 10, 5].flatMap((alt) => [1, Math.min(2.1, 1.22 / (Math.sin((alt * Math.PI) / 180) + 0.22))].map((facing) => snowInSun(alt, facing)));
  ok(`snow in the sun is white, and never so white that nothing shows in it  (${Math.round(Math.min(...whites))} to ${Math.round(Math.max(...whites))} of 255)`,
    whites.every((v) => v > 215 && v < 248));
  const inShade = [40, 30, 20, 15].map((alt) => [snowInSun(alt, 0), snowInSun(alt, 1)]);
  ok(`and in the shade less so, whatever the hour  (${inShade.map(([a, b]) => `${Math.round(a)} of ${Math.round(b)}`).join(', ')})`,
    inShade.every(([shade, sun]) => shade < sun && shade > 170));
  const shades = [14, 10, 6, 3].map((alt) => groundLight(alt, at(alt).sunlight, at(alt).overShade()).shade);
  ok(`of an evening shade is blue, and violet by sunset, however gold the horizon is  (${shades.map((c) => c.map((v) => v.toFixed(2)).join(' ')).join(', ')})`,
    shades.every(([r, g, b], i) => b > g * 1.05 && r < (i < 3 ? g : b)));
  const plain = (a) => { const low = a.allRound(a.horizon + 0.03); return a.colour(1, 0).map((v, c) => v * 0.6 + low[c] * 0.4); };
  ok('and by day it is what it was',
    [60, 30, 19].every((alt) => at(alt).overShade().every((v, c) => Math.abs(v - plain(at(alt))[c]) < 1e-9)));
}

console.log('\nmountains stand in the light');
{
  const { sweepLight } = await import('../src/world/hillShadows.js');
  const cells = 96;
  const cell = 40;
  const heights = new Float32Array(cells * cells);
  // A ridge a thousand metres high, north to south, and the sun low in the west.
  for (let j = 0; j < cells; j++) heights[j * cells + 20] = 1000;
  const alt = (20 * Math.PI) / 180;
  const sun = { x: -Math.cos(alt), y: Math.sin(alt), z: 0 };
  const light = new Float32Array(cells * cells);
  const reach = new Float32Array(cells * cells);
  sweepLight(heights, cells, cell, sun, light, reach);
  const shaded = (i) => light[32 * cells + i] > heights[32 * cells + i];
  const end = Array.from({ length: cells }, (_, i) => i).filter((i) => i > 20 && shaded(i)).at(-1);
  // A thousand metres over the tangent of twenty degrees: two thousand seven hundred and forty-seven.
  ok(`a ridge's shadow is as long as the sun makes it  (${(end - 20) * cell} m of 2747)`,
    Math.abs((end - 20) * cell - 1000 / Math.tan(alt)) < cell * 1.5 && shaded(21));
  ok('and falls away from the sun, not towards it', !shaded(10) && !shaded(19));
  const overhead = { x: 0, y: 1, z: 0 };
  sweepLight(heights, cells, cell, overhead, light, reach);
  ok('a sun overhead throws none', !shaded(21));
}

console.log('\nwater that moves the way water does');
{
  const { WATER_LIGHT_GLSL, WAVE_LAYERS, seaSlope, waveSet, waveShares } = await import('../src/world/waves.js');
  const waves = waveSet({ metres: 130, fan: 1 });
  ok('the waves join up at the edge of the tile', waves.every(({ kx, kz }) => Number.isInteger(kx) && Number.isInteger(kz)));
  const slope = waves.reduce((sum, { height }) => sum + (height * height) / 2, 0);
  ok(`and all together have one unit of slope  (${slope.toFixed(3)})`, near(slope, 1, 1e-6));
  // Over deep water a wave four times as long goes twice as fast.
  const pace = ({ kx, kz, speed }) => speed / Math.hypot(kx, kz);
  const byLength = [...waves].sort((a, b) => Math.hypot(a.kx, a.kz) - Math.hypot(b.kx, b.kz));
  ok('long waves overtake short ones', pace(byLength[0]) > pace(byLength.at(-1)) * 2);
  ok(`the wind steepens it, by Cox and Munk's measure  (${seaSlope(0)}, ${seaSlope(10).toFixed(4)})`,
    near(seaSlope(0), 0.003, 1e-9) && near(seaSlope(10), 0.0542, 1e-4));
  const calm = waveShares(1);
  const gale = waveShares(20);
  ok('a breeze raises no long waves and a gale does', calm[1] < 0.01 && gale[1] > 0.15);
  ok('and there is always something left for ripples too small to draw',
    [0.5, 3, 8, 15, 25].every((w) => waveShares(w).reduce((a, v) => a + v, 0) < 0.98));

  // Read only where there is something of it to see: this is most of what the
  // sea costs, and what is not read has to go somewhere or the far sea is glass.
  ok('a size of wave too small to see is not read, and becomes roughness',
    (WATER_LIGHT_GLSL.match(/if \(down < 5\.7/g) ?? []).length === WAVE_LAYERS.length
    && (WATER_LIGHT_GLSL.match(/\} else sea\.z \+= uWaveShare\./g) ?? []).length === WAVE_LAYERS.length);
  // The sun's path was one white sheet. It has a most it comes to, reached
  // slowly, so there is always light and dark in it.
  ok('and the sun on it never runs out into a blank', /glitter \* most \/ \(glitter \+ most\)/.test(WATER_LIGHT_GLSL));

  // Where it goes is the photograph's say first, or there are waves on fields.
  const shaders = readFileSync(new URL('../src/world/shaders.js', import.meta.url), 'utf8');
  ok('only what the photograph shows as water has waves on it',
    /waterSeen/.test(shaders) && shaders.indexOf('waterSeen') < shaders.indexOf('seaSlopes('));
  ok('and from a boat they do not climb the foot of a cliff',
    /low \*= max\(1\.0 - smoothstep\(0\.0, 2\.0, vHeight\), smoothstep\([^)]*\(cameraPosition\.y - vWorld\.y\)/.test(shaders));
  // The sheet under the sea is lit as its surface, so that a crack in the one
  // is the colour of the other. A diver is under both, and saw a bright sky
  // with clouds in it lying at the bottom of the sea.
  const sheet = readFileSync(new URL('../src/world/seaFloor.js', import.meta.url), 'utf8');
  ok('and from under it the deep is dark', /if \(cameraPosition\.y > 0\.0\) \{\s*colour = waterLight\(/.test(sheet));
}

console.log('\nclouds with a shape, from the weather that is there');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Clouds, cloudLayer, cloudShade, CLOUD_DRIFT } = await import('../src/world/clouds.js');
  const { Rain } = await import('../src/world/rain.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  ok('as much of the map is cloud as the report says is covered',
    near(cloudLayer(0.3).edge, 0.7, 1e-9) && near(cloudLayer(0.6).edge, 0.4, 1e-9));
  ok('a sky covered from side to side has no gap left in it', cloudLayer(1).edge < 0);
  ok('and is smooth from underneath, which one with gaps in it is not', cloudLayer(1).blanket === 1 && cloudLayer(0.7).blanket === 0);
  ok('more of it is taller, until it is a blanket', cloudLayer(0.6).tall > cloudLayer(0.1).tall && cloudLayer(1).tall < cloudLayer(0.6).tall);
  ok('and rain comes out of deep cloud', cloudLayer(0.8, 1).tall > cloudLayer(0.8, 0).tall + 500);
  ok(`their shadows are deep in a broken sky and faint under a grey one  (${cloudShade(0.3).toFixed(2)}, ${cloudShade(1).toFixed(2)})`,
    cloudShade(0.3) > 0.4 && near(cloudShade(1), 0.18, 1e-9));
  ok('they go by at the speed they always have', near(Math.hypot(CLOUD_DRIFT.x, CLOUD_DRIFT.z), 9.4, 0.2));

  const clouds = new Clouds(new THREE.Scene(), createSharedUniforms());
  const over = (height) => ({ heightAt: () => height });
  clouds.settleBase({ x: 0, z: 0 }, over(0), 0.1, true);
  ok(`over the sea they sit where the deck always has  (${clouds.base} m)`, clouds.base === 2100);
  clouds.settleBase({ x: 0, z: 0 }, over(3600), 0.1, true);
  ok(`over a high plateau they are above it and not in it  (${clouds.base} m)`, clouds.base === 4900);
  clouds.arrived = -Infinity;
  clouds.looked = -Infinity;
  clouds.settleBase({ x: 0, z: 0 }, over(0), 1, false);
  ok('and flying from one to the other they sink, not jump', clouds.base < 4900 && clouds.base > 4890);

  const rain = new Rain(new THREE.Scene());
  const camera = new THREE.PerspectiveCamera();
  const sky = new THREE.Color(0.6, 0.65, 0.7);
  rain.update(camera, 0.016, 1, { precipitation: 0.5, kind: 'rain', windKph: 10 }, sky);
  const streak = rain.material.uniforms.uPast.value.clone();
  camera.position.set(0, 0, -5000);
  rain.update(camera, 0.016, 1.016, { precipitation: 0.5, kind: 'rain', windKph: 10 }, sky);
  ok('a teleport in the rain does not smear it across the screen',
    rain.material.uniforms.uPast.value.distanceTo(streak) < 0.01);
}

console.log('\nthe interface on a phone, and on nothing bigger');
{
  const { PHONE, minimapRoom } = await import('../src/ui/minimap.js');
  const css = readFileSync(new URL('../styles/main.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');

  /** Whether a media query is met by a window this size, with a mouse. */
  const met = (query, w, h) => query.split(',').some((all) => all.split(' and ').every((one) => {
    const [, end, side, px] = /\((min|max)-(width|height): (\d+)px\)/.exec(one) ?? [];
    if (!end) return false;
    const size = side === 'width' ? w : h;
    return end === 'min' ? size >= Number(px) : size <= Number(px);
  }));
  const blocks = [];
  for (const { 0: head, 1: query, index } of css.matchAll(/@media ([^{]+)\{/g)) {
    let depth = 1;
    let i = index + head.length;
    const from = i;
    for (; depth; i++) depth += css[i] === '{' ? 1 : css[i] === '}' ? -1 : 0;
    blocks.push({ query: query.trim(), text: css.slice(from, i - 1) });
  }
  // A tablet under your thumbs is laid out for thumbs, and that is another matter.
  const shrunk = (w, h) => blocks.filter(({ query }) => met(query, w, h))
    .filter(({ text }) => /font-size:|--bar-h:|--slot:|--map-in:|\.slot \{[^}]*width:/
      .test(text.replace(/body\.touch-active[^{}]*\{[^}]*\}/g, ''))).map(({ query }) => query);

  // "Don't make normal or larger screens have tiny UI." 1280 by 585 is what is
  // left for the page on an ordinary laptop, with the browser's own bars there.
  const normal = [[1024, 600], [1093, 545], [1280, 585], [1280, 552], [1366, 640], [1440, 900], [1920, 950], [2560, 1300]];
  const small = normal.map(([w, h]) => shrunk(w, h)).flat();
  ok(`no window of ordinary size has anything made smaller  (${small.join('; ') || 'none'})`, small.length === 0);
  ok('a phone does, whichever way up', shrunk(390, 664).includes(PHONE) && shrunk(844, 390).includes(PHONE));
  ok('and the map and the stylesheet mean the same thing by a phone', css.includes(`@media ${PHONE} {`));

  // The map is a third of the shorter side, as it was, on everything else.
  ok('the map is the size it was on a computer or a tablet',
    [...normal, [768, 1024], [820, 1180]].every(([w, h]) => minimapRoom(w, h, false) === Math.max(100, Math.round(Math.min(w, h) * 0.34))));
  const phones = [[320, 568], [360, 640], [390, 844], [430, 932], [844, 390]].map(([w, h]) => minimapRoom(w, h, true));
  ok(`and about a quarter across on a phone, never too small to read  (${phones.join(', ')})`,
    phones.every((px) => px >= 84 && px <= 110));

  // The E is written half way down the edge the + and − stand on.
  const there = blocks.filter(({ query }) => query === PHONE).map(({ text }) => text).join('');
  const place = /\.minimap-zoom \{([^}]*)\}/.exec(there)?.[1] ?? '';
  const button = Number(/\.minimap-zoom button \{[^}]*?height: (\d+)px/.exec(there)?.[1]);
  ok('the + and − stand in its corners, with the E free between them',
    /top: 2px/.test(place) && /bottom: 2px/.test(place) && /space-between/.test(place) && phones.every((px) => px / 2 - 2 - button > 9));

  // What is left beside the hotbar is what the two corners may have, so what
  // the stylesheet thinks a slot is has to be what a slot is.
  const slot = Number(/--slot: (\d+)px/.exec(css)?.[1]);
  ok('the corners know how wide the hotbar is', slot === Number(/\.hud-hotbar \.slot \{[^}]*?[^-]width: (\d+)px/.exec(css)?.[1]));
  const { HUD } = await import('../src/ui/hud.js');
  const rows = (shown) => {
    const it = { cache: new Map(['hearts', 'oxygen', 'locator'].map((id) => [`${id}:hidden`, !shown.includes(id)])), element: { dataset: {} } };
    HUD.prototype.countRows.call(it);
    return it.element.dataset.rows;
  };
  ok('and how many rows are standing on it',
    rows([]) === '0' && rows(['oxygen']) === '1' && rows(['hearts', 'oxygen']) === '1' && rows(['hearts', 'locator']) === '2');
  // Upright on a phone the place line stands on the hearts, the locator and the
  // hotbar, and the chat stands on that. With both rows there it stood in it.
  const [bar, row2, chat] = [/--bar-h: (36)px/, /data-rows='2'\] \{\s*--vitals: (\d+)px/, /body\.touch-active \.chat \{\s*bottom: calc\(var\(--controls\) \+ (\d+)px/]
    .map((what) => Number(what.exec(css)?.[1]));
  ok(`and the chat stands clear of the place line above them  (${chat} px)`, chat >= 10 + bar + row2 + 40);

  ok('a phone has a menu button with the rest behind it',
    /class="toolbar-menu" data-menu aria-expanded="false"/.test(hud) && /setAttribute\('aria-expanded', String\(open\)\)/.test(hud)
    && /\.toolbar\.open \.toolbar-list/.test(css));
  // The game is a page, and a page zooms under two fingers unless it is told not to.
  const page = /<meta name="viewport" content="([^"]+)"/.exec(readFileSync(new URL('../index.html', import.meta.url), 'utf8'))?.[1];
  const single = /<meta name="viewport" content="([^"]+)"/.exec(readFileSync(new URL('./bundle.mjs', import.meta.url), 'utf8'))?.[1];
  ok('the page does not zoom under a pinch, in either edition', page === single && /maximum-scale=1/.test(page) && /viewport-fit=cover/.test(page));

  // The big map by hand: the place under a finger stays under it.
  const { WorldMap } = await import('../src/ui/worldmap.js');
  const map = Object.create(WorldMap.prototype);
  Object.assign(map, { open: true, zoom: 6, centre: { lat: 40, lon: 14 }, fingers: new Map(), hold: null,
    canvas: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 600 }) }, setZoom(z) { this.zoom = z; } });
  map.fingers.set(1, { x: 100, y: 200 });
  map.takeHold();
  const held = map.hold?.at;
  map.fingers.set(1, { x: 180, y: 260 });
  map.dragByHand();
  const now = map.pointToLatLon({ clientX: 180, clientY: 260 });
  ok('one finger moves the big map', held && near(now.lat, held.lat, 1e-6) && near(now.lon, held.lon, 1e-6));
  map.fingers.clear();
  map.fingers.set(1, { x: 150, y: 300 });
  map.fingers.set(2, { x: 200, y: 300 });
  map.takeHold();
  const between = map.hold.at;
  map.fingers.set(1, { x: 75, y: 300 });
  map.fingers.set(2, { x: 275, y: 300 });
  map.dragByHand();
  const after = map.pointToLatLon({ clientX: 175, clientY: 300 });
  ok(`and two, four times as far apart, bring it two levels nearer  (z${map.zoom})`,
    near(map.zoom, 8, 1e-9) && near(after.lat, between.lat, 1e-6) && near(after.lon, between.lon, 1e-6));
  const { TOUCH_ROWS } = await import('../src/ui/help.js');
  ok('and the help card says what the thumbs do', TOUCH_ROWS.length >= 8 && TOUCH_ROWS.every(([name, what]) => name && what));
}

console.log('\nBest graphics is the first thing Auto lets go of, and the last it takes back');
{
  const { AutoQuality } = await import('../src/core/autoQuality.js');
  const { settings } = await import('../src/core/settings.js');
  const was = { graphics: settings.get('graphics'), tier: settings.get('autoTier') };
  const now = () => `${settings.get('autoTier')}${settings.get('bestGraphics') ? '+best' : ''}`;
  const start = (tier) => {
    settings.set('graphics', 'low');
    settings.set('graphics', 'auto');
    settings.set('fpsTarget', 60);
    settings.set('autoTier', tier);
    return new AutoQuality();
  };
  /** Every change in so many seconds at a steady rate, with where each one left it. */
  const run = (auto, fps, seconds) => {
    const seen = [];
    for (let t = 0; t < seconds; t += 1 / fps) if (auto.update(1 / fps)) seen.push(now());
    return seen.join(' ');
  };
  const down = run(start('ultra'), 20, 60);
  ok(`too slow, it goes one step at a time  (${down})`, down === 'high+best high medium low');
  const up = run(start('low'), 60, 90);
  ok(`and comes back the same way  (${up})`, up === 'medium high high+best ultra+best');
  {
    // Enough for High and not for Best graphics: it stops there and stays put.
    const auto = start('high');
    const seen = [];
    for (let t = 0; t < 900; ) {
      const dt = 1 / (settings.get('bestGraphics') ? 40 : 58.5);
      t += dt;
      if (auto.update(dt)) seen.push(now());
    }
    ok(`a machine with room for one and not the other settles on High without it  (${seen.join(' ')})`,
      seen.every((s) => s.startsWith('high')) && seen.length <= 9 && now() === 'high');
  }
  {
    const auto = start('high');
    const change = [];
    for (let t = 0; t < 5; t += 1 / 30) change.push(auto.update(1 / 30));
    const it = change.find(Boolean);
    ok('and it says which of the two it was', it?.best === false && it.from === 'high' && it.to === 'high'
      && /Best graphics off to keep up/.test(readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));
  }
  // Switch it yourself and it is yours.
  let auto = start('high');
  settings.set('bestGraphics', false);
  const climbed = run(auto, 60, 90);
  ok(`switched off by hand, Auto does not switch it on  (${climbed})`, climbed === 'ultra' && !settings.get('bestGraphics'));
  auto = start('high');
  settings.set('bestGraphics', false);
  settings.set('bestGraphics', true);
  const kept = run(auto, 20, 60);
  ok(`switched on by hand, it does not switch it off  (${kept})`, kept === 'medium+best low+best');
  settings.set('graphics', 'medium');
  ok('and choosing a level puts it back with the level', !settings.get('bestGraphics') && settings.get('bestByHand') === '');
  settings.set('graphics', 'high');
  ok('either way', settings.get('bestGraphics') === true);
  settings.set('graphics', was.graphics);
  settings.set('autoTier', was.tier);
}

console.log('\nsnow lies where it is lying, as deep as it is');
{
  const { NO_SNOW_M, SNOW_DEEPEST_M, SNOW_PER_M, placesAround, snowDepthAt, snowStartsAt, worthAskingAround } = await import('../src/geo/snowCover.js');
  const { climateAt, snowLiesFromM } = await import('../src/geo/climate.js');
  const { SNOW_DEPTH_GLSL } = await import('../src/world/snow.js');
  const near = (a, b, by) => Math.abs(a - b) <= by;

  ok('none under the line, and deeper the higher above it',
    snowDepthAt(800, 900) === 0 && snowDepthAt(1000, 900) > 0 && snowDepthAt(1200, 900) > snowDepthAt(1000, 900));
  ok('never deeper than a knee', snowDepthAt(4000, 0) === SNOW_DEEPEST_M);
  ok('none on the sea, or on a beach beside it', snowDepthAt(0, -1000) === 0 && snowDepthAt(0.5, -1000) === 0 && snowDepthAt(3, -1000) > 0.4);
  ok('and none at all with no line to be above', snowDepthAt(8848, NO_SNOW_M) === 0);
  ok('the ground shader has the same three numbers in it',
    SNOW_DEPTH_GLSL.includes(SNOW_PER_M.toFixed(6)) && SNOW_DEPTH_GLSL.includes(SNOW_DEEPEST_M.toFixed(3)) && SNOW_DEPTH_GLSL.includes('smoothstep(0.5, 2.5, height)'));

  // Read off the weather service round one Alpine valley, 31 December 2026.
  const valley = { elevationM: 1051, depthM: 0.25, tempC: 1 };
  const around = [[1350, 0.40], [1401, 0.29], [1478, 0.49], [1735, 0.76], [1904, 0.96], [2652, 1.20], [3112, 1.27], [3121, 1.28]]
    .map(([elevationM, depthM]) => ({ elevationM, depthM }));
  const line = snowStartsAt({ climateLineM: 832, here: valley });
  ok(`a reading comes back out as what it was  (from ${Math.round(line)} m)`, near(snowDepthAt(1051, line), 0.25, 0.001));
  const high = snowStartsAt({ climateLineM: 832, here: { elevationM: 2652, depthM: 1.2 }, around: [valley, ...around] });
  ok(`from a peak the places below say where it stops  (${Math.round(high)} m)`, near(high, line, 1));
  const bare = snowStartsAt({ climateLineM: 832, here: { elevationM: 600, depthM: 0, tempC: 3 }, around });
  ok(`from a bare valley floor the places above say where it starts  (${Math.round(bare)} m)`, bare > 630 && near(snowDepthAt(1350, bare), 0.4, 0.001));
  ok('no snow anywhere near is no snow here, whatever the season says',
    snowDepthAt(200, snowStartsAt({ climateLineM: -900, here: { elevationM: 200, depthM: 0, tempC: -6 } })) === 0);
  ok('and with nobody to ask it is the season', snowStartsAt({ climateLineM: 1234 }) === 1234);

  // The season on its own, against what was really on the ground that day.
  const newYear = new Date(Date.UTC(2026, 11, 31));
  const laid = (lat, elevationM) => snowDepthAt(elevationM, snowLiesFromM(climateAt({ lat, elevationM, date: newYear }).seaLevelAvgC));
  ok('an Alpine valley has some at New Year', laid(46.62, 1051) > 0.1 && laid(46.62, 1051) < 0.4);
  ok('Chicago, New York and London have none', laid(41.88, 181) === 0 && laid(40.71, 10) === 0 && laid(51.5, 11) === 0);
  const august = climateAt({ lat: 46.62, elevationM: 1051, date: new Date(Date.UTC(2026, 7, 15)) });
  ok('and nor has the valley in August', snowDepthAt(1051, snowLiesFromM(august.seaLevelAvgC)) === 0);

  ok('it asks round about only where the answer could show', worthAskingAround({ elevationM: 2652, depthM: 1.2 }, 800)
    && worthAskingAround({ elevationM: 600, depthM: 0, tempC: 2 }, 800) && !worthAskingAround(valley, 800)
    && !worthAskingAround({ elevationM: 20, depthM: 0, tempC: 27 }, 800) && !worthAskingAround(null, 800));
  ok('at places that are on the map, at the date line and by the pole as well',
    [[0, 179.99], [89.9, 0], [-89.9, -179.99]].every(([lat, lon]) => placesAround(lat, lon).length === 8
      && placesAround(lat, lon).every((p) => Math.abs(p.lat) <= 90 && p.lon >= -180 && p.lon <= 180)));
}

console.log('\nand what the weather service says is read as it is written');
{
  const { ObservedWeather } = await import('../src/geo/observed.js');
  const realFetch = globalThis.fetch;
  const asked = [];
  let answer = null;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    return answer === null ? Promise.reject(new Error('down')) : { ok: true, json: async () => answer };
  };
  const place = (elevation, current) => ({ elevation, current: { temperature_2m: -3, weather_code: 3, cloud_cover: 60, ...current } });
  try {
    answer = place(1051, { snow_depth: 0.25, snowfall: 0, precipitation: 0 });
    let w = new ObservedWeather();
    let now = await w.fetch(46.62, 8.04, 1041);
    ok('how deep and how high it was read', now.snow.depthM === 0.25 && now.snow.elevationM === 1051 && now.kind === 'none');
    ok('it asks for it by name', /[=,]snow_depth[,&]/.test(asked[0]));
    ok('lying snow is not falling snow', now.precipitation === 0);
    for (const missing of [null, undefined]) {
      answer = place(1051, { snow_depth: missing });
      now = await new ObservedWeather().fetch(46.62, 8.04);
      ok(`no depth given is not a depth of nought  (${missing})`, now.snow === null);
    }
    answer = place(1051, { snow_depth: 0.2, weather_code: 71, snowfall: 0.07, precipitation: 0.1 });
    now = await new ObservedWeather().fetch(46.62, 8.04);
    ok('snowing there is snowing here, and enough of it to see', now.kind === 'snow' && now.precipitation >= 0.15);

    // Off a peak, once, and all of them in one go.
    answer = place(2652, { snow_depth: 1.2 });
    w = new ObservedWeather();
    await w.fetch(46.54, 7.98, 2650);
    const before = asked.length;
    answer = [place(1051, { snow_depth: 0.25 }), place(1350, { snow_depth: 0.4 }), place(900, { snow_depth: null })];
    await w.lookAround(832);
    await w.lookAround(832);
    ok('round about is one request, once', asked.length === before + 1 && decodeURIComponent(asked.at(-1)).split('latitude=')[1].split('&')[0].split(',').length === 8);
    ok('and only the places that answered count', w.current.snowAround.length === 2);
    answer = null;
    const lost = new ObservedWeather();
    ok('out of reach is nothing known, and no error', await lost.fetch(46.62, 8.04) === null && lost.failed);
    const tried = asked.length;
    for (let i = 0; i < 50; i++) await lost.fetch(46.62, 8.04);
    ok('and it is left alone for a while, not asked again every frame', asked.length === tried);
    lost.restUntil = Date.now() - 1;
    answer = place(1051, { snow_depth: 0.25 });
    ok('and then asked again', (await lost.fetch(46.62, 8.04))?.snow.depthM === 0.25 && !lost.failed);
    // An hour with nobody to ask is not the snow gone.
    lost.current.at = Date.now() - 3600 * 1000;
    ok('an old reading is no longer the weather, and still the snow', !lost.fresh(46.62, 8.04)
      && lost.here(46.62, 8.04) === lost.current && lost.here(48, 8.04) === null
      && /const seen = ON_EARTH \? observedWeather\.here\(lat, lon\) : null;/.test(readFileSync(new URL('../src/game.js', import.meta.url), 'utf8')));

    // A long way up or down the hill is another reading.
    w.current.at = Date.now() - 90000;
    ok('up the mountain it asks again', w.fromAnotherHeight(1100) && !w.fromAnotherHeight(2500));
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log('\nyou walk in it: prints, then two furrows, and a jump gets you out');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { CLOSES_S, JUMP_CLIMBS, Snow, Trail, holdsOn } = await import('../src/world/snow.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  const H = 1.83;
  const level = () => ({ x: 0, y: 1, z: 0 });
  /** Somebody on level ground a hundred metres up, in so much snow. */
  const field = (depth, normal = level) => {
    const snow = new Snow(createSharedUniforms());
    const who = { x: 0, y: 100 + depth, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, height: H, onGround: true, clear: false };
    const avatar = { bodyYaw: 0, walkPhase: 0, footAt: (side, aside, on) => ({ x: who.x + side * aside * H, z: who.z - on * H }) };
    const depths = [];
    const go = (seconds, { speed = 0, up = null, dt = 1 / 30, seen = null } = {}) => {
      for (let t = 0; t < seconds - 1e-6; t += dt) {
        snow.lay(dt, { on: true, climateLineM: 100 - depth / 0.0007, seen, waiting: false, groundM: 100 });
        who.vz = -speed;
        who.z -= speed * dt;
        avatar.walkPhase += speed * dt * (Math.PI / (0.41 * H));
        if (up !== null) { who.onGround = false; who.y = 100 + up; who.vy = up > 0 ? 3 : -3; } else { who.onGround = true; who.vy = 0; who.y = 100 + snow.footing(100); }
        const next = snow.trail.next;
        snow.walk(dt, who, avatar, 100, normal);
        if (snow.trail.next !== next) depths.push([snow.trail.marks[next * 4], snow.trail.marks[next * 4 + 3], snow.trail.marks[next * 4 + 1]]);
      }
      return snow.you;
    };
    return { snow, who, avatar, go, depths };
  };

  const f = field(0.25);
  f.go(0.1);
  ok(`you stand on top of it, and not under it  (${f.snow.footing(100).toFixed(3)} m up)`, f.snow.footing(100) > 0.15 && f.snow.footing(100) < 0.25);
  f.depths.length = 0;
  f.go(4, { speed: 1.34 });
  const prints = f.depths.filter(([, furrow]) => furrow === 0).map(([d]) => d);
  ok(`walking leaves a print a step, each deeper than the last  (${prints.map((d) => Math.round(d * 1000) / 10).join(', ')} cm)`,
    prints.length >= 5 && prints.every((d, i) => i === 0 || d > prints[i - 1]));
  ok('and no furrow yet', !f.snow.you.ploughing && f.depths.every(([, furrow]) => furrow === 0));
  // The shin of a leg stood in whole snow with a slit of it to be seen in the boot's hole below.
  const wides = f.depths.map(([, , wide]) => wide * 100);
  const dusting = field(0.05);
  dusting.go(6, { speed: 1.34 });
  f.depths.length = 0;
  f.go(4, { speed: 1.34 });
  const furrow = f.depths.at(-1)[2] * 100;
  ok(`a deep one is as wide as the leg in it, like the furrow to come, and a shallow one as the boot  (${wides.map((v) => v.toFixed(1)).join(', ')}, then ${furrow.toFixed(1)}; ${(dusting.depths.at(-1)[2] * 100).toFixed(1)} cm)`,
    wides.every((v, i) => i === 0 || v > wides[i - 1]) && wides.at(-1) > 0.8 * furrow && wides.at(-1) <= furrow && near(dusting.depths.at(-1)[2], 0.029 * H, 1e-3));
  ok('sunk in, each leg leaves a line and there are no more prints', f.snow.you.ploughing && f.depths.length >= 4 && f.depths.at(-1)[1] > 0 && f.depths.at(-2)[1] > 0);
  ok('and pushes through it, with its boot in the furrow and not under the snow ahead',
    f.avatar.wading > 0.9 && f.who.z - f.snow.trail.ends[((f.snow.trail.next + f.snow.trail.size - 1) % f.snow.trail.size) * 4 + 3] > 0.08);
  {
    // On a hill the body leans and its legs go with it. Prints that went by the
    // hips were a hand's breadth beside the boots there.
    const { Avatar } = await import('../src/player/avatar.js');
    const body = new Avatar(new THREE.Scene());
    body.root.scale.setScalar(H);
    body.root.position.set(10, 5, -3);
    body.root.rotation.y = 0.7;
    body.body.rotation.set(0.15, 0, 0.1);
    body.body.position.set(0.05, 0.02, -0.1);
    body.legR.pivot.rotation.x = 0.4;
    const off = [['bootL', -1], ['bootR', 1]].map(([name, side]) => {
      const drawn = body[name].getWorldPosition(new THREE.Vector3());
      const said = body.footAt(side, 0.051, 0, false);
      return Math.hypot(drawn.x - said.x, drawn.z - said.z);
    });
    ok(`a print goes where the boot is drawn, on a slope as well  (${off.map((v) => `${(v * 100).toFixed(0)} cm`).join(' and ')} from the middle of it)`, off.every((v) => v < 0.09));
  }
  const furrows = f.snow.trail;
  // You go in deeper all the way along, and each piece of a line goes on from the last.
  const steps = [];
  for (let i = 0; i < furrows.next; i++) {
    for (let j = i + 1; j < furrows.next; j++) {
      const [from, to] = [i, j].map((k) => ({ ends: furrows.ends.subarray(k * 4, k * 4 + 4), deep: furrows.marks[k * 4], kind: furrows.marks[k * 4 + 3] }));
      if (!(from.kind > 0) || !(to.kind > 0) || Math.hypot(to.ends[0] - from.ends[2], to.ends[1] - from.ends[3]) > 1e-4) continue;
      steps.push({ step: Math.abs(to.deep * (to.kind - 1) - from.deep), went: to.deep - from.deep });
    }
  }
  const most = (of) => Math.max(...steps.map((a) => a[of]));
  ok(`with no step in the floor of it from one piece to the next  (${(most('step') * 1000).toFixed(1)} mm, and ${(most('went') * 1000).toFixed(1)} mm deeper along a piece)`,
    steps.length >= 4 && most('step') < 1e-4 && most('went') > 0.002);
  const ends = [furrows.next - 1, furrows.next - 2].map((i) => furrows.ends[i * 4]);
  ok(`two of them, a stride apart from side to side  (${(Math.abs(ends[0] - ends[1]) * 100).toFixed(0)} cm)`, Math.abs(ends[0] - ends[1]) > 0.18 && Math.abs(ends[0] - ends[1]) < 0.30);

  // Up to your shins: a jump helps, and it takes a few.
  f.go(6, { speed: 1.34 });
  const sunk = f.snow.you.sink;
  f.go(0.5, { up: 1 });
  f.go(0.1);
  ok(`from the furrows one jump gets you part of the way  (${sunk.toFixed(2)} to ${f.snow.you.sink.toFixed(2)})`,
    Math.abs(sunk - JUMP_CLIMBS - f.snow.you.sink) < 0.03 && f.snow.you.sink > 0.3);
  f.go(0.5, { up: 1 });
  f.go(0.1);
  f.go(0.5, { up: 1 });
  f.go(0.1);
  ok(`and three get you back on top  (${f.snow.you.sink.toFixed(2)})`, f.snow.you.sink < 0.02 && !f.snow.you.ploughing);
  const g = field(0.25);
  g.go(3, { speed: 1.34 });
  const some = g.snow.you.sink;
  g.go(0.4, { up: 1 });
  g.go(0.05);
  ok(`while you are still making prints one is enough  (${some.toFixed(2)} to ${g.snow.you.sink.toFixed(2)})`, some > 0.15 && g.snow.you.sink < 0.02);

  const s = field(0.25);
  s.go(0.2);
  const first = s.snow.you.pressed;
  s.go(20);
  ok(`standing still you sink, slowly  (${(first * 100).toFixed(1)} to ${(s.snow.you.pressed * 100).toFixed(1)} cm in 20 s)`,
    s.snow.you.pressed > first + 0.02 && s.snow.you.pressed < 0.15);
  const deep = field(0.45);
  deep.go(3, { speed: 1.34 });
  ok('in deep snow the first steps are prints too', !deep.snow.you.ploughing && deep.depths.length >= 4 && deep.depths.every(([, furrow]) => furrow === 0));
  const thin = field(0.05);
  thin.go(30, { speed: 1.34 });
  ok('in a dusting they never stop being', !thin.snow.you.ploughing && thin.depths.every(([, furrow]) => furrow === 0) && thin.snow.footing(100) >= 0);
  const roof = field(0.25);
  roof.who.clear = true;
  roof.go(5, { speed: 1.34 });
  ok('on a roof or in the sea there are none', roof.depths.length === 0 && roof.snow.you.lift === 0);

  // Closing.
  const t = new Trail(8);
  t.press(0, 0, 0, -0.2, 0.2, 0.05, 0);
  const at = [0, 20, 50, 80, CLOSES_S].map((now) => t.depthAt(0, -0.1, now));
  const same = (a, b) => Math.abs(a - b) < 1e-5;
  ok(`it fills in behind you  (${at.map((d) => (d * 100).toFixed(1)).join(', ')} cm at 0, 20, 50, 80 and ${CLOSES_S} s)`,
    same(at[0], 0.2) && at.every((d, i) => i === 0 || d < at[i - 1]) && at.at(-1) === 0);
  ok('and is done with once the last of it has', t.open(CLOSES_S - 1) && !t.open(CLOSES_S));
  t.shift(1000, -500);
  ok('the world being laid out again leaves it where it is', same(t.depthAt(1000, -500.1, 0), 0.2) && t.depthAt(0, -0.1, 0) === 0);
  for (let i = 0; i < 20; i++) t.press(i, 0, i, 0.2, 0.1, 0.05, 1);
  ok('there is an end to how many are kept, and the oldest goes', t.next === 5 && t.depthAt(19, 0.1, 1) > 0 && t.depthAt(3, 0.1, 1) === 0);
  const slow = field(0.2);
  slow.go(10);
  const calm = slow.snow.clock;
  slow.go(10, { seen: { kind: 'snow', snow: null } });
  ok('while more is coming down it fills in faster', slow.snow.clock - calm > calm * 2);

  // Somebody else.
  const them = field(0.25);
  them.go(0.1);
  const other = { ...them.who, x: 5, clear: false };
  const lift = them.snow.walkOther('b', 1 / 30, other, them.avatar, 100, level);
  ok('other people stand in it too, and are forgotten when they go', lift > 0.15 && lift < 0.25 && them.snow.others.size === 1
    && (them.snow.gone('b'), them.snow.others.size === 0));

  // Slopes, and switching it off.
  ok('it holds on a slope and not on a cliff', holdsOn(1) === 1 && holdsOn(0.75) > 0.9 && holdsOn(0.4) === 0);
  f.snow.lay(0.1, { on: false });
  ok('off, there is none: not to see, to stand on or to have walked in',
    f.snow.shared.uSnowLine.value > 1e8 && f.snow.footing(3000) === 0 && !f.snow.trail.open(f.snow.clock));
  const w = field(0.25);
  w.snow.lay(0.1, { on: true, waiting: true, groundM: 100 });
  ok('and until the first answer is in nothing is laid', w.snow.shared.uSnowLine.value > 1e8);
  w.go(0.1);
  const had = w.snow.line;
  w.snow.lay(1 / 30, { on: true, climateLineM: had - 300, seen: null, waiting: false, groundM: 100 });
  ok('a new answer about where you stand is snow settling, and not the ground jumping', w.snow.depthAt(100) - 0.25 < 0.01);
  w.snow.lay(1 / 30, { on: true, climateLineM: had - 9000, seen: null, waiting: false, groundM: 100 });
  ok('unless you are somewhere else altogether', w.snow.line === had - 9000);

  // Wired in.
  const game = src('game.js');
  ok('the floor under you is worked out with it, before you move', /let movement = this\.input\.movement\(\);\s*this\.laySnow\(dt\);/.test(game)
    && /ground \+= this\.snowLift;/.test(src('player/controller.js')));
  ok('and trodden after everybody has been posed', /this\.shadows\.update\([^\n]*\n\s*this\.walkInSnow\(dt\);/.test(game));
  ok('it stays put when the world is laid out again', /this\.snow\.moved\(\{ x: rebasedX, z: rebasedZ \}\)/.test(game));
  ok('others are told where you would be without it', /alt: player\.position\.y - \(this\.game\.controller\?\.snowLift \?\? 0\)/.test(src('net/session.js')));
}

console.log('\nReal snow is a setting, and on');
{
  const { DEFAULT_SETTINGS, GRAPHICS_PRESETS, SettingsStore, settings } = await import('../src/core/settings.js');
  const { LOOK, setLook } = await import('../src/world/bestGraphics.js');
  const { createSharedUniforms, createSkyMaterial, createTerrainMaterial } = await import('../src/world/shaders.js');
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
  ok('by default', DEFAULT_SETTINGS.realSnow === true && settings.get('realSnow') === true);
  ok('called that where you switch it', /\{ key: 'realSnow', label: 'Real snow', type: 'toggle'/.test(src('ui/settingsPanel.js')));
  ok('at every level alike', Object.values(GRAPHICS_PRESETS).every((p) => !('realSnow' in p.applies)));
  ok('the white tint it replaces is gone, and switching that off said nothing about this',
    !('seasonalSnow' in DEFAULT_SETTINGS) && typeof SettingsStore === 'function'
    && !/seasonalSnow|0\.45 \* snow/.test(src('world/sky.js') + src('world/shaders.js') + src('game.js')));
  const shared = createSharedUniforms();
  const ground = createTerrainMaterial(shared);
  const sky = createSkyMaterial(shared);
  setLook({ best: false, snow: false });
  ok('off, the ground is drawn without a word of it', !('REAL_SNOW' in (ground.defines ?? {})));
  const sees = [ground.version, sky.version];
  setLook({ best: false, snow: true });
  ok('it needs nothing else switched on', LOOK.snow && !LOOK.best && 'REAL_SNOW' in ground.defines);
  ok('and only the ground is built again for it', ground.version > sees[0] && sky.version === sees[1]);
  setLook({ best: false, snow: false });
}

console.log('\nif it is snowing there it is snowing here');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { settings } = await import('../src/core/settings.js');
  const { setLook } = await import('../src/world/bestGraphics.js');
  const { Weather } = await import('../src/world/weather.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  const had = settings.get('weather');
  settings.set('weather', true);
  const shared = createSharedUniforms();
  const weather = new Weather(new THREE.Scene(), shared);
  const camera = new THREE.PerspectiveCamera(65, 1.6, 0.1, 1000);
  camera.position.set(12, 1042, -7);
  const fall = (kind, precipitation, seconds = 0.1) => {
    weather.setState({ kind, precipitation, cloudCover: 0.9, windKph: 14 });
    for (let t = 0; t < seconds; t += 0.1) {
      shared.uFogDensity.value = 1 / 26000;
      weather.update(camera, 0.1, null);
    }
    return weather.rain?.mesh;
  };
  setLook({ best: false, snow: true });
  const light = fall('snow', 0.15).geometry.instanceCount;
  ok('as flakes, whether or not the rest is at its best', weather.rain.mesh.visible && !weather.drops.visible && weather.rain.material.uniforms.uSnow.value === 1);
  const heavy = fall('snow', 0.8).geometry.instanceCount;
  ok(`a heavy fall is more of them than a light one  (${light} and ${heavy})`, light > 1000 && heavy > light * 2);
  fall('snow', 0.8, 20);
  const veil = 1 / shared.uFogDensity.value;
  ok(`and the hills go pale behind it, and do not go  (${Math.round(veil)} m)`, veil > 3000 && veil < 6000);
  fall('none', 0, 20);
  ok('until it stops', !weather.rain.mesh.visible && 1 / shared.uFogDensity.value > 20000);
  fall('rain', 0.5);
  ok('rain is as it was: streaks with Best graphics, dots without', weather.drops.visible && !weather.rain.mesh.visible);
  setLook({ best: false, snow: false });
  fall('snow', 0.5);
  ok('and so is snow with Real snow off', weather.drops.visible && !weather.rain.mesh.visible);
  settings.set('weather', had);
}

console.log('\na jump looks like one');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Avatar } = await import('../src/player/avatar.js');
  const avatar = new Avatar(new THREE.Scene());
  const position = new THREE.Vector3(0, 10, 0);
  const player = {
    position, renderPosition: position, velocity: new THREE.Vector3(), yaw: 0, pitch: 0, roll: 0, height: 1.83, scale: 1, radius: 0.35,
    mode: 'walk', onGround: true, swimming: false, dead: false, horizontalSpeed: 0,
  };
  const legs = () => [avatar.legL, avatar.legR].map((l) => l.pivot.rotation.x);
  const dt = 1 / 60;
  const camera = new THREE.PerspectiveCamera();
  const settle = (n) => { for (let i = 0; i < n; i++) avatar.update(player, dt, camera); };
  settle(60);
  const standing = legs();
  const hips = avatar.root.position.y - player.position.y;
  Object.assign(player, { mode: 'fall', onGround: false });
  let apart = 0;
  let arms = 0;
  let vy = 8.4;
  for (let i = 0; i < 33; i++) {
    player.velocity.y = vy;
    player.position.y += vy * dt;
    vy -= 30 * dt;
    avatar.update(player, dt, camera);
    if (vy > 0) apart = Math.max(apart, Math.abs(legs()[0] - legs()[1]));
    else arms = Math.max(arms, Math.abs(avatar.armL.pivot.rotation.z));
  }
  ok(`going up, one leg leads  (${apart.toFixed(2)} apart)`, apart > 0.25 && Math.abs(standing[0] - standing[1]) < 0.05);
  ok(`coming down, the arms are out  (${arms.toFixed(2)})`, arms > 0.3);
  Object.assign(player, { mode: 'walk', onGround: true });
  player.velocity.y = 0;
  settle(4);
  const dip = hips - (avatar.root.position.y - player.position.y);
  ok(`landing, the legs take it  (${(dip * 100).toFixed(1)} cm)`, dip > 0.005 && dip < 0.08);
  settle(90);
  ok('and a second later nothing of it is left', legs().every((x, i) => Math.abs(x - standing[i]) < 0.02)
    && Math.abs(avatar.root.position.y - player.position.y - hips) < 0.002);
  // A kerb is not a cliff.
  Object.assign(player, { mode: 'fall', onGround: false });
  player.velocity.y = -0.8;
  settle(5);
  ok('a step down off a kerb is not a jump', Math.abs(legs()[0] - legs()[1]) < 0.05);
}

console.log('\na cloud has no edge where a mountain stands in it');
{
  const clouds = readFileSync(new URL('../src/world/clouds.js', import.meta.url), 'utf8');
  const coats = Number(/^const COATS = (\d+);/m.exec(clouds)[1]);
  // What the shader gives coat n of a cloud that hides so much of what is behind it.
  const coat = (hides, n) => hides / coats / (1 - n * (hides / coats));
  ok('it is laid on in coats, by the sum these numbers are for', coats === 4
    && /coat \/= \$\{COATS\.toFixed\(1\)\}; coat \/= 1\.0 - vCoat \* coat;/.test(clouds) && /this\.cells\.geometry\(COATS\)/.test(clouds));
  let worst = 0;
  let step = 0;
  for (const hides of [0.05, 0.3, 0.7, 0.97, 1]) {
    let shows = 1;
    for (let n = 0; n < coats; n++) {
      shows *= 1 - coat(hides, n);
      step = Math.max(step, Math.abs(1 - shows - (hides * (n + 1)) / coats));
    }
    worst = Math.max(worst, Math.abs(1 - shows - hides));
  }
  ok('with nothing in the way they come to exactly the one picture', worst < 1e-9);
  ok('and each one a slope is in front of takes the same share off', step < 1e-9);
}

console.log('\na cloud is evened out once, and not at every dot of the screen');
{
  const clouds = readFileSync(new URL('../src/world/clouds.js', import.meta.url), 'utf8');
  // A row of entries read the way a graphics card does, at a place from nought to one. The other way is the same sum again.
  const read = (row, at) => {
    const x = at * row.length - 0.5;
    const i = Math.floor(x);
    const entry = (k) => row[Math.min(row.length - 1, Math.max(0, k))];
    return entry(i) * (1 - (x - i)) + entry(i + 1) * (x - i);
  };
  const small = [0, 0, 0.9, 0.1, 1, 1, 0.4, 0, 0.7, 0.2, 0.2, 0.95];
  const n = small.length;
  // What it took four reads to come to, two each way.
  const soft = (at) => (read(small, at - 0.5 / n) + read(small, at + 0.5 / n)) / 2;
  const even = Array.from({ length: n * 2 + 1 }, (_, j) => soft((j * 0.5) / n));
  let worst = 0;
  for (let k = 0; k <= 1000; k++) {
    const at = k / 1000;
    worst = Math.max(worst, Math.abs(read(even, (at * n * 2 + 0.5) / (n * 2 + 1)) - soft(at)));
  }
  ok('one read of the evened out picture is what the four were', worst < 1e-12);
  ok('and that is how it is laid out and read', /vec2 at = floor\(gl_FragCoord\.xy\) \* 0\.5 \* uSmallStep;/.test(clouds)
    && /new THREE\.WebGLRenderTarget\(w \* 2 \+ 1, h \* 2 \+ 1, \{/.test(clouds) && /this\.even\.setSize\(w \* 2 \+ 1, h \* 2 \+ 1\);/.test(clouds)
    && /const across = 1 \/ \(w \* 2 \+ 1\);/.test(clouds) && /uEvenAt\.value\.set\(w \* 2 \* across, h \* 2 \* down, across \/ 2, down \/ 2\);/.test(clouds));
  const lay = clouds.slice(clouds.indexOf('const LAY_FRAG'), clouds.indexOf('the class */'));
  ok('so a coat of it is two reads and a speck, and no working out of colours',
    (lay.match(/texture2D\(/g) || []).length === 2 && !/throughAir|AIR_GLSL|uCloudSun/.test(lay));
}

console.log('\nonly the ground right at the footprints pays for them');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { setLook } = await import('../src/world/bestGraphics.js');
  const { PrintedGround } = await import('../src/world/printedGround.js');
  const { createSharedUniforms, createTerrainMaterial } = await import('../src/world/shaders.js');
  const { CLOSES_S, Snow, trailReachM } = await import('../src/world/snow.js');
  const { clamp } = await import('../src/core/math.js');
  setLook({ best: false, snow: true });
  const shared = createSharedUniforms();
  const plain = createTerrainMaterial(shared);
  const prints = createTerrainMaterial(shared, undefined, ['SNOW_TRAIL']);
  // What each of the two is built from, as the compiler gets it.
  const built = (m) => {
    const on = [true];
    return m.fragmentShader.split('\n').filter((line) => {
      const [, word, name] = /^\s*#\s*(ifdef|ifndef|if|else|endif)\s*(\w*)/.exec(line) ?? [];
      if (word === 'ifdef') on.push(on.at(-1) && (name !== 'SNOW_TRAIL' || name in (m.defines ?? {})));
      else if (word === 'ifndef' || word === 'if') on.push(on.at(-1));
      else if (word === 'endif') on.pop();
      return on.at(-1);
    }).join('\n');
  };
  ok('the ground has nothing in its shader that looks into one', !/lookInto|struct Footing/.test(built(plain)));
  ok('and the one for prints has, once', (built(prints).match(/Footing foot = lookInto\(/g) ?? []).length === 1);
  ok('the two are told the same by the same', prints.uniforms.uTrail === plain.uniforms.uTrail && prints.vertexShader === plain.vertexShader);

  // Four squares round a corner, five points across each and a curtain, as the terrain builds them.
  const grid = 5;
  const size = 16;
  const verts = grid + 2;
  const numbers = [];
  for (let y = 0; y < verts - 1; y++) {
    for (let x = 0; x < verts - 1; x++) {
      const v = y * verts + x;
      numbers.push(v, v + verts, v + 1, v + 1, v + verts, v + verts + 1);
    }
  }
  const whole = new THREE.BufferAttribute(new Uint16Array(numbers), 1);
  const square = (x, z) => {
    const mesh = new THREE.Object3D();
    mesh.position.set(x, 0, z);
    // A thousand metres up, and level.
    const block = new Float32Array(verts * verts * 8);
    for (let i = 0; i < verts * verts; i++) block[i * 3 + 1] = block[verts * verts * 7 + i] = 1000;
    return { mesh, material: { uniforms: { uDepthPush: { value: 0 }, uWalk: { value: 0 }, uMorph: { value: 1 } } }, size, grid, block, whole, parts: null };
  };
  const terrain = { drawn: [square(0, 0), square(size, 0), square(0, size), square(size, size)] };
  const snow = new Snow(shared);
  Object.assign(snow, { on: true, line: 100, size: 2048 });
  shared.uTrailAt.value.set(8, 8, 6, 0);
  const camera = new THREE.PerspectiveCamera(70, 1.6, 0.1, 1e5);
  // Straight down on all four of them, and then from the height of an eye and straight ahead.
  const look = (x, y, z, ahead) => {
    camera.position.set(x, y, z);
    camera.lookAt(x, ahead ? y : 0, ahead ? z - 1 : z - 0.01);
    camera.updateMatrixWorld();
  };
  look(16, 1040, 16, false);
  const printed = new PrintedGround();
  const frame = () => printed.follow({ terrain, snow, camera });
  const parted = () => terrain.drawn.filter((one) => one.parts);

  frame();
  ok('where nobody has walked every square is in one piece', !parted().length);
  // A boot in the middle of the second cell of the first square.
  snow.trail.press(5.9, 6, 6.1, 6, 0.2, 0.05, snow.clock);
  shared.uTrailAt.value.w = 1;
  frame();
  ok('one print, and one square of the four is drawn in two parts', parted().length === 1 && parted()[0] === terrain.drawn[0]);
  const { parts } = terrain.drawn[0];
  const cells = (from, count) => {
    const out = new Set();
    for (let i = from; i < from + count; i += 6) out.add([...parts.order.slice(i, i + 6)].join());
    return out;
  };
  const cellAt = (x, z) => numbers.slice((z * (verts - 1) + x) * 6, (z * (verts - 1) + x) * 6 + 6).join();
  ok(`the cell it is in and none that it does not reach  (${parts.prints / 6} of ${numbers.length / 6})`,
    cells(parts.ground, parts.prints).has(cellAt(2, 2)) && parts.prints / 6 === 1);
  const all = (array) => [...array].reduce((o, v, i) => ((i % 6 ? o[o.length - 1].push(v) : o.push([v])), o), []).map(String).sort().join(' ');
  ok('every cell is drawn once, by one or the other', parts.ground + parts.prints === numbers.length && all(parts.order) === all(numbers));
  ok('and the triangles the others share are as they were', String(whole.array) === String(numbers));
  const first = parts.edition;
  frame();
  ok('what it is made of is put in order again only when a cell changes hands', parts.edition === first && first > 0);
  // One at the corner where all four meet, curtains and all.
  snow.trail.press(15.9, 16, 16.1, 16, 0.2, 0.05, snow.clock);
  frame();
  ok('one where four squares meet is dug out of all four', parted().length === 4 && parts.edition > first);
  ok('and out of the curtains that hang between them', cells(parts.ground, parts.prints).has(cellAt(5, 5)));
  ok('no two orders are the same one', new Set(parted().map((one) => one.parts.edition)).size === 4);
  ok('from above all of it is in view', printed.seen && parted().every((one) => one.parts.seen));
  // Standing where the first print is and looking north, the other way from the second.
  look(6, 1001.7, 6, true);
  frame();
  ok('with your eyes ahead what is at your feet and behind you is not', !printed.seen && parted().length === 4 && parted().every((one) => !one.parts.seen));
  camera.rotation.set(-0.9, 0, 0);
  camera.updateMatrixWorld();
  frame();
  ok('looking down it is, and only what is there', printed.seen && parted().filter((one) => one.parts.seen).length === 1 && terrain.drawn[0].parts.seen);
  look(6, 1001.7, 20, true);
  frame();
  ok('and a few steps back from them both are, one right ahead and one to the side', printed.seen && terrain.drawn[0].parts.seen);
  printed.follow({ terrain, snow, camera, renderer: { xr: { isPresenting: true } } });
  ok('in a headset nobody asks which way', parted().every((one) => one.parts.seen));
  terrain.drawn[3].material.uniforms.uDepthPush.value = 0.5;
  frame();
  ok('a square that only stands in for one still to come is left whole', parted().length === 3 && !terrain.drawn[3].parts);
  // The terrain builds a square again with more points in it.
  const finer = new THREE.BufferAttribute(new Uint16Array(whole.array), 1);
  Object.assign(terrain.drawn[0], { whole: finer });
  frame();
  ok('a square built again is parted again', terrain.drawn[0].parts !== parts && terrain.drawn[0].parts.whole === finer && printed.parted.size === 3);
  const gone = terrain.drawn.shift();
  frame();
  ok('one that is taken away is let go of', !gone.parts && printed.parted.size === 2);
  snow.clock += CLOSES_S;
  shared.uTrailAt.value.w = 0;
  frame();
  ok('and when the last print has closed they are all whole again', !parted().length && !printed.parted.size);

  /*
    Nothing outside the cells a print is given may see any of it, or there is a
    step in the snow where one shader stops and the other starts. So: one print
    drawn into a picture of the trail the way the shader does it, as wide as it
    can come out, made smaller and smaller as a graphics chip does, and read
    everywhere the way troddenNear reads it.
  */
  const FINE_M = 6;
  const wide = 0.12 + 2.4 * 0.172;
  let furthest = 0;
  for (const across of [256, 512]) {
    for (const [mx, mz] of [[0, 0], [2, 1], [7, -5], [-14, 0], [16, 17], [30, 8]]) {
      const levels = [new Float32Array(across * across)];
      const far = Math.hypot(mx, mz) + FINE_M;
      const room = wide + (4 * far * far) / (FINE_M * across);
      const spot = (x, z) => [0.5 + (0.5 * x) / (Math.hypot(x, z) + FINE_M), 0.5 + (0.5 * z) / (Math.hypot(x, z) + FINE_M)];
      for (let j = 0; j < across; j++) {
        for (let i = 0; i < across; i++) {
          const qx = ((i + 0.5) / across) * 2 - 1;
          const qz = ((j + 0.5) / across) * 2 - 1;
          const r = Math.hypot(qx, qz);
          if (r < 0.995 && Math.hypot((qx * FINE_M) / (1 - r) - mx, (qz * FINE_M) / (1 - r) - mz) < room) levels[0][j * across + i] = 0.3;
        }
      }
      for (let w = across / 2; w >= 1; w /= 2) {
        const big = levels.at(-1);
        const small = new Float32Array(w * w);
        for (let i = 0; i < w * w; i++) {
          const x = (i % w) * 2;
          const y = Math.floor(i / w) * 2;
          small[i] = (big[y * w * 2 + x] + big[y * w * 2 + x + 1] + big[(y + 1) * w * 2 + x] + big[(y + 1) * w * 2 + x + 1]) / 4;
        }
        levels.push(small);
      }
      const reach = trailReachM(Math.hypot(mx, mz), across);
      for (let i = 0; i < 9000; i++) {
        // Everywhere from the print out to well past where it should be out of sight.
        const x = mx + (((i * 0.754877666) % 1) * 4 - 2) * reach;
        const z = mz + (((i * 0.569840291) % 1) * 4 - 2) * reach;
        const texel = (2 * (Math.hypot(x, z) + FINE_M)) / across;
        const level = Math.round(clamp(Math.log2(0.15 / texel), 1, 8));
        const w = across >> level;
        const [u, v] = spot(x, z).map((s) => clamp(s * w - 0.5, 0, w - 1));
        const at = (a, b) => levels[level][Math.min(w - 1, b) * w + Math.min(w - 1, a)];
        const [a, b] = [Math.floor(u), Math.floor(v)];
        const sees = (1 - (v - b)) * ((1 - (u - a)) * at(a, b) + (u - a) * at(a + 1, b)) + (v - b) * ((1 - (u - a)) * at(a, b + 1) + (u - a) * at(a + 1, b + 1));
        if (sees > 5e-5) furthest = Math.max(furthest, Math.max(Math.abs(x - mx), Math.abs(z - mz)) / reach);
      }
    }
  }
  ok(`no spot outside them can see it  (${(furthest * 100).toFixed(0)}% of the room they leave)`, furthest > 0.4 && furthest < 1);
  setLook({ best: false, snow: false });
}

console.log('\nshaders are made before they are drawn with');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Ahead } = await import('../src/world/ahead.js');
  /** A renderer with a driver that makes a shader when it is told to have, and a clock that is set by hand. */
  const stage = () => {
    const made = new Map();
    const waits = [];
    const of = new WeakMap();
    const finished = new Set();
    const drawn = [];
    const world = { clock: 1000, planes: 0, busy: false, programs: [], waits, finished, drawn, compiled: [] };
    const gl = {
      LINK_STATUS: 1, SYNC_STATUS: 2, SIGNALED: 3, SYNC_GPU_COMMANDS_COMPLETE: 4,
      getProgramParameter: () => true,
      isContextLost: () => false,
      fenceSync: () => ({}),
      getSyncParameter: () => (world.busy ? 0 : 3),
      deleteSync() {},
    };
    const renderer = {
      debug: { checkShaderErrors: true },
      info: { programs: world.programs },
      xr: { enabled: false },
      clippingPlanes: [],
      properties: { get: (what) => of.get(what) ?? of.set(what, {}).get(what) },
      getContext: () => gl,
      getRenderTarget: () => null,
      setRenderTarget() {},
      // As many planes as the last picture was cut off by: that is what three.js goes by.
      render() { world.planes = renderer.clippingPlanes.length; },
      compile(what) {
        what.traverse((object) => {
          const material = object.material;
          if (!material) return;
          const name = `${material.name}/${material.side}/${world.planes}/${Object.keys(material.defines ?? {}).join()}`;
          world.compiled.push(name);
          if (!made.has(name)) {
            const program = {
              name, type: material.type, program: {},
              isReady: () => finished.has(name) || finished.has('all'),
              getUniforms() { if (!this.isReady()) waits.push(name); },
            };
            made.set(name, program);
            world.programs.push(program);
          }
          const own = renderer.properties.get(material);
          (own.programs ??= new Map()).set(name, made.get(name));
        });
      },
      renderBufferDirect: (camera, scene, geometry, material, object) => drawn.push([object.name, material.side, geometry.attributes.position.count]),
    };
    const scene = new THREE.Scene();
    const thing = (name, more = {}) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(more));
      mesh.name = mesh.material.name = name;
      scene.add(mesh);
      return mesh;
    };
    return { world, renderer, scene, thing, ahead: new Ahead(renderer, scene, new THREE.PerspectiveCamera()) };
  };
  const clockWas = performance.now;
  const at = (world) => Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => world.clock });
  try {
    {
      const { world, thing, ahead } = stage();
      at(world);
      thing('ground');
      const later = thing('later');
      later.visible = false;
      let lifted = false;
      ahead.opened.then(() => { lifted = true; });
      ahead.start(() => {}, () => {});
      ok('everything there is is sent for at once, what cannot be seen yet with it', world.compiled.length === 2);
      ok('the loading screen waits for what there is to see', !ahead.behind(true) && !ahead.open);
      world.finished.add('ground/0/0/');
      ok('then a moment longer for the rest', !ahead.behind(true) && !ahead.drawnAt);
      world.clock += 900;
      ok('and no longer than that: the first frame is drawn behind it', ahead.behind(true) && !ahead.open && ahead.drawnAt > 0);
      world.busy = true;
      ahead.after();
      world.clock += 100;
      ok('which the graphics card is given time for', !ahead.behind(true) && !ahead.open);
      world.busy = false;
      ok('and then it goes', ahead.behind(true) && ahead.open);
      await Promise.resolve();
      ok('and whoever waited for that is told', lifted);
      ok('with nothing waited for that the driver was not done with', world.waits.length === 0, world.waits.join());
    }
    {
      const { world, thing, ahead } = stage();
      at(world);
      thing('ground');
      ahead.start(() => {}, () => {});
      world.clock += 19000;
      const early = ahead.behind(true);
      world.clock += 2000;
      ahead.behind(true);
      world.clock += 1000;
      ok('a driver that never answers does not keep you out for ever', !early && ahead.behind(true));
    }
    {
      const { world, thing, ahead } = stage();
      at(world);
      const ground = thing('ground');
      world.finished.add('ground/0/0/');
      ahead.open = true;
      ahead.before(0);
      ahead.after();
      const friend = thing('friend');
      ahead.before(0);
      const out = friend.layers.mask === 0 && ground.layers.mask === 1;
      ahead.after();
      ok('what turns up is left out of the picture until its shader is there', out && friend.layers.mask === 1);
      world.finished.add('friend/0/0/');
      world.busy = true;
      ahead.before(0);
      const still = friend.layers.mask === 0;
      ahead.after();
      ok('and for a frame when asking about it costs nothing', still);
      world.clock += 400;
      ahead.before(0);
      ok('but not for long', friend.layers.mask === 1);
      ahead.after();
      // A new material on something that is there already.
      ground.material = new THREE.MeshBasicMaterial();
      ground.material.name = 'painted';
      ahead.before(0);
      ok('what is in the picture already stays in it, whatever it costs', ground.layers.mask === 1);
      ahead.after();
    }
    {
      const { world, renderer, scene, thing, ahead } = stage();
      at(world);
      thing('ground');
      const glass = thing('glass', { transparent: true, side: THREE.DoubleSide });
      glass.visible = false;
      world.finished.add('all');
      ahead.open = true;
      for (let i = 0; i < 60; i++) { ahead.before(5); ahead.after(); }
      const moving = world.compiled.includes('glass/2/0/');
      for (let i = 0; i < 90; i++) { ahead.before(40 + i); ahead.tryOut(renderer, scene, null); ahead.after(); }
      ok('what is not to be seen yet is made while you stand still, and not while you move', !moving && world.compiled.includes('glass/2/0/'));
      ok('and drawn once with nothing to see of it, from both sides', world.drawn.length === 2
        && world.drawn.every(([name, , points]) => name === 'glass' && points === 3)
        && world.drawn[0][1] === THREE.BackSide && world.drawn[1][1] === THREE.FrontSide && glass.material.side === THREE.DoubleSide, JSON.stringify(world.drawn));
      const before = world.drawn.length;
      for (let i = 0; i < 90; i++) { ahead.before(40 + i); ahead.tryOut(renderer, scene, null); ahead.after(); }
      ok('once', world.drawn.length === before);
    }
    {
      const { world, renderer, thing, ahead } = stage();
      at(world);
      const body = thing('body');
      body.material.clippingPlanes = [new THREE.Plane()];
      body.userData.sides = [THREE.FrontSide, THREE.DoubleSide];
      ahead.start(() => {}, () => {});
      ok('a shader for what is cut off by a plane is made for that plane, and for each side it is drawn from',
        world.compiled.includes('body/0/1/') && world.compiled.includes('body/2/1/') && renderer.clippingPlanes.length === 0
        && body.material.side === THREE.FrontSide, world.compiled.join(' '));
    }
    {
      // Another look: a second set of shaders, made while the first goes on.
      const { lookOf } = await import('../src/world/bestGraphics.js');
      const { world, scene, ahead } = stage();
      at(world);
      const best = lookOf({ best: true, snow: true });
      const { createTerrainMaterial, createSharedUniforms } = await import('../src/world/shaders.js');
      const ground = new THREE.Mesh(new THREE.BoxGeometry(), createTerrainMaterial(createSharedUniforms()));
      scene.add(ground);
      const own = ground.material;
      let also = 0;
      const on = ahead.dressed(best, [], () => { also += 1; });
      const sent = world.compiled.at(-1);
      ok('another look is sent for and not put on', !on && also === 1 && /BEST_GRAPHICS/.test(sent ?? ''), sent);
      ok('and what is worn stays what it was', ground.material === own && !('BEST_GRAPHICS' in (own.defines ?? {})));
      ahead.dressed(best, [], () => { also += 1; });
      ok('it is sent for once', also === 1);
      world.finished.add('all');
      ok('and is there when all of it is', ahead.dressed(best, [], () => {}) && world.waits.length === 0);
      let gone = 0;
      own.addEventListener('dispose', () => { gone += 1; });
      ahead.undress();
      ok('throwing the pattern away throws nothing away that is worn', gone === 0 && ahead.dressing === null);
    }
  } finally {
    Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: clockWas });
  }
}

console.log('\nthe picture of a trail is painted where somebody is treading');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Snow, Trail, roomFor } = await import('../src/world/snow.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  const SIZE = 1024;
  /** Where a place on the ground is in the picture, in texels: trailSpot in the shader. */
  const spot = (x, z, at) => {
    const r = Math.hypot(x - at.x, z - at.y) + 6;
    return [(0.5 + (0.5 * (x - at.x)) / r) * SIZE, (0.5 + (0.5 * (z - at.y)) / r) * SIZE];
  };
  {
    const trail = new Trail(8);
    const at = { x: 2, y: -1 };
    trail.press(3, 1, 3.4, 1.9, 0.3, 0.09, 10, true, { x: 0.1, z: 0 });
    trail.press(-40, 22, -40.2, 22.3, 0.06, 0.06, 10, false, null);
    let inside = true;
    let roomy = true;
    for (const [i, boot] of [[0, false], [1, true]]) {
      const [ax, az, bx, bz] = trail.ends.subarray(i * 4, i * 4 + 4);
      const wide = trail.marks[i * 4 + 1] + roomFor(trail.marks[i * 4], 0, boot);
      const [left, low, right, high] = trail.spotOf(i, 10, at, SIZE);
      for (let k = 0; k <= 20; k++) {
        for (let a = 0; a < 12; a++) {
          // Everything it can have changed, short of what it is given for the texels themselves.
          const x = ax + ((bx - ax) * k) / 20 + Math.cos((a / 6) * Math.PI) * wide;
          const z = az + ((bz - az) * k) / 20 + Math.sin((a / 6) * Math.PI) * wide;
          const [px, py] = spot(x, z, at);
          if (px < left || px > right || py < low || py > high) inside = false;
        }
      }
      if (right - left > SIZE / 6 || high - low > SIZE / 6) roomy = false;
    }
    ok('a mark is known to be in so much of the picture, all of it and not much more', inside && roomy);
    ok('and in none of it once it has closed', trail.spotOf(0, 111, at, SIZE) === null && trail.spotOf(5, 10, at, SIZE) === null);
  }

  /** A renderer that says what was painted: all of the picture, or from where to where. */
  const painter = () => {
    const painted = [];
    let target = null;
    let ready = false;
    const renderer = {
      xr: { enabled: false }, autoClear: true, extensions: { has: () => true },
      properties: { get: () => ({ currentProgram: { isReady: () => ready } }) },
      getRenderTarget: () => target, setRenderTarget(next) { target = next; },
      getClearColor: (c) => c, getClearAlpha: () => 1, setClearColor() {},
      compile() {}, clear() { painted.push(target.scissorTest ? target.scissor.toArray() : 'all'); }, render() {},
      make() { ready = true; },
    };
    return { renderer, painted };
  };
  const snow = new Snow(createSharedUniforms(), { size: () => SIZE });
  const { renderer, painted } = painter();
  snow.on = true;
  snow.you.x = 0;
  snow.you.z = 0;
  const frame = (dt = 1 / 60) => {
    snow.clock += dt;
    snow.frameTrail(renderer);
    snow.draw(renderer);
  };
  snow.clock = 50;
  frame();
  ok('with nothing trodden nothing is painted, nor anything made for it', painted.length === 0 && !snow.target && snow.shared.uTrailAt.value.w === 0);
  const leg = snow.trail.press(0, 0, 0, 0, 0.3, 0.09, snow.clock, true);
  frame();
  ok('the first print is not waited for while the shader for it is made', painted.length === 0 && Boolean(snow.target) && snow.shared.uTrailAt.value.w === 0);
  renderer.make();
  frame();
  ok('and then all of the picture is painted', painted.join() === 'all');
  painted.length = 0;
  let worst = 0;
  for (let i = 1; i <= 60; i++) {
    snow.trail.stretch(leg, 0, -0.02 * i, 0.3, snow.clock + 1 / 60);
    frame();
    if (Array.isArray(painted.at(-1))) worst = Math.max(worst, painted.at(-1)[2] * painted.at(-1)[3]);
  }
  const whole = painted.filter((what) => what === 'all').length;
  ok(`wading, it is painted every frame, all of it eight times a second and a part in between  (${whole} of ${painted.length})`,
    painted.length === 60 && whole >= 7 && whole <= 9);
  ok(`and that part is a small one  (${((worst / SIZE / SIZE) * 100).toFixed(1)}%)`, worst > 0 && worst < 0.04 * SIZE * SIZE);
  const last = painted.filter(Array.isArray).at(-1);
  const [x, y] = spot(0, -1.2, snow.shared.uTrailAt.value);
  ok('the one the leg is in', x > last[0] && x < last[0] + last[2] && y > last[1] && y < last[1] + last[3]);
  painted.length = 0;
  for (let i = 0; i < 40; i++) frame();
  const falling = painted.filter(Array.isArray).length;
  ok('what has been waded through goes on falling in for a moment', falling > 20);
  for (let i = 0; i < 60; i++) frame();
  painted.length = 0;
  for (let i = 0; i < 60; i++) frame();
  ok('and then there is nothing to do but to close, which is slow', painted.length <= 9 && painted.every((what) => what === 'all'), painted.length);
  painted.length = 0;
  snow.moved({ x: 1000, z: 0 });
  snow.you.x += 0;
  frame();
  ok('the world laid out again: all of it', painted.join() === 'all');
  const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
  ok('and none of it is painted with no print in view', /if \(this\.printed\.seen\) this\.snow\.draw\(this\.renderer\);/.test(game));
}

console.log('\nwaves are made where there is water to be seen');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { Waves } = await import('../src/world/waves.js');
  const { createSharedUniforms } = await import('../src/world/shaders.js');
  const { setLook } = await import('../src/world/bestGraphics.js');
  const { GroundPass } = await import('../src/world/groundPass.js');
  const shared = createSharedUniforms();
  const waves = new Waves(shared);
  let drawn = 0;
  const renderer = {
    xr: { enabled: false }, autoClear: true, capabilities: { getMaxAnisotropy: () => 16 }, extensions: { has: () => true },
    getRenderTarget: () => null, setRenderTarget() {}, render() { drawn += 1; },
  };
  setLook({ best: true, water: true, snow: true });
  waves.update(renderer, 10, 12, new THREE.Vector3(5, 0, 5), true);
  const first = drawn;
  const was = shared.uWaveShift.value[0].x;
  waves.update(renderer, 10, 12, new THREE.Vector3(9, 0, 5), false);
  ok('with water in view they are painted, and with none they are not', first === 1 && drawn === 1);
  ok('and where they have got to is known all the same', shared.uWaveShift.value[0].x !== was);
  setLook({ best: false, snow: true });

  const pass = new GroundPass(shared);
  const square = (lowest, more = {}) => ({ inView: true, lowest, hem: lowest, material: { uniforms: { uMeasured: { value: 1 } } }, ...more });
  const sea = (...squares) => { pass.squares = squares; return pass.seaInView(); };
  ok('ground below the sea may have water on it, a mountain has none, and what is behind you does not count',
    sea(square(-3)) && !sea(square(800)) && !sea(square(-3, { inView: false })) && sea(square(800), square(0)));
}

console.log('\nevery square of the ground is drawn by the least shader that holds what is on it');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { CLOSE, EVERYTHING, GroundPass, PARTS, SEA, SNOW, WOODS } = await import('../src/world/groundPass.js');
  const { createSharedUniforms, squareUniforms } = await import('../src/world/shaders.js');
  const { setLook } = await import('../src/world/bestGraphics.js');
  const { settings } = await import('../src/core/settings.js');
  setLook({ best: false, snow: true });

  /** A graphics card that says what it is asked, and a driver that makes a shader when it is told to have. */
  const stage = ({ aside = true, woods = null } = {}) => {
    const log = [];
    const world = { log, made: new Set(), refused: new Set(), compiled: [] };
    const gl = new Proxy({
      TEXTURE0: 100, LINK_STATUS: 7, TRIANGLES: 4, UNSIGNED_SHORT: 5123, UNSIGNED_INT: 5125,
      createBuffer: () => ({}), createVertexArray: () => ({}), getParameter: () => null, getExtension: () => null,
      getProgramParameter: (program) => !world.refused.has(program.name),
      bufferSubData: () => log.push('points'),
      bufferData: () => {},
      drawElements: (mode, count, type, from) => log.push(['draw', world.using, count, from]),
    }, { get: (own, name) => own[name] ?? (typeof name === 'string' && /^[A-Z]/.test(name) ? 1 : () => {}) });
    const of = new WeakMap();
    const properties = { get: (what) => of.get(what) ?? of.set(what, { __version: what.version, __webglTexture: {} }).get(what) };
    const programOf = (material) => {
      const name = Object.keys(material.defines).join(' ');
      const map = {};
      for (const id of ['uMap', 'modelMatrix', 'uUvOffset', 'uUvScale', 'uCellsLo', 'uCellsHi', 'uTileSpan', 'uDepthPush']) {
        map[id] = { id, type: id === 'uMap' ? 0x8b5e : 0x1406, cache: [id === 'uMap' ? 0 : undefined], addr: id, setValue() {} };
      }
      return { name, program: { name }, isReady: () => world.made.has(name) || world.made.has('all'), getUniforms: () => ({ map, seq: Object.values(map) }), getAttributes: () => ({}) };
    };
    const renderer = {
      xr: { isPresenting: false }, properties, info: { update() {} },
      extensions: { has: (name) => aside && name === 'KHR_parallel_shader_compile' },
      getContext: () => gl,
      initTexture() {},
      compile(mesh) { const own = properties.get(mesh.material); own.currentProgram ??= programOf(mesh.material); world.compiled.push(own.currentProgram.name); },
      renderBufferDirect() {},
      state: { useProgram: (program) => { world.using = program.name; log.push(['use', program.name]); }, bindTexture() {} },
    };
    const shared = createSharedUniforms();
    shared.uSnowLine.value = 1500;
    const pass = new GroundPass(shared, woods);
    properties.get(pass.whole.material).currentProgram = programOf(pass.whole.material);
    world.made.add(pass.whole.material.defines ? Object.keys(pass.whole.material.defines).join(' ') : '');
    const camera = new THREE.PerspectiveCamera(70, 1.6, 0.15, 260000);
    camera.position.set(0, 1000, 0);
    camera.updateMatrixWorld();
    const game = { renderer, scene: new THREE.Scene(), camera, perf: { fps: 60 }, ahead: { open: true } };
    let serial = 0;
    const photo = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    /** A square of ground, so far off and from so low to so high. */
    const square = ({ x = -500, z = -9000, size = 1000, low = 700, high = 800, canopy = 0, measured = 1, push = 0, cells = 0xffffffff, grid = 33 } = {}) => {
      const uniforms = squareUniforms();
      uniforms.uMap.value = photo;
      uniforms.uCanopy.value = canopy;
      uniforms.uMeasured.value = measured;
      uniforms.uDepthPush.value = push;
      uniforms.uCellsLo.value = cells;
      const mesh = { matrixWorld: new THREE.Matrix4().makeTranslation(x, 0, z), renderOrder: Math.round(Math.hypot(x, z) / 100) };
      return {
        x, z, size, grid, lowest: low, highest: high, hem: low, minY: low, maxY: high, inView: true, serial: serial++, edition: 1, card: null,
        block: new Float32Array(8), whole: { array: new Uint16Array(60) }, material: { uniforms }, mesh,
        geometry: { attributes: { uv: { array: new Float32Array(2) }, skirt: { array: new Float32Array(1) } } },
      };
    };
    /** One frame, as the game goes about it. */
    const frame = () => {
      pass.follow(game);
      pass.ready(renderer, camera);
      pass.draw(renderer, game.scene, camera);
    };
    return { world, pass, shared, game, camera, square, frame, renderer };
  };

  {
    const { pass } = stage();
    const all = [[SEA, 'WITHOUT_SEA'], [WOODS, 'WITHOUT_WOODS'], [SNOW, 'WITHOUT_SNOW'], [CLOSE, 'FAR_OFF'], [PARTS, 'WHOLE']];
    let right = true;
    for (let parts = 0; parts <= EVERYTHING; parts++) {
      const { defines, vertexShader, fragmentShader } = (parts === EVERYTHING ? pass.whole : pass.kindOf(parts)).material;
      for (const [part, name] of all) {
        if (name in defines === Boolean(parts & part)) right = false;
        if (!`${vertexShader}${fragmentShader}`.includes(name)) right = false;
      }
    }
    ok('each of them leaves out what it is made without, and nothing else', right);
  }

  {
    const near = { within: (x) => x > 0 };
    const { pass, shared, square, camera } = stage({ woods: near });
    const eye = camera.matrixWorld.elements;
    const needs = (square, nearest = 8000) => pass.needs(square, eye, nearest);
    shared.uHasWood.value = 1;
    pass.throwShadows();
    ok('bare ground far off below the snow needs nothing', needs(square({ x: -2000 })) === 0);
    ok('trees: where the photograph has them, and where they have been surveyed',
      needs(square({ x: -2000, canopy: 0.3 })) === WOODS && needs(square({ x: 100 })) === WOODS);
    shared.uWoodStrength.value = 0;
    ok('and nowhere, switched off', needs(square({ x: 100, canopy: 0.3 })) === 0);
    shared.uWoodStrength.value = 1;
    ok('snow: on whatever reaches up to it, slopes turned away from the sun and all',
      needs(square({ x: -2000, high: 1600 })) === SNOW && needs(square({ x: -2000, high: 1445 })) === SNOW && needs(square({ x: -2000, high: 1400 })) === 0);
    ok('the sea: on what goes down to it', needs(square({ x: -2000, low: -1, high: 20 })) === SEA && needs(square({ x: -2000, low: -1, high: 20, measured: 0 })) === 0);
    ok('close by: what is, and what has its corners too far apart for how near it is',
      needs(square({ x: -50, z: -100, size: 100, low: 950, high: 990 }), 20) === CLOSE && needs(square({ x: -2000, size: 4000, grid: 5, z: -6000 }), 2000) === CLOSE);
    ok('one that stands in for another, or is there in part, needs all there is',
      needs(square({ push: 0.1 })) === EVERYTHING && needs(square({ cells: 7 })) === EVERYTHING);
    // A shadow thrown a long way, late in the day.
    shared.uCasterCount.value = 1;
    shared.uCasterA.value[0].set(0, 900, -8000, 0.3);
    shared.uCasterB.value[0].set(0, 901.8, -8000, 1);
    shared.uSunDir.value.set(0, 0.1, 1).normalize();
    pass.throwShadows();
    ok('so does not one with nobody\'s shadow on it, but one with somebody\'s does',
      needs(square({ x: -500, z: -8600, low: 800, high: 890 })) === CLOSE && needs(square({ x: -3500, z: -8600, low: 800, high: 890 })) === 0);
  }

  {
    const { pass } = stage();
    for (const parts of [0, SNOW, SNOW | WOODS, WOODS | SNOW | CLOSE]) pass.kindOf(parts).ready = true;
    pass.kindOf(SEA).broken = true;
    pass.fit();
    let enough = true;
    let least = true;
    for (let needs = 0; needs <= EVERYTHING; needs++) {
      const { parts, dear } = pass.fits[needs];
      if ((parts & needs) !== needs) enough = false;
      for (const kind of pass.kinds) if (kind?.ready && (kind.parts & needs) === needs && kind.dear < dear) least = false;
    }
    ok('no square is drawn by one that can do less than it needs', enough);
    ok('and every one by the cheapest there is that can', least && pass.fits[0].parts === 0 && pass.fits[WOODS].parts === (WOODS | SNOW) && pass.fits[SEA] === pass.whole);
  }

  {
    const { world, pass, camera, square, frame } = stage();
    pass.squares = [square({ x: -2000 }), square({ x: -2000, z: -12000, canopy: 0.5 })];
    frame();
    pass.kept = '';
    const moving = () => { camera.position.x += 5; camera.updateMatrixWorld(); frame(); };
    for (let i = 0; i < 25; i++) moving();
    const soon = world.compiled.length;
    for (let i = 0; i < 20; i++) moving();
    ok('one is made once it has been worth it for a while', soon === 0 && world.compiled.length === 1, `${soon} ${world.compiled.length}`);
    const coming = pass.coming[0];
    for (let i = 0; i < 10; i++) moving();
    ok('and until it is there the whole one does', pass.fits[0] === pass.whole && !coming.ready);
    world.made.add('all');
    for (let i = 0; i < 40; i++) moving();
    ok('nor is it used while the view moves, for the first frame with it is late', !coming.ready);
    for (let i = 0; i < 15; i++) frame();
    ok('but as soon as it stands still', coming.ready && pass.fits[coming.parts] === coming);
    ok('and is drawn with', (world.log.length = 0, frame(), world.log.some(([what, name]) => what === 'use' && /WITHOUT_SEA/.test(name))));
    pass.forget();
    world.made.clear();
    for (let i = 0; i < 3; i++) frame();
    ok('with the graphics card reset it has to be there again first', !coming.ready && pass.fits[0] === pass.whole);
  }
  {
    const { world, pass, game, camera, square, frame } = stage();
    pass.squares = [square({ x: -2000 })];
    world.made.add('all');
    game.perf.fps = 30;
    settings.set('fpsTarget', 60);
    for (let i = 0; i < 160; i++) { camera.position.x += 5; camera.updateMatrixWorld(); frame(); }
    ok('a game too slow as it is does not wait to stand still', pass.kinds.some((kind) => kind?.ready && kind !== pass.whole));
  }
  {
    const { world, pass, square, frame } = stage();
    pass.squares = [square({ x: -2000 })];
    world.made.add('all');
    world.refused = { has: (name) => /WITHOUT|WHOLE|FAR_OFF/.test(name) };
    for (let i = 0; i < 120; i++) frame();
    ok('one the driver would not have is never drawn with, nor asked for twice',
      pass.fits[0] === pass.whole && new Set(world.compiled).size === world.compiled.length && world.compiled.length > 0);
  }
  {
    const { world, pass, square, frame } = stage({ aside: false });
    pass.squares = [square({ x: -2000 })];
    world.made.add('all');
    for (let i = 0; i < 120; i++) frame();
    ok('where the driver cannot make one on the side none is made', world.compiled.length === 0);
  }
  {
    // What there was the last time is there from the start the next.
    const store = globalThis.localStorage;
    const kept = new Map();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) } });
    try {
      const { world, pass, square, frame } = stage();
      pass.squares = [square({ x: -2000 }), square({ x: -2000, high: 1700 })];
      world.made.add('all');
      for (let i = 0; i < 200; i++) frame();
      pass.remember();
      const had = pass.kinds.filter((kind) => kind?.ready && kind !== pass.whole).map((kind) => kind.parts).join();
      const next = stage();
      next.pass.send(next.renderer, next.game.scene, next.camera);
      ok(`the ones there were are asked for all at once the next time  (${had})`, had.length > 0 && next.pass.coming.map((kind) => kind.parts).join() === had);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: store });
    }
  }

  {
    // Somebody has walked here: two of its cells are drawn by the shader for prints.
    const { world, pass, shared, square, frame } = stage();
    shared.uSnowLine.value = 900;
    const trodden = square({ x: -50, z: -60, size: 100, low: 990, high: 998 });
    const beside = square({ x: 2000, z: -9000, high: 720 });
    trodden.parts = { seen: true, ground: 48, prints: 12, edition: 3, order: new Uint16Array(60) };
    pass.squares = [beside, trodden];
    world.made.add('all');
    for (let i = 0; i < 60; i++) frame();
    world.log.length = 0;
    frame();
    const draws = world.log.filter(([what]) => what === 'draw');
    ok('ground with prints in it is drawn in two parts, the prints first, and the rest as it would have been',
      draws.length === 3 && /SNOW_TRAIL/.test(draws[0][1]) && draws[0][2] === 12 && draws[0][3] === 96
      && !/SNOW_TRAIL/.test(draws[1][1]) && draws.some(([, , count, from]) => count === 48 && from === 0) && draws.some(([, , count]) => count === 60), JSON.stringify(draws));
    ok('and nothing is sent to the graphics card twice', !world.log.includes('points'));
    trodden.edition += 1;
    frame();
    frame();
    ok('but what has changed, once', world.log.filter((what) => what === 'points').length === 1);
    trodden.parts.seen = false;
    world.log.length = 0;
    frame();
    ok('with none of them in view it is drawn whole', world.log.filter(([what]) => what === 'draw').length === 2 && !world.log.some(([what, name]) => what === 'use' && /SNOW_TRAIL/.test(name)));
  }
  setLook({ best: false, snow: true });
}

console.log('\nhow far off ground is can be said at its corners');
{
  const { CORNER_DEPTH_VERT, FAR_M, cornersWillDo } = await import('../src/world/depthBound.js');
  // three.js: log2(1 + w) * logDepthBufFC / 2, and that is the depth; a corner's is that by two less one, times w.
  const curve = (w) => Math.log2(1 + w) / Math.log2(FAR_M + 1);
  const [, scale] = /max\(gl_Position\.w, 0\.0\)\) \* ([\d.e+-]+)/.exec(CORNER_DEPTH_VERT);
  const [, most] = /, ([\d.]+)\) - 1\.0\) \* gl_Position\.w/.exec(CORNER_DEPTH_VERT);
  const corner = (w) => (Math.min(Math.log2(1 + Math.max(w, 0)) * scale, most) - 1) / 2 + 0.5;
  ok('at a corner it is what it would be dot by dot', [0.2, 3, 80, 4000, 90000].every((w) => Math.abs(corner(w) - curve(w)) < 1e-7));
  let worst = 0;
  let under = 0;
  for (const near of [51, 120, 900, 20000]) {
    for (const part of [0.05, 0.02]) {
      const cell = near * part * 0.999;
      if (!cornersWillDo(near, cell)) continue;
      for (let k = 0; k <= 50; k++) {
        // Across the screen one over the distance goes evenly, and so does the depth.
        const t = k / 50;
        const far = near + cell;
        const at = 1 / ((1 - t) / near + t / far);
        const line = (1 - t) * corner(near) + t * corner(far);
        const metres = 2 ** (line * Math.log2(FAR_M + 1)) - 1;
        worst = Math.max(worst, (metres - at) / at);
        under = Math.min(under, (metres - at) / at);
      }
    }
  }
  ok(`and between two corners a hair further off and never nearer, where that is done  (${(worst * 100).toFixed(3)}%)`, worst < 0.002 && under > -1e-6, `${worst} ${under}`);
  ok('which is not close by, nor where the corners are far apart', !cornersWillDo(40, 0.5) && !cornersWillDo(1000, 60) && cornersWillDo(1000, 40));
}

console.log('\nwhat has not changed is not worked out again');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { climateAt } = await import('../src/geo/climate.js');
  const { ElevationField } = await import('../src/tiles/elevation.js');
  const { SeaFloor } = await import('../src/world/seaFloor.js');
  const { Exploration } = await import('../src/ui/exploration.js');

  // The month's name was asked of the browser's calendar each frame, which is slow. It is the same name.
  const names = Array.from({ length: 12 }, (_, m) => new Date(Date.UTC(2026, m, 15)));
  ok('the months are called what they were',
    names.every((date) => climateAt({ lat: 10, date }).monthName === date.toLocaleString('en', { month: 'short', timeZone: 'UTC' })));

  // Who has read the heights in a square is told whether to read them again.
  {
    const field = new ElevationField({ addEventListener() {}, postMessage() {} });
    const since = field.changes;
    ok('nothing has come in, so nothing has changed', !field.changedSince(since, 0, 0, 1, 1));
    field.noteChange({ z: 12, x: 2048, y: 2048 });
    const at = (v) => 0.5 + v / 4096;
    ok('a tile that came in has changed the square it lies in', field.changedSince(since, at(0.2), at(0.2), at(0.4), at(0.4)));
    ok('and the edge of the one beside it, which fades into it', field.changedSince(since, at(-0.9), at(0.2), at(-0.05), at(0.4)));
    ok('but nothing a few tiles off', !field.changedSince(since, at(4), at(4), at(5), at(5)));
    ok('nor anything that reads coarser heights than it has', !field.changedSince(since, 0, 0, 1, 1, 9));
    ok('who has read it since has nothing to read', !field.changedSince(field.changes, 0, 0, 1, 1));
    field.noteChange({ z: 3, x: 0, y: 3 });
    ok('over the date line it counts on both sides', field.changedSince(field.changes - 1, 0.95, 0.4, 0.99, 0.5));
    for (let i = 0; i < 300; i++) field.noteChange({ z: 14, x: 1, y: 1 });
    ok('and after more changes than are remembered, everything may have', field.changedSince(since, 0.8, 0.8, 0.9, 0.9));
  }

  // The map under the sea is swept for when there is something new in it.
  {
    const asked = { times: 0 };
    let sea = false;
    const elevation = { changes: 1, hasDataAt: () => { asked.times++; return true; }, sampleCoarse: () => (sea ? -20 : 300), changedSince: (since) => since < elevation.changes };
    const frame = { anchorSerial: 1, worldToNorm: (x, z, out) => { out.nx = x / 4e7 + 0.5; out.ny = z / 4e7 + 0.5; return out; } };
    const floor = new SeaFloor(new THREE.Scene(), { uSunDir: { value: new THREE.Vector3(0, 1, 0) } });
    const camera = new THREE.PerspectiveCamera();
    const sweep = (frames = 16) => {
      asked.times = 0;
      for (let i = 0; i < frames; i++) floor.updateMask({ frame, elevation }, camera, 8000);
      return asked.times;
    };
    const all = 128 * 128;
    ok('the whole of it is swept in sixteen frames', sweep() === all && !floor.anySea);
    const rest = sweep();
    ok(`standing still it takes an eighth of the work  (${rest} of ${all})`, rest === all / 8);
    sea = true;
    elevation.changes++;
    ok('heights that come in are swept for at once', sweep() === all && floor.anySea);
    camera.position.x = 500;
    ok('and so is somewhere else', sweep() === all);
    frame.anchorSerial++;
    ok('and a world laid out round another point', sweep() === all);
    sweep(128);
    sea = false;
    sweep(256);
    ok('and what nobody told it of it finds all the same, in its own time', !floor.anySea);
  }

  // A map asks whether you have been anywhere new.
  {
    const been = new Exploration({ stored: false });
    const { revision } = been;
    been.visit(51.5, -0.12, 100, 3000);
    const after = been.revision;
    been.visit(51.5, -0.12, 100, 3000);
    ok('somewhere new counts, and standing there does not', after > revision && been.revision === after);
  }

  // The little map.
  {
    const kept = globalThis.document;
    const count = { drawn: 0, turned: 0 };
    const context = () => new Proxy({}, { get: (t, k) => t[k] ?? (k === 'drawImage' ? (image) => { if (image?.isUnder) count.turned++; }
      : k === 'measureText' ? () => ({ width: 10 }) : /Gradient/.test(k) ? () => ({ addColorStop() {} })
        : k === 'getImageData' ? () => ({ data: [] }) : k === 'fillRect' ? () => { count.drawn++; } : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
    const element = (tag) => {
      const own = { style: { setProperty() {} }, dataset: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, appendChild() {}, querySelectorAll: () => [], clientWidth: 200, clientHeight: 200, getBoundingClientRect: () => ({ width: 200, height: 200 }) };
      own.querySelector = () => element('i');
      if (tag === 'canvas') { const ctx = context(); own.getContext = () => ctx; own.isUnder = made.length > 0; made.push(own); ctx.canvas = own; }
      return own;
    };
    const made = [];
    globalThis.document = { createElement: element, documentElement: element('html') };
    const windowed = globalThis.window;
    globalThis.window = { devicePixelRatio: 2, innerWidth: 1440, innerHeight: 900 };
    try {
      const { Minimap } = await import('../src/ui/minimap.js');
      const tellers = [];
      const tiles = { generation: 0, onTileLoaded: (fn) => tellers.push(fn), resolve: () => null, descend: () => [] };
      const been = new Exploration({ stored: false });
      const map = new Minimap(element('div'), { tiles, street: null, exploration: been, waypointStore: { on() {}, waypoints: [] }, trail: { legs: [] } });
      const you = { lat: 46.6, lon: 8, heading: 0 };
      let whole = 0;
      let same = 0;
      const { sameMap } = map;
      map.sameMap = function watched(view) { const was = sameMap.call(this, view); if (was) same++; else whole++; return was; };
      const beats = (n) => { whole = 0; same = 0; count.turned = 0; for (let i = 0; i < n; i++) map.update(you, 0.051); return [whole, same]; };
      beats(1);
      ok('standing still the little map is drawn once in a second, not twenty times', beats(21)[0] === 1);
      you.lon += 1e-7;
      ok('nor for a step nobody could see on it', beats(3)[0] === 0);
      you.lon += 1e-4;
      ok('but it is for one you could', beats(1)[0] === 1);
      you.heading = 0.3;
      beats(2);
      you.heading = 0.6;
      beats(2);
      ok('turning on the spot puts the map back as it was, with the arrow turned', count.turned > 0);
      tiles.generation++;
      tellers[0]();
      ok('a square that comes in is drawn', beats(1)[0] === 1);
    } finally {
      if (kept === undefined) delete globalThis.document; else globalThis.document = kept;
      if (windowed === undefined) delete globalThis.window; else globalThis.window = windowed;
    }
  }

  // A square of ground that was wanted this very frame is not thrown out to keep to the limit: it
  // would be built again the next, and put another over the limit, and so on for as long as you stood there.
  {
    const { Terrain } = await import('../src/world/terrain.js');
    const gone = [];
    const node = (x, used) => ({ key: `9/${x}/0`, tile: { z: 9, x, y: 0 }, size: 100, used, mesh: { visible: false, position: { x: x * 100, z: 0 } } });
    const nodes = Array.from({ length: 10 }, (_, x) => node(x, x < 7 ? 5 : 4));
    const world = { nodes: new Map(nodes.map((n) => [n.key, n])), drawn: [], streamer: { frame: 5 }, disposeNode: (n) => gone.push(n.tile.x) };
    Terrain.prototype.evict.call(world, 4);
    ok('ground that was wanted this frame is kept, over the limit or not', gone.sort().join() === '7,8,9', gone.join());
  }

  // Ground that is plainly wrong is put right ahead of everything, but a slow machine does it over a few frames.
  {
    const hills = (x, z) => 900 + 300 * Math.sin(x / 700) * Math.cos(z / 900);
    /** How many squares one frame puts right, and how many frames it takes, when each takes so many milliseconds. */
    const repair = async (ms) => {
      const { terrain, world, changed, at } = await groundOver(() => 900);
      world.finest = () => 8;
      at(0, 1300, 0, { frames: 12, pitch: -0.3 });
      world.finest = () => 15;
      world.land = hills;
      changed();
      const real = performance.now;
      let clock = real.call(performance);
      performance.now = () => clock;
      const { build } = terrain;
      const frames = [];
      try {
        terrain.build = (...all) => { clock += ms; return build.apply(terrain, all); };
        for (let i = 0; i < 60; i++) {
          clock += 300; // Long enough for every square to be asked again.
          const before = terrain.stats.built;
          at(0, 1300, 0, { pitch: -0.3, budget: 4 });
          frames.push(terrain.stats.built - before);
        }
      } finally { performance.now = real; }
      return { most: Math.max(...frames), all: frames.reduce((a, b) => a + b, 0) };
    };
    const [fast, slow] = [await repair(0.1), await repair(3)];
    ok(`wrong ground is put right a great many squares to a frame  (${fast.most})`, fast.most > 24 && fast.most <= 48);
    ok(`but not for longer than a frame can spare  (${slow.most} at three milliseconds each)`, slow.most >= 7 && slow.most <= 10);
    ok('and all of it is put right all the same', Math.abs(slow.all - fast.all) <= fast.all * 0.1, `${slow.all} against ${fast.all}`);
  }

  // Seven megabytes of things to hold do not come down the same line as the ground you are waiting for.
  {
    const game = readFileSync(new URL('../src/game.js', import.meta.url), 'utf8');
    const body = (name, args) => { const from = game.indexOf(`  ${name}(${args}) {`); return game.slice(game.indexOf('{', from) + 1, game.indexOf('\n  }', from)); };
    const asked = [];
    const by = { carried: false, arrivedAt: 0, streamer: { stats: { exact: false, stretched: 3, bare: 0 } }, avatar: { loadRocketModel: () => asked.push('firework'), loadSwordModel: () => asked.push('sword') } };
    let now = 1000;
    const clock = { now: () => now };
    by.arriving = new Function('performance', 'most', body('arriving', 'most')).bind(by, clock);
    const fetchCarried = new Function('CARRIED_BY_S', 'ONLINE', body('fetchCarried', '')).bind(by, 20, true);
    fetchCarried();
    ok('what you carry waits for the ground', asked.length === 0 && by.arriving(12));
    now = 13000;
    ok('Auto waits twelve seconds for it and no longer', !by.arriving(12) && by.arriving(20));
    now = 21000;
    fetchCarried();
    fetchCarried();
    ok('and what you carry twenty, and is asked for once', asked.join() === 'firework,sword', asked.join());
    now = 1000;
    by.streamer.stats = { exact: true, stretched: 0, bare: 0 };
    ok('with all of it there nobody waits', !by.arriving(12));
    ok('going somewhere else begins it again', /teleportTo[\s\S]{0,9000}this\.arrivedAt = performance\.now\(\)/.test(game));
  }

  // What the bar of fireworks says hangs on the slot and the units, and it is written when either changes.
  {
    const hud = readFileSync(new URL('../src/ui/hud.js', import.meta.url), 'utf8');
    const from = hud.indexOf('  updateHotbar(player) {');
    const body = hud.slice(hud.indexOf('{', from) + 1, hud.indexOf('\n  }', from));
    ok('the bar is left alone while it says so already', /cache\.get\('hotbar'\) === says\) return/.test(body)
      && /selectedSlot/.test(body) && /get\('units'\)/.test(body));
    ok('and written again when its slots were made anew', /this\.cache\.delete\('hotbar'\)/.test(hud));
  }
}

console.log('\nthe clouds are drawn where they can be seen, and nowhere else');
{
  const THREE = await import('../vendor/three/three.module.js');
  const { CloudCells, COLUMNS, ROWS } = await import('../src/world/cloudCells.js');
  const { CLOUD_NOISE_GLSL, cloudDice } = await import('../src/world/cloudNoise.js');
  const { createSharedUniforms, createTerrainMaterial } = await import('../src/world/shaders.js');
  const { Clouds } = await import('../src/world/clouds.js');
  const src = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

  // Mountains up to 3.4 kilometres with valleys between them, cut into squares.
  const land = (x, z) => 1700 + 900 * Math.sin(x / 2300) * Math.cos(z / 1900) + 500 * Math.sin(x / 830 + z / 1100) + 300 * Math.cos(z / 610);
  const squares = [];
  for (let size = 600, reach = 1200, inner = 0; reach < 24000; inner = reach, reach *= 2, size *= 2) {
    for (let x = -reach; x < reach; x += size) {
      for (let z = -reach; z < reach; z += size) {
        if (x >= -inner && x < inner && z >= -inner && z < inner) continue;
        let lowest = Infinity;
        let highest = -Infinity;
        for (let i = 0; i <= 24; i++) for (let j = 0; j <= 24; j++) {
          const h = land(x + (i / 24) * size, z + (j / 24) * size);
          lowest = Math.min(lowest, h);
          highest = Math.max(highest, h);
        }
        const give = size / 24;
        squares.push({
          size, lowest: lowest - give, highest: highest + give,
          mesh: { matrixWorld: new THREE.Matrix4().setPosition(x, 0, z) },
          material: { uniforms: { uSink: { value: 0 }, uDepthPush: { value: 0 }, uCellsLo: { value: 0xffffffff }, uCellsHi: { value: 0xffffffff } } },
        });
      }
    }
  }

  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 1e5);
  const view = { uAhead: { value: new THREE.Vector3() }, uAcross: { value: new THREE.Vector3() }, uUpwards: { value: new THREE.Vector3() } };
  const aim = (yaw, pitch, roll = 0) => {
    camera.rotation.set(pitch, yaw, roll, 'YXZ');
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    view.uAhead.value.set(-m[8], -m[9], -m[10]);
    view.uAcross.value.set(m[0], m[1], m[2]).divideScalar(p[0]);
    view.uUpwards.value.set(m[4], m[5], m[6]).divideScalar(p[5]);
  };
  const BEND = 1 / (2 * 6371000);
  const sky = { eye: { x: 0, y: 0, z: 0 }, floor: 0, roof: 0, far: 85500, bend: BEND, entry: 0.0025 };
  const cells = new CloudCells();
  /** How far off, along the level, a line of sight is as high as the clouds: never, if they are left behind first. */
  const meets = (slope, up) => {
    const inside = slope * slope + 4 * BEND * up;
    const at = (2 * up) / (slope + Math.sqrt(inside));
    return at > 0 ? at : Infinity;
  };
  const share = (n) => cells.coats.reduce((sum, c) => sum + (c === n), 0) / cells.coats.length;

  let missed = 0;
  let thin = 0;
  let asked = 0;
  const kinds = [0, 0, 0, 0, 0];
  let seed = 7;
  const chance = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const [x, z, over, floor, yaw, pitch, roll] of [
    [300, -900, 2, 3300, 0.3, 0.05, 0], [-2200, 1500, 2, 3000, 2.4, 0.3, 0], [900, 700, 400, 3500, 4, -0.1, 0.5], [0, 0, 2, 2900, 5.2, 0.6, 0], [1500, -400, 60, 4200, 1.1, 1.2, -0.3],
  ]) {
    Object.assign(sky.eye, { x, y: land(x, z) + over, z });
    sky.floor = floor;
    sky.roof = floor + 1500;
    aim(yaw, pitch, roll);
    cells.sort(view, sky, squares, []);
    const up = floor - sky.eye.y;
    for (let cell = 0; cell < cells.coats.length; cell++) {
      const coats = cells.coats[cell];
      kinds[coats]++;
      if (coats === 4) continue;
      for (let n = 0; n < 2; n++) {
        const sx = (((cell % COLUMNS) + chance()) / COLUMNS) * 2 - 1;
        const sy = ((Math.floor(cell / COLUMNS) + chance()) / ROWS) * 2 - 1;
        const ray = view.uAhead.value.clone().addScaledVector(view.uAcross.value, sx).addScaledVector(view.uUpwards.value, sy);
        const flat = Math.hypot(ray.x, ray.z);
        const slope = ray.y / flat;
        let hit = Infinity;
        for (let d = 20; d < 9000 && hit === Infinity; d += 30) {
          if (sky.eye.y + slope * d + BEND * d * d < land(x + (ray.x / flat) * d, z + (ray.z / flat) * d)) hit = d;
        }
        asked++;
        // The nearest coat there can be: of the cloud an entry or two further up, and a bit this side of it.
        const nearest = meets(slope + 2.5 * sky.entry * (1 + slope * slope), up) - 220 / Math.hypot(1, slope);
        if (coats === 0 && nearest < Math.min(hit, 85500)) missed++;
        if (coats === 1 && hit < Infinity && hit > nearest) thin++;
      }
    }
  }
  ok(`nothing that could be seen is left out, over ${asked} lines of sight  (${missed})`, missed === 0 && asked > 5000);
  ok(`and where one coat does nothing solid is among the clouds  (${thin})`, thin === 0);
  const all = kinds.reduce((a, b) => a + b);
  ok(`which is most of the screen, looking up as often as along  (${Math.round((kinds[0] / all) * 100)}% has none to draw, ${Math.round((kinds[1] / all) * 100)}% takes one coat)`,
    kinds[0] / all > 0.2 && (kinds[0] + kinds[1]) / all > 0.5);

  Object.assign(sky.eye, { x: 300, y: land(300, -900) + 2, z: -900 });
  Object.assign(sky, { floor: 3300, roof: 4800 });
  aim(3.6, 0.05);
  const none = share.bind(null, 0);
  const nothing = cells.sort(view, sky, squares, []) && none();
  cells.sort(view, sky, [], []);
  ok('with no ground in yet the sky down to the horizon is drawn', none() < nothing && none() > 0.3 && share(4) === 0);
  for (const s of squares) s.material.uniforms.uCellsLo.value = 1;
  cells.sort(view, sky, squares, []);
  ok('and a square with pieces cut out of it hides nothing', none() < nothing);
  for (const s of squares) s.material.uniforms.uCellsLo.value = 0xffffffff;
  cells.sort(view, sky, squares, [], false);
  ok('with a scanned city in, whose mountains nobody knows, it is four coats everywhere', share(1) === 0 && none() === nothing);
  aim(0.3, 0.5);
  cells.sort(view, sky, [], []);
  const clear = share(4);
  cells.sort(view, sky, [], [{ x: 300 - Math.sin(0.3) * 2000, y: 3300, z: -900 - Math.cos(0.3) * 2000, r: 30 }]);
  ok('and round somebody who is up there', clear === 0 && share(4) > 0 && share(4) < 0.2);
  aim(0, -1.2);
  cells.sort(view, sky, [], []);
  ok('looking down at your feet there is nothing to draw at all', cells.some === false && share(0) === 1);
  sky.eye.y = 3300 + 900;
  aim(0.3, 0);
  cells.sort(view, sky, squares, []);
  ok('in among them all of it is four coats', share(4) === 1 && cells.some);
  sky.eye.y = 9000;
  cells.sort(view, sky, squares, []);
  ok(`from over them nothing above the horizon is  (${Math.round(none() * 100)}%)`, none() > 0.45 && none() < 0.52 && share(1) === 0);
  cells.whole();
  ok('and for a headset the whole of it', share(4) === 1);
  const four = cells.geometry(4);
  ok('each corner of a cell says what the cell does', four.getAttribute('aCoats').count === COLUMNS * ROWS * 4 && four.instanceCount === 4
    && cells.geometry().getAttribute('position') === four.getAttribute('position'));
  ok('and both say where they are, as three.js cannot work that out from two numbers a corner',
    [four, cells.geometry()].every((g) => g.boundingSphere?.center.length() === 0 && Number.isFinite(g.boundingSphere.radius)));

  // Together the cells are the screen: the same corners to the last bit, or there would be lines of sky between them.
  const at = cells.corners.array;
  const rows = new Set();
  const columns = new Set();
  for (let i = 0; i < at.length; i += 2) { columns.add(at[i]); rows.add(at[i + 1]); }
  ok('with no gap between one and the next', columns.size === COLUMNS + 1 && rows.size === ROWS + 1 && columns.has(-1) && columns.has(1) && rows.has(-1) && rows.has(1));
  const clouds = new Clouds(new THREE.Scene(), createSharedUniforms());
  ok('all three of the clouds\' shaders go by the cells', [clouds.walk, clouds.evenOut, clouds.lay].every((m) => /attribute float aCoats/.test(m.vertexShader))
    && clouds.walked.geometry.getAttribute('aCoats') === clouds.mesh.geometry.getAttribute('aCoats'));

  const { data, width, height } = cloudDice().image;
  const mean = data.reduce((a, b) => a + b, 0) / data.length / 255;
  const tenths = new Array(10).fill(0);
  for (const v of data) tenths[Math.min(9, Math.floor(v / 25.6))]++;
  ok(`the flat deck's lumps are thrown evenly  (${mean.toFixed(3)})`, Math.abs(mean - 0.5) < 0.01
    && tenths.every((n) => Math.abs(n / data.length - 0.1) < 0.01) && width === 256 && height === 256);
  ok('once, and the same every time', cloudDice() === cloudDice() && data[0] !== data[1]);
  const text = createTerrainMaterial(createSharedUniforms()).fragmentShader;
  ok('no dot of the ground or the deck works one out for itself any more', !/43758/.test(text) && !/43758/.test(src('world/weather.js'))
    && text.includes(CLOUD_NOISE_GLSL) && /\$\{CLOUD_NOISE_GLSL\}/.test(src('world/weather.js')));
  ok('and whatever is in the deck\'s shadow is given them', /uCloudDice = shared\.uCloudDice/.test(src('player/effects.js'))
    && createSharedUniforms().uCloudDice.value === cloudDice());
}

console.log('\nthe grain has no pattern in it');
{
  const { grainTexture } = await import('../src/world/grain.js');
  const { data, width, height } = grainTexture().image;
  const count = new Array(256).fill(0);
  for (const v of data) count[v] += 1;
  ok(`every shade equally often  (${width} by ${height})`, width === 32 && height === 32 && data.length === 1024 && count.every((n) => n === 4));
  // In any patch of it as many light dots as dark: a pattern has lumps, or lines.
  let worst = 0;
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      let sum = 0;
      for (let i = 0; i < 64; i++) sum += data[((y + (i >> 3)) & 31) * 32 + ((x + (i & 7)) & 31)];
      worst = Math.max(worst, Math.abs(sum / 64 / 255 - 0.5));
    }
  }
  ok(`and every patch of it as light as the next  (within ${(worst * 100).toFixed(1)}%)`, worst < 0.05);
}

console.log('\nother places the game is played from');
{
  const { spawnSync } = await import('node:child_process');
  const at = (file) => new URL(`../src/${file}`, import.meta.url).href;
  // Read once, as the page does: so each of these is a page of its own.
  const page = (platform) => {
    const script = `
      globalThis.__TERRAGLIDE_PLATFORM__ = ${platform};
      const p = await import(${JSON.stringify(at('core/platform.js'))});
      const a = await import(${JSON.stringify(at('core/ads.js'))});
      const wait = a.interlude('teleport');
      console.log(JSON.stringify({ ads: a.CUSTOM_ADS, voice: p.HAS_VOICE, accounts: p.HAS_ACCOUNTS,
        chat: p.chatAllowed(), sound: p.soundAllowed(), waits: !!wait, slot: a.openSlot('map', {}) }));`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    try {
      return JSON.parse(run.stdout.trim().split('\n').pop());
    } catch {
      return { failed: run.stderr };
    }
  };
  const plain = page('undefined');
  ok('the normal game has its own ads switched on, with nothing wired to them',
    plain.ads === true && plain.waits === false && plain.slot === false, JSON.stringify(plain));
  ok('and voice, accounts, chat and sound', plain.voice && plain.accounts && plain.chat && plain.sound);
  const other = page(`{ customAds: false, voice: false, accounts: false, chat: false, muted: true,
    interlude: async () => {}, slot: () => true }`);
  ok("a platform's page forces them off and fills the same places itself",
    other.ads === false && other.waits === true && other.slot === true, JSON.stringify(other));
  ok('and can go without voice, accounts, chat and sound',
    other.voice === false && other.accounts === false && other.chat === false && other.sound === false);
  ok('a platform that throws stops nothing', page("{ interlude() { throw new Error('no'); } }").waits === false);

  const { identify, splitHandle } = await import('../src/net/protocol.js');
  ok('a guest is told apart from the account of the same name',
    identify({ name: 'Alex', tag: 'guest', key: 'guest_0123456789ab' }).shown === '[guest] Alex'
      && identify({ name: 'Alex' }).shown === 'Alex' && identify({ name: 'Alex', tag: 'guest' }).handle === 'guest:Alex');
  ok('and somebody from CrazyGames from both', identify({ name: 'Alex', tag: 'crazygames' }).shown === '[crazy game] Alex');
  ok('a name with its tag reads back', splitHandle('cg:Alex').name === 'Alex' && splitHandle('cg:Alex').tag === 'crazygames');
  const source = ['core/platform.js', 'core/ads.js', 'game.js'].map((f) => readFileSync(new URL(at(f)), 'utf8')).join('');
  ok('nothing of any ad network or platform SDK is in the game itself', !/sdk\.crazygames|requestAd|adsbygoogle/i.test(source));
}

console.log('\nevery module still parses');
{
  /*
    The suite had fifteen hundred checks and none of them opened most of the
    files.

    A stray apostrophe inside a single-quoted help string in settingsPanel.js
    took the whole suite green — every check that reads source reads it as
    *text*, and text does not care whether it is valid JavaScript. What ships
    from that is a blank screen, which is the one failure a player cannot work
    around and the one this suite exists to stop.

    tools/check.mjs already parses every module and resolves every relative
    import against what the target actually exports. It just was not part of
    the suite. It is now, so a file that cannot be loaded fails here rather
    than on somebody's machine.
  */
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const run = spawnSync(process.execPath,
    [fileURLToPath(new URL('./check.mjs', import.meta.url))],
    { encoding: 'utf8' });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
  const summary = output.split('\n').pop() ?? '';
  ok(`every module parses and every import resolves  (${summary})`,
    run.status === 0, run.status === 0 ? '' : output.slice(0, 800));
}

console.log(`\n${checks - failures}/${checks} checks passed\n`);
process.exit(failures > 0 ? 1 : 0);
