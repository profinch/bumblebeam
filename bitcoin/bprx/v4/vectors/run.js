'use strict';
// Runs ../bprx4.js on the inputs of cases.json alone (no native search: each case carries its truth table) and returns
// the results in the form of expected.json. Used by tests/vectors.test.js; `node run.js [out.json]` writes them.
const fs = require('fs');
const path = require('path');
const B = require('../bprx4.js');
const { S, L } = B;

const hex = (b) => Buffer.from(b).toString('hex');
const setIn = (pairs) => S.norm(pairs.map(([a, b]) => [BigInt(a), BigInt(b)]));
function searchFrom(truth) {
  const t = new Map(truth.map((e) => [e.j, e]));
  return (sp, origin, chunks) => {
    const m = new Map();
    for (const j of chunks) {
      const e = t.get(String(j));
      if (!e) throw new Error('no truth for chunk ' + j);
      m.set(j, B.leafOf(origin, sp.N, j, e.n, Buffer.from(e.x, 'hex')));
    }
    return m;
  };
}

function runCase(c) {
  if (c.kind === 'produce') {
    const s = L.signer(c.feed.ed25519_seed);
    const f = { signer: s, origin: s.pub, N: c.feed.N, seq: c.feed.seq, prev: Buffer.from(c.feed.prev, 'hex'), state: setIn(c.feed.state) };
    const sp = B.space(f.N);
    const body = Buffer.from(c.parts_body, 'hex');
    const parts = B.decodeParts(sp, body);
    if (!B.encodeParts(sp, parts).equals(body)) throw new Error(c.name + ': this encoder writes other parts bytes than the case gives');
    const store = c.store.map((b) => ({ j0: BigInt(b.j0), h: b.h, node: Buffer.from(b.node, 'hex'), account: 'a' }));
    const w = B.produce(f, parts, store, c.q, c.feed.time, { search: searchFrom(c.truth) });
    const rec = B.decodeRecord(w.bytes);
    const commitBody = rec.sections.get(B.TAG.commit), openings = rec.sections.get(B.TAG.openings);
    const committed = B.resolveParts(sp, parts, f.state).filter((r) => r.p.committed);
    const seed = B.seedOf(rec.head, body, commitBody);
    const { picks } = B.drawPicks(seed, committed, c.q);
    const pc = { i: 0 }, k = S.getVar(commitBody, pc), roots = [];
    for (let i = 0; i < k; i++) { roots.push(hex(commitBody.subarray(pc.i, pc.i + 32))); pc.i += 32; }
    const po = { i: 0 }, nf = S.getVar(openings, po), fails = [];
    for (let i = 0; i < nf; i++) { const idx = S.getVar(openings, po), H = S.getVar(openings, po); fails.push({ pick: idx, H, node: hex(openings.subarray(po.i, po.i + 32)) }); po.i += 32; }
    return {
      name: c.name, origin: hex(f.origin), prefix: B.prefixHex(B.candPrefix(f.origin, f.N)),
      part_roots: roots, record_root: hex(B.recordRoot(roots.map((r) => Buffer.from(r, 'hex')))),
      seed: hex(seed), picks_first: picks.slice(0, 16).map((p) => ({ part: p.part, slot: String(p.slot), j: String(p.j) })),
      picks_sha256: hex(B.sha(Buffer.from(picks.map((p) => p.part + ':' + p.slot).join(',')))),
      fails, openings_bytes: openings.length, openings_sha256: hex(B.sha(openings)), record: hex(w.bytes), id: hex(w.id),
    };
  }
  const fs0 = c.feed_state;
  const v = B.judge(Buffer.from(c.record, 'hex'), { seq: fs0.seq, prev: Buffer.from(fs0.prev, 'hex'), state: setIn(fs0.state) }, setIn(c.held), { eps: c.eps, search: searchFrom(c.truth) });
  const e = { name: c.name, verdict: v.verdict };
  if (v.phi !== undefined) Object.assign(e, { q: v.q, m: v.m, phi: Number(v.phi.toFixed(6)), lambda: Number(v.lambda.toFixed(9)) });
  return e;
}
const runAll = (file = path.join(__dirname, 'cases.json')) => JSON.parse(fs.readFileSync(file, 'utf8')).cases.map(runCase);

// differences between two result lists (phi within 1e-6, lambda within 1e-9; everything else exact)
function diff(want, got) {
  const out = [];
  want.forEach((w, i) => {
    const g = got[i] || {};
    if (g.name !== w.name) { out.push(`${w.name}: missing (got ${g.name})`); return; }
    for (const k of Object.keys(w)) {
      if (k === 'phi' && Math.abs(w[k] - g[k]) <= 1e-6) continue;
      if (k === 'lambda' && Math.abs(w[k] - g[k]) <= 1e-9) continue;
      if (JSON.stringify(w[k]) !== JSON.stringify(g[k])) out.push(`${w.name}.${k}: want ${JSON.stringify(w[k]).slice(0, 120)} got ${JSON.stringify(g[k]).slice(0, 120)}`);
    }
  });
  if (got.length !== want.length) out.push(`results: want ${want.length}, got ${got.length}`);
  return out;
}

module.exports = { runAll, runCase, diff };
if (require.main === module) {
  const r = runAll();
  if (process.argv[2]) fs.writeFileSync(process.argv[2], JSON.stringify({ results: r }, null, 1) + '\n');
  const d = diff(JSON.parse(fs.readFileSync(path.join(__dirname, 'expected.json'), 'utf8')).results, r);
  console.log(d.length ? d.join('\n') : `all ${r.length} cases match expected.json`);
}
