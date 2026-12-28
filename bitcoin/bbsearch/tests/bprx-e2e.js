// BPRX end to end on a real card against a local stack of the BPRX pool (POOL_BPRX=1, from ../../puzzle/tests;
// PUZZLE_TESTS=<dir> points at another checkout's). #40 in pieces of 2^20 keys.
//  1. A searches pieces: every lease asks for a fingerprint, every report carries one node, the pool credits them, and
//     the nodes equal the pool's own reference search of those chunks (api/bprx4/scan.js, plain JS).
//  2. A proof task for one of A's blocks is put in the pool's database; B (another payout address and network) earns
//     the credit a prover needs, then at its next start asks with bprx_proof, gets the task, searches the block again
//     and reports the picks' paths: the pool takes them, and they equal the pool's own tree of that block.
//  3. A proof task for the block that holds #40's key: B finds the key while searching it, and the find, sent with
//     the proof task's lease ("bp-..."), takes the pool's normal find path (the pool resolves the id to the prover).
// Needs a card (proof tasks are a card's) and the test build: make test-linux (or BIN=path).
// Run: node tests/bprx-e2e.js (PUZZLE_TESTS=/path/to/bitcoin/puzzle/tests for another checkout)
'use strict';
const path = require('path');
const T = path.resolve(process.env.PUZZLE_TESTS || path.join(__dirname, '..', '..', 'puzzle', 'tests')) + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const PROTO = require(T + '../api/bprx4/proto.js');
const SCAN = require(T + '../api/bprx4/scan.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http');
const BIN = process.env.BIN || path.join(__dirname, '..', 'bbsearch-test');
const B_ADDR = '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2';
const PUZ = 40, BITS = 20;
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };

// WSL: its CUDA driver lives in /usr/lib/wsl/lib
const ENV = Object.assign({}, process.env);
if (fs.existsSync('/usr/lib/wsl/lib/libcuda.so.1')) ENV.LD_LIBRARY_PATH = '/usr/lib/wsl/lib' + (ENV.LD_LIBRARY_PATH ? ':' + ENV.LD_LIBRARY_PATH : '');

