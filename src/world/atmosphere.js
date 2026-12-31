import { clamp, smoothstep } from '../core/math.js';

/**
 * Earth's air, worked out rather than painted.
 *
 * The sky was two colours and a curve between them: a zenith, a horizon, and a
 * warm patch round the sun. That has the right shape and nothing else — the
 * real sky is deep blue opposite the sun and pale beside it, goes from orange
 * through green to blue up one side of a sunset, darkens as you climb, and
 * every one of those is the same thing happening: sunlight knocked sideways by
 * air on its way to you.
 *
 * So that is what is worked out here. The air is the standard one: molecules
 * thinning by half every five and a half kilometres, which scatter blue six
 * times as well as red; dust and haze thinning five times as fast, which
 * scatter every colour and mostly forwards; and a layer of ozone at twenty-five
 * kilometres, which is what keeps the top of a twilight sky blue. Light that
 * has bounced more than once is added the way Hillaire does it (A Scalable and
 * Production Ready Sky and Atmosphere Rendering Technique, 2020): one small
 * table of how bright the air is with light that has already been scattered.
 *
 * It comes out as a table of the whole sky, seen from where you are: how high
 * you look up one side, how far round from the sun along the other. Two
 * thousand entries, worked out on the processor a few rows a frame whenever the
 * sun or your height has really moved, and read by everything that needs to
 * know what colour the air is: the sky itself, the haze over far ground, the
 * sea's reflection, the clouds. One table, so a far hill fades into exactly the
 * sky behind it.
 *
 * No three.js in here and nothing drawn: numbers in, numbers out, so the tests
 * can ask it what colour a sunset is.
 */

/* ------------------------------------------------- the air, in kilometres */

const GROUND_KM = 6371;
const TOP_KM = GROUND_KM + 100;
/**
 * How much each kilometre of sea-level air scatters out of red, green, blue.
 * Taken at the wavelengths a screen's own three colours stand for, as the ozone
 * below is: read at the red of a ruby laser instead, ozone hardly touches red
 * at all and every twilight comes out pink overhead.
 */
export const RAYLEIGH = [0.0062, 0.0128, 0.0305];
const RAYLEIGH_HEIGHT = 8;
/** Dust and haze: scatters every colour, blue a little more, and swallows some. */
const MIE = [0.0056, 0.006, 0.0067];
const MIE_LOSS = [0.0062, 0.0069, 0.0085];
const MIE_HEIGHT = 1.2;
/**
 * What an evening has in its air besides: haze, for each kilometre at sea level,
 * and how many kilometres up it is mixed.
 *
 * The dust above is that of the cleanest air there is, with a hundredth part of the
 * light lost to it on the way down, and by day it is what leaves the sky as blue as
 * the photograph wants it. It also left the sun six degrees up as white as noon's,
 * in a noon sky. The air over land takes an eighth on an ordinary clear day, a day's
 * warmth has carried it up two or three kilometres, and light that low comes through
 * nine times as much of it: that is the gold in golden hour. So it comes in as the
 * sun goes down, and the dusk after it has the clean air's colours again.
 */
const HAZE = [0.033, 0.05, 0.075];
const HAZE_LOSS = [0.037, 0.055, 0.083];
const HAZE_HEIGHT = 2.5;
/** Most of the light haze turns aside goes on much as it was going, and might as well have been let by. This much does not. */
const HAZE_TURNS = 0.4;
/** How much of that is thrown towards you and how much comes to you after going round, for as many bounces as there are on so long a way. */
const HAZE_GLOW = 0.24;
const HAZE_ROUND = 1.3;
/** With the sun in the picture an eye closes a little, and there is colour round it. */
const EVENING_SHADE = 0.2;
/** And nothing but the sun is white: the brightest there is of anything else, on the scale it is shown at. */
const EVENING_MOST = 1.9;
const evening = (altDeg) => smoothstep(18, 8, altDeg) * smoothstep(-2, 3, altDeg);
/** Ozone only swallows, orange most of all. A layer centred on 25 km. */
const OZONE = [0.0016, 0.00175, 0.00007];
/** How much light the ground throws back up into the air, on average. */
const GROUND_ALBEDO = 0.3;

