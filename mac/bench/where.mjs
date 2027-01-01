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
    out.places[place] = await page.evaluate(async ({ lat, lon, up, yaw, pitch, ROUNDS, SETTLE, SHADERS }) => {
      const g = window.g; const gl = g.renderer.getContext(); const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); const px = new Uint8Array(4); const R = Math.PI / 180;
      g.teleportTo(lat, lon, { reason: 'server', quiet: true, flying: up > 0, altitude: up || undefined, yaw: yaw * R });
      const hold = () => { g.player.yaw = yaw * R; g.player.pitch = pitch; if (up) { g.player.velocity.set(0, 0, 0); g.player.position.y = g.terrain.heightAt(g.player.position.x, g.player.position.z) + up; } };
      for (let t = performance.now(); performance.now() - t < SETTLE * 1000;) { hold(); g.update(1 / 30); await new Promise((r) => setTimeout(r, 20)); }
      hold(); g.update(1 / 60); g.drawAhead();
      const Three = { Scene: g.scene.constructor, Mesh: null, Material: g.terrain.pass?.material.constructor ?? g.terrain.drawn[0].material.constructor };
      const ground = []; let any = null; g.scene.traverse((o) => { if (o.isMesh) any ??= o; for (const m of [].concat(o.material ?? [])) if (m.uniforms?.uCellsLo && !ground.includes(m)) ground.push(m); }); Three.Mesh = g.terrain.drawn[0].mesh.constructor;
      const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight; const shot = () => { g.renderer.render(g.scene, g.camera); const b = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      const diff = (x, y) => { let n = 0, over = 0, most = 0, where = null; for (let i = 0; i < x.length; i += 4) { const d = Math.max(Math.abs(x[i] - y[i]), Math.abs(x[i + 1] - y[i + 1]), Math.abs(x[i + 2] - y[i + 2])); if (d) n++; if (d > 8) over++; if (d > most) { most = d; where = [(i / 4) % W, H - 1 - Math.floor(i / 4 / W)]; } } return { differing: n, over8: over, most, where, of: W * H }; };
      const P = g.terrain.pass; for (let t = performance.now(), still = 0; performance.now() - t < 30000 && still < 40;) { P.ready(g.renderer, g.camera); P.follow(g); if (P.making) { still = 0; await new Promise((r) => setTimeout(r, 10)); } else still++; }
      const url = (b) => { const c = document.createElement('canvas'); c.width = W; c.height = H; const x = c.getContext('2d'); const d = x.createImageData(W, H); for (let y = 0; y < H; y++) d.data.set(b.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4); for (let k = 3; k < d.data.length; k += 4) d.data[k] = 255; x.putImageData(d, 0, 0); return c.toDataURL('image/png'); };
      shot(); const cut = shot(); const fits = P.fits; P.fits = fits.map(() => P.whole); shot(); const one = shot(); P.fits = fits; shot();
      const again = shot(); const odd = []; for (const q of P.order) { const u = q.mesh.material.uniforms; const c = u.uCanopy?.value ?? 0; const h = u.uHasWood?.value ?? 0; const without = !(q.kind.parts & 2) && q.kind !== P.whole; if (without && (c > 0 || h > 0.5)) odd.push([q.node?.key ?? q.key ?? '', +c.toFixed(4), h, q.kind.parts]); }
      return { res: { wood: g.terrain.pass.shared.uHasWood?.value, strength: g.terrain.pass.shared.uWoodStrength?.value, making: Boolean(P.making), kinds: P.kinds.filter((k) => k?.ready).length, one2: (() => { const f = P.fits; P.fits = f.map(() => P.whole); const o = shot(); P.fits = f; shot(); return diff(one, o).differing; })(), cut: diff(cut, one), twice: diff(cut, again), squares: P.order.length, oddOnes: odd.length, odd: odd.sort((x, y) => y[1] - x[1]).slice(0, 8) }, pngs: { cut: url(cut), one: url(one) } };
    }, { lat, lon, up, yaw, pitch, SETTLE: Number(flag('settle', '25')), SHADERS }).catch((e) => ({ error: String(e.message).slice(0, 800) }));
    const r = out.places[place]; console.log(run.name, place, r.error ?? JSON.stringify(r.res)); for (const [k, v] of Object.entries(r.pngs ?? {})) writeFileSync(`${flag('out', 'pix')}-${run.tier}-${place}-${k}.png`, Buffer.from(v.split(',')[1], 'base64')); r.pngs = undefined;
  }
  out.log = log.slice(0, 5); if (log.length) console.log(log.slice(0, 5).join('\n')); await context.close();
}
writeFileSync(resolve(flag('out', 'parts.json')), JSON.stringify(report, null, 1)); await browser.close(); process.exit(0);
