#!/usr/bin/env node
/**
 * The TerraGlide server.
 *
 *   node server/server.mjs                 -> http://localhost:8080, game and server
 *   PORT=3000 node server/server.mjs       -> another port
 *   node server/server.mjs --reset-password NAME NEWPASSWORD
 *   node server/server.mjs --admin NAME    -> make an account an admin
 *
 * One process, one port, nothing to install. It serves the game itself, so
 * the server's own address is playable — open it and you are joining it — and
 * it takes the WebSocket on the same port at /ws, which is what the copy on
 * GitHub Pages and the single-file downloads connect to.
 *
 * See HOSTING.md for putting it on the internet.
 */

import { createServer } from 'node:http';
import { createReadStream, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Accounts } from './accounts.mjs';
import { ROOT, loadConfig } from './config.mjs';
import { Game } from './game.mjs';
import { Store } from './store.mjs';
import { refuse, upgrade } from './ws.mjs';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * What the web half will hand out: the game and nothing else.
 *
 * An allow-list rather than "everything under the folder", because this
 * folder also holds the server — and the server's data directory holds every
 * account's password hash. Nothing outside these is ever served, whatever the
 * path asks for.
 */
const PUBLIC_FILES = new Set([
  'index.html', 'terraglide.html', 'terraglide-online.html', 'terraglide.bundle.js',
  'LICENSE', 'THIRD-PARTY.md', 'README.md', 'HOSTING.md',
]);
const PUBLIC_DIRS = ['src/', 'styles/', 'vendor/', 'assets/'];
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.md', '.txt', '.bend']);

function isPublic(relative) {
  if (relative.split('/').some((part) => part.startsWith('.'))) return false;
  return PUBLIC_FILES.has(relative) || PUBLIC_DIRS.some((dir) => relative.startsWith(dir));
}

const gzipCache = new Map();

function compressed(file, mtime) {
  const cached = gzipCache.get(file);
  if (cached && cached.mtime === mtime) return cached.body;
  const body = gzipSync(readFileSync(file), { level: 6 });
  gzipCache.set(file, { mtime, body });
  return body;
}

/**
 * The files the page asks for by name, which it asks for at an address that
 * carries their version.
 *
 * Every file here goes out with `Cache-Control: no-cache`, and behind
 * Cloudflare that is not what a browser gets: Cloudflare's Browser Cache TTL
 * replaces any origin max-age shorter than its own, and its default is four
 * hours. Measured on terraglide.dpdns.org, the bundle arrived with
 * `max-age=14400`. So for four hours after an update, anyone who had played
 * recently ran the old game against the new server, and nothing on the page
 * could tell them.
 *
 * A URL that changes with the file is the one cache rule nobody in between can
 * rewrite. The page itself is never cached (Cloudflare does not cache HTML), so
 * it always names the current version, and an unchanged file keeps its URL and
 * its cache.
 */
const VERSIONED = ['terraglide.bundle.js', 'styles/main.css'];
const versions = new Map();

/** A short hash of the file's bytes, worked out again only when it changes. */
function versionOf(file) {
  const info = statSync(file);
  const known = versions.get(file);
  if (known && known.mtime === info.mtimeMs && known.size === info.size) return known.version;
  const version = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
  versions.set(file, { mtime: info.mtimeMs, size: info.size, version });
  return version;
}

/**
 * The page, with two changes: this server serves the game, so the game it
 * serves should join it (see core/boot.js), and the bundle and stylesheet are
 * asked for by version (see VERSIONED).
 */
function indexPage(file) {
  let html = readFileSync(file, 'utf8')
    .replace('<script>', '<script>window.__TERRAGLIDE_SERVER__ = true;</script>\n    <script>');
  for (const name of VERSIONED) {
    let version;
    try {
      version = versionOf(join(ROOT, name));
    } catch {
      continue; // not built: the page falls back to the modules, unversioned
    }
    for (const quote of ["'", '"']) {
      html = html.split(`${quote}./${name}${quote}`).join(`${quote}./${name}?v=${version}${quote}`);
    }
  }
  return html;
}