/**
 * The sun's own colour, chosen so sunlight that has come down through the air
 * at forty-five degrees is white: that is what a camera set for daylight, and
 * an eye that has been outdoors a while, make of it.
 */
const SUN_COLOUR = [1.0, 1.03, 1.24];

/** How tightly dust throws light forwards. */
export const MIE_FORWARD = 0.78;

const PI4 = 4 * Math.PI;
const rayleighDensity = (h) => Math.exp(-h / RAYLEIGH_HEIGHT);
const mieDensity = (h) => Math.exp(-h / MIE_HEIGHT);
const hazeDensity = (h) => Math.exp(-h / HAZE_HEIGHT);
/** Kilometres of haze as thick as it is at sea level between the sun and where it is this `dense`, by the sine of the sun's height there. */
const hazeAbove = (dense, mu) => (dense * HAZE_HEIGHT) / Math.max(0.002, mu + 0.0158 * Math.exp(-18 * mu));
const ozoneDensity = (h) => Math.max(0, 1 - Math.abs(h - 25) / 15);

/** Kilometres from height radius `r` to the top of the air, looking along `mu`. */
function toTop(r, mu) {
  return -r * mu + Math.sqrt(Math.max(0, r * r * (mu * mu - 1) + TOP_KM * TOP_KM));
}

/** Kilometres to the ground along `mu`, or -1 when the ray misses it. */
function toGround(r, mu) {
  if (mu >= 0) return -1;
  const inside = r * r * (mu * mu - 1) + GROUND_KM * GROUND_KM;
  return inside < 0 ? -1 : -r * mu - Math.sqrt(inside);
}

/** The sine of the horizon's height from `km` up: nought at sea level, below it from a height. */
export function horizonSine(km) {
  const s = GROUND_KM / (GROUND_KM + Math.max(0, km));
  return -Math.sqrt(Math.max(0, 1 - s * s));
}

/* ------------------------------------------- how much light gets through */

const T_MU = 96;
const T_R = 32;
const RIM = Math.sqrt(TOP_KM * TOP_KM - GROUND_KM * GROUND_KM);

/**
 * What is left of light that has come in from space to a point, by how high the
 * point is and how high the light stands there. Laid out so the entries crowd
 * towards the horizon, where all the change is.
 */
function transmittanceTable() {
  const table = new Float32Array(T_MU * T_R * 3);
  const STEPS = 48;
  for (let j = 0; j < T_R; j++) {
    const rho = RIM * (j / (T_R - 1));
    const r = Math.sqrt(rho * rho + GROUND_KM * GROUND_KM);
    const near = TOP_KM - r;
    const far = rho + RIM;
    for (let i = 0; i < T_MU; i++) {
      const d = near + (far - near) * (i / (T_MU - 1));
      const mu = d <= 0 ? 1 : clamp((RIM * RIM - rho * rho - d * d) / (2 * r * d), -1, 1);
      let ray = 0;
      let mie = 0;
      let ozone = 0;
      const dt = d / STEPS;
      for (let k = 0; k < STEPS; k++) {
        const t = (k + 0.5) * dt;
        const h = Math.max(0, Math.sqrt(t * t + 2 * r * mu * t + r * r) - GROUND_KM);
        ray += rayleighDensity(h) * dt;
        mie += mieDensity(h) * dt;
        ozone += ozoneDensity(h) * dt;
      }
      const at = (j * T_MU + i) * 3;
      for (let c = 0; c < 3; c++) table[at + c] = Math.exp(-(RAYLEIGH[c] * ray + MIE_LOSS[c] * mie + OZONE[c] * ozone));
    }
  }
  return table;
}

let transmittance = null;

