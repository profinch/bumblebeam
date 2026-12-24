'use strict';
// Sets of keys as BigInt intervals, exact at any size of space (#71 has 2^54 chunks, past what a Number holds), and
// the set codec of BPRX.md section 2 in BigInt. A set is a plain array [a0, b0, a1, b1, ...] of BigInt offsets from
// the space's base: canonical half-open intervals (sorted, disjoint, never adjacent).
//
// The wire form is the same as ../lib/bprx.js (any tiering, Exp-Golomb or Rice codes, intervals or cells mode); this
// encoder writes one tier in the coarsest unit that divides every bound, with the cheapest code and mode for it.

const EMPTY = Object.freeze([]);

function norm(pairs) { // any list of [a, b) pairs -> canonical
  const P = pairs.filter((x) => x[1] > x[0]).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)), out = [];
  for (const [a, b] of P) {
    if (out.length && a <= out[out.length - 1]) { if (b > out[out.length - 1]) out[out.length - 1] = b; } else out.push(a, b);
  }
  return out;
}
const pairs = (A) => { const o = []; for (let i = 0; i < A.length; i += 2) o.push([A[i], A[i + 1]]); return o; };
const union = (A, B) => (!B.length ? A : !A.length ? B : norm(pairs(A).concat(pairs(B))));
function sub(A, B) { // A \ B
  if (!A.length || !B.length) return A;
  const out = []; let j = 0;
  for (let i = 0; i < A.length; i += 2) {
    let a = A[i]; const b = A[i + 1];
    while (j < B.length && B[j + 1] <= a) j += 2;
    let k = j;
    while (k < B.length && B[k] < b) {
      if (B[k] > a) out.push(a, B[k]);
      if (B[k + 1] >= b) { a = b; break; }
      a = B[k + 1] > a ? B[k + 1] : a; k += 2;
    }
    if (a < b) out.push(a, b);
  }
  return out;
}
function inter(A, B) { // A ∩ B
  const out = []; let i = 0, j = 0;
  while (i < A.length && j < B.length) {
    const a = A[i] > B[j] ? A[i] : B[j], b = A[i + 1] < B[j + 1] ? A[i + 1] : B[j + 1];
    if (a < b) out.push(a, b);
    if (A[i + 1] < B[j + 1]) i += 2; else j += 2;
  }
  return out;
}
function after(A, x) { // index of the first interval with b > x
  let lo = 0, hi = A.length / 2;
  while (lo < hi) { const m = (lo + hi) >> 1; if (A[2 * m + 1] <= x) lo = m + 1; else hi = m; }
  return lo;
}
const covers = (A, a, b) => { const i = after(A, a); return 2 * i < A.length && A[2 * i] <= a && A[2 * i + 1] >= b; };
const overlaps = (A, a, b) => { const i = after(A, a); return 2 * i < A.length && A[2 * i] < b; };
const total = (A) => { let s = 0n; for (let i = 0; i < A.length; i += 2) s += A[i + 1] - A[i]; return s; };
// whole aligned cells of 2^c keys inside the set
const cellsIn = (A, c) => { const C = BigInt(c), U = 1n << C; let s = 0n; for (let i = 0; i < A.length; i += 2) { const a = (A[i] + U - 1n) >> C, b = A[i + 1] >> C; if (b > a) s += b - a; } return s; };
const big = (x) => BigInt(x);
const fromNumbers = (A) => { const o = []; for (const x of A) o.push(BigInt(x)); return o; };   // from a ../lib/bprx.js set (grain 1)