/**
 * Keeping the built files in step with the sources.
 *
 * The page loads the bundle, not src/, and the bundle is a build output. The
 * server used to build it only when it was missing, so after a `git pull` it
 * went on serving the old game, from new sources, until somebody remembered
 * `node tools/bundle.mjs`. Now it compares times: if anything the build reads
 * is newer than anything the build wrote, it builds again — once at startup,
 * and while running, at most every couple of seconds when a page is opened.
 * A build takes about half a second. A failed one (a file saved halfway through
 * an edit) leaves the last good build in place and is not tried again until a
 * source changes once more.
 */
const BUILD_INPUTS = ['index.html', 'styles', 'src', 'vendor', 'tools/bundle.mjs', 'tools/online.mjs'];
const BUILD_OUTPUTS = ['terraglide.bundle.js', 'terraglide.html', 'terraglide-online.html'];
const BUILD_STEPS = ['tools/bundle.mjs', 'tools/online.mjs'];
const BUILD_CHECK_MS = 2000;

/** The newest modification time under a path. A folder's own counts, so a deleted file does too. */
function newestMtime(path) {
  let info;
  try {
    info = statSync(path);
  } catch {
    return 0;
  }
  if (!info.isDirectory()) return info.mtimeMs;
  let newest = info.mtimeMs;
  for (const name of readdirSync(path)) {
    if (!name.startsWith('.')) newest = Math.max(newest, newestMtime(join(path, name)));
  }
  return newest;
}

/** When the sources last changed, and when the oldest build output was written (-Infinity if one is missing). */
function buildState() {
  const sources = Math.max(...BUILD_INPUTS.map((path) => newestMtime(join(ROOT, path))));
  let built = Infinity;
  for (const name of BUILD_OUTPUTS) {
    try {
      built = Math.min(built, statSync(join(ROOT, name)).mtimeMs);
    } catch {
      built = -Infinity;
    }
  }
  return { sources, built, stale: sources > built };
}

/** Build now, before anything is served. */
function buildIfStale() {
  const state = buildState();
  if (!state.stale) return;
  console.log(state.built === -Infinity ? 'Building the game (first run)…' : 'The game\'s sources changed: rebuilding…');
  for (const step of BUILD_STEPS) {
    const result = spawnSync(process.execPath, [join(ROOT, step)], { cwd: ROOT, stdio: 'inherit' });
    if (result.status !== 0) {
      console.warn(`Could not run ${step}; the game will load module by module where it has to.`);
      return;
    }
  }
}

