/**
 * Guests: a name and nothing else, for as long as they are in the game.
 *
 * No password and no account. What a guest explores and flies is kept in
 * memory, never on disk, so that a trip to another world - which reloads the
 * page - or a dropped connection carries on where it was; a token their
 * browser holds says it is them. After a day away it is gone, and so is
 * everything when the server stops.
 *
 * A guest's name is theirs only while they are in the game: no other guest
 * there has it, and the moment they leave it is free. Accounts' names are not
 * kept from them - Alex the account and [guest] Alex are two people, and
 * everything that means one of them goes by their key, which for a guest is
 * made up here and never anybody's name.
 */

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { PLATFORM_COLOURS, nameKey, nameProblem } from '../src/net/protocol.js';
import { Limiter } from './accounts.mjs';
import { isRudeName } from './wordfilter.mjs';

/** How long a guest who left can come back to what they had. */
export const GUEST_KEPT_MS = 24 * 60 * 60 * 1000;
/** And how many of them are kept. */
const GUESTS_KEPT = 300;

const hash = (token) => createHash('sha256').update(String(token)).digest('base64url');

/** A guest's key, for one in the game or long gone: longer than any account's. */
export const isGuestKey = (key) => /^guest_[0-9a-f]{12}$/.test(key);

export class Guests {
  constructor(config, { now = () => Date.now() } = {}) {
    this.config = config;
    this.now = now;
    /** key -> { key, name, tag, platform, colour, tokenHash, leftAt } */
    this.list = new Map();
    const perHour = Number(config.guestsPerHour ?? 40);
    this.arrivals = new Limiter(perHour > 0 ? perHour : Infinity, 3600 * 1000);
  }

  /** A private server, or one not taking anybody new, takes no guests either. */
  get open() {
    return this.config.guests !== false && !this.config.joinCode && !!this.config.openSignups;
  }

  get(key) {
    return this.list.get(key) ?? null;
  }

  /** The guest a token belongs to, or null. */
  byToken(token) {
    if (typeof token !== 'string' || !token || token.length > 200) return null;
    const wanted = hash(token);
    for (const guest of this.list.values()) if (guest.tokenHash === wanted) return guest;
    return null;
  }

  /**
   * Come in as a guest: as the one a token says, or a new one.
   *
   * @param {object} m
   * @param {string} [m.name] the name asked for; without one, one is made up
   * @param {string} [m.token] from last time
   * @param {string|null} [m.platform] where they play from
   * @param {string|null} address for the limit; null for the machine's own, which behind a tunnel is everybody's
   * @param {(name: string, key: string|null) => boolean} taken is a guest in the game, other than that one, called this?
   * @returns {{ guest, token, fresh } | { error }}
   */
  enter({ name = '', token = '', platform = null }, address, taken) {
    if (!this.open) return { error: 'This server is not taking guests' };
    const known = this.byToken(token);
    const asked = String(name ?? '').trim();
    if (asked && !(known && asked === known.name)) {
      const problem = nameProblem(asked) ?? (isRudeName(asked) ? 'Pick another name' : null);
      if (problem) return { error: problem };
      if (taken(asked, known?.key ?? null)) return { error: 'Another guest in the game has that name' };
    }
    if (known) {
      const wanted = asked || known.name;
      // Somebody else took it while they were away.
      known.name = taken(wanted, known.key) ? this.freeName(taken, wanted) : wanted;
      known.leftAt = null;
      return { guest: known, token, fresh: false };
    }
    if (address && !this.arrivals.allow(address)) {
      return { error: `Too many new guests from here - try again in ${this.arrivals.wait(address)} s` };
    }
    const fresh = randomBytes(24).toString('base64url');
    const guest = {
      key: `guest_${randomBytes(6).toString('hex')}`,
      name: asked || this.freeName(taken),
      tag: 'guest',
      platform,
      colour: PLATFORM_COLOURS[platform] ?? null,
      tokenHash: hash(fresh),
      leftAt: null,
    };
    this.list.set(guest.key, guest);
    return { guest, token: fresh, fresh: true };
  }

  /** A name no guest in the game has: the one wanted with a number on, or a made-up one. */
  freeName(taken, wanted = 'Pilot') {
    const stem = wanted.slice(0, 11);
    for (let i = 0; i < 50; i++) {
      const name = `${stem}${randomInt(1000, 10000)}`;
      if (!taken(name, null)) return name;
    }
    return `Pilot${randomBytes(5).toString('hex')}`;
  }

  left(key) {
    const guest = this.list.get(key);
    if (guest) guest.leftAt = this.now();
  }

  drop(key) {
    this.list.delete(key);
  }

  /** The ones away too long, or too many: their keys, to be forgotten. */
  stale() {
    const now = this.now();
    const away = [...this.list.values()].filter((g) => g.leftAt != null).sort((a, b) => b.leftAt - a.leftAt);
    return away.filter((g, i) => i >= GUESTS_KEPT || now - g.leftAt > GUEST_KEPT_MS).map((g) => g.key);
  }

  /** For the same name whatever its capitals. */
  static same(a, b) {
    return nameKey(a) === nameKey(b);
  }
}
