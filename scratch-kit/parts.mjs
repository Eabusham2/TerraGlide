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
// --trials: also (or with --only-trials: instead) the trial versions of the ground's shader in trials.mjs next to this file, and the ground with every second point.
let TRIALS = null; if (args.includes('--trials') || args.includes('--only-trials')) {
  const { trials, patched } = await import('./trials.mjs'); const { pathToFileURL } = await import('node:url'); const load = (f) => import(pathToFileURL(join(ROOT, f)).href); const now = await load('src/world/shaders.js'); const air = await load('src/world/bestGraphics.js');
  const mat = now.createTerrainMaterial(now.createSharedUniforms()); TRIALS = { v: mat.vertexShader, f: mat.fragmentShader, list: {} }; for (const [name, swaps] of Object.entries(trials(air.AIR_GLSL + air.HAZE_GLSL))) { const t = patched(mat.vertexShader, mat.fragmentShader, swaps); if (t.lost.length) console.log(`trial ${name} found nothing for`, t.lost); TRIALS.list[name] = t; }
}
const ONLY = args.includes('--only-trials');
// --kinds: only the whole frame as it is now (every square drawn by the least of the ground's shaders that holds what it has), the same with one shader for all of them as before,
// what is not the ground, and how long the first frame drawn with a shader nobody has drawn with yet takes longer than the ones after it: what would be seen as a hitch.
const KINDS = args.includes('--kinds');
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
    out.places[place] = await page.evaluate(async ({ lat, lon, up, yaw, pitch, ROUNDS, SETTLE, SHADERS, TRIALS, ONLY, KINDS }) => {
      const g = window.g; const gl = g.renderer.getContext(); const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); const px = new Uint8Array(4); const R = Math.PI / 180;
      g.teleportTo(lat, lon, { reason: 'server', quiet: true, flying: up > 0, altitude: up || undefined, yaw: yaw * R });
      const hold = () => { g.player.yaw = yaw * R; g.player.pitch = pitch; if (up) { g.player.velocity.set(0, 0, 0); g.player.position.y = g.terrain.heightAt(g.player.position.x, g.player.position.z) + up; } };
      for (let t = performance.now(); performance.now() - t < SETTLE * 1000;) { hold(); g.update(1 / 30); await new Promise((r) => setTimeout(r, 20)); }
      hold(); g.update(1 / 60); g.drawAhead();
      const thepass = g.terrain.pass; let kinds = null;
      if (thepass?.kinds) {
        const t0 = performance.now(); let still = 0; while (performance.now() - t0 < 60000 && still < 40) { thepass.ready(g.renderer, g.camera); thepass.follow(g); if (thepass.making) { still = 0; await new Promise((r) => setTimeout(r, 10)); } else still++; }
        g.renderer.render(g.scene, g.camera); const names = ['sea', 'woods', 'snow', 'close', 'parts']; const say = (n) => names.filter((_, i) => n & (1 << i)).join('+') || 'nothing'; kinds = { made: thepass.kinds.filter((k) => k?.ready).map((k) => say(k.parts)), squares: {}, switches: 0, waited: Math.round(performance.now() - t0) };
        // The same frame both ways, dot by dot.
        const grab = () => { g.renderer.render(g.scene, g.camera); const w = gl.drawingBufferWidth; const h = gl.drawingBufferHeight; const a = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, a); return a; };
        const cut = grab(); const again = grab(); const fits = thepass.fits; thepass.fits = fits.map(() => thepass.whole); const one = grab(); thepass.fits = fits; g.renderer.render(g.scene, g.camera); const differ = (a, b) => { let any = 0; let two = 0; let eight = 0; let most = 0; for (let i = 0; i < a.length; i += 4) { const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])); if (d > 0) any++; if (d > 2) two++; if (d > 8) eight++; if (d > most) most = d; } const n = a.length / 400; return { anyPercent: +(any / n).toFixed(3), over2Percent: +(two / n).toFixed(3), over8Percent: +(eight / n).toFixed(4), most }; };
        kinds.picture = differ(cut, one); kinds.pictureTwice = differ(cut, again);
        let last = null; for (const q of thepass.order) { const k = say(q.kind.parts); kinds.squares[k] = (kinds.squares[k] ?? 0) + 1; if (q.kind !== last) { last = q.kind; kinds.switches++; } }
      }
      const Three = { Scene: g.scene.constructor, Mesh: null, Material: g.terrain.pass?.material.constructor ?? g.terrain.drawn[0].material.constructor };
      const ground = []; let any = null; g.scene.traverse((o) => { if (o.isMesh) any ??= o; for (const m of [].concat(o.material ?? [])) if (m.uniforms?.uCellsLo && !ground.includes(m)) ground.push(m); }); Three.Mesh = g.terrain.drawn[0].mesh.constructor;
      // Something heavy and small, to keep the chip busy while the page hands over the frames to be timed.
      const Target = (await import('/vendor/three/three.module.js')).WebGLRenderTarget; const small = new Target(256, 256); const heavy = new Three.Scene(); const geo = new any.geometry.constructor();
      const { BufferAttribute } = await import('/vendor/three/three.module.js'); geo.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
      const burner = new Three.Mesh(geo, new Three.Material({ uniforms: { uN: { value: 400 } }, vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.5, 1.0); }', fragmentShader: 'uniform float uN; void main() { vec2 p = gl_FragCoord.xy; for (float i = 0.0; i < 20000.0; i++) { if (i >= uN) break; p = fract(sin(p.yx * 12.9898 + i) * 43758.5453); } gl_FragColor = vec4(p, 0.0, 1.0); }', depthTest: false, depthWrite: false })); burner.frustumCulled = false; heavy.add(burner);
      const answer = async (q) => { while (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) await new Promise((r) => setTimeout(r, 1)); const ms = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6; gl.deleteQuery(q); return ms; };
      const timed = async (n, work, busy = true) => {
        if (busy) { g.renderer.setRenderTarget(small); g.renderer.render(heavy, g.camera); g.renderer.setRenderTarget(null); }
        if (!ext) { const t = performance.now(); for (let i = 0; i < n; i++) work(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return performance.now() - t; }
        const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); const t = performance.now(); for (let i = 0; i < n; i++) work(); cpu = (performance.now() - t) / n; gl.endQuery(ext.TIME_ELAPSED_EXT); gl.flush(); return answer(q);
      }; let cpu = 0;
      const frame = () => g.renderer.render(g.scene, g.camera);
      // The heavy thing takes about 30 ms, whatever the chip.
      if (ext) { const burn = () => { g.renderer.setRenderTarget(small); g.renderer.render(heavy, g.camera); g.renderer.setRenderTarget(null); }; for (let i = 0; i < 3; i++) { const ms = await timed(1, burn, false); burner.material.uniforms.uN.value = Math.min(20000, Math.max(50, Math.round(burner.material.uniforms.uN.value * 30 / Math.max(0.2, ms)))); } } else burner.material.uniforms.uN.value = 1;
      const MANY = ext ? 10 : 3; const FEW = ext ? 4 : 1; const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
      const each = async (work) => { const few = await timed(FEW, work); const many = await timed(MANY, work); return (many - few) / (MANY - FEW); };
      const kind = (o) => { const path = []; for (let p = o; p; p = p.parent) path.unshift(p.name || p.type); const s = path.join('/'); if (Array.isArray(o.material) || o.name === 'ground' || s.includes('/terrain')) return 'ground'; if ((o.renderOrder === -1000 || o.renderOrder === 5000) && !/star/i.test(s)) return 'sky'; if (s.includes('sea-floor')) return 'sea sheet'; if (s.includes('edge-wall')) return 'edge wall'; if (s.includes('avatar')) return 'player'; if (o.name === 'clouds') return 'clouds'; return 'rest'; };
      const things = {}; g.scene.traverseVisible((o) => { if (o.isMesh || o.isPoints || o.isSprite || o.isLine) (things[kind(o)] ??= []).push(o); }); const everything = Object.values(things).flat();
      const only = (list, fn) => { for (const o of everything) o.layers.set(list.includes(o) ? 0 : 7); return fn().finally(() => { for (const o of everything) o.layers.set(0); }); };
      const jobs = { 'whole frame': () => each(frame), 'nothing at all': () => only([], () => each(frame)), 'passes before it': () => each(() => g.drawAhead()) };
      if (g.clouds?.mesh.visible) {
        const now = { cover: g.shared.uCloudCover.value, rain: g.weatherState?.precipitation ?? 0, time: g.weather.time, pinned: g.pinned, terrain: g.terrain, sunlight: g.sky.cloudSun, sky: g.sky.cloudSky };
        jobs['passes before it: clouds alone'] = () => each(() => g.clouds.update(g.renderer, g.camera, now));
        jobs['whole frame, clouds in one coat'] = async () => { const geo2 = g.clouds.mesh.geometry; const n = geo2.instanceCount; geo2.instanceCount = 1; const ms = await each(frame); geo2.instanceCount = n; return ms; };
      }
      jobs['passes before it: waves alone'] = () => each(() => g.waves.update(g.renderer, g.weather.time, g.weatherState?.windKph ?? 12, g.pinned));
      jobs['passes before it: snow prints alone'] = () => each(() => { g.snow.draw(g.renderer); g.printed.follow(g); });
      for (const [k, list] of Object.entries(things)) { jobs[`only ${k}`] = () => only(list, () => each(frame)); jobs[`all but ${k}`] = () => only(everything.filter((o) => !list.includes(o)), () => each(frame)); }
      const half = g.renderer.getPixelRatio(); jobs['whole frame, half the width and height'] = async () => { g.renderer.setPixelRatio(half / 2); await timed(2, frame); const ms = await each(frame); g.renderer.setPixelRatio(half); await timed(2, frame); return ms; };
      jobs['only player, half the width and height'] = async () => { g.renderer.setPixelRatio(half / 2); const ms = await only(things.player ?? [], async () => { await timed(2, frame); return each(frame); }); g.renderer.setPixelRatio(half); await timed(2, frame); return ms; };
      const missing = []; const texts = ground.map((m) => m.fragmentShader);
      const defs = ground.map((m) => ({ ...m.defines }));
      for (const [name, asked] of Object.entries(SHADERS)) {
        const swaps = typeof asked === 'string' ? [] : asked.filter((a) => typeof a !== 'string'); const without = [].concat(asked).filter((a) => typeof a === 'string');
        if (swaps.length ? !swaps.some(([a]) => texts[0].includes(a)) : !without.some((d) => d in defs[0])) { missing.push(name); continue; }
        jobs[`ground: ${name}`] = async () => {
          ground.forEach((m, i) => { let t = texts[i]; for (const [a, b] of swaps) t = t.split(a).join(b); m.fragmentShader = t; m.defines = { ...defs[i] }; for (const d of without) delete m.defines[d]; m.needsUpdate = true; });
          await timed(1, frame); const ms = await each(frame); ground.forEach((m, i) => { m.fragmentShader = texts[i]; m.defines = { ...defs[i] }; m.needsUpdate = true; }); return ms;
        };
      }
      if (KINDS) {
        for (const k of Object.keys(jobs)) if (!['whole frame', 'nothing at all', 'passes before it', 'all but ground', 'all but rest', 'all but clouds'].includes(k)) delete jobs[k];
        if (thepass?.kinds) jobs['whole frame, one shader for every square'] = async () => { const was = thepass.fits; thepass.fits = was.map(() => thepass.whole); await timed(1, frame); const ms = await each(frame); thepass.fits = was; await timed(1, frame); return ms; };
      }
      if (ONLY) for (const k of Object.keys(jobs)) if (!/clouds|waves|prints|player/.test(k) && !['whole frame', 'nothing at all', 'passes before it', 'all but ground', 'all but rest', 'ground: plain photograph', 'ground: one colour', 'ground: no snow'].includes(k)) delete jobs[k];
      if (TRIALS) {
        const pass = g.terrain.pass.mesh.material; if (pass.vertexShader !== TRIALS.v || pass.fragmentShader !== TRIALS.f) missing.push('the trial texts are not made from this shader');
        for (const [name, t] of Object.entries(TRIALS.list)) jobs[`trial: ${name}`] = async () => { pass.vertexShader = t.vertex; pass.fragmentShader = t.fragment; pass.needsUpdate = true; await timed(1, frame); const ms = await each(frame); pass.vertexShader = TRIALS.v; pass.fragmentShader = TRIALS.f; pass.needsUpdate = true; return ms; };
        // Every second point of each square, its skirts kept, and nothing else changed: what the number of triangles costs.
        const coarse = (a, n) => { const line = [0]; for (let i = 1; i < n - 1; i += 2) line.push(i); if (line.at(-1) !== n - 2) line.push(n - 2); line.push(n - 1); const out = []; const flip = a[1] === a[0] + n;
          for (let y = 0; y < line.length - 1; y++) for (let x = 0; x < line.length - 1; x++) { const p = line[y] * n + line[x]; const q = line[y] * n + line[x + 1]; const r = line[y + 1] * n + line[x]; const s = line[y + 1] * n + line[x + 1]; if (flip) out.push(p, r, q, q, r, s); else out.push(p, q, r, q, s, r); }
          return new a.constructor(out); };
        jobs['ground: every second point'] = async () => {
          const put = (pick) => { const was = gl.getParameter(gl.VERTEX_ARRAY_BINDING); gl.bindVertexArray(null); for (const [n, shape] of g.terrain.pass.shapes) { const whole = g.terrain.drawn.find((t) => t.grid + 2 === n)?.whole?.array; if (!whole) continue; const list = pick(whole, n); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, shape.triangles); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, list, gl.STATIC_DRAW); shape.count = list.length; } gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null); gl.bindVertexArray(was); };
          put(coarse); await timed(1, frame); const ms = await each(frame); put((whole) => whole); await timed(1, frame); return ms;
        };
      }
      const res = {}; for (let round = 0; round < ROUNDS; round++) for (const [name, job] of Object.entries(jobs)) (res[name] ??= []).push(await job());
      if (KINDS && thepass?.kinds) {
        kinds.firstUse = {}; const names = ['sea', 'woods', 'snow', 'close', 'parts']; const say = (n) => names.filter((_, i) => n & (1 << i)).join('+') || 'nothing'; const sync = () => { const t = performance.now(); frame(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return performance.now() - t; };
        for (const k of thepass.kinds.filter((o) => o?.ready && thepass.order.some((q) => q.kind === o))) {
          const m = k.material; const was = m.fragmentShader; const t0 = performance.now(); m.fragmentShader = was.replace('gl_FragColor = vec4(lit, 1.0);', `gl_FragColor = vec4(lit * ${(1 + Math.random() * 1e-3).toFixed(9)}, 1.0);`); m.needsUpdate = true;
          g.renderer.compile(new Three.Mesh(thepass.mesh.geometry, m), g.camera, g.scene); const asked = performance.now() - t0; const program = g.renderer.properties.get(m).currentProgram; while (!program.isReady()) await new Promise((r) => setTimeout(r, 5)); const made = performance.now() - t0; await new Promise((r) => setTimeout(r, 200));
          const first = sync(); const after = []; for (let i = 0; i < 9; i++) after.push(sync()); m.fragmentShader = was; m.needsUpdate = true;
          kinds.firstUse[say(k.parts)] = { askedMs: +asked.toFixed(1), madeMs: Math.round(made), firstFrameMs: +first.toFixed(1), otherFramesMs: +med(after).toFixed(1) };
        }
      }
      await timed(1, frame); await each(frame); const cpuMs = cpu; const info = g.renderer.info.render;
      small.dispose(); geo.dispose(); burner.material.dispose();
      return { kinds, timer: Boolean(ext), squares: g.terrain.drawn.length, calls: info.calls, triangles: info.triangles, pageMsToSubmit: +cpuMs.toFixed(2), missing, ms: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, +med(v).toFixed(2)])), spread: Object.fromEntries(Object.entries(res).map(([k, v]) => [k, +(Math.max(...v) - Math.min(...v)).toFixed(2)])) };
    }, { lat, lon, up, yaw, pitch, ROUNDS: Number(flag('rounds', '5')), SETTLE: Number(flag('settle', '25')), SHADERS, TRIALS, ONLY, KINDS }).catch((e) => ({ error: String(e.message).slice(0, 800) }));
    const r = out.places[place]; console.log(`\n== ${run.name} ${place}`, JSON.stringify({ ...out.gpu, squares: r.squares, calls: r.calls, triangles: r.triangles, page: r.pageMsToSubmit, timer: r.timer, missing: r.missing, error: r.error })); if (r.kinds) console.log(JSON.stringify(r.kinds)); if (r.ms) for (const [k, v] of Object.entries(r.ms)) console.log(`${String(v).padStart(8)} ms  ±${r.spread[k]}  ${k}`);
  }
  out.log = log.slice(0, 5); if (log.length) console.log(log.slice(0, 5).join('\n')); await context.close();
}
writeFileSync(resolve(flag('out', 'parts.json')), JSON.stringify(report, null, 1)); await browser.close(); process.exit(0);