function runStep(step) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, step)], { cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * The same, while the server runs. Returns a promise while a build is under
 * way (the page waits for it, so the first visitor after an update gets the
 * new game) and null when there is nothing to do. Never blocks the event loop:
 * the build runs in a child process, so the game carries on meanwhile.
 */
function buildKeeper() {
  let checked = 0;
  let running = null;
  let failedAt = 0;
  return function fresh() {
    if (running) return running;
    const now = Date.now();
    if (now - checked < BUILD_CHECK_MS) return null;
    checked = now;
    const state = buildState();
    if (!state.stale || state.sources <= failedAt) return null;
    console.log('The game\'s sources changed: rebuilding…');
    running = (async () => {
      for (const step of BUILD_STEPS) {
        if (!(await runStep(step))) {
          failedAt = state.sources;
          console.warn(`Could not run ${step}; still serving the last build until a source changes again.`);
          return;
        }
      }
      console.log('Rebuilt.');
    })().finally(() => {
      running = null;
    });
    return running;
  };
}

/**
 * Who is on the other end, for rate limits and bans.
 *
 * Behind a proxy every connection comes from the proxy, so with trustProxy on
 * the proxy's own report is used instead — and only the part the proxy wrote.
 * X-Forwarded-For is a list anyone can start: a visitor sends their own, and
 * each proxy on the way appends the address it saw. The first entry is
 * whatever the visitor typed; the last is what our proxy saw, so that one.
 * A proxy that names the visitor in a header of its own (Cloudflare's
 * CF-Connecting-IP) can be named in proxyHeader, which then wins — but only
 * set that behind that proxy, or anyone can send the header themselves.
 */
export function clientAddress(req, config) {
  if (config.trustProxy) {
    const named = config.proxyHeader ? req.headers[String(config.proxyHeader).toLowerCase()] : null;
    if (named) return String(named).split(',')[0].trim();
    const chain = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (chain.length) return chain[chain.length - 1];
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function originAllowed(origin, config) {
  const allowed = config.allowedOrigins;
  if (allowed === '*' || allowed == null) return true;
  const list = Array.isArray(allowed) ? allowed : String(allowed).split(',');
  return list.map((s) => s.trim()).includes(String(origin ?? 'null'));
}

/**
 * `autoBuild` (on when the server is run, off for the checks that import it)
 * keeps the built files in step with the sources while it runs; see
 * buildKeeper.
 */
export function startServer(overrides = {}) {
  const config = { ...loadConfig(), ...overrides };
  const fresh = config.autoBuild ? buildKeeper() : () => null;
  const store = new Store(config.dataDir);
  const accounts = new Accounts(store, config);
  const game = new Game({ config, store, accounts });

  const http = createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/api/status') {
        const answer = (extra = {}) => {
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify({ terraglide: true, ...game.publicInfo(), ...extra }));
        };
        if (req.method === 'POST') {
          // A page holding a session here can say so, to hear how many of its
          // friends are on: the token in the body, as plain text - never the
          // address, which ends up in logs - so it is a simple request a page
          // anywhere may send without asking first.
          let body = '';
          req.setEncoding('utf8');
          req.on('data', (chunk) => {
            body += chunk;
            if (body.length > 512) req.destroy();
          });
          req.on('end', () => {
            try {
              const friends = game.friendsStatus(body.trim());
              answer(friends ? { friends } : {});
            } catch (error) {
              console.error('[http] status', error);
              if (!res.headersSent) res.writeHead(500).end();
            }
          });
          return;
        }
        answer();
        return;
      }
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
        return;
      }
      if (!config.serveGame) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end('This is a TerraGlide server. Join it from the game: Online → server address.');
        return;
      }
      let relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (relative === '' || relative.endsWith('/')) relative += 'index.html';
      const target = normalize(join(ROOT, relative));
      if (!target.startsWith(ROOT + sep) || !isPublic(relative.split(sep).join('/'))) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
        return;
      }
      let info;
      try {
        info = statSync(target);
      } catch {
        info = null;
      }
      if (!info || !info.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
        return;
      }
      const type = TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
      const modified = info.mtime.toUTCString();
      // Asked for by its current version: that URL's content can never
      // change, so it may be kept for good. Anything else must be checked
      // every time — and marked private, because a shared cache that holds it
      // (Cloudflare) also stretches the browser's copy to its own four hours.
      const version = url.searchParams.get('v');
      const pinned = version !== null && VERSIONED.includes(relative) && version === versionOf(target);
      const headers = {
        'Content-Type': type,
        'Last-Modified': modified,
        'Cache-Control': pinned ? 'public, max-age=31536000, immutable' : 'private, no-cache',
        'Access-Control-Allow-Origin': '*',
      };
      if (relative === 'index.html') {
        const send = () => {
          try {
            const body = Buffer.from(indexPage(target));
            res.writeHead(200, { ...headers, 'Content-Length': body.length }).end(body);
          } catch (error) {
            if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Server error');
            console.error('[http]', error);
          }
        };
        const building = fresh();
        if (building) building.then(send, send);
        else send();
        return;
      }
      if (req.headers['if-modified-since'] === modified) {
        res.writeHead(304, headers).end();
        return;
      }
      const gzip = COMPRESSIBLE.has(extname(target).toLowerCase())
        && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      if (gzip) {
        const body = compressed(target, info.mtimeMs);
        res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': body.length, Vary: 'Accept-Encoding' });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      res.writeHead(200, { ...headers, 'Content-Length': info.size });
      if (req.method === 'HEAD') res.end();
      else createReadStream(target).pipe(res);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Server error');
      console.error('[http]', error);
    }
  });

  http.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== '/ws' && path !== '/') return refuse(socket, 404, 'Not Found');
    if (!originAllowed(req.headers.origin, config)) return refuse(socket, 403, 'Forbidden');
    const ws = upgrade(req, socket, head);
    if (ws) game.connect(ws, clientAddress(req, config));
  });

  // A tick that throws is logged and the next one runs: one bad record must
  // not take the whole server, and everybody on it, down with it.
  const timer = setInterval(() => {
    try {
      game.tick();
    } catch (error) {
      console.error('[game] tick failed:', error);
    }
  }, 100);
  timer.unref?.();

  const ready = new Promise((resolve, reject) => {
    http.once('error', reject);
    http.listen(config.port, config.host, () => resolve(http.address()));
  });

  const stop = async () => {
    clearInterval(timer);
    // Nobody is fleeing a fight because the server went away.
    game.stopping = true;
    for (const client of game.clients) {
      // Not a kick that should stick: pages reconnect when it is back.
      game.send(client, { t: 'kick', reason: 'The server is restarting', restart: true });
      client.ws.close(1001, 'server stopping');
    }
    const saved = game.saveAll();
    await new Promise((resolve) => {
      http.close(resolve);
      // Everything is on disk by now. A connection that never finishes
      // closing must not hold the process up with it: once, a stop waited
      // on one for minutes.
      const late = setTimeout(() => {
        http.closeAllConnections?.();
        resolve();
      }, 5000);
      late.unref?.();
    });
    return saved;
  };

  return { config, store, accounts, game, http, ready, stop };
}

