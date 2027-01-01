// What the page thread was doing, from bench.mjs --trace --unbuilt.   node trace.mjs <out folder> <machine>
import { readFileSync } from 'node:fs'; import { join } from 'node:path';
const [dir, m] = process.argv.slice(2); const rep = JSON.parse(readFileSync(join(dir, `${m}.json`))); const ev = JSON.parse(readFileSync(join(dir, `${m}-trace.json`))).traceEvents;
const sync = ev.find((e) => e.name === 'bench-sync'); const key = (e) => `${e.pid}:${e.tid}`; const main = key(sync); const off = sync.ts / 1000 - (sync.args?.data?.startTime ?? sync.args?.startTime);
// The profile: samples with the page's own time.
const profs = new Map(); const nodes = new Map(); const S = [];
for (const e of ev) if (e.name === 'Profile' && key(e) === main) profs.set(`${e.pid}:${e.id}`, { t: e.args.data.startTime });
for (const e of ev.filter((x) => x.name === 'ProfileChunk').sort((a, b) => a.ts - b.ts)) { const id = `${e.pid}:${e.id}`; const P = profs.get(id); if (!P) continue; const d = e.args.data; for (const n of d.cpuProfile?.nodes ?? []) nodes.set(`${id}/${n.id}`, { ...n, up: n.parent ? `${id}/${n.parent}` : null }); (d.cpuProfile?.samples ?? []).forEach((s, i) => { P.t += d.timeDeltas[i]; S.push([P.t / 1000 - off, `${id}/${s}`]); }); }
S.sort((a, b) => a[0] - b[0]);
const name = (n) => { const c = n.callFrame; const f = (c.url ?? '').replace(/^https?:\/\/[^/]+\//, '').replace(/\?.*/, ''); return `${c.functionName || '(anon)'}${f ? ` ${f}:${(c.lineNumber ?? 0) + 1}` : ''}`; };
// A native call is told with the function of the game that made it.
const label = (k) => { let n = nodes.get(k); if (!n) return '(gone)'; const own = name(n); if (n.callFrame.url || /^\(/.test(own)) return own; for (let u = n.up; u; u = n.up) { n = nodes.get(u); if (!n) break; if (n.callFrame.url) return `${own} < ${name(n)}`; } return own; };
const lo = (t) => { let a = 0, b = S.length; while (a < b) { const c = (a + b) >> 1; if (S[c][0] < t) a = c + 1; else b = c; } return a; };
const within = (from, to) => { const o = {}; for (let i = lo(from); i < S.length && S[i][0] < to; i++) { const l = label(S[i][1]); const d = Math.min(S[i + 1]?.[0] ?? to, to) - S[i][0]; o[l] = (o[l] ?? 0) + d; } return o; };
const top = (o, n) => Object.entries(o).filter(([k]) => !/^\((idle|root)\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${v.toFixed(0)} ${k}`).join(' | ');
const A = rep.scenes.arrive; const first = (A.from ?? 0) + rep.firstFrame; const ground = A.firstGroundS * 1000; const until = first + 20000;
console.log(`## ${m}: first frame ${(first / 1000).toFixed(1)} s after the page opened, first ground drawn ${A.firstGroundS} s; samples ${S.length}`);
console.log('console:', rep.said?.length ? rep.said.join('\n         ') : 'nothing', '| page errors:', rep.errors.length ? rep.errors.join(' ; ') : 'none');
const gc = ev.filter((e) => key(e) === main && /^(MinorGC|MajorGC|V8\.GC(Scavenger|Finalize|IncrementalMarking)?)$/.test(e.name) && e.dur).map((e) => [e.ts / 1000 - off, e.dur / 1000]);
const all = ev.filter((e) => e.ph === 'X' && key(e) === main && /RunTask$/.test(e.name)).map((e) => [e.ts / 1000 - off, e.dur / 1000]).sort((a, b) => b[1] - a[1]);
const tasks = []; for (const t of all) { if (t[0] < 0 || t[0] > until) continue; if (tasks.some((x) => t[0] < x[0] + x[1] && t[0] + t[1] > x[0])) continue; tasks.push(t); if (tasks.length === 10) break; }
console.log(`\nten longest tasks, page open to ${(until / 1000).toFixed(1)} s`); for (const [t, d] of tasks) console.log(`${d.toFixed(0).padStart(6)} ms at ${(t / 1000).toFixed(2)} s: ${top(within(t, t + d), 7)}`);
const every = []; for (const t of all) { if (t[0] < 0 || t[1] < 50) continue; if (!every.some((x) => t[0] < x[0] + x[1] && t[0] + t[1] > x[0])) every.push(t); } every.sort((a, b) => a[0] - b[0]);
const sceneAt = (t) => Object.entries(rep.scenes).filter(([, v]) => v.from <= t).at(-1)?.[0] ?? 'start';
console.log(`\nEVERY task over 50 ms: ${every.length}, together ${every.reduce((a, b) => a + b[1], 0).toFixed(0)} ms`); for (const [t, d] of every.slice(0, 90)) console.log(`${d.toFixed(0).padStart(6)} ms at ${(t / 1000).toFixed(2)} s ${sceneAt(t)}: ${top(within(t, t + d), 4)}`);
console.log('helper on the page:', JSON.stringify(Object.values(rep.scenes).map((v) => v.helper)));
const KINDS = { 'shaders': /^(onFirstUse|getProgram|acquireProgram|WebGLProgram|WebGLUniforms|getProgramParameter|getProgramInfoLog|getShaderInfoLog|getShaderParameter|linkProgram|compileShader|useProgram|getUniformLocation|getActiveUniform|getActiveAttrib|getAttribLocation)\b/, 'texture uploads': /^(texSubImage2D|texImage2D|texStorage2D|generateMipmap|compressedTex\w+|texSubImage3D|texImage3D)\b/, 'draw calls': /^(drawElements|drawArrays|drawElementsInstanced|drawArraysInstanced)\b/, 'buffer uploads': /^(bufferData|bufferSubData)\b/, 'garbage': /^\(garbage collector\)/, 'reading back': /^(readPixels|getImageData|getQueryParameter|finish|flush|clientWaitSync)\b/ };
const arr = within(0, until); for (const [k, re] of Object.entries(KINDS)) { const o = Object.fromEntries(Object.entries(arr).filter(([n]) => re.test(n))); const sum = Object.values(o).reduce((a, b) => a + b, 0); console.log(`${k.padEnd(16)} ${sum.toFixed(0)} ms: ${top(o, 6)}`); }
console.log('arrival, heaviest of all:', top(arr, 25).split(' | ').join('\n    '));
if (rep.slow) { console.log('\nsingle calls over 4 ms (when s, ms, call, what):'); for (const x of rep.slow.slice(0, 70)) console.log(`  ${(x[0] / 1000).toFixed(2)}  ${x[1]}  ${x[2]}  ${x[3]}`); const by = {}; for (const x of rep.slow.filter((y) => y[0] < until)) by[x[2]] = (by[x[2]] ?? 0) + x[1]; console.log('  in all until then:', JSON.stringify(by)); }
// Frames over 50 ms after the first 20 s.
const F = []; for (const [sc, v] of Object.entries(rep.scenes)) v.frameList.forEach((f, i) => { const next = v.frameList[i + 1]; if (next) F.push({ sc, t: v.from + f[0], cpu: f[1], gap: next[0] - f[0] }); });
const late = F.filter((f) => f.t > until); const long = late.filter((f) => f.gap > 50); const own = long.filter((f) => f.cpu > 50).sort((a, b) => b.cpu - a.cpu); const gaps = long.filter((f) => f.cpu <= 50).sort((a, b) => b.gap - a.gap);
console.log(`\nafter that: ${late.length} frames, ${long.length} over 50 ms, in ${own.length} of them the page itself took over 50 ms`);
for (const f of own.slice(0, 14)) console.log(`  ${f.sc} at ${(f.t / 1000).toFixed(1)} s, page ${f.cpu} ms of ${f.gap}: ${top(within(f.t, f.t + Math.max(f.cpu, f.gap)), 5)}`);
for (const f of gaps.slice(0, 6)) console.log(`  (page only ${f.cpu} ms) ${f.sc} at ${(f.t / 1000).toFixed(1)} s, ${f.gap} ms: ${top(within(f.t, f.t + f.gap), 4)}`);
const sum = {}; for (const f of own) for (const [k, v] of Object.entries(within(f.t, f.t + f.cpu))) sum[k] = (sum[k] ?? 0) + v; if (own.length) console.log('  together:', top(sum, 15).split(' | ').join('\n    '));
console.log('garbage collections over 10 ms:', gc.filter((g) => g[1] > 10).length, 'longest', Math.max(0, ...gc.map((g) => g[1])).toFixed(0), 'ms');
