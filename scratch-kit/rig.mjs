// A browser kept open on TerraGlide, one page per place, driven over HTTP.
//   node rig.mjs --root <checkout> --port 8811 [--tier high] [--size 1280x720]
// GET /open?v=alps_day        load that place (once) and wait for the ground
// GET /shot?v=alps_day&out=/tmp/x.png[&ratio=1][&settle=3]
// POST /eval?v=alps_day       run the body in that page
// GET /reload                 drop every page (after a code change)
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, normalize, resolve } from 'node:path';
const args = process.argv.slice(2);
const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : f; };
const ROOT = resolve(flag('root', '.'));
const [W, H] = flag('size', '1280x720').split('x').map(Number);
const TIER = flag('tier', 'high');
const REAL = args.includes('--real'); const HEADED = args.includes('--headed');
const TILES = Number(flag('tiles', 8799));
const DATE = flag('date', '2026-06-21T12:00:00Z');
const SPOTS = flag('spots', new URL('./spots.json', import.meta.url).pathname);
const spots = () => JSON.parse(readFileSync(SPOTS, 'utf8'));
const EXTRA = JSON.parse(flag('set', '{}'));
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const web = http.createServer((req, res) => {
  const p = join(ROOT, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, ''));
  if (args.includes('--modules') && p.endsWith('terraglide.bundle.js')) { res.writeHead(404); res.end(); return; }
  try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); res.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream', 'cache-control': 'no-store' }); res.end(b); } catch { res.writeHead(404); res.end(); }
});
await new Promise((d) => web.listen(0, '127.0.0.1', d));
const BASE = `http://127.0.0.1:${web.address().port}`;
const { chromium } = createRequire(process.env.PW ?? '/opt/node22/lib/node_modules/')('playwright');
const browser = await chromium.launch({ headless: !HEADED,
  ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}),
  args: REAL ? ['--ignore-gpu-blocklist'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
});
const pages = new Map();
const placeOf = (v) => `${v.world ?? 'earth'}:${v.lat},${v.lon}:${v.flying !== false}:${Math.round((v.alt ?? 0) / 4000)}`;

