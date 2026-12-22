// Merging two addresses of one owner: api/msgsig.js (signed messages as wallets make them, BIP-322 vectors) and
// POST /api/pool/merge in api/pool.js (both signatures, the credit moved, open leases, later pieces, invites, a redo).
// Run: node bitcoin/puzzle/tests/merge.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, POOL, p2wpkh, ok, eq, done } = require('./engine.js');
const MSG = require('../api/msgsig.js');
MSG.init(T);

// a "sign message" signature of key k (the 65-byte form) with the header base (27: P2PKH uncompressed, 31: Electrum's
// compressed, 39: BIP-137 P2WPKH)
function signCompact(k, msg, base) {
  k = BigInt(k);
  const z = BigInt('0x' + MSG.magicHash(msg).toString('hex'));
  const sig = T.sign(k, z), Q = S.mulG(k);
  for (let recid = 0; recid < 4; recid++) {
    const R = MSG._test.recover(z, sig.r, sig.s, recid);
    if (R && R[0] === Q[0] && R[1] === Q[1]) {
      const b = Buffer.alloc(65);
      b[0] = base + recid;
      Buffer.from(sig.r.toString(16).padStart(64, '0'), 'hex').copy(b, 1);
      Buffer.from(sig.s.toString(16).padStart(64, '0'), 'hex').copy(b, 33);
      return b.toString('base64');
    }
  }
  throw new Error('no recovery id');
}

console.log('signed messages: BIP-322 test vectors');
{
  const A = 'bc1q9vza2e8x573nczrlzms0wvx3gsqjx7vavgkx0l';
  const SIG_EMPTY = 'AkcwRAIgM2gBAQqvZX15ZiysmKmQpDrG83avLIT492QBzLnQIxYCIBaTpOaD20qRlEylyxFSeEA2ba9YOixpX8z46TSDtS40ASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=';
  const SIG_HW = 'AkcwRAIgZRfIY3p7/DoVTty6YZbWS71bc5Vct9p9Fia83eRmw2QCICK/ENGfwLtptFluMGs2KsqoNSk89pO7F29zJLUx9a/sASECx/EgAxlkQpQ9hYjgGu6EBCPMVPwVIVJqO4XCsMvViHI=';
  ok(MSG.verify(A, '', SIG_EMPTY), 'P2WPKH, the empty message');
  ok(MSG.verify(A, 'Hello World', SIG_HW), 'P2WPKH, "Hello World"');
  ok(!MSG.verify(A, 'Hello World', SIG_EMPTY), 'a signature of another message: refused');
  ok(!MSG.verify(A, 'Hello World!', SIG_HW), 'the message changed: refused');
  ok(!MSG.verify(p2wpkh(5), 'Hello World', SIG_HW), 'another address: refused');
  const TR = 'bc1ppv609nr0vr25u07u95waq5lucwfm6tde4nydujnu8npg4q75mr5sxq8lt3';
  ok(MSG.verify(TR, 'Hello World', 'AUHd69PrJQEv+oKTfZ8l+WROBHuy9HKrbFCJu7U1iK2iiEy1vMU5EfMtjc+VSHM7aU0SDbak5IUZRVno2P5mjSafAQ=='), 'P2TR key path, "Hello World"');
  ok(!MSG.verify(TR, 'Hello', 'AUHd69PrJQEv+oKTfZ8l+WROBHuy9HKrbFCJu7U1iK2iiEy1vMU5EfMtjc+VSHM7aU0SDbak5IUZRVno2P5mjSafAQ=='), 'P2TR, the message changed: refused');
}

