/**
 * Signing in with a CrazyGames account.
 *
 * The page on crazygames.com asks CrazyGames who is playing and is handed a
 * token, signed by CrazyGames, which it sends here. Nothing the page says is
 * taken on its word: the token's signature is checked against the keys
 * CrazyGames publishes, and the id and name are the ones inside it.
 *
 * `crazygamesGameId` is this game's id on CrazyGames (its developer portal
 * shows it, under the game's name). Only tokens made for this game are taken:
 * one made for another game could be passed on by whoever runs that. So until
 * it is set nobody signs in this way, and the page plays them as a guest.
 */

import { createHash, createPublicKey, verify } from 'node:crypto';

export const KEYS_URL = 'https://userportal.crazygames.com/.well-known/jwks.json';
const KEYS_FOR_MS = 60 * 60 * 1000;
/** After keys that could not be fetched, or a key id nobody has: no sooner than this again. */
const RETRY_MS = 30 * 1000;
/** Clocks are never quite the same. */
const LEEWAY_S = 60;

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

/** What CrazyGames calls a player, as a name here: letters, digits, . _ and -. */
export function crazyName(username) {
  const name = String(username ?? '').normalize('NFKC').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24);
  return name.length >= 2 ? name : 'Player';
}

export class CrazyGames {
  /**
   * @param {object} config
   * @param {{fetchKeys?: () => Promise<object[]>, now?: () => number}} [deps] replaceable for the tests
   */
  constructor(config, { fetchKeys = fetchPublicKeys, now = () => Date.now() } = {}) {
    this.config = config;
    this.fetchKeys = fetchKeys;
    this.now = now;
    this.keys = [];
    this.fetchedAt = -Infinity;
    this.triedAt = -Infinity;
    this.fetching = null;
  }

  async keyFor(kid) {
    const now = this.now();
    const have = this.keys.find((k) => k.kid === kid);
    if (have && now - this.fetchedAt < KEYS_FOR_MS) return have;
    if (this.fetching || now - this.triedAt >= RETRY_MS) {
      this.triedAt = this.fetching ? this.triedAt : now;
      this.fetching ??= this.fetchKeys().then((keys) => {
        this.keys = keys;
        this.fetchedAt = this.now();
      }).catch((error) => {
        console.warn(`[terraglide] CrazyGames' keys could not be fetched: ${error?.message ?? error}`);
      }).finally(() => { this.fetching = null; });
      await this.fetching;
    }
    // Old keys are better than none while CrazyGames cannot be reached.
    return this.keys.find((k) => k.kid === kid) ?? null;
  }

  /** Resolves to { id, name } or { error }. */
  async check(token) {
    const bad = { error: 'CrazyGames did not confirm who you are - reload the page to try again' };
    const wanted = String(this.config.crazygamesGameId ?? '').trim();
    if (!wanted) return { error: 'CrazyGames accounts are not switched on here yet' };
    if (typeof token !== 'string' || token.length > 4096) return bad;
    const parts = token.split('.');
    if (parts.length !== 3) return bad;
    let header;
    let claims;
    try {
      header = decode(parts[0]);
      claims = decode(parts[1]);
    } catch {
      return bad;
    }
    // One algorithm, whatever the token asks for.
    if (header?.alg !== 'RS256' || !claims || typeof claims !== 'object') return bad;
    const jwk = await this.keyFor(String(header.kid ?? ''));
    if (!jwk || jwk.kty !== 'RSA') return bad;
    let signed = false;
    try {
      signed = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
    } catch {
      signed = false;
    }
    if (!signed) return bad;
    const now = this.now() / 1000;
    if (!(Number(claims.exp) + LEEWAY_S > now)) return { error: 'That CrazyGames sign-in has run out - reload the page' };
    if (typeof claims.userId !== 'string' || !claims.userId) return bad;
    if (String(claims.gameId ?? '') !== wanted) return bad;
    return { id: claims.userId, name: crazyName(claims.username) };
  }
}

/** An account's key for a CrazyGames id: nobody's name, which are 16 characters at most. */
export function crazyKey(id) {
  return `cg_${createHash('sha256').update(String(id)).digest('hex').slice(0, 20)}`;
}

async function fetchPublicKeys() {
  const answer = await fetch(KEYS_URL, { signal: AbortSignal.timeout(8000) });
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  const body = await answer.json();
  if (!Array.isArray(body?.keys)) throw new Error('no keys in the answer');
  return body.keys;
}