/** Sunlight left at radius `r` with the sun's height there `mu` (a sine). Into `out`. */
function sunlightAt(r, mu, out) {
  // The disc is half a degree across, so it sets over a moment rather than at once.
  const edge = -Math.sqrt(Math.max(0, 1 - (GROUND_KM / r) * (GROUND_KM / r)));
  const up = smoothstep(edge - 0.0047, edge + 0.0047, mu);
  if (up <= 0) {
    out[0] = out[1] = out[2] = 0;
    return;
  }
  const rho = Math.sqrt(Math.max(0, r * r - GROUND_KM * GROUND_KM));
  const near = TOP_KM - r;
  const far = rho + RIM;
  const x = clamp((toTop(r, mu) - near) / Math.max(1e-6, far - near), 0, 1) * (T_MU - 1);
  const y = clamp(rho / RIM, 0, 1) * (T_R - 1);
  const i = Math.min(T_MU - 2, x | 0);
  const j = Math.min(T_R - 2, y | 0);
  const fx = x - i;
  const fy = y - j;
  const a = (j * T_MU + i) * 3;
  const b = a + T_MU * 3;
  for (let c = 0; c < 3; c++) {
    const top = transmittance[a + c] * (1 - fx) + transmittance[a + 3 + c] * fx;
    const low = transmittance[b + c] * (1 - fx) + transmittance[b + 3 + c] * fx;
    out[c] = (top * (1 - fy) + low * fy) * up;
  }
}

/* -------------------------------------------- light that bounced already */

const M_SUN = 24;
const M_R = 12;

/** Where a height sits along the bounced-light table: crowded towards the ground. */
const mRow = (km) => Math.sqrt(clamp(km / 100, 0, 1)) * (M_R - 1);
const mCol = (mu) => clamp((mu + 0.3) / 1.3, 0, 1) * (M_SUN - 1);

/**
 * How bright the air is with light that has already been scattered at least
 * once, by height and by how high the sun stands. Sampled in every direction
 * round the point, then the endless bounces after the second summed as a series.
 */
function bouncedTable() {
  const table = new Float32Array(M_SUN * M_R * 3);
  const RINGS = 6;
  const SPOKES = 5;
  const STEPS = 14;
  const sun = [0, 0, 0];
  for (let j = 0; j < M_R; j++) {
    const km = Math.max(0.01, Math.pow(j / (M_R - 1), 2) * 100 * 0.999);
    const r = GROUND_KM + km;
    for (let i = 0; i < M_SUN; i++) {
      const sunMu = (i / (M_SUN - 1)) * 1.3 - 0.3;
      const sunFlat = Math.sqrt(Math.max(0, 1 - sunMu * sunMu));
      const light = [0, 0, 0];
      const again = [0, 0, 0];
      let weight = 0;
      for (let a = 0; a < RINGS; a++) {
        const mu = -1 + (2 * (a + 0.5)) / RINGS;
        const flat = Math.sqrt(1 - mu * mu);
        const hit = toGround(r, mu);
        const reach = hit > 0 ? hit : toTop(r, mu);
        for (let b = 0; b < SPOKES; b++) {
          const az = ((b + 0.5) / SPOKES) * Math.PI;
          const along = Math.cos(az) * flat;
          weight++;
          const through = [1, 1, 1];
          let t = 0;
          for (let k = 0; k < STEPS; k++) {
            const next = reach * Math.pow((k + 1) / STEPS, 1.6);
            const dt = next - t;
            const mid = t + dt * 0.5;
            t = next;
            const rr = Math.sqrt(mid * mid + 2 * r * mu * mid + r * r);
            const h = Math.max(0, rr - GROUND_KM);
            const ray = rayleighDensity(h);
            const mie = mieDensity(h);
            const ozone = ozoneDensity(h);
            sunlightAt(rr, ((r + mid * mu) * sunMu + mid * along * sunFlat) / rr, sun);
            for (let c = 0; c < 3; c++) {
              const scatter = RAYLEIGH[c] * ray + MIE[c] * mie;
              const loss = RAYLEIGH[c] * ray + MIE_LOSS[c] * mie + OZONE[c] * ozone;
              const step = Math.exp(-loss * dt);
              const share = loss > 1e-9 ? (1 - step) / loss : dt;
              light[c] += through[c] * scatter * share * (sun[c] / PI4);
              again[c] += through[c] * scatter * share;
              through[c] *= step;
            }
          }
          if (hit > 0) {
            const rr = Math.sqrt(reach * reach + 2 * r * mu * reach + r * r);
            const mus = ((r + reach * mu) * sunMu + reach * along * sunFlat) / rr;
            if (mus > 0) {
              sunlightAt(GROUND_KM + 0.001, mus, sun);
              for (let c = 0; c < 3; c++) light[c] += (through[c] * sun[c] * mus * GROUND_ALBEDO) / Math.PI;
            }
          }
        }
      }
      const at = (j * M_SUN + i) * 3;
      for (let c = 0; c < 3; c++) table[at + c] = light[c] / weight / (1 - Math.min(0.97, again[c] / weight));
    }
  }
  return table;
}

