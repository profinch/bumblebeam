// Unit tests of engine/tx.js, engine/claimkit.js and secp.js's reference Searcher.
// Run: node bitcoin/puzzle/tests/kit.test.js
'use strict';
const crypto = require('crypto');
const { S, T, K, PZ, KEY, FINDER, POOL, SHIELD, p2wpkh, COIN, FUND_HEX, ok, eq, throws, done } = require('./engine.js');

const coins = { [COIN.txid + ':' + COIN.vout]: COIN.value };
function outsOf(hex) { return T.parse(hex).outs.map((o) => ({ script: S.toHex(o.script), value: o.value })); }
const spk = (a) => S.toHex(T.addressScript(a).script);

console.log('tx.js: a sweep read back');
{
  const two = [COIN, { txid: 'ab'.repeat(32), vout: 3, value: 25000 }];
  const t = T.sweep(KEY, two, [{ address: FINDER, value: 600000000 }, { address: POOL, value: 110000000 + 25000 - 3000 }]);
  const p = T.parse(t.hex);
  eq(p.txid, t.txid, 'parse: the same txid');
  eq(p.ins.length, 2, 'parse: two inputs');
  eq(p.ins[1].txid + ':' + p.ins[1].vout, 'ab'.repeat(32) + ':3', 'parse: the input points at its coin');
  eq(p.outs[0].value, 600000000, 'parse: the first output\'s amount');
  eq(S.toHex(p.outs[1].script), spk(POOL), 'parse: the second output\'s script');
  ok(T.verifySweep(p, S.mulG(KEY)), 'verifySweep: both signatures verify');
  throws(() => T.verifySweep(p, S.mulG(KEY + 1n)), /not signed by the puzzle key/, 'verifySweep: another key is refused');
  // one bit of the first signature's s flipped
  const bad = T.parse(t.hex); bad.ins[0].script = bad.ins[0].script.slice(); bad.ins[0].script[40] ^= 1;
  throws(() => T.verifySweep(bad, S.mulG(KEY)), /signature|DER|high-S/, 'verifySweep: a changed signature is refused');
  // the outputs changed after signing: the signatures no longer verify
  const moved = T.parse(t.hex); moved.outs[0].value -= 1; moved.outs[1].value += 1;
  throws(() => T.verifySweep(moved, S.mulG(KEY)), /does not verify/, 'verifySweep: an output changed after signing is refused');
  throws(() => T.parse(t.hex + '00'), /after the end/, 'parse: trailing bytes are refused');
  throws(() => T.parse(t.hex.slice(0, 100)), /cut short/, 'parse: a cut transaction is refused');
}

console.log('claimkit.js: the split (the searchers\' part fixed per puzzle: 1 BTC to the finder, the rest by work)');
{
  eq(K.searchersSats(71), 600000000, '#71: 6 BTC to the searchers, fixed before the search');
  eq(K.finderSats(71), 100000000, '#71: 1 BTC of it to the finder'); eq(K.workSats(71), 500000000, '#71: 5 BTC by work to the top');
  eq(K.searchersSats(79), 600000000, '#79: 6 BTC');
  ok(K.searchersSats(80) === 700000000 && K.finderSats(80) === 100000000 && K.workSats(80) === 600000000, '#80: 7 BTC, 1 + 6');
  ok(K.finderSats(20) === 100000000 && K.workSats(20) === 0, '#20: 1 BTC, all the finder\'s');
  ok(K.finderSats(15) === 0 && K.workSats(15) === 0, '#15: no share');
  eq(K.TOP, 50, 'the work part goes to the top 50');
  const SIX = K.searchersSats(71);
  let o = K.split(710000000, 5000, SIX, FINDER, POOL);
  eq(o[0].value, 600000000, '7.1 BTC: the finder\'s output'); eq(o[1].value, 110000000 - 5000, '... the pool\'s output pays the fee');
  o = K.split(810000000, 5000, SIX, FINDER, POOL);
  ok(o[0].value === 600000000 && o[1].value === 210000000 - 5000, '8.1 BTC (someone added 1 BTC before the claim): still 6 to the finder, the added coin to the pool', o);
  o = K.split(600000000, 5000, SIX, FINDER, POOL);
  ok(o.length === 1 && o[0].address === FINDER && o[0].value === 600000000 - 5000, 'less than the share and the fee on the address: the finder gets everything but the fee', o);
  o = K.split(600000300, 5000, SIX, FINDER, POOL);
  ok(o.length === 1 && o[0].value === 600000300 - 5000, 'a pool part below dust: the finder takes it, no dust output', o);
  o = K.split(710000000, 5000, Infinity, FINDER, null);
  ok(o.length === 1 && o[0].value === 710000000 - 5000, 'the whole prize (/play): one output, all but the fee', o);
  o = K.split(710000000, 5000, SIX, FINDER, null);
  ok(o.length === 1 && o[0].value === 710000000 - 5000, 'no pool address (tests only): all to the finder', o);
  o = K.split(150000000, 5000, 0, FINDER, POOL);
  ok(o.length === 1 && o[0].address === POOL, 'no share (a puzzle under #20): all to the pool', o);
  throws(() => K.check([{ address: FINDER, value: 600000000 }, { address: POOL, value: 80000000 }], 710000000, 30000000), /more than 0.3%/, 'check: fees over 0.3% of the prize are refused');
  throws(() => K.check([{ address: FINDER, value: 600000000 }, { address: POOL, value: 100 }], 710000000, 109999900), /not valid/, 'check: a dust output is refused');
  throws(() => K.check([{ address: FINDER, value: 600000000 }, { address: POOL, value: 100000000 }], 710000000, 5000), /do not add up/, 'check: outputs that do not add up are refused');
}

