// The engine's checks against bad cards, on real WGSL: variants of web/engine/gpu.js built in the page from its own
// source, each a card that computes wrong results in one place (named faults: a thread that hashes nothing beside its
// centre, a wrong SHA round, a stuck prefix product, a step-dependent skip, data-dependent hashes on every thread, a
// lane that writes no hit or a wrong one, a high lane, one offset never checked on every lane, also at the
// production K of 128), and one mutant per line of check(), step() and verify() (the line left out, its first
// comparison turned round, its first constant one more). Each searches a range with keys planted (the named faults:
// also where they strike), the sentinels as in production: one in every lane of every walk. It must be caught (the
// compiler, the self-test, or the search ending with gpu-wrong) or lose no key: a search that ends as if sound with a
// key missed fails the test. Without the checks the same variant shows what it would lose. A lane that writes no hit
// must be caught in the first search. Faults rare inside one lane (some steps, some offsets of one thread) are the
// accepted residual: a lane's one sentinel a walk meets them with odds of their share of the lane's keys; their
// outcome is shown with the walks it took to meet them, a miss not counted as a failure.
// Math.random is seeded (SEED, default 1) per variant, so a run repeats (the GPU's timing aside).
// Usage: node faults.js (SwiftShader in headless Chromium; GPU=1: the real card; CHROME=<path>; ONLY=<regexp>;
// SEED=<n>; PORT: a fixed port for its page server). Several minutes on SwiftShader. It fails at once with no adapter
// (or GPU=1 on SwiftShader), and unless the engine unchanged searches soundly first: else every variant would read as
// caught.
'use strict';
const path = require('path');
const { launch, serve, sleep, WEBGPU_SWIFTSHADER, WEBGPU_CARD } = require('./browser.js');

const WEB = path.join(__dirname, '..', 'web');
let failed = 0, passed = 0;
function ok(c, what) { if (c) { passed++; console.log('  ok   ' + what); } else { failed++; console.log('  FAIL ' + what); } }