console.log('signed messages: BIP-322 made by another library (bip322-js), one key for both');
{
  // P2SH-P2WPKH (an address starting with 3, Xverse's payment address) and P2TR with a 64-byte signature
  // (SIGHASH_DEFAULT, as Unisat and Xverse sign); the merge message of the two
  const SH = '3BSQu6fj2zNMDjiQEMnq4Y5PVFgjAQgm25', TR = 'bc1p3zsz42qdnzrqnjrlsjqp6nkt9skqv9rwc3fu37mys2alxj6sw84sayugeu';
  const m = `BumbleBeam puzzle pool: I own both addresses. Move all work of ${SH} to ${TR}`;
  const SIG_SH = 'AkcwRAIgK7KPwcZ8cSpE+6SFeE+lIIuM5ETHrz/YsNkfBrbdo1sCICEGA3Cflng4QtsnhZbOnnnUI4HFt8V/Le+1eRnbBaoeASEDXpV6/4z/3hwa6e/P8RWPUSt56ISHG3gqrQj3sati8sc=';
  const SIG_TR65 = 'AUG7pIMC3mFKYUUBoWwy+ur4fiUgB/2xXjj5EmNFaBA3vkefzX2ICYpcP3TuGzQFQxRiRripDx94M8nBnGWO6JVTAQ==';
  const SIG_TR64 = 'AUCBP2olaGAOFqZxJihr6diceD1OBzMxa/n/I+AE85LHFAqie+ljpEUOLcFrAjkUVOSKrjsLCXAk3hFbav6qk1tZ';
  ok(MSG.verify(SH, m, SIG_SH), 'P2SH-P2WPKH (3...), BIP-322');
  ok(!MSG.verify(SH, m + ' ', SIG_SH), 'P2SH-P2WPKH, the message changed: refused');
  ok(!MSG.verify(p2wpkh(5), m, SIG_SH), 'its signature for another address: refused');
  ok(MSG.verify(TR, m, SIG_TR65), 'P2TR, 65 bytes (SIGHASH_ALL)');
  ok(MSG.verify(TR, m, SIG_TR64), 'P2TR, 64 bytes (SIGHASH_DEFAULT)');
  ok(!MSG.verify(TR, m + ' ', SIG_TR64), 'P2TR 64, the message changed: refused');
  ok(!MSG.verify(SH, m, SIG_TR64) && !MSG.verify(TR, m, SIG_SH), 'each one for the other address: refused');
}

console.log('signed messages: the 65-byte form');
{
  ok(MSG.verify('1F3sAm6ZtwLAUnj7d38pGFxtP3RVEvtsbV', 'This is an example of a signed message.', 'H9L5yLFjti0QTHhPyFrZCT1V/MMnBtXKmoiKDZ78NDBjERki6ZTQZdSMCtkgoNmp17By9ItJr8o7ChX0XxY91nk='), 'a known P2PKH signature (uncompressed key)');
  ok(!MSG.verify('1F3sAm6ZtwLAUnj7d38pGFxtP3RVEvtsbV', 'This is an example of a signed message!', 'H9L5yLFjti0QTHhPyFrZCT1V/MMnBtXKmoiKDZ78NDBjERki6ZTQZdSMCtkgoNmp17By9ItJr8o7ChX0XxY91nk='), 'its message changed: refused');
  const a = p2wpkh(77), m = 'merge test';
  ok(MSG.verify(a, m, signCompact(77, m, 31)), 'bc1q signed Electrum style (header 31-34)');
  ok(MSG.verify(a, m, signCompact(77, m, 39)), 'bc1q signed BIP-137 (header 39-42)');
  ok(!MSG.verify(a, m, signCompact(77, m, 35)), 'a BIP-137 header of P2SH-P2WPKH for a bc1q address: refused');
  ok(!MSG.verify(a, m, signCompact(77, m, 27)), 'an uncompressed-key header for a bc1q address: refused');
  ok(!MSG.verify(a, m, signCompact(78, m, 39)), 'another key: refused');
  ok(!MSG.verify(a, m + '.', signCompact(77, m, 39)), 'another message: refused');
  for (const bad of ['', 'x', '!!!!', 'A'.repeat(3000), null, 42, Buffer.alloc(65).toString('base64'), Buffer.alloc(66, 1).toString('base64')]) ok(!MSG.verify(a, m, bad), 'garbage refused: ' + String(bad).slice(0, 12));
  ok(!MSG.verify('not an address', m, signCompact(77, m, 39)), 'not an address: refused');
}

