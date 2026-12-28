// gpu.js's checks of the hash path (a sentinel in every lane of every walk, every hit's key, the probe) on an
// emulated card: the engine's own host code (search, the walk again, the hard faults, the pos) runs against kernels
// done here in BigInt with secp.js, which mirror the WGSL (buffer usage checked as WebGPU does). Faults like those of
// a bad card must never let a search end with a key missed: it walks again and finds them, or it ends with
// 'gpu-wrong' (err.restart: the piece is searched again from its start). The real WGSL with faults: tests/faults.js.
// Run: node bitcoin/puzzle/tests/checks.test.js
'use strict';
globalThis.BBSecp = require('../web/engine/secp.js');
require('../web/engine/gpu.js');
const S = globalThis.BBSecp, L = globalThis.BBGpu.layout;
let failed = 0, passed = 0;
// Math.random from a seed (the sentinels' places, the salts): a run repeats
{ let a = Number(process.env.SEED || 1) >>> 0; Math.random = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
// The engine's clock is the emulated card's too: 20 ms a step and 1 ms any other dispatch, not this machine's time (its
// pace, its walks and the random draws they take would follow the machine's load). clock.real: the real one
const clock = { ms: 0, real: false }, realNow = performance.now.bind(performance);
Object.defineProperty(globalThis, 'performance', { configurable: true, value: { now: () => (clock.real ? realNow() : clock.ms) } });
function ok(c, what) { if (c) { passed++; console.log('  ok   ' + what); } else { failed++; console.log('  FAIL ' + what); } }

// ---------- an emulated WebGPU device ----------
globalThis.GPUBufferUsage = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128, QUERY_RESOLVE: 512 };
globalThis.GPUShaderStage = { COMPUTE: 4 };
globalThis.GPUMapMode = { READ: 1 };
globalThis.document = { visibilityState: 'visible' };
const P = S.P, MASK = L.SIEVE_MASK;
const fe = (u, at, step) => { let v = 0n; for (let i = 19; i >= 0; i--) v = (v << 13n) + BigInt(u[at + i * step]); return v % P; };
const put = (u, at, step, v) => globalThis.BBGpu.field.limbs(v).forEach((x, i) => { u[at + i * step] = x; });
const words = (pt) => S.hash160Words(pt[0], pt[1]);
const gmul = new Map();
const mulG = (k) => { const key = String(k); if (!gmul.has(key)) gmul.set(key, S.mulG(k)); return gmul.get(key); };