let bounced = null;

function bouncedAt(km, mu, out) {
  const x = mCol(mu);
  const y = mRow(km);
  const i = Math.min(M_SUN - 2, x | 0);
  const j = Math.min(M_R - 2, y | 0);
  const fx = x - i;
  const fy = y - j;
  const a = (j * M_SUN + i) * 3;
  const b = a + M_SUN * 3;
  for (let c = 0; c < 3; c++) {
    out[c] = (bounced[a + c] * (1 - fx) + bounced[a + 3 + c] * fx) * (1 - fy)
      + (bounced[b + c] * (1 - fx) + bounced[b + 3 + c] * fx) * fy;
  }
}

function tables() {
  if (transmittance) return;
  transmittance = transmittanceTable();
  bounced = bouncedTable();
}

/* ---------------------------------------------------------- the whole sky */

/** Round from the sun, towards it to away from it, evenly in the cosine. */
export const SKY_COLUMNS = 32;
/** From the horizon up, crowded towards the horizon. */
export const SKY_ROWS = 64;
const STEPS = 30;

/**
 * How bright to show the sky for each height of the sun.
 *
 * The air's own light falls ten thousandfold between noon and the end of
 * twilight, and an eye opens to meet it. This is that opening: the brightness
 * the middle of the sky is shown at, against the sun's height in degrees. By
 * day it is the brightness the sky was always drawn at, so the photograph under
 * it sits as it did.
 */
function shownBrightness(altDeg) {
  if (altDeg >= 0) return 0.27 + 0.29 * smoothstep(-6, 26, altDeg);
  return 0.303 * Math.pow(10, -Math.pow(-altDeg / 9, 1.5));
}

/** The faint light a clear night sky keeps, bottom and top. */
const NIGHT_LOW = [0.05, 0.066, 0.108];
const NIGHT_HIGH = [0.014, 0.021, 0.046];

const luminance = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/**
 * An evening's light, for the way light is shown here: `1 - exp(-light)`, each colour
 * by itself.
 *
 * That lets the strongest colour run into the stop first and the rest catch up, so
 * orange went yellow and then white, and the sun was a white thing in a white sky.
 * So the brightest of it is held back, and where it is gold and not blue its three
 * colours are held together. `share` is how much of an evening it is, and `light`
 * gets back what comes out as that.
 */
function asOfAnEvening(light, at, gain, share) {
  const bright = Math.max(light[at], light[at + 1], light[at + 2]) * gain;
  if (bright <= 0) return;
  const top = EVENING_MOST / share;
  const most = top * (1 - Math.exp(-bright / top));
  const gold = share * smoothstep(0.45, 1.1, light[at] / Math.max(1e-9, light[at + 2]));
  const level = (1 - Math.exp(-most)) / most;
  for (let c = 0; c < 3; c++) {
    const x = (light[at + c] * gain * most) / bright;
    light[at + c] = -Math.log(1 - Math.min(0.999, (1 - Math.exp(-x)) * (1 - gold) + x * level * gold)) / gain;
  }
}

export class Atmosphere {
  constructor() {
    tables();
    /** What the shaders read: red, green, blue, and the dust's share for the glow round the sun. */
    this.sky = new Float32Array(SKY_COLUMNS * SKY_ROWS * 4);
    this.working = new Float32Array(SKY_COLUMNS * SKY_ROWS * 4);
    this.row = SKY_ROWS;
    /** The colour the dust throws forward round the sun, times how strongly. */
    this.glow = [0, 0, 0];
    /** Direct sunlight where you are, against a high sun's: 1, 1, 1 at noon, orange at sunset, nothing after. */
    this.sunlight = [1, 1, 1];
    /** How bright that light is on the scale the sky is shown at: the sky's own light is what this much of it does to the air. */
    this.power = 20;
    this.horizon = 0;
    this.pending = null;
    this.current = null;
    this.gains = brightnessCurve();
    /** Goes up each time a new sky is ready to be read. */
    this.version = 0;
  }

