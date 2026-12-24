// BPRX shadow mode (bitcoin/puzzle/BPRX.md draft 4.5, on branch bprx): the pool asks the clients that can for the
// fingerprint node of each block they search, keeps the nodes, builds a weekly BPRX record of its credited work (the
// commitment, the picks, the proof job, the openings, the signature) and checks it as a follower would. Nothing is
// published and nothing here touches crediting: a report is credited or not exactly as without this module.
//
// On only with POOL_BPRX=1. Then:
//  - a lease answer carries `bprx: { v, N, origin, prefix, node_bits }`: the client counts, per chunk of 2^16 keys, the
//    keys whose hash160 starts with the 12-bit prefix and XORs their hash160s; once its block is searched it makes the
//    chunks' leaves, their Merkle tree and reports the root: `bprx: { nodes: [hex] }`, one per piece (2^node_bits keys
//    each: a whole piece) or one per slice of a run of slices, in order;
//  - a lease asked with `bprx_proof: true` may instead get a proof task (`kind: 'proof'`): search the block again and
//    report, for each chunk in `picks`, the path from its leaf to the block's node (`bprx: { paths: { chunk: [hex] } }`);
//  - a window of WINDOW_DAYS is built DELAY_DAYS after its end: its credited pieces and slices with a node form one
//    committed set, those without one an uncommitted set (the keys of a find's piece are never in it: its lease is not
//    'done'). Records, their reports and the feed's state go to DATA_DIR/bprx/.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('./bprx4/proto.js');
const S = B.S;
const SCAN = require('./bprx4/scan.js');

const Z32 = B.Z32, K = 16n;
const hex32 = (t) => typeof t === 'string' && /^[0-9a-f]{64}$/i.test(t);
const big = (x) => BigInt(x);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The root of a sparse tree from nodes at any heights (`stored`: [{ h, pos, node }], aligned, none over another) by
// sorted arrays level by level (no maps of every node: millions of nodes fit). want: Set of 'd:pos' whose values to
// keep (absent positions are empty: 32 zero bytes). Returns { root, got: Map 'd:pos' -> node }
function levelFold(stored, height, want) {
  const byH = new Map();
  for (const s of stored) { if (!byH.has(s.h)) byH.set(s.h, []); byH.get(s.h).push({ pos: s.pos, v: s.node }); }
  for (const a of byH.values()) a.sort((x, y) => cmp(x.pos, y.pos));
  const got = new Map();
  let cur = [];
  for (let d = 0; d <= height; d++) {
    const inc = byH.get(d);
    if (inc) {
      const m = [];
      let i = 0, j = 0;
      while (i < cur.length || j < inc.length) {
        if (j >= inc.length || (i < cur.length && cur[i].pos < inc[j].pos)) m.push(cur[i++]);
        else if (i >= cur.length || inc[j].pos < cur[i].pos) m.push(inc[j++]);
        else throw new Error('bprx-shadow: two nodes at height ' + d + ', position ' + inc[j].pos);
      }
      cur = m;
    }
    if (want && want.size) for (const e of cur) { const k = d + ':' + e.pos; if (want.has(k)) got.set(k, e.v); }
    if (d === height) break;
    const next = [];
    for (let i = 0; i < cur.length; i++) {
      const e = cur[i], par = e.pos >> 1n;
      if ((e.pos & 1n) === 0n) {
        const r = i + 1 < cur.length && cur[i + 1].pos === e.pos + 1n ? cur[++i].v : Z32;
        next.push({ pos: par, v: B.nodeOf(e.v, r) });
      } else next.push({ pos: par, v: B.nodeOf(Z32, e.v) });
    }
    cur = next;
  }
  if (cur.length > 1 || (cur.length === 1 && cur[0].pos !== 0n)) throw new Error('bprx-shadow: nodes outside the tree');
  return { root: cur.length ? cur[0].v : Z32, got };
}