console.log('claimkit.js: workSplit, the work part by keys among the top');
{
  const W = 500000000, sum = (x) => x.reduce((a, r) => a + r.sats, 0);
  let w = K.workSplit([{ addr: 'a', keys: 3e15 }, { addr: 'b', keys: 1e15 }, { addr: 'c', keys: 1e15 }], W);
  ok(w.length === 3 && w[0].sats === 300000000 && w[1].sats === 100000000 && w[2].sats === 100000000, 'in proportion to keys', w);
  w = K.workSplit([{ addr: 'a', keys: 2 }, { addr: 'b', keys: 1 }], 1000000);
  ok(sum(w) === 1000000 && w[0].sats === 666667 && w[1].sats === 333333, 'what rounding leaves goes to the first: the whole part paid', w);
  w = K.workSplit([{ addr: 'a', keys: 9.475e15 }, { addr: 'b', keys: 2.336e16 - 9.475e15 }, { addr: 'c', keys: 3.4e10 }], W);
  ok(sum(w) === W && w.every((x) => x.sats >= K.DUST), 'big counts (keys past 2^53, as #71\'s): exact to the satoshi, all paid', w);
  w = K.workSplit([{ addr: 'a', keys: 1e9 }, { addr: 'b', keys: 1 }], 100000000);
  ok(w.length === 1 && w[0].addr === 'a' && w[0].sats === 100000000, 'a share below dust: its row out, the rest shared again among the others (the pool takes none of it)', w);
  const many = []; for (let i = 0; i < 70; i++) many.push({ addr: 'x' + i, keys: 1000 - i });
  w = K.workSplit(many, W);
  ok(w.length === 50 && w[49].addr === 'x49' && sum(w) === W, 'only the first 50 rows', w.length);
  ok(K.workSplit([], W).length === 0 && K.workSplit([{ addr: 'a', keys: 0 }], W).length === 0 && K.workSplit([{ addr: 'a', keys: 5 }], 0).length === 0, 'no work, or no work part: none (the finder takes it)');
}