  /**
   * Keep the sky up with the sun and your height.
   *
   * Nothing at all is worked out while neither has moved enough to see. A small
   * move is spread over a few frames; a big one — a teleport, the time of day
   * dragged along its slider — is done at once, because a sky that takes a
   * quarter of a second to catch up with a slider reads as broken.
   *
   * @param {number} sunSine sine of the sun's height
   * @param {number} heightM metres above the sea
   * @returns {boolean} whether there is a new sky to read
   */
  update(sunSine, heightM) {
    const km = clamp(heightM / 1000, 0.002, 90);
    const want = { sun: sunSine, km };
    const from = this.pending ?? this.current;
    const moved = from ? Math.max(Math.abs(Math.asin(clamp(want.sun, -1, 1)) - Math.asin(clamp(from.sun, -1, 1))) / 0.0014,
      Math.abs(want.km - from.km) / (0.03 + from.km * 0.03)) : Infinity;
    if (!this.pending && moved < 1) return false;
    if (!this.pending || moved > 12) {
      this.pending = want;
      this.row = 0;
      this.begin(want);
    }
    const all = !this.current || moved > 12 || this.jumped;
    if (moved > 12) this.jumped = true;
    const end = all ? SKY_ROWS : Math.min(SKY_ROWS, this.row + 6);
    while (this.row < end) this.fillRow(this.row++);
    if (this.row < SKY_ROWS) return false;
    this.finish();
    return true;
  }

  begin({ sun, km }) {
    const s = clamp(sun, -1, 1);
    const alt = (Math.asin(s) * 180) / Math.PI;
    this.hazy = evening(alt);
    this.r = GROUND_KM + km;
    this.sunUp = s;
    this.sunFlat = Math.sqrt(Math.max(0, 1 - s * s));
    // The clouds and the light on the sea go by the first of these and keep all of it.
    this.nextPower = this.gainAt(alt);
    this.gain = this.nextPower * (1 - EVENING_SHADE * this.hazy);
    this.nextHorizon = horizonSine(km);
    /** How far the night has come on: nought in daylight, one when the last of the glow has gone. */
    this.nightShare = 1 - smoothstep(-12, 1, alt);
    // The glow's colour is taken where the glow is: at the sun, or at the
    // horizon under it once it has set.
    const look = Math.max(s, this.nextHorizon + 0.012);
    const probe = this.probe ?? (this.probe = new Float64Array(6));
    this.march(this.r, look, [1], this.nextHorizon, probe);
    const lum = Math.max(1e-12, luminance(probe[3], probe[4], probe[5]));
    this.nextGlow = [probe[3] / lum, probe[4] / lum, probe[5] / lum];
    const light = [0, 0, 0];
    sunlightAt(this.r, s, light);
    this.nextSunlight = light.map((v, c) => v * SUN_COLOUR[c]);
  }

  gainAt(altDeg) {
    const x = clamp((altDeg + 18) / 108, 0, 1) * (this.gains.length - 1);
    const i = Math.min(this.gains.length - 2, x | 0);
    return Math.exp(Math.log(this.gains[i]) * (1 - (x - i)) + Math.log(this.gains[i + 1]) * (x - i));
  }

  fillRow(row) {
    const v = row / (SKY_ROWS - 1);
    const up = this.nextHorizon + (1 - this.nextHorizon) * v * v;
    const line = this.line ?? (this.line = new Float64Array(SKY_COLUMNS * 6));
    if (!this.cosines) this.cosines = Array.from({ length: SKY_COLUMNS }, (_, i) => 1 - (2 * i) / (SKY_COLUMNS - 1));
    this.march(this.r, up, this.cosines, this.nextHorizon, line);
    const out = this.working;
    const low = Math.pow(1 - clamp(up, 0, 1), 3);
    for (let i = 0; i < SKY_COLUMNS; i++) {
      const at = (row * SKY_COLUMNS + i) * 4;
      const from = i * 6;
      if (this.hazy > 0) asOfAnEvening(line, from, this.gain, this.hazy);
      for (let c = 0; c < 3; c++) {
        // The shader shows 1 - exp(-light), so the night's colour goes in as
        // the light that comes back out as itself.
        const night = -Math.log(1 - (NIGHT_HIGH[c] + (NIGHT_LOW[c] - NIGHT_HIGH[c]) * low));
        out[at + c] = line[from + c] * this.gain + night * this.nightShare;
      }
      out[at + 3] = luminance(line[from + 3], line[from + 4], line[from + 5]) * this.gain;
    }
  }

