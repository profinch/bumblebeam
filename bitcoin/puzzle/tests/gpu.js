// The real GPU engine (web/engine/gpu.js) in headless Chromium with WebGPU on SwiftShader (slow but exact): planted
// keys found, resume from pos, a pos of another shape restarts its chunk, stop-then-start, a throwing callback, the
// equal-point edge ranges, reshape/tune. Usage: node gpu.js (CHROME=<path> picks the binary, else Playwright's
// Chromium or a Mac's Chrome). About two minutes.
'use strict';
const path = require('path');
const { launch, serve, sleep, WEBGPU_SWIFTSHADER } = require('./browser.js');

const WEB = path.join(__dirname, '..', 'web');

let failed = 0, passed = 0;
function ok(c, what) { if (c) { passed++; console.log('  ok   ' + what); } else { failed++; console.log('  FAIL ' + what); } }

const LIB = `
window.T = {
  S: null,
  async engine(K, threads) {
    const e = await BBGpu.create({ K, threads, nonce: 'test-' + K + '-' + threads });
    await e.selftest();
    return e;
  },
  // key at thread t, offset o into its segment
  at(e, from, to, t, o) { return from + BigInt(t) * e.seg(from, to) + BigInt(o); },
  // search [from, to] for these keys (side targets; the main one is a key the walk does not reach: from - 1, or
  // opts.main): the keys found, the last pos, and how it ended. stopAt: stop once that share of the range is checked
  async run(e, from, to, keys, opts) {
    opts = opts || {};
    const S = BBSecp, got = [], list = [S.hash160OfKey(opts.main || from - 1n)].concat(keys.map((k) => S.hash160OfKey(k)));
    let pos = null, last = null;
    const h = e.search(from, to, list, (x) => { pos = x.pos; last = x; if (opts.stopAt && Number(x.checked) >= opts.stopAt * Number(x.total)) h.stop(); }, Object.assign({ resume: opts.resume || null, onHit: (k, i) => { if (i > 0) got.push(k); } }, opts.engine || {}));
    if (opts.handle) opts.handle(h);
    const r = await h.done;
    return { r, got, pos, checked: last && last.checked, total: last && last.total };
  },
};`;

