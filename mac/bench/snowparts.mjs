// TerraGlide benchmark: a fresh player on Auto, on simulated slower computers.
//   node bench.mjs --root <built checkout> --out <folder> --machine potato --scene all
//     [--cache <folder>] [--profile glide|arrive] [--short]   (--short: 12 s a scene, for trying the tool)
//   PW=<node_modules/ with playwright>   CHANNEL=chrome       (as the picture tools)
import http from 'node:http'; import netlib from 'node:net';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

/* ---- The machines: slowdowns of the computer this runs on (made for an Apple M1). ---- */
const MACHINES = {
  // Factors from published Geekbench 6 single-core and GFLOPS / GFXBench figures, against the M1's.
  // Celeron J3060, 2016 mini PC or Chromebook
  potato: { cpu: 12, gpu: 18, w: 1366, h: 768, dpr: 1, mbit: 10, rtt: 60, cores: 2, mem: 4, name: 'ANGLE (Intel, Intel(R) HD Graphics 400 Direct3D11)' },
  // Celeron N4020, 2019 budget laptop
  weak: { cpu: 6, gpu: 21, w: 1366, h: 768, dpr: 1, mbit: 20, rtt: 40, cores: 2, mem: 4, name: 'ANGLE (Intel, Intel(R) UHD Graphics 600 Direct3D11)' },
  // i5-8250U, 2017 office laptop
  low: { cpu: 2.1, gpu: 6.2, w: 1920, h: 1080, dpr: 1, mbit: 50, rtt: 30, cores: 8, mem: 8, name: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11)' },
  // i5-1135G7, 2020 laptop
  medium: { cpu: 1.4, gpu: 1.9, w: 1920, h: 1080, dpr: 1, mbit: 100, rtt: 20, cores: 8, mem: 8, name: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11)' },
  // Nothing slowed and nothing pretended. Tiles still come from the disk cache, at no added delay.
  mine: { cpu: 1, gpu: 0, w: 1440, h: 900, dpr: 2, mbit: 0, rtt: 0 },
};
const SNOW = { lat: 46.6235, lon: 8.0365 };
const AMALFI = { lat: 40.63, lon: 14.60 };
const DATE = '2026-12-31T11:00:00Z';
const HZ = 60;
// Between the frames of a slowed run this Mac's graphics chip idles and clocks down, and its timer then
// reads high. Measured on twelve views on Low (pace.mjs: one frame every 130 ms against ten in a row at full
// clock): what it reads = 1.89 ms + 1.46 x what the frame costs, right to within 10 percent. That is turned
// round here. Keeping the chip busy between frames did not help: it read the same, or higher.
const READS = { more: 1.89, times: 1.46 };
const args = process.argv.slice(2);
const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : f; };
const ROOT = resolve(flag('root', '.')); const OUT = resolve(flag('out', 'bench-out'));
const CACHE = resolve(flag('cache', join(OUT, 'cache')));
const MACHINE = flag('machine', 'mine'); const M = MACHINES[MACHINE] && { ...MACHINES[MACHINE] };
const ALL = ['arrive', 'look', 'walk', 'walkback', 'costs', 'sprint', 'back', 'glide', 'amalfi', 'probe'];
const SCENES = flag('scene', 'all') === 'all' ? ALL : flag('scene', 'all').split(',');
const PROFILE = flag('profile', '');
// --trace: what the page thread does, task by task (trace.mjs beside this reads it). --unbuilt: modules, so that files have names.
// --times arrive=35,sprint=30: seconds for a scene.
const TRACE = args.includes('--trace'); const UNBUILT = args.includes('--unbuilt');
const TIMES = Object.fromEntries(flag('times', '').split(',').filter(Boolean).map((x) => x.split('=')).map(([k, v]) => [k, Number(v)]));
const SECONDS = Number(flag('seconds', args.includes('--short') ? 12 : 40));
if (!M || SCENES.some((s) => !ALL.includes(s))) { console.error('unknown machine or scene'); process.exit(2); }
mkdirSync(OUT, { recursive: true }); mkdirSync(CACHE, { recursive: true });