function run(server, addr, out, secs) {
  return new Promise((res) => {
    const p = spawn(BIN, ['--addr', addr, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--gpus', '0'], { env: Object.assign({}, ENV, { HOME: out }) });
    let log = '';
    const on = (d) => { log += d; };
    p.stdout.on('data', on); p.stderr.on('data', on);
    const stop = setTimeout(() => p.kill('SIGINT'), secs * 1000);
    const kill = setTimeout(() => p.kill('SIGKILL'), (secs + 90) * 1000);
    p.on('exit', (code) => { clearTimeout(stop); clearTimeout(kill); res({ code, log }); });
  });
}
// a proxy to the API that gives its requests the network `ip` (x-real-ip, as nginx would) and keeps the leases
// answered and the reports sent
function proxy(apiPort, ip) {
  const rec = { leases: [], reports: [], answers: [], found: [] };
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      const k = (q.url.match(/^\/api\/pool\/(lease|report|found)$/) || [])[1];
      const b = [];
      q.on('data', (d) => b.push(d));
      q.on('end', () => {
        const body = Buffer.concat(b);
        if (k === 'report') { try { const j = JSON.parse(body); (j.reports || [j]).forEach((x) => rec.reports.push(x)); } catch (_) { } }
        const h = Object.assign({}, q.headers, { 'content-length': body.length, 'x-real-ip': ip });
        delete h['cf-connecting-ip'];
        const u = http.request({ host: '127.0.0.1', port: apiPort, path: q.url, method: q.method, headers: h }, (a) => {
          const out = [];
          a.on('data', (d) => out.push(d));
          a.on('end', () => {
            const ab = Buffer.concat(out);
            if (k === 'lease' && a.statusCode === 200) { try { const j = JSON.parse(ab); (j.leases || [j]).forEach((x) => rec.leases.push(x)); } catch (_) { } }
            if (k === 'report') { try { rec.answers.push([a.statusCode, JSON.parse(ab)]); } catch (_) { } }
            if (k === 'found') rec.found.push(a.statusCode);
            w.writeHead(a.statusCode, a.headers); w.end(ab);
          });
        });
        u.on('error', () => { w.writeHead(502); w.end(); });
        u.end(body);
      });
    });
    s.listen(0, '127.0.0.1', () => r({ s, rec, base: 'http://127.0.0.1:' + s.address().port }));
  });
}
function findFile(dir, name) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isFile() && e.name === name) return p;
    if (e.isDirectory()) { const f = findFile(p, name); if (f) return f; }
  }
  return null;
}
// the pool's own leaves of a lease's chunks: Map position (BigInt, 0-based in the block) -> leaf
async function poolLeaves(L) {
  const base = 1n << BigInt(PUZ - 1), origin = Buffer.from(L.bprx.origin, 'hex'), prefix = parseInt(L.bprx.prefix, 16);
  const j0 = (BigInt(L.from) - base) >> 16n, n = 1n << BigInt(L.bprx.node_bits - 16);
  const chunks = [];
  for (let i = 0n; i < n; i++) chunks.push(j0 + i);
  const prints = await SCAN.scanMany(base, chunks, prefix, Math.min(8, os.availableParallelism()));
  const leaves = new Map();
  for (let i = 0n; i < n; i++) { const p = prints.get(j0 + i); leaves.set(i, PROTO.leafOf(origin, PUZ, j0 + i, p.n, p.x)); }
  return { j0, h: L.bprx.node_bits - 16, leaves };
}

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux first'); process.exit(2); }
  // the pool's own limit of leases a minute is kept: a fast card's start may be told to slow down (429), and must still
  // ask for its proof task on the next try
  const st = await stack({
    POOL_TEST_PUZZLE: String(PUZ), POOL_CHUNK_BITS: String(BITS), POOL_BPRX: '1', POOL_BPRX_EPOCH: String(Math.floor(Date.now() / 1000)),
    POOL_BPRX_WINDOW_DAYS: '1', POOL_BPRX_PROVER_KEYS: String(2 ** BITS),
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-bprx-'));
  const outA = path.join(tmp, 'a'), outB = path.join(tmp, 'b');
  fs.mkdirSync(outA); fs.mkdirSync(outB);
  const pa = await proxy(st.apiPort, '10.1.0.1'), pb = await proxy(st.apiPort, '10.2.0.2');
  try {
    // ---- 1. A searches pieces with their fingerprints
    const ra = await run(pa.base, FINDER, outA, 25);
    ok(/BPRX fingerprints match the known answer/.test(ra.log), 'A: the card passes the BPRX known answer');
    const leases = new Map(pa.rec.leases.filter((x) => x.lease && x.bprx).map((x) => [x.lease, x]));
    ok(leases.size >= 3 && leases.size === pa.rec.leases.filter((x) => x.lease).length, 'A: every lease asks for a fingerprint (' + leases.size + ')');
    const withNodes = pa.rec.reports.filter((x) => x.bprx && Array.isArray(x.bprx.nodes));
    ok(withNodes.length >= 3 && withNodes.length === pa.rec.reports.filter((x) => Array.isArray(x.keys)).length, 'A: every report carries its nodes (' + withNodes.length + ')');
    ok(withNodes.every((x) => x.bprx.nodes.length === 1 && /^[0-9a-f]{64}$/.test(x.bprx.nodes[0])), 'A: one node a piece, 64 hex');
    ok(pa.rec.answers.length > 0 && pa.rec.answers.every(([c, j]) => c === 200 && (j.results ? j.results.every((r) => r[0] === 200) : j.ok)), 'A: every report credited');
    // the nodes against the pool's own search (the first 3 pieces)
    let same = 0, checked = 0, proofLease = null, proofTree = null;
    for (const rp of withNodes.slice(0, 3)) {
      const L = leases.get(rp.lease);
      const t = await poolLeaves(L);
      const root = PROTO.buildTree(t.leaves, t.h).root.toString('hex');
      checked++;
      if (root === rp.bprx.nodes[0]) same++; else console.log('    lease ' + rp.lease + ': card ' + rp.bprx.nodes[0] + ' pool ' + root);
      if (!proofLease) { proofLease = { L, node: rp.bprx.nodes[0] }; proofTree = t; }
    }
    ok(checked === 3 && same === 3, 'A: the nodes equal the pool\'s own search of those chunks (' + same + '/' + checked + ')');

    // ---- 2. a proof task for A's first block; B earns the prover's credit, then takes and answers it
    const dbPath = findFile(st.dir, 'pool.db');
    ok(!!dbPath, 'the pool\'s database found');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 10000');
    const picks = ['0', '5', String((1 << proofTree.h) - 1)];
    db.prepare("INSERT INTO bprx_proofs (id, puzzle, w, seed, j0, h, node, picks, owner_addr, owner_who, owner_net, status, made) VALUES (?, ?, 0, 'e2e', ?, ?, ?, ?, ?, 'a', '10.1.0.1', 'open', ?)")
      .run('e2e-1', PUZ, String(proofTree.j0), proofTree.h, Buffer.from(proofLease.node, 'hex'), JSON.stringify(picks), FINDER, Math.floor(Date.now() / 1000));
    const rb1 = await run(pb.base, B_ADDR, outB, 15);
    ok(pb.rec.reports.some((x) => Array.isArray(x.keys)), 'B: pieces searched and reported first (the prover\'s credit)');
    ok(!pb.rec.leases.some((x) => x.kind === 'proof'), 'B: no proof task before it has the credit');
    const nb = pb.rec.leases.length;
    const rb2 = await run(pb.base, B_ADDR, outB, 25);
    const task = pb.rec.leases.slice(nb).find((x) => x.kind === 'proof');
    ok(!!task, 'B: its next start asks with bprx_proof and gets the proof task', pb.rec.leases.slice(nb).map((x) => x.kind || 'piece'));
    const ans = task && pb.rec.reports.find((x) => x.lease === task.lease);
    ok(ans && ans.bprx && ans.bprx.paths && !('keys' in ans), 'B: the proof report carries paths, no keys', ans);
    if (ans) {
      const tree = PROTO.buildTree(proofTree.leaves, proofTree.h);
      let good = 0;
      for (const c of task.picks) {
        const want = [];
        let pos = BigInt(c);
        for (let d = 0; d < proofTree.h; d++) { want.push((tree.levels[d].get(pos ^ 1n) || PROTO.Z32).toString('hex')); pos >>= 1n; }
        if (JSON.stringify(ans.bprx.paths[c]) === JSON.stringify(want)) good++;
        else console.log('    pick ' + c + ': card ' + JSON.stringify(ans.bprx.paths[c]) + ' pool ' + JSON.stringify(want));
      }
      ok(good === task.picks.length, 'B: every path equals the pool\'s own tree of the block (' + good + '/' + task.picks.length + ')');
    }
    const row = db.prepare("SELECT status, answers FROM bprx_proofs WHERE id = 'e2e-1'").get();
    ok(row && row.status === 'answered' && JSON.parse(row.answers).length === 1, 'the pool took the answer', row);
    ok(/proof task answered/.test(rb2.log), 'B: says the proof task was answered');

    // ---- 3. a find in a proof task: the block of chunks that holds #40's key
    const KEY40 = 0xe9ae4933d6n, base = 1n << BigInt(PUZ - 1), h = proofTree.h;
    const j0f = ((KEY40 - base) >> BigInt(16 + h)) << BigInt(h);
    db.prepare("INSERT INTO bprx_proofs (id, puzzle, w, seed, j0, h, node, picks, owner_addr, owner_who, owner_net, status, made) VALUES (?, ?, 0, 'e2e', ?, ?, ?, ?, ?, 'a', '10.1.0.1', 'open', ?)")
      .run('e2e-2', PUZ, String(j0f), h, Buffer.alloc(32, 7), JSON.stringify(['1']), FINDER, Math.floor(Date.now() / 1000));
    const nb3 = pb.rec.leases.length;
    const rb3 = await run(pb.base, B_ADDR, outB, 40);
    const task3 = pb.rec.leases.slice(nb3).find((x) => x.kind === 'proof');
    ok(task3 && BigInt(task3.from) <= KEY40 && KEY40 <= BigInt(task3.to), 'B: gets the proof task of the block with the key');
    ok(pb.rec.found.length >= 1 && pb.rec.found[0] === 200, 'B: the find, sent with the proof task\'s lease, is taken (HTTP ' + pb.rec.found.join(',') + ')');
    ok(/The pool has the find/.test(rb3.log), 'B: says the pool has the find');
    ok(!/refused the find/.test(rb3.log), 'B: no refusal of the find');
    db.close();
    if (fail) console.log('--- B3:\n' + rb3.log.slice(-3000));
    if (fail) { console.log('--- A:\n' + ra.log.slice(-3000)); console.log('--- B1:\n' + rb1.log.slice(-2000)); console.log('--- B2:\n' + rb2.log.slice(-3000)); }
  } finally {
    pa.s.close(); pb.s.close();
    await st.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
