'use strict';
// BPRX v4 prototype on puzzle #31 (2^30 keys, 16,384 chunks): two pools with different units publish a weekly window
// each and check each other's; a cheater is caught. Every leaf comes from a real search (native/chunkscan).
//
//   node demo31.js [out dir] [threads] [q]   (q: 5000 by default, the spec's SHOULD; 3200 is the floor)
//
// Clients send their pool one node per aligned block of 2^20 keys (s = 20, 16 chunks); the pools keep only those
// nodes and search the picked blocks again in the proof job before signing (4.6).
// Pool A works like ours: units of 2^22 keys (256 in #31) handed out in a keyed order (Shuffle), published as a pass.
//   One of its clients is hostile: it reports a false node for one of its blocks. The proof job catches it, the pool
//   drops every unit of that account (they go into except) and commits again.
// Pool B works like btcpuzzle.info: aligned blocks of 2^26 keys (16 in #31), published as a set.
// Cheater X claims four blocks of 2^26 but never searched 10 % of their 2^20 blocks; it lists its failed picks (if it
//   hid them its root would not rebuild: broken).
const fs = require('fs');
const path = require('path');
const B = require('./bprx4.js');
const { S, L } = B;

const OUT = process.argv[2] || path.join(__dirname, 'out');
const THREADS = process.argv[3] ? Number(process.argv[3]) : undefined;
const N = 31, sp = B.space(N), Q = process.argv[4] ? Number(process.argv[4]) : 5000, WEEK = 1767225600;
const H = 4;                                                  // client blocks of 2^(16+4) = 2^20 keys
const FOUND = 0x7d4fe747n - sp.base;                          // #31 was solved: its key, as an offset
const K = BigInt(B.CHUNK);
const fmt = (n) => Number(n).toLocaleString('en-US');
const pct = (x) => (100 * x).toFixed(2) + ' %';
const t0 = Date.now(); const el = () => ((Date.now() - t0) / 1000).toFixed(0) + ' s';
const range = (a, n) => Array.from({ length: Number(n) }, (_, i) => BigInt(a) + BigInt(i));

function mkFeed(name, seedByte) {
  const s = L.signer(Buffer.alloc(32, seedByte).toString('hex'));
  return { name, signer: s, origin: s.pub, N, seq: 1, prev: B.Z32, state: S.EMPTY };
}
// the clients search their blocks for real and send one node per block; account(j0) names who did the block;
// skip(j0): a block never searched (its node is a guess)
function clients(feed, chunks, account, skip = () => false, lie = () => false) {
  const t = Date.now();
  const firsts = [];
  for (let i = 0; i < chunks.length; i += 2 ** H) firsts.push(chunks[i]);
  const searched = chunks.filter((j) => !skip(j - (j % 16n)));
  const leaves = B.searchLeaves(sp, feed.origin, searched, THREADS);
  const store = firsts.map((j0) => ({
    j0, h: H, account: account(j0),
    node: skip(j0) || lie(j0) ? B.sha(Buffer.from('a guess ' + j0)) : B.blockNode((j) => leaves.get(j), j0, H),
  }));
  console.log(`  ${feed.name}: clients searched ${fmt(searched.length)} chunks (${fmt(searched.length * B.CHUNK)} keys) in ${((Date.now() - t) / 1000).toFixed(0)} s; the pool keeps ${fmt(store.length)} nodes (${fmt(store.length * 32)} bytes)`);
  return store;
}
function publish(feed, parts, store, opts = {}) {
  const t = Date.now();
  const w = B.produce(feed, parts, store, Q, WEEK, { threads: THREADS, ...opts });
  for (const x of w.log) console.log(`  ${feed.name}: proof job, try ${x.try}: ${x.falseNodes} false node(s) from account ${x.accounts.join(', ')}; its ${x.droppedBlocks} blocks dropped, committing again`);
  const dir = path.join(OUT, feed.name, 'r');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, feed.seq + '.bin'), w.bytes);
  fs.writeFileSync(path.join(OUT, feed.name, 'index.json'), JSON.stringify({ v: 1, feeds: [{ puzzle: N, origin: feed.origin.toString('hex'), src: feed.signer.pub.toString('hex'), prefix: B.prefixHex(B.candPrefix(feed.origin, N)), head: feed.seq, id: w.id.toString('hex'), time: WEEK, records: 'r/' }] }, null, 1));
  console.log(`  ${feed.name}: proof job searched ${fmt(w.proofJob.blocks)} picked blocks again (${fmt(w.proofJob.chunks)} chunks) in ${((Date.now() - t) / 1000).toFixed(0)} s`);
  console.log(`  ${feed.name}: window ${feed.seq} published: ${fmt(w.bytes.length)} bytes, ${w.picks} picks, ${w.fails} fail entries over ${w.failedPicks} failed picks, try ${w.tries}, root ${w.root.toString('hex').slice(0, 16)}…`);
  return w;
}
function judge(who, feed, held, opts = {}) {
  const buf = fs.readFileSync(path.join(OUT, feed.name, 'r', '1.bin'));
  const v = B.judge(buf, { seq: 1, prev: B.Z32, state: S.EMPTY }, held, { threads: THREADS, ...opts });
  const extra = v.phi !== undefined ? `phi ${pct(v.phi)} (q ${v.q}, failed ${v.m}), lambda ${v.lambda.toFixed(3)} (${v.lambdaHow}), eps*lambda ${pct(0.03 * v.lambda)}; re-searched ${fmt(v.scanned)} chunks in ${v.scanSecs.toFixed(0)} s` : v.reason;
  console.log(`  ${who} judges ${feed.name}: ${v.verdict.toUpperCase()}  ${extra}`);
  return v;
}

