// node film.mjs --port 8823 --out <folder> [--shots steps,jump] [--jpg]
// Draws a short film of walking in the snow, frame by frame, in a page that snowrig.mjs keeps open
// Recorded at a quarter of the speed (--slow 4), so that no frame is dropped; speed it up again afterwards.
// (node snowrig.mjs --root <checkout> --real --size 1280x720 --port 8823), and saves <folder>/<shot>.webm; with --jpg the frames.
import { mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const flag = (n, f) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : f; };
const port = flag('port', '8823'); const out = flag('out', 'film'); const only = flag('shots', ''); const JPG = args.includes('--jpg');
mkdirSync(out, { recursive: true });
const ask = async (body) => { const r = await fetch(`http://127.0.0.1:${port}/eval`, { method: 'POST', body }); const d = await r.json(); if (d.error) throw new Error(d.error); if (d.log?.some((l) => /error/i.test(l))) console.log(d.log); return d.result; };
const HELP = `
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = () => { g.drawAhead(); g.renderer.render(g.scene, g.camera); };
const look = (cam, to, fov = 50, yaw = g.player.yaw) => { const q = g.player.position, f = [Math.sin(yaw), -Math.cos(yaw)], s = [Math.cos(yaw), Math.sin(yaw)]; const at = (o) => { const x = q.x + s[0] * o[0] + f[0] * o[2], z = q.z + s[1] * o[0] + f[1] * o[2]; const h = g.terrain.heightAt(x, z); return [x, h + g.snow.depthAt(h) + o[1], z]; }; g.camera.position.set(...at(cam)); g.camera.up.set(0, 1, 0); g.camera.fov = fov; g.camera.updateProjectionMatrix(); g.camera.lookAt(...at(to)); g.camera.updateMatrixWorld(true); };
if (!g.rig.__was) { g.rig.__was = g.rig.update.bind(g.rig); g.rig.update = (...a) => { const r = g.rig.__was(...a); window.__view?.(); return r; }; }
const view = (...a) => { window.__view = () => look(...a); };
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t); const ease = (t) => t * t * (3 - 2 * t);
const sky = async (over) => { const { observedWeather } = await import('/src/geo/observed.js'); window.__ow = observedWeather; const had = observedWeather.current ?? {}; window.__sky = { ...had, lat: g.player.lat, lon: g.player.lon, kind: 'none', precipitation: 0, cloudCover: 0.05, windKph: 8, label: 'Clear', ...over }; hold(); };
const hold = () => { __sky.at = Date.now(); __sky.lat = g.player.lat; __sky.lon = g.player.lon; __ow.current = __sky; };
`;
const PASS = (mode, turn, over = '{}') => `g.settings.set('timeMode','${mode}'); g.settings.set('realSnow', true); g.settings.set('graphics','high'); g.settings.set('perspective','third'); g.renderer.setPixelRatio(${flag('ratio', '1')}); await go(46.585, 7.961, {s: 14, yaw: 0.4, pitch: -0.2}); await sky(${over}); ${turn} for (let i = 0; i < 240; i++) { hold(); steps(1, 1/30, {}); if (i % 8 === 0) await later(${process.env.REAL ? 100 : 40}); } g.snow.moved(null); steps(3, 1/30, {}); g.player.yaw = 0.4; quiet(); await later(1500);`;
const SHOTS = {
  steps: { before: PASS('golden', 'view([2.3, 1.55, -3.0], [-0.1, 0.5, -0.3], 50);'), frames: 282, each: `const k = ease(Math.max(0, Math.min(1, (t - 0.3) / 0.65))); view(mix([2.3, 1.55, -3.0], [1.1, 2.1, -4.6], k), mix([-0.1, 0.5, -0.3], [0.1, 0.25, -0.4], k), 50); hold(); steps(1, 1/30, { forward: f > 12 });` },
  jump: { before: PASS('golden', 'view([4.7, 1.45, 0.9], [-0.1, 1.05, 0.0], 46);') + 'for (let i = 0; i < 240; i++) { hold(); steps(1, 1/30, { forward: true }); } quiet(); await later(500);', frames: 156, each: `const at = [10, 58, 106]; view([4.7, 1.45, 0.9], [-0.1, 1.05, 0.0], 46); hold(); steps(1, 1/30, at.includes(f) ? { forward: true, jump: true, jumpPresses: 1 } : { forward: true });` },
  closing: { before: PASS('golden', 'view([0.75, 1.75, -0.8], [-0.35, 0.0, -4.2], 52, 0.4);') + 'for (let i = 0; i < 210; i++) { hold(); steps(1, 1/30, { forward: i < 200 }); } quiet(); await later(500);', frames: 126, each: `view([0.75, 1.75, -0.8], [-0.35, 0.0, -4.2], 52, 0.4); hold(); steps(12, 1/14, {});` },
  snowing: { before: PASS('day', 'view([-2.7, 1.5, 3.2], [0.15, 0.75, 0.0], 50);', "{ kind: 'snow', precipitation: 0.6, cloudCover: 0.95, windKph: 14, label: 'Snow' }"), frames: 150, each: `view([-2.7, 1.5, 3.2], [0.15, 0.75, 0.0], 50); hold(); steps(1, 1/30, { forward: true });` },
};
for (const [name, shot] of Object.entries(SHOTS)) {
  if (only && !only.split(',').includes(name)) continue;
  const t0 = Date.now(); await ask(`${HELP} window.film = []; ${shot.before}`); let info;
  for (let from = 0; from < shot.frames; from += 10) {
    const got = await ask(`${HELP} const pics = []; for (let f = ${from}; f < ${Math.min(shot.frames, from + 10)}; f++) { const t = f / ${shot.frames - 1}; ${shot.each} if (f % ${flag('every', '1')}) continue; quiet(); const blob = await new Promise((r) => g.canvas.toBlob(r, 'image/jpeg', 0.94)); ${JPG ? 'pics.push(await new Promise((r) => { const read = new FileReader(); read.onload = () => r(read.result); read.readAsDataURL(blob); }));' : 'film.push(blob);'} } return { pics, info: [g.snow.you.sink, g.snow.you.pressed, g.snow.you.ploughing] };`);
    got.pics.forEach((p, i) => writeFileSync(`${out}/${name}-${String(from + i * Number(flag('every', '1'))).padStart(4, '0')}.jpg`, Buffer.from(p.split(',')[1], 'base64'))); info = got.info;
  }
  if (!JPG) {
    const done = await ask(`const pictures = []; for (const b of film) pictures.push(await createImageBitmap(b)); const c = document.createElement('canvas'); c.width = pictures[0].width; c.height = pictures[0].height; const k = c.getContext('2d'); k.drawImage(pictures[0], 0, 0);
      const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((x) => MediaRecorder.isTypeSupported(x)); const stream = c.captureStream(30); const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 12e6 }); const parts = []; rec.ondataavailable = (e) => parts.push(e.data); const over = new Promise((r) => { rec.onstop = r; }); rec.start();
      const start = performance.now(); for (let i = 0; i < pictures.length;) { const due = Math.floor((performance.now() - start) / (${flag('slow', '4')} * 1000 / 30)); if (due >= i) { k.drawImage(pictures[Math.min(i, pictures.length - 1)], 0, 0); i++; } await new Promise((r) => setTimeout(r, 4)); }
      await new Promise((r) => setTimeout(r, 120)); rec.stop(); await over; const blob = new Blob(parts, { type }); window.film = []; return { type, data: await new Promise((r) => { const read = new FileReader(); read.onload = () => r(read.result); read.readAsDataURL(blob); }) };`);
    writeFileSync(`${out}/${name}.webm`, Buffer.from(done.data.split(',')[1], 'base64')); info = [...info, done.type];
  }
  console.log(name, shot.frames, 'frames', ((Date.now() - t0) / 1000).toFixed(0), 's', JSON.stringify(info));
}