(async () => {
  console.log('merging in the pool');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-merge-'));
  Object.assign(process.env, { POOL_CHUNK_BITS: '16', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '33'.repeat(32), FOUND_CHECK_SECONDS: '3600', POOL_MERGE_PER_MIN: '1000', POOL_MERGE_MOVE_BATCH: '2' });
  let clock = 1_800_000_000;
  Date.now = () => clock * 1000;
  const notes = [];
  const pool = require('../api/pool.js').createPool({
    dataDir: dir, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); }, notify: (t) => notes.push(t),
    target: () => 24, targets: () => [24], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
  });
  const db = pool.db;
  const leaseOf = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
  const checks = (L) => {
    const l = leaseOf(L.lease), from = (1n << BigInt(l.puzzle - 1)) + BigInt(l.chunk) * (1n << 16n);
    return JSON.parse(db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
  };
  let net = 0;
  const lease = async (addr, extra) => { clock += 61; const r = await pool.lease(Object.assign({ addr, slots: 256 }, extra || {}), 'n' + (net++)); if (r[0] !== 200) throw new Error(JSON.stringify(r)); return r[1]; };
  const piece = async (addr, extra) => { const L = await lease(addr, extra); clock += 5; const r = pool.report({ lease: L.lease, keys: checks(L), rate: 1e8 }); if (r[0] !== 200) throw new Error(JSON.stringify(r)); return L; };
  const player = (a) => db.prepare('SELECT * FROM players WHERE addr = ?').get(a);
  const pp = (a) => db.prepare('SELECT * FROM puzzle_players WHERE puzzle = 24 AND addr = ?').get(a);

  const kA = 1001, kB = 1002, kC = 1003, kD = 1004, A = p2wpkh(kA), B = p2wpkh(kB), C = p2wpkh(kC), D = p2wpkh(kD);
  const WHO = 'ab'.repeat(16);
  for (let i = 0; i < 3; i++) await piece(A, { who: WHO });
  for (let i = 0; i < 2; i++) await piece(B);
  await piece(C, { ref: A }); // C came by A's invite
  const openA = await lease(A, { who: WHO }); // a piece of A still searched at the merge
  const size = 2 ** 16;
  eq(player(A).chunks, 3, 'A: 3 pieces'); eq(player(B).chunks, 2, 'B: 2 pieces'); eq(player(C).ref, A, 'C was invited by A');

  const backD = (a) => db.prepare("SELECT COALESCE(SUM(d), 0) AS n FROM back_counts WHERE col = 'addr' AND k = ?").get(a).n;
  const backA0 = backD(A), backB0 = backD(B);
  ok(backA0 === 3 && backB0 === 2, 'the counts of the last days: A 3, B 2');
  const msg = pool.mergeMessage(A, B);
  ok(msg.includes(A) && msg.includes(B) && !/\n/.test(msg), 'the message names both addresses, on one line');
  const q = pool.mergeCheck({ from: A, to: B });
  ok(q[0] === 200 && q[1].message === msg && q[1].chunks === 3, 'GET /merge: the message to sign and what moves');
  eq(pool.mergeCheck({ from: A, to: A })[0], 400, 'the same address twice: 400');
  eq(pool.mergeCheck({ from: D, to: B })[0], 404, 'an address with no credited work: 404');
  eq(pool.mergeCheck({ from: 'nope', to: B })[0], 400, 'not an address: 400');
  eq(pool.mergeCheck({ from: A, to: PZ.address(24) })[0], 400, 'a puzzle address: 400');

  let r = pool.merge({ from: A, to: B, sig_from: signCompact(kA, msg, 39) }, 'm1');
  ok(r[0] === 403 && /keep/.test(r[1].error), 'the kept address unsigned: refused');
  r = pool.merge({ from: A, to: B, sig_from: signCompact(kC, msg, 39), sig_to: signCompact(kB, msg, 39) }, 'm1');
  ok(r[0] === 403 && /merge/.test(r[1].error), 'the merged address signed by another key: refused');
  r = pool.merge({ from: A, to: B, sig_from: signCompact(kA, msg + ' ', 39), sig_to: signCompact(kB, msg, 39) }, 'm1');
  eq(r[0], 403, 'a signature of another text: refused');
  r = pool.merge({ from: A, to: B, sig_from: signCompact(kA, pool.mergeMessage(B, A), 39), sig_to: signCompact(kB, pool.mergeMessage(B, A), 39) }, 'm1');
  eq(r[0], 403, 'signatures of the other direction: refused');
  ok(player(A) && player(A).chunks === 3, 'nothing moved by the refused tries');

  r = pool.merge({ from: A, to: B, sig_from: signCompact(kA, msg, 31), sig_to: signCompact(kB, msg, 39) }, 'm1');
  ok(r[0] === 200 && r[1].chunks === 3, 'both signed (Electrum style and BIP-137): merged', r);
  ok(!player(A) && !pp(A), 'A has no row any more');
  eq(player(B).chunks, 5, 'B: 5 pieces'); eq(player(B).keys, 5 * size, 'B: their keys');
  eq(pp(B).chunks, 5, "B's count on the puzzle: 5 pieces");
  eq(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE addr = ? AND status = 'done'").get(A).n, 3, "A's lease rows move after the answer (mergeMove), in batches");
  await pool.mergeMove();
  eq(db.prepare("SELECT COUNT(*) AS n FROM leases WHERE addr = ? AND status = 'done'").get(A).n, 0, "A's credited leases now carry B");
  eq(backD(B), backB0 + backA0, "the last days' counts moved with them (back_counts)"); eq(backD(A), 0, 'none left with A');
  eq(player(B).chunks, 5, 'B: still 5 pieces once moved');
  eq(leaseOf(openA.lease).addr, A, "the open lease keeps A (a find on it is committed to A)");
  eq(player(C).ref, B, "C now counts as B's invite");
  eq(db.prepare('SELECT COALESCE(SUM(keys), 0) AS k FROM addr_1h WHERE addr = ?').get(A).k, 0, "A's chart rows moved");
  eq(db.prepare('SELECT SUM(keys) AS k FROM addr_1h WHERE addr = ?').get(B).k, 5 * size, "B's chart holds all 5 pieces");
  ok(notes.some((t) => /Merged/.test(t)), 'the owner is told');

  const meA = pool.me(A)[1], meB = pool.me(B)[1];
  eq(meA.merged_into, B, "A's page: merged into B");
  ok(meB.merged.length === 1 && meB.merged[0].addr === A && meB.chunks === 5, "B's page lists A and has its pieces");
  const list = pool.merges().merges;
  ok(list.length === 1 && list[0].from === A && list[0].to === B && MSG.verify(A, list[0].message, list[0].sig_from) && MSG.verify(B, list[0].message, list[0].sig_to), 'the public list: both signatures check against the message');

  eq(pool.merge({ from: A, to: B, sig_from: signCompact(kA, msg, 39), sig_to: signCompact(kB, msg, 39) }, 'm1')[0], 409, 'merged again: 409');
  const m2 = pool.mergeMessage(C, A);
  eq(pool.merge({ from: C, to: A, sig_from: signCompact(kC, m2, 39), sig_to: signCompact(kA, m2, 39) }, 'm1')[0], 409, 'into a merged address: 409 (keep the address it went to)');

  console.log('after the merge');
  clock += 5;
  r = pool.report({ lease: openA.lease, keys: checks(openA), rate: 1e8 });
  eq(r[0], 200, 'the open piece of A is reported');
  eq(leaseOf(openA.lease).addr, B, 'credited to B, its lease row too');
  eq(player(B).chunks, 6, 'B: 6 pieces'); ok(!player(A), 'A stays without a row');
  clock += 61;
  r = await pool.lease({ addr: A, slots: 256 }, 'n-late');
  ok(r[0] === 400 && r[1].merged_into === B && /search under/.test(r[1].error), 'a new piece under A: refused, search under B (400: clients stop and show it)', r);
  r = await pool.lease({ addr: A, slots: 256, size: 'slice' }, 'n-late2');
  ok(r[0] === 400, 'a slice under A: refused too');
  r = await pool.lease({ addr: A, slots: 256, pieces: 4 }, 'n-late3');
  ok(r[0] === 400, 'a run of pieces under A: refused too');
  ok(pool.me(A)[1].merged_at > 0, "A's page has the merge's time");
  await piece(B, { who: WHO });
  eq(player(B).chunks, 7, 'the same browser searches on under B');

  // a failed report of the browser that searched A's pieces sends them back: taken from B, which is recounted
  const bad = await lease(B, { who: WHO });
  clock += 5;
  r = pool.report({ lease: bad.lease, keys: [], rate: 1e8 });
  ok(r[0] === 422 && r[1].back > 0, 'a failed report of that browser: its pieces go back (' + r[1].back + ')');
  eq(player(B).chunks, 7 - r[1].back, "B is recounted without them");
  eq(pp(B).chunks, 7 - r[1].back, "and B's count on the puzzle");

  console.log('a merge of the kept address later');
  const bLeft = player(B).chunks;
  const m3 = pool.mergeMessage(B, D);
  r = pool.merge({ from: B, to: D, sig_from: signCompact(kB, m3, 39), sig_to: signCompact(kD, m3, 39) }, 'm1');
  eq(r[0], 200, 'B merged into D (D had no work: it gets a row)');
  eq(pool.me(A)[1].merged_into, D, 'A now points at D, in one step');
  eq(player(D).chunks, bLeft, 'D holds all of it (' + bLeft + ' pieces)');
  eq(player(C).ref, D, "C's invite follows to D");
  await pool.mergeMove();
  const rowA = pool.merges().merges.find((m) => m.from === A);
  ok(rowA.to === D && rowA.signed_to === B && rowA.message === pool.mergeMessage(A, B) && MSG.verify(A, rowA.message, rowA.sig_from) && MSG.verify(B, rowA.message, rowA.sig_to),
    'the public list after a chain: A is now in D, its signatures (to B) still check', rowA);
  ok(pool.merges(1).merges.length === 0 && pool.merges().more === false, 'the list in pages');

  console.log('a redo before the lease rows moved');
  const kH = 1008, kI = 1009, H = p2wpkh(kH), I = p2wpkh(kI), WHO2 = 'cd'.repeat(16);
  for (let i = 0; i < 3; i++) await piece(H, { who: WHO2 });
  await piece(I);
  const badH = await lease(I, { who: WHO2 });
  const m5 = pool.mergeMessage(H, I);
  eq(pool.merge({ from: H, to: I, sig_from: signCompact(kH, m5, 39), sig_to: signCompact(kI, m5, 39) }, 'm1')[0], 200, 'H merged into I');
  ok(player(I).chunks === 4 && db.prepare("SELECT COUNT(*) AS n FROM leases WHERE addr = ? AND status = 'done'").get(H).n === 3, 'I: 4 pieces at once, H\'s rows not moved yet');
  clock += 5;
  r = pool.report({ lease: badH.lease, keys: [], rate: 1e8 });
  ok(r[0] === 422 && r[1].back === 3, "a failed report of H's browser takes back H's 3 pieces, still under H");
  ok(!player(H) && !pp(H), 'H gets no row back (recounted as I)');
  eq(player(I).chunks, 1, 'I: 1 piece'); eq(pp(I).chunks, 1, "and I's count on the puzzle");
  ok(db.prepare('SELECT COUNT(*) AS n FROM addr_1h WHERE addr = ?').get(H).n === 0, 'no chart rows made for H by the redo');
  await pool.mergeMove();
  eq(player(I).chunks, 1, 'I: still 1 piece once moved');

  console.log('invites around a merge');
  const kE = 1005, kF = 1006, kG = 1007, E = p2wpkh(kE), F = p2wpkh(kF), G = p2wpkh(kG);
  await piece(F);
  await piece(E, { ref: F }); // E was invited by F
  eq(player(E).ref, F, 'E invited by F');
  const m4 = pool.mergeMessage(F, E);
  eq(pool.merge({ from: F, to: E, sig_from: signCompact(kF, m4, 39), sig_to: signCompact(kE, m4, 39) }, 'm1')[0], 200, 'F merged into E, the address it invited');
  eq(player(E).ref, null, 'E is not "invited by" the address merged into it');
  await piece(G, { ref: A }); // an old invite link of A (A went to B, B to D)
  eq(player(G).ref, D, 'an invite link of a merged address invites for the address kept');
  const pre = db.prepare('SELECT COUNT(*) AS n FROM players WHERE ref = addr').get().n;
  eq(pre, 0, 'nobody is invited by itself');

  console.log('limits');
  let lim = 0;
  for (let i = 0; i < 1100; i++) if (pool.merge({ from: C, to: D }, 'flood')[0] === 429) lim++;
  ok(lim > 0, 'a network trying too often: 429');
  clock += 61;
  for (let n = 0; n < 50; n++) for (let i = 0; i < 20; i++) pool.merge({ from: 'x' + i, to: 'y' }, 'junk' + n);
  eq(pool.merge({ from: C, to: D, sig_from: 'x', sig_to: 'y' }, 'honest')[0], 403, 'garbage from many networks never uses up the others\' merges');
  let all = 0;
  for (let n = 0; n < 700; n++) if (pool.merge({ from: C, to: D, sig_from: 'x', sig_to: 'y' }, 'many' + n)[0] === 429) all++;
  eq(all, 0, 'signatures not of a signature\'s form: refused before the checks, never counted');
  const wrong = signCompact(kA, 'another text', 39);
  for (let n = 0; n < 700; n++) if (pool.merge({ from: C, to: D, sig_from: wrong, sig_to: wrong }, 'many' + n)[0] === 429) all++;
  ok(all > 0, 'all networks together: at most POOL_MERGE_ALL_PER_MIN signature checks a minute');
  pool.stop();

  console.log('old slices folded before the lease rows moved');
  {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-merge2-'));
    process.env.POOL_SLICES = '1'; process.env.POOL_REDO_WINDOW = '5';
    const p2 = require('../api/pool.js').createPool({
      dataDir: dir2, secp: S, tx: T, kit: K, node: async () => { throw new Error('no node in these tests'); }, notify: () => {},
      target: () => 24, targets: () => [24], solved: () => false, address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    });
    const d2 = p2.db;
    const ck = (L) => JSON.parse(d2.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(L.lease).checks).map((x) => '0x' + (BigInt(L.from) + BigInt('0x' + x)).toString(16));
    const one = async (addr, extra) => { clock += 61; const r = await p2.lease(Object.assign({ addr, slots: 256 }, extra || {}), 'q' + (net++)); if (r[0] !== 200) throw new Error(JSON.stringify(r)); clock += 2; const q2 = p2.report({ lease: r[1].lease, keys: ck(r[1]), rate: 1e8 }); if (q2[0] !== 200) throw new Error(JSON.stringify(q2)); return r[1]; };
    const kP = 1010, kQ = 1011, P = p2wpkh(kP), Q = p2wpkh(kQ), W = 'ef'.repeat(16);
    const pl = (a) => d2.prepare('SELECT chunks, slices, keys FROM players WHERE addr = ?').get(a);
    for (let i = 0; i < 6; i++) await one(P, { size: 'slice', who: W });
    await one(Q);
    clock += 31 * 86400; // the slices past the fold age
    for (let i = 0; i < 2; i++) await one(P, { who: W });
    const before = pl(P).slices;
    ok(before > 0, 'P has ' + before + ' old slices');
    const m6 = p2.mergeMessage(P, Q);
    eq(p2.merge({ from: P, to: Q, sig_from: signCompact(kP, m6, 39), sig_to: signCompact(kQ, m6, 39) }, 'm1')[0], 200, 'P merged into Q');
    const foldNow = () => { fs.writeFileSync(path.join(dir2, 'fold-ok'), String(clock)); return p2.fold(); };
    const folded = await foldNow();
    ok(folded > 0, 'the monthly fold takes the old slices before the rows moved (' + folded + ')');
    eq(d2.prepare('SELECT COUNT(*) AS n FROM slice_folds WHERE addr = ?').get(P).n, 0, 'folded under Q, not under P');
    await p2.mergeMove();
    eq(pl(Q).slices, before, "Q holds P's slices");
    clock += 61;
    const L = await p2.lease({ addr: Q, slots: 256, who: W }, 'q-bad'); clock += 2;
    const rb = p2.report({ lease: L[1].lease, keys: [], rate: 1e8 });
    ok(rb[0] === 422 && rb[1].back === 2, "a failed report takes back P's two recent pieces");
    eq(pl(Q).slices, before, 'and Q keeps the folded slices after the recount');
    // a fold left under a merged address (by a build before this one) goes to the address kept at the next move
    d2.prepare('INSERT INTO slice_folds (addr, puzzle, n, pieces, first, joined, last) VALUES (?, 24, 3, 2, 1, 1, 1)').run(P);
    const fq = () => d2.prepare('SELECT SUM(n) AS n, SUM(pieces) AS p FROM slice_folds WHERE addr = ?').get(Q), q0 = fq();
    await p2.mergeMove();
    ok(!d2.prepare('SELECT 1 FROM slice_folds WHERE addr = ?').get(P), 'an old fold under P is moved to Q');
    ok(fq().n === q0.n + 3 && fq().p === q0.p + 2, '... its slices and its whole pieces', fq());
    // whole pieces folded under an address merged later, and folded while their rows still name it
    const kR = 1012, R = p2wpkh(kR), kT = 1013, T2 = p2wpkh(kT), mv = (f, t, kf, kt, c) => { const m = p2.mergeMessage(f, t); return p2.merge({ from: f, to: t, sig_from: signCompact(kf, m, 39), sig_to: signCompact(kt, m, 39) }, c)[0]; };
    const pieces = (a) => d2.prepare('SELECT COALESCE(SUM(pieces), 0) AS n FROM slice_folds WHERE addr = ?').get(a).n;
    for (let i = 0; i < 3; i++) await one(R);
    for (let i = 0; i < 2; i++) await one(T2);
    clock += 31 * 86400;
    await foldNow();
    eq(pieces(R) + '/' + pieces(T2), '3/2', 'whole pieces folded per address');
    eq(mv(R, T2, kR, kT, 'm2'), 200, 'R merged into T');
    await p2.mergeMove();
    eq(pieces(R) + '/' + pieces(T2), '0/5', '... their folds with it');
    const kU = 1014, U = p2wpkh(kU);
    for (let i = 0; i < 2; i++) await one(U, { who: W });
    clock += 31 * 86400;
    eq(mv(U, T2, kU, kT, 'm3'), 200, 'U merged into T, its old rows not moved yet');
    await Promise.all([foldNow(), p2.mergeMove()]);
    eq(pieces(U) + '/' + pieces(T2), '0/7', 'folded under the address kept, none twice');
    eq(pl(T2).chunks, 7, 'the searcher holds all seven');
    await one(T2, { who: W });
    clock += 61;
    const L2 = await p2.lease({ addr: T2, slots: 256, who: W }, 'q-bad2'); clock += 2;
    p2.report({ lease: L2[1].lease, keys: [], rate: 1e8 });
    eq(pl(T2).chunks, 7, '... and after a recount');
    p2.stop();
  }

  done();
})().catch((e) => { console.error(e); process.exitCode = 1; });