/* ---- The game's own files ---- */
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const files = new Map();
// --real: nothing stored and nothing answered here. The browser goes to the real servers by itself, and where the
// machine has a slow line, through a tunnel that lets bytes past at that pace (so Chrome keeps its own connections).
const REAL = args.includes('--real');
const web = http.createServer(async (req, res) => {
  const p = join(ROOT, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, ''));
  if (UNBUILT && p.endsWith('terraglide.bundle.js')) { res.writeHead(404); res.end(); return; }
  try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); if (REAL && M.mbit) await travel(/\.(js|css|html|json|svg)$|\/$/.test(p) ? gzipSync(b).length : b.length); res.writeHead(200, { 'content-type': TYPES[extname(p.endsWith('/') ? 'index.html' : p)] ?? 'application/octet-stream' }); res.end(b); } catch { res.writeHead(404); res.end(); }
});
// One fixed port, so that what the page asks of others never differs between runs.
await new Promise((d, no) => { web.once('error', no); web.listen(Number(flag('port', 8871)), '127.0.0.1', d); });
const BASE = `http://127.0.0.1:${web.address().port}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/* ---- The network: everything shares one line of M.mbit, and waits M.rtt first. ---- */
let lineFree = 0;
async function travel(bytes) {
  if (!M.mbit) return;
  const now = performance.now(); const starts = Math.max(now + M.rtt, lineFree);
  lineFree = starts + (bytes * 8) / (M.mbit * 1000);
  await sleep(Math.max(0, lineFree - now));
}
let tunnel = null;
if (REAL && M.mbit) {
  tunnel = http.createServer((q, r) => { r.writeHead(501); r.end(); });
  tunnel.on('connect', (q, near, head) => {
    const i = q.url.lastIndexOf(':'); const far = netlib.connect(Number(q.url.slice(i + 1)), q.url.slice(0, i));
    const end = () => { near.destroy(); far.destroy(); }; near.on('error', end); far.on('error', end); near.on('close', end);
    far.on('connect', () => { near.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) far.write(head); near.on('data', (d) => far.write(d)); });
    // What comes back queues for the one line, in order, after the wait.
    let chain = Promise.resolve(); let held = 0;
    far.on('data', (d) => { net.bytes += d.length; held += d.length; if (held > 262144) far.pause(); const sent = travel(d.length); chain = chain.then(() => sent).then(() => { held -= d.length; if (held < 131072) far.resume(); if (!near.destroyed) near.write(d); }); });
    far.on('end', () => { chain = chain.then(() => near.end()); });
  });
  await new Promise((d) => tunnel.listen(0, '127.0.0.1', d));
}
const net = { hits: 0, misses: 0, failed: 0, bytes: 0, hosts: {} };
const going = new Map();
async function answer(req) {
  const key = createHash('sha1').update(req.method() + ' ' + req.url() + ' ' + (req.postData() ?? '')).digest('hex');
  const file = join(CACHE, key);
  if (existsSync(`${file}.json`)) { net.hits++; return { ...JSON.parse(readFileSync(`${file}.json`, 'utf8')), body: readFileSync(`${file}.bin`) }; }
  if (going.has(key)) return going.get(key);
  const work = (async () => {
    net.misses++;
    let out;
    try {
      const r = await fetch(req.url(), { method: req.method(), body: req.postData() ?? undefined, headers: req.postData() ? { 'content-type': req.headers()['content-type'] ?? 'text/plain' } : {}, signal: AbortSignal.timeout(20000) });
      out = { status: r.status, type: r.headers.get('content-type') ?? 'application/octet-stream', body: Buffer.from(await r.arrayBuffer()) };
    } catch { net.failed++; return null; }
    // Faults of the moment are not kept: 429 and 5xx would then come back for ever.
    if (out.status < 500 && out.status !== 429) { writeFileSync(`${file}.bin`, out.body); writeFileSync(`${file}.json`, JSON.stringify({ status: out.status, type: out.type })); }
    return out;
  })();
  going.set(key, work); try { return await work; } finally { going.delete(key); }
}

/* ---- The browser ---- */
const { chromium } = createRequire(process.env.PW ?? '/opt/node22/lib/node_modules/')('playwright');
const load0 = os.loadavg()[0];
// --keep <folder>: a browser that keeps its shader and file cache there, for a second start.
const KEEP = flag('keep', ''); const HOW = { headless: !args.includes('--headed'), ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}), args: ['--ignore-gpu-blocklist', '--enable-precise-memory-info', ...(process.platform === 'linux' ? ['--no-sandbox'] : [])] };
if (tunnel) HOW.proxy = { server: `http://127.0.0.1:${tunnel.address().port}`, bypass: '127.0.0.1' };
const PAGE = { viewport: { width: M.w, height: M.h }, deviceScaleFactor: M.dpr, serviceWorkers: 'block' };
const kept = KEEP ? await chromium.launchPersistentContext(resolve(KEEP), { ...HOW, ...PAGE }) : null;
const browser = kept ? kept.browser() : await chromium.launch(HOW);
const stop = async (code) => { await (kept ?? browser).close().catch(() => {}); process.exit(code); };
process.on('SIGINT', () => stop(1)); process.on('SIGTERM', () => stop(1));
const context = kept ?? await browser.newContext(PAGE);
const page = await context.newPage(); const errors = [];
page.on('pageerror', (e) => errors.push(e.message.slice(0, 300)));
const said = []; page.on('console', (m) => { if (/^(error|warning)$/.test(m.type())) said.push(`${m.type()}: ${m.text().slice(0, 300)}`); });
if (!REAL) await context.route('**/*', async (route) => {
  const req = route.request(); const url = req.url();
  try {
    if (/^(data|blob):/.test(url)) return await route.continue();
    if (url.startsWith(BASE)) {
      if (M.mbit) { // sent zipped, as a web server would
        const p = new URL(url).pathname; let n = files.get(p);
        if (n === undefined) { try { const b = readFileSync(join(ROOT, p.endsWith('/') ? `${p}index.html` : decodeURIComponent(p))); n = /\.(js|css|html|json|svg)$|\/$/.test(p) ? gzipSync(b).length : b.length; } catch { n = 200; } files.set(p, n); }
        await travel(n);
      }
      return await route.continue();
    }
    const a = await answer(req); if (!a) return await route.abort();
    net.bytes += a.body.length; const host = new URL(url).host; net.hosts[host] = (net.hosts[host] ?? 0) + 1;
    await travel(a.body.length + 400);
    await route.fulfill({ status: a.status, headers: { 'content-type': a.type, 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: a.body });
  } catch { /* the page gave up on it */ }
});

await page.addInitScript(({ M, DATE, SNOW, HZ }) => {
  // A player who has never been here. Two things are said for them, so that every run is
  // the same: where they stand, and that the help card has been read. No setting is touched.
  try {
    if (M.keep && !sessionStorage.getItem('bench')) { localStorage.clear(); sessionStorage.setItem('bench', '1'); }
    if (!localStorage.getItem('terraglide.last-position')) {
      localStorage.setItem('terraglide.last-position', JSON.stringify({ ...SNOW, flying: false }));
      localStorage.setItem('terraglide.seen-intro', 'true');
    }
  } catch { /* a blank page */ }
  const Real = Date; const shift = Real.parse(DATE) - Real.now();
  class Shifted extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } }
  window.Date = Shifted;
  if (M.cores) {
    Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => M.cores });
    Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => M.mem });
    const get = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (p) { return p === 0x9246 ? M.name : get.call(this, p); };
  }
  // --trace: which shader was waited for and which picture was sent, when it took the page over 4 ms.
  const slow = window.__slow = []; if (M.trace) { const G = WebGL2RenderingContext.prototype; const of = new WeakMap(); const attach = G.attachShader; G.attachShader = function (p, sh) { const t = this.getShaderSource(sh) ?? ''; const n = /SHADER_NAME (\S+)/.exec(t)?.[1]; const d = [...t.matchAll(/^#define ([A-Z][A-Z_]+)\s*$/gm)].map((x) => x[1]).filter((x) => !/^(USE_|STANDARD|PHYSICAL|attribute|varying)/.test(x)).slice(0, 12).join(' '); of.set(p, `${n ?? '?'} ${d} ${t.length}`); return attach.call(this, p, sh); };
    for (const f of ['getProgramInfoLog', 'getProgramParameter', 'getActiveUniform', 'getUniformLocation', 'useProgram', 'linkProgram', 'compileShader', 'getShaderInfoLog', 'texSubImage2D', 'texImage2D', 'generateMipmap', 'drawElements', 'drawArrays', 'readPixels']) { const real = G[f]; G[f] = function (...a) { const t = performance.now(); const r = real.apply(this, a); const ms = performance.now() - t; if (ms > 4) slow.push([Math.round(t), Math.round(ms), f, /^tex/.test(f) ? a.map((x) => (typeof x === 'number' ? x : x?.constructor?.name + (x?.width ? ` ${x.width}x${x.height}` : ''))).slice(-7).join(',') : of.get(a[0]) ?? '']); return r; }; } }
  const B = window.__bench = { frames: [], long: [], secs: [], under: [], first: 0, scene: '', gpu: 0, gpuSeen: 0, hook: null };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) B.long.push([e.startTime, e.duration]); }).observe({ entryTypes: ['longtask'] }); } catch { /* not told */ }

  const drive = (g) => {
    const gl = g.renderer.getContext(); const ext = M.noTimer ? null : gl.getExtension('EXT_disjoint_timer_query_webgl2');
    B.timer = Boolean(ext); const asked = []; const px = new Uint8Array(4);
    const period = 1000 / HZ; let due = performance.now(); let lastSec = -1; let last = 0;
    const readGpu = () => {
      while (asked.length && gl.getQueryParameter(asked[0].q, gl.QUERY_RESULT_AVAILABLE)) {
        const { q, f } = asked.shift();
        if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) { const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; f[2] = ms; B.gpu = M.gpu ? Math.max(ms / 3, (ms - M.reads.more) / M.reads.times) : ms; B.gpuSeen++; }
        gl.deleteQuery(q);
      }
    };
    // What Auto sees: every window it judges, and how the frames in it were.
    const A = B.auto = []; let win = []; const aq = g.autoQuality; const was = aq.update.bind(aq); let lastBusy = 0;
    aq.update = (dt) => { const cool = aq.cooldown > 0; const held = aq.window; const r = was(dt); if (cool) { win = []; return r; } win.push([dt * 1000, Boolean(g.terrain.pass?.making), g.streamer.active + g.elevation.active, B.frames.at(-1)?.[1] ?? 0, B.gpu]);
      if (aq.window < held || r) { const n = win.length; const sum = win.reduce((a, b) => a + b[0], 0); const m = (i) => { const o = win.map((x) => x[i]).sort((a, b) => a - b); return +(o[n >> 1] ?? 0).toFixed(1); }; A.push({ t: Math.round(performance.now()), scene: B.scene, tier: g.settings.get('autoTier'), best: g.settings.get('bestGraphics'), fps: +((n * 1000) / sum).toFixed(1), perfFps: +g.perf.fps.toFixed(1), frames: n, over17: win.filter((x) => x[0] > 17.5).length, over34: win.filter((x) => x[0] > 34).length, longest: Math.round(Math.max(...win.map((x) => x[0]))), cpu: m(3), gpu: m(4), making: win.filter((x) => x[1]).length, arriving: win.filter((x) => x[2] > 0).length, change: r ? `${r.from} > ${r.to}${r.best === undefined ? '' : ` best ${r.best}`}` : '' }); win = []; } return r; };
    const frame = (now) => {
      if (B.hook) B.hook(g, now);
      const f = [now, 0, -1, g.terrain.stats.built]; let q = null;
      if (ext) { readGpu(); if (asked.length < 6 && !B.noQ) { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); } }
      const t = performance.now(); g.runFrame(now); f[1] = performance.now() - t;
      if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); asked.push({ q, f }); }
      else if (!ext && !M.noTimer) { const a = performance.now(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); f[2] = performance.now() - a; B.gpu = f[2]; }
      B.frames.push(f);
      const s = g.streamer; const e = g.elevation; const st = g.terrain.stats;
      const busy = s.active + s.queue.length + e.active + e.queue.length;
      if (!B.first && st.drawn > 0 && (s.stats.exact + s.stats.stretched) > 0) B.first = performance.now();
      const p = g.player.position; const node = g.terrain.nodeAt(p.x, p.z);
      B.under.push([now, node ? node.key : '', node ? (g.streamer.entries.get(node.key)?.state === 2 ? 1 : 0.5) : 0, node ? node.builtElevZoom : -1, busy, st.drawn]);
      const sec = Math.floor(now / 1000);
      if (sec !== lastSec) {
        const S = g.settings; const share = st.drawn ? s.stats.exact / Math.max(1, s.stats.exact + s.stats.stretched + s.stats.bare) : 0;
        B.secs.push({ t: Math.round(now), scene: B.scene, tier: S.get('graphics') === 'auto' ? S.get('autoTier') : `${S.get('graphics')} (by hand)`, best: S.get('bestGraphics'), scale: +g.perf.scale.toFixed(2), drawn: st.drawn, built: st.built, busy, sharp: +share.toFixed(2), heap: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6), agl: Math.round(g.player.altitudeAboveGround), kmh: Math.round(g.player.velocity.length() * 3.6) });
        lastSec = sec;
      }
      last = now;
    };
    if (!M.gpu) { const go = (t) => { requestAnimationFrame(go); frame(t); }; requestAnimationFrame(go); return; }
    // A slower machine: the next frame starts on the first beat of a 60 Hz screen after both
    // the processor and the (stretched) graphics chip are done. The GPU time is the last one
    // that has been read back, a frame or two old, so that nothing ever waits for it.
    // Kept on the screen's own beat (t0 + n periods), and woken by a message rather than by a
    // short timer: a browser makes a nested setTimeout wait 4 ms at least, which made every
    // 16.7 ms frame 20.5 ms and had Auto turning levels down for nothing.
    const t0 = performance.now(); const post = new MessageChannel();
    const wake = () => {
      const left = due - performance.now();
      if (left <= 6) { post.port2.postMessage(0); return; }
      const ms = burn(Math.min(left - 5, 10)); setTimeout(ms ? wake : step, ms ? Math.max(0, ms - 1) : left - 5);
    };
    // The heavy thing: asked for so many ms, answers how many it gave. Its own speed is measured as it goes.
    let fire = null; const burns = []; let perMs = 0;
    if (ext && M.busy) import('/vendor/three/three.module.js').then((T) => {
      const geo = new T.BufferGeometry(); geo.setAttribute('position', new T.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
      const mat = new T.ShaderMaterial({ uniforms: { uN: { value: 100 } }, vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.5, 1.0); }', fragmentShader: 'uniform float uN; void main() { vec2 p = gl_FragCoord.xy; for (float i = 0.0; i < 20000.0; i++) { if (i >= uN) break; p = fract(sin(p.yx * 12.9898 + i) * 43758.5453); } gl_FragColor = vec4(p, 0.0, 1.0); }', depthTest: false, depthWrite: false });
      const mesh = new T.Mesh(geo, mat); mesh.frustumCulled = false; const scene = new T.Scene(); scene.add(mesh); fire = { scene, mat, small: new T.WebGLRenderTarget(256, 256), eye: new T.Camera() };
    });
    const burn = (ms) => {
      if (!fire || g.renderer.getRenderTarget()) return 0;
      while (burns.length && gl.getQueryParameter(burns[0].q, gl.QUERY_RESULT_AVAILABLE)) { const { q, n } = burns.shift(); const took = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; gl.deleteQuery(q); if (took > 0.05) { const now = n / took; perMs = perMs ? perMs * 0.8 + now * 0.2 : now; } }
      const n = perMs ? Math.max(20, Math.min(19000, Math.round(perMs * ms))) : 100; fire.mat.uniforms.uN.value = n;
      const q = burns.length < 6 ? gl.createQuery() : null; if (q) gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      const auto = g.renderer.info.autoReset; g.renderer.info.autoReset = false; g.renderer.setRenderTarget(fire.small); g.renderer.render(fire.scene, fire.eye); g.renderer.setRenderTarget(null); g.renderer.info.autoReset = auto;
      if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); burns.push({ q, n }); } gl.flush(); B.burnt = (B.burnt ?? 0) + 1;
      return ms;
    };
    const step = () => {
      const now = performance.now();
      if (now < due) { wake(); return; }
      const beat = Math.floor((now - t0) / period + 0.02); const start = t0 + beat * period;
      frame(Math.max(start, last + 1));
      const cpu = performance.now() - now; readGpuSafe();
      const need = Math.max(cpu + (now - start), B.gpu * M.gpu);
      due = start + Math.max(1, Math.ceil(need / period - 0.05)) * period;
      wake();
    };
    post.port1.onmessage = step;
    const readGpuSafe = () => { if (ext) readGpu(); };
    step();
  };
  let game;
  Object.defineProperty(window, 'terraglide', { configurable: true, get: () => game, set(g) { game = g; let on = false; g.startLoop = () => { if (!on) { on = true; drive(g); } }; } });
}, { M: { ...M, noTimer: args.includes('--no-timer'), busy: args.includes('--busy'), trace: TRACE, keep: Boolean(KEEP), reads: READS }, DATE, SNOW, HZ });

