// What each part of a frame costs the graphics card, working flat out.
//   node parts.mjs --root <built or unbuilt checkout> --out parts.json [--runs low@1366x768x1,low@1920x1080x1,high@1440x900x2] [--rounds 5] [--settle 25]
//   PW=<node_modules/ with playwright>  CHANNEL=chrome   --fake (here: no graphics card, maps from the local server)
// The game is stopped once it has settled and the same frame is drawn over and over, so nothing but the drawing is timed. Something heavy
// is drawn first each time, so the chip is at full speed and always has the next frame waiting: no idle clock and no waiting for the page in the number.
import http from 'node:http'; import { createRequire } from 'node:module'; import { readFileSync, writeFileSync } from 'node:fs'; import { extname, join, normalize, resolve } from 'node:path';
const args = process.argv.slice(2); const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : f; };
const ROOT = resolve(flag('root', '.')); const FAKE = args.includes('--fake'); const DATE = '2026-12-31T11:00:00Z';
const RUNS = flag('runs', 'low@1366x768x1,low@1920x1080x1,high@1440x900x2').split(',').map((r) => { const [tier, size] = r.split('@'); const [w, h, ratio] = size.split('x').map(Number); return { name: r, tier, w, h, ratio }; });
const PLACES = JSON.parse(flag('places', '{"snow":[46.6235,8.0365,0,185,-0.05],"glide":[46.6235,8.0365,150,60,-0.08],"amalfi":[40.63,14.60,420,0,-0.1]}'));
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary' };
const web = http.createServer((q, r) => { const p = join(ROOT, normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '')); if (p.endsWith('terraglide.bundle.js')) { r.writeHead(404).end(); return; } try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); r.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(b); } catch { r.writeHead(404).end(); } });
await new Promise((d) => web.listen(0, '127.0.0.1', d)); const BASE = `http://127.0.0.1:${web.address().port}`;
const { chromium } = createRequire(process.env.PW ?? '/opt/node22/lib/node_modules/')('playwright');
const browser = await chromium.launch({ headless: !args.includes('--headed'), ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}), args: FAKE ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] : ['--ignore-gpu-blocklist'] });
const CROWNS = ['if (amount > 0.0 && (uCanopy > 0.01 || uHasWood > 0.5))', 'if (uCanopy > 0.01 || uHasWood > 0.5)'];
const SNOW = [['if (laid > 0.0) {', 'if (false) {']]; const SEA = [['if (low > 0.001) {', 'if (false) {'], ['seaStride(vWorld.xz)', 'vec4(0.0)']]; const AIR = [['if (uFogEnabled > 0.5) {', 'if (false) {'], ['lit = throughAir(lit, vWorld);', '']];
const DEPTH = [['#include <logdepthbuf_fragment>', ''], ['if (uDepthPush > 0.0) gl_FragDepth = min(0.99998, gl_FragDepth + uDepthPush * logDepthBufFC * 0.5);', ''], ['layout(depth_greater) out highp float gl_FragDepth;', '']];
const PLAIN = [['vec3 albedo = texture2D(uMap, uv).rgb;', 'vec3 albedo = texture2D(uMap, uv).rgb; gl_FragColor = vec4(albedo, 1.0); if (albedo.r > -1.0) return;']];
const SHADERS = {
  'hidden ground painted too, as before': 'EARLY_DEPTH',
  'crowns looked for everywhere, as before': [[CROWNS[0], CROWNS[1]]],
  'both as before': [[CROWNS[0], CROWNS[1]], 'EARLY_DEPTH'],
  'no depth written': DEPTH,
  'no crowns': CROWNS.map((c) => [c, 'if (false)']),
  'no snow': SNOW,
  'no sea': SEA,
  'no haze': AIR,
  'no cloud shadow': [['cloudShadow(vWorld)', '1.0']],
  'no hill sun': [['hillSun(vWorld, 1.0)', '1.0']],
  'no snow, no sea': [...SNOW, ...SEA],
  'no snow, no sea, no crowns': [...SNOW, ...SEA, ...CROWNS.map((c) => [c, 'if (false)'])],
  'plain photograph': PLAIN,
  'plain photograph, no depth': [...PLAIN, ...DEPTH],
  'one colour': [['vec3 albedo = texture2D(uMap, uv).rgb;', 'vec3 albedo = vec3(0.4); gl_FragColor = vec4(albedo, 1.0); if (albedo.r > -1.0) return;']],
};
const report = { root: ROOT.split('/').pop(), runs: {} };
for (const run of RUNS) {
  const context = await browser.newContext({ viewport: { width: run.w, height: run.h }, deviceScaleFactor: run.ratio }); const page = await context.newPage(); const log = [];
  page.on('pageerror', (e) => log.push(String(e.message).slice(0, 300))); page.on('console', (m) => { if (m.type() === 'error' && /THREE|shader/i.test(m.text())) log.push(m.text().slice(0, 900)); });
  if (FAKE) await page.route('**/*', async (route) => {
    const u = route.request().url(); if (u.startsWith(BASE) || /^(data|blob):/.test(u)) return route.continue();
    let m = /World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)/.exec(u); let p = m ? `img/${m[1]}/${m[3]}/${m[2]}` : null; if (!p && (m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(u))) p = `dem/${m[1]}/${m[2]}/${m[3]}`; if (!p) return route.abort().catch(() => {});
    try { const r = await fetch(`http://127.0.0.1:8799/${p}`); await route.fulfill({ status: r.status, headers: { 'content-type': r.headers.get('content-type'), 'access-control-allow-origin': '*' }, body: Buffer.from(await r.arrayBuffer()) }); } catch { route.abort().catch(() => {}); }
  });
  await page.addInitScript(({ date, tier }) => { const Real = Date; const shift = Real.parse(date) - Real.now(); class S extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } } window.Date = S; try { localStorage.setItem('terraglide.seen-intro', 'true'); localStorage.setItem('terraglide.settings', JSON.stringify({ graphics: tier, autoTier: tier, panoramaProvider: 'none', world3d: 'off', streetLevel: false, addressLookup: false, defaultsVersion: 3 })); } catch {} }, { date: DATE, tier: run.tier });
  await page.goto(`${BASE}/index.html?local`, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__terraglideStarted, null, { timeout: 120000 });
  const out = report.runs[run.name] = { places: {} };
  out.gpu = await page.evaluate(({ tier }) => { const g = window.g = window.terraglide; g.renderer.setAnimationLoop(null); g.settings.set('graphics', tier === 'low' ? 'medium' : 'low'); g.settings.set('graphics', tier); const gl = g.renderer.getContext(); const i = gl.getExtension('WEBGL_debug_renderer_info'); return { chip: i ? gl.getParameter(i.UNMASKED_RENDERER_WEBGL) : '', wide: gl.drawingBufferWidth, high: gl.drawingBufferHeight, depthHint: Boolean(gl.getExtension('EXT_conservative_depth')), tier: g.settings.get('graphics'), best: g.settings.get('bestGraphics') }; }, run);
  for (const [place, [lat, lon, up, yaw, pitch]] of Object.entries(PLACES)) {
    out.places[place] = await page.evaluate(async ({ lat, lon, up, yaw, pitch, AT }) => {
      const g = window.g; const R = Math.PI / 180; g.teleportTo(lat, lon, { reason: 'server', quiet: true, flying: up > 0, altitude: up || undefined, yaw: yaw * R });
      const hold = () => { g.player.yaw = yaw * R; g.player.pitch = pitch; g.player.velocity.set(0, 0, 0); g.player.position.y = g.terrain.heightAt(g.player.position.x, g.player.position.z) + up; };
      const t0 = performance.now(); const pics = [], rows = [], secs = []; let sec = 0, last = t0; const at = [...AT];
      const look = (t) => { const C = 40075016.686 * Math.cos(lat * R), px = (lon + 180) / 360, py = (1 - Math.asinh(Math.tan(lat * R)) / Math.PI) / 2; const far = (n) => { const k = 2 ** n.tile.z; return Math.hypot((n.tile.x + 0.5) / k - px, (n.tile.y + 0.5) / k - py) * C; };
        const near = g.terrain.drawn.map((n) => [far(n), n]).sort((x, y) => x[0] - y[0]).slice(0, 30); const own = near.filter(([, n]) => n.material.uniforms.uUvScale.value === 1 && n.material.uniforms.uHasTexture.value > 0.5); const z = near.map(([, n]) => n.tile.z);
        const s = g.streamer; return { t: +t.toFixed(1), drawn: g.terrain.drawn.length, own: own.length, stretched: near.length - own.length, topZoom: Math.max(...z), ownTopZoom: own.length ? Math.max(...own.map(([, n]) => n.tile.z)) : 0, farthestOf30: Math.round(near.at(-1)?.[0] ?? -1), exactAll: s.stats.exact, stretchedAll: s.stats.stretched, waiting: s.active + s.queue.length }; };
      while (at.length) { hold(); const n = performance.now(); g.update(Math.min(0.1, (n - last) / 1000)); last = n; g.drawAhead?.(); const t = (n - t0) / 1000;
        if (t >= sec) { secs.push(look(t)); sec++; }
        if (t >= at[0]) { g.renderer.render(g.scene, g.camera); pics.push([at[0], g.renderer.domElement.toDataURL('image/jpeg', 0.92)]); rows.push(look(t)); at.shift(); }
        await new Promise((r) => setTimeout(r, 15)); }
      return { rows, secs, pics };
    }, { lat, lon, up, yaw, pitch, AT: flag('at', '6,12,25,60').split(',').map(Number) }).catch((e) => ({ error: String(e.message).slice(0, 800) }));
    const r = out.places[place]; if (r.error) console.log(r.error); for (const [t, png] of r.pics ?? []) writeFileSync(`${flag('out', 'sharp')}-${t}s.jpg`, Buffer.from(png.split(',')[1], 'base64')); r.pics = undefined; for (const x of r.rows ?? []) console.log(JSON.stringify(x)); const all = (r.secs ?? []).find((x) => x.t > 1 && x.own === 30), done = (r.secs ?? []).find((x) => x.t > 1 && x.waiting === 0); console.log('all 30 nearest wear their own at', all?.t ?? 'never', 's; nothing waiting at', done?.t ?? 'never', 's');
  }
  out.log = log.slice(0, 5); if (log.length) console.log(log.slice(0, 5).join('\n')); await context.close();
}
writeFileSync(resolve(flag('out', 'sharp') + '.json'), JSON.stringify(report, null, 1)); await browser.close(); process.exit(0);