(async () => {
  const srv = await serve(WEB, Number(process.env.PORT || 0));
  const b = await launch({ flags: WEBGPU_SWIFTSHADER });
  const page = await b.page();
  const ev = (expr) => page.eval('(async () => {' + expr + '})()', 600000);
  const done = async () => { srv.close(); await b.close(); };
  try {
    await page.go(`http://127.0.0.1:${srv.address().port}/`);
    await sleep(800);
    await ev(`for (const s of ['/engine/secp.js', '/engine/gpu.js']) await new Promise((ok, no) => { const e = document.createElement('script'); e.src = s; e.onload = ok; e.onerror = no; document.head.appendChild(e); });` + LIB + 'return !!navigator.gpu;');

    console.log('planted keys, the whole range');
    let r = await ev(`const e = window.A = await T.engine(24, 1024), from = 1n << 40n, to = from + (1n << 21n) - 1n;
      const keys = [from, from + 1n, to, to - 49n, T.at(e, from, to, 0, 24), T.at(e, from, to, 513, 0), T.at(e, from, to, Number((to - from) / e.seg(from, to)), 1), (from + to) / 2n]; // the last thread that starts in range
      const x = await T.run(e, from, to, keys);
      return { ended: x.r === null, all: keys.every((k) => x.got.includes(k)), n: x.got.length, of: keys.length, checked: String(x.checked), total: String(x.total) };`);
    ok(r.ended && r.all && r.n === r.of, `every planted key found (${r.n} of ${r.of}: the range's ends, the segments' edges, the middle), the range ends with no main key`);
    ok(r.checked === r.total, 'the progress ends at the whole range (' + r.total + ' keys)');

    console.log('a lighter load (opts.load): the card rests between dispatches, every planted key still found');
    // the full speed set from a run at full (a window of LOAD_WIN at full would teach it too); Quiet starts at half the
    // time at work, so the same range takes about twice as long, and nothing is skipped
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 26n), to = from + (1n << 21n) - 1n;
      const keys = [from + 3n, T.at(e, from, to, 100, 5), (from + to) / 2n, to - 7n];
      let t = performance.now(); const a = await T.run(e, from, to, keys); const full = performance.now() - t;
      e.fullRate = Number(to - from + 1n) / (full / 1000);
      const f2 = from + (1n << 22n), t2 = f2 + (1n << 21n) - 1n, keys2 = [f2 + 3n, T.at(e, f2, t2, 100, 5), (f2 + t2) / 2n, t2 - 7n];
      t = performance.now(); const b = await T.run(e, f2, t2, keys2, { engine: { load: () => 0.25 } }); const lite = performance.now() - t;
      return { allA: keys.every((k) => a.got.includes(k)), allB: keys2.every((k) => b.got.includes(k)), endedB: b.r === null && b.checked === b.total, full: Math.round(full), lite: Math.round(lite) };`);
    ok(r.allA && r.allB && r.endedB, 'every planted key found at full and at Quiet, the whole range walked at Quiet');
    ok(r.lite > 1.5 * r.full, 'Quiet took longer: ' + r.lite + ' ms against ' + r.full + ' ms at full');

    console.log('32 targets in one range: the hit list holds them all');
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 22n), to = from + (1n << 21n) - 1n;
      const keys = []; for (let i = 0; i < 31; i++) keys.push(from + BigInt(i) * 66000n + 7n);
      const x = await T.run(e, from, to, keys);
      return { all: keys.every((k) => x.got.includes(k)), n: x.got.length };`);
    ok(r.all && r.n === 31, `31 side keys and the main target, all in one chunk: ${r.n} of 31 found`);

    console.log('stop and continue on the same engine');
    // four chunks (a small segMax): a stop gives up the walk it is in, so the pos is the end of the last walk that
    // passed its checks, here at least the chunks before the one stopped in
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 23n), to = from + (1n << 21n) - 1n, engine = { segMax: 512 }, chunk = e.seg(from, to, 512) * BigInt(e.npts);
      const early = from + 5000n, mid = from + chunk + 77n, late = to - 1000n, keys = [early, mid, late];
      const a = await T.run(e, from, to, keys, { stopAt: 0.6, engine });
      const b = await T.run(e, from, to, keys, { resume: a.pos, engine });
      const at = BigInt(a.pos.chunk) + BigInt(a.pos.done) * BigInt(e.B) * BigInt(e.npts);
      return { stopped: a.r === null && Number(a.checked) < Number(a.total), shape: a.pos.shape, firstEarly: a.got.includes(early) && a.got.includes(mid), firstLate: a.got.includes(late), againEarly: b.got.includes(early) || b.got.includes(mid), late: b.got.includes(late),
        startedAt: String(b.checked), chunks: Number(BigInt(a.pos.chunk) / chunk), notPast: at <= BigInt(a.checked), posDone: a.pos.done };`);
    ok(r.stopped && r.firstEarly && !r.firstLate, 'stopped at about 60%: the keys of the first two chunks found, the last chunk\'s not yet');
    ok(r.late && !r.againEarly && r.chunks >= 2 && r.notPast, 'continued from the pos: the late key found, the early ones not searched twice (pos ' + r.shape + ': chunk ' + r.chunks + ', step ' + r.posDone + ', never past what was walked)');
    ok(BigInt(r.startedAt) > 0n, 'the continued search counts the keys searched before it (it did not start over)');

    console.log('the chain check: faults that lose keys are found and walked again');
    // a key at every step of one thread; the faults are those of the engine's test hooks: a dispatch that never ran
    // (all threads' steps of it lost), and thread 0's centre damaged in the card's memory (its later steps lost)
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 25n), to = from + (1n << 21n) - 1n, seg = e.seg(from, to), B = BigInt(e.B);
      const line = (t) => { const l = []; for (let s = 0n; s * B + 3n < seg; s++) l.push(T.at(e, from, to, t, Number(s * B + 3n))); return l; };
      const k7 = line(7), k0 = line(0), all = (x, ks) => ks.filter((k) => x.got.includes(k)).length;
      let repairs = 0;
      const dropOff = await T.run(e, from, to, k7, { engine: { chain: false, fault: { dropAt: 1 } } });
      const dropOn = await T.run(e, from, to, k7, { engine: { fault: { dropAt: 1 }, onRepair: () => repairs++ } });
      const badOff = await T.run(e, from, to, k0, { engine: { chain: false, fault: { corruptAt: 1, thread: 0 } } });
      const badOn = await T.run(e, from, to, k0, { engine: { fault: { corruptAt: 1, thread: 0 }, onRepair: () => repairs++ } });
      return { n: k7.length, dropOff: all(dropOff, k7), dropOn: all(dropOn, k7), n0: k0.length, badOff: all(badOff, k0), badOn: all(badOn, k0), repairs };`);
    ok(r.dropOff < r.n && r.dropOn === r.n, `a dispatch that never ran: ${r.dropOff} of ${r.n} keys without the check, ${r.dropOn} with it`);
    ok(r.badOff < r.n0 && r.badOn === r.n0 && r.repairs >= 2, `a damaged centre: ${r.badOff} of ${r.n0} keys without the check, ${r.badOn} with it (${r.repairs} repairs)`);

    console.log('a pos from an engine of another shape');
    r = await ev(`const a = window.A, b = await T.engine(32, 512), from = (1n << 40n) + (1n << 24n), to = from + (1n << 21n) - 1n;
      const keys = [T.at(a, from, to, 3, 5), T.at(a, from, to, 600, 100), T.at(b, from, to, 3, 5), T.at(b, from, to, 300, Number(b.seg(from, to)) - 3), to];
      const x = await T.run(a, from, to, keys, { stopAt: 0.5 });
      const y = await T.run(b, from, to, keys, { resume: x.pos });
      const all = keys.filter((k) => x.got.includes(k) || y.got.includes(k));
      // and the other way round
      const x2 = await T.run(b, from, to, keys, { stopAt: 0.5 });
      const y2 = await T.run(a, from, to, keys, { resume: x2.pos });
      const all2 = keys.filter((k) => x2.got.includes(k) || y2.got.includes(k));
      return { n: all.length, n2: all2.length, of: keys.length, restarted: y.got.length === keys.length && y2.got.length === keys.length };`);
    ok(r.n === r.of && r.n2 === r.of, `K24/1024 → K32/512 and back: ${r.n} and ${r.n2} of ${r.of} planted keys found (the old engine left holes here)`);
    ok(r.restarted, 'the other shape searched its chunk again from the start');

    console.log('several chunks (a small segMax): keys at their edges');
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 28n), to = from + (1n << 22n) - 1n, segMax = 512;
      const S = BBSecp, B = BigInt(e.B), seg = e.seg(from, to, segMax), chunk = seg * BigInt(e.npts);
      const keys = [from, from + chunk - 1n, from + chunk, from + 3n * chunk + 5n, to];
      const list = [S.hash160OfKey(from - 1n)].concat(keys.map((k) => S.hash160OfKey(k))), got = [];
      const h = e.search(from, to, list, null, { segMax, onHit: (k, i) => { if (i > 0) got.push(k); } });
      const res = await h.done;
      return { chunks: Number((to - from + 1n + chunk - 1n) / chunk), n: got.length, all: keys.every((k) => got.includes(k)), once: new Set(got.map(String)).size === got.length, res: res === null };`);
    ok(r.chunks >= 4 && r.all && r.once && r.res, `${r.chunks} chunks: every key at a chunk's edge found once (${r.n} of 5)`);

    console.log('the main target past the range\'s end (the last steps walk past it)');
    // the segments are whole steps, so the last threads walk keys past 'to': a main target's key there is the find,
    // told to onHit and resolved; a check key's there is not reported; the range's own keys and progress as before
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 29n), to = from + (1n << 21n) - 1n, seg = e.seg(from, to), end = from + seg * BigInt(e.npts) - 1n;
      const S = BBSecp, main = to + (end - to) / 2n, side = [from, from + 777n, to], past = to + 1n;
      const list = [S.hash160OfKey(main)].concat(side.concat([past]).map((k) => S.hash160OfKey(k))), hits = [];
      const res = await e.search(from, to, list, null, { onHit: (k, i) => hits.push([i, k]) }).done;
      const m = hits.filter((h) => h[0] === 0);
      // the same range with the main target out of reach: every check key, the whole range checked
      const y = await T.run(e, from, to, side.concat([past]));
      return { over: String(end - to), res: res === main, main: m.length === 1 && m[0][1] === main, pastNot: !hits.some((h) => h[1] === past) && !y.got.includes(past),
        side: side.every((k) => y.got.includes(k)) && y.got.length === side.length, whole: y.r === null && y.checked === y.total };`);
    ok(r.res && r.main, `the main target in the walk past the range's end (${r.over} keys there): told to onHit once, the search resolves with it (it was dropped)`);
    ok(r.pastNot && r.side && r.whole, 'a check key just past the end is not reported; those inside all are, and the whole range is checked');

    console.log('Stop, then a new search at once');
    // stop at the first answer, not on a timer (a real GPU can finish the range in 300 ms); the range needs over 1000
    // steps a thread, so the two dispatches in flight (256 steps max) can't finish it. Then a second search at once
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 25n), to = from + (1n << 26n) - 1n;
      const f2 = (1n << 40n) + (1n << 24n), t2 = f2 + (1n << 21n) - 1n, k = T.at(e, f2, t2, 11, 17);
      let last = null, h1 = null, stopNow;
      const stopped = new Promise((ok) => { stopNow = ok; });
      h1 = e.search(from, to, [BBSecp.hash160OfKey(from - 1n)], (x) => { if (!last) { last = x; h1.stop(); stopNow(); } }, {});
      await stopped;
      const p2 = T.run(e, f2, t2, [k]); // the moment the first is stopped
      const [r1, b] = await Promise.all([h1.done, p2]);
      return { a: r1 === null && Number(last.checked) < Number(last.total), b: b.got.includes(k), checked: String(last.checked), total: String(last.total) };`);
    ok(r.a && r.b, 'the stopped search ends early (not by running out of keys), the new one runs after it and finds its key (no read buffer mapped twice)');

    console.log('a callback that throws');
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 27n), to = from + (1n << 21n) - 1n, k = T.at(e, from, to, 11, 17);
      let err = ''; const h = e.search(from, to, [BBSecp.hash160OfKey(from - 1n)], () => { throw new Error('boom'); }, {});
      try { await h.done; } catch (x) { err = x.message; }
      const b = await T.run(e, from, to, [k]);
      return { err, b: b.got.includes(k), ended: b.r === null && b.checked === b.total };`);
    ok(r.err === 'boom' && r.b && r.ended, 'the search ends with that error, and the next one runs to its end and finds its key (no read left in flight)');

    console.log('ranges where two equal points would be added');
    // from = K + 1: the first centre is key 2K + 1, the very point each step moves by
    // (the main target key 1: from - 1 = K is walked here)
    r = await ev(`const e = window.A, from = BigInt(e.K + 1), to = from + 99999n, main = 1n;
      const keys = [from, from + 1n, from + BigInt(e.K), from + BigInt(2 * e.K), from + BigInt(2 * e.K + 1), from + 5000n, to];
      const x = await T.run(e, from, to, keys, { main });
      // stopped and continued: the pos of the lowered first chunk leads back to it
      const a = await T.run(e, from, to, keys, { stopAt: 0.3, main }), b = await T.run(e, from, to, keys, { resume: a.pos, main });
      // the main target's key at from - 1, the key the walk starts at: found
      const K = BigInt(e.K), mains = [];
      const y = await e.search(from, to, [BBSecp.hash160OfKey(K), BBSecp.hash160OfKey(K - 1n)], null, { onHit: (k, i) => mains.push(i + ':' + k) }).done;
      return { n: x.got.length, of: keys.length, all: keys.every((k) => x.got.includes(k)), again: keys.every((k) => a.got.includes(k) || b.got.includes(k)), checked: String(x.checked), total: String(x.total),
        low: y === K && mains.join() === '0:' + K, mains: mains.join() };`);
    ok(r.all && r.n === r.of && r.checked === r.total, `a range from key K + 1: ${r.n} of ${r.of} planted keys found, the first block among them`);
    ok(r.again, 'the same range stopped and continued: every key found');
    ok(r.low, 'the main target\'s key at from - 1 (where that walk starts): found and told to onHit (' + r.mains + ')');
    // the first chunk's centre a multiple of seg: thread 262 = 1·256 + 6 starts where the two init tables met
    r = await ev(`const e = window.A, seg = 490n, from = 250n * seg - BigInt(e.K), to = from + 1024n * seg - 1n;
      const keys = [T.at(e, from, to, 262, 5), T.at(e, from, to, 262, 489), T.at(e, from, to, 261, 7), T.at(e, from, to, 263, 0)];
      const x = await T.run(e, from, to, keys);
      return { seg: String(e.seg(from, to)), n: x.got.length, of: keys.length, all: keys.every((k) => x.got.includes(k)) };`);
    ok(r.seg === '490' && r.all, `a centre that is a multiple of the segment (seg ${r.seg}): ${r.n} of ${r.of} keys of the threads around the meeting point found`);

    console.log('another shape on the same compiled engine');
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 26n), to = from + (1n << 21n) - 1n;
      const k24 = [T.at(e, from, to, 5, 11), to - 3n];
      const x = await T.run(e, from, to, k24, { stopAt: 0.5 });
      e.reshape(128, 256); await e.selftest();
      const k128 = [from, T.at(e, from, to, 255, 0), T.at(e, from, to, 100, 256), T.at(e, from, to, 100, 257), to].concat(k24);
      const y = await T.run(e, from, to, k128, { resume: x.pos });
      let busy = ''; const h = e.search(from, to, [BBSecp.hash160OfKey(1n)], null, {}); try { e.reshape(24, 1024); } catch (err) { busy = err.message; } h.stop(); await h.done;
      e.reshape(24, 1024); await e.selftest();
      const z = await T.run(e, from, to, k24);
      return { shape: y.pos.shape, all: k128.every((k) => y.got.includes(k)), n: y.got.length, of: k128.length, busy, back: k24.every((k) => z.got.includes(k)) };`);
    ok(r.all && r.n === r.of, `reshaped to 257 keys a step, 256 threads (pos ${r.shape}): the self-test passes, ${r.n} of ${r.of} planted keys found, the old shape's pos starts its chunk again`);
    ok(/while a search runs/.test(r.busy), 'no reshape while a search runs');
    ok(r.back, 'and back to the first shape: the self-test passes, its keys found');
    // a search queued while tryShape waits for the card's memory answer, the answer "out of memory": the engine
    // goes back to its shape, and the search runs on that shape (read when it starts), every key found
    r = await ev(`const e = window.A, from = (1n << 40n) + (1n << 27n), to = from + (1n << 21n) - 1n, was = e.K + '/' + e.threads;
      const keys = [from, T.at(e, from, to, 5, 11), T.at(e, from, to, 1000, 3), to];
      const pop = e.device.popErrorScope.bind(e.device); let run = null;
      e.device.popErrorScope = async function () { await pop(); e.device.popErrorScope = pop; run = T.run(e, from, to, keys); return { message: 'out of memory (test)' }; };
      let back = null; try { back = await e.tryShape(8, 512); } catch (err) { back = err.message; }
      const x = await run;
      return { back, was, now: e.K + '/' + e.threads, all: keys.every((k) => x.got.includes(k)), n: x.got.length, of: keys.length };`);
    ok(r.back === false && r.now === r.was, `out of memory at a new shape with a search queued meanwhile: back to ${r.was} (tryShape: ${r.back}, now ${r.now})`);
    ok(r.all && r.n === r.of, `and that search runs on the shape it starts with: ${r.n} of ${r.of} keys found`);
    r = await ev(`const e = window.A, seen = [];
      const s = await e.tune({ seconds: 0.3, warm: 0.2, onShape: (x, rate) => seen.push(x.K + '/' + x.threads + ' ' + Math.round(rate)) });
      await e.selftest();
      return { s, seen, K: e.K, threads: e.threads };`);
    ok(r.s.K === r.K && r.s.threads === r.threads && r.s.rate > 0 && r.seen.length >= 1, `tune picks a shape and leaves the engine in it, self-test passed (${r.K}/${r.threads}; tried ${r.seen.join(', ')})`);
  } catch (err) {
    failed++; console.log('  FAIL ' + (err && err.message || err));
  } finally { await done(); }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
