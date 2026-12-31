/**
 * The weather that is actually happening, where you are standing.
 *
 * Everything else in this file's neighbourhood is a climatology: a good model
 * of what a place *tends* to get in a given month, computed from latitude and
 * season with no network at all. That is a fair thing to show when nothing
 * better is available, and it is a poor thing to show when something better
 * is — "Cloudy, light rain" over a place that is in bright sun today is
 * exactly the kind of made-up statistic this project is not supposed to have.
 *
 * Open-Meteo publishes current conditions for anywhere on Earth, keyless,
 * CORS-open and free for non-commercial use. It is one request per place you
 * arrive at, cached, so flying about does not hammer it.
 *
 * If it cannot be reached the caller falls back to the climatology and the
 * readout says "seasonal average", so the two are never confused.
 */

import { finiteOr } from '../core/math.js';
import { placesAround, worthAskingAround } from './snowCover.js';

const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
/** How long an observation is good for. They publish every quarter of an hour. */
const FRESH_MS = 10 * 60 * 1000;
/**
 * How far you may move before the observation is somebody else's weather.
 * Half a degree is roughly fifty kilometres, which is a weather front's worth.
 */
const NEAR_DEG = 0.5;
/**
 * How far up or down the mountain you may go before it is somebody else's too,
 * and how long an answer is kept whatever you do. Height changes the weather as
 * surely as distance: rain in the valley is snow at the top of the lift.
 */
const NEAR_M = 500;
const KEPT_MS = 60 * 1000;
/**
 * How long to wait for an answer, and how long to leave the service alone after
 * one that did not come. This is asked for every frame, so without the second a
 * page that was offline, or had asked too often, asked again sixty times a second.
 */
const GIVE_UP_MS = 20 * 1000;
const REST_MS = 30 * 1000;

/**
 * WMO weather codes, in the words a person would use.
 *
 * The full table is longer than this; these are the groups that matter for
 * something you can see out of a window.
 */
function describeCode(code, cloudPercent) {
  if (code === 0) return 'Clear';
  if (code === 1) return 'Mostly clear';
  if (code === 2) return 'Partly cloudy';
  if (code === 3) return 'Overcast';
  if (code === 45 || code === 48) return 'Fog';
  if (code >= 51 && code <= 57) return 'Drizzle';
  if (code >= 61 && code <= 67) return 'Rain';
  if (code >= 71 && code <= 77) return 'Snow';
  if (code >= 80 && code <= 82) return 'Showers';
  if (code === 85 || code === 86) return 'Snow showers';
  if (code >= 95) return 'Thunderstorm';
  return cloudPercent > 70 ? 'Overcast' : cloudPercent > 30 ? 'Partly cloudy' : 'Clear';
}

