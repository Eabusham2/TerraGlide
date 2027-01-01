import { PLATFORM } from './platform.js';

/**
 * Ads of the game's own.
 *
 * On or off is this one variable. It is on, and nothing is wired to it yet:
 * `own` below is where an ad network goes, and while it is empty no ad is
 * shown, asked for or loaded. A page on a platform with ads of its own turns
 * it off (`customAds: false`, see platform.js) and fills the same places with
 * the platform's.
 */
const ON = true;

/** Whether the game's own ads are on, here. */
export const CUSTOM_ADS = ON && PLATFORM?.customAds !== false;

const own = {
  /** (reason) => a promise that settles when a full-screen ad is over, or null for none. */
  interlude: null,
  /** (name, element) => true if it put something in this space on screen. */
  slot: null,
  /** (name) => take it away again. */
  clearSlot: null,
};

const from = () => [PLATFORM, CUSTOM_ADS ? own : null].filter(Boolean);

/**
 * A moment play stops anyway: after a death, going to another world, a random
 * teleport. Returns a promise if there is something to wait for - the game
 * freezes until it settles (Game.interlude) - and null if there is not.
 */
export function interlude(reason) {
  for (const ads of from()) {
    try {
      const wait = ads.interlude?.(reason);
      if (wait && typeof wait.then === 'function') return wait;
    } catch (error) {
      console.warn('[ads]', error);
    }
  }
  return null;
}

/** A space on screen - 'map' is the strip under the world map - is there to be filled. */
export function openSlot(name, element) {
  for (const ads of from()) {
    try {
      if (ads.slot?.(name, element)) return true;
    } catch (error) {
      console.warn('[ads]', error);
    }
  }
  return false;
}

export function closeSlot(name) {
  for (const ads of from()) {
    try {
      ads.clearSlot?.(name);
    } catch (error) {
      console.warn('[ads]', error);
    }
  }
}