console.log('claimkit.js: a claim with the searchers\' outputs');
{
  const others = [{ address: p2wpkh(11), value: 300000000 }, { address: p2wpkh(12), value: 100000000 }];
  let o = K.split(710000000, 5000, 200000000, FINDER, POOL, others);
  ok(o.length === 4 && o[0].value === 200000000 && o[1].value === 300000000 && o[2].value === 100000000 && o[3].address === POOL && o[3].value === 110000000 - 5000 && o[1].role === 'searcher', 'finder, searchers, then the pool, which pays the fee', o);
  o = K.split(710000000, 5000, 100000000, FINDER, POOL, [{ address: p2wpkh(11), value: 500000000 }, { address: p2wpkh(12), value: 300 }]);
  ok(o.length === 3 && o[2].address === POOL && o[2].value === 110000000 - 5000, 'a searcher\'s output below dust: to the pool\'s, no dust output', o);
  o = K.split(710000000, 5000, 0, POOL, POOL, others);
  ok(o.length === 3 && o[0].role === 'searcher' && o[2].role === 'the pool' && o[2].value === 710000000 - 400000000 - 5000, 'no finder (a sweep): the searchers paid, the rest to the pool', o);
  const COIN71 = { txid: 'cd'.repeat(32), vout: 0, value: 710000000 };
  const top = []; for (let i = 0; i < 49; i++) top.push({ address: p2wpkh(100 + i), value: 10000000 });
  const b = K.build({ key: KEY, utxos: [COIN71], payout: FINDER, poolPayout: POOL, rate: 20, share: 10000000 + 100000000, others: top });
  ok(b.outs.length === 51 && b.finder === 110000000 && b.searchers === 490000000 && b.pool === 110000000 - b.fee && b.size < 3000, 'the finder and 49 searchers: one claim of ' + b.size + ' vB', b.size);
  ok(K.checkTx(b.hex, { key: KEY, coins: { [COIN71.txid + ':0']: COIN71.value }, outs: b.outs }).txid === b.txid, '... read back and checked');
  const mr = K.maxRate([COIN71], 110000000, FINDER, POOL, top);
  ok(mr >= 1000, '... the 0.3% fee cap still allows over 1000 sat/vB (' + mr + ')', mr);
  let steady = true;
  for (const rate of [30, 300, mr]) {
    const n = K.build({ key: KEY, utxos: [COIN71], payout: FINDER, poolPayout: POOL, rate, share: 110000000, others: top });
    if (n.finder !== 110000000 || n.searchers !== 490000000) steady = false;
  }
  ok(steady, '... signed again at higher rates: the finder\'s and the searchers\' outputs never change, the pool pays');
}

console.log('claimkit.js: the fee rate, chosen without the finder');
{
  eq(K.chooseRate(3, 2), 10, 'a quiet market: the floor of 10 sat/vB');
  eq(K.chooseRate(45, 2), 45, 'the market\'s next-block rate');
  eq(K.chooseRate(12, 80), 80, 'the relay\'s minimum when it is higher');
  throws(() => K.chooseRate(5, 5000), /more than the most we pay/, 'a relay asking more than the cap is refused');
  try { K.chooseRate(5, 5000); } catch (e) { eq(e.code, 'rate-above-top', '... with the code the server tells it by'); }
}

console.log('claimkit.js: build and check');
{
  const SIX = 600000000;
  const b = K.build({ key: KEY, utxos: [COIN], payout: FINDER, poolPayout: POOL, rate: 20, share: SIX });
  ok(typeof b.hex === 'string' && !('slip' in b) && !('rebar' in b), 'one transaction, for Slipstream');
  eq(b.finder, SIX, 'the finder: 6 BTC'); eq(b.pool, COIN.value - SIX - b.fee, 'the pool: the rest less the fee');
  const c = K.checkTx(b.hex, { key: KEY, coins, outs: b.outs });
  eq(c.fee, b.fee, 'read back: the fee as built'); eq(c.txid, b.txid, 'read back: the txid');
  ok(c.fee / c.size >= 20 && c.fee / c.size < 21, 'about 20 sat/vB', c.fee / c.size);
  throws(() => K.checkTx(b.hex, { key: KEY, coins: { ['11'.repeat(32) + ':0']: COIN.value }, outs: b.outs }), /not one of the coins of the puzzle/, 'check: a transaction spending another coin is refused');
  throws(() => K.checkTx(b.hex, { key: KEY, coins, outs: [{ address: p2wpkh(3), value: SIX }, b.outs[1]] }), /output 0 is not/, 'check: outputs other than the ones meant are refused');
  throws(() => K.checkTx(b.hex, { key: KEY + 1n, coins, outs: b.outs }), /not signed by the puzzle key/, 'check: signed with another key: refused');
  throws(() => K.checkTx('01' + b.hex.slice(2), { key: KEY, coins, outs: b.outs }), /version 1/, 'check: version 1 is refused');
  throws(() => K.checkTx(b.hex.slice(0, -8) + 'a0860100', { key: KEY, coins, outs: b.outs }), /lock time/, 'check: a lock time is refused');
  // at every rate up to the cap: the finder's output never changes, the pool's pays for it
  let steady = true, poolDown = true, prev = b;
  for (let rate = 30; ; rate = Math.min(K.MAX_RATE, Math.ceil(rate * 1.5))) {
    const n = K.build({ key: KEY, utxos: [COIN], payout: FINDER, poolPayout: POOL, rate, share: SIX });
    if (n.finder !== SIX || outsOf(n.hex)[0].script !== spk(FINDER)) steady = false;
    if (!(n.pool < prev.pool)) poolDown = false;
    prev = n;
    if (rate === K.MAX_RATE) break;
  }
  ok(steady, 'signed again 30 → 2000 sat/vB: the finder\'s output stays 6 BTC to the same address every time');
  ok(poolDown, '... the pool\'s output pays every increase');
  const added = { txid: 'ab'.repeat(32), vout: 0, value: 100000000 };
  const b2 = K.build({ key: KEY, utxos: [COIN, added], payout: FINDER, poolPayout: POOL, rate: 20, share: SIX });
  ok(b2.finder === SIX && b2.pool === COIN.value + added.value - SIX - b2.fee, 'a coin added before the claim: the finder still 6 BTC, the coin to the pool', b2.outs);
  const all = K.build({ key: KEY, utxos: [COIN], payout: FINDER, poolPayout: null, rate: 20 });
  ok(all.outs.length === 1 && all.finder === COIN.value - all.fee, 'no share given: the whole prize to the payout address (/play)');
  throws(() => K.build({ key: KEY, utxos: [COIN], payout: FINDER, poolPayout: POOL, rate: 5000, share: SIX }), /outside 1 to 2000/, 'build: a rate above the cap is refused');
}