// card({ fault }): fault(lane, info) may change what a lane does. info.what: 'side' (return 'skip': that side point
// not hashed), 'hash' (return the words to use), 'point' (return the point to use), 'record' (false: the hit is not
// written; a number: written that many times; an object: written with these t/s/off instead), 'centre' (return the
// point to store as the lane's centre at the dispatch's end). info also has entry ('step', 'probe', ...), base (the
// dispatch's first step), step, dispatch (a count), live (threads the mask lets work), i (the place matched, for
// 'record'). It is also told of every dispatch: what 'dispatch', lane -1 (return 'skip': the dispatch never runs).
// card({ audit: true }): every search and probe dispatch's sieves must hold exactly the bits of the targets and of
// the table's places (none of its places without its bits, no bit more): audit() counts the dispatches and those
// that did not
function card(opts) {
  opts = opts || {};
  const audit = { dispatches: 0, bad: 0 };
  function auditSieve(tgs, ini) {
    const want = new Uint32Array(2 * L.SIEVE_WORDS), set = (h) => { const b1 = h[0] & MASK, b2 = h[1] & MASK; want[b1 >>> 5] |= 1 << (b1 & 31); want[L.SIEVE_WORDS + (b2 >>> 5)] |= 1 << (b2 & 31); };
    for (let i = 0; i < ini[L.INI_PROBE]; i++) set(ini.subarray(L.INI_PROBE + 1 + i * 5));
    for (let k = 0; k < L.BANK; k++) { const b = 1 + (L.OVF + k) * 5; if (tgs[b] || tgs[b + 1] || tgs[b + 2] || tgs[b + 3] || tgs[b + 4]) set(tgs.subarray(b)); }
    audit.dispatches++;
    if (want.some((x, i) => x !== tgs[L.SIEVE_AT + i])) audit.bad++;
  }
  function Buf(size, usage) { this.size = size; this.usage = usage; this.u = new Uint32Array(Math.ceil(size / 4)); }
  const need = (b, flag, what) => { if (!(b.usage & GPUBufferUsage[flag])) throw new Error(what + ' needs ' + flag); };
  Buf.prototype.destroy = function () {};
  // opts.stepMs: the card's time a step, kept as a clock of the card: a readback is mapped once the steps queued before
  // it are done (the search kernel itself still runs at once)
  let cardFree = 0;
  Buf.prototype.mapAsync = function () { need(this, 'MAP_READ', 'mapAsync'); const w = (this.readyAt || 0) - Date.now(); return w > 0 ? new Promise((r) => setTimeout(r, w)) : Promise.resolve(); };
  Buf.prototype.getMappedRange = function (off, len) { return this.u.buffer.slice(off || 0, (off || 0) + (len == null ? this.size : len)); };
  Buf.prototype.unmap = function () {};
  let WG = 64, dispatches = 0;
  function run(entry, b, count) {
    const id = ++dispatches;
    const prm = b[0].u, npts = prm[0], steps = prm[1], base = prm[2], K = prm[3], maskAt = prm[4], salt = prm[5];
    const pts = b[1].u, out = b[2].u, ini = b[3].u, tgs = b[5].u, pts2 = b[7].u, n = npts;
    const load = (u, p) => [fe(u, p, n), fe(u, 20 * n + p, n)];
    const store = (u, p, pt) => { put(u, p, n, pt[0]); put(u, 20 * n + p, n, pt[1]); };
    const liveT = (t) => (ini[maskAt + (t >>> 5)] >>> (t & 31)) & 1;
    let live = 0; for (let t = 0; t < npts; t++) live += liveT(t);
    const fault = (t, info) => (opts.fault ? opts.fault(t, Object.assign({ entry: entry, base: base, step: base + info.s, dispatch: id, live: live }, info)) : undefined);
    if (fault(-1, { what: 'dispatch', s: 0 }) === 'skip') return;
    clock.ms += entry === 'step' ? 20 * steps : 1;
    if (opts.stepMs && entry === 'step') cardFree = Math.max(cardFree, Date.now()) + steps * opts.stepMs;
    if (opts.audit && (entry === 'step' || entry === 'probe')) auditSieve(tgs, ini);
    function check(h, t, s, off) {
      const b1 = h[0] & MASK, b2 = h[1] & MASK;
      if (!((tgs[L.SIEVE_AT + (b1 >>> 5)] >>> (b1 & 31)) & 1)) return;
      if (!((tgs[L.SIEVE_AT + L.SIEVE_WORDS + (b2 >>> 5)] >>> (b2 & 31)) & 1)) return;
      // the bucket of the hash's third word, then the overflow places in use
      const b0 = L.OVF + L.bucketOf(h, salt) * L.BW;
      for (let j = 0; j < L.BW + tgs[0]; j++) { const i = j >= L.BW ? j - L.BW : b0 + j; if (h.every((w, k) => w === tgs[1 + i * 5 + k])) {
        const f = fault(t, { what: 'record', s: s, i: i, h4: h[4] });
        if (f === false) continue;
        const e = Object.assign({ t: t, s: base + s, off: off }, typeof f === 'object' ? f : {});
        for (let r = 0; r < (typeof f === 'number' ? f : 1); r++) { const k = out[0]++; out.set([e.t, e.s, e.off, i], 1 + (k % L.RING) * 4); }
      } }
    }
    for (let t = 0; t < count; t++) {
      if (entry === 'init') {
        if (t >= npts) continue;
        const J = steps, j = t % J, i = Math.floor(t / J), at = (r) => [fe(ini, L.INI_T + r * 40, 1), fe(ini, L.INI_T + r * 40 + 20, 1)];
        store(pts, t, S.addAffine(at(j), at(J + i)));
      } else if (entry === 'probe') {
        if (t >= ini[L.INI_PROBE]) continue;
        check(Array.from(ini.slice(L.INI_PROBE + 1 + t * 5, L.INI_PROBE + 6 + t * 5)), t, 0, 0);
      } else if (entry === 'verify') {
        if (t >= npts || !liveT(t)) continue;
        const a = load(pts, t), c = load(pts2, t);
        const bad = a[0] !== c[0] || a[1] !== c[1] ? 1 : 0;
        const k = out[L.CHK_AT + 1 - bad]++;
        if (bad && k < L.MAXBAD) out[L.CHK_AT + 2 + k] = t;
      } else if (entry === 'step') {
        if (t >= npts || !liveT(t)) continue;
        let c = load(pts, t);
        for (let s = 0; s < steps; s++) {
          for (let i = K; i >= 0; i--) {
            for (let side = 0; side < 2; side++) {
              if (i === K && side === 1) break;
              if (i === K) { check(hash(t, s, K, c), t, s, K); continue; }
              const off = side === 0 ? K + i + 1 : K - i - 1;
              if (fault(t, { what: 'side', s: s, i: i }) === 'skip') continue;
              const T = mulG(i + 1), q = S.addAffine(c, side === 0 ? T : [T[0], S.mod(-T[1])]);
              const f = fault(t, { what: 'point', s: s, i: i, pt: q });
              check(hash(t, s, off, f || q), t, s, off);
            }
          }
          c = S.addAffine(c, mulG(2 * K + 1));
        }
        store(pts, t, fault(t, { what: 'centre', s: steps - 1, pt: c }) || c);
      }
    }
    function hash(t, s, off, pt) { const h = words(pt), f = fault(t, { what: 'hash', s: s, off: off, h: h }); return f || h; }
  }
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30 }, features: new Set(), lost: new Promise(() => {}),
    createShaderModule: (o) => ({ code: o.code, getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: (o) => o, createPipelineLayout: (o) => o,
    createBuffer: (o) => new Buf(o.size, o.usage),
    createBindGroup: (o) => o.entries.map((e) => e.resource.buffer),
    createComputePipelineAsync: async (o) => ({ entry: o.compute.entryPoint }),
    pushErrorScope() {}, popErrorScope: async () => null, destroy() {},
    queue: {
      writeBuffer(buf, off, data, dOff, size) {
        need(buf, 'COPY_DST', 'writeBuffer');
        const el = data.BYTES_PER_ELEMENT || 1, start = data.byteOffset + (dOff || 0) * el, len = size != null ? size * el : data.byteLength - (dOff || 0) * el;
        new Uint8Array(buf.u.buffer).set(new Uint8Array(data.buffer, start, len), off);
      },
      submit(cmds) { cmds.forEach((c) => c.forEach((f) => f())); },
    },
    createCommandEncoder() {
      const ops = [];
      return {
        beginComputePass() { let pipe, bg; return { setPipeline(p) { pipe = p; }, setBindGroup(i, g) { bg = g; }, dispatchWorkgroups(w) { const p = pipe, g = bg; ops.push(() => run(p.entry, g, w * WG)); }, end() {} }; },
        copyBufferToBuffer(a, ao, b, bo, len) { need(a, 'COPY_SRC', 'copy'); need(b, 'COPY_DST', 'copy'); ops.push(() => { new Uint8Array(b.u.buffer).set(new Uint8Array(a.u.buffer, ao, len), bo); if (b.usage & GPUBufferUsage.MAP_READ) b.readyAt = cardFree; }); },
        clearBuffer(b, off, len) { need(b, 'COPY_DST', 'clearBuffer'); ops.push(() => new Uint8Array(b.u.buffer).fill(0, off, off + len)); },
        resolveQuerySet() {}, finish() { return ops; },
      };
    },
  };
  return {
    device,
    audit: () => audit,
    async engine(K, threads) {
      Object.defineProperty(globalThis.navigator, 'gpu', { configurable: true, value: { requestAdapter: async () => ({ info: { vendor: 'emulated' }, limits: {}, features: new Set(), requestDevice: async () => device }) } });
      const e = await globalThis.BBGpu.create({ K, threads, WG });
      // walks of 16 steps: several a chunk (opts.realStep: the step time the engine learns). The check's cost fixed for
      // both: a walk is made long enough that its check is 0.3% of it, and on the real clock the emulated check takes 5
      // to 20 ms of this machine's CPU: from about 8 ms (a busy machine) the walks grow
      const fixed = (k, v) => Object.defineProperty(e, k, { configurable: true, get: () => v, set: () => {} });
      fixed('checkCost', 0);
      if (!opts.realStep) fixed('stepMs', 125);
      return e;
    },
  };
}

