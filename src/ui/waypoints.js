import { Emitter } from '../core/events.js';
import { readJSON, writeJSON } from '../core/storage.js';
import { haversine } from '../geo/mercator.js';

/** Saved places. Drop one where you are standing; it shows on both maps. */

const WAYPOINT_KEY = 'waypoints';

const PALETTE = ['#c8b98f', '#8fb3c8', '#a9c88f', '#c88f9b', '#b39bc8', '#c8a98f'];

/**
 * 250 feet. Stand this close to a waypoint, inside it or nearly, and a double
 * press of the waypoint key removes it.
 */
export const REMOVE_REACH_M = 76.2;
/** Two presses of the waypoint key this close together are a double press. */
export const DOUBLE_PRESS_MS = 400;

export class WaypointStore extends Emitter {
  constructor() {
    super();
    this.waypoints = readJSON(WAYPOINT_KEY, []);
    this.nextId = 1 + Math.max(0, ...this.waypoints.map((w) => w.id ?? 0));
  }

  add(lat, lon, name, altitude = 0) {
    const waypoint = {
      id: this.nextId++,
      name: name || `Waypoint ${this.waypoints.length + 1}`,
      lat,
      lon,
      altitude,
      colour: PALETTE[this.waypoints.length % PALETTE.length],
      createdAt: Date.now(),
    };
    this.waypoints.push(waypoint);
    this.persist();
    this.emit('change', this);
    return waypoint;
  }

  rename(id, name) {
    const waypoint = this.waypoints.find((w) => w.id === id);
    if (!waypoint) return;
    waypoint.name = name;
    this.persist();
    this.emit('change', this);
  }

  /**
   * Put a waypoint somewhere else. Dropping one and deleting the old one would
   * renumber it and give it a new colour, so a drag on the map would look like
   * a different waypoint arriving.
   */
  move(id, lat, lon) {
    const waypoint = this.waypoints.find((w) => w.id === id);
    if (!waypoint) return null;
    waypoint.lat = lat;
    waypoint.lon = lon;
    this.persist();
    this.emit('change', this);
    return waypoint;
  }

  remove(id) {
    this.waypoints = this.waypoints.filter((w) => w.id !== id);
    this.persist();
    this.emit('change', this);
  }

  nearest(lat, lon) {
    let best = null;
    let bestDistance = Infinity;
    for (const waypoint of this.waypoints) {
      const d = haversine({ lat, lon }, waypoint);
      if (d < bestDistance) {
        bestDistance = d;
        best = waypoint;
      }
    }
    return best ? { waypoint: best, distance: bestDistance } : null;
  }

  clearAll() {
    this.waypoints = [];
    this.persist();
    this.emit('change', this);
  }

  persist() {
    writeJSON(WAYPOINT_KEY, this.waypoints);
  }

  export() {
    return { waypoints: this.waypoints };
  }

  import(data) {
    if (Array.isArray(data.waypoints)) this.waypoints = data.waypoints;
    // Numbered on from whatever arrived, so the next one dropped cannot take
    // an id somebody else's list already used.
    this.nextId = 1 + Math.max(0, ...this.waypoints.map((w) => w.id ?? 0));
    this.persist();
    this.emit('change', this);
  }
}

/**
 * Tells a double press from two single ones. The second press of a pair is the
 * double; a third straight after it starts a new pair rather than counting as
 * another double, or holding a rhythm on the key would remove waypoint after
 * waypoint.
 */
export class DoublePress {
  constructor(windowMs = DOUBLE_PRESS_MS) {
    this.windowMs = windowMs;
    this.last = -Infinity;
  }

  /** @returns {boolean} whether this press completes a double press */
  press(now) {
    const double = now - this.last <= this.windowMs;
    this.last = double ? -Infinity : now;
    return double;
  }
}

/**
 * Which waypoint a double press means, in order: the one under the pointer on
 * the map, the one you are looking at, and otherwise the nearest one you are
 * standing within REMOVE_REACH_M of. Null when nothing qualifies.
 */
export function waypointToRemove(list, { hoveredId = null, aimedId = null, at = null, reach = REMOVE_REACH_M } = {}) {
  const byId = (id) => (id === null || id === undefined ? null : list.find((w) => w.id === id) ?? null);
  const hovered = byId(hoveredId);
  if (hovered) return { waypoint: hovered, how: 'hovered' };
  const aimed = byId(aimedId);
  if (aimed) return { waypoint: aimed, how: 'aimed' };
  if (!at || !Number.isFinite(at.lat) || !Number.isFinite(at.lon)) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const waypoint of list) {
    const d = haversine(at, waypoint);
    if (d <= reach && d < bestDistance) {
      best = waypoint;
      bestDistance = d;
    }
  }
  return best ? { waypoint: best, how: 'near', distance: bestDistance } : null;
}

/**
 * The waypoint key. One press drops a waypoint where you are, exactly as it
 * always did. Two in quick succession remove one instead: the one under the
 * pointer on the map, the one you are looking at, or the one you are standing
 * in (within 250 ft).
 *
 * The first press of a double cannot know it is the first of two, so it has
 * already dropped a waypoint by the time the second arrives. That one was
 * never wanted — and it stands exactly where you are, so it would otherwise be
 * the "nearest within 250 ft" every time — so the second press takes it back
 * before choosing what to remove.
 */
export class WaypointKey {
  constructor(store, { windowMs = DOUBLE_PRESS_MS, reach = REMOVE_REACH_M } = {}) {
    this.store = store;
    this.reach = reach;
    this.double = new DoublePress(windowMs);
    this.dropped = null;
  }

  /**
   * @param {object} press
   * @param {number} press.now  milliseconds
   * @param {number} press.lat  where you are
   * @param {number} press.lon
   * @param {number} [press.altitude]
   * @param {() => (number|null)} [press.hovered]  the waypoint under the map's pointer
   * @param {() => (number|null)} [press.aimed]  the waypoint you are looking at
   *   Both asked only on a double press, after the dropped one is gone.
   * @returns {{kind: 'saved', waypoint: object}
   *   | {kind: 'removed', waypoint: object, how: string}
   *   | {kind: 'none'}}
   */
  press({ now, lat, lon, altitude = 0, hovered = () => null, aimed = () => null }) {
    if (!this.double.press(now)) {
      const waypoint = this.store.add(lat, lon, '', altitude);
      this.dropped = waypoint.id;
      return { kind: 'saved', waypoint };
    }
    if (this.dropped !== null) this.store.remove(this.dropped);
    this.dropped = null;
    const target = waypointToRemove(this.store.waypoints, {
      hoveredId: hovered(),
      aimedId: aimed(),
      at: { lat, lon },
      reach: this.reach,
    });
    if (!target) return { kind: 'none' };
    this.store.remove(target.waypoint.id);
    return { kind: 'removed', ...target };
  }
}

export const waypoints = new WaypointStore();