console.log('claimkit.js: maxRate, the top rate build() signs at');
{
  const SIX = 600000000;
  eq(K.maxRate([COIN], SIX, FINDER, POOL), K.MAX_RATE, '7.1 BTC: the 0.3% cap is far off, MAX_RATE');
  eq(K.maxRate([], SIX, FINDER, POOL), 0, 'no coins: 0');
  const small = (v, i) => ({ txid: (0x500 + i).toString(16).padStart(64, '0'), vout: i, value: v });
  const shapes = [
    ['one coin, all to the finder', [small(1000000, 0)], Infinity, null],
    ['one coin, the finder\'s share and the pool', [small(2000000, 0)], 400000, POOL],
    ['three coins, the finder\'s share and the pool', [small(900000, 0), small(700000, 1), small(450000, 2)], 1000000, POOL],
    ['two coins, no share given (the whole prize)', [small(1500000, 0), small(800000, 1)], undefined, null],
  ];
  for (const [name, u, share, pool] of shapes) {
    const r = K.maxRate(u, share, FINDER, pool);
    ok(r > 1 && r < K.MAX_RATE, name + ': the cap binds (' + r + ' sat/vB)', r);
    let at = null;
    try { at = K.build({ key: KEY, utxos: u, payout: FINDER, poolPayout: pool, rate: r, share }); } catch (e) { at = e.message; }
    ok(at && typeof at === 'object' && at.fee <= u.reduce((a, c) => a + c.value, 0) * K.MAX_FEE_SHARE, name + ': build() signs at maxRate', at);
    let over = null;
    try { K.build({ key: KEY, utxos: u, payout: FINDER, poolPayout: pool, rate: r + 1, share }); } catch (e) { over = e; }
    ok(over && over.code === 'fee-cap' && /more than 0.3%/.test(over.message), name + ': one sat/vB more passes the fee cap', over && over.message);
  }
}

console.log('claimkit.js: the commitment');
{
  const salt = 'a5'.repeat(32);
  const want = crypto.createHash('sha256').update(Buffer.concat([Buffer.from(KEY.toString(16).padStart(64, '0'), 'hex'), Buffer.from(FINDER, 'utf8'), Buffer.from(salt, 'hex')])).digest('hex');
  eq(K.commitment(KEY, FINDER, salt), want, 'sha256(key32 ‖ payout UTF-8 ‖ salt32), as Node\'s crypto computes it');
  ok(K.commitment(KEY, FINDER, 'a6'.repeat(32)) !== want, 'another salt: another commitment');
  ok(K.commitment(KEY, POOL, salt) !== want, 'another payout: another commitment');
  eq(K.preimage(KEY, FINDER, salt).length, 32 + FINDER.length + 32, 'the committed bytes: 32 + the address + 32');
  throws(() => K.commitment(KEY, FINDER, 'a5'), /32 bytes/, 'a short salt is refused');
}

