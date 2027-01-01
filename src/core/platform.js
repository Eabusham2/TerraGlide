/**
 * Where this page is being played from, when that is somewhere of its own.
 *
 * The game itself knows nothing about any platform. A page that embeds the
 * published game on one - a small file of its own, outside this repository -
 * sets `window.__TERRAGLIDE_PLATFORM__` before the game loads, and everything
 * here is answered from that. Without it, which is everywhere else, each of
 * these is the game as it always was.
 *
 * What a platform may set, all of it optional:
 *
 *   id          its name: 'crazygames'. Sent to the server with a sign-in.
 *   customAds   false to force the game's own ads off; see core/ads.js.
 *   voice       false for no voice chat.
 *   links       false to show no links or downloads that leave the page.
 *   accounts    false for no password accounts: guests, and signIn() below.
 *   lobby       true to go straight into the main lobby, and play alone only
 *               when it does not answer, instead of asking.
 *   storage     { getItem, setItem, removeItem } used in place of localStorage.
 *   signIn()    a promise of a token the server can check, or null for nobody.
 *   login()     ask the player to sign in; a promise, true if they did.
 *   interlude(reason)  a pause in play the platform may fill: 'respawn',
 *               'world' or 'teleport'. A promise freezes the game until it
 *               settles; null carries straight on.
 *   slot(name, element) / clearSlot(name)   a space on screen it may fill.
 *   event(name)  'ready', 'playing', 'stopped', 'online' and 'offline', as they
 *               happen.
 *   avatar      the address of the player's picture, when they are signed in.
 *   chat        false while chat should not be shown. Read as it is needed.
 *   muted       true while the page should make no sound. Likewise.
 */

const given = globalThis.__TERRAGLIDE_PLATFORM__;

export const PLATFORM = given && typeof given === 'object' ? given : null;

/** Does this page have voice chat, links out, password accounts? */
export const HAS_VOICE = PLATFORM?.voice !== false;
export const HAS_LINKS = PLATFORM?.links !== false;
export const HAS_ACCOUNTS = PLATFORM?.accounts !== false;

/** Where saves go: the platform's own, or this browser's. Throws where localStorage does. */
export function saves() {
  return PLATFORM?.storage ?? globalThis.localStorage;
}

/** Tell the platform something happened. Never anything the game waits for. */
export function platformEvent(name) {
  try {
    PLATFORM?.event?.(name);
  } catch (error) {
    console.warn('[platform]', name, error);
  }
}

/** Whether chat is to be shown, and sound made, right now. */
export const chatAllowed = () => PLATFORM?.chat !== false;
export const soundAllowed = () => PLATFORM?.muted !== true;
