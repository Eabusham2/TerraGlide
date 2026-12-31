import { clamp, smoothstep } from '../core/math.js';

/**
 * Where snow is lying, and how deep: from the weather service where it can be
 * asked, and from the season where it cannot.
 *
 * The service says how deep the snow lies at a place, in metres. What the game
 * needs is the same for every height in view, and one number gives it: the
 * height snow starts at. Above that it gets deeper by much the same amount for
 * every metre up, and that amount is measured, not picked. Nine places round one
 * valley in the Bernese Alps, asked for at the same moment on 31 December:
 *
 *    1,051 m  0.25     1,350 m  0.40     1,401 m  0.29
 *    1,478 m  0.49     1,735 m  0.76     1,904 m  0.96
 *    2,652 m  1.20     3,112 m  1.27     3,121 m  1.28
 *
 * Seven tenths of a metre for every kilometre up to about two, and slower above,
 * where the game has stopped counting anyway. So a depth and the height it was
 * read at give the line under it, and the line gives the depth everywhere else.
 */
export const SNOW_PER_M = 0.0007;

/** The deepest the game lays it, metres: up to a grown person's knee. Any more of it and nobody could walk. */
export const SNOW_DEEPEST_M = 0.45;

/** Less than this is none. */
const TRACE_M = 0.005;
/** How much colder it gets with height, degrees a metre. */
const LAPSE_C = 0.0065;
/** A line nothing can reach. */
export const NO_SNOW_M = 1e9;

/**
 * How deep it lies at a height above the sea, metres. The ground's shader has
 * the same sum in it (SNOW_DEPTH_GLSL in world/snow.js), and the two have to agree to
 * the millimetre: one is what you see and the other is what you stand on.
 */
export function snowDepthAt(heightM, lineM) {
  if (!(heightM > lineM)) return 0;
  // None on the sea, or on the last couple of metres of beach beside it.
  return clamp((heightM - lineM) * SNOW_PER_M, 0, SNOW_DEEPEST_M) * smoothstep(0.5, 2.5, heightM);
}

/** The line a depth read at a height puts under it. */
const lineUnder = (place) => place.elevationM - Math.min(place.depthM, SNOW_DEEPEST_M) / SNOW_PER_M;

/**
 * The height snow starts at round here.
 *
 * @param {object} what
 * @param {number} what.climateLineM where it starts in an ordinary year: see snowLiesFromM in climate.js
 * @param {{elevationM:number, depthM:number, tempC?:number}|null} [what.here] what is lying where you are, if anybody has said
 * @param {Array<{elevationM:number, depthM:number}>} [what.around] and at a few places round about
 */
export function snowStartsAt({ climateLineM, here = null, around = [] }) {
  if (!here) return climateLineM;
  const lying = around.filter((p) => p.depthM >= TRACE_M).sort((a, b) => a.elevationM - b.elevationM);
  const lowest = lying[0];
  if (here.depthM >= TRACE_M) {
    // Deeper here than is drawn: how far down the mountain it goes is for the
    // places below to say.
    const under = lineUnder(here);
    return here.depthM >= SNOW_DEEPEST_M && lowest ? Math.min(under, lineUnder(lowest)) : under;
  }
  // None here, so it starts somewhere above.
  if (lowest && lowest.elevationM > here.elevationM) {
    return Math.max(lineUnder(lowest), here.elevationM + 30);
  }
  // Or not at all, as far as anybody knows: then only where the air is well
  // below freezing, and never lower than it would be in an ordinary year.
  const cold = Math.max(100, ((here.tempC ?? 0) + 2) / LAPSE_C);
  return Math.max(climateLineM, here.elevationM + cold);
}

/** Whether it is worth asking what lies round about: only where the answer could change the picture. */
export function worthAskingAround(here, climateLineM) {
  if (!here) return false;
  if (here.depthM >= SNOW_DEEPEST_M) return true;
  if (here.depthM >= TRACE_M) return false;
  return (here.tempC ?? 0) < 12 && climateLineM < 4500;
}

/** Where round about to ask: eight places, near and further, for as many different heights as there are. */
export function placesAround(lat, lon) {
  const wide = 1 / Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  return [[0.06, 0], [-0.06, 0], [0, 0.06], [0, -0.06], [0.18, 0], [-0.18, 0], [0, 0.18], [0, -0.18]]
    .map(([north, east]) => ({
      lat: clamp(lat + north, -89.9, 89.9),
      lon: ((((lon + east * wide + 180) % 360) + 360) % 360) - 180,
    }));
}