console.log('claimkit.js: the OpenTimestamps file');
{
  // a real answer of a.pool.opentimestamps.org to POST /digest with 32 random bytes (2026-11-19)
  const digest = '890c135f64eeef3c4dd94ff1335af84f50239b8201ed38c3fce180f5105890f0';
  const real = S.fromHex('f00856c36962086b4f0608f010ccd6d9f97f0ee2cf0252f400bda347a008f120d9943155ba716e69242ddadcd6912f13cd36222d9ff685f6c49e481c035b602308f020395c100df27eb9cf2c076eb494e017527a3e1805bb8c0c6c7198a928e4ebf7b508f020e32e724950608fad6290f44a2cde1c8f64f77f4848e876352af0e81d6aaefac708f1046afed88af00814808292e3476d7a0083dfe30d2ef90c8e2e2d68747470733a2f2f616c6963652e6274632e63616c656e6461722e6f70656e74696d657374616d70732e6f7267');
  const one = K.otsFile(digest, [real]);
  // with one calendar, the file is the header, the version, sha256, the digest and the calendar's answer as it came
  const head = '004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294' + '01' + '08' + digest;
  eq(S.toHex(one), head + S.toHex(real), 'one calendar: header ‖ 01 ‖ 08 ‖ digest ‖ its answer, byte for byte');
  const r1 = K.otsRead(one);
  eq(r1.digest, digest, 'read back: the digest'); eq(r1.pending.join(), 'https://alice.btc.calendar.opentimestamps.org', 'read back: the calendar it waits on');
  // a second calendar (a made-up answer: append 8 bytes, sha256, pending at another URL): two branches, a fork
  const uri = new TextEncoder().encode('https://b.example.org');
  const other = Uint8Array.from([0xf0, 8, 1, 2, 3, 4, 5, 6, 7, 8, 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e, uri.length + 1, uri.length].concat(Array.from(uri)));
  const two = K.otsFile(digest, [real, other]);
  const r2 = K.otsRead(two);
  eq(r2.pending.length, 2, 'two calendars: both pending attestations'); eq(two[head.length / 2], 0xff, 'two calendars: the first branch marked 0xff');
  eq(S.toHex(K.otsFile(digest, [real, real])), S.toHex(one), 'the same answer twice merges into one');
  throws(() => K.otsRead(one.slice(0, 40)), /cut short/, 'a cut file is refused');
  throws(() => K.otsRead(Uint8Array.from([1, 2, 3])), /not an OpenTimestamps file/, 'not a .ots file');
  eq(S.toHex(K.unb64(K.b64(two))), S.toHex(two), 'base64 there and back');
}

console.log('claimkit.js: the prize\'s own coins, never the dust');
{
  // #71 as it is: three coins of the prize and 70 small ones anyone sent (196,696 sat in all), 7.10196696 BTC
  const big = [639000000, 63900000, 7100000].map((v, i) => ({ txid: (i + 1).toString(16).padStart(64, '0'), vout: 0, value: v }));
  const dust = []; let left = 196696;
  for (let i = 0; i < 70; i++) { const v = i < 69 ? 2850 : left; dust.push({ txid: (100 + i).toString(16).padStart(64, '0'), vout: 1, value: v }); left -= v; }
  const coins = dust.slice(0, 30).concat(big, dust.slice(30));
  eq(coins.reduce((a, x) => a + x.value, 0), 710196696, 'the coins add up to 7.10196696 BTC');
  const u = K.spendable(coins);
  eq(u.map((x) => x.value).join(), '639000000,63900000,7100000', 'spendable: the three coins of the prize, largest first, no dust');
  const low = K.build({ key: KEY, utxos: u, payout: FINDER, poolPayout: POOL, rate: 10, share: K.searchersSats(71) });
  ok(T.parse(low.hex).ins.length === 3 && low.outs[0].value === 600000000, 'at 10 sat/vB: 3 inputs, the finder gets 6 BTC (' + low.fee + ' sat in fees)');
  const hi = K.build({ key: KEY, utxos: u, payout: FINDER, poolPayout: POOL, rate: K.MAX_RATE, share: K.searchersSats(71) });
  ok(hi.fee <= 710000000 * 0.003, 'even at the most we pay (' + K.MAX_RATE + ' sat/vB) the fee is within 0.3% (' + hi.fee + ' sat): hundreds of dust coins sent to the address change nothing');
  const flood = dust.concat(Array.from({ length: 500 }, (_, i) => ({ txid: (1000 + i).toString(16).padStart(64, '0'), vout: 0, value: 600 }))).concat(big);
  eq(K.spendable(flood).length, 3, 'with 570 dust coins on the address: still the three');
  eq(K.spendable(dust).length, 20, 'an address with no coin of the prize: its largest coins, at most 20');
}

