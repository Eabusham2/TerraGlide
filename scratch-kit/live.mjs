// What each part costs while you play. The game runs as it does and the player sprints through the snow; for a moment at a time one thing is left out or done another way, turn and turn about.
//   node live.mjs --root <checkout, built or not> --out live.json [--runs high+best@1440x900x2,high@1440x900x2,medium@1920x1080x1] [--sets parts,trail,snow] [--seconds 90] [--settle 20]
//   PW=<node_modules/ with playwright>  CHANNEL=chrome   --headed   --fake (here: no graphics card, maps from the local server)
// A mode is held for --block frames (40) and the first --drop (12) of them are not counted. Columns: graphics ms (median, nine tenths), page ms, share of frames over 17.5 ms.
import http from 'node:http'; import { createRequire } from 'node:module'; import { readFileSync, writeFileSync } from 'node:fs'; import { extname, join, normalize, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2); const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : f; };
const ROOT = resolve(flag('root', '.')); const FAKE = args.includes('--fake'); const DATE = '2026-12-31T11:00:00Z'; const SNOW = { lat: 46.6235, lon: 8.0365 };
const RUNS = flag('runs', 'high+best@1440x900x2,high@1440x900x2').split(',').map((r) => { const [what, size] = r.split('@'); const [tier, best] = what.split('+'); const [w, h, ratio] = size.split('x').map(Number); return { name: r, tier, best: best === 'best', w, h, ratio }; });
const SETS = flag('sets', 'parts,trail,snow').split(',');
const { GRAPHICS_PRESETS } = await import(pathToFileURL(join(ROOT, 'src/core/settings.js')).href);
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.glb': 'model/gltf-binary', '.wasm': 'application/wasm' };
const web = http.createServer((q, r) => { const p = join(ROOT, normalize(decodeURIComponent(new URL(q.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '')); if (p.endsWith('terraglide.bundle.js')) { r.writeHead(404).end(); return; } try { const b = readFileSync(p.endsWith('/') ? join(p, 'index.html') : p); r.writeHead(200, { 'content-type': TYPES[extname(p.endsWith('/') ? 'index.html' : p)] ?? 'application/octet-stream', 'cache-control': 'no-store' }); r.end(b); } catch { r.writeHead(404).end(); } });
await new Promise((d) => web.listen(0, '127.0.0.1', d)); const BASE = `http://127.0.0.1:${web.address().port}`;
const { chromium } = createRequire(process.env.PW ?? '/opt/node22/lib/node_modules/')('playwright');
const browser = await chromium.launch({ headless: !args.includes('--headed'), ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}), args: FAKE ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox', '--disable-dev-shm-usage'] : ['--ignore-gpu-blocklist'] });
const stop = async (code) => { await browser.close().catch(() => {}); process.exit(code); }; process.on('SIGINT', () => stop(1)); process.on('SIGTERM', () => stop(1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const report = { root: ROOT.split('/').pop(), runs: {} };

/* Other texts for the ground's shader: what is there and what goes there instead. None of them is to be kept as it is; each says what its part costs. */
const LUMPS_OLD = `float lumpHere(ivec2 c) { uvec2 q = uvec2(c) * uvec2(1597334673u, 3812015801u); return float(((q.x ^ q.y) * 1597334673u) >> 8) / 16777216.0; }
  vec3 lumps(vec2 p) { vec2 i = floor(p); vec2 f = p - i; vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0); vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0); ivec2 c = ivec2(i);
    float a = lumpHere(c); float b = lumpHere(c + ivec2(1, 0)) - a; float d = lumpHere(c + ivec2(0, 1)) - a; float e = lumpHere(c + ivec2(1, 1)) - a - b - d; return vec3(a + b * u.x + d * u.y + e * u.x * u.y, du * (vec2(b, d) + e * u.yx)); }`;
const TEXTS = {
  'ground with no snow in it': 'WITHOUT_SNOW',
  'snow: lumps as before': [['vec3 lumps(vec2 p) {', `${LUMPS_OLD}\n  vec3 lumpsNow(vec2 p) {`]],
  'snow: no lumps': [['if (away < 45.0) {', 'if (false) {']],
  'snow: no look round about': [['float about = dot(textureLod(uMap, uv, clamp(log2(14.0 / texel), 0.0, 5.0)).rgb, BRIGHT);', 'float about = photo;'], ['if (inside < 8.0) {', 'if (false) {']],
  'snow: no second look at the edges': [['if (inside < 8.0) {', 'if (false) {']],
  'snow: how close to look worked out at the corners': [['varying vec3 vWorld;', 'varying vec3 vWorld; flat varying vec2 vLooks; uniform sampler2D uMap; uniform float uTileSpan; uniform float uUvScale;', 'v'], ['void main() {', 'void main() { vLooks = clamp(log2(vec2(14.0, 5.0) * uUvScale * float(textureSize(uMap, 0).x) / uTileSpan), 0.0, 5.0);', 'v'],
    ['varying vec3 vWorld;', 'varying vec3 vWorld; flat varying vec2 vLooks;'], ['clamp(log2(14.0 / texel), 0.0, 5.0)', 'vLooks.x'], ['clamp(log2(5.0 / texel), 0.0, 5.0)', 'vLooks.y']],
  'snow: no colour of its own': [['vec3 snowfield = mix(vec3(0.58, 0.68, 0.83), vec3(0.93, 0.94, 0.95), smoothstep(0.40, 1.0, toSun))\n        * (0.80 + 0.20 * (0.5 + 0.5 * top.y)) * mix(1.0, toSun, 0.45);', 'vec3 snowfield = vec3(0.93, 0.94, 0.95);']],
  'light: no hills between it and the sun': [['hillSun(vWorld, 1.0)', '1.0']],
  'light: no shadow of a cloud': [['cloudShadow(vWorld)', '1.0']],
  'light: no shadow of a player': [['playerShadow(vWorld, uSunDir)', '1.0']],
  'no crowns of trees': [['if (amount > 0.0 && (uCanopy > 0.01 || uHasWood > 0.5)) {', 'if (false) {']],
  'the photograph and nothing else': [['vec3 albedo = texture2D(uMap, uv).rgb;', 'vec3 albedo = texture2D(uMap, uv).rgb; gl_FragColor = vec4(albedo, 1.0); if (albedo.r > -1.0) return;']],
};

/* The flat deck's lumps as they were, worked out at every dot and not looked up. */
const SINES = [['float cloudNoise(vec2 p) {', `float cloudHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float cloudNoise(vec2 p) { vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f); return mix(mix(cloudHash(i), cloudHash(i + vec2(1.0, 0.0)), u.x), mix(cloudHash(i + vec2(0.0, 1.0)), cloudHash(i + vec2(1.0, 1.0)), u.x), u.y); }
  float cloudNoiseNow(vec2 p) {`]];

/* And for the crowns of trees: what the four looks at the photograph round a spot cost, and why. */
const LOOKS = (body) => [['vec3 crownRelief(vec2 here', `vec4 lookAt(vec2 p, vec2 dx, vec2 dy) { ${body} }\n  vec3 crownRelief(vec2 here`], ['dot(textureGrad(uMap, clamp(', 'dot(lookAt(clamp(']];
const WOODS = {
  'no crowns of trees': TEXTS['no crowns of trees'],
  'crowns: one look and not four': [['float xm = dot(textureGrad(uMap, clamp(here - vec2(e, 0.0), lo, hi), dx, dy).rgb, W);', 'float xm = xp * 0.9;'], ['float zp = dot(textureGrad(uMap, clamp(here + vec2(0.0, e), lo, hi), dx, dy).rgb, W);', 'float zp = xp * 1.1;'], ['float zm = dot(textureGrad(uMap, clamp(here - vec2(0.0, e), lo, hi), dx, dy).rgb, W);', 'float zm = xp * 0.8;']],
  'crowns: without saying which way the picture runs': LOOKS('return texture2D(uMap, p);'),
  'crowns: no more than four times as long as wide': LOOKS('float a = length(dx); float b = length(dy); float m = 4.0 * min(a, b); return textureGrad(uMap, p, dx * min(1.0, m / max(a, 1e-9)), dy * min(1.0, m / max(b, 1e-9)));'),
  'crowns: round looks': LOOKS('return textureLod(uMap, p, max(0.0, log2(256.0 * max(min(length(dx), length(dy)), 1e-9))));'),
  'crowns: only where there is a fiftieth of a wood': [['if (amount > 0.0 && (uCanopy', 'if (amount > 0.02 && (uCanopy']],
};

for (const run of RUNS) {
  const context = await browser.newContext({ viewport: { width: run.w, height: run.h }, deviceScaleFactor: run.ratio }); const page = await context.newPage(); const log = [];
  page.on('pageerror', (e) => log.push(String(e.stack ?? e.message).slice(0, 400))); page.on('console', (m) => { if (m.type() === 'error' && /THREE|shader/i.test(m.text())) log.push(m.text().slice(0, 900)); });
  if (FAKE) await page.route('**/*', async (route) => {
    const u = route.request().url(); if (u.startsWith(BASE) || /^(data|blob):/.test(u)) return route.continue();
    let m = /World_Imagery\/MapServer\/tile\/(\d+)\/(\d+)\/(\d+)/.exec(u); let p = m ? `img/${m[1]}/${m[3]}/${m[2]}` : null; if (!p && (m = /terrarium\/(\d+)\/(\d+)\/(\d+)\.png/.exec(u))) p = `dem/${m[1]}/${m[2]}/${m[3]}`; if (!p) return route.abort().catch(() => {});
    try { const r = await fetch(`http://127.0.0.1:8799/${p}`); await route.fulfill({ status: r.status, headers: { 'content-type': r.headers.get('content-type'), 'access-control-allow-origin': '*' }, body: Buffer.from(await r.arrayBuffer()) }); } catch { route.abort().catch(() => {}); }
  });
  // --weather snow: what the weather service said on a day it snowed there, every time it is asked. Nobody is asked anything.
  if (flag('weather', '') === 'snow') await page.route('**/api.open-meteo.com/**', (route) => {
    const lats = (new URL(route.request().url()).searchParams.get('latitude') ?? '0').split(','); const one = (lat, i) => ({ latitude: Number(lat), longitude: 0, elevation: 1051 + (lats.length > 1 ? (i - 3) * 300 : 0), current: { time: '2026-12-31T12:00', interval: 900, temperature_2m: 0.6, apparent_temperature: -2.6, is_day: 1, precipitation: 0.8, rain: 0.8, snowfall: 0, snow_depth: 0.25, weather_code: 63, cloud_cover: 100, wind_speed_10m: 7.3 } });
    return route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: JSON.stringify(lats.length > 1 ? lats.map(one) : one(lats[0], 0)) });
  });
  await page.addInitScript(({ date, run: r, applies, at }) => {
    const Real = Date; const shift = Real.parse(date) - Real.now(); class S extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); } static now() { return Real.now() + shift; } } window.Date = S;
    try { localStorage.setItem('terraglide.seen-intro', 'true'); localStorage.setItem('terraglide.last-position', JSON.stringify({ ...at, flying: false })); localStorage.setItem('terraglide.settings', JSON.stringify({ panoramaProvider: 'none', world3d: 'off', streetLevel: false, addressLookup: false, defaultsVersion: 3, ...applies, graphics: r.tier, autoTier: r.tier, bestGraphics: r.best })); } catch { /* a blank page */ }
  }, { date: DATE, run, applies: GRAPHICS_PRESETS[run.tier]?.applies ?? {}, at: SNOW });
  await page.goto(`${BASE}/index.html?local`, { waitUntil: 'domcontentloaded' }); await page.waitForFunction(() => window.__terraglideStarted && (window.terraglide.ahead?.open ?? true), null, { timeout: 180000, polling: 100 });
  const out = report.runs[run.name] = { sets: {} };
  out.is = await page.evaluate(async () => {
    const g = window.g = window.terraglide; window.S = (await import('/src/core/settings.js')).settings; const gl = g.renderer.getContext(); const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); const px = new Uint8Array(4);
    const L = window.L = { frames: [], step: null, after: null, mode: -1, k: 0 }; const asked = [];
    g.renderer.setAnimationLoop(null); g.startLoop = () => {};
    const loop = (t) => {
      requestAnimationFrame(loop); L.step?.(t);
      while (asked.length && gl.getQueryParameter(asked[0].q, gl.QUERY_RESULT_AVAILABLE)) { const { q, f } = asked.shift(); if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) f[2] = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; gl.deleteQuery(q); }
      const f = [t, 0, -1, L.mode, L.k]; let q = null; if (ext && asked.length < 6) { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); }
      const c = performance.now(); g.runFrame(t); L.after?.(); f[1] = performance.now() - c;
      if (q) { gl.endQuery(ext.TIME_ELAPSED_EXT); asked.push({ q, f }); } else if (!ext) { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); f[2] = performance.now() - c; }
      L.frames.push(f);
    };
    requestAnimationFrame(loop); const i = gl.getExtension('WEBGL_debug_renderer_info');
    return { chip: i ? gl.getParameter(i.UNMASKED_RENDERER_WEBGL) : '', wide: gl.drawingBufferWidth, high: gl.drawingBufferHeight, timer: Boolean(ext), tier: S.get('graphics'), best: S.get('bestGraphics') };
  });
  console.log(`\n==== ${run.name}`, JSON.stringify(out.is));
  for (const asked of SETS) {
    const air = asked.startsWith('air-'); const set = air ? asked.slice(4) : asked;
    await page.evaluate(async ({ at, third, air }) => { L.step = null; g.input.keys.clear(); S.set('perspective', third ? 'third' : 'first'); await g.teleportTo(at.lat, at.lon, { reason: 'server', quiet: true, flying: air, ...(air ? { altitude: 3400 } : {}), yaw: 185 * Math.PI / 180 }); g.player.yaw = 185 * Math.PI / 180; g.player.pitch = -0.05; }, { at: SNOW, third: set.startsWith('trail'), air });
    await sleep(Number(flag('settle', '20')) * 1000);
    const made = await page.evaluate(async ({ set: which, TEXTS: texts, WOODS: woods, SINES: sines }) => {
      const pass = g.terrain.pass; const { renderer, snow } = g; const T = await import('/vendor/three/three.module.js'); const gl = renderer.getContext(); const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // First some steps, so that there is a trail and whatever it takes has been made.
      g.input.keys.add('KeyW'); g.input.keys.add('ShiftLeft'); await wait(4000); g.input.keys.clear(); await wait(1500);
      if (!pass.__follow) { pass.__follow = pass.follow; pass.follow = function (game) { this.watch(game.camera); }; } // No other shader of the ground comes in while this is measured.
      const meshes = (of) => { const l = []; of?.traverse((o) => { if (o.isMesh || o.isPoints || o.isLine || o.isSprite) l.push(o); }); return l; };
      const path = (o) => { const p = []; for (let q = o; q; q = q.parent) p.unshift(q.name || q.type); return p.join('/'); };
      const things = { sky: [], clouds: [], player: [], ground: [pass.mesh], falling: [], rest: [] };
      g.scene.traverse((o) => { if (!(o.isMesh || o.isPoints || o.isLine || o.isSprite) || o === pass.mesh) return; const s = path(o); const fall = [g.weather.rain?.mesh, g.weather.drops].includes(o); (fall ? things.falling : o.name === 'clouds' ? things.clouds : /avatar|view-model/.test(s) ? things.player : o.renderOrder === -1000 || o.renderOrder === 5000 || /star/i.test(s) ? things.sky : things.rest).push(o); });
      const without = (...names) => ({ on: () => { for (const n of names) for (const o of things[n]) { o.__was ??= o.layers.mask; o.layers.disableAll(); } }, off: () => { for (const n of names) for (const o of things[n]) if (o.__was !== undefined) { o.layers.mask = o.__was; delete o.__was; } } });
      const both = (...list) => ({ on: () => list.forEach((m) => m.on()), off: () => list.forEach((m) => m.off()) });
      const C = g.clouds; const hold = (of, name, fn) => ({ on: () => { const was = of[name]; of[name] = fn(was); this.undo ??= new Map(); (L.undo ??= new Map()).set(name, [of, was]); }, off: () => { const [o, was] = L.undo.get(name); o[name] = was; } });
      const noCloudPass = C ? hold(C, 'update', (was) => function (...a) { if (!this.small) return was.apply(this, a); this.mesh.visible = true; }) : null;
      // The same shaders of the ground with another text, for those in use now.
      const twins = async (asked) => {
        const { createTerrainMaterial, squareUniforms } = await import('/src/world/shaders.js'); const Kind = pass.whole.constructor; const W = [[1, 'WITHOUT_SEA'], [2, 'WITHOUT_WOODS'], [4, 'WITHOUT_SNOW'], [8, 'FAR_OFF'], [16, 'WHOLE']];
        const of = new Map(); const lost = new Set();
        for (const k of new Set(pass.fits)) {
          const parts = asked === 'WITHOUT_SNOW' ? k.parts & ~4 : k.parts; const m = createTerrainMaterial(pass.shared, squareUniforms(), W.filter(([b]) => !(parts & b)).map(([, d]) => d));
          if (typeof asked !== 'string') for (const [a, b, half] of asked) { const text = half === 'v' ? 'vertexShader' : 'fragmentShader'; if (!m[text].includes(a)) lost.add(a.slice(0, 50)); m[text] = m[text].split(a).join(b); }
          const t = new Kind(k.parts, m); pass.begin(renderer, g.scene, g.camera, t); of.set(k, t);
        }
        for (const t of of.values()) { for (let i = 0; i < 2400 && !pass.made(renderer, t); i++) await wait(25); if (!pass.good(renderer, t)) lost.add('the driver would not have it'); t.ready = true; }
        const kinds = []; for (const [k, t] of of) kinds[k.parts] = t; const fits = pass.fits.map((k) => of.get(k));
        return { lost: [...lost], on: () => { L.ground = [pass.kinds, pass.fits]; pass.kinds = kinds; pass.fits = fits; }, off: () => { [pass.kinds, pass.fits] = L.ground; } };
      };
      const M = L.modes = []; const add = (name, mode) => { if (mode) M.push({ name, ...mode }); }; const asIs = { on: () => {}, off: () => {} }; const lost = {};
      if (which === 'parts') {
        add('as it is', asIs); add('nothing falling', without('falling')); add('no clouds in the frame', without('clouds')); add('no passes for the clouds', noCloudPass); if (C) add('no clouds at all', both(without('clouds'), noCloudPass));
        add('no sky', without('sky')); add('no player', without('player')); add('as it is, again', asIs); add('no ground', without('ground')); add('none of the rest', without('rest'));
        add('nothing but the ground', both(without('sky', 'clouds', 'player', 'falling', 'rest'), ...(noCloudPass ? [noCloudPass] : []))); add('nothing at all', both(without('sky', 'clouds', 'player', 'falling', 'rest', 'ground'), ...(noCloudPass ? [noCloudPass] : [])));
        add('the picture of the trail painted all the same', { on: () => { L.before = () => { snow.drawnAt = -Infinity; snow.draw(renderer); }; }, off: () => { L.before = null; } });
        if (!g.__ahead) { g.__ahead = g.drawAhead; g.drawAhead = function () { L.before?.(); return g.__ahead.call(this); }; }
      }
      if (which === 'trail') {
        const draw = Object.getPrototypeOf(snow).draw; snow.__size ??= snow.size; const target = snow.target; const mesh = snow.mesh; const all = mesh.geometry.instanceCount; const like = (size) => { const t = target.clone(); t.setSize(size, size); return t; }; const second = like(snow.size); const small = like(1024);
        const set = (fn) => ({ on: () => { snow.draw = fn; }, off: () => { delete snow.draw; snow.target = target; snow.size = snow.__size; snow.shared.uTrail.value = target.texture; target.texture.generateMipmaps = true; mesh.geometry.instanceCount = all; L.after = null; snow.drawnAt = -Infinity; } });
        const paint = function (r) { this.drawnAt = -Infinity; draw.call(this, r); };
        const onTop = function (r) { const was = r.getRenderTarget(); const auto = r.autoClear; r.autoClear = false; mesh.geometry.instanceCount = 8; r.setRenderTarget(target); r.render(mesh.parent, g.camera); r.setRenderTarget(was); r.autoClear = auto; mesh.geometry.instanceCount = all; };
        add('painted every frame, as it is', set(paint)); add('not painted', set(() => {}));
        add('painted after the frame', { ...set(() => { L.after = () => { L.after = null; snow.drawnAt = -Infinity; draw.call(snow, renderer); }; }) });
        add('wiped and nothing else', set(function (r) { target.texture.generateMipmaps = false; mesh.geometry.instanceCount = 0; paint.call(this, r); }));
        add('only the newest prints on top, no smaller copies', set(function (r) { target.texture.generateMipmaps = false; onTop(r); }));
        add('only the newest prints on top', set(function (r) { onTop(r); }));
        add('painted, no smaller copies', set(function (r) { target.texture.generateMipmaps = false; paint.call(this, r); }));
        add('painted, two pictures in turn', set(function (r) { this.target = this.target === target ? second : target; this.shared.uTrail.value = this.target.texture; paint.call(this, r); }));
        add('painted, half as wide', set(function (r) { this.target = small; this.size = 1024; this.shared.uTrail.value = small.texture; paint.call(this, r); }));
        add('painted, no ground drawn by the shader for prints', { on: () => { snow.draw = paint; L.prints = pass.prints; pass.prints = null; }, off: () => { delete snow.draw; pass.prints = L.prints; } });
        add('neither', { on: () => { snow.draw = () => {}; L.prints = pass.prints; pass.prints = null; }, off: () => { delete snow.draw; pass.prints = L.prints; } });
      }
      const corners = { on: () => { L.draw = pass.draw; pass.draw = function (...a) { gl.enable(gl.SCISSOR_TEST); gl.scissor(0, 0, 1, 1); const r = L.draw.apply(this, a); gl.disable(gl.SCISSOR_TEST); return r; }; }, off: () => { pass.draw = L.draw; } };
      if (which === 'trailnow') {
        add('as it is', asIs); add('all of it every frame, as it was', { on: () => { snow.draw = function (r) { this.drawnAt = -Infinity; return Object.getPrototypeOf(snow).draw.call(this, r); }; }, off: () => { delete snow.draw; } });
        add('not painted', { on: () => { snow.draw = () => {}; }, off: () => { delete snow.draw; snow.drawnAt = -Infinity; } });
        add('no ground drawn by the shader for prints', { on: () => { L.prints = pass.prints; pass.prints = null; }, off: () => { pass.prints = L.prints; } });
      }
      if (which === 'clouds') {
        add('as it is', asIs);
        if (C && S.get('bestGraphics')) {
          if (C.cells) { const all = { on: () => { C.cells.sort = function () { this.whole(); return this; }; }, off: () => { delete C.cells.sort; } }; add('over the whole of the screen in four coats, as before', all); add('the same, not laid on', both(all, without('clouds'))); }
          add('not laid on', without('clouds')); add('no passes for the clouds', noCloudPass); add('no clouds at all', both(without('clouds'), noCloudPass));
        } else {
          const deck = g.weather.deck; const old = deck.material.clone(); old.uniforms = deck.material.uniforms; old.fragmentShader = old.fragmentShader.split(sines[0][0]).join(sines[0][1]); renderer.compile(deck, g.camera, g.scene); const now = deck.material; const t = await twins(sines); if (t.lost.length) lost['the lumps as before'] = t.lost; const u = await twins(texts['light: no shadow of a cloud']);
          const sheet = { on: () => { deck.material = old; }, off: () => { deck.material = now; } }; const gone = { on: () => { deck.__was = deck.layers.mask; deck.layers.disableAll(); }, off: () => { deck.layers.mask = deck.__was; } };
          add('lumps worked out at every dot, ground and deck, as before', both(t, sheet)); add('the same, only on the ground', t); add('no shadow of a cloud on the ground', u); add('no deck', gone); add('no deck and no shadow', both(u, gone));
        }
        add('as it is, again', asIs);
      }
      if (which === 'who') {
        const all = things.player; const of = (test) => { const l = all.filter(test); return { n: l.length, on: () => l.forEach((o) => { o.__who ??= o.layers.mask; o.layers.disableAll(); }), off: () => l.forEach((o) => { if (o.__who !== undefined) { o.layers.mask = o.__who; delete o.__who; } }) }; };
        const hand = (o) => /view-model/.test(path(o)); const body = (o) => o.isSkinnedMesh;
        add('as it is', asIs); add('no player', of(() => true)); add('no skinned body', of(body)); add('no hands', of(hand)); add('only the skinned body', of((o) => !body(o))); add('only the hands', of((o) => !hand(o))); add('neither of those', of((o) => !hand(o) && !body(o))); add('as it is, again', asIs);
      }
      if (which === 'woods') { add('as it is', asIs); add('the corners of the ground and no dots', corners); for (const [name, asked] of Object.entries(woods)) { const t = await twins(asked); if (t.lost.length) lost[name] = t.lost; add(name, t); } add('as it is, again', asIs); }
      if (which === 'snow') { add('as it is', asIs); let n = 0; for (const [name, asked] of Object.entries(texts)) { const t = await twins(asked); if (t.lost.length) lost[name] = t.lost; add(name, t); if (++n === 6) add('as it is, again', asIs); } }
      return { modes: M.map((m) => m.name), lost, kinds: [...new Set(pass.fits)].map((k) => k.parts), things: Object.fromEntries(Object.entries(things).map(([k, v]) => [k, v.filter((o) => o.visible).length])), weather: g.weather.state?.kind, sinks: +snow.you.sink.toFixed(2), error: gl.getError() };
    }, { set, TEXTS, WOODS, SINES });
    console.log(`\n-- ${asked}`, JSON.stringify({ kinds: made.kinds, things: made.things, weather: made.weather, lost: made.lost, error: made.error }));
    const from = await page.evaluate(({ block }) => {
      const M = L.modes; let n = 0; let at = -1; const hold = () => { g.player.yaw = 185 * Math.PI / 180; g.player.pitch = -0.05; g.input.keys.add('KeyW'); g.input.keys.add('ShiftLeft'); };
      L.end = () => { if (at >= 0) M[at].off(); at = -1; L.mode = -1; L.step = null; g.input.keys.clear(); };
      L.step = () => { hold(); const k = n++ % block; if (k === 0) { if (at >= 0) M[at].off(); at = Math.floor((n - 1) / block) % M.length; M[at].on(); } L.mode = at; L.k = k; };
      return L.frames.length;
    }, { block: Number(flag('block', '40')) });
    await sleep(Number(flag('seconds', '90')) * 1000);
    const got = await page.evaluate((start) => { L.end(); const p = g.player; return { frames: L.frames.slice(start), prints: g.printed?.parted?.size, split: g.terrain.pass?.split?.length, error: g.renderer.getContext().getError(), kmh: Math.round(p.velocity.length() * 3.6) }; }, from); await sleep(500);
    const drop = Number(flag('drop', '12')); const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; }; const r2 = (x) => +Number(x).toFixed(2); const table = out.sets[asked] = { ...made, error2: got.error, rows: [] };
    made.modes.forEach((name, i) => {
      const fr = got.frames.map((f, j) => [f, j ? f[0] - got.frames[j - 1][0] : 0]).filter(([f]) => f[3] === i && f[4] >= drop); const gpu = fr.map(([f]) => f[2]).filter((x) => x > 0);
      const row = { name, frames: fr.length, gpu: r2(pct(gpu, 0.5)), gpu90: r2(pct(gpu, 0.9)), page: r2(pct(fr.map(([f]) => f[1]), 0.5)), late: r2(100 * fr.filter(([, gap]) => gap > 17.5).length / Math.max(1, fr.length)), fps: r2(1000 * fr.length / Math.max(1, fr.reduce((s, [, gap]) => s + gap, 0))) };
      table.rows.push(row); console.log(`${String(row.gpu).padStart(7)} ${String(row.gpu90).padStart(7)} ${String(row.page).padStart(6)} ${String(row.late).padStart(6)}% ${String(row.fps).padStart(6)} fps  n ${String(row.frames).padStart(4)}  ${name}`);
    });
  }
  out.log = log.slice(0, 5); if (log.length) console.log(log.slice(0, 5).join('\n')); await context.close();
}
writeFileSync(resolve(flag('out', 'live.json')), JSON.stringify(report, null, 1)); web.close(); await stop(0);