// the variants: [name, [[text, replacement], ...]] applied to gpu.js's source (each text must occur once)
const CALL = '        check(hash160(hx, hy), t, s, off);';
const HIT = '      let k = atomicAdd(&outb[0], 1u); let o = 1u + (k & ${RING - 1}u) * 4u;\n      atomicStore(&outb[o], t); atomicStore(&outb[o + 1u], prm.step_base + s); atomicStore(&outb[o + 2u], off); atomicStore(&outb[o + 3u], i);';
const HDEF = '// the table: entry i is x, y and -y';
const PUT = "  ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (w) { return 'pre[b + ' + w + 'u * n] = v[' + 2 * w + '] | (v[' + (2 * w + 1) + '] << 14u);'; }).join(' ')}\n}";
const hz = (cond) => [[HDEF, 'fn hz(h: array<u32, 5>) -> array<u32, 5> { if (' + cond + ') { return array<u32, 5>(h[0] ^ 1u, h[1], h[2], h[3], h[4]); } return h; }\n' + HDEF], [CALL, '        check(hz(hash160(hx, hy)), t, s, off);']];
// planted where a fault strikes: [thread (null: any), step (null: any), offsets ('side', 'any', 'k3', or a number d:
// the offset K + d)]; the class: 'rare' (rare inside one lane: the accepted residual, its walks to detection measured),
// 'first' (must end with gpu-wrong in the first search); T: the card's threads (default 256), or { K, T, segMax,
// chunks }: the engine's K (default 4), a thread's segment at most segMax keys (default 45), the range that many
// chunks (default 90 keys a thread)
const NAMED = [
  ['thread 5 hashes none of its side points', [[CALL, '        if (t != 5u || i == K) { check(hash160(hx, hy), t, s, off); }']], [5, null, 'side'], 'first'],
  ['thread 7: SHA-256 round 37 wrong', [
    ["var w = [], i, c = 'fn sha256_33(m: array<u32, 9>) -> array<u32, 8> {\\n';", "var w = [], i, c = 'fn sha256_33(m: array<u32, 9>, bad: bool) -> array<u32, 8> {\\n';"],
    ["      c += '  t1 = h + bsig1(e) + ((e & f) ^ (~e & g)) + ' + kw + '; t2", "      c += '  t1 = h + bsig1(e) + ((e & f) ^ (~e & g)) + ' + kw + (i === 37 ? ' + select(0u, 1u, bad)' : '') + '; t2"],
    ['fn hash160(x: Fe, y: Fe) -> array<u32, 5> {', 'fn hash160(x: Fe, y: Fe, bad: bool) -> array<u32, 5> {'],
    ['(x0 << 24u) | 0x800000u));', '(x0 << 24u) | 0x800000u), bad);'],
    [CALL, '        check(hash160(hx, hy, t == 7u), t, s, off);']], [7, null, 'any'], 'first'],
  ['thread 11: prefix product 2 stuck (keys at K ± 3: 2 of a step\'s 9)', [[PUT, PUT.slice(0, -2) + '\n  if (t == 11u && i == 2u) { pre[b] = pre[b] ^ 16u; }\n}']], [11, null, 'k3'], 'rare'],
  ['thread 5 skips side points on steps = 1 mod 4', [[CALL, '        if (t != 5u || i == K || ((prm.step_base + s) % 4u) != 1u) { check(hash160(hx, hy), t, s, off); }']], [5, 1, 'side'], 'rare'],
  ['lane 250 (of 256) writes no hit in the search kernel', [[HIT, '      if (t != 250u || prm.step_base == 4294967295u) {\n' + HIT + ' }']], [250, null, 'any'], 'first'],
  // (2048 threads, the smallest shape of the ladder: a walk's sentinels are one per lane)
  ['every thread: hashes with (word 2 & 0xff) = 0x5a wrong (1 key in 256)', hz('(h[2] & 0xffu) == 0x5au'), 'data', 'first', 2048],
  ['lane 77 writes no hit (step and probe)', [[HIT, '      if (t != 77u) {\n' + HIT + ' }']], [77, null, 'any'], 'first'],
  ['lane 77 writes no hit (the step kernel only)', [[HIT, '      if (t != 77u || prm.step_base == 4294967295u) {\n' + HIT + ' }']], [77, null, 'any'], 'first'],
  ['lane 21 writes a wrong offset in its hits', [[HIT, HIT.replace('atomicStore(&outb[o + 2u], off);', 'atomicStore(&outb[o + 2u], select(off, off ^ 1u, t == 21u));')]], [21, null, 'any'], 'first'],
  // One offset of the block never checked, on every lane: a lane's sentinels of a walk come at one random offset per
  // step and per 16 lanes (gpu.js plant()), so a walk meets it with odds 1 - (1 - 1/(2K+1))^(lanes/16 + steps). At K
  // 128 with one offset per step only, a walk of one step would meet it once in 257 walks: here 1792 threads (under the
  // table's band: one step gives every lane its sentinel) and 24 walks, ~2700 offsets, against 24 with one per step
  ['every lane: offset K+3 never checked (K 4)', [[CALL, '        if (off != K + 3u) { check(hash160(hx, hy), t, s, off); }']], [null, null, 3], 'first', { chunks: 6 }],
  ['every lane: offset K+37 never checked (K 128, as in production)', [[CALL, '        if (off != K + 37u) { check(hash160(hx, hy), t, s, off); }']], [null, null, 37], 'first', { K: 128, T: 1792, segMax: 257, chunks: 24 }],
];

