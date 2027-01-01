#!/usr/bin/env node
/**
 * Guests, CrazyGames players, the chat filter, reports, and a page that has
 * stopped for an ad: the server, over real sockets, as tools/servertest.mjs
 * drives it. Its own file and its own server, so it is a few seconds.
 *
 *   node tools/guesttest.mjs
 */

import { createSign, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server/server.mjs';
import { CrazyGames, crazyKey } from '../server/crazygames.mjs';
import { cleanText, isRudeName } from '../server/wordfilter.mjs';
import { FLAG, PLATFORM_COLOURS, PROTOCOL_VERSION, SWORD_SLOT, encodeState, handleOf, splitHandle, taggedName } from '../src/net/protocol.js';

let failures = 0;
let passes = 0;
function ok(label, condition, detail = '') {
  if (condition) passes++;
  else failures++;
  console.log(`  ${condition ? 'ok  ' : 'FAIL'} ${label}${detail ? `  (${detail})` : ''}`);
}

const dir = mkdtempSync(join(tmpdir(), 'terraglide-guests-'));
const server = startServer({ port: 0, host: '127.0.0.1', dataDir: dir, saveEveryS: 3600, signupsPerHour: 0 });
const { port } = await server.ready;
const game = server.game;

// CrazyGames, with keys of our own in place of the ones it publishes.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
let fetched = 0;
game.crazygames = new CrazyGames(game.config, {
  fetchKeys: async () => {
    fetched += 1;
    return [{ ...publicKey.export({ format: 'jwk' }), kid: 'ingame-auth', alg: 'RS256' }];
  },
});
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
function crazyToken(claims, { key = privateKey, header = {} } = {}) {
  const body = `${b64({ alg: 'RS256', typ: 'JWT', kid: 'ingame-auth', ...header })}.${b64({
    gameId: '4242', iat: Date.now() / 1000, exp: Date.now() / 1000 + 3600, ...claims,
  })}`;
  return `${body}.${createSign('RSA-SHA256').update(body).sign(key).toString('base64url')}`;
}

class Bot {
  constructor(label) {
    this.label = label;
    this.inbox = [];
    this.waiters = [];
    this.seq = 0;
  }

  async open() {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.onmessage = (event) => {
      const m = JSON.parse(event.data);
      const i = this.waiters.findIndex((w) => w.match(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.inbox.push(m);
    };
    this.closed = new Promise((resolve) => { this.ws.onclose = resolve; });
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.send({ t: 'hello', v: PROTOCOL_VERSION });
    this.welcome = await this.next('welcome');
    return this;
  }

  send(m) { this.ws.send(JSON.stringify(m)); }

  next(type, test = () => true, timeout = 2000) {
    const match = (m) => m.t === type && test(m);
    const i = this.inbox.findIndex(match);
    if (i >= 0) return Promise.resolve(this.inbox.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = { match, resolve };
      this.waiters.push(waiter);
      setTimeout(() => {
        const at = this.waiters.indexOf(waiter);
        if (at >= 0) {
          this.waiters.splice(at, 1);
          reject(new Error(`${this.label}: no ${type}`));
        }
      }, timeout);
    });
  }

  has(type, test = () => true) { return this.inbox.some((m) => m.t === type && test(m)); }

  async enter(message) {
    this.send(message);
    this.auth = await this.next('auth');
    if (this.auth.ok) {
      this.id = this.auth.you.id;
      this.send({ t: 'arrived', tid: 0 });
      this.at(this.auth.pos.lat, this.auth.pos.lon, 500);
      await sleep(20);
    }
    return this.auth;
  }

  at(lat, lon, alt, { flags = FLAG.ground, item = 0 } = {}) {
    this.pos = { lat, lon, alt };
    this.send(encodeState({ seq: ++this.seq, lat, lon, alt, agl: 2, vel: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, flags, item }));
  }

  say(text) {
    game.chatTimes.clear();
    this.send({ t: 'chat', text });
  }

  get player() { return game.players.get(this.id); }

  close() {
    this.ws.close();
    return this.closed;
  }
}
const bot = (label) => new Bot(label).open();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const line = (from, test = () => true) => from.next('chat', test);

try {
  console.log('\nnames, and what means them');
  {
    ok('a guest is said with the tag', taggedName({ tag: 'guest', name: 'Alex' }) === '[guest] Alex');
    ok('a CrazyGames player too', taggedName({ tag: 'crazygames', name: 'Alex' }) === '[crazy game] Alex');
    ok('an account as it always was', taggedName({ name: 'Alex' }) === 'Alex' && handleOf({ name: 'Alex' }) === 'Alex');
    ok('and each can be typed', ['guest:Alex', '[guest]Alex', 'cg:Al.ex', 'Alex'].map((t) => splitHandle(t)).map((h) => `${h.tag}/${h.name}`).join() === 'guest/Alex,guest/Alex,crazygames/Al.ex,null/Alex');
  }

  console.log('\nno limit on players');
  {
    ok('a server has none unless it is given one', game.config.maxPlayers === 0);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    ok('and says what it takes', ['guest', 'report', 'away', 'tags'].every((f) => status.features.includes(f)) && !status.features.includes('crazygames'));
  }

  console.log('\nguests');
  const alex = await bot('Alex');
  const benji = await bot('Benji');
  const guest = await bot('guest');
  {
    ok('Alex makes an account, the first, and is the admin', (await alex.enter({ t: 'signup', name: 'Alex', password: 'hunter22' })).you.admin === true);
    await benji.enter({ t: 'signup', name: 'Benji', password: 'hunter22' });
    const a = await guest.enter({ t: 'guest', name: 'Alex' });
    ok('a guest may have an account\'s name, with no password', a.ok && a.you.name === 'Alex' && a.you.tag === 'guest', a.error);
    ok('and none of its powers, though it is an admin\'s', !a.you.admin && !a.you.adminRole);
    ok('nor its place: a key of their own', a.you.key !== 'alex' && game.byKey.get('alex').id === alex.id && game.byKey.get(a.you.key).id === guest.id);
    ok('everybody is told who came, as a guest', !!(await line(benji, (m) => m.text === '[guest] Alex joined')));
    ok('and the list says so', !!(await benji.next('join', (m) => m.p.tag === 'guest' && m.p.key === a.you.key)));
    const same = await bot('second');
    const no = await same.enter({ t: 'guest', name: 'aLEX' });
    ok('no two guests in the game share a name', !no.ok && /Another guest/.test(no.error));
    for (const [name, why] of [['admin', /reserved/], ['x', /at least 3/], ['shit_lord', /another name/]]) {
      ok(`nor is "${name}" a guest's name`, why.test((await same.enter({ t: 'guest', name })).error));
    }
    const made = await same.enter({ t: 'guest' });
    ok('one who asks for none is given one', made.ok && /^Pilot\d{4}$/.test(made.you.name), made.you?.name);
    await same.close();
    const again = await bot('again');
    const back = await again.enter({ t: 'guest', token: made.token });
    ok('the same guest, back, by their token', back.ok && back.you.key === made.you.key && back.you.name === made.you.name);
    await again.close();
    await sleep(30);
    const taker = await bot('taker');
    ok('a name is free the moment its guest is gone', (await taker.enter({ t: 'guest', name: made.you.name })).ok);
    const late = await bot('late');
    const lateAuth = await late.enter({ t: 'guest', token: made.token });
    ok('and they come back under another', lateAuth.ok && lateAuth.you.key === made.you.key && lateAuth.you.name !== made.you.name, lateAuth.you?.name);
    await taker.close();
    await late.close();
    ok('no password opens a guest', !(await (await bot('x')).enter({ t: 'login', name: a.you.key, password: 'hunter22' })).ok);
  }

  console.log('\nwhich of two with one name');
  {
    benji.say('/msg Alex for the account');
    ok('the plain name is the account', (await line(alex, (m) => m.kind === 'whisper')).text === 'for the account' && !guest.has('chat', (m) => m.kind === 'whisper'));
    benji.say('/msg guest:Alex for the guest');
    const w = await line(guest, (m) => m.kind === 'whisper');
    ok('guest: and the name is the guest', w.text === 'for the guest');
    guest.say('/r thanks');
    const r = await line(benji, (m) => m.kind === 'whisper');
    ok('who answers as one', r.text === 'thanks' && r.from.tag === 'guest' && r.from.key === guest.auth.you.key);
    benji.say('/tpa guest:Alex');
    ok('a teleport request reaches the guest', (await guest.next('tpreq')).from.name === 'Benji' && !alex.has('tpreq'));
    guest.say('/tpdeny');
    benji.say('/party invite guest:Alex');
    const invite = await guest.next('partyInvite');
    guest.send({ t: 'social', cmd: 'party', op: 'accept', name: invite.from.name });
    const party = await benji.next('party', (m) => m.party?.members.length === 2);
    ok('and a party invitation, and they can join', party.party.members.some((m) => m.key === guest.auth.you.key && m.tag === 'guest'));
    ok('a party with a guest in it is kept without them', game.social.toJSON().every((p) => p.members.every((k) => !k.startsWith('guest_'))));
    benji.say('/party leave');
    guest.say('/friend add Benji');
    ok('a guest keeps no friends', /Guests cannot/.test((await line(guest, (m) => m.kind === 'error')).text));
    benji.say('/friend add guest:Alex');
    ok('nor is kept as one', /is a guest/.test((await line(benji, (m) => m.kind === 'error')).text));
    // With the account away, its name is still not the guest's.
    await alex.close();
    await sleep(30);
    benji.say('/msg Alex private');
    const refused = await line(benji, (m) => m.kind === 'error');
    ok('with the account offline, its whispers do not go to the guest', /guest:Alex/.test(refused.text) && !guest.has('chat', (m) => m.text === 'private'), refused.text);
    await alex.open();
    await alex.enter({ t: 'login', name: 'Alex', password: 'hunter22' });
  }

  console.log('\nwhat guests explore');
  {
    const shared = () => game.sharedMap('earth').map.cells.size;
    await sleep(50);
    const before = shared();
    const p = guest.player;
    game.accept(p, { ...p.state, lat: 10, lon: 10 }, game.now(), { leg: true });
    ok('is on their own map', p.record.on('earth').explored.cells.size > 0);
    ok('and not in everybody\'s total', shared() === before, `${before} ${shared()}`);
    const b = benji.player;
    game.accept(b, { ...b.state, lat: 20, lon: 20 }, game.now(), { leg: true });
    ok('an account\'s is', shared() > before);
    game.store.flush();
    ok('nothing of a guest is written down', !readdirSync(join(dir, 'players')).some((f) => f.startsWith('guest_'))
      && !readFileSync(join(dir, 'index.json'), 'utf8').includes('guest_') && !readFileSync(join(dir, 'accounts.json'), 'utf8').includes('guest_'));
    p.record.on('earth').waypoints = [];
    // To another world and back in, as the page does it: a reload, with the token.
    p.lastTravelAt = -Infinity;
    guest.say('/travel moon');
    await guest.next('travelled');
    await guest.close();
    const thief = await bot('thief');
    ok('their name waits for them on the way to another world', !(await thief.enter({ t: 'guest', name: 'Alex' })).ok);
    await thief.close();
    const token = guest.auth.token;
    await guest.open();
    const moon = await guest.enter({ t: 'guest', token, name: 'Alex' });
    ok('where they arrive the same guest', moon.ok && moon.world === 'moon' && moon.you.name === 'Alex');
    ok('with what they explored before', game.records.get(moon.you.key).on('earth').explored.cells.size > 0);
  }

  console.log('\na guest who makes an account');
  {
    const g = await bot('g');
    const was = await g.enter({ t: 'guest', name: 'Newbie' });
    game.accept(g.player, { ...g.player.state, lat: 30, lon: 30 }, game.now(), { leg: true });
    const n = await bot('n');
    const now = await n.enter({ t: 'signup', name: 'Newbie', password: 'hunter22', guest: was.token });
    ok('keeps what they explored', now.ok && !now.you.tag && game.records.get('newbie').on('earth').explored.cells.size > 1);
    ok('and is a guest no longer', !game.guests.byToken(was.token) && !game.byKey.has(was.you.key));
    await n.close();
  }

  console.log('\nCrazyGames players');
  const crazy = await bot('crazy');
  {
    const early = await crazy.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U1', username: 'Alex.Q' }) });
    ok('until this game\'s ID is set nobody signs in that way', !early.ok && early.from === 'platform');
    alex.send({ t: 'admin', op: 'settings', crazygamesGameId: ' 4242 ' });
    await alex.next('admin', (m) => m.op === 'state' && m.server.crazygamesGameId === '4242');
    ok('an admin sets it in the panel, and the server says so', game.publicInfo().features.includes('crazygames'));
    const bad = {
      'signed by somebody else': crazyToken({ userId: 'U1', username: 'Alex.Q' }, { key: other.privateKey }),
      'for another game': crazyToken({ userId: 'U1', username: 'Alex.Q', gameId: '9' }),
      'run out': crazyToken({ userId: 'U1', username: 'Alex.Q', exp: Date.now() / 1000 - 600 }),
      'saying it needs no signature': crazyToken({ userId: 'U1', username: 'Alex.Q' }, { header: { alg: 'none' } }),
      'that is not one': 'nonsense',
    };
    for (const [what, token] of Object.entries(bad)) ok(`a token ${what} is refused`, !(await crazy.enter({ t: 'platform', platform: 'crazygames', token })).ok);
    const cg = await crazy.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U1', username: 'Alex' }) });
    ok('a good one signs in, under their CrazyGames name', cg.ok && cg.you.tag === 'crazygames' && cg.you.name === 'Alex' && cg.you.key === crazyKey('U1'), cg.error);
    ok('the keys are fetched once, not every time', fetched === 1, String(fetched));
    ok('no admin, though an admin is called that', !cg.you.admin && !cg.you.adminRole);
    ok('three called Alex, three people', new Set([alex.id, guest.id, crazy.id].map((id) => game.players.get(id).key)).size === 3);
    const cgGuest = await bot('cg guest');
    const gg = await cgGuest.enter({ t: 'guest', platform: 'crazygames' });
    ok('their guests and their players are one colour', cg.you.colour === PLATFORM_COLOURS.crazygames && gg.you.colour === PLATFORM_COLOURS.crazygames);
    ok('which no normal player or guest has', [alex, benji, guest].every((p) => p.player.colour !== PLATFORM_COLOURS.crazygames));
    ok('a guest there says guest', gg.you.tag === 'guest');
    ok('the list says there is no voice', game.rosterEntry(crazy.player).voice === false && game.rosterEntry(cgGuest.player).voice === false && game.rosterEntry(guest.player).voice === undefined);
    crazy.say('hi all');
    const said = await line(benji, (m) => m.text === 'hi all');
    ok('the same chat, tagged', said.from.tag === 'crazygames' && said.from.colour === PLATFORM_COLOURS.crazygames);
    const before = game.sharedMap('earth').map.cells.size;
    game.accept(crazy.player, { ...crazy.player.state, lat: -20, lon: -20 }, game.now(), { leg: true });
    ok('what a CrazyGames player explores counts', game.sharedMap('earth').map.cells.size > before);
    benji.send({ t: 'voice', to: crazy.id, kind: 'offer', data: { ask: true } });
    await sleep(40);
    ok('nobody can call them', !crazy.has('voice'));
    // A guest there who logs in for the first time keeps their ground.
    game.accept(cgGuest.player, { ...cgGuest.player.state, lat: 40, lon: 40 }, game.now(), { leg: true });
    const login = await bot('login');
    const inn = await login.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U2', username: 'Rusty_Cake' }), guest: gg.token });
    ok('a guest who logs in keeps what they explored', inn.ok && game.records.get(crazyKey('U2')).on('earth').explored.cells.size > 1);
    await login.close();
    await sleep(30);
    const renamed = await bot('renamed');
    const r = await renamed.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U2', username: 'Crusty' }) });
    ok('a new name there is a new name here, the same player', r.ok && r.you.name === 'Crusty' && r.you.key === inn.you.key);
    await renamed.close();
    ok('nobody signs in to one with a password', !(await (await bot('x')).enter({ t: 'login', name: crazyKey('U1'), password: 'hunter22' })).ok);
    ok('they are on disk, for next time', existsSync(join(dir, 'players', `${crazyKey('U2')}.json`)));
  }

  console.log('\nthe chat filter');
  {
    const rot = (t) => t.replace(/[a-z]/g, (c) => String.fromCharCode(((c.charCodeAt(0) - 84) % 26) + 97));
    const bad = ['fuvg', 'shpx', 'ovgpu'].map(rot);
    for (const word of bad) ok(`${word[0]}… is starred`, cleanText(`well ${word}!`) === `well ${'*'.repeat(word.length)}!`);
    ok('and spelt round it', !/[a-z]/i.test(cleanText(bad[0].split('').join('.')).replace(/\./g, '')) && cleanText(`${bad[0][0]}${bad[0][1]}1${bad[0][3]}`) === '****'
      && cleanText(bad[1].replace('u', 'uuuu')) === '*'.repeat(bad[1].length + 3));
    for (const fine of ['Scunthorpe', 'cockpit assassin grape Essex', 'classic passage', 'Nigeria and Niger', 'shiitake', 'at 455 m, 12:30', 'what the hell', 'assess the asset'])
      ok(`"${fine}" is left alone`, cleanText(fine) === fine, cleanText(fine));
    ok('names too', isRudeName(`x${bad[1]}x`) && !isRudeName('Cockpit') && !isRudeName('Alexander'));
    benji.say(`oh ${bad[0]}`);
    ok('in chat', (await line(alex, (m) => m.from?.name === 'Benji' && m.kind === 'chat')).text === 'oh ****');
    benji.say(`/msg guest:Alex ${bad[1]} you`);
    ok('in whispers', (await line(guest, (m) => m.kind === 'whisper')).text === '**** you');
    benji.say(`/me ${bad[2]}es`);
    ok('and in /me', /^\*+$/.test((await line(alex, (m) => m.kind === 'me')).text));
  }

  console.log('\nreporting somebody');
  {
    guest.say('I am being horrid');
    benji.say('/report guest:Alex being horrid');
    ok('the one reporting is told it was kept', /Reported \[guest\] Alex/.test((await line(benji, (m) => /Reported/.test(m.text))).text));
    ok('an admin who is on is told', /Benji reported \[guest\] Alex: being horrid/.test((await line(alex, (m) => /reported/.test(m.text))).text));
    const kept = JSON.parse(readFileSync(join(dir, 'reports.json'), 'utf8')).reports[0];
    ok('it is written down with what they said', kept.about === '[guest] Alex' && kept.said.some((l) => l.text === 'I am being horrid'));
    ok('only what the one reporting could see', !kept.said.some((l) => l.kind === 'whisper' && l.to));
    alex.say('/reports');
    ok('/reports lists it', /Benji reported \[guest\] Alex/.test((await line(alex, (m) => m.kind === 'help')).text));
    for (let i = 0; i < 5; i++) benji.say('/report guest:Alex again');
    ok('and not without end', /enough reports/.test((await line(benji, (m) => m.kind === 'error' && /reports/.test(m.text))).text));
  }

  console.log('\na page that has stopped for an ad');
  {
    const at = { lat: 46.6, lon: 7.95, alt: 900 };
    const put = (b) => {
      const p = b.player;
      Object.assign(p, { pending: null, limbo: false, world: 'earth', dead: false, health: 20, immuneUntil: 0, combatUntil: 0, arrivedAt: game.now() });
      game.accept(p, { ...at, agl: 0, vel: [0, 0, 0], yaw: 0, pitch: 0, roll: 0, flags: FLAG.ground, item: 0 }, game.now(), { leg: true });
      p.lastStateAt = game.now();
      b.pos = at;
    };
    const swing = async () => {
      await sleep(700);
      benji.swings = (benji.swings ?? 0) + 1;
      benji.at(at.lat, at.lon, at.alt, { item: SWORD_SLOT, flags: FLAG.ground | (benji.swings % 2 ? FLAG.swing : 0) });
      benji.send({ t: 'attack', target: crazy.id });
      await sleep(60);
    };
    put(benji);
    put(crazy);
    crazy.send({ t: 'away', on: true });
    await sleep(40);
    ok('says so, and is away', game.isAway(crazy.player));
    await swing();
    ok('nobody can hurt them', crazy.player.health === 20, String(crazy.player.health));
    crazy.player.world = 'moon';
    crazy.player.oxygen = 100;
    game.tickOxygen(crazy.player, 5, game.now());
    ok('nor does their air run out', crazy.player.oxygen === 100);
    crazy.player.world = 'earth';
    crazy.send({ t: 'away', on: false });
    await sleep(40);
    ok('back, with a moment to look round', !game.isAway(crazy.player) && crazy.player.immuneUntil > game.now());
    crazy.player.immuneUntil = 0;
    await swing();
    ok('and then they can be hit again', crazy.player.health < 20, String(crazy.player.health));
    crazy.player.lastAwayAt = -Infinity;
    crazy.send({ t: 'away', on: true });
    await sleep(40);
    ok('not a way out of a fight', !game.isAway(crazy.player));
    crazy.player.combatUntil = 0;
    crazy.send({ t: 'away', on: true });
    await sleep(40);
    crazy.at(at.lat, at.lon, at.alt);
    await sleep(40);
    ok('playing on ends it', !game.isAway(crazy.player));
    crazy.send({ t: 'away', on: true });
    await sleep(40);
    ok('nor again and again', !game.isAway(crazy.player));
    ok('and none of it is held against them', game.cheats.score(crazy.player.key) === 0);
  }

  console.log('\nbanning');
  {
    alex.say('/kick guest:Alex bye');
    ok('the guest is kicked, not the account', /bye/.test((await guest.next('kick')).reason) && game.byKey.has('alex'));
    alex.say('/ban cg:Alex cheating');
    ok('a CrazyGames player can be banned', /cheating/.test((await crazy.next('kick')).reason) && !!game.bans[crazyKey('U1')]);
    const again = await bot('again');
    ok('and stays out', /Banned/.test((await again.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U1', username: 'Alex' }) })).error));
    alex.say('/unban cg:Alex');
    await line(alex, (m) => /can come back/.test(m.text));
    ok('until they are let back', (await again.enter({ t: 'platform', platform: 'crazygames', token: crazyToken({ userId: 'U1', username: 'Alex' }) })).ok);
  }

  console.log('\na private server');
  {
    game.config.joinCode = 'sesame';
    const g = await bot('g');
    ok('takes no guests', !g.welcome.server.features.includes('guest') && !(await g.enter({ t: 'guest' })).ok);
    game.config.joinCode = '';
    game.config.openSignups = false;
    ok('nor does one taking nobody new', !(await g.enter({ t: 'guest' })).ok);
    game.config.openSignups = true;
  }
} catch (error) {
  failures += 1;
  console.error(error);
}

console.log(`\n${passes} passed, ${failures} failed`);
await server.stop?.();
rmSync(dir, { recursive: true, force: true });
process.exit(failures ? 1 : 0);