function createShadow(o) {
  const db = o.db, envNum = o.envNum;
  const ON = envNum('POOL_BPRX', 0, 0, 1, true) === 1;
  const Q = envNum('POOL_BPRX_Q', 5000, B.Q_MIN, B.Q_MAX, true);
  const WINDOW = envNum('POOL_BPRX_WINDOW_DAYS', 7, 1 / 1440, 365) * 86400;
  const DELAY = envNum('POOL_BPRX_DELAY_DAYS', 3, 0, 365) * 86400;
  // windows on a fixed grid from EPOCH (default: Monday 2026-12-28 00:00 UTC); work credited before it is not in any
  const EPOCH = envNum('POOL_BPRX_EPOCH', Date.UTC(2026, 11, 28) / 1000, 0, 1e11, true);
  const PROOF_TTL = envNum('POOL_BPRX_PROOF_MINUTES', 90, 1, 1440, true) * 60;
  const PROOF_DAYS = envNum('POOL_BPRX_PROOF_DAYS', 3, 0, 365) * 86400;   // a window still unproven then: given up
  const THREADS = envNum('POOL_BPRX_THREADS', 0, 0, 256, true) || undefined;
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const dir = path.join(o.dataDir, 'bprx');
  const scan = o.scan || ((base, chunks, prefix) => SCAN.scanMany(base, chunks, prefix, THREADS));
  if (!ON) return { on: false, leaseInfo: () => undefined, credited() {}, proofLease: () => null, proofReport: null, tick: async () => null, stats: () => ({ on: false }) };

  // the feed's key: POOL_BPRX_KEY (hex, 32 bytes) or DATA_DIR/bprx-key, made at the first start
  const seed = o.loadKey('POOL_BPRX_KEY', 'bprx-key', (t) => hex32(t), () => crypto.randomBytes(32).toString('hex'));
  const signer = B.L.signer(seed), origin = signer.pub;

  db.exec(`CREATE TABLE IF NOT EXISTS bprx_nodes (lease TEXT, k INTEGER, puzzle INTEGER, j0 TEXT, h INTEGER, node BLOB, who TEXT, addr TEXT, at INTEGER, PRIMARY KEY (lease, k));
    CREATE INDEX IF NOT EXISTS bprx_nodes_at ON bprx_nodes (puzzle, at);
    CREATE TABLE IF NOT EXISTS bprx_windows (puzzle INTEGER, w INTEGER, seq INTEGER, status TEXT, made INTEGER, done INTEGER, dropped TEXT, PRIMARY KEY (puzzle, w));
    CREATE TABLE IF NOT EXISTS bprx_proofs (id TEXT PRIMARY KEY, puzzle INTEGER, w INTEGER, j0 TEXT, h INTEGER, picks TEXT, status TEXT, who TEXT, addr TEXT, lease_who TEXT,
      lease_addr TEXT, issued INTEGER, expires INTEGER, paths TEXT, tries INTEGER DEFAULT 0, done INTEGER, excl TEXT);
    CREATE INDEX IF NOT EXISTS bprx_proofs_open ON bprx_proofs (status, puzzle, w);
    CREATE TABLE IF NOT EXISTS bprx_claimed (puzzle INTEGER, seq INTEGER, a TEXT, b TEXT);
    CREATE INDEX IF NOT EXISTS bprx_claimed_p ON bprx_claimed (puzzle, seq);`);

  const info = new Map();
  function leaseInfo(puzzle, size, slice) {
    const bits = BigInt(size).toString(2).length - 1;
    if (bits < 16 || (1n << BigInt(bits)) !== BigInt(size)) return undefined;   // blocks of whole chunks only
    if (!info.has(puzzle)) info.set(puzzle, { v: 1, N: puzzle, origin: origin.toString('hex'), prefix: B.prefixHex(B.candPrefix(origin, puzzle)) });
    return Object.assign({ node_bits: bits, nodes: slice || 1 }, info.get(puzzle));
  }

  // a credited report: its nodes, if any and well formed, kept. l: the lease row; from: its first key; size: the keys
  // of each block (a piece, or one slice); n: blocks (1, or the slices of a run)
  const putNode = db.prepare('INSERT OR REPLACE INTO bprx_nodes (lease, k, puzzle, j0, h, node, who, addr, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  let counts = { reports: 0, withNodes: 0, badNodes: 0 };
  function credited(l, body, from, size, n, at) {
    counts.reports++;
    const x = body && body.bprx;
    if (!x || !Array.isArray(x.nodes)) return;
    const bits = BigInt(size).toString(2).length - 1;
    if (bits < 16 || x.nodes.length !== n || !x.nodes.every(hex32)) { counts.badNodes++; return; }
    const base = 1n << BigInt(l.puzzle - 1), j0 = (from - base) >> K;
    x.nodes.forEach((h, k) => putNode.run(l.id, k, l.puzzle, (j0 + (BigInt(k) << BigInt(bits - 16))).toString(), bits - 16, Buffer.from(h, 'hex'), l.who || null, l.addr || null, at));
    counts.withNodes++;
  }

  // ---------- proof tasks ----------
  // a lease asked with bprx_proof: an open task of a block another searcher reported, if any
  function proofLease(body, who, addr) {
    const t = now();
    db.prepare("UPDATE bprx_proofs SET status = 'open', lease_who = NULL, lease_addr = NULL WHERE status = 'leased' AND expires < ?").run(t);
    // never the searcher of the block, nor one who already answered for it (a dispute needs a second, unrelated one)
    const p = db.prepare("SELECT * FROM bprx_proofs WHERE status = 'open' AND COALESCE(who, '') <> ? AND COALESCE(addr, '') <> ? AND instr(COALESCE(excl, ''), ?) = 0 AND instr(COALESCE(excl, ''), ?) = 0 ORDER BY issued, id LIMIT 1")
      .get(who || '', addr || '', '|' + (who || '-') + '|', '|' + (addr || '-') + '|');
    if (!p) return null;
    db.prepare("UPDATE bprx_proofs SET status = 'leased', lease_who = ?, lease_addr = ?, expires = ?, tries = tries + 1 WHERE id = ?").run(who || null, addr || null, t + PROOF_TTL, p.id);
    const base = 1n << BigInt(p.puzzle - 1), from = base + (big(p.j0) << K), to = from + (1n << BigInt(p.h + 16)) - 1n;
    return {
      lease: p.id, kind: 'proof', puzzle: p.puzzle, from: '0x' + from.toString(16), to: '0x' + to.toString(16), keys: Number(to - from + 1n),
      picks: JSON.parse(p.picks), expires: t + PROOF_TTL, bprx: Object.assign({ node_bits: p.h + 16, nodes: 1 }, leaseInfo(p.puzzle, to - from + 1n, 1)),
    };
  }
  function proofReport(body) {
    const p = db.prepare('SELECT * FROM bprx_proofs WHERE id = ?').get(String(body.lease || ''));
    if (!p) return [404, { error: 'no such lease' }];
    if (p.status !== 'leased') return [409, { error: 'this proof task is ' + p.status }];
    const paths = body.bprx && body.bprx.paths, picks = JSON.parse(p.picks);
    if (!paths || typeof paths !== 'object' || !picks.every((c) => Array.isArray(paths[c]) && paths[c].length === p.h && paths[c].every(hex32))) return [400, { error: 'bprx.paths: for each pick, ' + p.h + ' nodes (hex)' }];
    const keep = {}; for (const c of picks) keep[c] = paths[c].map((x) => x.toLowerCase());
    db.prepare("UPDATE bprx_proofs SET status = 'done', paths = ?, done = ? WHERE id = ?").run(JSON.stringify({ by: p.lease_who, addr: p.lease_addr, paths: keep, prev: p.paths ? JSON.parse(p.paths) : null }), now(), p.id);
    return [200, { ok: true, credited: 0 }];
  }

  // ---------- windows ----------
  fs.mkdirSync(path.join(dir, 'records'), { recursive: true });
  const statePath = (puzzle) => path.join(dir, `feed-${puzzle}.json`);
  const feedOf = (puzzle) => { try { return JSON.parse(fs.readFileSync(statePath(puzzle), 'utf8')); } catch (_) { return { seq: 0, prev: '00'.repeat(32) }; } };
  const claimedSet = (puzzle) => S.norm(db.prepare('SELECT a, b FROM bprx_claimed WHERE puzzle = ?').all(puzzle).map((r) => [big(r.a), big(r.b)]));
  const windowOf = (t) => Math.floor((t - EPOCH) / WINDOW);

  // the window's blocks: [{ j0, h, node | null, who, addr, a, b }] (a, b: key offsets), the earlier claims left out
  function blocksOf(puzzle, w, claimed) {
    const t0 = EPOCH + w * WINDOW, t1 = t0 + WINDOW, base = 1n << BigInt(puzzle - 1), out = [];
    const nodes = new Map();
    for (const r of db.prepare('SELECT lease, k, j0, h, node FROM bprx_nodes WHERE puzzle = ? AND at >= ? AND at < ?').iterate(puzzle, t0, t1)) nodes.set(r.lease + ':' + r.k, r);
    for (const l of db.prepare("SELECT * FROM leases WHERE puzzle = ? AND status = 'done' AND done_at >= ? AND done_at < ?").iterate(puzzle, t0, t1)) {
      const { from, to } = o.piece(l), n = l.sub == null ? 1 : (l.subn || 1), size = (to - from + 1n) / BigInt(n);
      for (let k = 0; k < n; k++) {
        const a = from - base + BigInt(k) * size, b = a + size;
        if (S.overlaps(claimed, a, b)) continue;
        const nd = nodes.get(l.id + ':' + k);
        const bits = size.toString(2).length - 1;
        out.push({ a, b, j0: a >> K, h: bits - 16, node: nd && nd.h === bits - 16 ? Buffer.from(nd.node) : null, who: l.who, addr: l.addr, chunkable: bits >= 16 && (a & 0xffffn) === 0n });
      }
    }
    out.sort((x, y) => cmp(x.a, y.a));
    return out;
  }

  let building = null, last = null;
  async function tick() {
    if (building) return building;
    building = (async () => {
      try {
        for (const puzzle of o.puzzles()) {
          const fd = feedOf(puzzle);
          const done = db.prepare('SELECT MAX(w) AS w FROM bprx_windows WHERE puzzle = ? AND status IN (\'done\', \'given up\')').get(puzzle).w;
          const w = done == null ? windowOf(Math.max(EPOCH, o.firstCredit ? o.firstCredit(puzzle) || EPOCH : EPOCH)) : done + 1;
          if (w < 0 || EPOCH + (w + 1) * WINDOW + DELAY > now()) continue;
          last = await buildWindow(puzzle, w, fd);
        }
      } catch (e) { console.error('bprx-shadow:', e.stack || e.message); last = { error: e.message }; }
      finally { building = null; }
      return last;
    })();
    return building;
  }

  async function buildWindow(puzzle, w, fd) {
    const t = now(), sp = B.space(puzzle), base = sp.base, prefix = B.candPrefix(origin, puzzle);
    const claimed = claimedSet(puzzle);
    let blocks = blocksOf(puzzle, w, claimed);
    const report = { puzzle, window: w, from: EPOCH + w * WINDOW, to: EPOCH + (w + 1) * WINDOW, blocks: blocks.length, built: t, tries: [] };
    db.prepare('INSERT OR IGNORE INTO bprx_windows (puzzle, w, seq, status, made) VALUES (?, ?, ?, ?, ?)').run(puzzle, w, fd.seq + 1, 'proving', t);
    // accounts dropped from this window so far (kept across ticks while its proofs come in)
    const dropped = new Set(JSON.parse(db.prepare('SELECT dropped FROM bprx_windows WHERE puzzle = ? AND w = ?').get(puzzle, w).dropped || '[]'));
    for (let tryNo = 1; tryNo <= 8; tryNo++) {
      const acct = (x) => x.addr || x.who || '';
      const com = blocks.filter((x) => x.node && x.chunkable && !dropped.has(acct(x)));
      const unc = blocks.filter((x) => !(x.node && x.chunkable) && !dropped.has(acct(x)));
      const comSet = S.norm(com.map((x) => [x.a, x.b])), uncSet = S.norm(unc.map((x) => [x.a, x.b]));
      const parts = [];
      if (com.length) parts.push({ kind: 'set', set: comSet, committed: true });
      if (unc.length) parts.push({ kind: 'set', set: uncSet, committed: false });
      if (!parts.length) { finish(puzzle, w, 'done', Object.assign(report, { empty: true })); return report; }
      const partsBody = B.encodeParts(sp, parts);
      const rec = { type: B.TYPE.delta, src: origin, origin, N: puzzle, seq: fd.seq + 1, prev: Buffer.from(fd.prev, 'hex'), time: report.to };
      const height = sp.bits - 16;
      const tf = Date.now();
      const stored = com.map((x) => ({ h: x.h, pos: x.j0 >> BigInt(x.h), node: x.node }));
      let root = Z32, picks = [], commitBody = null;
      if (com.length) {
        root = levelFold(stored, height, null).root;
        commitBody = Buffer.concat([varb(1), root, varb(Q)]);
        const resolved = B.resolveParts(sp, parts, claimed).filter((r) => r.p.committed);
        const d = B.drawPicks(B.seedOf(B.headBytes(rec), partsBody, commitBody), resolved, Q);
        if (!d.ok) { report.tries.push({ try: tryNo, uncommitted: true }); picks = null; } else picks = d.picks;
      }
      const tryRep = { try: tryNo, committed: com.length, uncommitted: unc.length, foldMs: Date.now() - tf, root: root.toString('hex') };
      report.tries.push(tryRep);
      let openings = null, own = new Map();
      if (picks && picks.length) {
        // the proof job: own leaves of every picked chunk, and the path of each from a searcher other than its block's
        const ts = Date.now();
        const uniq = [...new Set(picks.map((p) => p.j.toString()))].map(BigInt);
        own = await scan(base, uniq, prefix);
        tryRep.ownChunks = uniq.length; tryRep.scanMs = Date.now() - ts;
        const leaf = (j) => { const r = own.get(j); return B.leafOf(origin, puzzle, j, r.n, r.x); };
        const blockOf = (j) => { let lo = 0, hi = com.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (com[m].j0 <= j) lo = m; else hi = m - 1; } return com[lo]; };
        const byBlock = new Map();
        for (const p of picks) { const b = blockOf(p.j); const k = b.j0.toString(); if (!byBlock.has(k)) byBlock.set(k, { b, chunks: new Set() }); byBlock.get(k).chunks.add(p.j.toString()); }
        tryRep.blocks = byBlock.size;
        const paths = await proofs(puzzle, w, byBlock, leaf, tryRep);
        if (paths === null) { finish(puzzle, w, 'proving', report); return report; }   // waiting for searchers
        if (paths.timeout) {
          db.prepare("DELETE FROM bprx_proofs WHERE puzzle = ? AND w = ?").run(puzzle, w);
          finish(puzzle, w, 'given up', Object.assign(report, { error: 'no proof for ' + paths.timeout + ' picked blocks within ' + PROOF_DAYS / 86400 + ' days' }));
          return report;
        }
        if (paths.bad.length) {
          for (const b of paths.bad) dropped.add(acct(b));
          db.prepare('UPDATE bprx_windows SET dropped = ? WHERE puzzle = ? AND w = ?').run(JSON.stringify([...dropped]), puzzle, w);
          tryRep.falseNodes = paths.bad.length; tryRep.dropped = [...dropped].map((x) => String(x).slice(0, 8));
          db.prepare("DELETE FROM bprx_proofs WHERE puzzle = ? AND w = ?").run(puzzle, w);
          continue;
        }
        // the openings: no fail entry (false nodes were dropped); the walk's nodes above the blocks from a second fold
        const known = new Map([[0, new Map()]]);
        for (const p of picks) known.get(0).set(p.pos, leaf(p.j));
        const want = new Set();
        B.walk(height, new Map([[0, new Map(known.get(0))]]), (d, pos) => { want.add(d + ':' + pos); return Z32; });
        const got = levelFold(stored, height, want).got;
        const needed = [];
        const r2 = B.walk(height, known, (d, pos) => { const k = d + ':' + pos; const v = paths.below.get(k) || got.get(k) || Z32; needed.push(v); return v; });
        if (!r2.equals(root)) throw new Error('bprx-shadow: the openings do not rebuild the root');
        openings = Buffer.concat([varb(0), B.encodeProof(needed)]);
      }
      const sections = [[B.TAG.parts, partsBody]];
      if (commitBody) sections.push([B.TAG.commit, commitBody], [B.TAG.openings, openings || varb(0)]);
      const bytes = B.encodeRecord(rec, signer, sections);
      // checked as a follower would (the true leaves from the scan above)
      let verdict = null;
      if (com.length) {
        const search = (s, org, chunks) => new Map(chunks.map((j) => { const r = own.get(j); return [j, B.leafOf(org, s.N, j, r.n, r.x)]; }));
        verdict = B.judge(bytes, { seq: rec.seq, prev: rec.prev, state: claimed, src: origin }, S.EMPTY, { search });
      }
      const id = B.L.recordId(bytes.subarray(0, bytes.length - 64));
      fs.writeFileSync(path.join(dir, 'records', `${puzzle}-${rec.seq}.bin`), bytes);
      const keys = S.union(comSet, uncSet);
      const ins = db.prepare('INSERT INTO bprx_claimed (puzzle, seq, a, b) VALUES (?, ?, ?, ?)');
      for (const [a, b] of S.pairs(keys)) ins.run(puzzle, rec.seq, a.toString(), b.toString());
      fs.writeFileSync(statePath(puzzle), JSON.stringify({ seq: rec.seq, prev: id.toString('hex') }));
      Object.assign(report, {
        seq: rec.seq, id: id.toString('hex'), bytes: bytes.length, partsBytes: partsBody.length, openingsBytes: openings ? openings.length : 0,
        keysCommitted: S.total(comSet).toString(), keysUncommitted: S.total(uncSet).toString(), droppedAccounts: dropped.size,
        verdict: verdict && { verdict: verdict.verdict, phi: verdict.phi, lambda: verdict.lambda, m: verdict.m, reason: verdict.reason },
      });
      finish(puzzle, w, 'done', report);
      return report;
    }
    finish(puzzle, w, 'given up', Object.assign(report, { error: 'no clean commitment in 8 tries' }));
    return report;
  }

  // the paths of the picked chunks: tasks for searchers until every block has one (null: still waiting). A block whose
  // path does not rebuild its node with the producer's own leaf goes to a second searcher; two that agree with each
  // other and not with the node make it false ({ bad }); a lone mismatch waits for the second (4.6)
  async function proofs(puzzle, w, byBlock, leaf, rep) {
    const t = now();
    const rows = new Map(db.prepare('SELECT * FROM bprx_proofs WHERE puzzle = ? AND w = ?').all(puzzle, w).map((r) => [r.j0, r]));
    const ins = db.prepare("INSERT INTO bprx_proofs (id, puzzle, w, j0, h, picks, status, who, addr, issued) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)");
    for (const [k, { b, chunks }] of byBlock) if (!rows.has(k)) ins.run('bp-' + crypto.randomBytes(12).toString('hex'), puzzle, w, k, b.h, JSON.stringify([...chunks].map((c) => (BigInt(c) - b.j0).toString())), b.who || null, b.addr || null, t);
    const below = new Map(), bad = [];
    let waiting = 0;
    for (const [k, { b, chunks }] of byBlock) {
      const r = db.prepare('SELECT * FROM bprx_proofs WHERE puzzle = ? AND w = ? AND j0 = ?').get(puzzle, w, k);
      if (r.status !== 'done') { waiting++; continue; }
      const res = JSON.parse(r.paths), check = (ps) => [...chunks].every((c) => climb(BigInt(c), b, ps[(BigInt(c) - b.j0).toString()], leaf, null));
      if (check(res.paths)) { for (const c of chunks) climb(BigInt(c), b, res.paths[(BigInt(c) - b.j0).toString()], leaf, below); continue; }
      // a mismatch: a second, unrelated searcher (its first answer kept in `prev`)
      if (!res.prev) {
        db.prepare("UPDATE bprx_proofs SET status = 'open', paths = ?, excl = COALESCE(excl, '') || ? WHERE id = ?").run(JSON.stringify(res), '|' + (res.by || '-') + '|' + (res.addr || '-') + '|', r.id);
        waiting++; rep.disputes = (rep.disputes || 0) + 1; continue;
      }
      const same = [...chunks].every((c) => { const x = (BigInt(c) - b.j0).toString(); return JSON.stringify(res.paths[x]) === JSON.stringify(res.prev.paths[x]); });
      if (same) bad.push(b); else { db.prepare("UPDATE bprx_proofs SET status = 'open', paths = NULL WHERE id = ?").run(r.id); waiting++; }
    }
    rep.proofsWaiting = waiting;
    if (waiting && now() - (EPOCH + (w + 1) * WINDOW + DELAY) < PROOF_DAYS) return null;
    if (waiting) return { timeout: waiting };
    return { below, bad };
  }
  // the climb from a picked chunk's own leaf along a path to its block's node: true if it rebuilds the node; the
  // nodes met go into `below` ('d:pos', positions in the set tree = chunk numbers)
  function climb(j, b, p, leaf, below) {
    if (!Array.isArray(p) || p.length !== b.h) return false;
    let v = leaf(j), pos = j;
    for (let d = 0; d < b.h; d++) {
      const sib = Buffer.from(p[d], 'hex');
      if (below) { below.set(d + ':' + pos, v); below.set(d + ':' + (pos ^ 1n), sib); }
      v = (pos & 1n) === 0n ? B.nodeOf(v, sib) : B.nodeOf(sib, v);
      pos >>= 1n;
    }
    return v.equals(b.node);
  }
  function finish(puzzle, w, status, report) {
    db.prepare('UPDATE bprx_windows SET status = ?, done = ? WHERE puzzle = ? AND w = ?').run(status, now(), puzzle, w);
    if (status !== 'proving') db.prepare('DELETE FROM bprx_proofs WHERE puzzle = ? AND w = ?').run(puzzle, w);   // its tasks are over
    fs.writeFileSync(path.join(dir, `window-${puzzle}-${w}.json`), JSON.stringify(report, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 1));
  }
  const varb = (n) => { const a = []; S.putVar(a, n); return Buffer.from(a); };

  function stats() {
    return {
      on: true, origin: origin.toString('hex'), counts, last,
      nodes: db.prepare('SELECT COUNT(*) AS n FROM bprx_nodes').get().n,
      proofs: db.prepare('SELECT status, COUNT(*) AS n FROM bprx_proofs GROUP BY status').all(),
      windows: db.prepare('SELECT puzzle, w, seq, status FROM bprx_windows ORDER BY made DESC LIMIT 8').all(),
    };
  }
  return { on: true, origin, leaseInfo, credited, proofLease, proofReport, tick, stats, levelFold };
}

module.exports = { createShadow, levelFold };