async function cli(argv) {
  const config = loadConfig();
  const store = new Store(config.dataDir);
  const accounts = new Accounts(store, config);
  if (argv[0] === '--reset-password') {
    const [, name, password] = argv;
    const result = await accounts.resetPassword(name ?? '', password ?? '');
    store.flush();
    console.log(result.error ?? `Password for ${name} reset; they have been signed out everywhere.`);
    return result.error ? 1 : 0;
  }
  if (argv[0] === '--admin') {
    const account = accounts.get(argv[1] ?? '');
    if (!account) {
      console.log(`No account called ${argv[1]}`);
      return 1;
    }
    account.admin = true;
    accounts.save();
    store.flush();
    console.log(`${account.name} is an admin.`);
    return 0;
  }
  return null;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const code = await cli(process.argv.slice(2));
  if (code !== null) process.exit(code);
  buildIfStale();
  const server = startServer({ autoBuild: true });
  const address = await server.ready.catch((error) => {
    console.error(`Could not listen on ${server.config.host}:${server.config.port}: ${error.message}`);
    process.exit(1);
  });
  const port = address.port;
  console.log(`TerraGlide server "${server.config.name}" is running.`);
  console.log(`  Play here:        http://localhost:${port}`);
  console.log(`  Others connect:   ws://<this machine's address>:${port}/ws  (wss:// behind HTTPS)`);
  console.log(`  Data is saved in: ${server.config.dataDir}`);
  console.log('Press Ctrl+C to stop.');
  // The last resort: a promise nobody caught is logged and the server carries
  // on. One bad message must not take everybody's game down with it.
  process.on('unhandledRejection', (error) => {
    console.error('Unhandled rejection (the server carries on):', error);
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      if (stopping) process.exit(1);
      stopping = true;
      console.log('\nSaving and stopping…');
      await server.stop();
      process.exit(0);
    });
  }
}