console.log('claimkit.js: the pool\'s receipt');
{
  const d = BigInt('0x' + '33'.repeat(32));
  const body = { puzzle: 20, lease: 'ab'.repeat(16), commitment: 'cd'.repeat(32), payout: FINDER, finder_sats: 600000000, txids: ['ef'.repeat(32)], received: 1795000000 };
  const rc = K.receiptSign(d, body);
  ok(K.receiptVerify(rc), 'a receipt verifies');
  eq(rc.pub, K.pubHex(d), 'with the signer\'s public key');
  ok(!K.receiptVerify(Object.assign({}, rc, { body: Object.assign({}, body, { finder_sats: 1 }) })), 'a changed share: refused');
  ok(!K.receiptVerify(Object.assign({}, rc, { body: Object.assign({}, body, { payout: POOL }) })), 'another address: refused');
  ok(!K.receiptVerify(Object.assign({}, rc, { pub: K.pubHex(d + 1n) })), 'another key: refused');
  ok(!K.receiptVerify(Object.assign({}, rc, { sig: '00'.repeat(64) })), 'a zero signature: refused');
  ok(!K.receiptVerify(null) && !K.receiptVerify({}), 'nothing: refused');
  ok(/^04[0-9a-f]{128}$/.test(K.RECEIPT_PUB) && K.RECEIPT_PUB !== rc.pub, 'the published key is a public key, not the test one');
  const find = { commitment: body.commitment, payout: FINDER, puzzle: 20, lease: body.lease };
  const f = K.receiptFits(rc, find);
  ok(f.ok && !f.published && f.sats === 600000000, 'receiptFits: this find, the share, not the published key', f);
  ok(!K.receiptFits(rc, Object.assign({}, find, { commitment: 'ce'.repeat(32) })).ok, 'receiptFits: another commitment');
  ok(!K.receiptFits(rc, Object.assign({}, find, { payout: POOL })).ok, 'receiptFits: another payout');
  ok(!K.receiptFits(rc, Object.assign({}, find, { puzzle: 21 })).ok, 'receiptFits: another puzzle');
  ok(!K.receiptFits(rc, Object.assign({}, find, { lease: 'ac'.repeat(16) })).ok, 'receiptFits: another lease (a pool find)');
  ok(K.receiptFits(rc, { commitment: body.commitment, payout: FINDER, puzzle: '20' }).ok, 'receiptFits: no lease asked (/play, lucky)');
  ok(K.receiptFits(rc, { commitment: body.commitment, payout: null, given: FINDER, puzzle: 20 }).ok, 'receiptFits: a find with no address, the one given after it');
  ok(!K.receiptFits(rc, { commitment: body.commitment, payout: null, given: POOL, puzzle: 20 }).ok, 'receiptFits: ... but not another one');
  const bad = K.receiptFits(Object.assign({}, rc, { sig: '00'.repeat(64) }), find);
  ok(!bad.ok && !bad.published && bad.sats === null, 'receiptFits: a broken signature', bad);
  ok(!K.receiptFits(null, find).ok, 'receiptFits: no receipt');
}

