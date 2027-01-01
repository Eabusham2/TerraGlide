/**
 * Work out how the scanned body bends, and keep it beside the body.
 *
 *   node tools/bake-body.mjs            write assets/player.bend
 *   node tools/bake-body.mjs --check    only say whether it is what the code makes now
 *
 * Run it after changing assets/player.glb or anything Avatar.weighScan does. It is the
 * game's own code that does the work, in a browser, because part of it goes by the
 * colours of the picture. What it writes is described in src/player/bakedBody.js, and it
 * is worn again and compared, number for number, before it is written.
 *
 * Needs playwright, which the game itself does not:
 *   npm i -D playwright && npx playwright install chromium
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FILE = 'assets/player.bend';

const TYPES = { js: 'text/javascript', glb: 'model/gltf-binary', json: 'application/json', wasm: 'application/wasm' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (path === '/') { res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>body</title>'); return; }
  // Without the kept half, or the code would read it instead of working it out.
  const body = path === `/${FILE}` ? null : await readFile(join(ROOT, path)).catch(() => null);
  if (!body) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': TYPES[path.split('.').pop()] ?? 'application/octet-stream' }).end(body);
});
await new Promise((done) => { server.listen(0, '127.0.0.1', done); });

const { chromium } = await import('playwright');
const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
try {
  const page = await browser.newPage();
  page.on('pageerror', (error) => console.error(String(error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const { text, ...said } = await page.evaluate(async () => {
    const THREE = await import('/vendor/three/three.module.js');
    const { Avatar } = await import('/src/player/avatar.js');
    const { MAGIC, VERSION, HEAD, NEW, SHAPE, bodyPrint, wearBakedBody } = await import('/src/player/bakedBody.js');

    const avatar = new Avatar(new THREE.Scene());
    let scan = null;
    let stood = null;
    let made = null;
    let took = 0;
    const rig = avatar.rigTheScan;
    avatar.rigTheScan = function rigTheScan(source, ...others) {
      source.traverse((child) => { if (child.isMesh) scan = child.geometry; });
      return rig.call(this, source, ...others);
    };
    const weigh = avatar.weighScan;
    avatar.weighScan = function weighScan(geometry, picture) {
      if (!picture?.image?.width) throw new Error('the body came without its picture');
      stood = geometry.clone();
      const from = performance.now();
      weigh.call(this, geometry, picture);
      took = performance.now() - from;
      made = geometry;
    };
    if (!await avatar.loadModel('/assets/') || !made) throw new Error('the body did not load');

    const points = stood.getAttribute('position').count;
    const all = made.getAttribute('position').count;
    const own = stood.getIndex().array;
    const order = made.getIndex().array;
    if (all > 65535) throw new Error('more points than two bytes can count');

    const added = SHAPE.flatMap(([name, size]) => [...made.getAttribute(name).array.subarray(points * size, all * size)]);
    const weights = [];
    const first = [];
    const rest = [];
    const joint = made.getAttribute('skinIndex').array;
    const much = made.getAttribute('skinWeight').array;
    for (let v = 0; v < all; v += 1) {
      let many = 1;
      while (many < 4 && much[v * 4 + many] > 0) many += 1;
      first.push(((many - 1) << 6) | joint[v * 4]);
      for (let k = 0; k < many && many > 1; k += 1) weights.push(much[v * 4 + k]);
      for (let k = 1; k < many; k += 1) rest.push(joint[v * 4 + k]);
    }

    // The body's own triangles are all still in the order they were, less the ones the
    // cut went through, so each is looked for from where the last was found.
    const runs = [];
    const triangles = [];
    for (let t = 0, old = 0; t < order.length; t += 3) {
      let from = old;
      while (from < own.length && (own[from] !== order[t] || own[from + 1] !== order[t + 1] || own[from + 2] !== order[t + 2])) from += 3;
      const kept = Math.max(order[t], order[t + 1], order[t + 2]) < points && from < own.length;
      const last = runs.length - 2;
      if (kept) {
        if (last >= 0 && runs[last] !== NEW && (runs[last] + runs[last + 1]) * 3 === from) runs[last + 1] += 1;
        else runs.push(from / 3, 1);
        old = from + 3;
      } else {
        if (last >= 0 && runs[last] === NEW) runs[last + 1] += 1;
        else runs.push(NEW, 1);
        triangles.push(order[t], order[t + 1], order[t + 2]);
      }
    }

    const head = new Uint32Array(HEAD);
    head.set([MAGIC, VERSION, bodyPrint(scan), points, own.length, all - points, weights.length,
      runs.length / 2, triangles.length / 3, rest.length, made.userData.firstLid ?? 0]);
    const parts = [head, new Float32Array(added), new Float32Array(weights), new Uint32Array(runs),
      new Uint16Array(triangles), new Uint8Array(first), new Uint8Array(rest)];
    const file = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let at = 0;
    for (const part of parts) {
      file.set(new Uint8Array(part.buffer), at);
      at += part.byteLength;
    }

    // Worn again, and the same to the last bit.
    const worn = stood.clone();
    const from = performance.now();
    if (!wearBakedBody(worn, file.buffer, scan)) throw new Error('the file is not for the body it was made from');
    const wore = performance.now() - from;
    for (const name of [...Object.keys(made.attributes), 'index']) {
      const a = name === 'index' ? made.getIndex() : made.getAttribute(name);
      const b = name === 'index' ? worn.getIndex() : worn.getAttribute(name);
      if (a.array.constructor !== b.array.constructor || a.itemSize !== b.itemSize || a.array.length !== b.array.length
        || a.array.some((value, i) => !Object.is(value, b.array[i]))) throw new Error(`${name} did not come back the same`);
    }
    if (Object.keys(worn.attributes).length !== Object.keys(made.attributes).length
      || worn.userData.firstLid !== made.userData.firstLid) throw new Error('something was left out');

    let text = '';
    for (let i = 0; i < file.length; i += 8192) text += String.fromCharCode(...file.subarray(i, i + 8192));
    return { text: btoa(text), points, added: all - points, triangles: order.length / 3, fresh: triangles.length / 3, runs: runs.length / 2, took, wore };
  });
  const file = Buffer.from(text, 'base64');
  const was = await readFile(join(ROOT, FILE)).catch(() => null);
  const same = Boolean(was?.equals(file));
  console.log(`${said.points} points and ${said.added} more, ${said.triangles} triangles, ${said.fresh} of them new, in ${said.runs} runs`);
  console.log(`worked out in ${said.took.toFixed(0)} ms, read in ${said.wore.toFixed(1)} ms, ${(file.length / 1024).toFixed(0)} KB`);
  if (process.argv.includes('--check')) {
    console.log(same ? `${FILE} is what the code makes` : `${FILE} is ${was ? 'NOT what the code makes' : 'missing'}: run node tools/bake-body.mjs`);
    if (!same) process.exitCode = 1;
  } else {
    await writeFile(join(ROOT, FILE), file);
    console.log(same ? `${FILE} was right already` : `${FILE} written`);
  }
} finally {
  await browser.close();
  server.close();
}