const LIB = `
window.F = {
  src: null,
  // Math.random from a seed (mulberry32): the planted keys, the sentinels' places
  seed(n) { let a = n >>> 0; Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; },
  async load() { F.src = await (await fetch('/engine/gpu.js')).text(); },
  // an engine from source text: { G: its BBGpu } or { why }
  make(s) {
    const root = { BBSecp: window.BBSecp, navigator: navigator };
    try { new Function('self', s)(root); } catch (e) { return { why: 'source: ' + e.message }; }
    return { G: root.BBGpu };
  },
  // an engine from patched source: null and why if a patch does not apply
  build(pairs) {
    let s = F.src;
    for (const [a, b] of pairs) { if (s.split(a).length !== 2) return { why: 'patch does not apply: ' + a.slice(0, 50) }; s = s.replace(a, () => b); }
    return F.make(s);
  },
  // the lines of a WGSL function in the template, from its header to the line that is just "}": [index, text]
  lines(header) {
    const ls = F.src.split('\\n'), i = ls.findIndex((l) => l.startsWith(header)), out = [];
    for (let j = i + 1; j < ls.length && ls[j] !== '}'; j++) if (ls[j].trim() && !/^\\s*\\/\\//.test(ls[j]) && ls[j].trim() !== '}') out.push([j, ls[j]]);
    return out;
  },
  // the mutants of a line: left out, its first comparison turned round, its first u32 constant one more
  mutants(text) {
    const r = [['left out', '']], flip = { '==': '!=', '!=': '==', '<=': '>', '>=': '<', '<': '>=', '>': '<=' };
    const m = /==|!=|<=|>=|(?<![<-])<(?![<=])|(?<![>-])>(?![>=])/.exec(text.replace(/->/g, '  '));
    if (m) r.push(['"' + m[0] + '" turned to "' + flip[m[0]] + '"', text.slice(0, m.index) + flip[m[0]] + text.slice(m.index + m[0].length)]);
    const c = /\\b(\\d+)u\\b/.exec(text);
    if (c) r.push(['"' + c[0] + '" one more', text.slice(0, c.index) + (Number(c[1]) + 1) + 'u' + text.slice(c.index + c[0].length)]);
    return r;
  },
  // an engine with source line idx replaced
  buildLine(idx, text) {
    const ls = F.src.split('\\n'); ls[idx] = text;
    return F.make(ls.join('\\n'));
  },
  // keys planted in [from, from + M): 200 spread over the range, the rest where the fault strikes (seg: the engine's)
  plant(e, from, M, where, segMax) {
    const S = BBSecp, keys = [], seen = new Set(), add = (k) => { if (k >= from && k < from + BigInt(M) && !seen.has(k)) { seen.add(k); keys.push(k); } };
    const seg = e.seg(from, from + BigInt(M) - 1n, segMax), B = BigInt(e.B), K = e.K, steps = Number(seg / B), chunk = seg * BigInt(e.npts);
    for (let i = 0; keys.length < 200; i++) add(from + BigInt(Math.floor((i + 0.5) * M / 200)));
    if (where === 'data') {
      let p = S.mulG(from);
      for (let k = from; keys.length < 255 && k < from + BigInt(M); k++, p = S.addAffine(p, [S.GX, S.GY])) if ((S.hash160Words(p[0], p[1])[2] & 0xff) === 0x5a) add(k);
    } else if (where) {
      const [t, st, kind] = where;
      for (let g = 0; keys.length < 255 && g < 4000; g++) {
        const c = BigInt(Math.floor(Math.random() * Number(BigInt(M) / chunk))), s = st == null ? Math.floor(Math.random() * steps) : st + 4 * Math.floor(Math.random() * Math.floor(steps / 4));
        let off = Math.floor(Math.random() * (2 * K + 1));
        if (kind === 'side' && off === K) continue;
        if (kind === 'k3') off = Math.random() < 0.5 ? K - 3 : K + 3;
        if (typeof kind === 'number') off = K + kind;
        add(from + c * chunk + BigInt(t == null ? Math.floor(Math.random() * e.npts) : t) * seg + BigInt(s) * B + BigInt(off));
      }
    }
    while (keys.length < 255) add(from + BigInt(Math.floor(Math.random() * M)));
    return keys;
  },
  // one search: { err, missing, wrong }
  async search(e, from, M, keys, opts) {
    const S = BBSecp, got = new Set(), list = [S.hash160OfKey(from - 1n)].concat(keys.map((k) => S.hash160OfKey(k)));
    let err = null, wrong = 0;
    const h = e.search(from, from + BigInt(M) - 1n, list, null, Object.assign({ segMax: F.segMax, onHit: (k, i) => { if (i < 1 || keys[i - 1] !== k) wrong++; else got.add(k); } }, opts || {}));
    try { await h.done; } catch (x) { err = x; }
    return { err: err ? (err.code || 'error') + ': ' + err.message : null, hard: !!(err && err.code === 'gpu-wrong'), missing: keys.filter((k) => !got.has(k)).length, wrong };
  },
  // a variant: built, created, self-tested, searched without the checks and with them. o.rare: when that search ends
  // as if sound, more searches (other ranges) until one ends with gpu-wrong, at most 60: the walks it took (a walk
  // ends with the probe)
  async run(pairs, where, n, line, o) {
    o = o || {};
    F.seed(o.seed);
    const b = line ? F.buildLine(line[0], line[1]) : F.build(pairs);
    if (!b.G) return { outcome: 'not built', why: b.why };
    let e;
    try { e = await b.G.create({ K: o.K || 4, threads: o.T || 256, nonce: 'faults-' + n + '-' + Math.random() }); } catch (x) { return { outcome: 'caught', by: 'compiler', why: String(x.message).slice(0, 100) }; }
    F.segMax = o.segMax || 45;
    try {
      try { await e.selftest(); } catch (x) { return { outcome: 'caught', by: 'self-test', why: String(x.message).slice(0, 100) }; }
      const from = (1n << 40n) + 12345n, M = o.chunks ? o.chunks * Number(e.seg(from, from + (1n << 50n), F.segMax)) * e.npts : 90 * e.npts, keys = F.plant(e, from, M, where, F.segMax);
      const off = await F.search(e, from, M, keys, { chain: false });
      let walks = 0;
      const probe = e.probe.bind(e);
      e.probe = function () { walks++; return probe(); };
      const on = await F.search(e, from, M, keys);
      // a search that ends with an error reports nothing: only one that ends as if sound can lose a key
      const r = { outcome: on.err ? 'caught' : on.missing || on.wrong ? 'SILENT' : 'no key lost', by: on.hard ? 'the search (gpu-wrong)' : on.err ? 'an error' : '', lostWithout: off.missing, wrongWithout: off.wrong, missing: on.missing, why: on.err ? on.err.slice(0, 140) : '' };
      if (o.rare) {
        let met = on.hard;
        for (let k = 1; k <= 60 && !met; k++) met = (await F.search(e, from + BigInt(k * M), M, [])).hard;
        r.walks = met ? walks : -walks;
      }
      return r;
    } finally { e.device.destroy(); }
  },
};`;