  finish() {
    const old = this.sky;
    this.sky = this.working;
    this.working = old;
    this.current = this.pending;
    this.pending = null;
    this.jumped = false;
    this.horizon = this.nextHorizon;
    this.glow = this.nextGlow;
    this.sunlight = this.nextSunlight;
    this.power = this.nextPower;
    this.version++;
  }

  /**
   * The sun's light somewhere above you, on the scale `sunlight` is on: a cloud
   * goes on being lit after the sun has set where you are standing, and by a
   * redder sun than ever reached the ground.
   */
  lightAt(heightM, out = [0, 0, 0]) {
    if (!this.current) return out.fill(1);
    sunlightAt(GROUND_KM + clamp(heightM / 1000, 0.002, 90), this.current.sun, out);
    for (let c = 0; c < 3; c++) out[c] *= SUN_COLOUR[c];
    return out;
  }

  /**
   * Light arriving along one height of view, for each way round from the sun.
   * Six numbers each: what the air scatters every way, and what the dust would
   * throw straight on, kept apart because the second is a spike round the sun
   * that no small table could hold — the shader puts the spike back.
   */
  march(r, up, cosines, horizon, out) {
    const mu = Math.max(up, horizon + 1e-5);
    const flat = Math.sqrt(Math.max(0, 1 - mu * mu));
    const reach = toTop(r, mu);
    const sun = this.scratchSun ?? (this.scratchSun = [0, 0, 0]);
    const back = this.scratchBack ?? (this.scratchBack = [0, 0, 0]);
    out.fill(0);
    let t = 0;
    let thR = 1;
    let thG = 1;
    let thB = 1;
    for (let k = 0; k < STEPS; k++) {
      const next = reach * Math.pow((k + 1) / STEPS, 2.2);
      const dt = next - t;
      const mid = t + dt * 0.5;
      t = next;
      const rr = Math.sqrt(mid * mid + 2 * r * mu * mid + r * r);
      const h = Math.max(0, rr - GROUND_KM);
      const ray = rayleighDensity(h);
      const mie = mieDensity(h);
      const haze = this.hazy > 0 ? this.hazy * hazeDensity(h) : 0;
      const turns = haze * HAZE_TURNS;
      const ozone = ozoneDensity(h);
      const lossR = RAYLEIGH[0] * ray + MIE_LOSS[0] * mie + HAZE_LOSS[0] * turns + OZONE[0] * ozone;
      const lossG = RAYLEIGH[1] * ray + MIE_LOSS[1] * mie + HAZE_LOSS[1] * turns + OZONE[1] * ozone;
      const lossB = RAYLEIGH[2] * ray + MIE_LOSS[2] * mie + HAZE_LOSS[2] * turns + OZONE[2] * ozone;
      const sR = Math.exp(-lossR * dt);
      const sG = Math.exp(-lossG * dt);
      const sB = Math.exp(-lossB * dt);
      const wR = lossR > 1e-9 ? (thR * (1 - sR)) / lossR : thR * dt;
      const wG = lossG > 1e-9 ? (thG * (1 - sG)) / lossG : thG * dt;
      const wB = lossB > 1e-9 ? (thB * (1 - sB)) / lossB : thB * dt;
      const x = mid * flat;
      const y = r + mid * mu;
      for (let i = 0; i < cosines.length; i++) {
        const c = cosines[i];
        const mus = (x * c * this.sunFlat + y * this.sunUp) / rr;
        sunlightAt(rr, mus, sun);
        if (haze > 0) {
          const above = hazeAbove(haze, mus);
          for (let n = 0; n < 3; n++) sun[n] *= Math.exp(-HAZE_LOSS[n] * above);
        }
        bouncedAt(h, mus, back);
        const cosAngle = flat * c * this.sunFlat + mu * this.sunUp;
        const phase = (3 / (16 * Math.PI)) * (1 + cosAngle * cosAngle);
        const glow = haze > 0 ? (turns * HAZE_GLOW) / Math.pow(1.25 - cosAngle, 1.5) : 0;
        const round = haze * HAZE_ROUND;
        const at = i * 6;
        out[at] += wR * SUN_COLOUR[0] * (RAYLEIGH[0] * ray * (phase * sun[0] + back[0]) + MIE[0] * mie * back[0] + HAZE[0] * (glow * sun[0] + round * back[0]));
        out[at + 1] += wG * SUN_COLOUR[1] * (RAYLEIGH[1] * ray * (phase * sun[1] + back[1]) + MIE[1] * mie * back[1] + HAZE[1] * (glow * sun[1] + round * back[1]));
        out[at + 2] += wB * SUN_COLOUR[2] * (RAYLEIGH[2] * ray * (phase * sun[2] + back[2]) + MIE[2] * mie * back[2] + HAZE[2] * (glow * sun[2] + round * back[2]));
        out[at + 3] += wR * SUN_COLOUR[0] * MIE[0] * mie * sun[0];
        out[at + 4] += wG * SUN_COLOUR[1] * MIE[1] * mie * sun[1];
        out[at + 5] += wB * SUN_COLOUR[2] * MIE[2] * mie * sun[2];
      }
      thR *= sR;
      thG *= sG;
      thB *= sB;
    }
  }

