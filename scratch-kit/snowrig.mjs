// One page kept open on the real game, stepped by hand: node snowrig.mjs --root <checkout> --port 8821 [--size 1280x720] [--set json] [--date iso]
// POST /eval  runs the body in the page (g is the game; steps(n, dt, keys) plays n steps without drawing)
// GET /shot?out=/tmp/x.png[&scale=1]   draws one frame and saves it
// GET /wx?...  sets what the pretend weather service answers; GET /reload
import http from 'node:http'; import { createRequire } from 'node:module'; import { mkdirSync, readFileSync } from 'node:fs'; import { dirname, extname, join, normalize, resolve } from 'node:path';
const args = process.argv.slice(2); const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : f; };
const ROOT = resolve(flag('root', '.')); const [W, H] = flag('size', '1280x720').split('x').map(Number); const DATE = flag('date', '2026-12-31T11:00:00Z'); const SET = JSON.parse(flag('set', '{}')); const REAL = args.includes('--real');
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary' };
const web = http.createServer((q, r) => { const p = join(ROOT, normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '')); if (p.endsWith('terraglide.bundle.js')) { r.writeHead(404).end(); return; } try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); r.writeHead(200, { 'content-type': TYPES[extname(p)] ?? 'application/octet-stream', 'cache-control': 'no-store' }).end(b); } catch { r.writeHead(404).end(); } });
await new Promise((d) => web.listen(0, '127.0.0.1', d)); const BASE = `http://127.0.0.1:${web.address().port}`;
const { chromium } = createRequire(process.env.PW ?? '/opt/node22/lib/node_modules/')('playwright');
const browser = await chromium.launch({ headless: !args.includes('--headed'), ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}), args: REAL ? ['--ignore-gpu-blocklist'] : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox', '--disable-dev-shm-usage'] });
const wx = { depth: 0.25, elev: 1051, temp: -3, code: 3, snowfall: 0, precip: 0, cloud: 30, wind: 8, down: 0, per: 0.0007 };
let page = null; let log = [];
async function open() {
  if (page) await page.context().close(); log = [];
  page = await (await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: Number(flag('dpr', '1')) })).newPage();
  page.on('pageerror', (e) => log.push(`pageerror ${String(e.stack ?? e.message).slice(0, 600)}`));
  page.on('console', (m) => { const t = m.text(); if ((m.type() === 'error' || /THREE|shader/i.test(t)) && !/net::|Failed to load|GPU stall/.test(t)) log.push(`[${m.type()}] ${t.slice(0, 2500)}`); });
  await page.route('**/*', async (route) => {
    const u = route.request().url(); if (u.startsWith(BASE) || /^(data|blob):/.test(u)) return route.continue();
    if (u.includes('api.open-meteo.com') && (!REAL || args.includes('--pretend'))) {
      if (wx.down) return route.abort();
      const q = new URL(u).searchParams; const lats = q.get('latitude').split(',');
      const one = (i) => { const e = wx.elev + (lats.length > 1 ? (i - 3) * 300 : 0); return { latitude: Number(lats[i]), longitude: 0, elevation: e, current: { time: 'x', interval: 900, temperature_2m: wx.temp, apparent_temperature: wx.temp - 3, is_day: 1, precipitation: wx.precip, rain: wx.code >= 71 || !wx.precip ? 0 : wx.precip, snowfall: wx.snowfall, snow_depth: Math.max(0, wx.depth + (e - wx.elev) * wx.per), weather_code: wx.code, cloud_cover: wx.cloud, wind_speed_10m: wx.wind } }; };
      return route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(lats.length > 1 ? lats.map((_, i) => one(i)) : one(0)) });
    }
    if (REAL) return route.continue();
    let m = /World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)/.exec(u); let p = m ? `img/${m[1]}/${m[3]}/${m[2]}` : null; if (!p && (m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(u))) p = `dem/${m[1]}/${m[2]}/${m[3]}`; if (!p) return route.abort().catch(() => {});
    try { const r = await fetch(`http://127.0.0.1:8799/${p}`); await route.fulfill({ status: r.status, headers: { 'content-type': r.headers.get('content-type'), 'access-control-allow-origin': '*' }, body: Buffer.from(await r.arrayBuffer()) }); } catch { route.abort().catch(() => {}); }
  });
  await page.addInitScript(({ date, set }) => { const Real = Date; const shift = Real.parse(date) - Real.now(); class S extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } } window.Date = S; try { localStorage.setItem('terraglide.seen-intro', 'true'); localStorage.setItem('terraglide.settings', JSON.stringify({ graphics: 'high', autoTier: 'high', buildings: false, adaptiveResolution: false, resolutionScale: 1, panoramaProvider: 'none', world3d: 'off', streetLevel: false, addressLookup: false, minimapVisible: false, defaultsVersion: 3, bestGraphics: true, ...set })); } catch {} }, { date: DATE, set: SET });
  await page.goto(`${BASE}/index.html?local`, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__terraglideStarted, null, { timeout: 120000 });
  await page.evaluate(() => {
    const g = window.g = window.terraglide; g.renderer.setAnimationLoop(null); document.getElementById('ui').style.visibility = 'hidden';
    window.__keys = {}; g.input.movement = () => ({ forward: false, back: false, left: false, right: false, jump: false, sprint: false, crouch: false, jumpPresses: 0, ...window.__keys });
    window.steps = (n, dt = 1 / 30, keys = null) => { if (keys) window.__keys = keys; for (let i = 0; i < n; i++) { g.update(dt); if (window.__keys.jumpPresses) window.__keys = { ...window.__keys, jumpPresses: 0 }; g.snow?.draw(g.renderer); } };
    // Let the ground arrive: real seconds go by between steps.
    window.wait = async (s) => { const t = performance.now(); while (performance.now() - t < s * 1000) { g.update(1 / 30); await new Promise((r) => setTimeout(r, 30)); } };
    window.go = async (lat, lon, { s = 20, yaw = 0, pitch = 0 } = {}) => { g.teleportTo(lat, lon, { reason: 'server', quiet: true, flying: false, yaw }); await window.wait(s); g.player.yaw = yaw; g.player.pitch = pitch; const st = g.terrain.stats; return { drawn: st.drawn, y: g.player.position.y, onGround: g.player.onGround, bare: g.controller.bareGround, lift: g.controller.snowLift, line: g.snow?.line, laid: g.player.snowLaid }; };
  });
}
await open();
// node snowrig.mjs --root <checkout> --real --tour <folder>: goes to each place, walks, jumps, takes pictures and times frames, writes report.json, and ends.
if (flag('tour', '')) {
  const { writeFileSync } = await import('node:fs'); const out = resolve(flag('tour')); mkdirSync(out, { recursive: true });
  const PLACES = JSON.parse(flag('places', '{"valley":[46.6235,8.0365,2.6],"pass":[46.585,7.961,0.4]}')); const report = { date: DATE, size: `${W}x${H}`, places: {} };
  const run = (body) => page.evaluate(new Function(`return (async () => { ${body} })()`));
  const pic = async (name, body = '') => { const data = await run(`${body}; g.drawAhead(); g.renderer.render(g.scene, g.camera); return g.canvas.toDataURL('image/jpeg', 0.92);`); writeFileSync(join(out, `${name}.jpg`), Buffer.from(data.split(',')[1], 'base64')); };
  const time = () => run(`const gl = g.renderer.getContext(); const px = new Uint8Array(4); const med = (a) => a.sort((x, y) => x - y)[a.length >> 1]; const res = {};
    for (const ratio of [1, 2]) { g.renderer.setPixelRatio(ratio); const all = []; for (let i = 0; i < ${Number(flag('frames', 40))} + 6; i++) { const t = performance.now(); g.update(1 / 60); g.drawAhead(); g.renderer.render(g.scene, g.camera); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); if (i > 5) all.push(performance.now() - t); await new Promise((r) => setTimeout(r, 2)); } res['x' + ratio] = +med(all).toFixed(2); }
    g.renderer.setPixelRatio(1); return res;`);
  const state = () => run(`const w = g.snow.you; return { ground: +g.controller.bareGround.toFixed(1), laid: +(g.player.snowLaid ?? 0).toFixed(3), line: Math.round(g.snow.line), sink: +w.sink.toFixed(2), pressed: +w.pressed.toFixed(3), ploughing: w.ploughing, live: Boolean(g.weather && g.snow.on), marks: g.snow.trail.next };`);
  report.gpu = await run(`const gl = g.renderer.getContext(); const i = gl.getExtension('WEBGL_debug_renderer_info'); return i ? gl.getParameter(i.UNMASKED_RENDERER_WEBGL) : '';`);
  for (const [name, [lat, lon, yaw]] of Object.entries(PLACES)) {
    const r = report.places[name] = { timing: {}, log: [] };
    try {
      await run(`g.settings.set('perspective', 'first'); return await go(${lat}, ${lon}, { s: ${Number(flag('settle', 30))}, yaw: ${yaw}, pitch: -0.12 });`); r.arrived = await state();
      const stand = `g.settings.set('perspective', 'first'); g.player.yaw = ${yaw}; g.player.pitch = -0.12; steps(3, 1 / 30, {});`;
      await pic(`${name}-1-stand`, stand); r.timing.stand = await time();
      await pic(`${name}-2-stand-snow-off`, `g.settings.set('realSnow', false); ${stand}`); r.timing.standSnowOff = await time();
      await pic(`${name}-3-stand-best-off`, `g.settings.set('realSnow', true); g.settings.set('bestGraphics', false); ${stand}`); r.timing.standBestOff = await time();
      await run(`g.settings.set('bestGraphics', true); g.snow.moved(null); g.settings.set('perspective', 'third'); g.player.pitch = -0.35; steps(10, 1 / 30, {}); steps(165, 1 / 30, { forward: true });`); r.steps = await state(); await pic(`${name}-4-footsteps`);
      await run('steps(300, 1 / 30, { forward: true });'); r.furrows = await state(); await pic(`${name}-5-furrows`); await run('steps(1, 1 / 30, {});'); r.timing.thirdWithTrail = await time();
      await pic(`${name}-6-close`, `steps(1, 1 / 30, {}); const y = g.player.yaw, p = g.player.position, f = [Math.sin(y), -Math.cos(y)], s = [Math.cos(y), Math.sin(y)]; const at = (o) => { const x = p.x + s[0] * o[0] + f[0] * o[2], z = p.z + s[1] * o[0] + f[1] * o[2], h = g.terrain.heightAt(x, z); return [x, h + g.snow.depthAt(h) + o[1], z]; }; g.camera.position.set(...at([1.4, 1.5, -0.6])); g.camera.lookAt(...at([0, 0, -2.4])); g.camera.updateMatrixWorld(true)`);
      await pic(`${name}-7-looking-back`, `g.settings.set('perspective', 'first'); g.player.yaw = ${yaw} + Math.PI; g.player.pitch = -0.5; steps(2, 1 / 30, {});`); r.timing.lookingBack = await time();
      await run(`g.player.yaw = ${yaw}; g.settings.set('perspective', 'third'); g.player.pitch = -0.2; steps(4, 1 / 60, {}); steps(1, 1 / 60, { jump: true, jumpPresses: 1 }); steps(12, 1 / 60, {});`); r.jumping = await state(); await pic(`${name}-8-jump`);
      await run('steps(60, 1 / 60, {});'); r.landed = await state(); await pic(`${name}-9-landed`);
    } catch (e) { r.error = String(e.message).slice(0, 700); }
    r.log = log.splice(0).slice(0, 12); console.log(name, JSON.stringify(r).slice(0, 1500));
  }
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1)); await browser.close(); process.exit(0);
}
http.createServer(async (q, r) => {
  const u = new URL(q.url, 'http://x'); const send = (o) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ ...o, log: log.splice(0) }, null, 1)); };
  try {
    if (u.pathname === '/reload') { await open(); return send({ ok: true }); }
    if (u.pathname === '/wx') { for (const [k, v] of u.searchParams) wx[k] = Number(v); return send({ wx }); }
    if (u.pathname === '/shot') { const out = u.searchParams.get('out'); mkdirSync(dirname(out), { recursive: true }); const data = await page.evaluate(() => { g.drawAhead(); g.renderer.render(g.scene, g.camera); return g.canvas.toDataURL('image/png'); }); (await import('node:fs')).writeFileSync(out, Buffer.from(data.split(',')[1], 'base64')); return send({ out }); }
    if (u.pathname === '/eval') { let b = ''; for await (const c of q) b += c; const result = await page.evaluate(new Function(`return (async () => { ${b} })()`)); return send({ result }); }
    send({ error: 'what?' });
  } catch (e) { send({ error: String(e.message).slice(0, 800) }); }
}).listen(Number(flag('port', 8821)), '127.0.0.1', () => console.log('snow rig ready'));