// keys planted in [from, from + M): every `every`-th one, or the list `every`; o: search opts (+ stopOn(x): stop from
// the progress callback); returns what was found, how it ended, the last pos
async function run(e, from, M, every, o) {
  o = o || {};
  const to = from + BigInt(M) - 1n, keys = [];
  if (Array.isArray(every)) every.forEach((k) => keys.push(k));
  else for (let k = from + 3n; every && k <= to; k += BigInt(every)) keys.push(k);
  const list = [S.hash160OfKey(1n)].concat(keys.slice(0, 255).map((k) => S.hash160OfKey(k)));
  const got = new Map(); let pos = null, err = null, h = null; const checks = [], extra = [], repairs = [];
  // (chunks of 32 steps: two walks each)
  const so = Object.assign({ segMax: 288, onHit: (k, i) => { if (i < 1 || keys[i - 1] !== k) extra.push(k); else got.set(k, (got.get(k) || 0) + 1); }, onRepair: (a) => repairs.push(a) }, o);
  so.onCheck = (c) => { checks.push(c); if (o.onCheck) o.onCheck(c, pos); };
  delete so.stopOn;
  h = e.search(from, to, list, (x) => { pos = x.pos; if (o.stopOn && o.stopOn(x)) h.stop(); }, so);
  try { await h.done; } catch (x) { err = x; }
  return { keys: keys.slice(0, 255), got, pos, err, checks, extra, repairs, from, to };
}
const missing = (r) => r.keys.filter((k) => !r.got.has(k));
// a search with a fault must end with every key, or with gpu-wrong: then the piece searched again from its start
// (err.restart) or from its pos on a sound card finds the rest
async function settle(on, clean, from, M, keys) {
  if (!on.err) return { stopped: false, after: missing(on) };
  const again = await run(clean, from, M, keys, { resume: on.err.restart ? null : on.pos });
  return { stopped: on.err.code === 'gpu-wrong', restart: !!on.err.restart, after: missing(on).filter((k) => !again.got.has(k)) };
}
// Every walk that was checked (it ends with the probe), as the card saw it: { steps (dispatches), live (threads
// working), lanes (those that wrote a hit at a sentinel's place), at (the steps of those hits), most (sentinels' hits
// in one dispatch) }. w.fault: the card's hook (inner: another fault under it); w.e: the engine, set once made
function watch(inner) {
  const w = { walks: [], e: null };
  let cur = null, inD = 0;
  const fresh = () => { cur = { steps: 0, live: 0, lanes: new Set(), at: new Set(), most: 0 }; };
  fresh();
  w.fault = (t, x) => {
    if (x.what === 'dispatch') {
      if (x.entry === 'init') fresh();
      else if (x.entry === 'probe') { if (cur.steps) w.walks.push(cur); fresh(); }
      else if (x.entry === 'step') { cur.steps++; cur.live = x.live; inD = 0; }
    }
    const f = inner ? inner(t, x) : undefined;
    if (x.what === 'record' && x.entry === 'step' && f !== false && w.e && w.e.targetAt(x.i) < 0) { cur.lanes.add(t); cur.at.add(x.step); cur.most = Math.max(cur.most, ++inD); }
    return f;
  };
  return w;
}
const covered = (w) => w.walks.length > 0 && w.walks.every((x) => x.lanes.size === x.live);