  /**
   * The colour shown in one direction, the way the shader works it out: for the
   * flat fog colour, the lights, and the tests.
   *
   * @param {number} up sine of the height looked at
   * @param {number} round cosine of the angle round from the sun
   */
  colour(up, round, out = [0, 0, 0]) {
    const y = Math.max(up, this.horizon);
    const v = Math.sqrt(clamp((y - this.horizon) / (1 - this.horizon), 0, 1)) * (SKY_ROWS - 1);
    const u = (0.5 - 0.5 * clamp(round, -1, 1)) * (SKY_COLUMNS - 1);
    const i = Math.min(SKY_COLUMNS - 2, u | 0);
    const j = Math.min(SKY_ROWS - 2, v | 0);
    const fx = u - i;
    const fy = v - j;
    const a = (j * SKY_COLUMNS + i) * 4;
    const b = a + SKY_COLUMNS * 4;
    const read = (c) => (this.sky[a + c] * (1 - fx) + this.sky[a + 4 + c] * fx) * (1 - fy)
      + (this.sky[b + c] * (1 - fx) + this.sky[b + 4 + c] * fx) * fy;
    const sun = this.current?.sun ?? 0.5;
    const cosAngle = Math.sqrt(Math.max(0, 1 - y * y)) * round * Math.sqrt(Math.max(0, 1 - sun * sun)) + y * sun;
    const dust = read(3) * dustPhase(cosAngle);
    for (let c = 0; c < 3; c++) out[c] = 1 - Math.exp(-(read(c) + this.glow[c] * dust));
    return out;
  }

  /** The colour of the sky at this height above the horizon, averaged all the way round. */
  allRound(up) {
    const sides = [0.6, 0.15, -0.3, -0.75].map((side) => this.colour(up, side));
    return [0, 1, 2].map((c) => sides.reduce((sum, side) => sum + side[c], 0) / sides.length);
  }

  /**
   * The sky as shaded ground sees it: mostly what is overhead. Of an evening the
   * gold lies along the horizon, too flat to light the ground much; weighed like
   * the rest of it, it made the snow in a mountain's shade mauve.
   */
  overShade() {
    const low = this.allRound(this.horizon + 0.03);
    const above = this.hazy > 0 ? this.allRound(0.45) : low;
    return this.colour(1, 0).map((v, c) => v * 0.6 + low[c] * 0.4 + 0.2 * this.hazy * (above[c] - low[c]));
  }
}