// ---------- bits ----------
const bitlen = (v) => (v === 0n ? 0 : v.toString(2).length);
const tz = (v) => { if (v === 0n) return 1 << 20; let n = 0; while (!((v >> BigInt(n)) & 1n)) n++; return n; };
function putVar(out, v) { v = BigInt(v); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); }
function getVar(buf, p) { // a Number when it fits, else throws (use getVarBig)
  const v = getVarBig(buf, p);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('bset: number too large');
  return Number(v);
}
function getVarBig(buf, p) {
  let v = 0n, s = 0n, b;
  do { if (p.i >= buf.length || s > 512n) throw new Error('bset: truncated number'); b = buf[p.i++]; v |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
  if (b === 0 && s > 7n) throw new Error('bset: non-minimal number');   // minimal LEB128 only (section 2)
  return v;
}
class BitW {
  constructor() { this.out = []; this.cur = 0; this.n = 0; }
  bit(b) { this.cur = (this.cur << 1) | b; if (++this.n === 8) { this.out.push(this.cur); this.cur = 0; this.n = 0; } }
  zeros(k) { for (let i = 0; i < k; i++) this.bit(0); }
  bits(v, k) { for (let i = k - 1; i >= 0; i--) this.bit(Number((v >> BigInt(i)) & 1n)); }
  bytes() { const o = this.out.slice(); if (this.n) o.push(this.cur << (8 - this.n)); return Buffer.from(o); }
}
class BitR {
  constructor(buf, byte) { this.buf = buf; this.pos = byte * 8; this.lim = buf.length * 8; }
  bit() { if (this.pos >= this.lim) throw new Error('bset: truncated'); const b = (this.buf[this.pos >> 3] >> (7 - (this.pos & 7))) & 1; this.pos++; return b; }
  zeros(max) { let z = 0; while (!this.bit()) if (++z > max) throw new Error('bset: value too large'); return z; }
  bits(k) { let v = 0n; for (let i = 0; i < k; i++) v = (v << 1n) | BigInt(this.bit()); return v; }
  end() { // the next byte; the padding bits up to it MUST be zero
    while (this.pos & 7) if (this.bit()) throw new Error('bset: padding bits not zero');
    return this.pos / 8;
  }
}
// code c: 0..127 Exp-Golomb of order c, 128..254 Rice of order c - 128
function codePut(w, v, c) {
  if (c >= 128) { const k = c - 128, q = v >> BigInt(k); w.zeros(Number(q)); w.bit(1); w.bits(v, k); return; }
  const x = v + (1n << BigInt(c)), n = bitlen(x);
  w.zeros(n - 1 - c); w.bits(x, n);
}
function codeGet(r, c, maxBits) {
  if (c >= 128) { const k = c - 128, q = r.zeros(1 << 20); return (BigInt(q) << BigInt(k)) | r.bits(k); }
  const z = r.zeros(maxBits), n = z + c + 1;
  return ((1n << BigInt(n - 1)) | r.bits(n - 1)) - (1n << BigInt(c));
}
function codeCost(vals, c) {
  let s = 0;
  if (c >= 128) { const k = BigInt(c - 128); for (const v of vals) { const q = v >> k; if (q > 1000000n) return Infinity; s += Number(q) + 1 + c - 128; } return s; }
  const P = 1n << BigInt(c);
  for (const v of vals) s += 2 * bitlen(v + P) - 1 - c;
  return s;
}
function bestCode(vals, maxK) {
  let best = 0, cost = Infinity;
  for (let k = 0; k <= maxK; k++) for (const c of [k, 128 + k]) { const x = codeCost(vals, c); if (x < cost) { cost = x; best = c; } }
  return [best, cost];
}

// ---------- the codec ----------
function encodeSet(A, bits) {
  const head = [];
  if (!A.length) { putVar(head, 0); return Buffer.from(head); }
  let u = bits;
  for (const x of A) { const t = tz(x); if (t < u) u = t; }
  const U = BigInt(u), gaps = [], lens = [], cells = [];
  let prev = -1n, ncells = 0n;
  for (let i = 0; i < A.length; i += 2) {
    const a = A[i], b = A[i + 1];
    gaps.push(prev < 0n ? a >> U : ((a - prev) >> U) - 1n);
    lens.push(((b - a) >> U) - 1n);
    ncells += (b - a) >> U;
    prev = b;
  }
  const maxK = Math.min(bits - u + 1, 126);
  const [kg, cg] = bestCode(gaps, maxK), [kl, cl] = bestCode(lens, maxK);
  let mode = 'iv', kc = 0, cc = Infinity;
  if (ncells <= BigInt(4 * gaps.length)) {
    prev = -1n;
    for (let i = 0; i < A.length; i += 2) {
      const a = A[i], b = A[i + 1];
      cells.push(prev < 0n ? a >> U : (a - prev) >> U);
      for (let x = a + (1n << U); x < b; x += 1n << U) cells.push(0n);
      prev = b;
    }
    [kc, cc] = bestCode(cells, maxK);
    if (cc < cg + cl) mode = 'cells';
  }
  const w = new BitW();
  if (mode === 'cells') for (const v of cells) codePut(w, v, kc);
  else for (let i = 0; i < gaps.length; i++) { codePut(w, gaps[i], kg); codePut(w, lens[i], kl); }
  putVar(head, 1);
  head.push(u); putVar(head, mode === 'cells' ? cells.length : gaps.length);
  head.push(mode === 'cells' ? kc : kg, mode === 'cells' ? 255 : kl);
  return Buffer.concat([Buffer.from(head), w.bytes()]);
}
// lim: the most intervals in all (a few bytes of Rice code can claim millions)
function decodeSet(buf, p, bits, lim = 1 << 22) {
  const nt = getVar(buf, p);
  if (nt > 64) throw new Error('bset: too many tiers');
  const M = 1n << BigInt(bits);
  let all = [], count = 0;
  for (let t = 0; t < nt; t++) {
    if (p.i + 4 > buf.length) throw new Error('bset: truncated');
    const u = buf[p.i++], n = getVar(buf, p), kg = buf[p.i++], kl = buf[p.i++];
    if (u > bits) throw new Error('bset: unit past the space');
    if (n > (buf.length - p.i) * 8) throw new Error('bset: count past the data');
    if ((count += n) > lim) throw new Error('bset: too many intervals');
    if ((kg > 254) || (kl > 254 && kl !== 255) || kg === 255) throw new Error('bset: bad code');
    const U = BigInt(u), r = new BitR(buf, p.i), tier = [];
    let prev = -1n;
    for (let i = 0; i < n; i++) {
      let a, b;
      if (kl === 255) { const g = codeGet(r, kg, bits + 2); a = prev < 0n ? g << U : prev + (g << U); b = a + (1n << U); }
      else { const g = codeGet(r, kg, bits + 2); a = prev < 0n ? g << U : prev + ((g + 1n) << U); b = a + ((codeGet(r, kl, bits + 2) + 1n) << U); }
      if (b > M) throw new Error('bset: interval past the space');
      prev = b; tier.push([a, b]);
    }
    p.i = r.end();
    const T = norm(tier);
    if (all.length && inter(all, T).length) throw new Error('bset: tiers overlap');
    all = union(all, T);
  }
  return all;
}

module.exports = {
  EMPTY, norm, pairs, union, sub, inter, covers, overlaps, total, cellsIn, big, fromNumbers,
  bitlen, tz, putVar, getVar, getVarBig, encodeSet, decodeSet,
};