async function makePage(world, log) {
  const context = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on('pageerror', (e) => log.push(`pageerror ${e.message}`));
  page.on('console', (m) => { const t = m.text(); if ((m.type() === 'error' || /THREE|shader/i.test(t)) && !/ERR_FAILED|Failed to load resource|net::|GPU stall/.test(t)) log.push(`[${m.type()}] ${t.slice(0, 3000)}`); });
  if (!REAL) await page.route('**/*', async (route) => {
    const u = route.request().url();
    if (u.startsWith(BASE) || u.startsWith('data:') || u.startsWith('blob:')) return route.continue();
    let m = /World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)/.exec(u);
    let path = m ? `img/${m[1]}/${m[3]}/${m[2]}` : null;
    if (!path && (m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(u))) path = `dem/${m[1]}/${m[2]}/${m[3]}`;
    if (!path) return route.abort().catch(() => {});
    try {
      const r = await fetch(`http://127.0.0.1:${TILES}/${path}`);
      await route.fulfill({ status: r.status, headers: { 'content-type': r.headers.get('content-type'), 'access-control-allow-origin': '*' }, body: Buffer.from(await r.arrayBuffer()) });
    } catch { route.abort().catch(() => {}); }
  });
  await page.addInitScript(({ date, tier, extra }) => {
    const Real = Date; const shift = Real.parse(date) - Real.now();
    class Shifted extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } }
    window.Date = Shifted;
    try {
      localStorage.setItem('terraglide.settings', JSON.stringify({ graphics: tier, autoTier: tier, buildings: false, resolutionScale: 1, adaptiveResolution: false, panoramaProvider: 'none', world3d: 'off', streetLevel: false, addressLookup: false, distantMode: false, rtpSkySpawn: true, minimapVisible: false, defaultsVersion: 2, ...extra }));
      localStorage.setItem('terraglide.seen-intro', 'true');
    } catch {}
  }, { date: DATE, tier: TIER, extra: EXTRA });
  await page.goto(`${BASE}/index.html?local${world ? `&world=${world}` : ''}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__terraglideStarted, null, { timeout: 120000 });
  await page.evaluate(() => {
    const g = window.terraglide; const D = Math.PI / 180;
    g.renderer.setAnimationLoop(null);
    document.getElementById('ui').style.visibility = 'hidden';
    const w = g.weather; const set = w.setState.bind(w); const up = w.update.bind(w);
    w.setState = () => set(window.__v?.sky ?? { cloudCover: 0.35, precipitation: 0, kind: 'none', windKph: 12 });
    w.update = (cam, dt, sky) => { w.time = window.__v?.cloudTime ?? 100; return up(cam, 0, sky); };
    g.controller.update = () => {};
    const draw = g.renderer.render.bind(g.renderer);
    window.__skip = 0; window.__n = 0;
    g.renderer.render = (s, c) => { if (s !== g.scene) return draw(s, c); window.__n++; if (window.__skip && window.__n % window.__skip) return; draw(s, c); };
    const u = g.rig.update.bind(g.rig);
    g.rig.update = (...a) => {
      const r = u(...a); const v = window.__v; if (!v || v.third) return r;
      const cam = g.camera; const ground = g.terrain.heightAt(0, 0);
      const y = v.agl != null ? ground + v.agl : v.alt;
      g.player.position.set(0, y, 0); g.player.velocity.set(0, 0, 0); g.player.yaw = (v.yaw ?? 0) * D; g.player.pitch = (v.pitch ?? 0) * D;
      cam.position.set(0, y, 0); cam.rotation.set((v.pitch ?? 0) * D, -(v.yaw ?? 0) * D, 0, 'YXZ');
      cam.fov = v.fov ?? 60; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
      if (g.avatar.root) g.avatar.root.visible = false;
      return r;
    };
    const sv = g.avatar.setVisible.bind(g.avatar); g.avatar.setVisible = (x) => sv(window.__v?.third ? x : false);
  });
  return page;
}
const pose = (page, v) => page.evaluate(async (v) => {
  const g = window.terraglide; const S = g.settings; window.__v = v;
  S.set('timeMode', 'custom'); S.set('customHour', v.hour ?? 12); for (const [k, x] of Object.entries(v.set ?? {})) S.set(k, x);
}, v);
async function open(v) {
  const key = placeOf(v); let entry = pages.get(key);
  if (entry) return entry;
  const log = []; const page = await makePage(v.world, log);
  entry = { page, log, seconds: 0 }; pages.set(key, entry);
  const t0 = Date.now();
  await pose(page, v);
  await page.evaluate((v) => window.terraglide.teleportTo(v.lat, v.lon, { reason: 'server', quiet: true, flying: v.flying !== false, altitude: v.alt ?? 0, yaw: ((v.yaw ?? 0) * Math.PI) / 180 }), v);
  const state = await page.evaluate(async ({ limit }) => {
    const g = window.terraglide; g.renderer.setPixelRatio(0.1); window.__skip = 12;
    const start = performance.now(); let calm = 0; let last = ''; let n = 0; let st;
    while (performance.now() - start < limit && calm < 25) {
      g.loop(performance.now()); n++;
      await new Promise((r) => setTimeout(r, 0));
      if (n % 5 === 0) {
        const s = g.streamer; const e = g.elevation;
        st = { d: g.terrain.stats.drawn, b: g.terrain.stats.built, q: s.active + s.queue.length, e: e.active + e.queue.length };
        const sig = JSON.stringify(st); calm = sig === last && !g.settling ? calm + 1 : 0; last = sig;
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    window.__skip = 0; return { ...st, n, calm };
  }, { limit: (v.wait ?? 100) * 1000 });
  entry.seconds = (Date.now() - t0) / 1000; entry.state = state;
  return entry;
}
async function shot(v, out, ratio, settle) {
  const entry = await open(v); const { page, log } = entry;
  await pose(page, v);
  const r = await page.evaluate(async ({ ratio, settle }) => {
    const g = window.terraglide; const c = g.renderer.domElement;
    g.renderer.setPixelRatio(0.1); window.__skip = 6;
    for (let i = 0; i < settle * 6; i++) { g.loop(performance.now()); await new Promise((r) => setTimeout(r, 0)); }
    window.__skip = 0; g.renderer.setPixelRatio(ratio);
    g.loop(performance.now());
    const gl = g.renderer.getContext(); const px = new Uint8Array(4);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const t = performance.now(); g.renderer.render(g.scene, g.camera); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); const ms = performance.now() - t;
    const url = c.toDataURL('image/png');
    return { url, ms: Math.round(ms), alt: +g.sky.solar.altitudeDeg.toFixed(1), az: +(g.sky.solar.azimuth * 180 / Math.PI).toFixed(1), y: Math.round(g.camera.position.y), calls: g.renderer.info.render.calls };
  }, { ratio, settle });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(r.url.split(',')[1], 'base64')); delete r.url;
  return { ...r, opened: entry.seconds, state: entry.state, log: log.splice(0) };
}
// Frame time at a real screen's pixel count: every frame is waited for.
async function timing(v, frames = 40) {
  const { page } = await open(v); await pose(page, v);
  return page.evaluate(async ({ frames }) => {
    const g = window.terraglide; const gl = g.renderer.getContext(); const px = new Uint8Array(4);
    const wait = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const med = (a) => a.sort((x, y) => x - y)[a.length >> 1];
    const run = async (ratio) => {
      g.renderer.setPixelRatio(ratio);
      for (let i = 0; i < 6; i++) { g.loop(performance.now()); wait(); await new Promise((r) => setTimeout(r, 4)); }
      const all = []; const cpu = [];
      for (let i = 0; i < frames; i++) { const t = performance.now(); g.loop(performance.now()); cpu.push(performance.now() - t); wait(); all.push(performance.now() - t); await new Promise((r) => setTimeout(r, 2)); }
      return { all: +med(all).toFixed(2), cpu: +med(cpu).toFixed(2) };
    };
    const one = await run(1); const two = await run(2); g.renderer.setPixelRatio(1);
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return { x1: one, x2: two, gpu: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : '' };
  }, { frames });
}
if (flag('run', '')) {
  // One go through a list of spots: a picture and a frame time for each.
  const outDir = resolve(flag('out', 'shots')); const report = {};
  for (const name of flag('run', '').split(',')) {
    const v = spots()[name];
    try {
      const r = await shot(v, join(outDir, `${name}.png`), Number(flag('ratio', 1)), 1);
      report[name] = { ...r, timing: args.includes('--time') ? await timing(v, Number(flag('frames', 40))) : undefined };
    } catch (e) { report[name] = { error: String(e).slice(0, 600) }; }
    console.log(name, JSON.stringify(report[name]).slice(0, 700));
  }
  writeFileSync(join(outDir, 'report.json'), JSON.stringify(report, null, 1));
  await browser.close(); process.exit(0);
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const q = u.searchParams; let out;
  try {
    const v = q.get('v') ? { ...spots()[q.get('v')], ...JSON.parse(q.get('over') ?? '{}') } : null;
    if (u.pathname === '/open') { const e = await open(v); out = { seconds: e.seconds, state: e.state, log: e.log.splice(0) }; }
    else if (u.pathname === '/shot') out = await shot(v, q.get('out'), Number(q.get('ratio') ?? 1), Number(q.get('settle') ?? 1));
    else if (u.pathname === '/profile') {
      const e = await open(v); await pose(e.page, v); const cdp = await e.page.context().newCDPSession(e.page); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
      const n = Number(q.get('n') ?? 60); const loop = (n) => e.page.evaluate(async (n) => { const g = window.terraglide; g.renderer.setPixelRatio(0.05); window.__skip = 0; const t = []; for (let i = 0; i < n; i++) { const a = performance.now(); g.loop(performance.now()); t.push(performance.now() - a); await new Promise((r) => setTimeout(r, 4)); } t.sort((x, y) => x - y); return +t[n >> 1].toFixed(2); }, n);
      await loop(12); await cdp.send('Profiler.start'); const mid = await loop(n); const { profile } = await cdp.send('Profiler.stop');
      const self = {}; const dt = profile.timeDeltas; const by = new Map(profile.nodes.map((x) => [x.id, x])); profile.samples.forEach((id, i) => { const f = by.get(id).callFrame; const k = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`; self[k] = (self[k] ?? 0) + dt[i] / 1000 / n; });
      out = { mid, top: Object.entries(self).sort((a, b) => b[1] - a[1]).slice(0, Number(q.get('top') ?? 40)).map(([k, x]) => [k, +x.toFixed(3)]) }; await cdp.detach();
    }
    else if (u.pathname === '/time') out = await timing(v, Number(q.get('n') ?? 5));
    else if (u.pathname === '/eval') { let body = ''; for await (const c of req) body += c; const e = await open(v); await pose(e.page, v); out = { result: await e.page.evaluate(`(async()=>{const g=window.terraglide;${body}})()`), log: e.log.splice(0) }; }
    else if (u.pathname === '/reload') { for (const e of pages.values()) await e.page.context().close(); pages.clear(); out = 'dropped'; }
    else if (u.pathname === '/quit') { res.end('bye'); await browser.close(); process.exit(0); }
    else out = [...pages.keys()];
  } catch (e) { out = { error: String(e?.stack ?? e).slice(0, 2000) }; }
  res.end(JSON.stringify(out) + '\n');
}).listen(Number(flag('port', 8811)), '127.0.0.1', () => console.log('rig ready'));
