// BPRX shadow mode (bitcoin/puzzle/BPRX.md draft 4.5): the pool asks the clients that can for the
// fingerprint node of each block they search, keeps the nodes, builds a weekly BPRX record of its credited work (the
// commitment, the picks, the proof job, the openings, the signature) and checks it as a follower would. Nothing is
// published and nothing here touches crediting: a report is credited or not exactly as without this module.
//
// On only with POOL_BPRX=1. Then:
//  - a lease answer carries `bprx: { v, N, origin, prefix, node_bits, nodes }` and a report may carry `bprx: { nodes }`
//    (BPRX-CLIENTS.md);
//  - a lease asked with `bprx_proof: true` by a searcher with credited work may get a proof task instead (`kind:
//    'proof'`, a lease id of its own each time it is handed out): search a block again, report each pick's path;
//  - a window of WINDOW_DAYS is built DELAY_DAYS after its end, one step a tick (bprx-build.js, on a worker thread):
//    commit (its blocks frozen at the first), proving (proof tasks; the pool's own search of the picked chunks, once),
//    record (signed, judged, kept in DATA_DIR/bprx/). A false node (AGREE searchers unrelated to each other and to the
//    block's own searcher agree on a path that does not rebuild it) drops its account and the window is committed
//    again; no proof within PROOF_DAYS, or a step that keeps failing (a crash in the middle of one counts): the window
//    is given up. The nodes of a finished window are deleted, and any node older than a window's whole life.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('./bprx4/proto.js');
const SCAN = require('./bprx4/scan.js');
const BUILD = require('./bprx-build.js');

const hex32 = (t) => typeof t === 'string' && /^[0-9a-f]{64}$/i.test(t);
const OFF = { on: false, stop() {}, leaseInfo: () => undefined, credited() {}, proofLease: () => null, proofReport: () => [404, { error: 'no such lease' }], tick: async () => null, stats: () => ({ on: false }), leaseRowOf: () => undefined };

