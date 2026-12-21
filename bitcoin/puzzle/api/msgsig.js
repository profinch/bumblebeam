'use strict';
// Signed messages of a Bitcoin address, as wallets make them:
//  - the 65-byte "signmessage" signature (base64): Bitcoin Core for 1... addresses, Electrum style (header 27-34, any
//    address of the recovered key, as Electrum, Sparrow and BlueWallet sign bc1q) and BIP-137 (35-38 P2SH-P2WPKH,
//    39-42 P2WPKH, as Trezor and Ledger sign);
//  - BIP-322 "simple" (base64 of the witness stack): P2WPKH (bc1q) and P2TR key path (bc1p), as Sparrow, Unisat,
//    Xverse and Leather sign.
// verify(address, message, signature) -> true / false; never throws on bad input.
const crypto = require('crypto');
// the site's tx.js (addressScript, isAddress), given by the caller: it sits next to this file in the image, in
// ../web/engine in the repo
let TX = null;

const P = (1n << 256n) - (1n << 32n) - 977n;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n, 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];

const mod = (a, m = P) => { a %= m; return a < 0n ? a + m : a; };
function powm(b, e, m = P) { let r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = r * b % m; b = b * b % m; e >>= 1n; } return r; }
const inv = (a, m = P) => powm(a, m - 2n, m);

// affine points, null = infinity; the work in Jacobian coordinates (one inversion a multiplication, not one an add:
// a check costs a few ms, not ~100 ms of the API's event loop)
function jdbl(p) {
  if (!p || p[1] === 0n) return null;
  const [X, Y, Z] = p, A = X * X % P, B = Y * Y % P, C = B * B % P;
  const D = mod(2n * (mod((X + B) * (X + B)) - A - C)), E = 3n * A % P, F = E * E % P;
  const X3 = mod(F - 2n * D);
  return [X3, mod(E * (D - X3) - 8n * C), 2n * Y * Z % P];
}
function jadd(p, q) {
  if (!p) return q; if (!q) return p;
  const [X1, Y1, Z1] = p, [X2, Y2, Z2] = q;
  const Z1Z1 = Z1 * Z1 % P, Z2Z2 = Z2 * Z2 % P;
  const U1 = X1 * Z2Z2 % P, U2 = X2 * Z1Z1 % P, S1 = Y1 * Z2 % P * Z2Z2 % P, S2 = Y2 * Z1 % P * Z1Z1 % P;
  if (U1 === U2) return S1 === S2 ? jdbl(p) : null;
  const H = mod(U2 - U1), R = mod(S2 - S1), HH = H * H % P, HHH = H * HH % P, V = U1 * HH % P;
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), Z1 * Z2 % P * H % P];
}
const toJ = (a) => (a ? [a[0], a[1], 1n] : null);
function toA(p) {
  if (!p) return null;
  const zi = inv(p[2]), z2 = zi * zi % P;
  return [p[0] * z2 % P, p[1] * z2 % P * zi % P];
}
// a·p + b·q (Shamir's trick), affine in and out
function mul2(p, a, q, b) {
  a = mod(a, N); b = q ? mod(b, N) : 0n;
  const pj = toJ(p), qj = toJ(q), pq = q ? jadd(pj, qj) : null;
  let r = null;
  for (let i = 255; i >= 0; i--) {
    r = jdbl(r);
    const x = (a >> BigInt(i)) & 1n, y = (b >> BigInt(i)) & 1n;
    if (x && y) r = jadd(r, pq); else if (x) r = jadd(r, pj); else if (y) r = jadd(r, qj);
  }
  return toA(r);
}
const mul = (p, k) => mul2(p, k, null, 0n);
const add = (a, b) => toA(jadd(toJ(a), toJ(b)));
// the point of x with the parity asked (null if x is on no point)
function lift(x, odd) {
  if (x >= P) return null;
  const y2 = mod(x * x * x + 7n), y = powm(y2, (P + 1n) / 4n);
  if (y * y % P !== y2) return null;
  return [x, (y & 1n) === BigInt(odd) ? y : P - y];
}

