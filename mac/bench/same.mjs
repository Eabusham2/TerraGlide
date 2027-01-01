// The same place, hour, stored weather and clocks in two versions: one picture of each, without the interface.
//   node same.mjs --roots s7e,n6b,n6b --out out/same --cache bench-cache [--settle 12]
// A version named twice says how far two pictures of one version are apart. What falls is left out of the -dry pictures.
import http from 'node:http'; import { createRequire } from 'node:module'; import { createHash } from 'node:crypto'; import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'; import { extname, join, normalize, resolve } from 'node:path';
const args = process.argv.slice(2); const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : f; };
const ROOTS = flag('roots', '').split(','); const OUT = resolve(flag('out', 'same')); const CACHE = resolve(flag('cache', 'cache')); const SETTLE = Number(flag('settle', '12')); mkdirSync(OUT, { recursive: true });
const RUNS = [['best', 'high', true, 1440, 900, 2], ['medium', 'medium', false, 1920, 1080, 1], ['low', 'low', false, 1366, 768, 1]].filter((r) => flag('runs', 'best,medium,low').split(',').includes(r[0]));
const PLACES = { valley: [0, 185, -0.05], sky: [0, 185, 0.55], air: [500, 60, -0.12] };
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary' };
let root = ''; const web = http.createServer((q, r) => { const p = join(root, normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '')); try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); r.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(b); } catch { r.writeHead(404).end(); } });
await new Promise((d) => web.listen(0, '127.0.0.1', d)); const BASE = `http://127.0.0.1:${web.address().port}`;
const { chromium } = createRequire(process.env.PW)('playwright'); const browser = await chromium.launch({ headless: true, channel: process.env.CHANNEL, args: ['--ignore-gpu-blocklist'] });
let misses = 0;
async function answer(req) {
  const file = join(CACHE, createHash('sha1').update(req.method() + ' ' + req.url() + ' ' + (req.postData() ?? '')).digest('hex'));
  if (existsSync(`${file}.json`)) return { ...JSON.parse(readFileSync(`${file}.json`, 'utf8')), body: readFileSync(`${file}.bin`) };
  misses++; const r = await fetch(req.url(), { method: req.method(), body: req.postData() ?? undefined, headers: req.postData() ? { 'content-type': req.headers()['content-type'] ?? 'text/plain' } : {}, signal: AbortSignal.timeout(20000) });
  const out = { status: r.status, type: r.headers.get('content-type') ?? 'application/octet-stream', body: Buffer.from(await r.arrayBuffer()) };
  if (out.status < 500 && out.status !== 429) { writeFileSync(`${file}.bin`, out.body); writeFileSync(`${file}.json`, JSON.stringify({ status: out.status, type: out.type })); } return out;
}
for (const [label, tier, best, w, h, ratio] of RUNS) for (const [n, name] of ROOTS.entries()) {
  root = resolve(name); misses = 0; const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: ratio, serviceWorkers: 'block' }); const page = await context.newPage(); const log = [];
  page.on('pageerror', (e) => log.push(e.message.slice(0, 300))); page.on('console', (m) => { if (m.type() === 'error' && /THREE|shader/i.test(m.text())) log.push(m.text().slice(0, 300)); });
  await context.route('**/*', async (route) => { const u = route.request().url(); if (u.startsWith(BASE) || /^(data|blob):/.test(u)) return route.continue(); try { const a = await answer(route.request()); await route.fulfill({ status: a.status, headers: { 'content-type': a.type, 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, body: a.body }); } catch { route.abort().catch(() => {}); } });
  await page.addInitScript(({ tier, best }) => {
    const Real = Date; const shift = Real.parse('2026-12-31T11:00:00Z') - Real.now(); window.__at = 0; class S extends Real { constructor(...a) { if (a.length) super(...a); else super(S.now()); } static now() { return window.__at ? 1798714920000 : Real.now() + shift; } } window.Date = S;
    const real = performance.now.bind(performance); performance.now = () => window.__at || real(); let s = 7; Math.random = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
    try { localStorage.setItem('terraglide.seen-intro', 'true'); localStorage.setItem('terraglide.last-position', JSON.stringify({ lat: 46.6235, lon: 8.0365, flying: false })); localStorage.setItem('terraglide.settings', JSON.stringify({ graphics: tier, autoTier: tier, bestGraphics: best, panoramaProvider: 'none', world3d: 'off', streetLevel: false, addressLookup: false, defaultsVersion: 3 })); } catch {}
  }, { tier, best });
  await page.goto(`${BASE}/index.html?local`, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__terraglideStarted && (window.terraglide.ahead?.open ?? true), null, { timeout: 60000 });
  const is = await page.evaluate(({ tier, best }) => { const g = window.g = window.terraglide; g.renderer.setAnimationLoop(null); g.settings.set('graphics', tier); g.settings.set('bestGraphics', best); return [g.settings.get('graphics'), g.settings.get('bestGraphics')]; }, { tier, best });
  for (const [place, [up, yaw, pitch]] of Object.entries(PLACES)) {
    const got = await page.evaluate(async ({ up, yaw, pitch, SETTLE }) => {
      const g = window.g; const R = Math.PI / 180; window.__at = 0; g.teleportTo(46.6235, 8.0365, { reason: 'server', quiet: true, flying: up > 0, altitude: up || undefined, yaw: yaw * R });
      const hold = () => { g.player.yaw = yaw * R; g.player.pitch = pitch; g.player.velocity.set(0, 0, 0); if (up) g.player.position.y = g.terrain.heightAt(g.player.position.x, g.player.position.z) + up; };
      const draw = () => { g.drawAhead(); g.renderer.render(g.scene, g.camera); };
      for (let i = 0, t = performance.now(); performance.now() - t < SETTLE * 1000; i++) { hold(); g.update(1 / 30); if (i % 6 === 0) draw(); await new Promise((r) => setTimeout(r, 20)); }
      // From here every clock says the same in every version.
      window.__at = 1e7; g.weather.time = 300; for (let i = 0; i < 60; i++) { window.__at += 1000 / 60; hold(); g.update(1 / 60); draw(); if (i % 10 === 0) await new Promise((r) => setTimeout(r)); }
      const snap = () => { g.renderer.render(g.scene, g.camera); return g.renderer.domElement.toDataURL('image/png'); };
      const wet = snap(); const drops = []; g.scene.traverse((o) => { if (o.visible && o.geometry?.getAttribute?.('drop')) { drops.push(o); o.visible = false; } }); const dry = snap(); for (const o of drops) o.visible = true;
      const c = g.camera.position; return { wet, dry, falling: drops.length, clouds: Boolean(g.clouds?.mesh.visible), weather: g.weather.state?.kind ?? g.weather.state?.label ?? null, drawn: g.terrain.drawn.length, at: [c.x, c.y, c.z].map((x) => +x.toFixed(3)), gl: g.renderer.getContext().getError() };
    }, { up, yaw, pitch, SETTLE });
    for (const k of ['wet', 'dry']) { writeFileSync(join(OUT, `${label}-${place}-${n}-${k}.png`), Buffer.from(got[k].split(',')[1], 'base64')); delete got[k]; }
    console.log(label, place, name, JSON.stringify(got));
  }
  console.log('  ', is.join(), 'not stored', misses, 'said', log.slice(0, 3).join(' | ') || 'nothing'); await context.close();
}
await browser.close(); process.exit(0);