function createShadow(o) {
  const db = o.db, envNum = o.envNum;
  const ON = envNum('POOL_BPRX', 0, 0, 1, true) === 1;
  if (!ON) {
    // off after having been on: nodes older than 30 days go (a restart with the mode off for a while keeps the rest)
    for (const t of ['bprx_nodes', 'bprx_packs']) if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)) batchDelete(db, `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE at < ? LIMIT 5000)`, [Math.floor(Date.now() / 1000) - 30 * 86400], o.stopped);
    return OFF;
  }
  const Q = envNum('POOL_BPRX_Q', 5000, B.Q_MIN, B.Q_MAX, true);
  const WINDOW = envNum('POOL_BPRX_WINDOW_DAYS', 7, 1 / 1440, 365) * 86400;
  const DELAY = envNum('POOL_BPRX_DELAY_DAYS', 3, 0, 365) * 86400;
  // windows on a fixed grid from EPOCH (default: Monday 2026-12-28 00:00 UTC); work credited before it is in none
  const EPOCH = envNum('POOL_BPRX_EPOCH', Date.UTC(2026, 11, 28) / 1000, 0, 1e11, true);
  const PROOF_TTL = envNum('POOL_BPRX_PROOF_MINUTES', 90, 1, 1440, true) * 60;
  const PROOF_DAYS = envNum('POOL_BPRX_PROOF_DAYS', 3, 0, 365) * 86400;
  // the pool's own chunk search: 2 threads by default (it runs beside the API, in its container's memory: ~25 MB each)
  const THREADS = envNum('POOL_BPRX_THREADS', 0, 0, 256, true) || Math.min(2, Math.max(1, Math.floor(require('os').availableParallelism() / 2)));
  // the heap of the worker that freezes, commits and records a window (its typed arrays are outside it)
  const WORKER_MB = envNum('POOL_BPRX_WORKER_MB', 512, 64, 16384, true);
  const JUDGE_MAX = envNum('POOL_BPRX_JUDGE_MAX', 200000, 0, 1e9, true);   // blocks; the reference judge holds BigInt sets
  // a searcher takes proof tasks once it has this many keys credited (default: 256 pieces of 2^33, ~16 minutes of a
  // fast card) and a piece or slice done in the last 7 days
  const PROVER_KEYS = envNum('POOL_BPRX_PROVER_KEYS', 256 * 2 ** 33, 0, 1e30);
  // searchers, unrelated to each other and to the block's own, who must agree on a path that does not rebuild a node
  // before it is called false
  const AGREE = envNum('POOL_BPRX_AGREE', 3, 2, 16, true);
  const TRIES = 8, FAILS = 3, PROOF_PER_MIN = 30;
  const ANSWERS = AGREE + 5;   // answers to a task before it is left stuck
  const TASK_PICKS = 256;      // picks a proof task at most (an answer: ~300 KB at 17 levels); a block with more is split
  const BAN_DAYS = 30;         // a prover whose path went against a proven one gets no proof task this long
  const now = o.now || (() => Math.floor(Date.now() / 1000));
  const dir = path.join(o.dataDir, 'bprx');
  const scan = o.scan || ((base, chunks, prefix) => SCAN.scanMany(base, chunks, prefix, THREADS));
  fs.mkdirSync(path.join(dir, 'records'), { recursive: true });
  // (SQLite's temporary files go to SQLITE_TMPDIR, set by server.js before any database is opened: the data disk)

  // the feed's key: POOL_BPRX_KEY (hex, 32 bytes) or DATA_DIR/bprx-key, made at the first start
  const seed = o.loadKey('POOL_BPRX_KEY', 'bprx-key', (t) => hex32(t), () => crypto.randomBytes(32).toString('hex'));
  const origin = B.L.signer(seed).pub;

  db.exec(`CREATE TABLE IF NOT EXISTS bprx_nodes (lease TEXT, k INTEGER, puzzle INTEGER, h INTEGER, node BLOB, at INTEGER, PRIMARY KEY (lease, k));
    CREATE INDEX IF NOT EXISTS bprx_nodes_at ON bprx_nodes (puzzle, at);
    CREATE INDEX IF NOT EXISTS bprx_nodes_age ON bprx_nodes (at);
    -- a report's nodes in one row, 32 bytes a block (155 bytes a node in bprx_nodes, ~40 here for a pack). bprx_nodes is
    -- written no more; its rows are read until their windows are done
    CREATE TABLE IF NOT EXISTS bprx_packs (lease TEXT PRIMARY KEY, puzzle INTEGER, h INTEGER, nodes BLOB, at INTEGER);
    CREATE INDEX IF NOT EXISTS bprx_packs_at ON bprx_packs (at);
    CREATE TABLE IF NOT EXISTS bprx_windows (puzzle INTEGER, w INTEGER, seq INTEGER, status TEXT, made INTEGER, done INTEGER, dropped TEXT, seed TEXT,
      tries INTEGER DEFAULT 0, fails INTEGER DEFAULT 0, error TEXT, PRIMARY KEY (puzzle, w));
    CREATE TABLE IF NOT EXISTS bprx_proofs (id TEXT PRIMARY KEY, puzzle INTEGER, w INTEGER, seed TEXT, j0 TEXT, h INTEGER, node TEXT, picks TEXT,
      owner_addr TEXT, owner_who TEXT, owner_net TEXT, status TEXT, lease_id TEXT, lease_who TEXT, lease_addr TEXT, lease_net TEXT, expires INTEGER,
      answers TEXT DEFAULT '[]', excl TEXT DEFAULT '', made INTEGER, good INTEGER);
    CREATE INDEX IF NOT EXISTS bprx_proofs_open ON bprx_proofs (status, made);
    CREATE UNIQUE INDEX IF NOT EXISTS bprx_proofs_lease ON bprx_proofs (lease_id);
    CREATE TABLE IF NOT EXISTS bprx_banned (addr TEXT PRIMARY KEY, at INTEGER, why TEXT);
    CREATE TABLE IF NOT EXISTS bprx_proof_leases (lease_id TEXT PRIMARY KEY, puzzle INTEGER, j0 TEXT, h INTEGER, addr TEXT, who TEXT, net TEXT, issued INTEGER, expires INTEGER);`);

  const info = new Map();
  function leaseInfo(puzzle, size, n) {
    const bits = BigInt(size).toString(2).length - 1;
    if (bits < 16 || (1n << BigInt(bits)) !== BigInt(size)) return undefined;   // blocks of whole chunks only
    if (!info.has(puzzle)) info.set(puzzle, { v: 1, N: puzzle, origin: origin.toString('hex'), prefix: B.prefixHex(B.candPrefix(origin, puzzle)) });
    return Object.assign({ node_bits: bits, nodes: n || 1 }, info.get(puzzle));
  }

  // a credited report: its nodes, if any and well formed, kept (l: the lease row; from: its first key; size: the keys
  // of one block; n: its blocks)
  const putNodes = db.prepare('INSERT OR REPLACE INTO bprx_packs (lease, puzzle, h, nodes, at) VALUES (?, ?, ?, ?, ?)');
  const counts = { reports: 0, withNodes: 0, badNodes: 0 };
  function credited(l, body, from, size, n, at) {
    counts.reports++;
    const x = body && body.bprx;
    if (!x || !Array.isArray(x.nodes)) return;
    const bits = BigInt(size).toString(2).length - 1;
    if (bits < 16 || x.nodes.length !== n || !x.nodes.every(hex32)) { counts.badNodes++; return; }
    putNodes.run(l.id, l.puzzle, bits - 16, Buffer.from(x.nodes.join(''), 'hex'), at);
    counts.withNodes++;
  }

  // ---------- proof tasks ----------
  // Taken only by a searcher with PROVER_KEYS keys credited, some in the last 30 days, and not banned; never by the block's own searcher
  // (address, browser or network) nor one who already answered for it; one open task per address, browser or network;
  // PROOF_PER_MIN a minute per network. A task gets a new lease id each time it is handed out, and only that id, before
  // its end (and 10 min of grace), is taken for an answer
  const tok = (s) => '|' + (s || '-') + '|';
  const perMin = new Map();
  let lastSweep = 0;
  function proofLease(body, who, addr, net) {
    const t = now();
    if (t - lastSweep >= 60) {
      lastSweep = t; perMin.clear();
      db.prepare("UPDATE bprx_proofs SET status = 'open', lease_id = NULL, lease_who = NULL, lease_addr = NULL, lease_net = NULL WHERE status = 'leased' AND expires < ?").run(t - 600);
      // proof leases older than the pool keeps given-back pieces (POOL_KEEP_DAYS) go, as such leases do (a find sent
      // for one after that is a support case, as for any pruned lease)
      db.prepare('DELETE FROM bprx_proof_leases WHERE issued < ?').run(t - (o.keepDays || 30) * 86400);
    }
    const k = net || '-', c = perMin.get(k) || 0;
    if (c >= PROOF_PER_MIN) return null;
    perMin.set(k, c + 1);
    if (!addr || db.prepare('SELECT 1 FROM bprx_banned WHERE addr = ? AND at > ?').get(addr, t - BAN_DAYS * 86400)) return null;
    if (!db.prepare("SELECT 1 FROM leases WHERE addr = ? AND status = 'done' AND done_at > ? LIMIT 1").get(addr, t - 7 * 86400)) return null;
    const pl = db.prepare('SELECT keys FROM players WHERE addr = ?').get(addr);
    if (!pl || Number(pl.keys) < PROVER_KEYS) return null;
    if (db.prepare("SELECT 1 FROM bprx_proofs WHERE status = 'leased' AND (lease_addr = ? OR lease_who = ? OR lease_net = ?) LIMIT 1").get(addr, who || '-', net || '-')) return null;
    // a task at random (no searcher can steer itself onto a block it wants to dispute), none of its own searcher's
    // nor of an address merged with it
    const kin = kinOf(addr);
    const p = db.prepare(`SELECT * FROM bprx_proofs WHERE status = 'open' AND COALESCE(owner_addr, '') <> ? AND COALESCE(owner_who, '') <> ? AND COALESCE(owner_net, '') <> ?
      AND instr(excl, ?) = 0 AND instr(excl, ?) = 0 AND instr(excl, ?) = 0 AND (owner_addr IS NULL OR owner_addr NOT IN (SELECT value FROM json_each(?))) ORDER BY random() LIMIT 1`)
      .get(addr, who || '-', net || '-', tok(addr), tok(who), tok(net), JSON.stringify(kin));
    if (!p) return null;
    const lid = 'bp-' + crypto.randomBytes(12).toString('hex');
    db.prepare("UPDATE bprx_proofs SET status = 'leased', lease_id = ?, lease_who = ?, lease_addr = ?, lease_net = ?, expires = ? WHERE id = ?").run(lid, who || null, addr, net || null, t + PROOF_TTL, p.id);
    // every proof lease kept for good (a few thousand a week): a key found while searching one is a find (leaseRow)
    db.prepare('INSERT INTO bprx_proof_leases (lease_id, puzzle, j0, h, addr, who, net, issued, expires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(lid, p.puzzle, p.j0, p.h, addr, who || null, net || null, t, t + PROOF_TTL);
    const base = 1n << BigInt(p.puzzle - 1), from = base + (BigInt(p.j0) << 16n), size = 1n << BigInt(p.h + 16);
    return {
      lease: lid, kind: 'proof', puzzle: p.puzzle, from: '0x' + from.toString(16), to: '0x' + (from + size - 1n).toString(16), keys: Number(size),
      picks: JSON.parse(p.picks), expires: t + PROOF_TTL, bprx: leaseInfo(p.puzzle, size, 1),
    };
  }
  // an address and every address merged with it, either way (merges: src -> dst)
  const hasMerges = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'merges'").get();
  function kinOf(addr) {
    if (!addr || !hasMerges) return addr ? [addr] : [];
    // both ways and along chains (A -> B -> C), at most 64 addresses
    const seen = new Set([addr]), todo = [addr], up = db.prepare('SELECT dst FROM merges WHERE src = ?'), down = db.prepare('SELECT src FROM merges WHERE dst = ?');
    while (todo.length && seen.size < 64) {
      const a = todo.pop();
      for (const b of [up.get(a)].filter(Boolean).map((r) => r.dst).concat(down.all(a).map((r) => r.src))) if (!seen.has(b)) { seen.add(b); todo.push(b); }
    }
    return [...seen];
  }
  function proofReport(body) {
    const id = String(body.lease || '');
    const p = id.startsWith('bp-') && db.prepare('SELECT * FROM bprx_proofs WHERE lease_id = ?').get(id);
    if (!p) return [404, { error: 'no such lease' }];
    if (p.status !== 'leased' || now() > p.expires + 600) return [410, { error: 'this proof task ran out' }];
    const paths = body.bprx && body.bprx.paths, picks = JSON.parse(p.picks);
    if (!paths || typeof paths !== 'object' || !picks.every((c) => Array.isArray(paths[c]) && paths[c].length === p.h && paths[c].every(hex32))) return [400, { error: 'bprx.paths: for each pick, ' + p.h + ' nodes (hex)' }];
    const keep = {}; for (const c of picks) keep[c] = paths[c].map((x) => x.toLowerCase());
    const answers = JSON.parse(p.answers);
    answers.push({ addr: p.lease_addr, who: p.lease_who, net: p.lease_net, paths: keep });
    db.prepare("UPDATE bprx_proofs SET status = 'answered', answers = ?, excl = excl || ?, lease_id = NULL, lease_who = NULL, lease_addr = NULL, lease_net = NULL WHERE id = ?")
      .run(JSON.stringify(answers), tok(p.lease_addr) + tok(p.lease_who) + tok(p.lease_net), p.id);
    return [200, { ok: true, credited: 0 }];
  }

  // ---------- windows ----------
  const statePath = (p) => path.join(dir, `feed-${p}.json`);
  const claimsPath = (p) => path.join(dir, `claims-${p}.f64`);
  const feedOf = (p) => { try { return JSON.parse(fs.readFileSync(statePath(p), 'utf8')); } catch (_) { return { seq: 0, prev: '00'.repeat(32) }; } };
  const writeJson = (f, v) => { fs.writeFileSync(f + '.tmp', JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 1)); fs.renameSync(f + '.tmp', f); };
  const windowEnd = (w) => EPOCH + (w + 1) * WINDOW;
  const winRow = (p, w) => db.prepare('SELECT * FROM bprx_windows WHERE puzzle = ? AND w = ?').get(p, w);
  const ownPath = (p, w, sd) => path.join(dir, `own-${p}-${w}-${sd.slice(0, 16)}.json`);
  const reportPath = (p, w) => path.join(dir, `window-${p}-${w}.json`);

  let busy = null, last = null, inStep = null;
  // a clean stop (a deploy: code 0) in the middle of a step: the attempt it counted is taken back (the worker dies with
  // the process). A crash (any other code, or none) keeps it: a step that crashes the pool is tried FAILS times
  function stop(code) { if (inStep && code === 0) { try { db.prepare('UPDATE bprx_windows SET fails = MAX(0, fails - 1) WHERE puzzle = ? AND w = ?').run(inStep.puzzle, inStep.w); } catch (_) { /* closing */ } inStep = null; } }
  function tick() {
    if (busy) return busy;
    // nodes older than a window's whole life go, whatever their puzzle (one that is no longer the target, say)
    for (const t of ['bprx_nodes', 'bprx_packs']) batchDelete(db, `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE at < ? LIMIT 5000)`, [now() - (WINDOW + DELAY + PROOF_DAYS + 86400)], o.stopped);
    const run = (async () => {
      await null;   // never finish synchronously: `busy` is set before this can clear it
      let res = null;
      for (const puzzle of o.puzzles()) {
        try { const r = await step(puzzle); if (r) res = r; } catch (e) { console.error('bprx-shadow: #' + puzzle + ':', e.stack || e.message); res = { puzzle, error: e.message }; }
      }
      if (res) last = res;
      return res;
    })();
    busy = run;
    run.finally(() => { if (busy === run) busy = null; });
    return run;
  }

  // one step of the puzzle's oldest open window, or a new window when one is due
  async function step(puzzle) {
    let row = db.prepare("SELECT * FROM bprx_windows WHERE puzzle = ? AND status IN ('commit', 'proving', 'record') ORDER BY w LIMIT 1").get(puzzle);
    if (!row) {
      const lastW = db.prepare('SELECT MAX(w) AS w FROM bprx_windows WHERE puzzle = ?').get(puzzle).w;
      const w = lastW == null ? Math.max(0, Math.floor((now() - DELAY - EPOCH) / WINDOW) - 1) : lastW + 1;
      if (windowEnd(w) + DELAY > now()) return null;
      db.prepare("INSERT INTO bprx_windows (puzzle, w, seq, status, made) VALUES (?, ?, ?, 'commit', ?)").run(puzzle, w, feedOf(puzzle).seq + 1, now());
      row = winRow(puzzle, w);
    }
    const rep = readReport(puzzle, row.w);
    // a step counts as failed before it starts and is cleared when it ends: a process killed in the middle of one (out
    // of memory) counts too, so a step that kills the pool is tried FAILS times, not for ever
    if ((row.fails || 0) >= FAILS) return finish(puzzle, row.w, 'given up', Object.assign(rep, { error: 'failed ' + row.fails + ' times' + (row.error ? ': ' + row.error : ' (the process ended in the middle of a step)') }));
    db.prepare('UPDATE bprx_windows SET fails = fails + 1 WHERE puzzle = ? AND w = ?').run(puzzle, row.w);
    inStep = { puzzle, w: row.w };
    try {
      const r = row.status === 'commit' ? await doCommit(puzzle, row, rep) : row.status === 'proving' ? await doProving(puzzle, row, rep) : row.status === 'record' ? await doRecord(puzzle, row, rep) : null;
      db.prepare("UPDATE bprx_windows SET fails = 0 WHERE puzzle = ? AND w = ? AND status <> 'given up'").run(puzzle, row.w);   // failures count only in a row
      inStep = null;
      return r;
    } catch (e) {
      inStep = null;
      const fails = (row.fails || 0) + 1;
      db.prepare('UPDATE bprx_windows SET error = ? WHERE puzzle = ? AND w = ?').run(String(e.message).slice(0, 500), puzzle, row.w);
      if (fails >= FAILS) return finish(puzzle, row.w, 'given up', Object.assign(rep, { error: 'failed ' + fails + ' times: ' + e.message }));
      throw e;
    }
  }
  function readReport(p, w) { try { return JSON.parse(fs.readFileSync(reportPath(p, w), 'utf8')); } catch (_) { return { puzzle: p, window: w, from: EPOCH + w * WINDOW, to: windowEnd(w), tries: [] }; } }
  function params(puzzle, row) {
    return {
      dbPath: o.dbPath, dir, puzzle, w: row.w, epoch: EPOCH, window: WINDOW, claimsFile: claimsPath(puzzle),
      chunkBits: o.chunkSize(puzzle).toString(2).length - 1, sliceBits: o.sliceSize.toString(2).length - 1,
      origin: origin.toString('hex'), seq: row.seq, prev: feedOf(puzzle).prev, time: windowEnd(row.w), q: Q, dropped: JSON.parse(row.dropped || '[]'), workerMb: WORKER_MB,
    };
  }

  async function doCommit(puzzle, row, rep) {
    const t0 = Date.now();
    // the freeze in a worker of its own: its columns are gone before the commit reads the frozen file
    if (!fs.existsSync(path.join(dir, `win-${puzzle}-${row.w}.json`))) await BUILD.run('freeze', params(puzzle, row));
    const c = await BUILD.run('commit', params(puzzle, row));
    const tr = { try: (row.tries || 0) + 1, blocks: c.blocks, skipped: c.skipped, committed: c.committed, uncommitted: c.uncommitted, partsBytes: c.partsBytes, commitMs: Date.now() - t0, root: c.root };
    rep.tries.push(tr);
    db.prepare('UPDATE bprx_windows SET tries = tries + 1 WHERE puzzle = ? AND w = ?').run(puzzle, row.w);
    if (c.uncommittedOnly) {
      db.prepare("UPDATE bprx_windows SET status = 'record', seed = NULL WHERE puzzle = ? AND w = ?").run(puzzle, row.w);
      writeJson(reportPath(puzzle, row.w), rep);
      return doRecord(puzzle, winRow(puzzle, row.w), rep);
    }
    // the proof tasks of this commitment (those of an earlier one go)
    db.prepare('DELETE FROM bprx_proofs WHERE puzzle = ? AND w = ? AND seed <> ?').run(puzzle, row.w, c.seed);
    const ins = db.prepare("INSERT OR IGNORE INTO bprx_proofs (id, puzzle, w, seed, j0, h, node, picks, owner_addr, owner_who, owner_net, status, made) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)");
    db.exec('BEGIN');
    try {
      for (const b of c.picked) {
        for (let i = 0; i < b.offsets.length; i += TASK_PICKS) {
          const part = i / TASK_PICKS, id = c.seed.slice(0, 16) + '-' + b.j0 + (part ? '-' + part : '');
          ins.run(id, puzzle, row.w, c.seed, b.j0, b.h, b.node, JSON.stringify(b.offsets.slice(i, i + TASK_PICKS)), b.owner.addr, b.owner.who, b.owner.net, now());
        }
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    // the pool's own leaves of the picked chunks: searched once per commitment
    const own = ownPath(puzzle, row.w, c.seed);
    if (!fs.existsSync(own)) {
      const t1 = Date.now(), chunks = [...new Set(c.picks)].map((j) => BigInt(j));
      const sc = await scan(1n << BigInt(puzzle - 1), chunks, B.candPrefix(origin, puzzle));
      const leaves = {}; for (const [j, r] of sc) leaves[j] = B.leafOf(origin, puzzle, j, r.n, r.x).toString('hex');
      writeJson(own, leaves);
      tr.ownChunks = chunks.length; tr.scanMs = Date.now() - t1;
    }
    tr.proofTasks = c.picked.length;
    db.prepare("UPDATE bprx_windows SET status = 'proving', seed = ? WHERE puzzle = ? AND w = ?").run(c.seed, puzzle, row.w);
    writeJson(reportPath(puzzle, row.w), rep);
    return rep;
  }

  // the answers: a path that rebuilds the block's node from the pool's own leaf proves it (answers that do not rebuild
  // it get their address kept from proof tasks for BAN_DAYS); AGREE complete, identical answers that do not rebuild it,
  // from searchers unrelated to each other (address with its merges, browser and network all different) make the node
  // false; otherwise another searcher is asked, up to ANSWERS. Only tasks with new answers are climbed: a proven task
  // keeps the index of its proving answer (good), and its paths are climbed once more at the end, into `below`
  async function doProving(puzzle, row, rep) {
    const leaves = JSON.parse(fs.readFileSync(ownPath(puzzle, row.w, row.seed), 'utf8'));
    const tasks = db.prepare('SELECT * FROM bprx_proofs WHERE puzzle = ? AND w = ? AND seed = ?').all(puzzle, row.w, row.seed);
    const bad = [], kinCache = new Map();
    const kin = (a) => { if (!a) return []; if (!kinCache.has(a)) kinCache.set(a, kinOf(a)); return kinCache.get(a); };
    let waiting = 0;
    for (const t of tasks) {
      if (t.status === 'proven') continue;
      if (t.status !== 'answered') { waiting++; continue; }
      const answers = JSON.parse(t.answers), picks = JSON.parse(t.picks), j0 = BigInt(t.j0), node = Buffer.from(t.node, 'hex');
      const climbs = (a) => picks.every((r) => climb(j0 + BigInt(r), t.h, a.paths[r], leaves, node, null));
      const gi = answers.findIndex(climbs);
      if (gi >= 0) {
        for (const a of answers) if (a.addr && !climbs(a)) db.prepare('INSERT OR REPLACE INTO bprx_banned (addr, at, why) VALUES (?, ?, ?)').run(a.addr, now(), 'a path against a proven one, window ' + row.w);
        db.prepare("UPDATE bprx_proofs SET status = 'proven', good = ? WHERE id = ?").run(gi, t.id);
        t.status = 'proven'; t.good = gi;   // for the end of this pass too
        continue;
      }
      const owner = { addr: t.owner_addr, who: t.owner_who, net: t.owner_net };
      const unrelated = (a, b) => !(a.addr && kin(a.addr).includes(b.addr)) && !(b.addr && kin(b.addr).includes(a.addr)) && (a.who || '-') !== (b.who || '-') && (a.net || '-') !== (b.net || '-');
      const same = (a, b) => picks.every((r) => Array.isArray(a.paths[r]) && JSON.stringify(a.paths[r]) === JSON.stringify(b.paths[r]));
      // the largest set of answers that agree with each other, are unrelated pairwise and to the block's own searcher
      let agreed = false;
      for (let i = 0; i < answers.length && !agreed; i++) {
        const grp = [answers[i]];
        if (!unrelated(answers[i], owner)) continue;
        for (let k = i + 1; k < answers.length; k++) if (same(answers[i], answers[k]) && unrelated(answers[k], owner) && grp.every((g) => unrelated(g, answers[k]))) grp.push(answers[k]);
        if (grp.length >= AGREE) agreed = true;
      }
      if (agreed) { bad.push(t); continue; }
      db.prepare('UPDATE bprx_proofs SET status = ? WHERE id = ?').run(answers.length >= ANSWERS ? 'stuck' : 'open', t.id);
      waiting++;
    }
    const tr = rep.tries[rep.tries.length - 1] || {};
    tr.proofsWaiting = waiting;
    if (bad.length) {
      const dropped = new Set(JSON.parse(row.dropped || '[]'));
      for (const t of bad) dropped.add(t.owner_addr || t.owner_who || '');
      tr.falseNodes = bad.length;
      rep.droppedAccounts = dropped.size;
      if (row.tries >= TRIES) return finish(puzzle, row.w, 'given up', Object.assign(rep, { error: 'no clean commitment in ' + TRIES + ' tries' }));
      db.prepare("UPDATE bprx_windows SET status = 'commit', dropped = ? WHERE puzzle = ? AND w = ?").run(JSON.stringify([...dropped]), puzzle, row.w);
      writeJson(reportPath(puzzle, row.w), rep);
      return rep;
    }
    if (waiting) {
      if (now() - (windowEnd(row.w) + DELAY) >= PROOF_DAYS) return finish(puzzle, row.w, 'given up', Object.assign(rep, { error: 'no proof for ' + waiting + ' picked blocks within ' + PROOF_DAYS / 86400 + ' days' }));
      writeJson(reportPath(puzzle, row.w), rep);
      return rep;
    }
    // every task proven: the nodes under the picked blocks, from the proving answers
    const below = new Map();
    for (const t of tasks) {
      const a = JSON.parse(t.answers)[t.good], picks = JSON.parse(t.picks), j0 = BigInt(t.j0), node = Buffer.from(t.node, 'hex');
      for (const r of picks) if (!climb(j0 + BigInt(r), t.h, a.paths[r], leaves, node, below)) throw new Error('bprx-shadow: a proven path no longer climbs (task ' + t.id + ')');
    }
    fs.writeFileSync(path.join(dir, `below-${puzzle}-${row.w}.json`), JSON.stringify([...below].map(([k, v]) => [k, v.toString('hex')])));
    db.prepare("UPDATE bprx_windows SET status = 'record' WHERE puzzle = ? AND w = ?").run(puzzle, row.w);
    return doRecord(puzzle, winRow(puzzle, row.w), rep);
  }
  // the climb from a picked chunk's own leaf along a path: true if it rebuilds the node; the nodes met into `below`
  function climb(j, h, p, leaves, node, below) {
    if (!Array.isArray(p) || p.length !== h || !leaves[j.toString()]) return false;
    let v = Buffer.from(leaves[j.toString()], 'hex'), pos = j;
    for (let d = 0; d < h; d++) {
      const sib = Buffer.from(p[d], 'hex');
      if (below) { below.set(d + ':' + pos, v); below.set(d + ':' + (pos ^ 1n), sib); }
      v = (pos & 1n) === 0n ? B.nodeOf(v, sib) : B.nodeOf(sib, v);
      pos >>= 1n;
    }
    if (below && h === 0) below.set('0:' + j, v);
    return v.equals(node);
  }

  async function doRecord(puzzle, row, rep) {
    const fd = feedOf(puzzle);
    if (fd.seq >= row.seq) {   // recorded before a restart cut the step short: its claimed set put in place too
      if (fs.existsSync(claimsPath(puzzle) + '.tmp')) fs.renameSync(claimsPath(puzzle) + '.tmp', claimsPath(puzzle));
      return finish(puzzle, row.w, 'done', rep);
    }
    let below = [];
    try { below = JSON.parse(fs.readFileSync(path.join(dir, `below-${puzzle}-${row.w}.json`), 'utf8')); } catch (_) { /* no commitment */ }
    const t0 = Date.now();
    const r = await BUILD.run('record', Object.assign(params(puzzle, row), { below, seedHex: row.seed, signSeed: seed, judgeMax: JUDGE_MAX }));
    // in this order: the record, the feed's state, the claimed set; a restart between them finds the feed done (above)
    fs.renameSync(r.recFile + '.tmp', r.recFile);
    writeJson(statePath(puzzle), { seq: row.seq, prev: r.id });
    fs.renameSync(r.claimsTmp, claimsPath(puzzle));
    Object.assign(rep, { seq: row.seq, id: r.id, bytes: r.bytes, partsBytes: r.partsBytes, openingsBytes: r.openingsBytes, keysCommitted: r.keysCommitted,
      keysUncommitted: r.keysUncommitted, verdict: r.verdict, recordMs: Date.now() - t0, droppedAccounts: JSON.parse(row.dropped || '[]').length });
    return finish(puzzle, row.w, 'done', rep);
  }

  function finish(puzzle, w, status, rep) {
    db.prepare('UPDATE bprx_windows SET status = ?, done = ? WHERE puzzle = ? AND w = ?').run(status, now(), puzzle, w);
    db.prepare('DELETE FROM bprx_proofs WHERE puzzle = ? AND w = ?').run(puzzle, w);
    rep.status = status;
    writeJson(reportPath(puzzle, w), rep);
    for (const f of fs.readdirSync(dir)) if (f.startsWith(`win-${puzzle}-${w}.`) || f.startsWith(`own-${puzzle}-${w}-`) || f === `below-${puzzle}-${w}.json`) fs.rmSync(path.join(dir, f), { force: true });
    for (const t of ['bprx_nodes', 'bprx_packs']) batchDelete(db, `DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE puzzle = ? AND at < ? LIMIT 5000)`, [puzzle, windowEnd(w)], o.stopped);
    return rep;
  }

  // A proof lease as a lease row (finds.js takes a key found in its block like any find: the prover's address, the
  // block as its piece or slice). Status 'open': its searcher searched it, whatever became of the task since
  function leaseRowOf(id) {
    const r = typeof id === 'string' && id.startsWith('bp-') && db.prepare('SELECT * FROM bprx_proof_leases WHERE lease_id = ?').get(id);
    if (!r) return undefined;
    const odd = (why) => { console.error('bprx-shadow: proof lease ' + id.slice(0, 11) + '…: ' + why + ': not a lease row'); return undefined; };
    const pieceChunks = o.chunkSize(r.puzzle) >> 16n, sliceChunks = o.sliceSize >> 16n, j0 = BigInt(r.j0), size = 1n << BigInt(r.h);
    const row = { id: r.lease_id, puzzle: r.puzzle, chunk: (j0 / pieceChunks).toString(), sub: null, subn: null, pn: null, addr: r.addr, who: r.who, client: r.net,
      status: 'open', issued: r.issued, expires: r.expires, issued_ms: r.issued * 1000, bprx_proof: 1 };
    if (size < pieceChunks) {   // a slice (or a run of them) of its piece
      if (sliceChunks < 1n || size % sliceChunks) return odd('its block is not whole slices (the slice size changed?)');
      row.sub = Number((j0 % pieceChunks) / sliceChunks); const n = Number(size / sliceChunks); row.subn = n > 1 ? n : null;
    } else if (size !== pieceChunks) return odd('its block is not a piece (the piece size changed?)');
    // a find is decided on its key and its lease alone: a ban from proof tasks since does not refuse it
    return row;
  }

  function stats() {
    return {
      on: true, origin: origin.toString('hex'), counts, last,
      nodes: (db.prepare('SELECT (SELECT MAX(rowid) FROM bprx_nodes) - (SELECT MIN(rowid) FROM bprx_nodes) + 1 AS n').get().n || 0),   // about (no table scan), the old rows
      reports: (db.prepare('SELECT (SELECT MAX(rowid) FROM bprx_packs) - (SELECT MIN(rowid) FROM bprx_packs) + 1 AS n').get().n || 0),   // about: reports whose nodes are kept
      proofs: db.prepare('SELECT status, COUNT(*) AS n FROM bprx_proofs GROUP BY status').all(),
      windows: db.prepare('SELECT puzzle, w, seq, status, tries, fails, error FROM bprx_windows ORDER BY made DESC LIMIT 8').all(),
    };
  }
  return { on: true, origin, leaseInfo, credited, proofLease, proofReport, tick, stats, leaseRowOf, stop };
}

// a DELETE ... LIMIT 5000 run again between turns of the event loop until it takes fewer
function batchDelete(db, sql, args, stopped) {
  const del = db.prepare(sql);
  const go = () => { if (stopped && stopped()) return; try { if (del.run(...args).changes === 5000) setImmediate(go); } catch (e) { console.error('bprx-shadow: pruning nodes:', e.message); } };
  go();
}

module.exports = { createShadow };