/**
 * The light on level ground with the sun this high, against a high sun's.
 *
 * Two parts, because they do different things: the sun's, which a hill can stand
 * in the way of, and the sky's, which is what shade is lit by. With the sun
 * above forty-five degrees it is all in the second and it is exactly one — the
 * photograph was taken in that light and is right as it is. From there down
 * they part company. The sun's share takes the sun's colour and the sky's the
 * sky's; the sky's grows, as it does, until by sunset it is all there is; and
 * the whole goes down a little, not the hundredfold a light meter would read,
 * because an eye opens to meet it.
 *
 * Under a sky that is covered from side to side there is only the one light, the
 * same on every slope and the colour of cloud, and of an evening less of it: snow
 * is no brighter than what lights it.
 *
 * @param {number} altDeg the sun's height
 * @param {number[]} sunlight the sun's colour where you are, from Atmosphere
 * @param {number[]} sky the colour of the sky overhead and round about
 * @param {number} [covered] how far it is covered from side to side, nought to one
 * @returns {{low:number, sun:number[], shade:number[]}}
 */
export function groundLight(altDeg, sunlight, sky, covered = 0) {
  const low = Math.pow(clamp((45 - altDeg) / 40, 0, 1), 1.3);
  const rise = Math.max(0, Math.sin((altDeg * Math.PI) / 180));
  const fromSky = 1 / (1 + 30 * Math.pow(rise, 1.25));
  const bright = 0.62 + 0.38 * smoothstep(-3, 10, altDeg);
  // Their colours at even brightness: the sun's a little deeper than it comes
  // through the air, for a photograph taken at noon has nothing in it of the hour,
  // and the sky's a little less, for an eye among blue light takes some of it off.
  const tint = (c, keep) => {
    const lum = Math.max(1e-6, luminance(c[0], c[1], c[2]));
    return c.map((v) => Math.pow(Math.max(0, v / lum), keep));
  };
  const up = smoothstep(-0.4, 1.4, altDeg);
  const gold = tint(sunlight, 1.2);
  const blue = tint(sky, 0.8);
  const sun = gold.map((v) => low * bright * (1 - fromSky) * up * v);
  const shade = blue.map((v) => 1 - low + low * bright * fromSky * v);
  const through = luminance(shade[0] + 0.7 * sun[0], shade[1] + 0.7 * sun[1], shade[2] + 0.7 * sun[2])
    * (1 - 0.4 * (1 - smoothstep(0, 16, altDeg)));
  return {
    low,
    sun: sun.map((v) => v * (1 - 0.95 * covered)),
    shade: shade.map((v) => v + (through - v) * covered),
  };
}

/** Which way dust throws light: mostly on, a little everywhere (Cornette and Shanks). */
export function dustPhase(cosAngle, g = MIE_FORWARD) {
  const gg = g * g;
  return ((3 / (8 * Math.PI)) * (1 - gg) * (1 + cosAngle * cosAngle))
    / ((2 + gg) * Math.pow(Math.max(1e-4, 1 + gg - 2 * g * cosAngle), 1.5));
}

/**
 * What to multiply the air's own light by to show it at `shownBrightness`, for
 * each height of the sun from eighteen degrees under the horizon to overhead.
 * Measured at sea level whatever height you are at, so the sky still darkens as
 * you climb out of the air that makes it.
 */
let curve = null;
function brightnessCurve() {
  if (curve) return curve;
  const probe = Object.create(Atmosphere.prototype);
  const N = 37;
  curve = new Float64Array(N);
  const cosines = [0.5, -0.5];
  const line = new Float64Array(12);
  for (let n = 0; n < N; n++) {
    const alt = -18 + (108 * n) / (N - 1);
    const s = Math.sin((alt * Math.PI) / 180);
    probe.sunUp = s;
    probe.sunFlat = Math.sqrt(1 - s * s);
    let sum = 0;
    let count = 0;
    for (const up of [0.08, 0.25, 0.5, 0.8]) {
      probe.march(GROUND_KM + 0.002, up, cosines, 0, line);
      for (let i = 0; i < 2; i++) {
        sum += luminance(line[i * 6], line[i * 6 + 1], line[i * 6 + 2]);
        count++;
      }
    }
    curve[n] = -Math.log(1 - shownBrightness(alt)) / Math.max(1e-7, sum / count);
  }
  return curve;
}