console.log('a coin\'s amount, from the transaction that made it');
{
  eq(K.outValue(FUND_HEX, COIN.txid, 0), 710000000, 'a legacy transaction: the amount, and it hashes to the txid');
  // the same transaction with a witness: the txid leaves the witness out, so it is the same
  const seg = FUND_HEX.slice(0, 8) + '0001' + FUND_HEX.slice(8, -8) + '01' + '02' + 'beef' + FUND_HEX.slice(-8);
  eq(K.outValue(seg, COIN.txid, 0), 710000000, 'a segwit one: the same txid, the same amount');
  const lower = FUND_HEX.replace((710000000).toString(16).padStart(16, '0').match(/../g).reverse().join(''), (610000000).toString(16).padStart(16, '0').match(/../g).reverse().join(''));
  throws(() => K.outValue(lower, COIN.txid, 0), /hashes to something else/, 'an amount changed by 1 BTC: it no longer hashes to the txid');
  throws(() => K.outValue(FUND_HEX, COIN.txid, 1), /no output 1/, 'an output that is not there');
  throws(() => K.outValue(FUND_HEX.slice(0, -2), COIN.txid, 0), /cut short|after the end/, 'a cut transaction');
}

console.log('pastEnd: the key just past a piece\'s end, where the GPU engine also walks (proof.js, finds.js also())');
{
  const from = 1n << 33n, to = from + (1n << 33n) - 1n;
  eq(K.pastEnd(from, to, to + 1n), 1n, 'the key after the last: 1 past the end');
  eq(K.pastEnd('0x' + from.toString(16), '0x' + to.toString(16), to + 33554432n), 33554432n, '0.39% of 2^33 past it (the engine\'s most), from hex strings: so many keys');
  eq(K.pastEnd(from, to, to + (1n << 26n)), 1n << 26n, '1/128 of the piece past it: still');
  eq(K.pastEnd(from, to, to + (1n << 26n) + 1n), 0n, 'one more: 0 (no search of the piece walks there)');
  eq(K.pastEnd(from, to, to), 0n, 'the piece\'s last key: 0 (inside)');
  eq(K.pastEnd(from, to, from - 1n), 0n, 'below the piece: 0');
}

console.log('secp.js Searcher: a step that lands on the step point itself (P == Q, dx = 0) loses no key after it');
{
  // with batches of 256, key 256's point equals the step 256·G: dx = 0 would zero the batch's shared product
  const all = (from, to, keys) => {
    // (the first target is the main one, whose hit ends the search: a key outside the range)
    const s = new S.Searcher(from, to, [S.hash160OfKey(99999n)].concat(keys.map((k) => S.hash160OfKey(k))), 256), got = [];
    for (;;) { const r = s.next(1 << 12); r.hits.forEach((h) => got.push(h.key)); if (r.done) return got.sort((a, b) => (a < b ? -1 : 1)); }
  };
  const keys = [1n, 255n, 256n, 257n, 511n, 512n, 513n, 600n, 1999n, 2000n];
  eq(all(1n, 2000n, keys).join(','), keys.join(','), '[1, 2000]: every key found, 256 and those after it too');
  eq(all(200n, 1100n, [256n, 700n, 1100n]).join(','), '256,700,1100', '[200, 1100]: the same from another start');
  const s = new S.Searcher(1n, 2000n, S.hash160OfKey(600n), 256);
  let r; do { r = s.next(1 << 12); } while (!r.done);
  eq(String(r.found), '600', 'the main target past it: found');
}

console.log('secp.js: SHA-256 (one compression for both forms) against Node\'s');
{
  const lens = [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000];
  ok(lens.every((n) => { const b = crypto.randomBytes(n); return S.toHex(S.sha256(b)) === crypto.createHash('sha256').update(b).digest('hex'); }), 'sha256 of ' + lens.join(', ') + ' bytes');
  const k = 0x1234567n, pub = Buffer.from(S.compressedHex(S.mulG(k)), 'hex');
  eq(S.hash160OfKey(k), crypto.createHash('ripemd160').update(crypto.createHash('sha256').update(pub).digest()).digest('hex'), 'hash160 (sha256Block, then RIPEMD-160)');
}

console.log('puzzles.js: of(), the pages\' check of a puzzle\'s address');
{
  eq(PZ.of(PZ.address(1)), 1, '#1\'s address');
  eq(PZ.of(PZ.address(160)), 160, '#160\'s address');
  eq(PZ.of(S.hash160ToAddress(S.hash160OfKey(2n ** 200n + 7n))), 0, 'another P2PKH address: 0');
  eq(PZ.of(FINDER) + PZ.of('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy') + PZ.of('') + PZ.of(null), 0, 'bech32, P2SH, nothing: 0');
  throws(() => PZ.of(PZ.address(20).slice(0, -1) + 'x'), /checksum|base58/, 'a "1…" string that does not decode throws (the callers count it as no payout address)');
}

done();
