// Unit tests of api/finds.js in-process on #20 (8 pieces of 2^16) with a made-up 7.1 BTC coin on mock.js (node and
// Slipstream); the finder's share is 1 BTC, the pool's 6.1. No network. Run: node bitcoin/puzzle/tests/finds.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { S, T, K, PZ, KEY, PUZZLE, ADDRESS, FINDER, POOL, COIN, fund, p2wpkh, ok, eq, done } = require('./engine.js');
const { createMock } = require('./mock.js');
const { VAULT_KEY } = require('./stack.js');
const SEAL = require('../web/engine/seal.js');

const SHARE = K.finderSats(PUZZLE); // 1 BTC
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const now0 = () => Math.floor(Date.now() / 1000);
const spk = (a) => S.toHex(T.addressScript(a).script);
const outTo = (hex, addr) => T.parse(hex).outs.filter((x) => S.toHex(x.script) === spk(addr)).reduce((a, x) => a + x.value, 0);

(async () => {
  const mock = await createMock().listen();
  mock.coins[ADDRESS] = [COIN];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
  Object.assign(process.env, {
    POOL_CHUNK_BITS: '16', POOL_PAYOUT_ADDRESS: POOL, POOL_SECRET: '11'.repeat(32), POOL_VAULT_KEY: VAULT_KEY,
    RELAY_SLIPSTREAM_URL: mock.url + '/slip', FOUND_CHECK_SECONDS: '3600',
  });
  async function node(p) {
    const r = await fetch(mock.url + '/node' + p);
    if (!r.ok) throw new Error(p + ': ' + r.status);
    return (r.headers.get('content-type') || '').includes('json') ? r.json() : r.text();
  }
  const make = (d, told, extra) => require('../api/pool.js').createPool(Object.assign({
    dataDir: d, secp: S, tx: T, kit: K, node, target: () => PUZZLE, targets: () => [PUZZLE, PUZZLE + 1], address: (n) => PZ.address(n), tip: () => 900000, blockHash: async (h) => h.toString(16).padStart(64, '0'),
    // the vault's check file made at the first start: told, tested on its own ('the vault's key checked on start')
    notify: (m, level) => { if (told && !/check file was made/.test(m)) { told.push(m); (told.levels = told.levels || []).push(level || 'critical'); } },
  }, extra || {}));
  // a pool's handler behind an in-process HTTP server, as server.js serves it: { srv, base, post(at, body) → [status, json] }
  async function serveIn(p) {
    const send = (res, code, obj) => { if (res.writableEnded) return; res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const srv = require('http').createServer((q, s) => p.handle(q, s, new URL('http://x' + q.url), send).then((d) => { if (!d) send(s, 404, {}); }));
    await new Promise((a) => srv.listen(0, '127.0.0.1', a));
    const base = 'http://127.0.0.1:' + srv.address().port;
    const post = async (at, body) => { const x = await fetch(base + at, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return [x.status, await x.json()]; };
    return { srv, base, post };
  }
  const posts = () => mock.log.filter((x) => x.method === 'POST' && x.path === '/slip/api/transactions').map((x) => JSON.parse(x.body).tx_hex);
  function reset(coins) { mock.coins[ADDRESS] = coins || [COIN]; mock.spent = {}; mock.pending = {}; mock.mara.clear(); mock.log.length = 0; mock.utxoDown = false; mock.fees.fastestFee = 12; mock.slipPost = null; mock.slipEnforce = false; mock.slipRate = 2; }

  const pool = make(dir);
  const db = pool.db, F = pool.finds;
  const leaseOf = (id) => db.prepare('SELECT * FROM leases WHERE id = ?').get(id);

  console.log('leases: a payout address is required');
  eq((await pool.lease({}, 'c0'))[0], 400, 'no address: 400');
  ok(/payout address is required/.test((await pool.lease({}, 'c0'))[1].error), 'no address: says an address is required');
  eq((await pool.lease({ addr: ADDRESS, slots: 256 }, 'c0'))[0], 400, 'a puzzle address as the payout: 400');

  // two clients, so the open-piece limit doesn't bite
  const leases = [];
  for (let i = 0; i < 8; i++) { const r = await pool.lease({ addr: FINDER, slots: 256 }, 'c' + (i % 2)); eq(r[0], 200, 'lease ' + (i + 1) + ' of 8'); leases.push(r[1]); }
  const inPiece = (L) => KEY >= BigInt(L.from) && KEY <= BigInt(L.to);
  const mine = leases.find(inPiece);
  const other = leases.find((L) => L !== mine);
  ok(!!mine && !!other, 'the key is in exactly one of them');

  function honest(L, o) {
    o = o || {};
    const salt = o.salt || crypto.randomBytes(32).toString('hex');
    const payout = o.payout || FINDER;
    const commitment = K.commitment(o.key || KEY, payout, salt);
    const stamp = Uint8Array.from([0xf0, 4, 9, 9, 9, 9, 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 21, 20].concat(Array.from(new TextEncoder().encode('https://cal.example/'))));
    return { lease: L.lease, key: '0x' + (o.key || KEY).toString(16), salt, payout, commitment, ots: K.b64(K.otsFile(commitment, [stamp])) };
  }
  async function fresh(told, extra) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
    const p = make(d, told, extra);
    const ls = [];
    for (let i = 0; i < 8; i++) ls.push((await p.lease({ addr: FINDER, slots: 256 }, 'c' + (i % 2)))[1]);
    return { p, d, L: ls.find(inPiece), ls, told };
  }
  // a restart: the same data directory, nothing in memory
  function restart(f) { f.p.stop(), f.p.db.close(); f.p = make(f.d, f.told); return f.p; }

  console.log('POST /api/pool/found: refused');
  let r = await F.found(Object.assign(honest(mine), { key: '0xd2c56' }));
  eq(r[0], 422, 'a wrong key: 422'); ok(/does not open/.test(r[1].error), 'a wrong key: says so', r[1]);
  eq(leaseOf(mine.lease).status, 'open', 'a wrong key: the piece stays open');
  // (the real key outside a lease's piece is that lease's find: 'POST /api/pool/found: the real key just past the piece')
  const notOther = BigInt(mine.from) === KEY ? BigInt(mine.from) + 1n : BigInt(mine.from);
  r = await F.found(honest(other, { key: notOther }));
  eq(r[0], 422, 'a wrong key outside the lease\'s piece: 422'); ok(/not in this lease/.test(r[1].error), '... saying it is not in the piece', r[1]);
  eq(leaseOf(other.lease).status, 'open', '... that piece stays open');
  r = await F.found(Object.assign(honest(other), { key: '0x1' }));
  ok(r[0] === 422 && /not in this lease/.test(r[1].error), 'a key outside the puzzle\'s range: 422 at once', r);
  const logged = [], log0 = console.log;
  console.log = (...a) => { logged.push(a.join(' ')); log0(...a); };
  try { r = await F.found(Object.assign(honest(mine), { commitment: 'ab'.repeat(32) })); } finally { console.log = log0; }
  const why = logged.filter((x) => /kept as 'failed'/.test(x));
  ok(why.length === 1 && /puzzle #20/.test(why[0]) && /422: the commitment does not match/.test(why[0]), 'why the key was kept as failed is in the log', logged);
  ok(!why.join().includes('d2c55') && !why.join().includes(FINDER) && !why.join().includes(mine.from.replace(/^0x/, '')) && !why.join().includes(mine.lease), '... without the key, the address, the piece or the lease', why);
  eq(r[0], 422, 'a wrong commitment: 422'); ok(/commitment does not match/.test(r[1].error), 'a wrong commitment: says so', r[1]);
  eq(db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, '... no find is recorded');
  let kv = db.prepare('SELECT * FROM vault').get();
  ok(kv && kv.source === 'failed' && kv.lease === mine.lease && JSON.parse(kv.piece).from === mine.from && JSON.parse(kv.piece).to === mine.to, '... and the key is not lost: kept in the vault with its piece (where it lies)', kv);
  ok(kv && F._vault.get(kv.address).key === '0x' + KEY.toString(16), '... sealed in its file');
  r = await F.found(honest(mine, { payout: p2wpkh(3) }));
  eq(r[0], 422, 'a payout address other than the lease\'s: 422'); ok(/not the one this piece was searched for/.test(r[1].error), 'another payout: says so', r[1]);
  // a piece searched under an address merged since into the lease's (its credit moved there): the find committed to
  // the address it was searched under passes the payout check (here it then fails on its commitment, on purpose)
  db.prepare('INSERT INTO merges (src, dst, signed_to, at, sig_src, sig_dst) VALUES (?, ?, ?, 0, ?, ?)').run(p2wpkh(3), FINDER, FINDER, 'x', 'x');
  r = await F.found(Object.assign(honest(mine, { payout: p2wpkh(3) }), { commitment: 'ab'.repeat(32) }));
  ok(r[0] === 422 && /commitment does not match/.test(r[1].error), 'a payout merged into the lease\'s address: past the payout check', r[1]);
  db.prepare('DELETE FROM merges').run();
  eq(db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, 'nothing recorded by any refused request');
  ok(!mock.log.some((x) => x.method === 'POST'), 'no refused request sent anything to a relay');

  console.log('POST /api/pool/found: an honest find');
  const H = honest(mine);
  // older pages also sent txs and receipts: ignored
  const theirs = T.sweep(KEY, [COIN], [{ address: FINDER, value: 709990000 }]).hex;
  r = await F.found(Object.assign({}, H, { txs: [{ relay: 'slipstream', hex: theirs }], receipts: { slipstream: { ok: true } } }));
  eq(r[0], 200, 'accepted'); eq(r[1].find.status, 'pending', 'pending until the spend');
  ok(!r[1].already, '... the first time, not "already"');
  const rc = r[1].find.receipt;
  ok(rc && K.receiptVerify(rc), 'the pool\'s receipt comes back, its signature holds');
  ok(rc && rc.body.commitment === H.commitment && rc.body.payout === FINDER && rc.body.finder_sats === SHARE && rc.body.txids.length === 1 && rc.body.puzzle === PUZZLE && rc.body.lease === mine.lease, '... about this find: the commitment, the address, the fixed share (1 BTC on #20), the claim', rc && rc.body);
  eq(r[1].find.finder_sats, SHARE, 'the answer says the finder\'s satoshis'); eq(r[1].find.txids.length, 1, '... and the claim\'s txid');
  ok(rc && rc.pub === K.pubHex(BigInt('0x' + fs.readFileSync(path.join(dir, 'receipt-key'), 'utf8').trim())), '... signed with the key the server keeps (a file in DATA_DIR without POOL_RECEIPT_KEY)');
  const row = db.prepare('SELECT * FROM finds').get();
  ok(row && row.key === null && row.salt === null, 'recorded without the key and without the salt');
  ok(!JSON.stringify(row).includes(KEY.toString(16).padStart(64, '0')) && !JSON.stringify(row).includes('d2c55'), 'the key is nowhere in the row');
  eq(row.payout, FINDER, 'the payout address is'); eq(row.commitment, H.commitment, 'the commitment is'); eq(row.source, 'pool', 'a pool find');
  const vr = db.prepare('SELECT * FROM vault').get(), sec = F._vault.get(vr.address);
  ok(vr.source === 'pool' && vr.status === 'find' && vr.lease === mine.lease && vr.commitment === H.commitment, 'the vault\'s row is the find\'s now (the key kept after the failed try)', vr);
  ok(sec.key === '0x' + KEY.toString(16) && sec.salt === H.salt && Object.keys(sec.txs).join() === r[1].find.txids.join(), 'the sealed file: the key, the salt and the signed claim, written before the answer');
  ok(!JSON.stringify(row).includes(sec.txs[r[1].find.txids[0]].slice(0, 200)), 'the signed claim (with the public key) is not in the database');
  eq(leaseOf(mine.lease).status, 'found', 'the piece is closed');
  await wait(300);
  const claim0 = sec.txs[r[1].find.txids[0]];
  ok(posts().includes(claim0), 'the server sent its claim through Slipstream at once');
  ok(!posts().includes(theirs), '... never the transaction the old page sent');
  ok(!mock.log.some((x) => x.method === 'POST' && x.path.startsWith('/node/')), 'the server never gave a transaction to the node');
  eq(outTo(claim0, FINDER), SHARE, 'the claim pays the finder the fixed share');
  const c0 = T.parse(claim0), fee0 = COIN.value - c0.outs.reduce((a, x) => a + x.value, 0);
  eq(outTo(claim0, POOL), COIN.value - SHARE - fee0, '... and the pool all the rest less the fee');
  r = await pool.lease({ addr: FINDER, slots: 256 }, 'c9');
  ok(!r[1].found, 'while the claim waits for its block, the pool goes on as if nothing happened: no pause, no word of a find', r);
  ok(!pool.stats().found, '... the stats say nothing either');

  console.log('the same find again (an answer lost, the browser back, support or /send with the saved file)');
  r = await F.found(honest(mine)); // a fresh salt: another commitment for the same piece
  eq(r[0], 409, 'the same piece with another commitment: 409 (a replay)');
  mock.log.length = 0;
  r = await F.found(H);
  ok(r[0] === 200 && r[1].already === true && r[1].find.status === 'pending' && r[1].find.receipt.sig === rc.sig, 'the very same find again: 200, "already", the same receipt');
  eq(db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, '... and still one find');
  eq(posts().length, 0, '... nothing signed or sent again for it');
  const both = await Promise.all([F.found(H), F.found(H), F.tick()]);
  ok(both[0][0] === 200 && both[1][0] === 200, 'the same find twice at once with the watch\'s round: both answered 200, no error', both.map((x) => x && x[0]));
  eq(db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, '... one find recorded');

  console.log('POST /api/pool/found/check: { commitment, salt } sealed tells the finder; { commitment } alone, nothing before the claim is mined');
  let ck = F.check({ commitment: H.commitment, salt: H.salt }, true);
  ok(ck[0] === 200 && ck[1].recorded && ck[1].status === 'pending' && K.receiptVerify(ck[1].receipt) && ck[1].txids.length === 1 && !ck[1].published, 'the salt proved: recorded, pending, the receipt and txids, nothing published', ck[1]);
  ok(!JSON.stringify(ck[1]).includes('d2c55'), '... no key');
  ck = F.check({ commitment: 'cd'.repeat(32), salt: H.salt }, true);
  ok(ck[0] === 200 && ck[1].recorded === false, 'an unknown commitment: recorded false (the page sends its find again)');
  eq(F.check({ commitment: 'x' })[0], 400, 'not a commitment: 400');
  // the commitment went to four calendars: whoever reads it there learns nothing before the claim is mined
  const hid = [F.check({ commitment: H.commitment }), F.check({ commitment: 'cd'.repeat(32) }), F.check({ commitment: H.commitment, salt: H.salt })];
  ok(hid.every((x) => x[0] === 200 && JSON.stringify(x[1]) === '{"hidden":true}'), 'no proof (or a salt sent in the clear): the same { hidden: true } for a find and an unknown commitment', hid);
  const wrongSalt = F.check({ commitment: H.commitment, salt: 'ee'.repeat(32) }, true), noSalt = F.check({ commitment: H.commitment }, true);
  ok([wrongSalt, noSalt].every((x) => x[0] === 200 && JSON.stringify(x[1]) === '{"recorded":false}'), 'a salt that does not prove it (or none): what an unknown commitment gets, { recorded: false }', [wrongSalt, noSalt]);

  console.log('the piece is never handed out again');
  db.prepare("UPDATE leases SET expires = 0 WHERE status = 'open'").run();
  pool.sweep();
  ok(!db.prepare('SELECT 1 FROM retry WHERE chunk = ?').get(leaseOf(mine.lease).chunk), 'its piece is not on the retry list');
  const again = [];
  for (let i = 0; i < 10; i++) { const x = await pool.lease({ addr: FINDER, slots: 256 }, 'd' + i); if (x[0] === 200) again.push(x[1]); }
  eq(again.length, 7, 'the 7 other pieces come back, one by one');
  ok(!again.some(inPiece), 'the piece with the key is never among them');
  eq(pool.report({ lease: mine.lease, keys: [] })[0], 409, 'its lease cannot be reported or reused');

  console.log('nothing public before the claim is mined');
  eq(F.list().finds.length, 0, 'GET /api/pool/finds: no find listed while its claim waits (whoever learned of it could search the pieces he gave back)');

  console.log('the fee bump: only after a block of MARA\'s without the claim');
  mock.log.length = 0;
  const newPosts = () => posts().filter((x) => x !== claim0);
  await F.tick(); // the first look only records the tip
  mock.tip += 3; await F.tick();
  eq(newPosts().length, 0, 'three blocks by other miners: not signed again (only MARA can mine a Slipstream transaction)');
  mock.tip += 1; mock.mara.add(mock.tip); await F.tick();
  const bumped = newPosts()[0];
  ok(!!bumped, 'MARA mined a block without it: signed again and sent to Slipstream');
  const c1 = T.parse(bumped), fee1 = COIN.value - c1.outs.reduce((a, x) => a + x.value, 0);
  eq(outTo(bumped, FINDER), SHARE, 'the finder\'s output is exactly as before');
  ok(fee1 > fee0 && outTo(bumped, POOL) === outTo(claim0, POOL) - (fee1 - fee0), 'the pool\'s output pays the extra fee', { before: fee0, after: fee1 });
  eq(Math.round(fee1 / c1.size), Math.ceil(12 * 1.5), 'at half again the rate');
  eq(c1.ins.map((x) => x.txid + ':' + x.vout).join(), COIN.txid + ':0', 'spending the same coin (it replaces the first)');
  ok(JSON.parse(db.prepare('SELECT txids FROM finds').get().txids).includes(c1.txid), 'the new txid is recorded');
  ok(F._vault.get(ADDRESS).txs[c1.txid] === bumped, '... and the signed transaction kept in the vault before it was sent');
  // the cap: once at 2000 sat/vB, no further bump
  const cl = JSON.parse(db.prepare('SELECT claim FROM finds').get().claim);
  db.prepare('UPDATE finds SET claim = ?').run(JSON.stringify(Object.assign(cl, { rate: K.MAX_RATE })));
  mock.log.length = 0;
  mock.tip += 1; mock.mara.add(mock.tip); await F.tick();
  eq(newPosts().filter((x) => x !== bumped).length, 0, 'a MARA block right after the new signing: not counted (its template may be older than the transaction)');
  mock.tip += 1; mock.mara.add(mock.tip); await F.tick();
  eq(posts()[0], bumped, 'at the cap: the same transaction again, no higher fee');
  {
    // the node far behind (a long outage): at most 12 blocks asked for a round, the rest on the next rounds
    const h0 = JSON.parse(db.prepare('SELECT watch FROM finds').get().watch).height;
    mock.tip += 30; mock.log.length = 0; await F.tick();
    const h1 = JSON.parse(db.prepare('SELECT watch FROM finds').get().watch).height;
    eq(h1 - h0, 12, '30 blocks behind: 12 looked at in this round');
    eq(mock.log.filter((x) => /^\/node\/block-height\//.test(x.path)).length, 12, '... 12 blocks asked of the node');
    await F.tick(); await F.tick();
    eq(JSON.parse(db.prepare('SELECT watch FROM finds').get().watch).height, h0 + 30, '... the rest in the next two rounds');
  }

  console.log('the spend');
  mock.mine(c1.txid, null, 1);
  await F.tick();
  eq(db.prepare('SELECT status FROM finds').get().status, 'pending', 'mined, one block deep: not published yet (a reorganisation could undo it)');
  let pub = F.list().finds[0];
  ok(pub && pub.commitment === H.commitment && pub.ots, 'the claim in a block: the find is public now, its commitment and .ots');
  ok(!('key' in pub) && !('salt' in pub) && !('piece' in pub) && !('txids' in pub), '... no key, salt, piece or txids before it is deep');
  ck = F.check({ commitment: H.commitment });
  ok(ck[0] === 200 && ck[1].recorded && ck[1].status === 'pending' && ck[1].txids.length === 2 && !ck[1].published, 'found/check in the clear: told now that the claim is in a block (as /api/pool/finds tells it)', ck[1]);
  await wait(1100); // the stats are kept for a second
  ok(pool.stats().found && pool.stats().found.puzzle === PUZZLE && pool.stats().puzzle === PUZZLE + 1, '... the stats say a key was found, and the pool is on #' + (PUZZLE + 1));
  r = await pool.lease({ addr: FINDER, slots: 256 }, 'c8');
  ok(r[0] === 200 && r[1].puzzle === PUZZLE + 1, '... and pieces of #' + (PUZZLE + 1) + ' are handed out, no pause', r);
  pool.release({ lease: r[1].lease });
  mock.tip += 4; await F.tick();
  eq(db.prepare('SELECT status FROM finds').get().status, 'pending', 'five deep: still not');
  mock.tip += 1; await F.tick();
  const done1 = db.prepare('SELECT * FROM finds').get();
  eq(done1.status, 'claimed', 'claimed by our own transaction');
  eq(done1.key, '0x' + KEY.toString(16), 'the key is written down now (nothing left to steal)');
  eq(done1.salt, H.salt, 'and the salt');
  eq(done1.claim_hex, bumped, 'and the claim transaction');
  pub = F.list().finds[0];
  ok(pub.key && pub.salt && pub.piece.from === mine.from && pub.claim_hex === bumped, 'all of it public now: key, salt, piece, transaction');
  eq(K.commitment(BigInt(pub.key), pub.payout, pub.salt), pub.commitment, 'and it checks: sha256(key ‖ payout ‖ salt) = the commitment');
  eq(F.announced().length, 0, 'nothing announced and waiting');
  await wait(1100);
  ok(!pool.stats().found && pool.stats().puzzle === PUZZLE + 1, '... the stats say no more of it, the pool still on #' + (PUZZLE + 1) + ' (the radar here still lists #' + PUZZLE + ': it went back to it)');
  ck = F.check({ commitment: H.commitment })[1];
  ok(ck.status === 'claimed' && ck.published && ck.published.key === '0x' + KEY.toString(16) && ck.published.salt === H.salt, 'found/check: the key and the salt, now public (a page that no longer holds the key shows it)', ck);
  ok(fs.existsSync(path.join(dir, 'vault', ADDRESS + '.key')) && db.prepare('SELECT status FROM vault').get().status === 'published', 'the vault keeps its file, the row says published');
  r = await F.found(H);
  ok(r[0] === 200 && r[1].already && r[1].find.status === 'claimed', 'the finder\'s browser sending it once more changes nothing');

  console.log('HTTP: sealed requests, as a page sends them, and the saved file posted again');
  {
    reset();
    const f = await fresh(), h = honest(f.L);
    const { srv, base, post } = await serveIn(f.p), pub2 = f.p.transportPub;
    r = await post('/api/pool/found', h);
    ok(r[0] === 400 && /sealed body is required/.test(r[1].error), 'a find in the clear: refused, nothing read from it');
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, '... and nothing recorded');
    let s1 = await SEAL.seal('/api/pool/solo', h, pub2);
    eq((await post('/api/pool/found', s1.body))[0], 400, 'sealed for another endpoint (the path is bound in): refused');
    s1 = await SEAL.seal('/api/pool/found', h, pub2);
    const bad = Object.assign({}, s1.body, { data: s1.body.data.slice(0, -8) + (s1.body.data.slice(-8, -4) === 'AAAA' ? 'BBBB' : 'AAAA') + s1.body.data.slice(-4) });
    eq((await post('/api/pool/found', bad))[0], 400, 'a sealed body changed on the way: refused');
    const stranger = crypto.createECDH('prime256v1'); stranger.generateKeys();
    eq((await post('/api/pool/found', (await SEAL.seal('/api/pool/found', h, stranger.getPublicKey('hex'))).body))[0], 400, 'sealed for another key: refused');
    r = await post('/api/pool/found', s1.body);
    ok(r[0] === 200 && r[1].seal === 1 && !r[1].ok && !JSON.stringify(r[1]).includes(h.commitment), 'sealed: taken, and the answer comes back sealed (nothing of it readable)');
    const a = await s1.open(r[1]);
    ok(a.ok && a.find && a.find.status === 'pending' && a.find.commitment === h.commitment && K.receiptVerify(a.find.receipt), '... the page opens it: the find, pending, with the receipt');
    // a .bbfind's sealed body reposted as is (support, /send): the same find, nothing new
    const file = { v: 2, what: 'find', path: '/api/pool/found', sealed: s1.body, puzzle: PUZZLE, address: ADDRESS, payout: FINDER, commitment: h.commitment, lease: f.L.lease, source: 'pool', created: 1 };
    const r2 = await post(file.path, JSON.parse(JSON.stringify(file.sealed)));
    ok(r2[0] === 200 && r2[1].seal === 1, 'the saved sealed body posted again by someone else: 200 (sealed, for the page that made it)');
    ok((await s1.open(r2[1])).already === true, '... and it says "already": the same find');
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, '... one find');
    const ck2 = await post('/api/pool/found/check', { commitment: file.commitment });
    ok(ck2[0] === 200 && ck2[1].hidden === true && !ck2[1].recorded && !JSON.stringify(ck2[1]).includes(String(PUZZLE)), 'POST /api/pool/found/check in the clear (an older .bbfind): hidden until the claim is mined', ck2[1]);
    // what keep.js keeps with the find and puts in the .bbfind as `check`: the salt sealed for found/check alone
    const chk = await SEAL.seal('/api/pool/found/check', { commitment: h.commitment, salt: h.salt }, pub2);
    for (let i = 0; i < 2; i++) {
      const ck3 = await post('/api/pool/found/check', JSON.parse(JSON.stringify(chk.body)));
      ok(ck3[0] === 200 && ck3[1].recorded && ck3[1].status === 'pending' && K.receiptVerify(ck3[1].receipt) && ck3[1].txids.length === 1, 'the sealed salt (a .bbfind\'s `check`, posted ' + (i ? 'again' : 'once') + '): the find, in a plain answer /send can read', ck3[1]);
    }
    const chkWrong = await SEAL.seal('/api/pool/found/check', { commitment: h.commitment, salt: 'ee'.repeat(32) }, pub2);
    eq(JSON.stringify((await post('/api/pool/found/check', chkWrong.body))[1]), '{"recorded":false}', 'a sealed wrong salt: { recorded: false }, as an unknown commitment');
    eq((await post('/api/pool/found/check', (await SEAL.seal('/api/pool/found/address', { commitment: h.commitment, salt: h.salt }, pub2)).body))[0], 400, 'sealed for another endpoint: refused');
    eq((await post('/api/pool/found/address', chk.body))[0], 400, '... and the check\'s sealed salt cannot be posted to /found/address (the path is bound in)');
    eq((await post('/api/pool/found/status', { lease: f.L.lease }))[0], 404, 'the old /found/status is gone');
    eq((await post('/api/pool/solo', { key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' }))[0], 400, 'a key for the vault in the clear: refused');
    eq((await post('/api/pool/found/address', { commitment: h.commitment, salt: h.salt, payout: FINDER }))[0], 400, 'a payout address given in the clear: refused');
    eq(f.p.transportPub.length, 130, 'the transport key\'s public half: an uncompressed P-256 point');
    const wrong = Object.assign(honest(f.L), { key: '0x' + (KEY + 1n).toString(16) });
    const codes = [];
    for (let i = 0; i < 11; i++) codes.push((await post('/api/pool/found', (await SEAL.seal('/api/pool/found', wrong, pub2)).body))[0]);
    eq(codes.join(), '422,422,422,422,422,422,422,422,422,429,429', 'ten keys checked in a minute from one network (the find and nine wrong ones): the next are refused (429)');
    eq((await post('/api/pool/found', s1.body))[0], 200, '... the same find again still goes through (no key checked for it)');
    const sa = await SEAL.seal('/api/pool/found/address', { commitment: 'ab'.repeat(32), salt: h.salt, payout: FINDER }, pub2);
    r = await post('/api/pool/found/address', sa.body);
    ok((r[0] === 404 || r[0] === 429) && /no key is kept|too many/.test(r[1].error), 'sealed, for a commitment nothing kept: 404, plain (the network limited: 429)', r);
    srv.close();
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('an old transport key still opens a file sealed for it (POOL_TRANSPORT_KEYS_OLD)');
  {
    reset();
    const old = crypto.createECDH('prime256v1'); old.generateKeys();
    process.env.POOL_TRANSPORT_KEYS_OLD = old.getPrivateKey('hex').padStart(64, '0');
    const f = await fresh(), h = honest(f.L);
    delete process.env.POOL_TRANSPORT_KEYS_OLD;
    const { srv, post } = await serveIn(f.p);
    const s1 = await SEAL.seal('/api/pool/found', h, old.getPublicKey('hex'));
    const x = await post('/api/pool/found', s1.body);
    const a = x[0] === 200 && (await s1.open(x[1]));
    ok(a && a.ok && a.find.status === 'pending', 'sealed for the key the server had before: opened, taken, answered under that key', x[0]);
    srv.close();
    let err = null;
    process.env.POOL_TRANSPORT_KEYS_OLD = 'xyz';
    try { make(fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'))); } catch (e) { err = e; }
    delete process.env.POOL_TRANSPORT_KEYS_OLD;
    ok(err && /POOL_TRANSPORT_KEYS_OLD/.test(err.message), 'a malformed old key: the server does not start');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the share is fixed: coins added before the claim go to the pool');
  {
    const ADDED = fund(150000000, 0xb2);
    reset([COIN, ADDED]);
    const f = await fresh();
    r = await f.p.finds.found(honest(f.L));
    const hex = f.p.finds._vault.get(ADDRESS).txs[r[1].find.txids[0]], t = T.parse(hex);
    ok(r[0] === 200 && t.ins.length === 2, 'the claim spends both coins (7.1 + 1.5 BTC)');
    eq(outTo(hex, FINDER), SHARE, '... the finder gets the share fixed for #20, not more');
    eq(r[1].find.receipt.body.finder_sats, SHARE, '... as the receipt says');
    eq(outTo(hex, POOL), COIN.value + ADDED.value - SHARE - (COIN.value + ADDED.value - t.outs.reduce((a, x) => a + x.value, 0)), '... the added coin is the pool\'s, the fee out of its part');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('an address holding less than the share and the fee: everything but the fee to the finder');
  {
    reset([fund(SHARE, 0x51)]);
    const f = await fresh();
    r = await f.p.finds.found(honest(f.L));
    const hex = f.p.finds._vault.get(ADDRESS).txs[r[1].find.txids[0]], t = T.parse(hex);
    ok(t.outs.length === 1 && outTo(hex, FINDER) === SHARE - (SHARE - t.outs[0].value) && t.outs[0].value < SHARE, 'one output, to the finder: 1 BTC less the fee', t.outs);
    eq(r[1].find.finder_sats, t.outs[0].value, '... and the receipt says so');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a coin of the prize that comes after the claim: all of it to the pool');
  {
    reset();
    const f = await fresh();
    r = await f.p.finds.found(honest(f.L));
    const claimId = r[1].find.txids[0];
    await wait(300);
    const LATE = fund(150000000, 0xc3);
    mock.coins[ADDRESS] = [COIN, LATE]; mock.log.length = 0;
    await f.p.finds.tick();
    const lateTx = () => posts().filter((x) => T.parse(x).ins[0].txid === LATE.txid);
    eq(lateTx().length, 0, 'a later coin of 1.5 BTC while the claim waits for its block: nothing signed for it (a sweep mined first would show the public key with the prize still there)');
    mock.mine(claimId);
    await f.p.finds.tick();
    const late = lateTx()[0], lt = late && T.parse(late);
    ok(!!lt, 'the claim mined: the later coin is swept at once');
    ok(lt && lt.outs.length === 1 && outTo(late, POOL) === lt.outs[0].value && outTo(late, FINDER) === 0, '... all of it to the pool, nothing to the finder (his share is fixed)');
    eq(f.p.db.prepare('SELECT key FROM finds').get().key, null, 'the claim 6 deep, the later coin not yet spent: the key is not published');
    // a restart: the late coin's sweep is sent again from the vault, as everything else
    const p2 = restart(f); mock.log.length = 0;
    await p2.finds.tick();
    ok(lateTx().map((x) => T.parse(x).txid).includes(lt.txid), 'after a restart the later coin\'s sweep is sent again (kept in the vault, not in memory)');
    mock.log.length = 0; mock.tip += 2; mock.mara.add(mock.tip); await p2.finds.tick();
    const lt2 = lateTx().map((x) => T.parse(x)).find((x) => x.txid !== lt.txid);
    ok(!!lt2 && lt2.outs[0].value < lt.outs[0].value && lt2.ins[0].txid === LATE.txid, 'MARA mined a block without it: signed again at a higher fee, out of the pool\'s part');
    mock.mine(lt2.txid); await p2.finds.tick();
    ok(!!p2.db.prepare('SELECT key FROM finds').get().key, 'both spent and deep: published');
    p2.stop(), p2.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a later coin too small to sweep does not hold the key back');
  {
    reset();
    const f = await fresh();
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const SMALL = fund(K.MIN_COIN, 0xd4);
    mock.mine(r[1].find.txids[0]);
    mock.coins[ADDRESS] = [COIN, SMALL]; mock.fees.fastestFee = 1500; mock.log.length = 0;
    await f.p.finds.tick();
    eq(posts().length, 0, 'a coin of 0.001 BTC at 1500 sat/vB (the fee would eat it): not swept');
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', '... and the key is published all the same, not held back for good');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('small coins sent after the claim hold the key back only so long: an unconfirmed one not at all, a confirmed one swept and held at most FOUND_SMALL_HOLD_HOURS, no Telegram notice each; a large one, once confirmed, always');
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const claimId = r[1].find.txids[0];
    // dust worth more than its input's fee at 12 sat/vB, never confirmed (a fee too low for any block)
    const DUST = Object.assign(fund(50000, 0xd7), { unconfirmed: true });
    mock.txs[DUST.txid] = DUST.hex;
    mock.mine(claimId); mock.coins[ADDRESS] = [COIN, DUST]; mock.log.length = 0;
    await f.p.finds.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', 'a 50 000 sat coin not confirmed: the key published all the same (it held it back for as long as the coin stayed out of blocks)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const claimId = r[1].find.txids[0], SMALL = fund(50000, 0xd8);
    mock.txs[SMALL.txid] = SMALL.hex;
    mock.mine(claimId); mock.coins[ADDRESS] = [COIN, SMALL]; mock.log.length = 0; told.length = 0;
    await f.p.finds.tick();
    const sw = posts().find((x) => T.parse(x).ins[0].txid === SMALL.txid);
    ok(!!sw && f.p.db.prepare('SELECT key FROM finds').get().key === null, 'a confirmed 50 000 sat coin: swept, the key held back meanwhile');
    ok(!told.some((m) => /later coin/.test(m)), '... no Telegram notice for it (one each: anyone\'s to cause, every few blocks)', told);
    // the sweep never mined (another small coin each time, say): FOUND_SMALL_HOLD_HOURS after the claim was deep
    const w = JSON.parse(f.p.db.prepare('SELECT watch FROM finds').get().watch);
    ok(w.deep > 0, '... the time the claim was deep kept');
    f.p.db.prepare('UPDATE finds SET watch = ?').run(JSON.stringify(Object.assign(w, { deep: w.deep - 7 * 3600 })));
    await f.p.finds.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', '7 hours later, the small coin\'s sweep still not mined: the key published (it was held back for as long as small coins kept coming)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  console.log('a coin of MIN_COIN or more never confirmed holds the key back at most FOUND_SMALL_HOLD_HOURS (anyone can send one with a fee too low for any block); a confirmed one is swept first');
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const claimId = r[1].find.txids[0], BIG = Object.assign(fund(K.MIN_COIN, 0xd9), { unconfirmed: true });
    mock.txs[BIG.txid] = BIG.hex;
    mock.mine(claimId); mock.coins[ADDRESS] = [COIN, BIG]; mock.log.length = 0; told.length = 0; told.levels = [];
    await f.p.finds.tick();
    eq(f.p.db.prepare('SELECT key FROM finds').get().key, null, 'a coin of MIN_COIN, not confirmed, the claim just deep: the key held back');
    ok(!posts().some((x) => T.parse(x).ins.some((i) => i.txid === BIG.txid)), '... nothing signed on it (only confirmed coins are swept)');
    const held = told.filter((m) => /not confirmed, holds the key's publication back/.test(m));
    ok(held.length === 1 && told.levels[told.indexOf(held[0])] === 'critical' && !held[0].includes(ADDRESS) && !held[0].includes('d2c55'), '... the owner told (critical), without the address or the key', told);
    await f.p.finds.tick();
    eq(told.filter((m) => /holds the key's publication back/.test(m)).length, 1, '... once');
    const w = JSON.parse(f.p.db.prepare('SELECT watch FROM finds').get().watch);
    f.p.db.prepare('UPDATE finds SET watch = ?').run(JSON.stringify(Object.assign(w, { deep: w.deep - 7 * 3600 })));
    await f.p.finds.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', '7 hours after the claim was deep, the coin still not confirmed: the key published (it held it back for good)');
    const past = told.filter((m) => /published past a coin of 100000 sat that is still not confirmed/.test(m));
    ok(past.length === 1 && told.levels[told.indexOf(past[0])] === 'critical', '... the owner told once that it went out past that coin', told);
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const claimId = r[1].find.txids[0], BIG = fund(K.MIN_COIN, 0xda);
    mock.txs[BIG.txid] = BIG.hex;
    mock.mine(claimId); mock.coins[ADDRESS] = [COIN, BIG]; mock.log.length = 0; told.length = 0;
    await f.p.finds.tick();
    const w = JSON.parse(f.p.db.prepare('SELECT watch FROM finds').get().watch);
    f.p.db.prepare('UPDATE finds SET watch = ?').run(JSON.stringify(Object.assign(w, { deep: w.deep - 7 * 3600 })));
    await f.p.finds.tick();
    const sw = posts().map((x) => T.parse(x)).find((t) => t.ins.some((i) => i.txid === BIG.txid));
    ok(!!sw && f.p.db.prepare('SELECT key FROM finds').get().key === null, 'a confirmed coin of MIN_COIN, 7 hours on: swept, the key still held back while its sweep is not mined');
    ok(!told.some((m) => /not confirmed/.test(m)), '... no notice of a coin not confirmed', told);
    if (sw) mock.mine(sw.txid);
    await f.p.finds.tick();
    ok(!!f.p.db.prepare('SELECT key FROM finds').get().key, '... its sweep mined and deep: published');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // past the bound a confirmed coin holds the key (one that confirmed during the round, after the sweep's read of
    // the coins), an unconfirmed one with it: no "holds ... back" notice
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const claimId = r[1].find.txids[0], BIG = fund(K.MIN_COIN, 0xdb), UNC = fund(K.MIN_COIN, 0xdc);
    let mark = Infinity;
    const swept = () => mock.log.some((x, i) => i >= mark && x.path.startsWith(`/node/tx/${BIG.txid}/outspend/`));
    const BIG2 = Object.defineProperty(fund(K.MIN_COIN, 0xdd), 'unconfirmed', { get: () => !swept() });
    UNC.unconfirmed = true;
    for (const c of [BIG, BIG2, UNC]) mock.txs[c.txid] = c.hex;
    mock.mine(claimId); mock.coins[ADDRESS] = [COIN, BIG]; mock.log.length = 0;
    await f.p.finds.tick();
    const sw = posts().map((x) => T.parse(x)).find((t) => t.ins.some((i) => i.txid === BIG.txid));
    ok(!!sw && f.p.db.prepare('SELECT key FROM finds').get().key === null, 'a confirmed coin of MIN_COIN after the claim: swept, the key held back');
    const w = JSON.parse(f.p.db.prepare('SELECT watch FROM finds').get().watch);
    f.p.db.prepare('UPDATE finds SET watch = ?').run(JSON.stringify(Object.assign(w, { deep: w.deep - 7 * 3600 })));
    if (sw) mock.mine(sw.txid);
    mock.coins[ADDRESS] = [COIN, BIG, BIG2, UNC]; told.length = 0; mark = mock.log.length;
    await f.p.finds.tick();
    ok(f.p.db.prepare('SELECT key FROM finds').get().key === null, '7 hours on, that sweep deep, a coin of MIN_COIN confirmed during the round and an unconfirmed one: the key held back by the confirmed one');
    ok(!told.some((m) => /holds the key's publication back/.test(m)), '... no notice that the unconfirmed one holds it (past its bound it holds nothing)', told);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the prize spent by a transaction that is not the pool\'s claim');
  {
    reset();
    const told = [], f = await fresh(told);
    await f.p.finds.found(honest(f.L));
    await wait(300);
    const foreign = T.sweep(KEY, [COIN], [{ address: p2wpkh(9), value: COIN.value - 5000 }]);
    mock.txs[foreign.txid] = foreign.hex; mock.mine(foreign.txid);
    await f.p.finds.tick();
    const fr = f.p.db.prepare('SELECT * FROM finds').get();
    ok(fr.status === 'taken' && fr.spend_txid === foreign.txid && fr.claim_hex === foreign.hex && fr.key === '0x' + KEY.toString(16), '"taken": the spend and its transaction recorded, the key published (nothing left to protect)', fr.status);
    ok(told.some((m) => /not the pool's claim/.test(m)), 'the owner told', told);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a restart: the find armed again from the vault, the same claim, the fee bumps go on');
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    const first = r[1].find.txids;
    await wait(300);
    const p2 = restart(f); mock.log.length = 0;
    await p2.finds.tick();
    const sent = posts().map((x) => T.parse(x).txid);
    ok(sent.length === 1 && sent[0] === first[0], 'the first round after the restart sends the same claim again by itself (the same txid)', { sent, first });
    mock.tip += 1; mock.mara.add(mock.tip); await p2.finds.tick(); mock.tip += 1; mock.mara.add(mock.tip); await p2.finds.tick();
    const txids = JSON.parse(p2.db.prepare('SELECT txids FROM finds').get().txids);
    ok(txids.length === 2 && txids[0] === first[0], 'a fee bump after the restart: its txid joins the find\'s list', txids);
    const p3 = restart(f);
    mock.mine(txids[1]); await p3.finds.tick();
    eq(p3.db.prepare('SELECT status FROM finds').get().status, 'claimed', 'mined 6 deep after one more restart: claimed by our own claim, the key published from the vault');
    eq(p3.db.prepare('SELECT key FROM finds').get().key, '0x' + KEY.toString(16), '... the key');
    p3.stop(), p3.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the coins cannot be read when the find comes: recorded, the claim signed later');
  {
    reset(); mock.utxoDown = true;
    const f = await fresh(), h = honest(f.L);
    r = await f.p.finds.found(h);
    ok(r[0] === 200 && r[1].find.status === 'pending' && r[1].find.txids.length === 0 && r[1].find.receipt.body.finder_sats === SHARE, 'the find is recorded at once, the receipt promising the fixed share, no claim yet', r[1]);
    ok(f.p.finds._vault.get(ADDRESS).key === '0x' + KEY.toString(16), '... the key in the vault');
    mock.utxoDown = false; mock.log.length = 0;
    await f.p.finds.tick();
    const p = posts();
    ok(p.length === 1 && outTo(p[0], FINDER) === SHARE, 'the node back: the watch signs the claim and sends it');
    ok(JSON.parse(f.p.db.prepare('SELECT txids FROM finds').get().txids).includes(T.parse(p[0]).txid), '... its txid recorded');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a bech32 payout address in capitals (an older page, a link or a QR)');
  {
    reset();
    const f = await fresh(), h = honest(f.L, { payout: FINDER.toUpperCase() });
    r = await f.p.finds.found(h);
    ok(r[0] === 200 && r[1].find.status === 'pending', 'the commitment over BC1Q…: taken (the address compared in small letters)', r[1]);
    const row2 = f.p.db.prepare('SELECT payout FROM finds').get();
    eq(K.commitment(KEY, row2.payout, h.salt), h.commitment, 'the payout kept as committed, so the published commitment checks');
    await wait(300);
    eq(outTo(posts()[0], FINDER), SHARE, '... and the claim pays the same address');
    const g = await fresh(), h2 = honest(g.L);
    h2.payout = FINDER.toUpperCase(); // committed over small letters, sent in capitals
    eq((await g.p.finds.found(h2))[0], 200, 'committed in small letters, sent in capitals: taken too');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true }); fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('the key goes into the vault before its piece is closed: a vault write that fails leaves the piece open');
  {
    reset();
    const f = await fresh(), h = honest(f.L), V = f.p.finds._vault, put0 = V.put;
    V.put = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };
    let r1, err0 = console.error;
    console.error = () => {};
    try { r1 = await f.p.finds.found(h); } catch (e) { r1 = [500, { error: e.message }]; } finally { console.error = err0; V.put = put0; }
    ok(r1[0] !== 200, 'the vault cannot be written (a full disk): the find is not answered 200', r1);
    eq(f.p.db.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status, 'open', '... the piece is still open (it was closed for good with its key nowhere on the server)');
    ok(!f.p.db.prepare('SELECT 1 FROM retry').get() && !f.p.db.prepare('SELECT 1 FROM finds').get(), '... nothing written: no find, no retry row');
    const r2 = await f.p.finds.found(h);
    ok(r2[0] === 200 && r2[1].find.status === 'pending', 'the page sends it again once the disk is fine: the find is taken', r2);
    eq(f.p.db.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status, 'found', '... and only now the piece is closed');
    ok(V.get(PZ.address(PUZZLE)).key === '0x' + KEY.toString(16), '... the key in its vault file');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a second holder of the piece sends the same key: genuine, no prize');
  {
    reset();
    const told = [], f = await fresh(told);
    // A went silent: its piece went back and to B (another address); then A came back with the key
    f.p.db.prepare("UPDATE leases SET status = 'expired' WHERE id = ?").run(f.L.lease);
    f.p.db.prepare('INSERT INTO retry (puzzle, chunk) VALUES (?, (SELECT chunk FROM leases WHERE id = ?))').run(PUZZLE, f.L.lease);
    const OTHER = p2wpkh(7), B = (await f.p.lease({ addr: OTHER, slots: 256 }, 'z1'))[1];
    eq(B.from, f.L.from, 'B holds the piece A held');
    const a = honest(f.L), b = honest(B, { payout: OTHER });
    const res = await Promise.all([f.p.finds.found(a), f.p.finds.found(b)]);
    ok(res.every((x) => x[0] === 200), 'both at once: both answered 200', res.map((x) => [x[0], x[1].error]));
    ok(res[0][1].find.status === 'pending' && !res[0][1].already, 'the first written is the find');
    const sb = res[1][1];
    ok(sb.already && sb.find.status === 'already_found' && sb.find.finder_sats === 0 && K.receiptVerify(sb.find.receipt) && sb.find.receipt.body.finder_sats === 0 && sb.find.receipt.body.lease === B.lease, 'the second: "the key was already found", a receipt for its commitment with no prize', sb);
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, 'one find recorded');
    eq(f.p.db.prepare('SELECT status FROM leases WHERE id = ?').get(B.lease).status, 'open', 'B\'s lease is left as it is');
    const again2 = await f.p.finds.found(b);
    ok(again2[0] === 200 && again2[1].find.status === 'already_found' && again2[1].find.receipt.sig === sb.find.receipt.sig, 'B\'s find sent again: the same answer');
    ok(f.p.finds.check({ commitment: b.commitment, salt: b.salt }, true)[1].status === 'already_found', 'found/check on B\'s commitment: already_found');
    eq(JSON.stringify(f.p.finds.check({ commitment: b.commitment })[1]), '{"hidden":true}', '... in the clear: hidden (an "already found" would tell that a find exists)');
    const l = f.p.db.prepare('SELECT * FROM leases WHERE id = ?').get(B.lease), from = BigInt(B.from);
    const keys = JSON.parse(f.p.db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(l.id).checks).map((x) => '0x' + (from + BigInt('0x' + x)).toString(16));
    const rb = f.p.report({ lease: B.lease, keys });
    ok(rb[0] === 200 && rb[1].credited, 'B\'s report: credited as any other', rb);
    ok(told.some((m) => /same key came from another holder/.test(m)) && !told.join().includes(OTHER), 'the owner told, without the address', told);
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the next holder of the key\'s piece is told nothing');
  {
    reset();
    const f = await fresh();
    f.p.db.prepare("UPDATE leases SET status = 'expired' WHERE id = ?").run(f.L.lease);
    f.p.db.prepare('INSERT INTO retry (puzzle, chunk) VALUES (?, (SELECT chunk FROM leases WHERE id = ?))').run(PUZZLE, f.L.lease);
    const OTHER = p2wpkh(8), B = (await f.p.lease({ addr: OTHER, slots: 256 }, 'zb'))[1];
    eq((await f.p.finds.found(honest(f.L)))[0], 200, 'A\'s find is taken');
    eq(f.p.ping({ lease: B.lease, rate: 1e8 })[0], 200, 'B\'s ping: as ever');
    const l = f.p.db.prepare('SELECT * FROM leases WHERE id = ?').get(B.lease);
    f.p.db.prepare("UPDATE leases SET status = 'released' WHERE id = ?").run(B.lease);
    f.p.db.prepare('INSERT INTO retry (puzzle, chunk) VALUES (?, ?)').run(PUZZLE, l.chunk);
    const got = [];
    for (let i = 0; i < 10; i++) { const x = await f.p.lease({ addr: OTHER, slots: 256 }, 'zc' + i); if (x[0] === 200) got.push(x[1].from); }
    ok(!got.includes(B.from), 'a piece whose key was found is never handed out again, even off the retry list', got);
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a piece sent back for a redo (another report of that browser failed): its holder\'s find is taken all the same');
  {
    reset();
    const f = await fresh();
    f.p.db.prepare("UPDATE leases SET status = 'redo' WHERE id = ?").run(f.L.lease);
    f.p.db.prepare('INSERT INTO retry (puzzle, chunk) VALUES (?, (SELECT chunk FROM leases WHERE id = ?))').run(PUZZLE, f.L.lease);
    const r = await f.p.finds.found(honest(f.L));
    ok(r[0] === 200 && r[1].find.status === 'pending' && !r[1].already, 'a find from a lease in "redo": taken (200, the find; only given back or failed are refused)', r);
    ok(f.p.db.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status === 'found' && !f.p.db.prepare('SELECT 1 FROM retry WHERE chunk = (SELECT chunk FROM leases WHERE id = ?)').get(f.L.lease), '... its lease "found", its piece off the retry list (never handed out again)');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the queue of keys to check is full: 503, sent again later');
  {
    reset();
    const f = await fresh();
    // a key in the piece that does not open the address: each costs a point multiplication, one at a time; in-process
    // (no network: no limit of 10 a minute), 300 at once, two from each of 150 open leases of that piece (a lease has
    // at most 2 keys on the leased places)
    const ids = Array.from({ length: 150 }, (_, i) => 'q' + String(i).padStart(3, '0'));
    const row = f.p.db.prepare('SELECT * FROM leases WHERE id = ?').get(f.L.lease), cols = Object.keys(row);
    const ins = f.p.db.prepare(`INSERT INTO leases (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`);
    for (const id of ids) ins.run(...cols.map((c) => (c === 'id' ? id : row[c])));
    const wrong = (i) => Object.assign(honest(f.L), { lease: ids[i >> 1], key: '0x' + (KEY + 1n).toString(16) });
    const codes = await Promise.all(Array.from({ length: 300 }, (_, i) => f.p.finds.found(wrong(i)).then((x) => x[0])));
    const n = (c) => codes.filter((x) => x === c).length;
    ok(n(422) === 256 && n(503) === 44, '300 keys at once from 150 leases: 256 checked in turn (422: they open nothing), the other 44 answered 503 (the queue holds 256)', { 422: n(422), 503: n(503) });
    const again = await Promise.all(Array.from({ length: 256 }, (_, i) => f.p.finds.found(wrong(i))));
    ok(again.every((x) => x[0] === 422), '... the queue empty again: 256 at once all checked', again.map((x) => x[0]).filter((c) => c !== 422));
    const all = await Promise.all(Array.from({ length: 257 }, (_, i) => f.p.finds.found(wrong(i))));
    ok(all[256][0] === 503 && /too many keys waiting to be checked/.test(all[256][1].error), '... "too many keys waiting to be checked: send it again in a minute"', all[256]);
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('keys with no lease (/solo, a dropped lease\'s) take at most 192 of the queue\'s 256 places: a lease\'s find is still checked');
  {
    reset();
    const f = await fresh(), wrong = '0x' + (KEY + 1n).toString(16);
    const solo = Array.from({ length: 192 }, () => f.p.finds.solo({ puzzle: PUZZLE, source: 'play', key: wrong }));
    const more = await Promise.all([f.p.finds.solo({ puzzle: PUZZLE, source: 'play', key: wrong }), f.p.finds.found(Object.assign(honest(f.L), { lease: 'gone'.repeat(8), key: wrong }))]);
    ok(more.every((x) => x[0] === 503 && /too many keys waiting to be checked: send it again in a minute/.test(x[1].error)), '192 lease-less keys waiting: the next /solo key and the next key of no lease answered 503', more);
    const mine = await f.p.finds.found(honest(f.L));
    ok(mine[0] === 200 && mine[1].find.status === 'pending', '... a key from an open lease checked all the same: the find taken', mine);
    ok((await Promise.all(solo)).every((x) => x[0] === 422), '... the 192 checked in turn (422: they open nothing)');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a lease has at most 2 keys waiting on the leased places: its 3rd counts as a key with no lease');
  {
    reset();
    const f = await fresh(), wrong = '0x' + (KEY + 1n).toString(16), O = f.ls.find((L) => L !== f.L);
    const solo = Array.from({ length: 192 }, () => f.p.finds.solo({ puzzle: PUZZLE, source: 'play', key: wrong }));
    const one = Array.from({ length: 10 }, () => f.p.finds.found(Object.assign(honest(O), { key: wrong })));
    const mine = f.p.finds.found(honest(f.L));
    const codes = (await Promise.all(one)).map((x) => x[0]);
    ok(codes.slice(0, 2).every((c) => c === 422) && codes.slice(2).every((c) => c === 503), '192 lease-less keys waiting, 10 wrong keys under one lease: 2 checked (422), the 3rd on answered 503', codes);
    ok((await Promise.all(one))[2][1].error === 'too many keys waiting to be checked: send it again in a minute', '... "too many keys waiting to be checked: send it again in a minute"');
    const m = await mine;
    ok(m[0] === 200 && m[1].find.status === 'pending', '... a key from another open lease checked all the same: the find taken', m);
    ok((await Promise.all(solo)).every((x) => x[0] === 422), '... the 192 checked in turn');
    const later = await f.p.finds.found(Object.assign(honest(O), { key: wrong }));
    eq(later[0], 422, '... the queue empty again: that lease\'s next key checked');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a key from a lease given back or failed counts as a key with no lease for the queue');
  {
    reset();
    const f = await fresh(), wrong = '0x' + (KEY + 1n).toString(16), O = f.ls.find((L) => L !== f.L);
    eq(f.p.release({ lease: f.L.lease })[0], 200, 'the piece with the key given back');
    f.p.db.prepare("UPDATE leases SET status = 'failed' WHERE id = ?").run(O.lease);
    const solo = Array.from({ length: 192 }, () => f.p.finds.solo({ puzzle: PUZZLE, source: 'play', key: wrong }));
    const more = await Promise.all([f.p.finds.found(honest(f.L)),
      f.p.finds.found(Object.assign(honest(O), { key: wrong }))]);
    ok(more.every((x) => x[0] === 503 && /too many keys waiting to be checked/.test(x[1].error)), '192 lease-less keys waiting: a key of a lease given back and one of a failed lease answered 503', more);
    ok((await Promise.all(solo)).every((x) => x[0] === 422), '... the 192 checked in turn');
    const back = await f.p.finds.found(honest(f.L));
    ok(back[0] === 409 && f.p.db.prepare("SELECT 1 FROM vault WHERE source = 'refused'").get(), '... the given-back lease\'s key sent again: checked, 409, kept in the vault', back);
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a piece given back: its find is not taken, the key kept');
  {
    reset();
    const told = [], f = await fresh(told);
    eq(f.p.release({ lease: f.L.lease })[0], 200, 'the piece given back');
    const r3 = await f.p.finds.found(honest(f.L));
    ok(r3[0] === 409 && /given back/.test(r3[1].error), 'its find: 409', r3);
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, 'no find recorded');
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v && v.source === 'refused' && JSON.parse(v.piece).from === f.L.from, 'the key kept in the vault, with its piece', v);
    ok(told.some((m) => /a key is in the vault/.test(m)), 'the owner told', told);
    ok(told.levels[told.findIndex((m) => /a key is in the vault/.test(m))] === 'critical', '... as critical: the key of a puzzle the radar has not solved, its prize waiting (it was info, which the hourly limit may drop)', told.levels);
    ok(!told.some((m) => m.includes(f.L.from) || m.includes(f.L.to) || m.includes(FINDER)), '... never which piece, range or payout address (a chat is no place for them)', told);
    ok(f.p.db.prepare('SELECT 1 FROM retry WHERE chunk = (SELECT chunk FROM leases WHERE id = ?)').get(f.L.lease), 'the piece stays on the retry list: whoever holds it next searches it');
    fs.rmSync(f.d, { recursive: true, force: true });
    // the same for a puzzle the radar counts as solved: no prize, so info
    const told2 = [], g = await fresh(told2, { solved: (n) => n === PUZZLE });
    g.p.release({ lease: g.L.lease });
    eq((await g.p.finds.found(honest(g.L)))[0], 409, 'a solved puzzle\'s piece given back: its find 409 as well');
    ok(told2.levels && told2.levels[told2.findIndex((m) => /a key is in the vault/.test(m))] === 'info', '... the key kept, the owner told at the info level (no prize)', told2.levels);
    await wait(300);
    fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('POST /api/pool/found: the real key just past the piece (the GPU engine walks past its end): that lease\'s find');
  {
    reset();
    const told = [], f = await fresh(told), P = f.p.finds, q = (id) => f.p.db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
    const O = f.ls.find((L) => L !== f.L);
    r = await P.found(honest(O));
    ok(r[0] === 200 && !r[1].already && r[1].find.status === 'pending' && r[1].find.receipt.body.lease === O.lease && r[1].find.payout === FINDER, 'the real key outside the lease\'s piece: 200, a find of that lease (it was 422, the key not kept)', r);
    const fr = f.p.db.prepare('SELECT * FROM finds').get(), v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(fr && fr.lease === O.lease && fr.piece_from === O.from && v.status === 'find' && v.lease === O.lease && P._vault.get(v.address).key === '0x' + KEY.toString(16), '... recorded with that lease, the key in the vault', { fr, v });
    ok(q(O.lease).status === 'found' && q(f.L.lease).status === 'open', '... that lease closed; the one whose piece holds the key left as it is');
    ok(told.some((m) => /a pool find/.test(m)), '... the owner told');
    r = await P.found(honest(f.L));
    ok(r[0] === 200 && r[1].already && r[1].find.status === 'already_found' && r[1].find.finder_sats === 0, 'the holder of the piece with the key, later: a second find as any (already found, no prize)', r);
    r = await P.found(honest(O));
    eq(r[0], 409, 'another commitment from the lease that found it: 409, a replay');
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, '... one find, one claim');
    // a lease whose piece does not hold the key (nor ends just below it) sends it once the find stands
    // (the key may be public): no second find, no row, no receipt
    const O2 = f.ls.find((L) => L !== f.L && L !== O && !K.pastEnd(L.from, L.to, KEY));
    r = await P.found(honest(O2));
    ok(r[0] === 422 && /not in this lease/.test(r[1].error), 'the key from a lease whose piece does not hold it, after the find: 422 "not in this lease\'s piece" (it was 200, a second find)', r);
    ok(!f.p.db.prepare('SELECT 1 FROM also_found WHERE lease = ?').get(O2.lease) && q(O2.lease).status === 'open', '... nothing written, that lease left as it is');
    // the piece that holds the key is never handed out again: its open lease given back, it is passed over
    const kc = q(f.L.lease).chunk;
    f.p.release({ lease: f.L.lease }); f.p.release({ lease: O2.lease });
    const again = [];
    for (let i = 0; i < 4; i++) { const x = await f.p.lease({ addr: FINDER, slots: 256 }, 'c7'); if (x[0] !== 200) break; again.push(q(x[1].lease).chunk); }
    ok(again.length === 1 && again[0] === q(O2.lease).chunk, 'pieces given back after it: the other is handed out again, the one with the key is not (it was)', { again, kc });
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // the key's piece not handed out yet when the find from the piece before it comes: no Shuffle draws it
    reset();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-')), p = make(d, []), q = (id) => p.db.prepare('SELECT * FROM leases WHERE id = ?').get(id);
    const first = (await p.lease({ addr: FINDER, slots: 256 }, 'd0'))[1], kc = String((KEY - (1n << BigInt(PUZZLE - 1))) >> 16n);
    if (inPiece(first)) console.log('  (the first piece holds the key: this case needs another; skipped)');
    else {
      r = await p.finds.found(honest(first));
      ok(r[0] === 200 && !r[1].already, 'the real key outside the only piece handed out: its find', r);
      const rest = [];
      for (let i = 0; i < 8; i++) { const x = await p.lease({ addr: FINDER, slots: 256 }, 'd1'); if (x[0] !== 200) break; rest.push(q(x[1].lease).chunk); }
      ok(rest.length === 6 && !rest.includes(kc) && !rest.includes(q(first.lease).chunk), 'the other pieces handed out: six, never the found one nor the one with the key (it was handed out)', { rest, kc });
    }
    p.stop(), p.db.close(); fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('a lease dropped long ago (pruned): the puzzle known by the key, the key kept');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L);
    f.p.db.prepare('DELETE FROM leases WHERE id = ?').run(f.L.lease);
    r = await f.p.finds.found(Object.assign({}, h, { key: '0xd2c56' }));
    ok(r[0] === 404 && !f.p.db.prepare('SELECT 1 FROM vault').get(), 'a wrong key with no lease: 404, nothing kept');
    r = await f.p.finds.found(h);
    ok(r[0] === 404 && /kept/.test(r[1].error), 'the real key with no lease: 404, saying the key is kept', r[1]);
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v && v.puzzle === PUZZLE && v.source === 'pruned' && v.lease === f.L.lease && f.p.finds._vault.get(v.address).key === '0x' + KEY.toString(16), 'in the vault as #20\'s, by its length and hash160', v);
    ok(told.some((m) => /a key is in the vault/.test(m)), 'the owner told');
    reset([]);
    const g = await fresh([], { solved: (n) => n === PUZZLE }), hg = honest(g.L);
    g.p.db.prepare('DELETE FROM leases WHERE id = ?').run(g.L.lease);
    ok((await g.p.finds.found(hg))[0] === 404 && !g.p.db.prepare('SELECT 1 FROM vault').get(), 'a solved puzzle\'s key (by the radar) with no lease: not kept (nobody fills the vault with public keys)');
    // no coin on the node (an empty answer, a spend in the mempool) while the radar says open: kept
    const t3 = [], e = await fresh(t3, { solved: () => false }), he = honest(e.L);
    e.p.db.prepare('DELETE FROM leases WHERE id = ?').run(e.L.lease);
    r = await e.p.finds.found(he);
    const ve = e.p.db.prepare('SELECT * FROM vault').get();
    ok(r[0] === 404 && /kept/.test(r[1].error) && ve && ve.source === 'pruned' && e.p.finds._vault.get(ve.address).key === '0x' + KEY.toString(16), 'an open puzzle\'s key with no lease, no coin on the node: kept all the same (it was 404 "spent", not kept)', { r, ve });
    ok(t3.length === 1 && t3.levels[0] === 'critical' && /a key is in the vault/.test(t3[0]), '... the owner told (critical)', t3);
    fs.rmSync(f.d, { recursive: true, force: true }); fs.rmSync(g.d, { recursive: true, force: true }); fs.rmSync(e.d, { recursive: true, force: true });
  }

  console.log('/play: a key with a payout address is a find of its own, split as a pool find\'s');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    const salt = '7e'.repeat(32), commitment = K.commitment(KEY, FINDER, salt);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment });
    ok(r[0] === 200 && r[1].first && K.receiptVerify(r[1].receipt) && r[1].receipt.body.commitment === commitment && r[1].receipt.body.lease === 'play', 'taken, with the pool\'s signed receipt for the commitment', r[1]);
    ok(r[1].find && r[1].find.status === 'pending' && r[1].find.source === 'play', '... a find, pending');
    await wait(300);
    const hex = posts()[0];
    ok(hex && T.parse(hex).outs.length === 2 && outTo(hex, FINDER) === SHARE && outTo(hex, POOL) === COIN.value - SHARE - (COIN.value - T.parse(hex).outs.reduce((a, x) => a + x.value, 0)), 'the server sent the claim: the fixed share to the player, the rest less the fee to the pool', hex && T.parse(hex).outs);
    ok(r[1].receipt.body.finder_sats === SHARE && r[1].find.finder_sats === SHARE, '... as the receipt says (finderSats)');
    const r2 = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment });
    ok(r2[0] === 200 && r2[1].already && r2[1].receipt.sig === r[1].receipt.sig, 'sent again: "already", the same receipt');
    const r3 = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    ok(r3[0] === 200 && r3[1].find.status === 'already_found', 'the same key from the lucky key afterwards: already found');
    eq((await V.solo({ key: '0xd2c56', puzzle: PUZZLE, source: 'play' }))[0], 422, 'a key that does not open the address: 422');
    eq((await V.solo({ key: '0x' + 'f'.repeat(64), puzzle: PUZZLE, source: 'play' }))[0], 422, 'a key outside the puzzle\'s range: 422, before any point multiplication');
    const g = await fresh();
    eq((await g.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: 'ab'.repeat(32) }))[0], 422, 'a commitment that does not match: 422');
    ok(told.length === 1 && /\/play find/.test(told[0]) && !told.join().includes('d2c55'), 'the owner told once, without the key', told);
    mock.mine(T.parse(hex).txid); await V.tick();
    const pubd = V.list().finds[0];
    ok(pubd && pubd.status === 'claimed' && pubd.source === 'play' && K.commitment(BigInt(pubd.key), pubd.payout, pubd.salt) === commitment, 'mined and deep: published, the commitment checks');
    // /proof (render.js, the page and api/pages.js alike) with a find that has no piece
    ok(pubd.piece === null, '... a /play find has no piece');
    let html = null;
    try { html = require('../web/render.js').proof(V.list().finds).html.finds; } catch (e) { html = e.message; }
    ok(typeof html === 'string' && /Piece<\/div><div class="mono">none: found outside the pool \(\/play\)/.test(html) && html.includes(pubd.key), '/proof draws it: the piece "none: found outside the pool", the key', html.slice(0, 200));
    fs.rmSync(f.d, { recursive: true, force: true }); fs.rmSync(g.d, { recursive: true, force: true });
  }
  {
    reset();
    const f = await fresh();
    r = await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER });
    const row2 = f.p.db.prepare('SELECT * FROM finds').get();
    ok(r[0] === 200 && row2 && row2.source === 'play' && /^[0-9a-f]{64}$/.test(row2.commitment), '/play with an address but no commitment: a find, with a commitment made here');
    ok(f.p.finds._vault.get(ADDRESS).salt && K.commitment(KEY, FINDER, f.p.finds._vault.get(ADDRESS).salt) === row2.commitment, '... over a salt of the server\'s, kept in the vault to be published');
    ok((await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER }))[1].already, '... sent again: already');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the home page\'s lucky key and /play with a payout address: a find, split as a pool find\'s; later coins to the pool');
  for (const source of ['lucky', 'play']) {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    const salt = '5a'.repeat(32), commitment = K.commitment(KEY, FINDER, salt);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source, payout: FINDER, salt, commitment });
    ok(r[0] === 200 && r[1].find && r[1].find.status === 'pending' && r[1].find.source === source && r[1].receipt.body.lease === source, source + ' with an address: a find of its own, pending, with the receipt', r[1]);
    await wait(300);
    const hex = posts()[0], t = hex && T.parse(hex);
    ok(t && t.outs.length === 2 && outTo(hex, FINDER) === SHARE && outTo(hex, POOL) === COIN.value - SHARE - (COIN.value - t.outs.reduce((a, x) => a + x.value, 0)), '... the server sent finderSats to that address, the rest less the fee to the pool');
    eq(r[1].receipt.body.finder_sats, SHARE, '... the receipt says finderSats');
    if (source === 'lucky') {
      ok(told.length === 1 && /lucky key find/.test(told[0]), '... the owner told (a lucky key find, not a sweep to the pool)', told);
      f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
      mock.log.length = 0; await V.tick();
      ok(!posts().some((x) => outTo(x, POOL) > 0), '... and never swept to the pool after 24 hours');
    }
    const LATE = fund(150000000, 0xe5);
    mock.mine(t.txid); mock.coins[ADDRESS] = [COIN, LATE]; mock.log.length = 0;
    await V.tick();
    const late = posts().find((x) => T.parse(x).ins[0].txid === LATE.txid);
    ok(late && T.parse(late).outs.length === 1 && outTo(late, POOL) === T.parse(late).outs[0].value, '... a coin that came after the claim: swept to the pool, as a pool find\'s');
    eq(f.p.db.prepare('SELECT key FROM finds').get().key, null, '... the key not published while it waits');
    mock.mine(T.parse(late).txid); await V.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', '... both mined and deep: published');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a lucky key sent with no payout address, then asked about by its commitment');
  {
    reset();
    const f = await fresh([]), V = f.p.finds, salt = '5a'.repeat(32), c = K.commitment(KEY, '', salt);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt, commitment: c });
    ok(r[0] === 200 && r[1].kept && r[1].find && r[1].find.status === 'kept' && r[1].find.finder_sats === SHARE && r[1].find.deadline === r[1].kept + 24 * 3600 && r[1].find.txids.length === 0, 'kept in the vault, no find: the answer says kept, the share, the deadline', r[1]);
    ok(r[1].receipt.body.finder_sats === SHARE && r[1].find.receipt.sig === r[1].receipt.sig, '... the receipt with finderSats');
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, '... no find');
    r = V.check({ commitment: c, salt }, true);
    ok(r[0] === 200 && r[1].recorded && r[1].status === 'kept' && r[1].deadline > now0() && r[1].finder_sats === SHARE && K.receiptVerify(r[1].receipt) && r[1].receipt.body.commitment === c && !r[1].published,
      'found/check: recorded, kept, the deadline and the share, with a receipt (not "not recorded", which the page would take as forgotten and send again)', r[1]);
    eq(JSON.stringify(V.check({ commitment: c })[1]), '{"hidden":true}', '... in the clear: hidden (no find is shown for the puzzle yet)');
    eq(JSON.stringify(V.check({ commitment: c, salt: '5b'.repeat(32) }, true)[1]), '{"recorded":false}', '... a wrong salt sealed: as an unknown commitment');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a /play or lucky key kept without an address: the address given later (POST /api/pool/found/address)');
  for (const source of ['play', 'lucky']) {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds, salt = '6b'.repeat(32), c = K.commitment(KEY, '', salt);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source, salt, commitment: c });
    eq(r[1].find.status, 'kept', source + ': kept');
    eq((await V.giveAddress({ commitment: c, salt: 'ff'.repeat(32), payout: FINDER }, 'a1'))[0], 404, 'a wrong salt: 404 (only the finder holds the salt)');
    eq((await V.giveAddress({ commitment: 'ab'.repeat(32), salt, payout: FINDER }, 'a1'))[0], 404, 'an unknown commitment: 404');
    eq((await V.giveAddress({ commitment: c, salt, payout: 'not-an-address' }, 'a1'))[0], 422, 'not an address: 422');
    eq((await V.giveAddress({ commitment: c, salt }, 'a1'))[0], 422, 'no address: 422');
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, '... nothing recorded by any of them');
    mock.log.length = 0;
    r = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'a1');
    ok(r[0] === 200 && r[1].find.status === 'pending' && r[1].find.payout === FINDER && r[1].find.commitment === c && r[1].find.source === source && r[1].find.finder_sats === SHARE, 'in time: a find, pending, with that payout and the original commitment', r[1]);
    ok(K.receiptVerify(r[1].find.receipt) && r[1].find.receipt.body.payout === FINDER && r[1].find.receipt.body.finder_sats === SHARE && r[1].find.receipt.body.txids.length === 1, '... the receipt for this payout, finderSats, the claim');
    await wait(300);
    const hex = posts()[0], t = hex && T.parse(hex);
    ok(t && t.outs.length === 2 && outTo(hex, FINDER) === SHARE && outTo(hex, POOL) > 0, '... the claim sent at once: the share to the finder, the rest to the pool');
    eq(F.check ? V.check({ commitment: c, salt }, true)[1].status : '', 'pending', 'found/check: pending');
    const r2 = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'a1');
    ok(r2[0] === 200 && r2[1].already && r2[1].find.receipt.sig === r[1].find.receipt.sig, 'the same request again: the same answer');
    eq((await V.giveAddress({ commitment: c, salt, payout: p2wpkh(3) }, 'a1'))[0], 409, 'another payout address: 409');
    const r3 = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source, salt, commitment: c });
    ok(r3[0] === 200 && r3[1].find.status === 'pending', 'the kept key sent again by its page: the find');
    await V.tick();
    mock.tip += 1; mock.mara.add(mock.tip); await V.tick(); mock.tip += 1; mock.mara.add(mock.tip); await V.tick();
    ok(!posts().some((x) => outTo(x, POOL) === T.parse(x).outs.reduce((a, y) => a + y.value, 0)), '... and never swept whole to the pool');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a /play key kept without an address, nobody gives one in 24 hours: swept to the pool; an address after that is owed');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds, salt = '6c'.repeat(32), c = K.commitment(KEY, '', salt);
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c });
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    await V.tick(); await wait(300);
    const sweep = posts()[0], tx = sweep && T.parse(sweep);
    ok(tx && tx.outs.length === 1 && outTo(sweep, POOL) === tx.outs[0].value, 'the whole prize swept to the pool\'s address (now for /play too)');
    ok(told.some((m) => /\/play key's prize/.test(m)), '... the owner told');
    let ck = V.check({ commitment: c, salt }, true)[1];
    ok(ck.status === 'kept' && ck.swept === true && ck.txids.includes(tx.txid), 'found/check: kept, swept, the sweep\'s txid', ck);
    eq((await V.giveAddress({ commitment: c, salt: '01'.repeat(32), payout: FINDER }, 'a2'))[0], 404, 'a wrong salt after the sweep: 404');
    told.length = 0;
    r = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'a2');
    const o = r[1].find;
    ok(r[0] === 200 && o.status === 'owed' && o.payout === FINDER && o.finder_sats === SHARE && o.txids.includes(tx.txid), 'after the sweep: owed, the payout, the share, the sweep\'s txid', r[1]);
    ok(K.receiptVerify(o.receipt) && o.receipt.body.payout === FINDER && o.receipt.body.finder_sats === SHARE && o.receipt.body.commitment === c, '... a signed receipt for this payout and the share');
    ok(told.length === 1 && /owed/.test(told[0]) && !told[0].includes(FINDER) && !told[0].includes('d2c55'), '... the owner told, without the address or the key', told);
    eq(JSON.parse(f.p.db.prepare('SELECT owed FROM vault').get().owed).payout, FINDER, '... written down in the vault\'s row');
    const r2 = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'a2');
    ok(r2[0] === 200 && r2[1].find.status === 'owed' && r2[1].find.receipt.sig === o.receipt.sig && told.length === 1, 'the same request again: the same answer, nobody told twice');
    eq((await V.giveAddress({ commitment: c, salt, payout: p2wpkh(4) }, 'a2'))[0], 409, 'another payout address: 409');
    ck = V.check({ commitment: c, salt }, true)[1];
    ok(ck.status === 'owed' && ck.payout === FINDER && ck.finder_sats === SHARE, 'found/check: owed, the payout, the share', ck);
    mock.mine(tx.txid); await V.tick(); await wait(300);
    ok(V.check({ commitment: c, salt }, true)[1].status === 'owed', '... the sweep mined: still owed with the salt');
    eq(JSON.stringify(V.check({ commitment: c })[1]), '{"hidden":true}', '... in the clear: hidden, even with the puzzle\'s sweep shown (the payout address is the finder\'s business)');
    ok((await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c }))[1].find.status === 'owed', 'the kept key sent again by its page: owed (not "already found")');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // the sweep written down with the find: the pool's payout address changed later changes nothing
    reset();
    const f = await fresh(), salt = '6e'.repeat(32), c = K.commitment(KEY, '', salt);
    await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c });
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    await f.p.finds.tick(); await wait(300);
    eq(f.p.db.prepare('SELECT swept FROM finds').get().swept, 1, 'the sweep to the pool: swept, in the find\'s row');
    process.env.POOL_PAYOUT_ADDRESS = p2wpkh(7);
    let ck = restart(f).finds.check({ commitment: c, salt }, true)[1];
    ok(ck.status === 'kept' && ck.swept === true, 'the pool\'s payout address changed since: still the pool\'s sweep', ck);
    // a database from before the column: told by the pool's payout address of the day, once
    f.p.db.exec('ALTER TABLE finds DROP COLUMN swept');
    process.env.POOL_PAYOUT_ADDRESS = POOL;
    ck = restart(f).finds.check({ commitment: c, salt }, true)[1];
    ok(ck.status === 'kept' && ck.swept === true && f.p.db.prepare('SELECT swept FROM finds').get().swept === 1, 'the column added to an older database: the sweep found by its payout address', ck);
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // the deadline gone before the sweep: owed too
    reset();
    const told = [], f = await fresh(told), V = f.p.finds, salt = '6d'.repeat(32), c = K.commitment(KEY, '', salt);
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt, commitment: c });
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    eq(V.check({ commitment: c, salt }, true)[1].swept, false, 'the deadline gone, not swept yet: found/check says so');
    r = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'a3');
    ok(r[0] === 200 && r[1].find.status === 'owed' && r[1].find.txids.length === 0, 'an address after the deadline, before the sweep: owed', r[1]);
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, '... no find for the finder');
    await V.tick(); await wait(300);
    ok(posts().some((x) => outTo(x, POOL) > 0), '... the prize still swept to the pool');
    ok(V.check({ commitment: c, salt }, true)[1].txids.length === 1, '... and found/check shows the sweep\'s txid');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    reset();
    const f = await fresh(), V = f.p.finds, salt = '6e'.repeat(32), c = K.commitment(KEY, '', salt);
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c });
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await V.giveAddress({ commitment: c, salt: crypto.randomBytes(32).toString('hex'), payout: FINDER }, 'a4'))[0]);
    eq(codes.join(), '404,404,404,404,404,404,404,404,404,404,429,429', 'wrong salts from one network: limited like /found');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the vault: /play without an address, and the lucky key');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play' });
    ok(r[0] === 200 && r[1].first && K.receiptVerify(r[1].receipt) && r[1].find.status === 'kept' && !f.p.db.prepare('SELECT 1 FROM finds').get(), '/play without an address: kept, with a receipt, no find');
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v.source === 'play' && V._vault.get(v.address).key === '0x' + KEY.toString(16) && !v.key, '... in the vault (the key sealed in its file)');
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    ok(r[0] === 200 && !r[1].first && f.p.db.prepare('SELECT source FROM vault').get().source === 'play', 'the same key again (from the lucky key): the first record stays');
    eq(posts().length, 0, 'a /play key without an address is not sent anywhere by itself while its finder may still give an address');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  // "spent" only from the radar's settled state, never from one coins read
  {
    reset([{ txid: 'aa'.repeat(32), vout: 0, value: 700 }]);
    const f = await fresh([], { solved: (n) => n === PUZZLE });
    eq((await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' }))[0], 409, 'a puzzle the radar counts solved: 409, nothing kept');
    ok(!f.p.db.prepare('SELECT 1 FROM vault').get(), '... nothing kept');
    fs.rmSync(f.d, { recursive: true, force: true });
    for (const coins of [[{ txid: 'aa'.repeat(32), vout: 0, value: 700 }], []]) {
      reset(coins);
      const told = [], g = await fresh(told, { solved: () => false }), V = g.p.finds, salt = '4e'.repeat(32), c = K.commitment(KEY, '', salt);
      const what = coins.length ? 'only dust on the node' : 'no coin on the node (an empty answer, a spend in the mempool)';
      r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt, commitment: c });
      const v = g.p.db.prepare('SELECT * FROM vault').get();
      ok(r[0] === 503 && /the key is kept/.test(r[1].error) && v && v.source === 'lucky' && v.kept === c && V._vault.get(v.address).key === '0x' + KEY.toString(16), what + ', the radar says open: 503 (sent again), the key kept first (it was 409 "spent", not kept)', { r, v });
      ok(told.length === 1 && told.levels[0] === 'critical' && /a key is in the vault/.test(told[0]), '... the owner told (critical)', told);
      for (let i = 0; i < 6; i++) await V.tick();
      eq((g.p.db.prepare('SELECT status FROM vault').get() || {}).status, 'held', '... six empty rounds while the radar says open: still held');
      r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt, commitment: c });
      ok(r[0] === 200 && r[1].find.status === 'kept', '... the page sends it again: kept', r);
      r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt: '5e'.repeat(32), commitment: 'ab'.repeat(32) });
      eq(r[0], 422, '... a commitment that does not match: 422');
      fs.rmSync(g.d, { recursive: true, force: true });
    }
    reset([]);
    const told = [], h = await fresh(told, { solved: () => false });
    r = await h.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt: '5e'.repeat(32), commitment: 'ab'.repeat(32) });
    const hv = h.p.db.prepare('SELECT * FROM vault').get();
    ok(r[0] === 422 && hv && hv.source === 'badcommit' && told.length === 1 && told.levels[0] === 'critical', 'a commitment that does not match, no coin on the node: 422, the key kept (badcommit), told', { r, hv, told });
    fs.rmSync(h.d, { recursive: true, force: true });
  }
  {
    reset([COIN, { txid: 'aa'.repeat(32), vout: 0, value: 700 }]);
    const told = [], f = await fresh(told), V = f.p.finds;
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    await V.tick();
    eq(posts().length, 0, 'the lucky key, just found: the prize is the visitor\'s to take, nothing sent');
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    await V.tick();
    await wait(300);
    const sweep = posts()[0], tx = sweep && T.parse(sweep);
    ok(tx && tx.ins.length === 1 && tx.outs.length === 1 && S.toHex(tx.outs[0].script) === spk(POOL) && tx.outs[0].value > COIN.value - 100000, 'unclaimed after 24 hours: the prize\'s coin swept to the pool\'s address through Slipstream (the dust left)');
    const lf = f.p.db.prepare('SELECT * FROM finds').get();
    ok(lf && lf.source === 'lucky' && lf.payout === POOL && f.p.db.prepare('SELECT status FROM vault').get().status === 'find', '... as the pool\'s own find (source lucky)');
    ok(told.some((m) => /lucky key's prize/.test(m)), '... and the owner told');
    await V.tick(); mock.tip += 2; await V.tick();
    eq(posts().length, 1, 'blocks by other miners: the sweep is not signed again');
    mock.tip += 1; mock.mara.add(mock.tip); await V.tick();
    const again3 = posts().find((x) => x !== sweep);
    const fee = (h) => COIN.value - T.parse(h).outs[0].value;
    ok(again3 && fee(again3) > fee(sweep), 'MARA mined a block without it: signed again at a higher fee, the same coin, still all to the pool');
    mock.mine(T.parse(again3).txid); await V.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', 'mined: done (the dust still on the address does not count)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a bad .ots');
  {
    reset();
    const f = await fresh(), h = honest(f.L);
    h.ots = K.b64(K.otsFile('cd'.repeat(32), [Uint8Array.from([0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 2, 1, 0x41])]));
    r = await f.p.finds.found(h);
    ok(r[0] === 200 && r[1].find.recorded, 'a .ots for another digest (one calendar\'s odd answer): the find is taken all the same');
    ok(!f.p.db.prepare('SELECT ots FROM finds').get().ots, '... without the .ots');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the vault: sealed files');
  {
    reset();
    const f = await fresh(), h = honest(f.L);
    await f.p.finds.found(h);
    await wait(300);
    const v = f.p.db.prepare('SELECT * FROM vault').get(), sec2 = f.p.finds._vault.get(v.address);
    const file = path.join(f.d, 'vault', v.address + '.key'), text = fs.readFileSync(file, 'utf8');
    eq(fs.statSync(file).mode & 0o777, 0o600, 'the key\'s file: read and write by the API\'s own user only (0600)');
    eq(fs.statSync(path.join(f.d, 'vault')).mode & 0o777, 0o700, '... in a directory only it can open (0700)');
    ok(!v.key && !v.held && !v.claim_hex, 'the database says the key is in the vault, and holds neither it nor the signed claim');
    const claimHex = Object.values(sec2.txs)[0];
    const raw = fs.readFileSync(path.join(f.d, 'pool.db')).toString('latin1') + (fs.existsSync(path.join(f.d, 'pool.db-wal')) ? fs.readFileSync(path.join(f.d, 'pool.db-wal')).toString('latin1') : '');
    ok(!raw.includes('d2c55') && !raw.includes(claimHex.slice(0, 200)), '... not even in the database\'s files (the write-ahead log too)');
    ok(!text.includes('d2c55') && !text.includes(claimHex.slice(0, 40)), 'the file has the key and the signed claim, sealed: neither readable in it');
    const { createVault } = require('../api/vault.js');
    let err = null; try { createVault(path.join(f.d, 'vault'), Buffer.alloc(32, 0x55)).get(v.address); } catch (e) { err = e; }
    ok(err && /does not open/.test(err.message), 'another vault key: the file does not open', err && err.message);
    fs.copyFileSync(file, path.join(f.d, 'vault', ADDRESS.replace(/.$/, 'x') + '.key'));
    err = null; try { f.p.finds._vault.get(ADDRESS.replace(/.$/, 'x')); } catch (e) { err = e; }
    ok(err && /does not open/.test(err.message), 'the file renamed to another address: it does not open (the address is sealed into it)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // legacy: plaintext keys in the database's vault table
    reset();
    const f = await fresh();
    await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play' });
    const v = f.p.db.prepare('SELECT * FROM vault').get(), oldHex = T.sweep(KEY, [COIN], [{ address: POOL, value: COIN.value - 5000 }]).hex;
    f.p.db.prepare('UPDATE vault SET key = ?, held = ? WHERE address = ?').run('0x' + KEY.toString(16), JSON.stringify({ salt: 'ab'.repeat(32), txs: [{ hex: oldHex }] }), v.address);
    fs.rmSync(path.join(f.d, 'vault', v.address + '.key'));
    const p2 = restart(f);
    const v2 = p2.db.prepare('SELECT * FROM vault').get(), s2 = p2.finds._vault.get(v2.address);
    ok(s2 && s2.key === '0x' + KEY.toString(16) && s2.txs[T.parse(oldHex).txid] === oldHex, 'on start: moved into the sealed file');
    ok(!v2.key && !v2.held, '... and wiped from the table');
    const raw = fs.readFileSync(path.join(f.d, 'pool.db')).toString('latin1') + (fs.existsSync(path.join(f.d, 'pool.db-wal')) ? fs.readFileSync(path.join(f.d, 'pool.db-wal')).toString('latin1') : '');
    ok(!raw.includes('d2c55') && !raw.includes(oldHex.slice(0, 200)), '... and from the database\'s files');
    p2.stop(), p2.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    const vd = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-vault-')), VV = require('../api/vault.js').createVault(vd, Buffer.alloc(32, 7));
    VV.put(ADDRESS, { key: '0x1' });
    eq(VV.get(ADDRESS).key, '0x1', 'as written: it opens');
    const fp = path.join(vd, ADDRESS + '.key'), j = JSON.parse(fs.readFileSync(fp, 'utf8'));
    j.tag = Buffer.from(j.tag, 'base64').subarray(0, 4).toString('base64'); fs.writeFileSync(fp, JSON.stringify(j));
    let err = null; try { VV.get(ADDRESS); } catch (e) { err = e; }
    ok(err && /tag of 4 bytes/.test(err.message), 'the tag cut to 4 bytes (easier to forge): refused', err && err.message);
    fs.rmSync(vd, { recursive: true, force: true });
  }
  {
    // a full disk. write(2) may write less than asked (a short write): the file it replaces must survive
    const vd = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-vault-')), VV = require('../api/vault.js').createVault(vd, Buffer.alloc(32, 7));
    VV.put(ADDRESS, { key: '0x1', salt: 'a' });
    const w0 = fs.writeSync;
    // every write cut to 100 bytes, as the kernel may on a full disk: the caller has to write the rest
    fs.writeSync = function (fd, b, off, len, ...rest) {
      if (typeof b === 'string') return w0.call(fs, fd, b.slice(0, 100));
      return w0.call(fs, fd, b, off, typeof len === 'number' ? Math.min(len, 100) : len, ...rest);
    };
    try { VV.put(ADDRESS, { key: '0x1', salt: 'b', txs: { t: 'ab'.repeat(300) } }); } finally { fs.writeSync = w0; }
    const salt = () => { try { return VV.get(ADDRESS).salt; } catch (e) { return e.message; } };
    eq(salt(), 'b', 'every write(2) short: written whole all the same (it was cut: the key file did not open)');
    // a write that says it wrote all, and did not (the disk lies, or another fault): the temp file is read back first
    fs.writeSync = function (fd, b, off, len, ...rest) { const n = typeof len === 'number' ? len : Buffer.byteLength(b); w0.call(fs, fd, b, off, typeof len === 'number' ? Math.max(0, len - 50) : len, ...rest); return n; };
    let err = null;
    try { VV.put(ADDRESS, { key: '0x1', salt: 'c' }); } catch (e) { err = e; } finally { fs.writeSync = w0; }
    ok(err && /did not read back as written/.test(err.message), 'a temp file that does not read back as written: put throws', err && err.message);
    eq(salt(), 'b', '... and the file before it is still there and opens');
    VV.put(ADDRESS, { key: '0x1', salt: 'd' });
    const prev = JSON.parse(fs.readFileSync(path.join(vd, ADDRESS + '.key.prev'), 'utf8'));
    ok(prev.v === 1 && VV.get(ADDRESS).salt === 'd', 'the file a put replaces is kept as <address>.key.prev');
    ok(!require('../api/vault.js').createVault(vd, Buffer.alloc(32, 7)).bad.length, '... and a restart reads the vault as before (no .prev among its files)');
    fs.rmSync(vd, { recursive: true, force: true });
  }

  console.log('a find: nothing said until its claim is in a block, then the pool moves on');
  {
    reset();
    const f = await fresh();
    // a piece given back, so the pool has one of #20 to hand out again
    f.p.release({ lease: f.p.db.prepare("SELECT id FROM leases WHERE status = 'open' AND id != ?").get(f.L.lease).id });
    r = await f.p.finds.found(honest(f.L));
    const c = r[1].find.commitment;
    let r2 = await f.p.lease({ addr: FINDER, slots: 256 }, 'c9');
    ok(r2[0] === 200 && r2[1].puzzle === PUZZLE && !r2[1].found && !inPiece(r2[1]), 'the claim not in a block yet: pieces of #' + PUZZLE + ' as before (never the found one)', r2[1]);
    const before = r2[1];
    ok(!f.p.stats().found && f.p.finds.list().finds.length === 0, '... the stats say nothing, /api/pool/finds lists nothing');
    const hidden = await new Promise((a) => { const res = { writeHead(code) { this.code = code; }, end() { a(this.code); } }; f.p.finds.handle({ method: 'GET' }, res, new URL('http://x/api/pool/finds/' + c + '.ots'), (x, code) => a(code)); });
    eq(hidden, 404, '... nor the .ots');
    await wait(300);
    mock.mine(r[1].find.txids[0], null, 1); await f.p.finds.tick();
    eq(f.p.target(), PUZZLE + 1, 'the claim in a block: the target is #' + (PUZZLE + 1) + ' at once (the radar here still lists #' + PUZZLE + ')');
    r2 = await f.p.lease({ addr: FINDER, slots: 256 }, 'c9');
    ok(r2[0] === 200 && r2[1].puzzle === PUZZLE + 1 && !r2[1].found, '... the next lease: a piece of #' + (PUZZLE + 1) + ', no 503', r2[1]);
    f.p.release({ lease: r2[1].lease });
    await wait(1100); // the stats are kept for a second
    const st = f.p.stats();
    ok(st.found && st.found.puzzle === PUZZLE && st.found.since > 0 && st.puzzle === PUZZLE + 1, 'the stats: #' + PUZZLE + '\'s key found, the pool on #' + (PUZZLE + 1), st.found);
    const pub = f.p.finds.list().finds[0];
    ok(pub && pub.commitment === c && pub.ots && !('key' in pub) && !('salt' in pub) && !('piece' in pub), '/api/pool/finds: the find, its commitment and .ots, no key', pub);
    const bl = f.p.db.prepare('SELECT * FROM leases WHERE id = ?').get(before.lease), bfrom = BigInt(before.from);
    eq(f.p.report({ lease: before.lease, keys: JSON.parse(f.p.db.prepare('SELECT checks FROM lease_checks WHERE id = ?').get(bl.id).checks).map((x) => '0x' + (bfrom + BigInt('0x' + x)).toString(16)), rate: 1e6 })[0], 410, 'a piece of #' + PUZZLE + ' handed out before: its report 410, the puzzle is over (it was credited)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a reorganisation takes the claim\'s block away: sent again, the owner told, nothing published');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L));
    const claimId = r[1].find.txids[0], claimHex = V._vault.get(ADDRESS).txs[claimId];
    ok(!!claimHex, 'the claim kept in the vault');
    await wait(300);
    const row = () => f.p.db.prepare('SELECT * FROM finds').get();
    mock.mine(claimId, null, 1); await V.tick();
    ok(row().mined && row().shown && V.list().finds.length === 1 && f.p.target() === PUZZLE + 1, 'the claim one block deep: mined, shown, the pool on #' + (PUZZLE + 1));
    mock.unmine(claimId); mock.log.length = 0; told.length = 0;
    await V.tick();
    ok(row().mined === null && row().status === 'pending' && row().key === null, 'its block gone: not mined any more, pending, the key not published');
    const after = JSON.parse(row().txids), again = posts().map((x) => T.parse(x)).find((x) => x.txid === after[1]);
    const rateOf = (t) => (COIN.value - t.outs.reduce((a, x) => a + x.value, 0)) / t.size;
    ok(after.length === 2 && !!again && rateOf(again) >= K.MAX_RATE * 0.99 && outTo(posts().find((x) => T.parse(x).txid === after[1]), FINDER) === SHARE,
      '... signed again at once at the top rate (' + K.MAX_RATE + ' sat/vB: the key is public, anyone may outbid it) and sent; the finder\'s output as before', again && rateOf(again));
    eq(JSON.parse(row().claim).rate, K.MAX_RATE, '... the claim on record is the new signing');
    ok(told.length === 1 && /reorganisation/.test(told[0]) && !told[0].includes('d2c55') && !told[0].includes(FINDER), 'the owner told, without the key or the address', told);
    ok(V.list().finds.length === 1 && f.p.target() === PUZZLE + 1, '... what was shown stays shown, the pool stays on #' + (PUZZLE + 1));
    await V.tick();
    eq(told.length, 1, 'the next round: nobody told again');
    mock.log.length = 0; mock.tip += 2; mock.mara.add(mock.tip); await V.tick();
    const txids = JSON.parse(row().txids);
    ok(txids.length === 2 && posts().some((x) => T.parse(x).txid === txids[1]), 'MARA mines a block without it: at the cap already, the same one sent again', txids);
    mock.mine(txids[1], null, 1); await V.tick();
    ok(row().mined && row().status === 'pending', 'the new signing in a block: mined again, not yet deep');
    mock.tip += 5; await V.tick();
    ok(row().status === 'claimed' && row().spend_txid === txids[1] && row().key === '0x' + KEY.toString(16), 'deep: claimed by the one in the block, the key published');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a coin amount the node gets wrong: nothing signed with the key, the owner told');
  {
    reset([{ txid: COIN.txid, vout: 0, value: COIN.value - 100000000 }]); // understated by 1 BTC: it would go to the miner
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L));
    ok(r[0] === 200 && r[1].find.status === 'pending' && r[1].find.txids.length === 0, 'the find is recorded (the key in the vault), no claim', r[1].find);
    await wait(300);
    eq(posts().length, 0, '... nothing sent');
    eq(Object.keys(V._vault.get(ADDRESS).txs).length, 0, '... nothing signed with the key at all (a signature shows the public key)');
    const amountTold = () => told.filter((m) => /coin amount/.test(m)).length;
    eq(amountTold(), 1, 'the owner told');
    const hexAsks = () => mock.log.filter((x) => x.path === '/node/tx/' + COIN.txid + '/hex').length;
    await V.tick(); await V.tick();
    eq(posts().length, 0, 'the watch\'s rounds: still nothing signed or sent');
    eq(amountTold(), 1, '... the owner told once, not every round');
    eq(hexAsks(), 1, 'the raw transaction asked of the node once, then kept');
    mock.coins[ADDRESS] = [COIN];
    await V.tick();
    ok(posts().length === 1 && outTo(posts()[0], FINDER) === SHARE && T.parse(posts()[0]).ins.length === 1, 'the node right again: the claim signed and sent');
    eq(hexAsks(), 1, '... with no new question to the node');
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    reset();
    mock.raw[COIN.txid] = fund(COIN.value - 100000000).hex; // another tx: it doesn't hash to the coin's txid
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    ok(r[0] === 200 && r[1].find.txids.length === 0 && posts().length === 0 && told.some((m) => /coin amount/.test(m)), 'the node\'s raw transaction is not the coin\'s (it hashes to another txid): refused too, the owner told');
    mock.raw[COIN.txid] = require('./engine.js').FUND_HEX;
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // a later coin's sweep: proven the same way
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const LATE = fund(150000000, 0xc7);
    mock.raw[LATE.txid] = LATE.hex;
    mock.mine(r[1].find.txids[0], null, 1); mock.coins[ADDRESS] = [COIN, { txid: LATE.txid, vout: 0, value: 50000000 }]; mock.log.length = 0;
    await f.p.finds.tick();
    ok(!posts().some((x) => T.parse(x).ins[0].txid === LATE.txid) && told.some((m) => /coin amount/.test(m)), 'a later coin of 1.5 BTC the node says is 0.5: not swept, the owner told');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('Slipstream refuses: logged, the owner told once, no fee bump while it refuses');
  {
    reset(); mock.slipDown = true;
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L));
    await wait(300);
    const rel = () => JSON.parse(f.p.db.prepare('SELECT relays FROM finds').get().relays);
    const ids = () => JSON.parse(f.p.db.prepare('SELECT txids FROM finds').get().txids);
    const slipTold = () => told.filter((m) => /Slipstream (cannot be reached|refuses)/.test(m)).length;
    ok(rel().slipstream && rel().slipstream.ok === false && rel().down > 0, 'the claim\'s send refused: written down with the find', rel());
    eq(slipTold(), 1, 'the owner told');
    await V.tick(); // the first look records the tip
    mock.tip += 2; mock.mara.add(mock.tip); await V.tick();
    mock.tip += 1; mock.mara.add(mock.tip); await V.tick();
    eq(ids().length, 1, 'MARA mines blocks without it while Slipstream refuses: not signed again (the fee is not why)');
    eq(slipTold(), 1, '... the owner told once, not at every send');
    mock.slipDown = false; mock.tip += 1; mock.mara.add(mock.tip); await V.tick();
    ok(rel().slipstream.ok === true && !rel().down, 'Slipstream back: the claim taken, written down', rel());
    eq(ids().length, 1, '... the same claim (the block it missed while refused says nothing of the fee)');
    mock.tip += 2; mock.mara.add(mock.tip); await V.tick();
    eq(ids().length, 2, 'a MARA block without it after Slipstream took it: the fee bumped');
    mock.slipDown = true; mock.tip += 2; mock.mara.add(mock.tip); await V.tick();
    ok(rel().down > 0 && ids().length === 3, 'Slipstream down again: the next bump (the last send was taken) refused, written down');
    mock.tip += 2; mock.mara.add(mock.tip); await V.tick();
    eq(ids().length, 3, '... a MARA block after it: no further bump');
    eq(slipTold(), 1, '... the owner not told again within the hour');
    mock.slipDown = false;
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a find cut off by a stop between the vault and its row: resumed from the vault on start');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L);
    mock.utxoDelay = 1500; // the node slow: the find waits for the coins with its key in the vault already
    const pending = f.p.finds.found(h);
    await wait(400);
    ok(f.p.db.prepare('SELECT status FROM vault').get().status === 'held' && !f.p.db.prepare('SELECT 1 FROM finds').get(), 'the window: the key in the vault, no find row yet');
    eq(await f.p.finds.drain(100), false, 'drain(100 ms) while the find waits for the node: false (bounded)');
    // the data as a stop in this window leaves it
    const snap = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
    fs.cpSync(f.d, snap, { recursive: true });
    ok(await f.p.finds.drain(5000) === true && (await pending)[0] === 200 && !!f.p.db.prepare('SELECT 1 FROM finds').get(), 'drain(5 s): waits until the find is written, then true');
    mock.utxoDelay = 0; await wait(300);
    const gTold = [], g = make(snap, gTold);
    eq(g.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 0, 'started on that data: no find');
    mock.log.length = 0;
    await g.finds.tick();
    const row = g.db.prepare('SELECT * FROM finds').get();
    ok(row && row.commitment === h.commitment && row.payout === FINDER && row.lease === f.L.lease && row.piece_from === f.L.from && row.source === 'pool' && row.ots, 'the first round: the find resumed from the vault as it was sent (commitment, payout, lease, piece, .ots)', row);
    ok(row && JSON.parse(row.txids).length === 1 && posts().length === 1 && outTo(posts()[0], FINDER) === SHARE, '... its claim signed and sent');
    ok(K.receiptVerify(JSON.parse(row.receipt)) && g.db.prepare('SELECT status FROM vault').get().status === 'find', '... a receipt; the vault row says find');
    ok(gTold.some((m) => /resumed from the vault/.test(m)) && !gTold.join().includes(FINDER) && !gTold.join().includes('d2c55'), 'the owner told, without the address or the key', gTold);
    const again = await g.finds.found(h);
    ok(again[0] === 200 && again[1].already && again[1].find.commitment === h.commitment, 'the finder\'s browser sends it again: the same find');
    await g.finds.tick();
    eq(g.db.prepare('SELECT COUNT(*) AS n FROM finds').get().n, 1, 'one find');
    g.stop(), g.db.close();
    // a vault file from before finds wrote themselves into it: told, not resumed
    const snap2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
    fs.cpSync(snap, snap2, { recursive: true });
    const VV = require('../api/vault.js').createVault(path.join(snap2, 'vault'), Buffer.from(VAULT_KEY, 'hex'));
    VV.put(ADDRESS, Object.assign(VV.get(ADDRESS), { find: undefined }));
    const k = make(snap2, []);
    k.db.prepare('DELETE FROM finds').run(); k.db.prepare("UPDATE vault SET status = 'held'").run();
    const kTold = [];
    const k2 = (k.stop(), k.db.close(), make(snap2, kTold));
    await k2.finds.tick();
    ok(!k2.db.prepare('SELECT 1 FROM finds').get() && kTold.some((m) => /cannot be resumed/.test(m)), 'a pool key held with no find written in its file: not resumed, the owner told', kTold);
    k2.stop(), k2.db.close();
    const k3Told = [], k3 = make(snap2, k3Told);
    await k3.finds.tick();
    ok(!k3Told.some((m) => /cannot be resumed/.test(m)), '... and not told again at the next start', k3Told);
    k3.stop(), k3.db.close();
    for (const d of [f.d, snap, snap2]) fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('a find cut off with its piece not closed (an error, a VM stop losing the last commit): the piece closed at the start, whatever its lease became');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L);
    mock.utxoDelay = 1500;
    const pending = f.p.finds.found(h);
    await wait(400);
    const snap = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
    fs.cpSync(f.d, snap, { recursive: true });
    await f.p.finds.drain(5000); await pending;
    mock.utxoDelay = 0; await wait(300);
    f.p.stop(), f.p.db.close();
    const { DatabaseSync } = require('node:sqlite');
    for (const st of ['open', 'expired', 'redo', 'released', 'done']) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
      fs.cpSync(snap, d, { recursive: true });
      // the close lost: the lease as it may be by now, its piece back in retry when it went back
      const raw = new DatabaseSync(path.join(d, 'pool.db'));
      const lr = raw.prepare('SELECT puzzle, chunk FROM leases WHERE id = ?').get(f.L.lease);
      raw.prepare('UPDATE leases SET status = ? WHERE id = ?').run(st, f.L.lease);
      if (st !== 'open' && st !== 'done') raw.prepare('INSERT OR IGNORE INTO retry (puzzle, chunk) VALUES (?, ?)').run(lr.puzzle, lr.chunk);
      raw.close();
      const gTold = [], g = make(d, gTold);
      const inRetry = () => !!g.db.prepare('SELECT 1 FROM retry WHERE puzzle = ? AND chunk = ?').get(lr.puzzle, lr.chunk);
      ok(g.db.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status === 'found' && !inRetry(), `lease ${st}: at the start, before any round or sweep: the lease found, its piece out of retry`);
      const got = [];
      for (let i = 0; i < 4; i++) { const x = await g.lease({ addr: FINDER, slots: 256 }, 'n' + st + i); if (x[0] === 200) got.push(x[1]); }
      ok(!got.some(inPiece), `lease ${st}: the piece with the key handed out to no one (all 8 pieces of #20 leased: only retry could give one)`, got.length);
      await g.finds.tick();
      const row = g.db.prepare('SELECT * FROM finds').get();
      ok(row && row.commitment === h.commitment && row.lease === f.L.lease, `lease ${st}: the find resumed from the vault as before`);
      g.stop(), g.db.close();
      fs.rmSync(d, { recursive: true, force: true });
    }
    // the close lost, its lease run out, its piece back in retry; `mod` changes the vault rows as the case needs
    const cutStart = async (from, mod, tag) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
      fs.cpSync(from, d, { recursive: true });
      const raw = new DatabaseSync(path.join(d, 'pool.db'));
      const lr = raw.prepare('SELECT puzzle, chunk FROM leases WHERE id = ?').get(f.L.lease);
      raw.prepare("UPDATE leases SET status = 'expired' WHERE id = ?").run(f.L.lease);
      raw.prepare('INSERT OR IGNORE INTO retry (puzzle, chunk) VALUES (?, ?)').run(lr.puzzle, lr.chunk);
      mod(raw);
      raw.close();
      const g = make(d, []);
      const st = g.db.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status;
      const got = [];
      for (let i = 0; i < 4; i++) { const x = await g.lease({ addr: FINDER, slots: 256 }, 'm' + tag + i); if (x[0] === 200) got.push(x[1]); }
      ok(st === 'found' && !got.some(inPiece), `${tag}: at the start the lease found, the piece with the key handed out to no one`, st);
      await g.finds.tick();
      ok(!!g.db.prepare('SELECT 1 FROM finds WHERE commitment = ?').get(h.commitment), `${tag}: the find resumed from the vault at the first round`);
      g.stop(), g.db.close();
      fs.rmSync(d, { recursive: true, force: true });
    };
    // a stop between the vault file and its row: the file alone (its row made at the first round, once addresses read)
    await cutStart(snap, (raw) => raw.prepare('DELETE FROM vault').run(), 'a vault file with no row');
    // the same key kept before as another kind (keep() leaves the first row): the file has the find all the same
    await cutStart(snap, (raw) => raw.prepare("UPDATE vault SET source = 'failed'").run(), 'a vault row of another kind first');
    for (const x of [f.d, snap]) fs.rmSync(x, { recursive: true, force: true });
  }

  console.log('a find that fails after its key is in the vault (its row cannot be written): 500, the owner told, the next round resumes it without a restart');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L), db0 = f.p.db, prep = db0.prepare;
    await f.p.finds.tick(); // the first round's reconcile done before the find
    let fail = 1;
    db0.prepare = function (sql) {
      if (fail && /INSERT INTO finds/.test(sql)) { fail--; throw new Error('disk I/O error'); }
      return prep.call(this, sql);
    };
    const { srv, post } = await serveIn(f.p);
    told.length = 0; told.levels = [];
    const err0 = console.error;
    console.error = () => {};
    try { r = await post('/api/pool/found', (await SEAL.seal('/api/pool/found', h, f.p.transportPub)).body); } finally { console.error = err0; }
    eq(r[0], 500, 'the find\'s row cannot be written: 500 (a page sends it again)');
    ok(!db0.prepare('SELECT 1 FROM finds').get() && db0.prepare('SELECT status FROM vault').get().status === 'held' && db0.prepare('SELECT status FROM leases WHERE id = ?').get(f.L.lease).status === 'found', '... the key in the vault, the piece closed, no find yet');
    const cut = told.filter((m) => /a find failed after its key went into the vault/.test(m));
    ok(cut.length === 1 && told.levels[told.indexOf(cut[0])] === 'critical' && !cut[0].includes(FINDER) && !cut[0].includes('d2c55'), '... the owner told (critical), without the address or the key', told);
    // the page is gone: nobody sends it again
    mock.log.length = 0;
    await f.p.finds.tick();
    const row = db0.prepare('SELECT * FROM finds').get();
    ok(row && row.commitment === h.commitment && row.payout === FINDER && row.lease === f.L.lease && row.source === 'pool', 'the next round, no restart: the find resumed from the vault as it was sent', row);
    ok(row && JSON.parse(row.txids).length === 1 && posts().length === 1 && outTo(posts()[0], FINDER) === SHARE, '... its claim signed and sent');
    ok(told.some((m) => /resumed from the vault/.test(m)) && db0.prepare('SELECT status FROM vault').get().status === 'find', '... the owner told; the vault row says find', told);
    const again = await f.p.finds.found(h);
    ok(again[0] === 200 && again[1].already && again[1].find.commitment === h.commitment, 'the page sends it again after all: the same find');
    eq(told.filter((m) => /a find failed after its key/.test(m)).length, 1, '... the failure told once');
    db0.prepare = prep;
    srv.close();
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a find that fails after its key is in the vault, sent again by its page before any round: recorded once, one claim');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L), db0 = f.p.db, prep = db0.prepare;
    await f.p.finds.tick();
    let fail = 1;
    db0.prepare = function (sql) {
      if (fail && /INSERT INTO finds/.test(sql)) { fail--; throw new Error('disk I/O error'); }
      return prep.call(this, sql);
    };
    const { srv, post } = await serveIn(f.p);
    mock.log.length = 0;
    const err0 = console.error, sealed = await SEAL.seal('/api/pool/found', h, f.p.transportPub);
    console.error = () => {};
    try { r = await post('/api/pool/found', sealed.body); } finally { console.error = err0; }
    eq(r[0], 500, 'the find\'s row cannot be written: 500');
    r = await f.p.finds.found(h);
    ok(r[0] === 200 && r[1].find.commitment === h.commitment && r[1].find.status === 'pending', 'the page sends it again before any round: 200, the find', r);
    await wait(300);
    await f.p.finds.tick();
    await wait(300);
    const rows = db0.prepare('SELECT * FROM finds').all();
    ok(rows.length === 1 && rows[0].commitment === h.commitment && JSON.parse(rows[0].txids).length === 1, '... then a round: one find, one claim', rows);
    const claims = posts().filter((x) => T.parse(x).ins.some((i) => i.txid === COIN.txid));
    ok(new Set(claims.map((x) => T.parse(x).txid)).size === 1 && outTo(claims[0], FINDER) === SHARE, '... one claim signed and sent, the share to the finder', claims.length);
    eq(db0.prepare('SELECT status FROM vault').get().status, 'find', '... the vault row says find');
    db0.prepare = prep;
    srv.close();
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a /solo find with a payout that fails after its key is in the vault: 500, the owner told, the next round resumes it');
  {
    reset();
    const told = [], f = await fresh(told), db0 = f.p.db, prep = db0.prepare;
    await f.p.finds.tick();
    let fail = 1;
    db0.prepare = function (sql) {
      if (fail && /INSERT INTO finds/.test(sql)) { fail--; throw new Error('disk I/O error'); }
      return prep.call(this, sql);
    };
    const { srv, post } = await serveIn(f.p);
    told.length = 0; told.levels = []; mock.log.length = 0;
    const body = { puzzle: PUZZLE, source: 'play', key: '0x' + KEY.toString(16), payout: FINDER };
    const err0 = console.error, sealed = await SEAL.seal('/api/pool/solo', body, f.p.transportPub);
    console.error = () => {};
    try { r = await post('/api/pool/solo', sealed.body); } finally { console.error = err0; }
    eq(r[0], 500, 'the find\'s row cannot be written: 500');
    ok(!db0.prepare('SELECT 1 FROM finds').get() && db0.prepare('SELECT status FROM vault').get().status === 'held', '... the key in the vault, no find yet');
    const cut = told.filter((m) => /a find failed after its key went into the vault/.test(m));
    ok(cut.length === 1 && told.levels[told.indexOf(cut[0])] === 'critical' && !cut[0].includes(FINDER) && !cut[0].includes('d2c55'), '... the owner told (critical), without the address or the key', told);
    await f.p.finds.tick();
    await wait(300);
    const row = db0.prepare('SELECT * FROM finds').get();
    ok(row && row.source === 'play' && row.payout === FINDER && JSON.parse(row.txids).length === 1, 'the next round: the find resumed from the vault', row);
    ok(posts().length >= 1 && outTo(posts()[0], FINDER) === SHARE, '... its claim signed and sent, the share to the finder');
    ok(told.some((m) => /resumed from the vault/.test(m)), '... the owner told', told);
    db0.prepare = prep;
    srv.close();
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the vault\'s key checked on start');
  {
    reset();
    const told = [], f = await fresh(told);
    await f.p.finds.found(honest(f.L)); await wait(300);
    f.p.stop(), f.p.db.close();
    process.env.POOL_VAULT_KEY = '45'.repeat(32);
    let err = null;
    try { make(f.d); } catch (e) { err = e; }
    process.env.POOL_VAULT_KEY = VAULT_KEY;
    ok(err && /POOL_VAULT_KEY does not open .*\.check/.test(err.message), 'another POOL_VAULT_KEY: it does not open the vault\'s check file, the server does not start', err && err.message);
    fs.copyFileSync(path.join(f.d, 'vault', ADDRESS + '.key'), path.join(f.d, 'vault', PZ.address(PUZZLE + 1) + '.key'));
    const t2 = [], p2 = make(f.d, t2);
    ok(t2.some((m) => /1 file\(s\) do not open/.test(m)) && !t2.join().includes(PZ.address(PUZZLE + 1)), 'one file that alone does not open: started, the owner told (no address)', t2);
    p2.stop(), p2.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // the check file damaged (or emptied) with the right key, whose key files open: made again, not "the wrong key"
    reset();
    const f = await fresh();
    await f.p.finds.found(honest(f.L)); await wait(300);
    f.p.stop(), f.p.db.close();
    for (const junk of ['', '{"v":1,"iv":"AAAA","tag":"AAAAAAAAAAAAAAAAAAAAAA==","data":"AAAA"}']) {
      fs.writeFileSync(path.join(f.d, 'vault', '.check'), junk);
      const t3 = [], p3 = make(f.d, t3);
      ok(t3.some((m) => /check file was damaged/.test(m)), 'the check file ' + (junk ? 'damaged' : 'empty') + ', the key file opens: started, the check file made again, the owner told', t3);
      p3.stop(), p3.db.close();
    }
    // POOL_VAULT_KEY_ID: the key's fingerprint, first 8 hex digits of sha256("vault-id" ‖ key)
    const id = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('vault-id'), Buffer.from(VAULT_KEY, 'hex')])).digest('hex').slice(0, 8);
    process.env.POOL_VAULT_KEY_ID = 'deadbeef';
    let err = null;
    try { make(f.d); } catch (e) { err = e; }
    ok(err && new RegExp('fingerprint is ' + id + ', not POOL_VAULT_KEY_ID deadbeef').test(err.message), 'POOL_VAULT_KEY_ID not the key\'s: the server does not start', err && err.message);
    process.env.POOL_VAULT_KEY_ID = id;
    const p4 = make(f.d, []); ok(!!p4, 'POOL_VAULT_KEY_ID the key\'s: it starts'); p4.stop(), p4.db.close();
    delete process.env.POOL_VAULT_KEY_ID;
    // an empty vault: the check file made, its key's fingerprint told (a wrong key can be caught by comparing it)
    const d5 = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-')), seen = [];
    // every notice (make()'s told leaves the check file's out)
    const p5 = make(d5, null, { notify: (m) => seen.push(m) });
    ok(seen.some((m) => m.includes('check file was made under the key with fingerprint ' + id)) && fs.existsSync(path.join(d5, 'vault', '.check')), 'a new vault: the check file made, the key\'s fingerprint told to the owner', seen);
    p5.stop(), p5.db.close();
    for (const d of [f.d, d5]) fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('Slipstream refuses the claim for a fee under its risen minimum: signed again at once at that minimum');
  {
    reset(); mock.slipEnforce = true; mock.slipRate = 2;
    const told = [], f = await fresh(told);
    r = await f.p.finds.found(honest(f.L));
    await wait(300);
    const ids = () => JSON.parse(f.p.db.prepare('SELECT txids FROM finds').get().txids);
    const claim = () => JSON.parse(f.p.db.prepare('SELECT claim FROM finds').get().claim);
    const rel = () => JSON.parse(f.p.db.prepare('SELECT relays FROM finds').get().relays).slipstream;
    ok(rel().ok && claim().rate === 12, 'taken at 12 sat/vB');
    await f.p.finds.tick(); // the first look records the tip
    mock.slipRate = 40; // Slipstream's minimum goes up
    const p2 = restart(f); // a resend (after a restart every claim is sent again)
    await p2.finds.tick();
    ok(rel().ok === false && rel().status === 400, 'sent again: refused (400, its minimum is 40 sat/vB)', rel());
    ok(told.some((m) => /Slipstream refuses the claim/.test(m)), '... the owner told', told);
    await p2.finds.tick();
    ok(ids().length === 2 && claim().rate >= 40 && rel().ok === true, 'the next round, no MARA block needed: signed again at its minimum (' + claim().rate + ' sat/vB) and taken', { ids: ids().length, rate: claim().rate, rel: rel() });
    mock.tip += 2; mock.mara.add(mock.tip); await p2.finds.tick();
    ok(ids().length === 3 && claim().rate >= 60, 'a MARA block without it afterwards: bumped as ever', claim().rate);
    mock.slipEnforce = false; mock.slipRate = 2;
    p2.stop(), p2.db.close(); fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a claim that cannot be signed for a while (the node has no raw transaction): the owner told');
  {
    reset(); delete mock.raw[COIN.txid];
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L));
    await wait(300);
    ok(r[0] === 200 && r[1].find.txids.length === 0, 'the find recorded, no claim (the coin\'s raw transaction: 404)');
    ok(told.some((m) => /a pool find\. The claim is NOT signed yet/.test(m)) && !told.some((m) => /sends the claim through Slipstream until/.test(m)), 'the find\'s notice says the claim is not signed (not that it is on its way)', told);
    const late = () => told.filter((m) => /still NOT signed/.test(m)).length;
    await V.tick();
    eq(late(), 0, 'a round soon after: nothing more said (it may come in a minute)');
    f.p.db.prepare('UPDATE finds SET created = created - 11 * 60').run();
    await V.tick();
    ok(late() === 1 && !told.join().includes(COIN.txid) && !told.join().includes(ADDRESS), '11 min after the find: the owner told the claim is still not signed (no coin or address in it)', told);
    await V.tick(); await V.tick();
    eq(late(), 1, '... once, not every round (again only after an hour)');
    mock.raw[COIN.txid] = require('./engine.js').FUND_HEX;
    await V.tick();
    ok(JSON.parse(f.p.db.prepare('SELECT txids FROM finds').get().txids).length === 1 && told.some((m) => /the claim is signed now/.test(m)), 'the node has it again: signed, sent, and the owner told so');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a stop: new finds turned away (503), one under way answered before drain() is done');
  {
    reset();
    const f = await fresh(), web = await serveIn(f.p), srv = web.srv, base = web.base, pub2 = f.p.transportPub;
    const post = (body) => web.post('/api/pool/found', body);
    mock.utxoDelay = 800;
    const s1 = await SEAL.seal('/api/pool/found', honest(f.L), pub2);
    let answered = null;
    const pending = post(s1.body).then((x) => { answered = Date.now(); return x; });
    await wait(150);
    const done1 = await f.p.finds.drain(5000), at = Date.now();
    const a1 = await pending;
    ok(done1 === true && a1[0] === 200 && answered !== null && answered <= at + 50 && (await s1.open(a1[1])).ok, 'drain() returns once the sealed answer of the find under way is sent (the finder got it)', { done1, status: a1[0], answered, at });
    const s2 = await SEAL.seal('/api/pool/solo', { key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' }, pub2);
    const x2 = await fetch(base + '/api/pool/solo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(s2.body) });
    ok(x2.status === 503 && /restarting/.test((await x2.json()).error), 'a find after the stop began: 503, send it again (no key read, nothing half written)');
    mock.utxoDelay = 0;
    srv.close(); await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('Slipstream behind a WAF (403 page) or rate-limited (429): unreachable, no fee bump on MARA blocks');
  for (const status of [403, 429]) {
    reset();
    const told = [], f = await fresh(told);
    await f.p.finds.found(honest(f.L)); await wait(300); await f.p.finds.tick();
    mock.slipPost = { status, type: 'text/html', body: '<html>blocked</html>' };
    const p2 = restart(f); await p2.finds.tick(); // a resend: refused so
    const rates = [];
    for (let i = 0; i < 3; i++) { mock.tip += 2; mock.mara.add(mock.tip); await p2.finds.tick(); rates.push(JSON.parse(p2.db.prepare('SELECT claim FROM finds').get().claim).rate); }
    ok(rates.join() === '12,12,12', status + ': three MARA blocks it never got: the rate stays 12 sat/vB (it was 18, 27, 41)', rates);
    ok(told.some((m) => /Slipstream cannot be reached \(\s*blocked\s*\)/.test(m)), '... the owner told it cannot be reached (no HTML in the text)', told);
    mock.slipPost = { status: 400, type: 'text/plain', body: 'Bad Request' };
    mock.tip += 2; mock.mara.add(mock.tip); await p2.finds.tick();
    eq(JSON.parse(p2.db.prepare('SELECT claim FROM finds').get().claim).rate, 12, '... a 400 with no JSON error (a proxy): unreachable too');
    mock.slipPost = null;
    p2.stop(), p2.db.close(); fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('Slipstream asks more than the claim can pay: told once, sent only every FOUND_RESEND_SECONDS');
  {
    reset(); mock.slipEnforce = true;
    const told = [], f = await fresh(told);
    await f.p.finds.found(honest(f.L)); await wait(300); await f.p.finds.tick();
    mock.slipRate = 3000;
    const p2 = restart(f); await p2.finds.tick(); // a resend: refused
    mock.log.length = 0;
    for (let i = 0; i < 5; i++) await p2.finds.tick();
    const claim = JSON.parse(p2.db.prepare('SELECT claim FROM finds').get().claim);
    ok(claim.rate === K.MAX_RATE && posts().length === 1, 'five rounds: signed once at the top rate (' + K.MAX_RATE + '), posted once (it was every round)', { rate: claim.rate, posts: posts().length });
    const cap = told.filter((m) => /asks 3000 sat\/vB for the claim, more than it can pay \(2000/.test(m));
    ok(cap.length === 1 && !told.some((m) => /signed again at Slipstream's minimum/.test(m)), 'the owner told once that it asks more than the claim can pay; never that it was met', told);
    p2.stop(), p2.db.close(); fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('another holder of the piece: one commitment per lease, an info notice at most hourly');
  {
    reset();
    const told = [], f = await fresh(told), db2 = f.p.db, row = db2.prepare('SELECT * FROM leases WHERE id = ?').get(f.L.lease);
    const atk = crypto.randomBytes(16).toString('hex'), cols = Object.keys(row);
    db2.prepare(`INSERT INTO leases (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => (c === 'id' ? atk : c === 'status' ? 'expired' : row[c])));
    await f.p.finds.found(honest(f.L)); await wait(300);
    const n0 = told.length, codes = [];
    for (let i = 0; i < 6; i++) codes.push((await f.p.finds.found(honest({ lease: atk, from: f.L.from, to: f.L.to }), 'net' + i))[0]);
    eq(codes.join(), '200,409,409,409,409,409', 'the first from that lease: "already found"; another salt from it: 409, a replay');
    eq(db2.prepare('SELECT COUNT(*) AS n FROM also_found').get().n, 1, '... one row');
    ok(told.length - n0 === 1 && told.levels[told.length - 1] === 'info', '... one notice, at the info level (it can\'t use up the critical ones)', told.slice(n0));
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a key for a solved puzzle on /solo: refused before any check, nothing kept or told');
  {
    reset();
    const told = [], f = await fresh(told, { solved: (n) => n === PUZZLE }), V = f.p.finds;
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER }, 'n1'))[0]);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' }, 'n1');
    ok(r[0] === 409 && /puzzle #20 is solved: its key is public, there is no prize/.test(r[1].error), 'refused: 409, "solved, no prize"', r);
    ok(codes.every((c) => c === 409), '... twelve times from one network: 409 each time, never 429 (no key was checked)', codes);
    ok(!f.p.db.prepare('SELECT 1 FROM vault').get() && !f.p.db.prepare('SELECT 1 FROM finds').get() && told.length === 0 && posts().length === 0 && !mock.log.some((x) => /utxo/.test(x.path)), '... nothing kept, recorded, told, signed, or asked of the node');
    const g = await fresh([], { solved: (n) => n !== PUZZLE });
    ok((await g.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER }))[1].find.status === 'pending', 'an open puzzle: taken as ever');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true }); fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('someone else spends one coin of a claim of two (the key leaked): signed again on the other at once');
  {
    const ADDED = fund(150000000, 0xa7);
    reset([COIN, ADDED]);
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L)); await wait(300);
    const c0 = JSON.parse(f.p.db.prepare('SELECT claim FROM finds').get().claim);
    ok(c0.coins.length === 2, 'the claim spends both coins');
    const thief = T.sweep(KEY, [ADDED], [{ address: p2wpkh(9), value: ADDED.value - 5000 }]);
    mock.txs[thief.txid] = thief.hex; mock.mine(thief.txid, null, 1); mock.log.length = 0;
    await V.tick();
    const c1 = JSON.parse(f.p.db.prepare('SELECT claim FROM finds').get().claim);
    ok(c1.coins.length === 1 && c1.coins[0].txid === COIN.txid && posts().some((x) => T.parse(x).txid === c1.txid), 'the next round: a claim on the coin left, sent', c1.coins);
    ok(c1.rate === K.MAX_RATE && outTo(V._vault.get(ADDRESS).txs[c1.txid], FINDER) === SHARE, '... at the top rate, the finder\'s share as before', c1.rate);
    const raced = () => told.filter((m) => /someone else spent 1 of the claim's 2 coins/.test(m)).length;
    eq(raced(), 1, 'the owner told');
    await V.tick();
    eq(raced(), 1, '... once');
    mock.mine(c1.txid); await V.tick();
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'claimed', 'mined and deep: claimed (the stolen coin holds nothing back)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the top rate is exact: as much as the 0.3% cap allows on a small prize');
  {
    const SMALLP = fund(50000000, 0x5c); // 0.5 BTC: 0.3% of it is 150000 sat
    reset([SMALLP]);
    const f = await fresh(), V = f.p.finds;
    r = await V.found(honest(f.L)); await wait(300);
    const id0 = r[1].find.txids[0];
    mock.mine(id0, null, 1); await V.tick(); mock.unmine(id0); await V.tick(); // a reorganisation: the top rate
    const c = JSON.parse(f.p.db.prepare('SELECT claim FROM finds').get().claim);
    ok(c.rate > 500 && c.fee <= 150000, 'after the reorganisation: ' + c.rate + ' sat/vB, the fee ' + c.fee + ' sat within the cap (the old steps stopped at 500)', c);
    let err = null;
    try { K.build({ key: KEY, utxos: [SMALLP], payout: FINDER, poolPayout: POOL, rate: c.rate + 1, share: SHARE > SMALLP.value ? Infinity : SHARE }); } catch (e) { err = e; }
    ok(err && /0.3%/.test(err.message), '... one sat/vB more would pass the cap', err && err.message);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('the prize taken by someone else before the claim was ever signed: told once why, then taken');
  {
    reset(); delete mock.raw[COIN.txid];
    const told = [], f = await fresh(told), V = f.p.finds;
    r = await V.found(honest(f.L)); await wait(300);
    f.p.db.prepare('UPDATE finds SET created = created - 11 * 60').run();
    await V.tick();
    ok(told.some((m) => /still NOT signed, 1\d min after the find: the node does not answer/.test(m)), 'still unsigned (no raw tx): the reason told by its kind', told);
    const thief = T.sweep(KEY, [COIN], [{ address: p2wpkh(9), value: COIN.value - 5000 }]);
    mock.txs[thief.txid] = thief.hex; mock.mine(thief.txid, null, 1);
    await V.tick(); await V.tick();
    eq(told.filter((m) => /spent by someone else before the claim was signed/.test(m)).length, 1, 'the prize gone: told once (not the hourly "not signed")');
    eq(f.p.db.prepare('SELECT status FROM finds').get().status, 'pending', '... pending while that spend is not deep');
    mock.tip += 6; await V.tick();
    const fr = f.p.db.prepare('SELECT * FROM finds').get();
    ok(fr.status === 'taken' && fr.spend_txid === thief.txid, 'deep: taken by that transaction (the find is over)', fr.status);
    mock.raw[COIN.txid] = require('./engine.js').FUND_HEX;
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a claim still not signed: the owner told why, by the kind of error (its code)');
  {
    const TINY = fund(200000, 0x5d); // 0.002 BTC: 0.3% is 600 sat, less than any fee at 10 sat/vB
    for (const [name, setUp, why] of [
      ['the coins not read', () => { mock.utxoDown = true; }, 'the node does not answer'],
      ['the node gives a coin amount its tx does not show', () => { mock.coins[ADDRESS] = [Object.assign({}, COIN, { value: COIN.value - 100000000 })]; }, 'a coin amount does not check'],
      ['Slipstream asks more than the most we pay', () => { mock.slipRate = 5000; }, 'the fee rate asked is above our top rate'],
      ['a prize so small the fee passes the cap', () => { mock.coins[ADDRESS] = [TINY]; }, 'the fee would pass the 0.3% cap'],
    ]) {
      reset(); setUp();
      const told = [], f = await fresh(told), V = f.p.finds;
      r = await V.found(honest(f.L)); await wait(300);
      ok(r[0] === 200 && !r[1].find.txids.length, name + ': a find, no claim signed', r);
      f.p.db.prepare('UPDATE finds SET created = created - 11 * 60').run();
      await V.tick();
      ok(told.some((m) => m.includes('still NOT signed, 11 min after the find: ' + why + '.')), name + ': told "' + why + '"', told);
      f.p.stop(), f.p.db.close();
      fs.rmSync(f.d, { recursive: true, force: true });
    }
    reset();
  }

  console.log('a stop: a body sent slowly does not hold it up; no round after it');
  {
    reset();
    const f = await fresh(), net = require('net'), { srv } = await serveIn(f.p);
    const sock = net.connect(srv.address().port, '127.0.0.1');
    await new Promise((a) => sock.once('connect', a));
    sock.write('POST /api/pool/found HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 5000\r\n\r\n{"v":');
    await wait(200);
    const t0 = Date.now(), d = await f.p.finds.drain(3000);
    ok(d === true && Date.now() - t0 < 500, 'drain(): done at once, though a body is still coming (slowloris)', Date.now() - t0);
    mock.log.length = 0; await f.p.finds.tick();
    eq(mock.log.length, 0, 'a round of the watch after the stop began: none (the database is about to close)');
    f.p.stop(); f.p.db.close();
    sock.destroy(); srv.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a find sent first, its .ots after (keep.js): the .ots kept from the same find sent again');
  {
    reset();
    const f = await fresh(), h = honest(f.L), ots = h.ots;
    delete h.ots;
    r = await f.p.finds.found(h);
    ok(r[0] === 200 && !f.p.db.prepare('SELECT ots FROM finds').get().ots, 'the find without its .ots: taken');
    r = await f.p.finds.found(Object.assign({}, h, { ots }));
    ok(r[0] === 200 && r[1].already && f.p.db.prepare('SELECT ots FROM finds').get().ots === ots && f.p.db.prepare('SELECT ots FROM vault').get().ots === ots, 'the same find again with its .ots: "already", and the .ots kept');
    r = await f.p.finds.found(Object.assign({}, h, { ots: K.b64(K.otsFile('cd'.repeat(32), [Uint8Array.from([0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 2, 1, 0x41])])) }));
    eq(f.p.db.prepare('SELECT ots FROM finds').get().ots, ots, '... never replaced by another');
    const sp = await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt: h.salt, commitment: K.commitment(KEY, FINDER, h.salt) });
    ok(sp[0] === 200, '(/solo takes a later .ots the same way: same code path)');
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a .ots after the find through found/check, sealed with the salt (a reload before the calendars answered)');
  {
    reset();
    const f = await fresh(), h = honest(f.L), ots = h.ots;
    delete h.ots;
    eq((await f.p.finds.found(h))[0], 200, 'the find sent without its .ots');
    const bad = K.b64(K.otsFile('cd'.repeat(32), [Uint8Array.from([0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 2, 1, 0x41])]));
    const otsOf = () => f.p.db.prepare('SELECT ots FROM finds').get().ots;
    let c0 = f.p.finds.check({ commitment: h.commitment, salt: h.salt }, true);
    ok(c0[0] === 200 && c0[1].recorded && !('ots' in c0[1]), 'a sealed check with the salt, no .ots yet: as before, no `ots`', c0[1]);
    const before = JSON.stringify(c0[1]);
    c0 = f.p.finds.check({ commitment: h.commitment, ots });
    ok(c0[0] === 200 && c0[1].hidden === true && Object.keys(c0[1]).length === 1 && !otsOf(), 'in the clear with a .ots: { hidden: true } as ever, the .ots not taken');
    c0 = f.p.finds.check({ commitment: h.commitment, salt: 'ee'.repeat(32), ots }, true);
    ok(JSON.stringify(c0[1]) === '{"recorded":false}' && !otsOf(), 'sealed with a wrong salt and a .ots: { recorded: false }, the .ots not taken');
    c0 = f.p.finds.check({ commitment: h.commitment, salt: h.salt, ots: bad }, true);
    ok(c0[0] === 200 && JSON.stringify(c0[1]) === before && !otsOf(), 'a .ots for another digest: dropped without a word, the answer as before');
    // over HTTP, sealed as keep.js sends it: a body over 4 KB with a large .ots
    const { srv, post } = await serveIn(f.p), pub2 = f.p.transportPub;
    const url = (i) => Array.from(new TextEncoder().encode('https://cal' + String(i).padStart(2, '0') + '.example/'));
    const big = K.b64(K.otsFile(h.commitment, Array.from({ length: 30 }, (_, i) => Uint8Array.from([0xf0, 100].concat(Array(100).fill(i), [0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 23, 22], url(i))))));
    const ck = await post('/api/pool/found/check', (await SEAL.seal('/api/pool/found/check', { commitment: h.commitment, salt: h.salt, ots: big }, pub2)).body);
    ok(ck[0] === 200 && ck[1].recorded && ck[1].ots === true && otsOf() === big && f.p.db.prepare('SELECT ots FROM vault').get().ots === big, 'sealed with the salt and its .ots (' + big.length + ' base64 characters): kept for the find and its vault row, `ots: true`', ck[1]);
    c0 = f.p.finds.check({ commitment: h.commitment, salt: h.salt, ots }, true);
    ok(c0[1].ots === true && otsOf() === big, 'a second .ots: the first one stays');
    eq((await post('/api/pool/found/check', { commitment: h.commitment, ots }))[1].hidden, true, 'in the clear: still { hidden: true }, nothing said of the .ots');
    srv.close();
    // a kept key (/play without an address): the .ots for its vault row, and its find takes it once the address comes
    reset();
    const g = await fresh(), salt = '79'.repeat(32), c = K.commitment(KEY, '', salt);
    const stamp = K.b64(K.otsFile(c, [Uint8Array.from([0xf0, 4, 1, 2, 3, 4, 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 21, 20].concat(Array.from(new TextEncoder().encode('https://cal.example/'))))]));
    eq((await g.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c }))[1].find.status, 'kept', 'a kept key, sent without its .ots');
    c0 = g.p.finds.check({ commitment: c, salt, ots: stamp }, true);
    ok(c0[1].status === 'kept' && c0[1].ots === true && g.p.db.prepare('SELECT ots FROM vault').get().ots === stamp, 'its .ots through check: kept on the vault row, the answer still kept, `ots: true`', c0[1]);
    await g.p.finds.giveAddress({ commitment: c, salt, payout: FINDER }, 'k9');
    await wait(300);
    eq(g.p.db.prepare('SELECT ots FROM finds').get().ots, stamp, '... the address given in time: its find has the .ots');
    fs.rmSync(f.d, { recursive: true, force: true }); fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('/solo: a genuine key with a commitment that does not match: 422, the key kept all the same');
  {
    reset();
    const told = [], f = await fresh(told);
    r = await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt: '7e'.repeat(32), commitment: 'ab'.repeat(32) });
    eq(r[0], 422, '422');
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v && v.source === 'badcommit' && f.p.finds._vault.get(v.address).key === '0x' + KEY.toString(16), '... the key in the vault (it was lost)', v);
    ok(told.some((m) => /a key is in the vault \(a \/play or lucky key came with a commitment that does not match/.test(m)), '... the owner told', told);
    ok(!f.p.db.prepare('SELECT 1 FROM finds').get() && posts().length === 0, '... no find, nothing sent');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a held key: one empty coin list does not mark its prize spent');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play' });
    await V.tick();
    const st = () => f.p.db.prepare('SELECT status, empties FROM vault').get();
    mock.coins[ADDRESS] = []; await V.tick();
    ok(st().status === 'held', 'one empty read (a node\'s hiccup): still held', st());
    mock.coins[ADDRESS] = [COIN]; await V.tick();
    eq(st().empties, 0, 'the coin back: the count at 0');
    // the node lists no coin, but the coin seen before is unspent by its own outspend: never spent
    mock.coins[ADDRESS] = [];
    for (let i = 0; i < 7; i++) await V.tick();
    ok(st().status === 'held' && !st().empties, 'seven empty reads, the coin seen unspent (outspend): still held, nothing counted (it was spent at the fifth)', st());
    // a spend of it in the mempool: the empty reads count
    mock.pending[COIN.txid + ':' + COIN.vout] = 'ef'.repeat(32);
    for (let i = 0; i < 4; i++) await V.tick();
    eq(st().status, 'held', 'its spend in the mempool, four empty reads in a row: still held');
    await V.tick();
    ok(st().status === 'spent' && told.filter((m) => /prize of a key held in the vault \(play\) is spent \(the node has listed no coin 5 times/.test(m)).length === 1, 'the fifth: spent, the owner told once', told);
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds;
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    await V.tick();
    const thief = T.sweep(KEY, [COIN], [{ address: p2wpkh(9), value: COIN.value - 5000 }]);
    mock.txs[thief.txid] = thief.hex; mock.mine(thief.txid, null, 1);
    await V.tick();
    ok(f.p.db.prepare('SELECT status FROM vault').get().status === 'spent' && told.some((m) => /held in the vault \(lucky\) is spent\. /.test(m)), 'a coin seen before, now spent in a block: spent at once, told');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a /play key with a payout address taken while the node could not be read: the finder\'s find, not the pool\'s');
  {
    reset(); mock.utxoDown = true;
    const told = [], f = await fresh(told), V = f.p.finds, salt = '3c'.repeat(32), c = K.commitment(KEY, FINDER, salt);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: c });
    ok(r[0] === 503 && f.p.db.prepare('SELECT payout FROM vault').get().payout === FINDER, 'the node down: 503, the key kept with the finder\'s payout address');
    mock.utxoDown = false;
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run(); // even after LUCKY_HOURS
    await V.tick(); await wait(300);
    const fr = f.p.db.prepare('SELECT * FROM finds').get();
    ok(fr && fr.payout === FINDER && fr.commitment === c && !fr.swept, 'the next round: a find for the finder\'s address, with the finder\'s own commitment (it was the pool\'s own sweep)', fr);
    const hex = posts()[0];
    ok(hex && outTo(hex, FINDER) === SHARE, '... its claim pays the finder\'s share');
    const again = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: c });
    ok(again[0] === 200 && again[1].already && again[1].find.commitment === c, 'the finder\'s page sends it again: "already", the same find');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('/solo for a puzzle whose address is not read yet: 503, a key that opens it kept in the vault first');
  {
    reset();
    let unread = true;
    const told = [], f = await fresh(told, { unread: (n) => unread && n === PUZZLE }), V = f.p.finds, salt = '3d'.repeat(32), c = K.commitment(KEY, FINDER, salt);
    r = await V.solo({ key: '0xd2c56', puzzle: PUZZLE, source: 'play', payout: FINDER });
    ok(r[0] === 422 && !f.p.db.prepare('SELECT 1 FROM vault').get(), 'a key that does not open the address: 422, nothing kept', r);
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: c });
    ok(r[0] === 503 && /not read from the node yet/.test(r[1].error), '/play with a payout address: 503, send it again', r);
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v && v.payout === FINDER && V._vault.get(v.address).key === '0x' + KEY.toString(16), '... the key kept in the vault before the answer, with the finder\'s payout address', v);
    ok(told.length === 1 && told.levels[0] === 'info', '... the owner told, as info while the address is not read (the public keys of the solved puzzles would come the same way)', told);
    unread = false;
    await V.tick(); await wait(300);
    const fr = f.p.db.prepare('SELECT * FROM finds').get();
    ok(fr && fr.payout === FINDER && fr.commitment === c && !fr.swept, 'the address read, the next round: the finder\'s find, with its own commitment', fr);
    ok(told.slice(1).some((m, i) => /a \/play find/.test(m) && told.levels[i + 1] === 'critical'), '... and the owner told of it (critical)', told);
    fs.rmSync(f.d, { recursive: true, force: true });
    // the lucky key without an address while unread: info; once read, its puzzle open: critical (the key waits
    // on the owner); a key of a puzzle that turns out solved: nothing more, and its empty address at the info level
    for (const isSolved of [false, true]) {
      reset(isSolved ? [] : [COIN]);
      let un = true;
      const t2 = [], h = await fresh(t2, { unread: (n) => un && n === PUZZLE, solved: (n) => isSolved && !un && n === PUZZLE });
      r = await h.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
      ok(r[0] === 503 && t2.length === 1 && t2.levels[0] === 'info' && /a key is in the vault/.test(t2[0]), (isSolved ? 'a solved puzzle' : 'an open puzzle') + '\'s lucky key while unread: 503, kept, told as info', { r, t2, levels: t2.levels });
      await h.p.finds.tick(); await wait(100);
      eq(t2.length, 1, '... a round while still unread: nothing more');
      un = false;
      for (let i = 0; i < 6; i++) { await h.p.finds.tick(); await wait(50); }
      if (!isSolved) ok(t2.length === 2 && t2.levels[1] === 'critical' && /a key is in the vault/.test(t2[1]), '... the address read, the puzzle open: told again, critical (once)', { t2, levels: t2.levels });
      else ok(t2.slice(1).every((m, i) => t2.levels[i + 1] === 'info') && !t2.slice(1).some((m) => /a key is in the vault \(/.test(m)), '... the address read, the puzzle solved: no critical notice (its empty address: info)', { t2, levels: t2.levels });
      fs.rmSync(h.d, { recursive: true, force: true });
    }
    // the address of a solved puzzle unread for more than EMPTY_READS rounds (a slow first round, a node that
    // fails on it): its empty reads are not counted while unread, so the key is not spent (told as critical) before
    // its puzzle is known
    {
      reset([]);
      let un = true;
      const t2 = [], h = await fresh(t2, { unread: (n) => un && n === PUZZLE, solved: (n) => !un && n === PUZZLE });
      await h.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
      for (let i = 0; i < 6; i++) { await h.p.finds.tick(); await wait(50); }
      const v6 = h.p.db.prepare('SELECT status, empties FROM vault').get();
      ok(v6.status === 'held' && !v6.empties && t2.length === 1, 'a solved puzzle\'s lucky key, 6 rounds unread with no coin: still held, no empty read counted, nothing more told', { v6, t2, levels: t2.levels });
      un = false;
      for (let i = 0; i < 7; i++) { await h.p.finds.tick(); await wait(50); }
      const v = h.p.db.prepare('SELECT status FROM vault').get();
      ok(v.status === 'spent' && !t2.levels.includes('critical'), '... the address read, the puzzle solved: its empty address spent, no critical notice', { v, t2, levels: t2.levels });
      fs.rmSync(h.d, { recursive: true, force: true });
    }
    reset();
    const g = await fresh([], { unread: (n) => n === PUZZLE });
    r = await g.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    const w = g.p.db.prepare('SELECT * FROM vault').get();
    ok(r[0] === 503 && w && w.source === 'lucky' && g.p.finds._vault.get(w.address).key === '0x' + KEY.toString(16), 'the lucky key without an address: 503, kept in the vault', w);
    fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('/proof: every kind of find checks with what is published (pool, play, lucky, kept then its address, owed, swept)');
  {
    // what /proof's Verify and its committed data use (proof.js): the key opens the address; sha256 of the committed
    // data (key ‖ commit_payout ‖ salt) is the commitment, made over the payout (or over none: a kept key whose
    // address came later); the .ots stamps it; the receipt is about it and holds; the claim is the spend, signed with
    // the key. And the finder's own view (found/check, the card and .bbfind on /send): its receipt fits the find
    const verify = (f) => {
      const key = BigInt(f.key), cp = K.commitPayout(f), b = f.receipt && f.receipt.body, tx = f.claim_hex && T.parse(f.claim_hex);
      const bad = [];
      if (S.hash160ToAddress(S.hash160OfKey(key)) !== ADDRESS) bad.push('key');
      if (K.commitment(key, cp, f.salt) !== f.commitment || S.toHex(S.sha256(K.preimage(key, cp, f.salt))) !== f.commitment) bad.push('commitment');
      if (cp !== f.payout && !(cp === '' && f.source !== 'pool')) bad.push('committed payout');
      if (f.ots && K.otsRead(K.unb64(f.ots)).digest !== f.commitment) bad.push('ots');
      if (!b || !K.receiptVerify(f.receipt) || b.commitment !== f.commitment || b.payout !== f.payout || b.puzzle !== f.puzzle) bad.push('receipt');
      try { if (!tx || tx.txid !== f.spend.txid) throw new Error(); T.verifySweep(tx, S.mulG(key)); } catch (_) { bad.push('claim'); }
      return bad;
    };
    const stamp = (c) => K.b64(K.otsFile(c, [Uint8Array.from([0xf0, 4, 1, 2, 3, 4, 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 21, 20].concat(Array.from(new TextEncoder().encode('https://cal.example/'))))]));
    // mined and deep: published
    const publish = async (V) => { await wait(300); for (const x of posts()) mock.mine(T.parse(x).txid); await V.tick(); await V.tick(); return V.list().finds[0]; };
    const key = '0x' + KEY.toString(16);
    const kinds = [
      ['pool', async (f) => { const h = honest(f.L); await f.p.finds.found(h); return { c: h.commitment, salt: h.salt, payout: FINDER }; }],
      ['play with an address', async (f) => { const salt = '71'.repeat(32), c = K.commitment(KEY, FINDER, salt); await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: c, ots: stamp(c) }); return { c, salt, payout: FINDER }; }],
      ['lucky with an address', async (f) => { const salt = '72'.repeat(32), c = K.commitment(KEY, FINDER, salt); await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'lucky', payout: FINDER, salt, commitment: c, ots: stamp(c) }); return { c, salt, payout: FINDER }; }],
      ['kept, its address given in time', async (f) => { const salt = '73'.repeat(32), c = K.commitment(KEY, '', salt); await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'play', salt, commitment: c, ots: stamp(c) }); await f.p.finds.giveAddress({ commitment: c, salt, payout: FINDER }, 'k1'); return { c, salt, given: FINDER }; }],
      ['owed (the address after the sweep)', async (f) => { const salt = '74'.repeat(32), c = K.commitment(KEY, '', salt); await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'lucky', salt, commitment: c, ots: stamp(c) }); f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run(); await f.p.finds.tick(); await wait(300); await f.p.finds.giveAddress({ commitment: c, salt, payout: FINDER }, 'k2'); return { c, salt, given: FINDER, pools: true }; }],
      ['swept (no address ever)', async (f) => { const salt = '75'.repeat(32), c = K.commitment(KEY, '', salt); await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'play', salt, commitment: c }); f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run(); await f.p.finds.tick(); return { c, salt, pools: true }; }],
    ];
    for (const [kind, make] of kinds) {
      reset();
      const f = await fresh(), V = f.p.finds, x = await make(f), pub = await publish(V);
      const bad = pub && pub.key ? verify(pub) : ['not published'];
      ok(!bad.length && (x.pools ? pub.payout === POOL : pub.commitment === x.c), kind + ': published, and every check of /proof passes' + (x.pools ? ' (the pool\'s own sweep)' : '') + (bad.length ? ': ' + bad.join(', ') + ' fail' : ''), pub);
      if (kind.startsWith('kept')) {
        ok(pub.commit_payout === '' && pub.payout === FINDER, '... its commitment over no address (commit_payout \'\'), the payout the one given after', pub);
        const html = require('../web/render.js').proof(V.list().finds).html.finds;
        ok(/key ‖ salt \(the key was found with no payout address/.test(html) && /no payout address and salt/.test(html), '... /proof says its committed data has no payout address');
      } else eq(pub.commit_payout, pub.payout, '... its commitment over its payout (commit_payout)');
      // the finder's own view, as the card and /send check it (claimkit receiptFits; keep.js takes the key by it)
      const ck = V.check({ commitment: x.c, salt: x.salt }, true)[1], fit = K.receiptFits(ck.receipt, { commitment: x.c, payout: x.payout || null, given: x.given, puzzle: PUZZLE });
      ok(fit.ok && (!ck.published || K.commitment(BigInt(ck.published.key), x.payout || '', ck.published.salt) === x.c), '... found/check: its receipt fits the find as the finder kept it' + (ck.published ? ', and the key it publishes checks with the kept commitment' : ''), ck);
      fs.rmSync(f.d, { recursive: true, force: true });
    }
    // an older database: the column added, a kept key's find (its address given in time) marked over no address
    reset();
    const f = await fresh(), salt = '76'.repeat(32), c = K.commitment(KEY, '', salt);
    await f.p.finds.solo({ key, puzzle: PUZZLE, source: 'play', salt, commitment: c });
    await f.p.finds.giveAddress({ commitment: c, salt, payout: FINDER }, 'k3');
    await wait(300);
    f.p.db.exec('ALTER TABLE finds DROP COLUMN committed');
    const V2 = restart(f).finds, pub = await publish(V2);
    ok(pub && pub.commit_payout === '' && !verify(pub).length, 'a database from before commit_payout: the kept key\'s find over no address, and it checks', pub);
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a puzzle\'s own address as the payout: refused on /solo (the key kept) and /found/address');
  {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds, other = PZ.address(PUZZLE + 1), salt = '81'.repeat(32);
    for (const pay of [other, ADDRESS]) {
      r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: pay, salt, commitment: K.commitment(KEY, pay, salt) });
      ok(r[0] === 422 && /puzzle address/.test(r[1].error), '/play with ' + (pay === ADDRESS ? 'its own puzzle\'s' : 'another puzzle\'s') + ' address as the payout: 422, it says why', r);
    }
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(v && v.source === 'badpayout' && v.payout === null && f.p.finds._vault.get(v.address).key === '0x' + KEY.toString(16), '... the genuine key kept in the vault all the same', v);
    ok(told.some((m) => /puzzle's own address as its payout/.test(m)), '... the owner told', told);
    ok(!f.p.db.prepare('SELECT 1 FROM finds').get() && posts().length === 0, '... no find, nothing sent');
    fs.rmSync(f.d, { recursive: true, force: true });
    reset();
    const g = await fresh(), W = g.p.finds, s2 = '82'.repeat(32), c = K.commitment(KEY, '', s2);
    eq((await W.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt: s2, commitment: c }))[1].find.status, 'kept', 'a lucky key kept without an address');
    r = await W.giveAddress({ commitment: c, salt: s2, payout: other }, 'pz1');
    ok(r[0] === 422 && /puzzle address/.test(r[1].error), '/found/address with another puzzle\'s address: 422', r);
    eq((await W.giveAddress({ commitment: c, salt: s2, payout: ADDRESS }, 'pz1'))[0], 422, '... with its own puzzle\'s address: 422');
    ok(!g.p.db.prepare('SELECT 1 FROM finds').get(), '... no find');
    r = await W.giveAddress({ commitment: c, salt: s2, payout: FINDER }, 'pz1');
    ok(r[0] === 200 && r[1].find.status === 'pending' && r[1].find.payout === FINDER, '... the finder\'s own address after it: the find', r[1]);
    await wait(300);
    fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('a kept key\'s .ots sent with the find again (keep.js otsInFind): kept for its vault row, its find has it');
  {
    reset();
    const f = await fresh(), V = f.p.finds, salt = '83'.repeat(32), c = K.commitment(KEY, '', salt);
    const stamp = K.b64(K.otsFile(c, [Uint8Array.from([0xf0, 4, 1, 2, 3, 4, 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 21, 20].concat(Array.from(new TextEncoder().encode('https://cal.example/'))))]));
    const body = { key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c };
    eq((await V.solo(body))[1].find.status, 'kept', 'a /play key kept without an address, sent without its .ots');
    r = await V.solo(Object.assign({}, body, { ots: stamp }));
    ok(r[0] === 200 && r[1].already && f.p.db.prepare('SELECT ots FROM vault').get().ots === stamp, 'the same find again with its .ots: "already", the .ots kept on the vault row', f.p.db.prepare('SELECT ots FROM vault').get());
    r = await V.solo(Object.assign({}, body, { ots: K.b64(K.otsFile('cd'.repeat(32), [Uint8Array.from([0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, 2, 1, 0x41])])) }));
    eq(f.p.db.prepare('SELECT ots FROM vault').get().ots, stamp, '... never replaced by another');
    await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'ot1');
    await wait(300);
    eq(f.p.db.prepare('SELECT ots FROM finds').get().ots, stamp, '... the address given in time: its find has the .ots');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a /play or lucky key whose address has a held row of another kind (badcommit, pruned): the row is its own');
  for (const first of ['badcommit', 'pruned']) {
    reset();
    const told = [], f = await fresh(told), V = f.p.finds, salt = '84'.repeat(32), c = K.commitment(KEY, '', salt);
    if (first === 'badcommit') await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt: '7f'.repeat(32), commitment: 'ab'.repeat(32) });
    else await V.found({ lease: 'ff'.repeat(16), key: '0x' + KEY.toString(16), payout: FINDER });
    eq(f.p.db.prepare('SELECT source FROM vault').get().source, first, 'the key held first as ' + first);
    f.p.db.prepare('UPDATE vault SET created = created - 30 * 3600').run(); // long before
    r = await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt, commitment: c });
    const v = f.p.db.prepare('SELECT * FROM vault').get();
    ok(r[0] === 200 && r[1].find.status === 'kept' && r[1].find.deadline > now0() + 23 * 3600, 'then a lucky key without an address: kept, its deadline from now', r[1]);
    ok(v.kept === c && v.source === 'lucky' && v.payout === null, '... the row is the lucky key\'s (kept, source, no payout)', v);
    ok(told.some((m) => /came again/.test(m)), '... the owner told');
    ok(V.check({ commitment: c, salt }, true)[1].status === 'kept', '... found/check: kept (it was "not recorded")');
    r = await V.giveAddress({ commitment: c, salt, payout: FINDER }, 'tk1');
    ok(r[0] === 200 && r[1].find.status === 'pending' && r[1].find.payout === FINDER, '... /found/address in time: the find (it was 404)', r);
    await wait(300);
    fs.rmSync(f.d, { recursive: true, force: true });
  }
  {
    // a pool find's own held row (on its way to its find) is never taken over
    reset();
    const f = await fresh(), V = f.p.finds, salt = '85'.repeat(32), c = K.commitment(KEY, '', salt);
    f.p.finds._vault.put(ADDRESS, { key: '0x' + KEY.toString(16), txs: {} });
    f.p.db.prepare("INSERT INTO vault (address, puzzle, source, created, status, told) VALUES (?, ?, 'pool', ?, 'held', 1)").run(ADDRESS, PUZZLE, now0());
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c });
    eq(f.p.db.prepare('SELECT source FROM vault').get().source, 'pool', 'a held pool row: left as it is');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('after the claim is mined, coins under MIN_COIN worth their input\'s fee are swept too, before the key is published');
  {
    reset();
    const f = await fresh();
    r = await f.p.finds.found(honest(f.L));
    const claimId = r[1].find.txids[0];
    await wait(300);
    const knocks = [1, 2, 3, 4, 5].map((i) => fund(99000, 0xe0 + i)), dust = fund(1000, 0xef);
    mock.coins[ADDRESS] = [COIN].concat(knocks, [dust]); mock.log.length = 0;
    mock.mine(claimId);
    await f.p.finds.tick();
    const sw = posts().map((x) => T.parse(x)).find((t) => t.ins.some((i) => knocks.some((k) => k.txid === i.txid)));
    ok(!!sw && knocks.every((k) => sw.ins.some((i) => i.txid === k.txid)) && !sw.ins.some((i) => i.txid === dust.txid) && outTo(sw.hex || posts().find((x) => T.parse(x).txid === sw.txid), POOL) > 0,
      'the five knocks of 99,000 sat swept to the pool (the 1,000 sat dust, worth less than its input\'s fee at 12 sat/vB, left)', sw && sw.ins.length);
    eq(f.p.db.prepare('SELECT key FROM finds').get().key, null, '... the key not published while that sweep is not mined');
    if (sw) mock.mine(sw.txid);
    await f.p.finds.tick();
    ok(!!f.p.db.prepare('SELECT key FROM finds').get().key, '... mined and deep: published (the dust does not hold it back)');
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('a swept find (the pool\'s own sweep): no finder\'s satoshis in its receipt or on /proof');
  {
    reset();
    const f = await fresh(), V = f.p.finds, salt = '86'.repeat(32), c = K.commitment(KEY, '', salt);
    await V.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', salt, commitment: c });
    f.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    await V.tick(); await wait(300);
    const row = f.p.db.prepare('SELECT * FROM finds').get(), rc = JSON.parse(row.receipt);
    ok(row.swept === 1 && row.finder_sats === 0 && rc.body.finder_sats === 0 && K.receiptVerify(rc), 'finder_sats 0 in the row and the receipt (it was the whole prize)', { sats: row.finder_sats, rc: rc.body.finder_sats });
    mock.mine(JSON.parse(row.txids)[0]); await V.tick();
    const pub = V.list().finds[0];
    ok(pub && pub.finder_sats === 0 && pub.status === 'claimed', '/api/pool/finds (/proof): finder_sats 0', pub && pub.finder_sats);
    // /proof (render.js, the page and api/pages.js alike): no "To the finder 0 BTC" to the pool's address
    const R = require('../web/render.js'), html = R.proof(V.list().finds).html.finds;
    ok(pub.swept === true && R.swept(pub) && /To the finder<\/div><div class="mono">none: no finder, the prize went to the pool/.test(html) && /Payout address \(the pool’s\)/.test(html) && !/accent-text">0 BTC/.test(html),
      '/proof says it: swept, no finder, the prize the pool\'s (it said nothing of the finder, and the pool\'s address as the payout)', html.slice(0, 900));
    ok(!R.swept({ source: 'pool', finder_sats: 0 }) && !R.swept({ source: 'play', finder_sats: SHARE, swept: false }) && R.swept({ source: 'lucky', status: 'pending', swept: true }), '... a pool find or a /play find with a share is not swept; a pending sweep is by the server\'s word');
    fs.rmSync(f.d, { recursive: true, force: true });
    // the claim signed later by the watch (the coins could not be read at first): 0 as well
    reset();
    const g = await fresh(), W = g.p.finds, s2 = '87'.repeat(32), c2 = K.commitment(KEY, '', s2);
    await W.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky', salt: s2, commitment: c2 });
    g.p.db.prepare('UPDATE vault SET created = created - 25 * 3600').run();
    // the sweep's find made, its claim not signed (no raw tx for the coin yet), then signed by the watch
    const raw = mock.raw[COIN.txid]; delete mock.raw[COIN.txid];
    await W.tick(); mock.raw[COIN.txid] = raw;
    ok(!g.p.db.prepare('SELECT claim FROM finds').get().claim, '(the claim not signed at first)');
    await W.tick(); await wait(300);
    const r2 = g.p.db.prepare('SELECT * FROM finds').get();
    ok(!!r2.claim && r2.finder_sats === 0, '... signed by the watch: finder_sats 0 (it was the claim\'s whole output)', r2.finder_sats);
    fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('a first start, the puzzle addresses not read yet: /solo and a dropped lease\'s key are 503, sent again');
  {
    reset();
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-finds-'));
    const p0 = make(d, [], { address: () => undefined }), V0 = p0.finds;
    r = await V0.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER });
    ok(r[0] === 503 && /not read yet/.test(r[1].error), '/solo: 503 (it was 400: keep.js took it as a refusal for good)', r);
    eq((await V0.solo({ key: '0x' + KEY.toString(16), puzzle: 161, source: 'play' }))[0], 400, '... a puzzle past 160: 400 as before');
    r = await V0.found({ lease: 'ee'.repeat(16), key: '0x' + KEY.toString(16), payout: FINDER });
    ok(r[0] === 503, 'a dropped lease\'s key: 503 (it was 404)', r);
    p0.stop(), p0.db.close();
    fs.rmSync(d, { recursive: true, force: true });
  }

  console.log('the vault: a file that does not open falls back on its .prev');
  {
    const vd = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-vault-'));
    const VV = require('../api/vault.js').createVault(vd, Buffer.from(VAULT_KEY, 'hex'));
    VV.put(ADDRESS, { key: '0x1', salt: 'a' });
    VV.put(ADDRESS, { key: '0x1', salt: 'b' });
    const err0 = console.error, said = [];
    console.error = (...a) => said.push(a.join(' '));
    let got;
    try {
      fs.writeFileSync(path.join(vd, ADDRESS + '.key'), '{"v":1,"iv":"AAAA","tag":"AAAA","data":"AAAA"}');
      try { got = VV.get(ADDRESS); } catch (e) { got = e.message; }
    } finally { console.error = err0; }
    ok(got && got.key === '0x1' && got.salt === 'a', 'the main file damaged: read from its .prev (the write before)', got);
    ok(said.some((x) => /\.prev/.test(x)), '... said loudly', said);
    VV.put(ADDRESS, Object.assign(got, { salt: 'c' }));
    eq(VV.get(ADDRESS).salt, 'c', '... the next put writes it whole again');
    eq(JSON.parse(JSON.stringify(require('../api/vault.js').createVault(vd, Buffer.from(VAULT_KEY, 'hex')).get(ADDRESS))).salt, 'c', '... and a restart reads it');
    // the .prev is still the good one before (a damaged file never replaces it)
    fs.rmSync(path.join(vd, ADDRESS + '.key'));
    eq(VV.get(ADDRESS).salt, 'a', 'the main file gone: its .prev (never replaced by the damaged one)');
    fs.rmSync(vd, { recursive: true, force: true });
  }

  console.log('a find\'s vault file read from its .prev: the owner told once (critical), the claim it lacks signed again and sent, the find\'s own salt published');
  {
    reset();
    const told = [], f = await fresh(told), h = honest(f.L);
    r = await f.p.finds.found(h);
    eq(r[0], 200, 'a find, its claim signed and sent');
    await wait(300);
    const claimId = r[1].find.txids[0], vf = path.join(f.d, 'vault', ADDRESS + '.key');
    const prev = f.p.finds._vault.get(ADDRESS);
    ok(fs.existsSync(vf + '.prev'), 'the vault file and its .prev (the write before the claim)');
    // the file damaged (a disk fault): only its .prev opens, without the claim's hex and the top-level salt
    fs.writeFileSync(vf, '{"v":1,"iv":"AAAA","tag":"AAAA","data":"AAAA"}');
    const p2 = restart(f);
    const sec = p2.finds._vault.get(ADDRESS);
    ok(sec && sec.key === prev.key && !(sec.txs || {})[claimId] && !sec.salt && sec.find && sec.find.salt === h.salt, 'read from the .prev: the key and the find, not the claim nor the salt createFind wrote after', sec && Object.keys(sec));
    p2.finds._vault.get(ADDRESS);
    const prevTold = told.filter((m) => /\.prev/.test(m));
    ok(prevTold.length === 1 && told.levels[told.indexOf(prevTold[0])] === 'critical' && !prevTold[0].includes(ADDRESS), 'the owner told at once, critical, once (it was only the log), no address in it', told);
    mock.log.length = 0;
    await p2.finds.tick(); await wait(300);
    ok(posts().some((x) => T.parse(x).txid === claimId), 'the watch: the claim signed again (the same transaction) and sent (sendAll sent nothing: its hex was not in the file)', posts().map((x) => T.parse(x).txid));
    ok(!!(p2.finds._vault.get(ADDRESS).txs || {})[claimId], '... and kept in the vault again');
    ok(told.some((m) => /not in its vault file/.test(m)), '... the owner told', told);
    mock.mine(claimId); await p2.finds.tick();
    const fr = p2.db.prepare('SELECT status, key, salt FROM finds').get();
    ok(fr.status === 'claimed' && fr.key === '0x' + KEY.toString(16) && fr.salt === h.salt && K.commitment(BigInt(fr.key), FINDER, fr.salt) === h.commitment, 'mined and deep: published with the find\'s own salt (it was null: no top-level salt in the .prev)', fr);
    p2.stop(), p2.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
  }

  console.log('on start: a vault file without its row (a stop between them) gets one; its find resumed, any other key held and told');
  {
    reset();
    const told = [], f = await fresh(told), salt = '88'.repeat(32), c = K.commitment(KEY, FINDER, salt);
    f.p.finds._vault.put(ADDRESS, { key: '0x' + KEY.toString(16), txs: {}, find: { commitment: c, salt, payout: FINDER, source: 'play', lease: null, piece: null, ots: null } });
    eq(f.p.db.prepare('SELECT COUNT(*) AS n FROM vault').get().n, 0, 'a vault file with a find in it, no row');
    const p2 = restart(f);
    await p2.finds.tick(); await wait(300);
    const fr = p2.db.prepare('SELECT * FROM finds').get();
    ok(fr && fr.commitment === c && fr.payout === FINDER && fr.status === 'pending', 'on start: its row made and the find resumed (it was never looked at)', fr);
    ok(posts().length >= 1, '... its claim sent');
    p2.stop(), p2.db.close();
    fs.rmSync(f.d, { recursive: true, force: true });
    reset();
    const t2 = [], g = await fresh(t2);
    g.p.finds._vault.put(ADDRESS, { key: '0x' + KEY.toString(16), txs: {} });
    const q2 = restart(g);
    await q2.finds.tick();
    const v = q2.db.prepare('SELECT * FROM vault').get();
    ok(v && v.status === 'held' && v.source === 'unknown' && v.puzzle === PUZZLE, 'a file with only a key: a held row (unknown)', v);
    ok(g.told.some((m) => /written into the vault just before a stop/.test(m)), '... the owner told', g.told);
    ok(!q2.db.prepare('SELECT 1 FROM finds').get(), '... no find made for it');
    q2.stop(), q2.db.close();
    fs.rmSync(g.d, { recursive: true, force: true });
  }

  console.log('HTTP: GET /api/pool/finds/<commitment>.ots and a too large body');
  {
    const { srv, base } = await serveIn(pool);
    const ots = new Uint8Array(await (await fetch(base + '/api/pool/finds/' + H.commitment + '.ots')).arrayBuffer());
    eq(K.otsRead(ots).digest, H.commitment, 'the .ots file downloads and stamps the commitment');
    const big = await fetch(base + '/api/pool/found', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(200000) }) }).then((x) => x.status).catch(() => 'closed');
    ok(big === 400 || big === 'closed', 'a body over 96 KB (a find is a few KB, sealed) is refused', big);
    srv.close();
  }

  console.log('the work part: a find pays the top searchers of its puzzle by keys, fixed when the find is written');
  {
    // #20's work part is 0 (1 BTC, all the finder's): a kit with 3 BTC of work for these
    const KX = Object.assign({}, K, { workSats: () => 300000000 });
    const A2 = p2wpkh(7), A4 = p2wpkh(9);
    for (const source of ['pool', 'play']) {
      reset();
      const f = await fresh([], { kit: KX }), db2 = f.p.db;
      const ins = db2.prepare('INSERT OR REPLACE INTO puzzle_players (puzzle, addr, chunks, keys) VALUES (?, ?, ?, ?)');
      ins.run(PUZZLE, A2, 3, 3 * 65536); ins.run(PUZZLE, FINDER, 1, 65536); ins.run(PUZZLE + 1, A4, 100, 1e12);
      if (source === 'pool') r = await f.p.finds.found(honest(f.L));
      else { const salt = '6b'.repeat(32); r = await f.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'play', payout: FINDER, salt, commitment: K.commitment(KEY, FINDER, salt) }); }
      ok(r[0] === 200 && r[1].find && r[1].find.status === 'pending', source + ': a find', r[1]);
      const sh = JSON.parse(db2.prepare('SELECT shares FROM finds').get().shares);
      // the pool find's own piece (65536 keys, 'found', never credited) counts for the finder: 2 pieces to A2's 3
      const want = source === 'pool' ? [[A2, 180000000], [FINDER, 120000000]] : [[A2, 225000000], [FINDER, 75000000]];
      ok(JSON.stringify(sh.map((x) => [x.addr, x.sats])) === JSON.stringify(want), '... shares fixed in the row by this puzzle\'s keys (another puzzle\'s searcher not in them' + (source === 'pool' ? ', the find\'s own piece counted' : '') + ')', sh);
      await wait(300);
      const hex = posts()[0], t = hex && T.parse(hex), fee = t ? COIN.value - t.outs.reduce((a, x) => a + x.value, 0) : 0;
      ok(t && t.outs.length === 3 && outTo(hex, FINDER) === 100000000 + want[1][1] && outTo(hex, A2) === want[0][1] && outTo(hex, POOL) === COIN.value - 100000000 - 300000000 - fee,
        '... one claim: the finder 1 BTC + its share in one output, the other searcher its share, the pool the rest less the fee', t && t.outs);
      eq((r[1].receipt || r[1].find.receipt).body.finder_sats, 100000000 + want[1][1], '... the receipt names the finder\'s output (bonus + its share)');
      // more work after the find (the pool goes on until the claim is mined): the claim signed again keeps the shares
      ins.run(PUZZLE, A4, 50, 1e9);
      const row = db2.prepare('SELECT * FROM finds').get();
      eq(row.shares, JSON.stringify(sh), '... later credit changes no share of the find');
      f.p.stop(); await wait(50);
      fs.rmSync(f.d, { recursive: true, force: true });
    }
  }

  console.log('the work part: a failed read writes no find (never all of it to the finder); a lucky key\'s shares fixed when it came');
  {
    reset();
    const told = [], KB = Object.assign({}, K, { workSats: () => { throw new Error('disk I/O error'); } });
    const f = await fresh(told, { kit: KB });
    let rr;
    try { rr = await f.p.finds.found(honest(f.L)); } catch (e) { rr = [500, { error: e.message }]; }
    ok(rr[0] >= 500 && !f.p.db.prepare('SELECT 1 FROM finds').get(), 'the shares cannot be read: no find written', rr);
    ok(told.some((m) => /could not read the work shares/.test(m)) && f.p.db.prepare('SELECT 1 FROM vault').get(), '... the owner told, the key kept in the vault to resume it', told);
    ok(posts().length === 0, '... no claim sent');
    f.p.stop(); await wait(50); fs.rmSync(f.d, { recursive: true, force: true });
    reset();
    const KX = Object.assign({}, K, { workSats: () => 300000000 }), A2 = p2wpkh(7);
    const g = await fresh([], { kit: KX });
    g.p.db.prepare('INSERT INTO puzzle_players (puzzle, addr, chunks, keys) VALUES (?, ?, ?, ?)').run(PUZZLE, A2, 3, 3 * 65536);
    const lk = await g.p.finds.solo({ key: '0x' + KEY.toString(16), puzzle: PUZZLE, source: 'lucky' });
    const vs = g.p.db.prepare('SELECT shares FROM vault').get();
    ok(lk[0] === 200 && vs && JSON.stringify(JSON.parse(vs.shares).map((x) => [x.addr, x.sats])) === JSON.stringify([[A2, 300000000]]), 'a lucky key with no address: the shares fixed in the vault the moment it came', [lk, vs]);
    g.p.stop(); await wait(50); fs.rmSync(g.d, { recursive: true, force: true });
  }

  await mock.close();
  fs.rmSync(dir, { recursive: true, force: true });
  done();
  process.exit(process.exitCode);
})().catch((e) => { console.error(e); process.exit(1); });