console.log(`BPRX v4 prototype, puzzle #${N}: ${fmt(2 ** sp.bits)} keys, ${fmt(2 ** (sp.bits - B.C))} chunks of 2^16, client blocks of 2^${16 + H}, q ${Q}\n`);

// ---------- pool A: our pool's way ----------
const A = mkFeed('poolA-ours', 0xa1);
const orderKey = B.sha(Buffer.from('pool A order key, week 1'));
const piA = B.perm(orderKey, 1n << BigInt(sp.bits - 22));
const C_A = 48;
const unitsA = Array.from({ length: C_A }, (_, i) => piA.enc(i));
const foundUnit = FOUND >> 22n;
const exceptA = new Set(unitsA.includes(foundUnit) ? [foundUnit] : []);
console.log(`Pool A (like ours): the first ${C_A} units of 2^22 of its order (keyed Feistel), units ${unitsA.slice(0, 6).join(', ')}, …`);
if (exceptA.size) console.log(`  the unit holding the found key (${foundUnit}) is in this stretch: never published (section 7), it goes into except`);
const workedA = unitsA.filter((u) => !exceptA.has(u));
const evilUnits = new Set(workedA.slice(10, 13).map(String));     // three units done by a hostile account
const acctA = (j0) => (evilUnits.has(String(j0 >> 6n)) ? 'hostile-7' : 'client-' + Number((j0 >> 6n) % 5n));
const lieA = (j0) => j0 === (BigInt(workedA[11]) << 6n) + 32n;     // it lies on one block of one of them
console.log(`  account hostile-7 did units ${[...evilUnits].join(', ')} and reports a false node for one block of unit ${workedA[11]}`);
const chunksA = workedA.flatMap((u) => range(u << 6n, 64));
const storeA = clients(A, chunksA, acctA, () => false, lieA);
const partA = { kind: 'pass', u: 22, key: orderKey, c0: 0n, c: BigInt(C_A), except: exceptA, committed: true };
const wA = publish(A, [partA], storeA, { onFail: 'drop' });

// ---------- pool B: btcpuzzle's way ----------
const Bf = mkFeed('poolB-btclike', 0xb2);
const blocksB = [2n, 6n, 9n, 12n];
console.log(`\nPool B (like btcpuzzle): aligned blocks of 2^26: ${blocksB.join(', ')} (of 16)`);
const chunksB = blocksB.flatMap((b) => range(b << 10n, 1024));
const storeB = clients(Bf, chunksB, (j0) => 'client-' + Number((j0 >> 4n) % 7n));
const partB = { kind: 'set', set: S.norm(blocksB.map((b) => [b << 26n, (b + 1n) << 26n])), committed: true };
publish(Bf, [partB], storeB);

// ---------- cheater X ----------
const X = mkFeed('cheaterX', 0xc3);
const blocksX = [3n, 7n, 10n, 13n];
console.log(`\nCheater X: claims blocks ${blocksX.join(', ')} but never searched 10 % of their 2^20 blocks`);
const chunksX = blocksX.flatMap((b) => range(b << 10n, 1024));
const skipX = (j0) => Number(((j0 >> 4n) * 2654435761n) % 10n) === 0;
const storeX = clients(X, chunksX, () => 'x', skipX);
const partX = { kind: 'set', set: S.norm(blocksX.map((b) => [b << 26n, (b + 1n) << 26n])), committed: true };
publish(X, [partX], storeX);

// ---------- following ----------
console.log(`\nFollowing (each follower re-searches the picked chunks itself, on the processor):`);
const ownA = wA.keys;
const ownB = partB.set;
const vAB = judge('Pool A', Bf, ownA);
const vBA = judge('Pool B', A, ownB, { lambda: 'sample' });
const heldA = vAB.verdict === 'proven' ? S.union(ownA, S.sub(vAB.keys, vAB.failKeys)) : ownA;   // one record at a time
const vAX = judge('Pool A', X, heldA);

// ---------- pool A's queue after following ----------
const total = 1n << BigInt(sp.bits);
let last = S.EMPTY, deferred = S.EMPTY;
for (const v of [vAB, vAX]) {
  if (!v.keys) continue;
  if (v.verdict === 'proven') { last = S.union(last, S.sub(S.sub(v.keys, v.failKeys), ownA)); deferred = S.union(deferred, S.sub(v.failKeys, ownA)); }
  else deferred = S.union(deferred, S.sub(v.keys, ownA));
}
deferred = S.sub(deferred, last);
const own = S.total(ownA), nLast = S.total(last), nDef = S.total(deferred);
const share = (x) => pct(Number(x) / Number(total));
console.log(`\nPool A's queue for the rest of #31:`);
console.log(`  searched itself      ${share(own)}`);
console.log(`  1. nobody claims     ${share(total - own - nLast - nDef)}   (handed out first; the dropped units are here)`);
console.log(`  2. deferred          ${share(nDef)}   (windows not proven, chunks under fail entries)`);
console.log(`  3. last              ${share(nLast)}   (proven windows)`);
console.log(`\nDone in ${el()}; ${fmt(B.scanned())} chunk searches in all. Records in ${OUT}`);