const FIX = flag('fix', ''); // high+best or high: held there, not Auto
const cdp = await context.newCDPSession(page);
if (M.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: M.cpu });
const LOAD = Number(flag('load', 0)); const spoke = {};
if (LOAD) { await cdp.send('Network.enable'); cdp.on('Network.responseReceived', ({ response: r }) => { const h = new URL(r.url).host; if (!r.url.startsWith(BASE) && h) { const k = `${h} ${r.protocol}`; spoke[k] = (spoke[k] ?? 0) + 1; } }); }
if (!TRACE) await cdp.send('Profiler.enable'); if (!TRACE) await cdp.send('Profiler.setSamplingInterval', { interval: 500 });

/* ---- What the player does in each scene ---- */
const HOOKS = {
  arrive: '() => {}',
  look: '(g, now) => { const B = window.__bench; B.yaw0 ??= g.player.yaw; g.player.yaw = B.yaw0 + Math.min(1, Math.max(0, (now - B.t0 - 4000) / 20000)) * Math.PI * 2; }',
  sprint: '(g) => { g.player.yaw = 185 * Math.PI / 180; g.player.pitch = -0.05; g.input.keys.add("KeyW"); g.input.keys.add("ShiftLeft"); }',
  // Low and fast: held near 150 m over the ground by the nose, a firework every 3 s.
  glide: '(g, now) => { const B = window.__bench; const p = g.player; const D = Math.PI / 180; const t = (now - B.t0) / 1000; p.yaw = (60 + 35 * Math.sin(t / 6)) * D; p.pitch = Math.max(-0.35, Math.min(0.6, (150 - p.altitudeAboveGround) / 250)); if (t > 2 && now - (B.shot ?? -1e9) > 3000) { B.shot = now; g.fireRocket(); } }',
  amalfi: '() => {}',
  walk: '(g) => { g.player.yaw = 185 * Math.PI / 180; g.player.pitch = -0.05; g.input.keys.add("KeyW"); }',
  // Standing, turned round to what was trodden: the steps at your feet, or the lines of a sprint.
  walkback: '(g) => { g.player.yaw = 5 * Math.PI / 180; g.player.pitch = -0.75; }',
  back: '(g) => { g.player.yaw = 5 * Math.PI / 180; g.player.pitch = -0.3; }',
  // What is left of the cost of snow: in blocks of 30 frames, 32 s of sprint and then looking back at it:
  // 0 as it is, 1 no cell drawn by the shader for prints, 2 the trail's picture drawn four times more, 3 that picture timed alone.
  costs: `(g, now) => { const B = window.__bench; const pass = g.terrain.pass; const back = now - B.t0 > 32000;
    if (!B.cost) { const C = B.cost = { n: 0, mode: 0, log: [], alone: [] }; const gl = g.renderer.getContext(); const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); const asked = [];
      const ready = pass.ready; pass.ready = function (...a) { if (C.mode === 6) { const f = this.fits; const p = this.prints; this.fits = f.map((_, n) => C.bare[n]); this.prints = null; try { return ready.apply(this, a); } finally { this.fits = f; this.prints = p; } } if (C.mode !== 1 || !this.prints) return ready.apply(this, a); const keep = this.prints; this.prints = null; try { return ready.apply(this, a); } finally { this.prints = keep; } };
      const draw = g.snow.draw; g.snow.draw = function (r) { const again = () => { this.trail.changed = true; this.drawnAt = -1e9; draw.call(this, r); };
        while (asked.length && gl.getQueryParameter(asked[0], gl.QUERY_RESULT_AVAILABLE)) { const q = asked.shift(); C.alone.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6); gl.deleteQuery(q); }
        if (C.mode === 5) return; if (C.mode === 3) { const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); draw.call(this, r); gl.endQuery(ext.TIME_ELAPSED_EXT); asked.push(q); return; }
        draw.call(this, r); if (C.mode === 2) for (let i = 0; i < 4; i++) again(); }; }
    const C = B.cost; const k = C.n++; if (!C.bare) { const all = pass.kinds; const list = all.filter((x) => x?.ready && !(x.parts & 4)); C.names = all.filter((x) => x?.ready).map((x) => x.parts); C.bare = pass.fits.map((_, n) => { const want = n & ~4; let best = null; for (const x of list) if ((x.parts & want) === want && (!best || x.dear < best.dear)) best = x; return best ?? pass.fits[n]; }); C.list = list.map((x) => x.parts); C.kind = g.weather?.state?.kind; }
    const modes = back ? [0, 1] : [0, 4, 5, 6]; { const w = g.weather; for (const o of [w.rain?.mesh, w.drops]) if (o) { C.falls = C.falls || o.visible; if (C.mode === 4) o.layers.disableAll(); else if (C.was === 4) o.layers.enable(0); } C.was = C.mode; } C.mode = modes[Math.floor(k / 30) % modes.length]; B.noQ = false; C.log.push([now, C.mode, k % 30, back ? 1 : 0, pass.split?.length ?? -1]);
    if (back) { g.input.keys.clear(); g.player.yaw = 5 * Math.PI / 180; g.player.pitch = -0.3; } else { g.player.yaw = 185 * Math.PI / 180; g.player.pitch = -0.05; g.input.keys.add('KeyW'); g.input.keys.add('ShiftLeft'); } }`,
  // What a sprint costs the chip: 7 s each of these, level held by --fix.
  probe: `(g, now) => { const B = window.__bench; const k = Math.floor((now - B.t0) / 7000); const S = g.settings; const p = g.player; if (k !== B.step) { B.step = k; g.input.keys.clear(); if (k === 3) S.set('realSnow', false); if (k === 4) S.set('realSnow', true); if (k === 5) S.set('graphics', 'medium'); if (k === 6) S.set('graphics', 'low'); }
    if (k >= 1) { p.yaw = 185 * Math.PI / 180; p.pitch = -0.05; } if (k >= 2 && k !== 4) { g.input.keys.add('KeyW'); g.input.keys.add('ShiftLeft'); } }`,
};
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);