const sha256 = (...b) => { const h = crypto.createHash('sha256'); b.forEach((x) => h.update(x)); return h.digest(); };
const hash160 = (b) => crypto.createHash('ripemd160').update(sha256(b)).digest();
const tagged = (tag, ...b) => { const t = sha256(Buffer.from(tag)); return sha256(t, t, ...b); };
const big = (b) => BigInt('0x' + (Buffer.from(b).toString('hex') || '0'));
const b32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}
const pubBytes = (p, compressed) => compressed ? Buffer.concat([Buffer.from([p[1] & 1n ? 3 : 2]), b32(p[0])]) : Buffer.concat([Buffer.from([4]), b32(p[0]), b32(p[1])]);
function b64(s) {
  s = String(s || '').trim();
  if (!s || s.length > 2000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null;
  return Buffer.from(s, 'base64');
}

// ---------- the 65-byte signature (signmessage, Electrum, BIP-137) ----------
function magicHash(msg) {
  const m = Buffer.from(msg, 'utf8'), pre = Buffer.from('Bitcoin Signed Message:\n');
  return sha256(sha256(varint(pre.length), pre, varint(m.length), m));
}
// the public key of a compact signature, or null
function recover(z, r, s, recid) {
  if (r < 1n || r >= N || s < 1n || s >= N) return null;
  const x = r + (recid & 2 ? N : 0n), R = lift(x, recid & 1);
  if (!R) return null;
  const ri = inv(r, N);
  return mul2(R, mod(s * ri, N), G, mod(-z * ri, N));
}
function verifyCompact(address, msg, sig) {
  if (sig.length !== 65) return false;
  const h = sig[0];
  if (h < 27 || h > 42) return false;
  const z = big(magicHash(msg)), Q = recover(z, big(sig.subarray(1, 33)), big(sig.subarray(33, 65)), (h - 27) & 3);
  if (!Q) return false;
  const spk = TX.addressScript(address).script, compressed = h >= 31;
  const pk = pubBytes(Q, compressed), h160 = hash160(pk);
  const p2pkh = Buffer.concat([Buffer.from([0x76, 0xa9, 20]), h160, Buffer.from([0x88, 0xac])]);
  const p2wpkh = Buffer.concat([Buffer.from([0, 20]), h160]);
  const p2sh = Buffer.concat([Buffer.from([0xa9, 20]), hash160(p2wpkh), Buffer.from([0x87])]);
  const want = Buffer.from(spk);
  if (h < 31) return want.equals(p2pkh);
  // Electrum (31-34) signs every type with the P2PKH header; BIP-137 names the type
  if (h < 35) return [p2pkh, p2wpkh, p2sh].some((s) => want.equals(s));
  if (h < 39) return want.equals(p2sh);
  return want.equals(p2wpkh);
}

// ---------- BIP-322 simple ----------
function readStack(buf) {
  let i = 0;
  const vi = () => {
    if (i >= buf.length) throw new Error('short');
    const f = buf[i++];
    if (f < 0xfd) return f;
    if (f === 0xfd) { i += 2; return buf.readUInt16LE(i - 2); }
    throw new Error('too big');
  };
  const n = vi(), items = [];
  for (let k = 0; k < n; k++) { const l = vi(); if (i + l > buf.length) throw new Error('short'); items.push(buf.subarray(i, i + l)); i += l; }
  if (i !== buf.length) throw new Error('trailing bytes');
  return items;
}
function verify322(address, msg, sig) {
  let w;
  try { w = readStack(sig); } catch (_) { return false; }
  const spk = Buffer.from(TX.addressScript(address).script);
  const msgHash = tagged('BIP0322-signed-message', Buffer.from(msg, 'utf8'));
  // to_spend: version 0, one input (000..00:0xFFFFFFFF, script OP_0 PUSH32 msgHash, seq 0), one output (0, spk), lock 0
  const scriptSig = Buffer.concat([Buffer.from([0x00, 0x20]), msgHash]);
  const toSpend = Buffer.concat([Buffer.from('00000000', 'hex'), Buffer.from([1]), Buffer.alloc(32), Buffer.from('ffffffff', 'hex'),
    varint(scriptSig.length), scriptSig, Buffer.alloc(4), Buffer.from([1]), Buffer.alloc(8), varint(spk.length), spk, Buffer.alloc(4)]);
  const spendTxid = sha256(sha256(toSpend)); // internal byte order, as an outpoint carries it
  const outpoint = Buffer.concat([spendTxid, Buffer.alloc(4)]);
  const opReturn = Buffer.from([0x6a]), seq = Buffer.alloc(4), lock = Buffer.alloc(4), ver = Buffer.alloc(4);
  const outputs = Buffer.concat([Buffer.alloc(8), varint(1), opReturn]);
  const wpkh = spk.length === 22 && spk[0] === 0 && spk[1] === 20;
  // P2SH-P2WPKH (an address starting with 3, as Xverse's payment address): the same witness, its key's P2WPKH script
  // the one the address hashes (to_sign's scriptSig pushes it; BIP-143 does not sign the scriptSig)
  const shwpkh = spk.length === 23 && spk[0] === 0xa9 && spk[1] === 20 && spk[22] === 0x87;
  if (wpkh || shwpkh) {
    // P2WPKH: [DER sig + hashtype, 33-byte key]
    if (w.length !== 2 || w[1].length !== 33) return false;
    const pk = w[1], h = hash160(pk);
    if (wpkh ? !h.equals(spk.subarray(2)) : !hash160(Buffer.concat([Buffer.from([0, 20]), h])).equals(spk.subarray(2, 22))) return false;
    const Q = lift(big(pk.subarray(1)), pk[0] === 3 ? 1 : 0);
    if (!Q || (pk[0] !== 2 && pk[0] !== 3)) return false;
    const s = w[0], ht = s[s.length - 1];
    if (ht !== 1) return false;
    const rs = der(s.subarray(0, -1));
    if (!rs) return false;
    // BIP-143 sighash, SIGHASH_ALL
    const scriptCode = Buffer.concat([Buffer.from([0x19, 0x76, 0xa9, 0x14]), h, Buffer.from([0x88, 0xac])]);
    const pre = Buffer.concat([Buffer.from([0, 0, 0, 0]), sha256(sha256(outpoint)), sha256(sha256(seq)), outpoint, scriptCode, Buffer.alloc(8), seq,
      sha256(sha256(outputs)), lock, Buffer.from([1, 0, 0, 0])]);
    return ecdsa(Q, big(sha256(sha256(pre))), rs[0], rs[1]);
  }
  if (spk.length === 34 && spk[0] === 0x51 && spk[1] === 32) {
    // P2TR key path: [64-byte sig] (SIGHASH_DEFAULT) or [65 bytes, last = 0x01]
    if (w.length !== 1 || (w[0].length !== 64 && w[0].length !== 65)) return false;
    const s = w[0], ht = s.length === 65 ? s[64] : 0;
    if (s.length === 65 && ht !== 1) return false;
    const prevSpk = Buffer.concat([varint(spk.length), spk]);
    const msgParts = Buffer.concat([Buffer.from([0]), Buffer.from([ht]), ver, lock,
      sha256(outpoint), sha256(Buffer.alloc(8)), sha256(prevSpk), sha256(seq), sha256(outputs), Buffer.from([0]), Buffer.alloc(4)]);
    return schnorr(spk.subarray(2), tagged('TapSighash', msgParts), s.subarray(0, 64));
  }
  return false;
}
// strict DER -> [r, s] or null
function der(d) {
  if (d.length < 8 || d[0] !== 0x30 || d[1] !== d.length - 2 || d[2] !== 2) return null;
  const rl = d[3];
  if (4 + rl + 2 > d.length || d[4 + rl] !== 2) return null;
  const sl = d[5 + rl];
  if (6 + rl + sl !== d.length) return null;
  return [big(d.subarray(4, 4 + rl)), big(d.subarray(6 + rl, 6 + rl + sl))];
}
function ecdsa(Q, z, r, s) {
  if (r < 1n || r >= N || s < 1n || s >= N) return false;
  const si = inv(s, N), R = mul2(G, mod(z * si, N), Q, mod(r * si, N));
  return !!R && mod(R[0], N) === r;
}
// BIP-340
function schnorr(xonly, m, sig) {
  const Pk = lift(big(xonly), 0);
  if (!Pk) return false;
  const r = big(sig.subarray(0, 32)), s = big(sig.subarray(32, 64));
  if (r >= P || s >= N) return false;
  const e = mod(big(tagged('BIP0340/challenge', sig.subarray(0, 32), xonly, m)), N);
  const R = mul2(G, s, Pk, N - e);
  return !!R && (R[1] & 1n) === 0n && R[0] === r;
}

function verify(address, message, signature) {
  try {
    if (!TX.isAddress(address) || typeof message !== 'string') return false;
    const sig = b64(signature);
    if (!sig) return false;
    if (sig.length === 65 && sig[0] >= 27 && sig[0] <= 42 && verifyCompact(address, message, sig)) return true;
    return verify322(address, message, sig);
  } catch (_) { return false; }
}

// of a signature's form at all: 65 bytes, or a BIP-322 witness stack (1 or 2 items) of a plausible size
function plausible(signature) {
  const b = b64(signature);
  if (!b) return false;
  if (b.length === 65) return true;
  try { const w = readStack(b); return (w.length === 1 && (w[0].length === 64 || w[0].length === 65)) || (w.length === 2 && w[1].length === 33 && w[0].length >= 9 && w[0].length <= 73); } catch (_) { return false; }
}

module.exports = { init: (tx) => { TX = tx; }, verify, plausible, magicHash, _test: { recover, mul, G, N, pubBytes, hash160, tagged, lift, add } };