(async () => {
  const from = (1n << 40n) + 77n, M = 18432;
  const cleanWatch = watch(), cleanCard = card({ audit: true, fault: cleanWatch.fault }), clean = cleanWatch.e = await cleanCard.engine(4, 64);

  console.log('a sound card');
  let st = 'passed';
  try { await clean.selftest(); await clean.selftest(); } catch (x) { st = x.message; }
  ok(st === 'passed', 'the self-test (keys in random places, every thread working) passes, twice: ' + st);
  let r = await run(clean, from, M, 73);
  ok(!r.err && !missing(r).length && !r.extra.length, `every planted key found once, nothing else reported (${r.got.size} of ${r.keys.length})`);
  ok(r.checks.length === 0 && r.repairs.length === 0, 'every sentinel back once from its place: no check failed, nothing walked again');
  ok([...r.got.values()].every((n) => n === 1), 'no key reported twice');

  console.log('every lane has a sentinel in every walk');
  {
    const ws = cleanWatch.walks;
    ok(ws.length === 2 && covered(cleanWatch) && ws.every((x) => x.live === 64 && x.at.size === 16), `the search above: ${ws.length} walks, in each all ${ws[0] && ws[0].live} lanes wrote a sentinel's hit (${ws.map((x) => x.lanes.size).join(', ')}), at every one of the walk's 16 steps (${ws.map((x) => x.at.size).join(', ')})`);
    // a lane's turn comes at another step each walk: over many walks, lane 5's sentinel is met at many steps
    const seen = new Set(), w2 = watch((t, x) => { if (x.what === 'record' && x.entry === 'step' && t === 5) seen.add(x.step % 16); }), e2 = w2.e = await card({ fault: w2.fault }).engine(4, 64);
    for (let i = 0; i < 8; i++) await run(e2, from + BigInt(i) * 18432n, M, 0);
    // (16 even draws of 16 steps: under 5 different ones once in 2.5 million runs, under 8 once in 90; a turn that
    // does not move: 1)
    ok(covered(w2) && w2.walks.length === 16 && seen.size >= 5, `16 more walks: all lanes each time; lane 5's sentinel came at ${seen.size} of a walk's 16 steps (its turn moves)`);
    // a sentinel whose bucket is full takes another key of its lane: here the table refuses every fifth
    const w3 = watch(), e3 = w3.e = await card({ fault: w3.fault }).engine(4, 64), put = e3.sentPut.bind(e3);
    let calls = 0, refused = 0;
    e3.sentPut = function (w) { if (++calls % 5 === 0) { refused++; return -1; } return put(w); };
    const r3 = await run(e3, from, M, 73);
    ok(!r3.err && !missing(r3).length && refused > 20 && covered(w3), `the table refusing ${refused} sentinels (a full bucket): each planted at another key, all lanes still covered, no check failed (${r3.checks.length})`);
    // the pool's pieces: on every shape of tune()'s ladder a piece has the steps for every lane's turn
    // and however long the walks are (the pace, the check's cost), none is left with fewer steps than its lanes
    // need: lanes / BAND, the table holding BAND sentinels at a time
    let walksSeen = 0, shortest = Infinity;
    const bad = globalThis.BBGpu.ladder.filter((s) => {
      const steps = Math.ceil(Number((1n << 33n) / BigInt(s[1])) / (2 * s[0] + 1)), need = Math.ceil(s[1] / L.BAND);
      let short = steps < need;
      for (const pace of [1, 2, 3, 7, 16, 256]) for (const len of [16, 67, 100, 199, 1000, 5000]) {
        for (let safe = 0; safe < steps;) { const hi = L.walkEnd(safe, steps, Math.max(len, need * pace), need); if (hi - safe < need || hi <= safe) short = true; walksSeen++; shortest = Math.min(shortest, (hi - safe) / need); safe = hi; }
      }
      return short;
    });
    ok(globalThis.BBGpu.ladder.length >= 9 && !bad.length && walksSeen > 500, `a piece of 2^33 keys on each of the ${globalThis.BBGpu.ladder.length} shapes of the ladder: every walk (${walksSeen} tried, of any length and pace) has the steps to give every lane its sentinel (the shortest: ${shortest.toFixed(2)} times what it needs)`);
  }

  console.log('a lane that drops its hits is met in the first walk of the first search');
  {
    // lane 60 of 64 writes no hit, keys planted along it: the search ends with gpu-wrong before anything is reported
    const keys = []; for (let k = from + 60n * 288n + 1n; keys.length < 40; k += 7n) keys.push(k);
    const drop = () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 60 ? false : undefined);
    const off = await run(await card({ fault: drop() }).engine(4, 64), from, M, keys, { chain: false });
    const on = await run(await card({ fault: drop() }).engine(4, 64), from, M, keys);
    ok(missing(off).length === 40 && on.err && on.err.code === 'gpu-wrong' && on.err.restart && on.checks.length === 2 && (!on.pos || on.pos.done === 0), `without the checks its ${missing(off).length} keys are missed; with them: gpu-wrong after ${on.checks.length} failed checks, the pos still at the start`);
  }

  console.log('the sentinels\' sieve bits never clear a target\'s');
  {
    const e = clean, t = S.hexToWords(S.hash160OfKey(12345n));
    e.targets([S.wordsToHex(t)]);
    const read = () => Array.from(e.tgs.u.slice(L.SIEVE_AT, L.SIEVE_AT + 2 * L.SIEVE_WORDS));
    const base = read();
    const w = t.slice(); w[0] = (w[0] & ~31) | ((w[0] & 31) ^ 1); w[1] = (w[1] & ~31) | ((w[1] & 31) ^ 2); w[2] ^= 1;
    e.sentClear(); const place = e.sentPut(w); e.sentWrite();
    const both = read(), at1 = (t[0] & MASK) >>> 5;
    ok(place >= L.OVF && e.targetAt(place) < 0 && both[at1] === (base[at1] | (1 << (w[0] & 31))) >>> 0, 'a sentinel in a target\'s sieve word adds its own bit, in a place that is no target\'s');
    e.sentClear(); e.sentPut(w); e.sentWrite();
    ok(read().every((x, i) => x === both[i]) && e.used.length === 1, 'cleared and put again: the same bits, one place used');
    e.sentClear(); e.sentWrite();
    ok(read().every((x, i) => x === base[i]) && !e.used.length && e.targetAt(e.ovf.length ? 0 : L.OVF + e.own.indexOf(0)) === 0, 'cleared: the sieves and the table are the targets\' alone');
    const full = []; for (let i = 0; full.length < L.BW + 1; i++) { const x = w.slice(); x[0] = (x[0] + i * 7919) >>> 0; full.push(e.sentPut(x)); }
    ok(full.slice(0, L.BW - 1).every((k) => k >= 0) && full[L.BW] === -1, 'a bucket holds ' + L.BW + ' places: the next sentinel for it is refused');
    e.sentClear(); e.sentWrite();
  }

  console.log('faults the chain check cannot see');
  // each: the emulated fault (a new one for each card), the search without the checks and with them
  const faults = [
    ['thread 5 hashes none of its side points', () => (t, x) => (x.what === 'side' && t === 5 ? 'skip' : undefined)],
    ['thread 7\'s hashes wrong', () => (t, x) => (x.what === 'hash' && t === 7 ? x.h.map((v, k) => (k ? v : v ^ 1)) : undefined)],
    ['no hit ever written', () => (t, x) => (x.what === 'record' && x.entry === 'step' ? false : undefined)],
    ['thread 9 never writes a hit (a target\'s or a sentinel\'s)', () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 9 ? false : undefined)],
    ['thread 3 writes its hits at a wrong offset (another key named)', () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 3 ? { off: 0 } : undefined)],
    ['thread 6 writes every hit twice', () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 6 ? 2 : undefined)],
    ['one search dispatch from step 16 on hashes every key wrong on every thread (once)', () => { let one = 0; return (t, x) => { if (x.what !== 'hash' || x.entry !== 'step' || x.base < 16) return; if (!one) one = x.dispatch; return x.dispatch === one ? x.h.map((v, k) => (k ? v : v ^ 1)) : undefined; }; }],
  ];
  for (const [name, make] of faults) {
    const off = await run(await card({ fault: make() }).engine(4, 64), from, M, 13, { chain: false });
    let on = await run(await card({ fault: make() }).engine(4, 64), from, M, 13);
    // (a lane's sentinel at its block's centre, 1 offset of 9 here, sees nothing of the side points: both walks' do
    // once in 81 searches, and no check fails. Three searches in a row: once in 500,000)
    for (let i = 0; i < 2 && /side points/.test(name) && !on.err && !on.checks.length; i++) on = await run(await card({ fault: make() }).engine(4, 64), from, M, 13);
    const s2 = await settle(on, clean, from, M, 13);
    const lostOff = missing(off).length, wrongOff = off.extra.length, once = /\(once\)/.test(name);
    ok(lostOff > 0 || /twice|offset/.test(name), `${name}: without the checks ${lostOff} of ${off.keys.length} planted keys are missed${wrongOff ? ', ' + wrongOff + ' wrong ones reported' : ''}`);
    // a fault that stays is met in the first walk and again in the same walk done again: two failed checks, never more
    ok(!s2.after.length && (once ? !on.err && on.checks.length === 1 : on.err && s2.stopped && s2.restart && on.checks.length === 2), on.err
      ? `  with them it ends with gpu-wrong in the first walk (${on.checks.length} checks failed: ${on.err.message.slice(0, 90)}…); the piece again from its start finds the rest`
      : `  with them every key is found (${on.checks.length} check${on.checks.length === 1 ? '' : 's'} failed, walked again)`);
  }

  // a hash whose word 2's low six bits are 0x1a comes out with word 0 flipped: one key in 64, on every lane
  const strikes = (h) => (h[2] & 0x3f) === 0x1a;
  const data = () => (t, x) => (x.what === 'hash' && strikes(x.h) ? x.h.map((v, k) => (k ? v : v ^ 1)) : undefined);

  console.log('a fault that depends on the data, on every thread');
  {
    // a walk's sentinels see it with odds 1 - e^(-lanes·share): 63% a walk on this card of 64 lanes (one key in 256
    // on a card of 8192: all but e^-32), so six chunks here; tests/faults.js measures it on real WGSL
    const M2 = 6 * M, to = from + BigInt(M2) - 1n, keys = [];
    let p = S.mulG(from);
    for (let k = from; k <= to && keys.length < 255; k++, p = S.addAffine(p, [S.GX, S.GY])) if (strikes(words(p))) keys.push(k);
    const off = await run(await card({ fault: data() }).engine(4, 64), from, M, keys, { chain: false });
    const e1 = await card({ fault: data() }).engine(4, 64), planted = [], sp = e1.sentPut.bind(e1);
    let phase = 0;
    e1.sentPut = function (w) { planted.push([phase, w.join(','), strikes(w)]); return sp(w); };
    const on = await run(e1, from, M2, keys, { onCheck: () => { phase++; } });
    const s2 = await settle(on, clean, from, M2, keys);
    ok(missing(off).length >= 40, `without the checks the ${missing(off).length} keys it strikes in the first chunk are missed`);
    ok(on.err && s2.stopped && s2.restart && !s2.after.length, `with them it ends with gpu-wrong, never reporting the piece (${on.err ? on.err.message.slice(0, 110) : 'no error'}…); again from its start on a sound card: ${s2.after.length} missed`);
    // the sentinels the fault struck in the walk that failed are all planted again in the same walk done again: the
    // same miss, a hard fault at the first walk that met it (a fresh set alone would mostly pass)
    const p1 = new Set(planted.filter((c) => c[0] === 1).map((c) => c[1])), struck = planted.filter((c) => c[0] === 0 && c[2]);
    ok(on.checks.length === 2 && struck.length > 0 && struck.every((c) => p1.has(c[1])), `the walk again plants the ${struck.length} sentinel(s) that came back wrong (the same keys) beside the new ones: two failed checks, then gpu-wrong`);
    // a denser one (one key in 4: met in the first walk) that ends at the first failed check: that walk again with
    // the same keys passes, no hard fault, every key it struck found
    let over = false;
    const s16 = (h) => (h[2] & 3) === 2, k16 = [];
    p = S.mulG(from);
    for (let k = from; k16.length < 255; k++, p = S.addAffine(p, [S.GX, S.GY])) if (s16(words(p))) k16.push(k);
    const once = () => (t, x) => (x.what === 'hash' && !over && s16(x.h) ? x.h.map((v, k) => (k ? v : v ^ 1)) : undefined);
    const wt = watch(once()), et = wt.e = await card({ fault: wt.fault }).engine(4, 64);
    const tr = await run(et, from, M, k16, { onCheck: () => { over = true; } });
    ok(!tr.err && tr.checks.length === 1 && tr.checks[0].sentinels > 0 && !missing(tr).length && wt.walks.filter((x) => x.lanes.size !== x.live).length === 1, `a fault that ends at the first failed check (${tr.checks[0] && tr.checks[0].sentinels} sentinels wrong): that walk again, no hard fault, all ${tr.got.size} keys it struck found, every lane covered in every walk that passed`);
  }

  console.log('after gpu-wrong the self-test asks for the keys that came back wrong');
  {
    // lane 9 drops the hits of half the hashes (word 4 even): its sentinel of a walk fails with odds one in two, and
    // a search after the hard fault would pass as often. The self-test replays the very keys: wrong again while the
    // fault stays (the card does not search), right once it is gone (then they are forgotten)
    // (here the fault spares a self-test's three dispatches of random keys, which could meet lane 9 by themselves:
    // only the replay after them can see it)
    let on9 = true, testing = false, steps = 0;
    const half = () => (t, x) => {
      if (x.what === 'dispatch') steps = x.entry === 'init' ? 0 : steps + (x.entry === 'step' ? 1 : 0);
      return on9 && !(testing && steps <= 3) && x.what === 'record' && x.entry === 'step' && t === 9 && !(x.h4 & 1) ? false : undefined;
    };
    const e = await card({ fault: half() }).engine(4, 64);
    let n = 0, r9 = null;
    for (; n < 40 && !(r9 && r9.err); n++) r9 = await run(e, from + BigInt(n) * 18432n, M, 0);
    testing = true;
    const st = async () => { try { await e.selftest(); return 'passed'; } catch (x) { return x.message; } };
    const a1 = await st(), a2 = await st(), kept = e.failed.length;
    on9 = false;
    const a3 = await st(), left = e.failed.length, a4 = await st();
    ok(r9.err && r9.err.code === 'gpu-wrong' && kept > 0 && /wrong again \(thread 9,/.test(a1) && /wrong again \(thread 9,/.test(a2) && a3 === 'passed' && left === 0 && a4 === 'passed',
      `a lane that drops half its hits: gpu-wrong at search ${n}; the self-test then fails twice on the ${kept} key(s) it got wrong (${a1.slice(11, 70)}…); the fault gone, it passes and forgets them`);
  }

  console.log('a fault the replay cannot show: a relapse, logged and counted by the page (common.js card)');
  {
    // lane 9 drops its hits after a dispatch's first step: a search's dispatches of several steps meet it, the
    // self-test's replay (one step a dispatch) does not. The card passes the replay, searches, and gets gpu-wrong again:
    // the page's card.wrong() names it a relapse within 30 minutes of the passed replay, and counts it (nothing else)
    let testing = false, steps = 0;
    const later = (t, x) => {
      if (x.what === 'dispatch') steps = x.entry === 'init' ? 0 : steps + (x.entry === 'step' ? 1 : 0);
      return !(testing && steps <= 3) && x.what === 'record' && x.entry === 'step' && t === 9 && x.s >= 1 ? false : undefined;
    };
    const e = await card({ fault: later }).engine(4, 64);
    // the page's common.js, in a page-like sandbox with its own clock
    const fs = require('fs'), path = require('path'), vm = require('vm');
    let clock = 1.8e12;
    const doc = { addEventListener() {}, querySelectorAll: () => [], documentElement: { classList: { toggle() {}, contains: () => false } }, visibilityState: 'visible' };
    const win = { BBSecp: S, BB: { esc: String }, document: doc, localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, navigator: {}, Date: { now: () => clock } };
    win.window = win;
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'web', 'common.js'), 'utf8'), win);
    const C = win.BBP.card;
    const search = async () => { let r = null; for (let n = 0; n < 20 && !(r && r.err); n++) r = await run(e, from + BigInt(n) * 18432n, M, 0); return r; };
    const r1 = await search();
    const first = C.wrong();
    testing = true; steps = 0;
    const replayed = e.failed.length;
    let st = 'passed'; try { await e.selftest(); } catch (x) { st = x.message; }
    if (st === 'passed' && replayed) C.replayed();
    testing = false;
    clock += 12 * 60000;
    const r2 = await search(), again = C.wrong(), counted = win.BBP.takeFaults().relapses;
    // the same once more, the second gpu-wrong 31 minutes after the passed replay: not a relapse
    testing = true; steps = 0;
    try { await e.selftest(); C.replayed(); } catch (_) { /* counted below */ }
    testing = false;
    clock += 31 * 60000;
    const r3 = await search(), late = C.wrong(), none = win.BBP.takeFaults().relapses;
    ok(r1.err && r1.err.code === 'gpu-wrong' && first === -1 && replayed > 0 && st === 'passed' && r2.err && r2.err.code === 'gpu-wrong' && again === 12 && counted === 1 && r3.err && r3.err.code === 'gpu-wrong' && late === -1 && none === 0,
      `gpu-wrong; the replay of its ${replayed} key(s) one step at a time passes; gpu-wrong again 12 min later: a relapse (${again} min), counted once; 31 min later: not one (${late}, ${none} counted)`);
  }

  console.log('each check on its own');
  {
    const keys = []; for (let j = 0; keys.length < 255; j++) keys.push(from + BigInt((7 + j * 71) % M));
    // the hits of targets (not the sentinels') written one offset off on lane 3: only the hit's own key check sees it
    let eh = null;
    const wrongHit = () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 3 && eh && eh.targetAt(x.i) >= 0 ? { off: 0 } : undefined);
    eh = await card({ fault: wrongHit() }).engine(4, 64);
    const on = await run(eh, from, M, keys);
    const s2 = await settle(on, clean, from, M, keys);
    ok(on.err && on.checks.length === 2 && on.checks.every((c) => c.hits > 0 && !c.sentinels) && !s2.after.length, `a target's hit naming a wrong key is a failed check (${on.checks.map((c) => c.hits).join(', ')} wrong hits, no sentinel), never a key skipped`);
    // a lane writing each hit thousands of times: more hits than a readback can have, a hard fault (not hits lost quietly)
    const storm = () => (t, x) => (x.what === 'record' && x.entry === 'step' && t === 6 ? 3000 : undefined);
    const st3 = await run(await card({ fault: storm() }).engine(4, 64), from, M, keys);
    ok(st3.err && st3.err.code === 'gpu-wrong' && /more than it can have/.test(st3.err.message), 'more hits than there can be are a hard fault: ' + (st3.err ? st3.err.message.slice(0, 80) : 'none'));
    // a target's sieve bit lost for good in the card's memory: no sentinel shares it, the probe sees it
    const e = await card().engine(4, 64);
    const off = await run(e, from, M, 13, { chain: false, fault: { sieveAt: 3, target: 40 } });
    const pr = await run(e, from, M, 13, { fault: { sieveAt: 3, target: 40 } });
    const s3 = await settle(pr, clean, from, M, 13);
    ok(missing(off).length === 1 && pr.err && pr.checks.length === 2 && pr.checks.every((c) => c.probe && !c.sentinels) && s3.stopped && !s3.after.length, `a target's sieve bit lost: without the checks its key is missed; with them the probe fails twice, gpu-wrong, and the piece again finds the key`);
    // lost once (a walk's probe fails, the targets are written again): walked again, found
    const e2 = await card().engine(4, 64);
    let lostOnce = { sieveAt: 3, target: 40 };
    const p2 = await run(e2, from, M, 13, { fault: lostOnce, onCheck: () => { lostOnce.sieveAt = null; } });
    ok(!p2.err && !missing(p2).length, 'lost in one walk only: the targets written again, the walk again, every key found');
  }

  console.log('the chain check\'s repair pass has its sentinels too');
  {
    // thread 0's centre damaged at step 1: its span is walked again on its own at the chunk's end (the repair pass),
    // where every slot gets a sentinel as every lane does in a walk
    const w = watch(), e = w.e = await card({ fault: w.fault }).engine(4, 64);
    const r1 = await run(e, from, M, 13, { fault: { corruptAt: 1, thread: 0 } });
    const fixes = w.walks.filter((x) => x.live < 64);
    // (in the walk with the damage, thread 0's own sentinel is lost with its centre: the chain check answers for it)
    const rest = w.walks.filter((x) => x.live === 64);
    ok(!r1.err && !missing(r1).length && !r1.checks.length && r1.repairs.length === 1 && fixes.length === 1 && fixes[0].lanes.size === fixes[0].live && rest.every((x) => x.lanes.size >= 63) && rest.filter((x) => x.lanes.size === 64).length >= rest.length - 1,
      `a damaged centre: its span walked again in a repair pass of ${fixes[0] && fixes[0].live} slot(s), each with a sentinel; every key found, no check failed`);
    // the lane that does the repair drops its hits there: the pass fails its sentinel, again, then gpu-wrong
    const drop = (t, x) => (x.what === 'record' && x.entry === 'step' && x.live < 64 ? false : undefined);
    const e2 = await card({ fault: drop }).engine(4, 64);
    const r2 = await run(e2, from, M, 13, { fault: { corruptAt: 1, thread: 0 } });
    const s2 = await settle(r2, clean, from, M, 13);
    ok(r2.err && r2.err.code === 'gpu-wrong' && r2.checks.length === 2 && !s2.after.length, 'a repair pass whose hits are lost: its sentinels fail, the pass again, then gpu-wrong (' + r2.checks.length + ' checks failed)');
  }

  console.log('the repair pass loses no job');
  {
    // threads 3 and 40 end the first walk at a wrong centre: their spans go to a repair pass of two slots. There, slot
    // 1 (thread 40's span) ends at a wrong centre once more: that job alone waits for the next pass, which walks it
    // again; the keys along both spans are all found (a job dropped or mapped to another slot would lose them quietly)
    const keys = []; for (const t of [3, 40]) for (let k = from + BigInt(t) * 288n + 2n; keys.length < (t === 3 ? 20 : 40); k += 7n) keys.push(k);
    const wrongAt = (t, x, lanes, live) => x.what === 'centre' && x.entry === 'step' && x.live === live && lanes.includes(t) ? S.mulG(12345n) : undefined;
    let main = 0, rep1 = 0;
    const w = watch((t, x) => {
      if (x.what === 'dispatch' && x.entry === 'step') { if (x.live === 64) main++; else if (x.live === 2) rep1++; }
      return (main === 1 && wrongAt(t, x, [3, 40], 64)) || (rep1 === 1 && wrongAt(t, x, [1], 2)) || undefined;
    });
    const e = w.e = await card({ fault: w.fault }).engine(4, 64);
    const r1 = await run(e, from, M, keys);
    const passes = w.walks.filter((x) => x.live < 64).map((x) => x.live);
    ok(!r1.err && !missing(r1).length && !r1.checks.length && passes.join() === '2,1' && r1.repairs.length === 1,
      `two spans repaired, one slot wrong again in the pass: walked again on its own (passes of ${passes.join(' and ')} slots), all ${r1.got.size} keys found (${missing(r1).length} missed)`);
    // a pass wrong on both slots whose chain check cannot name them (its dispatch never ran): every job of it waits
    // for the next
    let skip = 0;
    const w2 = watch((t, x) => {
      if (x.what === 'dispatch' && x.entry === 'step') { if (x.live === 64) main++; else if (x.live === 2) rep1++; }
      if (x.what === 'dispatch' && x.entry === 'verify' && x.live === 2 && !skip++) return 'skip';
      return (main === 1 && wrongAt(t, x, [3, 40], 64)) || (rep1 === 1 && wrongAt(t, x, [0, 1], 2)) || undefined;
    });
    main = 0; rep1 = 0;
    const e2 = w2.e = await card({ fault: w2.fault }).engine(4, 64);
    const r2 = await run(e2, from, M, keys);
    const passes2 = w2.walks.filter((x) => x.live < 64).map((x) => x.live);
    ok(skip >= 1 && !r2.err && !missing(r2).length && passes2.join() === '2,2', `a pass wrong on both slots whose check names none: both jobs walked again (passes of ${passes2.join(' and ')} slots), all ${r2.got.size} keys found (${missing(r2).length} missed)`);
  }

  console.log('a stop inside a walk gives that walk up, never a key');
  {
    const keys = []; for (let k = from + 2n; keys.length < 255; k += 63n) keys.push(k);
    // stopped in the second walk of the chunk: the pos is the end of the first (step 16), not where it stopped
    const e = await card().engine(4, 64);
    const a = await run(e, from, M, keys, { stopOn: (x) => Number(x.checked) >= 0.7 * Number(x.total) });
    const b = await run(e, from, M, keys, { resume: a.pos });
    const stepOf = (k) => Number((k - from) % 288n) / 9 | 0, late = keys.filter((k) => stepOf(k) >= 16);
    ok(!a.err && a.pos && a.pos.done === 16 && keys.every((k) => stepOf(k) >= 16 || a.got.has(k)) && late.length > 50 && late.every((k) => b.got.has(k)) && [...b.got.keys()].every((k) => stepOf(k) >= 16),
      `stopped at 70%, inside the second walk: the pos is step ${a.pos && a.pos.done} (the end of the last walk that passed), and the search continued from it walks that walk again: all ${late.length} keys from step 16 on found`);
    // the first readbacks write no hit on any lane (their sentinels and keys lost); Stop at the first progress after
    const drop = () => (t, x) => (x.what === 'record' && x.entry === 'step' && x.base === 0 ? false : undefined);
    const e2 = await card({ fault: drop() }).engine(4, 64);
    const on = await run(e2, from, M, keys, { stopOn: (x) => x.checked > 0n });
    const again = await run(clean, from, M, keys, { resume: on.pos });
    ok(!on.err && on.pos && on.pos.done === 0 && missing(on).length > 0 && !missing(on).filter((k) => !again.got.has(k)).length, `stopped after a readback with missed sentinels: the pos stays at step ${on.pos && on.pos.done}, the continued search finds the ${missing(on).length} keys missed`);
  }

  console.log('targets and sentinels in one table of buckets');
  {
    // twelve targets whose words put them in one bucket of 8 (the salt fixed at 0 here): four go to the overflow
    // places; the probe finds each where it is, and a search finds a real key among them
    const e = await card().engine(4, 64), base = S.hexToWords(S.hash160OfKey(from + 100n)), list = [S.wordsToHex(base)];
    for (let i = 1; i < 12; i++) { const w = base.slice(); w[0] = (w[0] + i * 7919) >>> 0; w[4] = (w[4] ^ i) >>> 0; list.push(S.wordsToHex(w)); }
    const rnd = Math.random; Math.random = () => 0; e.targets(list); Math.random = rnd;
    const pr = await e.probe();
    ok(e.ovf.length === 4 && pr && list.every((h, i) => i < 8 ? e.targetAt(L.OVF + e.own.indexOf(i)) === i : e.targetAt(e.ovf.indexOf(i)) === i), `eight in the bucket, ${e.ovf.length} in the overflow places, the probe finds all ${list.length}`);
    const r3 = await run(e, from, 4608, [from + 100n]);
    ok(!r3.err && r3.got.has(from + 100n), 'a search finds the key among them');
  }

  console.log('one thing at a time on the card (serial)');
  {
    // a self-test asked for while a search runs waits for it: neither overwrites the other's targets, mask or points
    // (one asked for at its start, and one at each of its first progress reports)
    const e = await card().engine(4, 64), keys = []; for (let k = from + 5n; keys.length < 255; k += 71n) keys.push(k);
    const sts = [], st = () => sts.push(e.selftest().then(() => 'passed', (x) => x.message));
    const rs = run(e, from, M, keys, { stopOn: () => { if (sts.length < 6) st(); return false; } });
    st();
    const r4 = await rs, st3 = await Promise.all(sts);
    ok(!r4.err && !missing(r4).length && st3.length === 6 && st3.every((x) => x === 'passed'), `self-tests during a search: the search finds all ${r4.got.size} keys, the ${st3.length} self-tests ${[...new Set(st3)].join(', ')}`);
  }

  console.log('a hidden tab: every lane still has its sentinel');
  {
    // a hidden tab queues ~2 s a readback: several plants in one readback, each with its own sentinels in the table
    const w = watch(), e = w.e = await card({ fault: w.fault }).engine(4, 64), keys = []; for (let k = from + 5n; keys.length < 255; k += 71n) keys.push(k);
    globalThis.document.visibilityState = 'hidden';
    const r5 = await run(e, from, M, keys);
    globalThis.document.visibilityState = 'visible';
    ok(!r5.err && !missing(r5).length && !r5.checks.length && covered(w) && w.walks.every((x) => x.most <= L.NSENT), `hidden: all keys found, all ${w.walks[0] && w.walks[0].live} lanes covered in each of ${w.walks.length} walks, no check failed`);
  }

  console.log('a continued search: the check keys kept are exactly those it does not walk again (again())');
  {
    // stopped at several places, of this shape and of another (the chunk again from its start): the keys found
    // after the resume are exactly the planted keys again() names, so the pool page keeps the others' check keys only
    const keys = []; for (let k = from + 2n; keys.length < 255; k += 71n) keys.push(k);
    const e = await card().engine(4, 64), other = await card().engine(4, 32);
    let bad = 0, tried = 0, kept = 0;
    for (const at of [0.2, 0.45, 0.7, 0.95]) {
      let n = 0;
      const a = await run(e, from, M, keys, { stopOn: (x) => Number(x.checked) >= at * Number(x.total) && ++n >= 1 });
      if (!a.pos) continue;
      for (const [eng, label] of [[e, 'same shape'], [other, 'another shape']]) {
        const b = await run(eng, from, M, keys, { resume: a.pos });
        const to = from + BigInt(M) - 1n, want = keys.filter((k) => eng.again(from, to, a.pos, k, 288)), got = [...b.got.keys()];
        tried++; kept += keys.length - want.length;
        if (b.err || want.length !== got.length || want.some((k) => !b.got.has(k))) { bad++; console.log('    ' + label + ' at ' + at + ': again() names ' + want.length + ', found ' + got.length); }
      }
    }
    ok(tried >= 6 && !bad, `${tried} resumes (stopped at 20% to 95%, of this shape and another): the keys found after each are exactly the ones again() names (${kept} kept from before the pos in all)`);
    ok(e.again(from, from + BigInt(M) - 1n, null, from + 5n) && e.again(from, from + BigInt(M) - 1n, { chunk: '0', done: 0, shape: e.shape(from, from + BigInt(M) - 1n, 288) }, from, 288), 'a search from its start (no pos, or a pos at the start) walks every key again: a restarted piece keeps no check key');
  }

  console.log('the walk\'s length from the measured step (a step longer than the pace\'s target)');
  {
    // a card whose step takes 150 ms against a pace of 60 ms a dispatch: the pace stays at 1 step, and the step time
    // it gives (60 ms) would make walks 2.5 times longer than meant. The engine must learn the step it measures
    clock.real = true;
    const slow = card({ realStep: true, stepMs: 150 });
    const e = await slow.engine(4, 64);
    await run(e, from, 4 * 9 * 64, 0, { segMax: 36 });
    const learnt = e.stepMs;
    // then a long piece: the first walk ends (its pos moves) after about 2 s of steps, not 2.5 times that
    const t0 = Date.now(); let first = null;
    await run(e, from, 400 * 9 * 64, 0, { segMax: 3600, stopOn: (x) => { if (x.pos.done > 0 && first == null) { first = { done: x.pos.done, ms: Date.now() - t0 }; return true; } return false; } });
    ok(learnt >= 140 && learnt < 400, 'the step time learnt is the one measured: ' + Math.round(learnt) + ' ms (each step 150 ms, the pace 60 ms a dispatch)');
    ok(first && first.done <= 16, 'the next walk is sized by it: its pos moved after ' + (first ? first.done + ' steps, ' + (first.ms / 1000).toFixed(1) + ' s' : 'never'));
    clock.real = false;
  }

  console.log('tune(): one slow reading does not pick the shape');
  {
    // the ladder's true speeds grow up to its fifth shape; the first reading of the third comes in slow (a card
    // shared for a moment): it must not end the climb there
    const e = await card().engine(4, 64), speed = [100, 180, 260, 300, 330, 331, 332, 333, 334].map((x) => x * 1e6);
    let calls = 0, i = -1;
    e.tryShape0 = async function (K, T) { i = globalThis.BBGpu.ladder.findIndex((x) => x[0] === K && x[1] === T); calls = 0; this.K = K; this.threads = T; return true; };
    e.reshape = function (K, T) { this.K = K; this.threads = T; };
    e.bench0 = async function () { calls++; return i === 2 && calls === 1 ? 120e6 : speed[i]; };
    const best = await e.tune({ warm: 0 });
    ok(best.K === globalThis.BBGpu.ladder[4][0] && best.threads === globalThis.BBGpu.ladder[4][1], 'picked ' + best.K + '/' + best.threads + ' at ' + best.rate / 1e6 + ' M keys/s (the fastest: ' + globalThis.BBGpu.ladder[4].join('/') + ')');
  }

  console.log('the probe and the sentinels are not hits');
  r = await run(clean, (1n << 50n) + 5n, 4608, 0);
  ok(!r.err && r.got.size === 0 && !r.extra.length && r.checks.length === 0, 'a range with no target in it: nothing reported, no check failed');

  const au = cleanCard.audit();
  ok(au.dispatches > 100 && au.bad === 0 && covered(cleanWatch), `the sound card's ${au.dispatches} search and probe dispatches each saw the sieve bits of the targets and of the sentinels in the table, no more and no fewer (${au.bad} did not); every lane covered in each of its ${cleanWatch.walks.length} walks`);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('  FAIL ' + (e && e.stack || e)); process.exit(1); });