const report = { machine: MACHINE, factors: M, root: ROOT.split('/').pop(), seconds: SECONDS, date: DATE, load: [load0], scenes: {} };
if (TRACE) await browser.startTracing(page, { path: join(OUT, `${MACHINE}-trace.json`), categories: ['toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-v8.cpu_profiler', 'blink.user_timing', 'v8.gc', 'v8'] });
const nav = performance.now();
await page.goto(`${BASE}/index.html?local`, { waitUntil: 'commit' });
let profileOn = false;
const profStart = async () => { await cdp.send('Profiler.start'); profileOn = true; };
if (PROFILE === 'arrive') await profStart();
await page.waitForFunction(() => window.terraglide && window.__bench.frames.length > 0, null, { timeout: 180000 });
if (FIX) await page.evaluate((f) => { const S = window.terraglide.settings; const [tier, best] = f.split('+'); S.set('graphics', tier); S.set('bestGraphics', best === 'best'); }, FIX);
if (args.includes('--nosnow')) await page.evaluate(() => window.terraglide.settings.set('realSnow', false));
report.bootMs = Math.round(performance.now() - nav);
// --load N: only how the view fills in, every 100 ms, until all of it is there and has been for 4 s, or N seconds.
if (LOAD) {
  await page.evaluate(() => { const B = window.__bench; const g = window.terraglide; const R = B.rows = []; setInterval(() => {
    if (!B.first) return; let n = 0; let bare = 0; let behind = 0; let octaves = 0;
    for (const q of g.terrain.drawn) { if (!q.mesh.visible) continue; n++; const u = q.material.uniforms; if (!u.uHasTexture.value) { bare++; continue; } if (u.uUvScale.value < 0.999) { behind++; octaves -= Math.log2(u.uUvScale.value); } }
    R.push([Math.round(performance.now() - B.first), n, bare, behind, +octaves.toFixed(1), g.elevation.queue.length + g.elevation.active, g.streamer.queue.length + g.streamer.active, g.settings.get('autoTier')[0] + (g.settings.get('bestGraphics') ? '+' : '')]); }, 100); });
  const began = performance.now(); let done = false;
  while (!done && performance.now() - began < LOAD * 1000) { await sleep(500); done = await page.evaluate(() => { const R = window.__bench.rows; const k = R.slice(-40); return k.length === 40 && k.every((r) => r[1] > 0 && !r[2] && !r[3] && !r[5]); }); }
  const got = await page.evaluate(() => ({ rows: window.__bench.rows, first: window.__bench.first })); const { rows } = got;
  // From when it holds to the end of what was watched.
  const from = (ok) => { let t = null; for (let i = rows.length - 1; i >= 0 && ok(rows[i]); i--) t = rows[i][0]; return t; };
  const once = (ok) => rows.find(ok)?.[0] ?? null;
  const out = { machine: MACHINE, root: report.root, firstMs: Math.round(got.first), nothingBare: from((r) => r[1] && !r[2]), most: from((r) => r[1] && (r[2] + r[3]) / r[1] < 0.1), allSharp: from((r) => r[1] && !r[2] && !r[3]), allSharpOnce: once((r) => r[1] && !r[2] && !r[3]), heightsEmpty: from((r) => !r[5]), heightsEmptyOnce: once((r) => r[0] > 500 && !r[5]), end: rows.at(-1), MB: +(net.bytes / 1e6).toFixed(1), spoke, errors, load: [load0, os.loadavg()[0]] };
  console.log(JSON.stringify(out)); writeFileSync(join(OUT, `load-${MACHINE}-${Date.now()}.json`), JSON.stringify({ ...out, rows })); await stop(0);
}