(async () => {
  const srv = await serve(WEB, Number(process.env.PORT || 0));
  const b = await launch({ flags: process.env.GPU ? WEBGPU_CARD : WEBGPU_SWIFTSHADER });
  const page = await b.page();
  const ev = (expr) => page.eval('(async () => {' + expr + '})()', 600000);
  const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null, tally = {};
  const t00 = Date.now();
  try {
    await page.go(`http://127.0.0.1:${srv.address().port}/`);
    await sleep(800);
    const info = await ev(`for (const s of ['/engine/secp.js', '/engine/gpu.js']) await new Promise((ok, no) => { const e = document.createElement('script'); e.src = s; e.onload = ok; e.onerror = no; document.head.appendChild(e); });` + LIB + `
      await F.load(); const a = await navigator.gpu.requestAdapter(); return a ? a.info.vendor + ' ' + a.info.architecture : 'no adapter';`);
    console.log('adapter: ' + info);
    // with no adapter every variant would fail to be created and read as caught by the compiler: no test at all
    if (info === 'no adapter') throw new Error('no WebGPU adapter in this browser: nothing is tested (GPU=1 needs a card it can use; check the browser\'s flags)');
    if (process.env.GPU && /swiftshader/i.test(info)) throw new Error('GPU=1, yet the adapter is SwiftShader: the card is not tested');
    // cls 'rare': a miss is accepted (shown with the walks to its detection); 'first': it must be gpu-wrong at once
    const verdict = (name, r, cls) => {
      const rare = cls === 'rare', walks = r.walks == null ? '' : r.walks > 0 ? `; met after ${r.walks} walk${r.walks === 1 ? '' : 's'} (two checks failed in a row there)` : `; not met in ${-r.walks} walks`;
      const line = `${name}: ${r.outcome}${rare && r.outcome === 'SILENT' ? ' (accepted: rare inside one lane)' : ''}${r.by ? ' by ' + r.by : ''}${r.lostWithout != null ? ` (without the checks ${r.lostWithout} of 255 missed${r.wrongWithout ? ', ' + r.wrongWithout + ' wrong' : ''})` : ''}${walks}${r.why ? ' | ' + r.why : ''}`;
      ok(cls === 'first' ? r.outcome === 'caught' : r.outcome === 'caught' || r.outcome === 'no key lost' || r.outcome === 'not built' || rare, line);
      const kk = rare && r.outcome === 'SILENT' ? 'SILENT (accepted, rare inside one lane)' : r.outcome;
      tally[kk] = (tally[kk] || 0) + 1;
    };
    // the engine as it is, first: built, self-tested and every planted key found (else a variant's "caught" means nothing)
    const clean = await ev(`return await F.run([], null, 'clean', null, { seed: 1 });`);
    ok(clean.outcome === 'no key lost' && !clean.missing && !clean.lostWithout, 'the engine unchanged: ' + clean.outcome + (clean.by ? ' by ' + clean.by : '') + (clean.why ? ' | ' + clean.why : ''));
    if (clean.outcome !== 'no key lost') throw new Error('the unchanged engine does not search soundly here: the variants would test nothing');
    const SEED = Number(process.env.SEED || 1), seedOf = (name) => { let h = SEED * 2654435761 >>> 0; for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0; return h; };
    console.log('named faults (seed ' + SEED + ')');
    for (let i = 0; i < NAMED.length; i++) {
      const [name, pairs, where, cls, T] = NAMED[i], shape = typeof T === 'object' ? T : { T: T };
      if (only && !only.test(name)) continue;
      const o = Object.assign({ seed: seedOf(name), rare: cls === 'rare' }, shape);
      verdict(name, await ev(`return await F.run(${JSON.stringify(pairs)}, ${JSON.stringify(where)}, 'n${i}', null, ${JSON.stringify(o)});`), cls);
    }
    for (const [fn, header] of [['check()', 'fn check('], ['step()', 'fn step('], ['verify()', 'fn verify(']]) {
      console.log('each line of ' + fn + ' left out');
      const lines = await ev(`return F.lines(${JSON.stringify(header)});`);
      for (let j = 0; j < lines.length; j++) {
        const ms = await ev(`return F.mutants(${JSON.stringify(lines[j][1])});`);
        for (let m = 0; m < ms.length; m++) {
          const name = fn + ' line ' + (j + 1) + ' «' + lines[j][1].trim().slice(0, 60) + '» ' + ms[m][0];
          if (only && !only.test(name)) continue;
          verdict(name, await ev(`return await F.run(null, null, 'm${fn[0]}${j}-${m}', [${lines[j][0]}, ${JSON.stringify(ms[m][1])}], ${JSON.stringify({ seed: seedOf(name) })});`));
        }
      }
    }
  } catch (err) {
    failed++; console.log('  FAIL ' + (err && err.message || err));
  } finally {
    srv.close();
    await b.close();
  }
  console.log('\noutcomes: ' + JSON.stringify(tally));
  console.log(`${passed} passed, ${failed} failed, ${Math.round((Date.now() - t00) / 1000)} s`);
  process.exit(failed ? 1 : 0);
})();