/** Rain, snow or nothing — what the sky is actually dropping. */
function precipitationKind(code, snowfallCm, rainMm) {
  if (snowfallCm > 0 || (code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (rainMm > 0 || (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || code >= 95) {
    return 'rain';
  }
  return 'none';
}

export class ObservedWeather {
  constructor() {
    this.current = null;
    this.pending = null;
    this.failed = false;
    /** When it may be asked again after an answer that did not come. */
    this.restUntil = 0;
    /** Which observation the snow round about was last asked for. */
    this.askedAround = null;
  }

  /** True when what we hold is recent enough and close enough to be yours. */
  fresh(lat, lon) {
    const w = this.here(lat, lon);
    return Boolean(w) && Date.now() - w.at <= FRESH_MS;
  }

  /**
   * What was last read here, however long ago. A cloud is gone in ten minutes and
   * a snowfield is not: with the service out of reach for a while, what was lying
   * here before is a better answer than what lies here in an ordinary year.
   */
  here(lat, lon) {
    const w = this.current;
    return w && Math.abs(w.lat - lat) < NEAR_DEG && Math.abs(w.lon - lon) < NEAR_DEG ? w : null;
  }

  /**
   * Fetch, unless we already hold something good for here.
   *
   * @param {number} [groundM] how high the ground is where you are
   * @returns {Promise<object|null>} the observation, or null if unreachable
   */
  async fetch(lat, lon, groundM = NaN) {
    if (this.fresh(lat, lon) && !this.fromAnotherHeight(groundM)) return this.current;
    if (this.pending) return this.pending;
    if (Date.now() < this.restUntil) return null;
    const url =
      `${ENDPOINT}?latitude=${lat.toFixed(3)}&longitude=${lon.toFixed(3)}` +
      '&current=temperature_2m,apparent_temperature,is_day,precipitation,rain,snowfall,snow_depth,' +
      'weather_code,cloud_cover,wind_speed_10m&timezone=UTC';
    this.pending = (async () => {
      try {
        const res = await fetch(url, { mode: 'cors', credentials: 'omit', signal: globalThis.AbortSignal?.timeout?.(GIVE_UP_MS) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        const c = body?.current;
        if (!c || typeof c.temperature_2m !== 'number') throw new Error('no current block');
        const cloudPercent = Number(c.cloud_cover ?? 0);
        const kind = precipitationKind(
          Number(c.weather_code ?? 0),
          Number(c.snowfall ?? 0),
          Number(c.rain ?? 0),
        );
        this.current = {
          at: Date.now(),
          lat,
          lon,
          observed: true,
          tempC: Number(c.temperature_2m),
          feelsC: Number(c.apparent_temperature ?? c.temperature_2m),
          isDay: Number(c.is_day ?? 1) === 1,
          cloudCover: cloudPercent / 100,
          // Millimetres in the last quarter of an hour. A tenth of a
          // millimetre is drizzle; two is heavy, and past that the difference
          // is academic for something you are looking at rather than standing in.
          //
          // It is measured as water, and there is little water in snow: a fall
          // you would stop and look at is a fifth of a millimetre. So where the
          // service says it is snowing, there is always enough of it to see.
          precipitation: Math.max(kind === 'snow' ? 0.15 : 0, Math.min(1, Number(c.precipitation ?? 0) / 2)),
          kind,
          windKph: Number(c.wind_speed_10m ?? 0),
          label: describeCode(Number(c.weather_code ?? 0), cloudPercent),
          elevationM: finiteOr(body.elevation, NaN),
          // What is lying on the ground, which is another matter than what is
          // falling: null where nobody can say.
          snow: lyingAt(body),
        };
        this.failed = false;
        return this.current;
      } catch {
        this.failed = true;
        this.restUntil = Date.now() + REST_MS;
        return null;
      } finally {
        this.pending = null;
      }
    })();
    return this.pending;
  }

  /** Whether what we hold was read a long way up or down the hill from here. */
  fromAnotherHeight(groundM) {
    const w = this.current;
    return Boolean(w) && Math.abs(groundM - w.elevationM) > NEAR_M && Date.now() - w.at > KEPT_MS;
  }

  /**
   * How deep snow lies at a few places round the last observation, once for
   * each, and only where the answer could change the picture: see snowCover.js.
   * One request with all of them in it. Fails quietly: what is lying here is
   * known already, and this only says where it stops.
   */
  async lookAround(climateLineM) {
    const w = this.current;
    if (!w || this.askedAround === w || !worthAskingAround(w.snow, climateLineM)) return;
    this.askedAround = w;
    const places = placesAround(w.lat, w.lon);
    try {
      const res = await fetch(
        `${ENDPOINT}?latitude=${places.map((p) => p.lat.toFixed(3)).join(',')}`
          + `&longitude=${places.map((p) => p.lon.toFixed(3)).join(',')}&current=snow_depth,temperature_2m&timezone=UTC`,
        { mode: 'cors', credentials: 'omit' },
      );
      if (!res.ok) return;
      const body = await res.json();
      w.snowAround = (Array.isArray(body) ? body : [body]).map(lyingAt).filter(Boolean);
    } catch {
      // Out of reach. The line stays where one reading puts it.
    }
  }
}

/** What one place in an answer says is lying there, or null where it does not say. */
function lyingAt(place) {
  const depth = place?.current?.snow_depth;
  const height = place?.elevation;
  if (typeof depth !== 'number' || typeof height !== 'number') return null;
  if (!Number.isFinite(depth) || !Number.isFinite(height)) return null;
  return { elevationM: height, depthM: Math.max(0, depth), tempC: Number(place.current.temperature_2m ?? 0) };
}

export const observedWeather = new ObservedWeather();