for (const scene of ALL) {
  if (scene !== 'arrive' && !SCENES.includes(scene)) continue;
  // The same ground shaders once more without snow in them, made before they are wanted.
  if (scene === 'costs') report.made = await page.evaluate(async () => {
    const g = window.terraglide; const pass = g.terrain.pass; const { createTerrainMaterial, squareUniforms } = await import('/src/world/shaders.js'); const Kind = pass.whole.constructor;
    const W = [[1, 'WITHOUT_SEA'], [2, 'WITHOUT_WOODS'], [4, 'WITHOUT_SNOW'], [8, 'FAR_OFF'], [16, 'WHOLE']]; const made = [];
    for (const k of pass.kinds.filter((x) => x?.ready && x.parts & 4)) { const parts = k.parts & ~4; if (pass.kinds[parts]?.ready) continue; const n = new Kind(parts, createTerrainMaterial(pass.shared, squareUniforms(), W.filter(([b]) => !(parts & b)).map(([, d]) => d))); pass.begin(g.renderer, g.scene, g.camera, n); for (let i = 0; i < 400 && !pass.done(g.renderer, n); i++) await new Promise((r) => setTimeout(r, 25)); pass.kinds[parts] = n; n.ready = true; made.push(parts); }
    return made;
  });
  const mark = await page.evaluate(async ({ scene, hook, AMALFI, SNOW }) => {
    const B = window.__bench; const g = window.terraglide;
    g.input.keys.clear(); B.hook = null; B.scene = scene; delete B.yaw0; B.shot = undefined;
    if (scene === 'glide') await g.teleportTo(SNOW.lat, SNOW.lon, { reason: 'server', quiet: true, flying: true, altitude: 1300, yaw: 1 });
    if (scene === 'amalfi') await g.teleportTo(AMALFI.lat, AMALFI.lon, { reason: 'server', quiet: true, flying: false, yaw: 0 });
    B.t0 = scene === 'arrive' ? 0 : performance.now(); B.hook = (0, eval)(hook);
    return { from: B.t0, built: g.terrain.stats.built, frames: B.frames.length };
  }, { scene, hook: HOOKS[scene === 'arrive' && args.includes('--walkoff') ? 'walk' : scene], AMALFI, SNOW });
  if (PROFILE === scene && !profileOn) await profStart();
  await sleep((TIMES[scene] ?? SECONDS) * 1000);
  if (scene === 'arrive' && args.includes('--tried')) { const t = performance.now(); report.tried = await page.waitForFunction(() => window.terraglide.terrain.pass?.prints?.tried, null, { timeout: 30000, polling: 50 }).then(() => Math.round(performance.now() - t), () => null); }
  // --shots: what it looks like at the end of a scene, without the panels.
  if (args.includes('--shots') && scene !== 'arrive') { await page.addStyleTag({ content: 'body > *:not(canvas):not(:has(canvas)) { visibility: hidden !important }' }); await page.screenshot({ path: join(OUT, `${MACHINE}-${scene}.png`) }); }
  const d = await page.evaluate(({ from }) => {
    performance.mark('bench-sync');
    const B = window.__bench; const g = window.terraglide; B.hook = null; g.input.keys.clear();
    const keep = (l) => l.filter((x) => x[0] >= from);
    return { frames: keep(B.frames), long: keep(B.long), secs: B.secs.filter((s) => s.t >= from), under: keep(B.under), autoLog: B.auto, over: 0, helper: [g.worker, g.streamer?.worker, g.tileWorker].filter(Boolean).map((w) => ({ onPage: w.inline, proven: w.proven, when: w.__fellBack }))[0] ?? null, first: B.first, timer: B.timer, gl: g.renderer.info.memory, burnt: B.burnt ?? 0, cost: B.cost ? { names: B.cost.names, list: B.cost.list, kind: B.cost.kind, falls: B.cost.falls, log: B.cost.log, alone: B.cost.alone } : null, glError: g.renderer.getContext().getError(), calls: g.renderer.info.render.calls, tris: g.renderer.info.render.triangles, px: g.renderer.domElement.width * g.renderer.domElement.height };
  }, mark);
  if (profileOn && PROFILE === scene) {
    const { profile } = await cdp.send('Profiler.stop'); profileOn = false; await cdp.detach().catch(() => {});
    report.profile = profileReport(profile, d.frames);
  }
  // From one frame's start to the next: what an eye sees.
  const gaps = []; for (let i = 1; i < d.frames.length; i++) gaps.push(d.frames[i][0] - d.frames[i - 1][0]);
  const med = pct(gaps, 0.5); const total = gaps.reduce((a, b) => a + b, 0);
  const slowest = [...gaps].sort((a, b) => b - a).slice(0, Math.max(1, Math.ceil(gaps.length / 100)));
  const over = gaps.filter((x) => x > 2 * med + 1); const over50 = gaps.filter((x) => x > 50);
  // Settled: nothing asked for or on its way, and the same squares drawn, for a second.
  let settled = null; let since = null;
  for (const u of d.under) { if (u[4] === 0 && since && u[5] === since[5]) { if (u[0] - since[0] >= 1000) { settled = since[0]; break; } } else since = u[4] === 0 ? u : null; }
  // Complete under you: from here on, the square underfoot stays the one it ends as.
  const upto = settled === null ? d.under : d.under.filter((u) => u[0] <= settled + 1000); const end = upto[upto.length - 1]; let under = null;
  if (scene === 'arrive' || scene === 'amalfi') for (let i = upto.length - 1; i >= 0; i--) { if (upto[i][1] === end[1] && upto[i][2] === end[2] && upto[i][3] === end[3]) under = upto[i][0]; else break; }
  const gpu = d.frames.map((f) => f[2]).filter((x) => x >= 0);
  const auto = []; for (const s of d.secs) { const l = `${s.tier}${s.best ? '+best' : ''} x${s.scale}`; if (!auto.length || auto[auto.length - 1][1] !== l) auto.push([Math.round((s.t - mark.from) / 1000), l]); }
  report.autoLog = d.autoLog; (report.glErrors ??= []).push([scene, d.glError]);
  if (d.cost && scene === 'costs') {
    const at = new Map(d.frames.map((f) => [f[0], f[2]])); const C = report.costs = {};
    for (const back of [0, 1]) for (const mode of [0, 1, 4, 5, 6]) { const v = d.cost.log.filter((l) => l[1] === mode && l[3] === back && l[2] > 5).map((l) => at.get(l[0])).filter((x) => x > 0); if (v.length) C[`${back ? 'looking back' : 'sprint'}, ${['as it is', 'no cells by the prints shader', '', '', 'nothing falling', 'no trail picture drawn', 'ground without snow'][mode]}`] = { frames: v.length, median: r1(pct(v, 0.5)), p90: r1(pct(v, 0.9)) }; }
    C['trail picture timed alone'] = { frames: d.cost.alone.length, median: +pct(d.cost.alone, 0.5).toFixed(2), p90: +pct(d.cost.alone, 0.9).toFixed(2) }; Object.assign(C, { ready: d.cost.names, withoutSnow: d.cost.list, weather: d.cost.kind, falls: d.cost.falls }); C.splitSquares = [...new Set(d.cost.log.map((l) => l[4]))];
    console.log('made', JSON.stringify(report.made)); console.log('costs', JSON.stringify(C));
  }
  const out = report.scenes[scene] = {
    fps: r1((gaps.length * 1000) / total), low1: r1(1000 / (slowest.reduce((a, b) => a + b, 0) / slowest.length)),
    medianMs: r1(med), p95Ms: r1(pct(gaps, 0.95)), worstMs: r1(Math.max(...gaps)), frames: gaps.length,
    overTwiceMedian: over.length, over50: over50.length, lostS: r1(gaps.filter((x) => x > 2 * med + 1 || (x > 50 && med < 50)).reduce((a, b) => a + b - med, 0) / 1000),
    cpuMs: r1(pct(d.frames.map((f) => f[1]), 0.5)), cpuP95Ms: r1(pct(d.frames.map((f) => f[1]), 0.95)), gpuMs: r1(M.gpu ? Math.max(pct(gpu, 0.5) / 3, (pct(gpu, 0.5) - READS.more) / READS.times) * M.gpu : pct(gpu, 0.5)), gpuRawMs: Math.round(pct(gpu, 0.5) * 100) / 100, gpuP90: r1(pct(gpu, 0.9)), gpuTimer: d.timer,
    longTasks: d.long.length, longMs: Math.round(d.long.reduce((a, b) => a + b[1], 0)),
    built: (d.secs.at(-1)?.built ?? 0) - mark.built + (scene === 'arrive' ? mark.built : 0), drawn: d.secs.at(-1)?.drawn, sharp: d.secs.at(-1)?.sharp, calls: d.calls, tris: d.tris, px: d.px, heapMB: d.secs.at(-1)?.heap,
    firstGroundS: scene === 'arrive' ? r1(d.first / 1000) : undefined, underfootS: under === null ? undefined : r1((under - mark.from) / 1000), settledS: settled === null ? null : r1((settled - mark.from) / 1000),
    auto, seconds: d.secs,
    over17Share: +(100 * gaps.filter((x) => x > 17.5).length / gaps.length).toFixed(1), over34Share: +(100 * gaps.filter((x) => x > 34).length / gaps.length).toFixed(1), helper: d.helper, from: mark.from, frameList: d.frames.map((f) => [Math.round(f[0] - mark.from), r1(f[1]), r1(f[2])]),
  };
  const { seconds, frameList, from, ...line } = out; console.log(MACHINE, scene, JSON.stringify(line));
}
if (TRACE) { report.slow = await page.evaluate(() => window.__slow); await browser.stopTracing(); }
report.said = [...new Set(said)].slice(0, 40); report.firstFrame = report.scenes.arrive.frameList[0]?.[0];
report.net = net; report.errors = errors.slice(0, 10); report.load.push(os.loadavg()[0]);
writeFileSync(join(OUT, `${MACHINE}${PROFILE ? `-profile-${PROFILE}` : ''}.json`), JSON.stringify(report));
console.log(MACHINE, 'boot', report.bootMs, 'net', JSON.stringify({ hits: net.hits, misses: net.misses, failed: net.failed, MB: r1(net.bytes / 1e6) }), 'errors', errors.length, 'load', report.load.map(r1).join(' > '));
if (report.profile) { for (const [k, v] of Object.entries(report.profile)) { console.log(`-- ${k}`); for (const l of v) console.log('  ', l.join('  ')); } }
await stop(0);

// Self time by function, over everything and inside the slowest frames only.
function profileReport(profile, frames) {
  const by = new Map(profile.nodes.map((n) => [n.id, n])); const name = (n) => `${n.callFrame.functionName || '(anon)'} :${n.callFrame.lineNumber + 1}`;
  // The profile's clock and the page's differ by a constant: line them up on the profile's
  // busiest match with the frames (idle outside, busy inside).
  const times = []; let t = profile.startTime; const busy = [];
  profile.samples.forEach((id, i) => { t += profile.timeDeltas[i]; times.push(t / 1000); busy.push(!/^\((idle|program)\)/.test(name(by.get(id)))); });
  const list = frames.map((f) => [f[0], f[0] + f[1]]).filter((f) => f[1] - f[0] > 0.2);
  const score = (off) => { let n = 0; let k = 0; for (let i = 0; i < times.length; i += 3) { const x = times[i] - off; while (k < list.length && list[k][1] < x) k++; if (busy[i] && k < list.length && x >= list[k][0]) n++; } return n; };
  // Chrome's performance.now() starts at navigation; the first sample is within a few seconds of a known frame.
  let best = [0, -1]; const base = times[times.length - 1] - (frames.at(-1)[0] + frames.at(-1)[1]);
  for (let o = -400; o <= 400; o += 1) { const s = score(base + o); if (s > best[1]) best = [base + o, s]; }
  const off = best[0]; const all = {}; const bad = {}; let whole = 0;
  const cut = [...frames].sort((a, b) => b[1] - a[1]).slice(0, Math.max(5, Math.ceil(frames.length / 100))); let badMs = 0;
  profile.samples.forEach((id, i) => {
    const n = name(by.get(id)); const ms = (profile.timeDeltas[i + 1] ?? 0) / 1000; all[n] = (all[n] ?? 0) + ms; whole += ms;
    const x = times[i] - off; if (cut.some((f) => x >= f[0] && x < f[0] + f[1])) { bad[n] = (bad[n] ?? 0) + ms; badMs += ms; }
  });
  const top = (o, sum, k) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, k).map(([n, ms]) => [ms.toFixed(1).padStart(8), `${((100 * ms) / sum).toFixed(1)}%`.padStart(6), n]);
  return { [`all, ${Math.round(whole)} ms`]: top(all, whole, 41), [`the ${cut.length} slowest frames (${cut.map((f) => Math.round(f[1])).slice(0, 8).join(', ')} ms)`]: top(bad, badMs, 25) };
}
