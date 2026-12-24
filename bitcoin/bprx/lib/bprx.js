// BPRX v1 (Bitcoin Puzzle Range eXchange, bitcoin/puzzle/BPRX.md): pools publish which keys they searched as signed
// records, others follow them and skip those keys. This file is the protocol only: sets of keys, their codec, records,
// a follower's chain. Plain Node, no packages.
//
// A set is a Float64Array of canonical half-open intervals [a0, b0, a1, b1, ...] (sorted, disjoint, never adjacent),
// in "grain" units of 2^g keys from the space's base, g = grainOf(bits) = max(0, bits - 52): every value is then an
// exact Number (no BigInt: a set of millions of intervals as BigInt pairs costs a gigabyte of heap and 30x the time).
// The wire form is in keys (tier units are absolute powers of two), so grain is this reader's choice: a tier finer than
// the grain (non-aligned intervals of another pool) is read exactly and rounded to whole grains, inward for keys added
// (never claim more than was searched) and outward for keys taken back.
'use strict';
const crypto = require('crypto');

const P2 = []; for (let i = 0; i <= 64; i++) P2.push(2 ** i);
const MAXV = P2[53];
const grainOf = (bits) => Math.max(0, bits - 52);
const EMPTY = new Float64Array(0);

// ---------- sets ----------
// from any list of [a, b) pairs (b > a; overlapping, adjacent, unsorted): the canonical set
function normalize(pairs) {
  const P = pairs.filter((x) => x[1] > x[0]).sort((x, y) => x[0] - y[0]), out = [];
  for (const [a, b] of P) {
    if (out.length && a <= out[out.length - 1]) { if (b > out[out.length - 1]) out[out.length - 1] = b; } else out.push(a, b);
  }
  return Float64Array.from(out);
}
// A ∪ B, both canonical: one linear merge
function union(A, B) {
  if (!B.length) return A;
  if (!A.length) return B;
  const out = new Float64Array(A.length + B.length);
  let i = 0, j = 0, n = 0;
  while (i < A.length || j < B.length) {
    let a, b;
    if (j >= B.length || (i < A.length && A[i] <= B[j])) { a = A[i]; b = A[i + 1]; i += 2; } else { a = B[j]; b = B[j + 1]; j += 2; }
    if (n && a <= out[n - 1]) { if (b > out[n - 1]) out[n - 1] = b; } else { out[n++] = a; out[n++] = b; }
  }
  return out.slice(0, n);
}
// A \ B
function subtract(A, B) {
  if (!A.length || !B.length) return A;
  const out = [];
  let j = 0;
  for (let i = 0; i < A.length; i += 2) {
    let a = A[i];
    const b = A[i + 1];
    while (j < B.length && B[j + 1] <= a) j += 2;
    let k = j;
    while (k < B.length && B[k] < b) {
      if (B[k] > a) out.push(a, B[k]);
      a = Math.max(a, B[k + 1]);
      if (a >= b) break;
      k += 2;
    }
    if (a < b) out.push(a, b);
  }
  return Float64Array.from(out);
}
// state after a record: (S ∪ add) \ del
const apply = (S, add, del) => subtract(union(S, add), del);
// keys (in grains) the set holds; exact while under 2^53
function total(A) { let s = 0; for (let i = 0; i < A.length; i += 2) s += A[i + 1] - A[i]; return s; }
// index (in intervals) of the first interval that ends after x
function after(A, x) {
  let lo = 0, hi = A.length >> 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (A[2 * m + 1] <= x) lo = m + 1; else hi = m; }
  return lo;
}
// [a, b) wholly inside the set / touching it at all / how much of it is inside
function covers(A, a, b) { const i = after(A, a); return 2 * i < A.length && A[2 * i] <= a && A[2 * i + 1] >= b; }
function overlaps(A, a, b) { const i = after(A, a); return 2 * i < A.length && A[2 * i] < b; }
function inside(A, a, b) {
  let s = 0;
  for (let i = 2 * after(A, a); i < A.length && A[i] < b; i += 2) s += Math.min(b, A[i + 1]) - Math.max(a, A[i]);
  return s;
}
const toPairs = (A) => { const o = []; for (let i = 0; i < A.length; i += 2) o.push([A[i], A[i + 1]]); return o; };
const same = (A, B) => A.length === B.length && A.every((x, i) => x === B[i]);

// ---------- numbers: varints and a bit stream ----------
function bitlen(v) { return v === 0 ? 0 : v < P2[32] ? 32 - Math.clz32(v) : 32 + bitlen(Math.floor(v / P2[32])); }
function tz(v) { // trailing zero bits of a Number below 2^53; 0 has 1024
  if (v === 0) return 1024;
  const lo = v % P2[32];
  if (lo) return 31 - Math.clz32(lo & -lo);
  const hi = Math.floor(v / P2[32]);
  return 32 + (31 - Math.clz32(hi & -hi));
}
function putVar(out, v) { // LEB128 of a Number (< 2^53) or a BigInt
  if (typeof v === 'bigint') { do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return; }
  do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v);
}
function getVar(buf, p) {
  let v = 0, m = 1, b;
  do {
    if (p.i >= buf.length) throw new Error('bprx: truncated');
    b = buf[p.i++]; v += (b & 0x7f) * m; m *= 128;
    if (v >= MAXV || m > P2[63]) throw new Error('bprx: number too large');
  } while (b & 0x80);
  return v;
}
function getVarBig(buf, p) {
  let v = 0n, s = 0n, b;
  do { if (p.i >= buf.length || s > 512n) throw new Error('bprx: bad number'); b = buf[p.i++]; v |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
  return v;
}
class BitW {
  constructor(cap = 256) { this.buf = new Uint8Array(cap); this.pos = 0; }
  room(n) {
    const need = Math.ceil((this.pos + n) / 8) + 1;
    if (need > this.buf.length) { let c = this.buf.length * 2; while (c < need) c *= 2; const b = new Uint8Array(c); b.set(this.buf); this.buf = b; }
  }
  zeros(n) { this.room(n); this.pos += n; }
  bits(v, n) { // 0 <= v < 2^n, n <= 53, high bit first
    this.room(n);
    while (n > 0) {
      const free = 8 - (this.pos & 7), take = free < n ? free : n, sh = n - take, hi = sh ? Math.floor(v / P2[sh]) : v;
      v -= hi * P2[sh];
      this.buf[this.pos >>> 3] |= hi << (free - take);
      this.pos += take; n -= take;
    }
  }
  bytes() { return Buffer.from(this.buf.buffer, 0, Math.ceil(this.pos / 8)); }
}
class BitR {
  constructor(buf, at) { this.buf = buf; this.pos = at * 8; this.lim = buf.length * 8; }
  bits(n) {
    if (this.pos + n > this.lim) throw new Error('bprx: truncated');
    let v = 0;
    while (n > 0) {
      const avail = 8 - (this.pos & 7), take = avail < n ? avail : n;
      v = v * P2[take] + ((this.buf[this.pos >>> 3] >> (avail - take)) & ((1 << take) - 1));
      this.pos += take; n -= take;
    }
    return v;
  }
  bigBits(n) { let v = 0n; while (n > 0) { const k = Math.min(n, 48); v = (v << BigInt(k)) | BigInt(this.bits(k)); n -= k; } return v; }
  zeros() { // zero bits up to the next 1, which is read too
    let z = 0;
    for (;;) {
      if (this.pos >= this.lim) throw new Error('bprx: truncated');
      const off = this.pos & 7, v = (this.buf[this.pos >>> 3] << off) & 0xff;
      if (!v) { z += 8 - off; this.pos += 8 - off; continue; }
      const lead = Math.clz32(v) - 24;
      this.pos += lead + 1;
      return z + lead;
    }
  }
  end() { return Math.ceil(this.pos / 8); }
}
// A code byte c: c < 128 Exp-Golomb of order c (heavy tails: odd intervals, mixed sizes); c >= 128 Rice of order
// c - 128 (geometric gaps: random aligned blocks). Both start with zeros ended by a 1
function codePut(w, v, c) {
  if (c >= 128) { const k = c - 128, q = Math.floor(v / P2[k]); w.zeros(q); w.bits(1, 1); w.bits(v - q * P2[k], k); return; }
  const x = v + P2[c], n = bitlen(x);
  w.zeros(n - 1 - c); w.bits(x, n);
}
function codeGet(r, c) {
  const z = r.zeros();
  if (c >= 128) { const k = c - 128; if (k > 52 || z >= P2[53 - k]) throw new Error('bprx: value too large'); return z * P2[k] + r.bits(k); }
  const n = z + c + 1;
  if (n > 53) throw new Error('bprx: value too large');
  return P2[n - 1] + r.bits(n - 1) - P2[c];
}
function codeGetBig(r, c) {
  const z = r.zeros();
  if (z > 4096) throw new Error('bprx: value too large');
  if (c >= 128) { const k = c - 128; return (BigInt(z) << BigInt(k)) | r.bigBits(k); }
  const n = z + c + 1;
  return ((1n << BigInt(n - 1)) | r.bigBits(n - 1)) - (1n << BigInt(c));
}
// bits each code would cost for a list of values, from a histogram of (bit length, top 5 bits): exact for Rice when the
// top bits reach past k, else the middle of the bucket; Exp-Golomb off by at most 2 bits on rare carries
class Hist {
  constructor() { this.h = new Map(); }
  add(v, times = 1) {
    const L = bitlen(v), t = L <= 5 ? v : Math.floor(v / P2[L - 5]), key = L * 64 + t;
    this.h.set(key, (this.h.get(key) || 0) + times);
  }
  eg(k) {
    let c = 0;
    for (const [key, n] of this.h) {
      const L = Math.floor(key / 64), t = key % 64;
      let len;
      if (L <= k) len = k + 1;
      else if (L <= 5) len = bitlen(t + P2[k]);
      else len = L - k <= 5 && t >= (P2[L] - P2[k]) / P2[L - 5] ? L + 1 : L;
      if (len > 53) return Infinity;
      c += n * (2 * len - 1 - k);
    }
    return c;
  }
  rice(k) {
    let c = 0;
    for (const [key, n] of this.h) {
      const L = Math.floor(key / 64), t = key % 64, sh = Math.max(0, L - 5);
      const q = sh <= k ? Math.floor(t / P2[k - sh]) : (t + 0.5) * P2[sh - k] - 0.5;
      if (q > 1e6) return Infinity;
      c += n * (q + 1 + k);
    }
    return c;
  }
  best() { // [code, bits]
    let b = 0, bc = Infinity;
    for (let k = 0; k <= 51; k++) { const c = this.eg(k); if (c < bc) { bc = c; b = k; } }
    for (let k = 0; k <= 52; k++) { const c = this.rice(k); if (c < bc) { bc = c; b = 128 + k; } }
    return [b, bc];
  }
}

// ---------- the set codec ----------
// set   := varint tiers, tier*
// tier  := u8 u (absolute: 2^u keys), varint count, u8 gap code, u8 len code, bits (padded to a byte)
// intervals mode: per interval a gap (first: a >> u; later: ((a - previous b) >> u) - 1), then a length ((b - a) >> u) - 1
// cells mode (len code 255): per unit cell a gap ((a - previous end) >> u; first: a >> u), 0 = next to the one before
// The set is the union of its tiers. The encoder puts each interval in the tier of the coarsest "natural" unit it divides
// by (a unit whose count jumps over the one below) and per tier takes the cheapest code and mode.
//
// Everything below works on streams of intervals, so a set of any size is read, merged and written without being held:
// a stream has next() -> true with this.a, this.b (grains) set, or false at its end; sorted by a, and canonical once
// passed through UnionIter.

// limits on a set read from another pool (a few bytes of Rice code can claim millions of intervals): intervals in all,
// and those finer than the grain (each costs BigInt work). A reader's memory for a set is set by Packed (~2.3 B an
// interval), not by these
const LIMITS = { intervals: 1 << 26, fine: 1 << 16 };

class ArrayIter {
  constructor(A) { this.A = A; this.i = 0; this.a = 0; this.b = 0; }
  next() { if (this.i >= this.A.length) return false; this.a = this.A[this.i]; this.b = this.A[this.i + 1]; this.i += 2; return true; }
}
// one tier of an encoded set, read lazily. A tier finer than the grain is read exactly in BigInt and rounded to grains
// (inward: whole grains only; outward: every grain touched); an interval rounded to nothing is passed over
class TierIter {
  constructor(buf, t, bits, round) {
    this.g = grainOf(bits); this.M = P2[bits - this.g]; this.r = new BitR(buf, 0); this.r.pos = t.at;
    this.n = t.n; this.i = 0; this.kg = t.kg; this.kl = t.kl; this.cells = t.kl === 255; this.fine = t.uw < this.g;
    this.a = 0; this.b = 0;
    if (this.fine) { this.U = BigInt(t.uw); this.G = BigInt(this.g); this.MB = 1n << BigInt(bits); this.prev = -1n; this.inward = round === 'in'; this.pa = null; this.pb = null; } else { this.U = P2[t.uw - this.g]; this.prev = -1; }
  }
  next() {
    const r = this.r;
    while (this.i < this.n) {
      this.i++;
      if (!this.fine) {
        const U = this.U, gap = codeGet(r, this.kg);
        let a, b;
        if (this.cells) { a = this.prev < 0 ? gap * U : this.prev + gap * U; b = a + U; } else { a = this.prev < 0 ? gap * U : this.prev + (gap + 1) * U; b = a + (codeGet(r, this.kl) + 1) * U; }
        if (b > this.M) throw new Error('bprx: interval past the space');
        this.prev = b; this.a = a; this.b = b;
        return true;
      }
      const U = this.U, gap = codeGetBig(r, this.kg);
      let a, b;
      if (this.cells) { a = this.prev < 0n ? gap << U : this.prev + (gap << U); b = a + (1n << U); } else { a = this.prev < 0n ? gap << U : this.prev + ((gap + 1n) << U); b = a + ((codeGetBig(r, this.kl) + 1n) << U); }
      if (b > this.MB) throw new Error('bprx: interval past the space');
      this.prev = b;
      // runs of the tier merged before rounding: cells or intervals next to each other count as one
      if (this.pa != null && a === this.pb) { this.pb = b; continue; }
      const had = this.pa != null, oa = this.pa, ob = this.pb;
      this.pa = a; this.pb = b;
      if (had && this.round(oa, ob)) return true;
    }
    if (this.fine && this.pa != null) { const oa = this.pa, ob = this.pb; this.pa = null; if (this.round(oa, ob)) return true; }
    return false;
  }
  round(a, b) {
    const G = this.G, up = (x) => Number((x + (1n << G) - 1n) >> G), dn = (x) => Number(x >> G);
    const ra = this.inward ? up(a) : dn(a), rb = this.inward ? dn(b) : up(b);
    if (ra < rb) { this.a = ra; this.b = rb; return true; }
    return false;
  }
}
// the union of streams, canonical (overlapping and adjacent intervals merged): a heap of the streams by their a
class UnionIter {
  constructor(its) {
    this.h = [];
    for (const it of its) if (it.next()) this.push(it);
    this.a = 0; this.b = 0;
  }
  push(it) { const h = this.h; h.push(it); let i = h.length - 1; while (i) { const p = (i - 1) >> 1; if (h[p].a <= it.a) break; h[i] = h[p]; i = p; } h[i] = it; }
  pop() {
    const h = this.h, top = h[0], last = h.pop();
    if (h.length) { let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i, ma = last.a; if (l < h.length && h[l].a < ma) { m = l; ma = h[l].a; } if (r < h.length && h[r].a < ma) m = r; if (m === i) break; h[i] = h[m]; i = m; } h[i] = last; }
    return top;
  }
  next() {
    if (!this.h.length) return false;
    let it = this.pop();
    const a = it.a;
    let b = it.b;
    if (it.next()) this.push(it);
    while (this.h.length && this.h[0].a <= b) { it = this.pop(); if (it.b > b) b = it.b; if (it.next()) this.push(it); }
    this.a = a; this.b = b;
    return true;
  }
}
// A \ B, both canonical
class SubIter {
  constructor(A, B) { this.A = A; this.B = B; this.has = false; this.bHas = B.next(); this.ca = 0; this.cb = 0; this.a = 0; this.b = 0; }
  next() {
    for (;;) {
      if (!this.has) { if (!this.A.next()) return false; this.ca = this.A.a; this.cb = this.A.b; this.has = true; }
      while (this.bHas && this.B.b <= this.ca) this.bHas = this.B.next();
      if (!this.bHas || this.B.a >= this.cb) { this.a = this.ca; this.b = this.cb; this.has = false; return true; }
      if (this.B.a > this.ca) {
        this.a = this.ca; this.b = this.B.a;
        if (this.B.b >= this.cb) this.has = false; else this.ca = this.B.b;
        return true;
      }
      if (this.B.b >= this.cb) this.has = false; else this.ca = this.B.b;
    }
  }
}
// a stream into a set (Float64Array)
function materialize(it) {
  let A = new Float64Array(64), n = 0;
  while (it.next()) {
    if (n + 2 > A.length) { const B = new Float64Array(A.length * 2); B.set(A); A = B; }
    A[n++] = it.a; A[n++] = it.b;
  }
  return A.slice(0, n);
}
// an encoded set: read once to check every value and find where each tier starts (nothing is kept), then streams of
// it as often as asked. lim: LIMITS, or null for our own records
function setStream(buf, p, bits, round = 'in', lim = LIMITS) {
  const g = grainOf(bits), nt = getVar(buf, p), tiers = [];
  if (nt > 64) throw new Error('bprx: too many tiers');
  let all = 0, fine = 0;
  for (let t = 0; t < nt; t++) {
    if (p.i + 4 > buf.length) throw new Error('bprx: truncated');
    const uw = buf[p.i++], n = getVar(buf, p), kg = buf[p.i++], kl = buf[p.i++];
    if (uw > bits) throw new Error('bprx: unit past the space');
    if (n > (buf.length - p.i) * 8) throw new Error('bprx: count past the data');
    all += n; if (uw < g) fine += n;
    if (lim && (all > lim.intervals || fine > lim.fine)) throw new Error('bprx: a set past the limits (' + all + ' intervals, ' + fine + ' finer than the grain)');
    const td = { uw, n, kg, kl, at: p.i * 8 }, it = new TierIter(buf, td, bits, round);
    while (it.next());
    p.i = it.r.end();
    tiers.push(td);
  }
  return { intervals: all, iter: () => new UnionIter(tiers.map((t) => new TierIter(buf, t, bits, round))) };
}
// the set at buf[p.i...] in grains of the space of `bits` (round and lim as setStream). Throws on anything malformed,
// outside the space or past the limits
function decodeSet(buf, p, bits, round = 'in', lim = LIMITS) { return materialize(setStream(buf, p, bits, round, lim).iter()); }
// a set given as a stream factory (each call a new stream of the same canonical set), written in three passes (units,
// histograms, bits): what it costs is the output
function encodeStream(make, bits) {
  const g = grainOf(bits), maxU = bits - g, cnt = new Float64Array(maxU + 1);
  const unit = (a, b) => Math.min(tz(a), tz(b), maxU);
  let it = make(), total = 0;
  while (it.next()) { cnt[unit(it.a, it.b)]++; total++; }
  const head = [];
  if (!total) { putVar(head, 0); return Buffer.from(head); }
  const nat = [];
  for (let u = 0; u <= maxU; u++) if (cnt[u]) { if (!nat.length) nat.push(u); else if (cnt[u] > 4 * cnt[u - 1] + 16) nat.push(u); }
  const pick = new Int16Array(maxU + 1);
  for (let u = 0; u <= maxU; u++) { let t = nat[0]; for (const x of nat) if (x <= u) t = x; pick[u] = t; }
  const T = new Map();
  for (const u of nat) T.set(u, { u, U: P2[u], hg: new Hist(), hl: new Hist(), hc: new Hist(), prev: -1, n: 0, cells: 0 });
  // pass 2: each tier's values, counted
  it = make();
  while (it.next()) {
    const t = T.get(pick[unit(it.a, it.b)]), gap = t.prev < 0 ? it.a / t.U : (it.a - t.prev) / t.U - 1, len = (it.b - it.a) / t.U - 1;
    t.hg.add(gap); t.hl.add(len); t.hc.add(t.n ? gap + 1 : gap);
    if (len > 0) t.hc.add(0, len);
    t.cells += 1 + len; t.n++; t.prev = it.b;
  }
  const tiers = [...T.values()].filter((t) => t.n);
  for (const t of tiers) {
    const [kg, bg] = t.hg.best(), [kl, bl] = t.hl.best(), [kc, bc] = t.cells <= 4 * t.n ? t.hc.best() : [0, Infinity];
    t.mode = bc < bg + bl ? 'cells' : 'iv'; t.kg = t.mode === 'cells' ? kc : kg; t.kl = kl;
    t.w = new BitW(Math.ceil(Math.min(bc, bg + bl) / 8) + 16); t.prev = -1; t.j = 0;
  }
  // pass 3: the bits
  it = make();
  while (it.next()) {
    const t = T.get(pick[unit(it.a, it.b)]), gap = t.prev < 0 ? it.a / t.U : (it.a - t.prev) / t.U - 1, len = (it.b - it.a) / t.U - 1;
    if (t.mode === 'cells') { codePut(t.w, t.j ? gap + 1 : gap, t.kg); for (let m = 0; m < len; m++) codePut(t.w, 0, t.kg); } else { codePut(t.w, gap, t.kg); codePut(t.w, len, t.kl); }
    t.prev = it.b; t.j++;
  }
  putVar(head, tiers.length);
  const parts = [Buffer.from(head)];
  for (const t of tiers) { const hd = [g + t.u]; putVar(hd, t.mode === 'cells' ? t.cells : t.n); hd.push(t.kg, t.mode === 'cells' ? 255 : t.kl); parts.push(Buffer.from(hd), t.w.bytes()); }
  return Buffer.concat(parts);
}
// A: a canonical set in grains of the space of `bits`; the bytes
const encodeSet = (A, bits) => encodeStream(() => new ArrayIter(A), bits);

// ---------- Packed: a set held for lookups at ~2.3 bytes an interval ----------
// Blocks of 256 intervals, each in its own unit and Rice codes, with the block's first start, last end and bit offset
// kept apart: "does [a, b) touch the set" is a binary search over the blocks and at most one block read (~20 µs).
// Built from a canonical stream; its arrays move between threads without a copy (parts()).
const PB = 256;
class Packed {
  constructor(o) { Object.assign(this, o); this.blocks = this.first.length; }
  static build(it) {
    const w = new BitW(1 << 16), first = [], lastEnd = [], bit = [], meta = [], cnt = [];
    const blk = new Float64Array(2 * PB);
    let k = 0, n = 0, total = 0;
    const flush = () => {
      if (!k) return;
      let u = 52;
      for (let i = 0; i < k; i++) u = Math.min(u, tz(blk[i]));
      const U = P2[u];
      let sg = 0, sl = 0;
      for (let i = 2; i < k; i += 2) sg += (blk[i] - blk[i - 1]) / U - 1;
      for (let i = 0; i < k; i += 2) sl += (blk[i + 1] - blk[i]) / U - 1;
      const kOf = (s, m) => (m && s / m >= 1 ? Math.min(52, Math.floor(Math.log2(s / m))) : 0);
      const kg = kOf(sg, k / 2 - 1), kl = kOf(sl, k / 2);
      first.push(blk[0]); lastEnd.push(blk[k - 1]); bit.push(w.pos); meta.push(u, kg, kl); cnt.push(k / 2);
      for (let i = 0; i < k; i += 2) {
        if (i) codePut(w, (blk[i] - blk[i - 1]) / U - 1, 128 + kg);
        codePut(w, (blk[i + 1] - blk[i]) / U - 1, 128 + kl);
      }
      k = 0;
    };
    while (it.next()) { blk[k++] = it.a; blk[k++] = it.b; n++; total += it.b - it.a; if (k === 2 * PB) flush(); }
    flush();
    return new Packed({ buf: new Uint8Array(w.bytes()), first: Float64Array.from(first), lastEnd: Float64Array.from(lastEnd), bit: Float64Array.from(bit), meta: Uint8Array.from(meta), cnt: Uint16Array.from(cnt), n, total });
  }
  parts() { return { buf: this.buf, first: this.first, lastEnd: this.lastEnd, bit: this.bit, meta: this.meta, cnt: this.cnt, n: this.n, total: this.total }; }
  transfer() { return [this.buf.buffer, this.first.buffer, this.lastEnd.buffer, this.bit.buffer, this.meta.buffer, this.cnt.buffer]; }
  // the block holding the last start before x, or -1
  block(x) { let lo = 0, hi = this.blocks; while (lo < hi) { const m = (lo + hi) >> 1; if (this.first[m] < x) lo = m + 1; else hi = m; } return lo - 1; }
  // each interval of block i: f(a, b) until it returns true
  scan(i, f) {
    const r = new BitR(this.buf, 0); r.pos = this.bit[i];
    const U = P2[this.meta[3 * i]], kg = 128 + this.meta[3 * i + 1], kl = 128 + this.meta[3 * i + 2];
    let a = this.first[i], b = 0;
    for (let j = 0; j < this.cnt[i]; j++) {
      if (j) a = b + (codeGet(r, kg) + 1) * U;
      b = a + (codeGet(r, kl) + 1) * U;
      if (f(a, b)) return true;
    }
    return false;
  }
  overlaps(a, b) {
    const i = this.block(b);
    if (i < 0) return false;
    if (i > 0 && this.lastEnd[i - 1] > a) return true;
    let hit = false;
    this.scan(i, (x, y) => { if (x >= b) return true; if (y > a) { hit = true; return true; } return false; });
    return hit;
  }
  iter() {
    const self = this; let i = 0, j = 0, r = null, U = 0, kg = 0, kl = 0;
    return { a: 0, b: 0, next() {
      if (i >= self.blocks) return false;
      if (j === 0) { r = new BitR(self.buf, 0); r.pos = self.bit[i]; U = P2[self.meta[3 * i]]; kg = 128 + self.meta[3 * i + 1]; kl = 128 + self.meta[3 * i + 2]; this.a = self.first[i]; } else this.a = this.b + (codeGet(r, kg) + 1) * U;
      this.b = this.a + (codeGet(r, kl) + 1) * U;
      if (++j === self.cnt[i]) { j = 0; i++; }
      return true;
    } };
  }
}
const EMPTY_PACKED = Packed.build(new ArrayIter(new Float64Array(0)));

// ---------- records ----------
// "BPRX1", u8 type (1 snapshot, 2 delta, 3 end), 32 src (Ed25519 public key), var N (0: 20 B target hash160, u8 bits,
// var base), var seq, 32 prev, var time, var sections, per section: var tag, var length, bytes (tags ascending, each
// once), 64 sig: Ed25519 over id = tagged_hash("BPRX/record", every byte before sig).
// Tags: even = critical (a reader that does not know one cannot keep the state: it stops), odd = information (skipped).
const MAGIC = Buffer.from('BPRX1');
const TYPE = { snapshot: 1, delta: 2, end: 3 }, TYPE_NAME = { 1: 'snapshot', 2: 'delta', 3: 'end' };
const TAG = { marks: 1, add: 2, proven: 3, del: 4, next: 5 };
// the largest record read by default (a delta); a snapshot's reader gives its own cap (o.max), our own files none
const MAX_RECORD = 64 * 1024 * 1024;
const ZERO32 = Buffer.alloc(32);
const sha256 = (...b) => crypto.createHash('sha256').update(Buffer.concat(b)).digest();
const TAG_RECORD = sha256(Buffer.from('BPRX/record'));
const recordId = (body) => sha256(TAG_RECORD, TAG_RECORD, body);
const ED_PRIV = Buffer.from('302e020100300506032b657004220420', 'hex'), ED_PUB = Buffer.from('302a300506032b6570032100', 'hex');
// a signer from a 32-byte seed (hex): { pub (32 B), sign(msg) }
function signer(seedHex) {
  const priv = crypto.createPrivateKey({ key: Buffer.concat([ED_PRIV, Buffer.from(seedHex, 'hex')]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { pub: Buffer.from(pub), sign: (m) => crypto.sign(null, m, priv) };
}
const pubKeys = new Map();
function verifySig(pub, msg, sig) {
  const h = pub.toString('hex');
  let k = pubKeys.get(h);
  if (!k) { k = crypto.createPublicKey({ key: Buffer.concat([ED_PUB, pub]), format: 'der', type: 'spki' }); if (pubKeys.size > 1000) pubKeys.clear(); pubKeys.set(h, k); }
  try { return crypto.verify(null, msg, k, sig); } catch (_) { return false; }
}
const bitsOf = (N, space) => (N ? N - 1 : space.bits);
// r: { type, N, space? ({ target: 20 B, bits, base: BigInt }), seq, prev (32 B), time, add, del, extra? } with add/del either
// sets (Float64Array) or their encoded bytes (Buffer); s: signer. The record's bytes
function encodeRecord(r, s) { const body = recordBody(r, s.pub); return Buffer.concat([body, s.sign(recordId(body))]); }
// the bytes before the signature (pub: the source's key); recordId(body) is what is signed
function recordBody(r, pub) {
  const bits = bitsOf(r.N, r.space), h = [];
  if (!(r.N >= 0 && r.N <= 255) || (!r.N && !r.space)) throw new Error('bprx: bad space');
  h.push(TYPE[r.type] || r.type); const head = Buffer.from(h);
  const v1 = []; putVar(v1, r.N);
  if (!r.N) { const t = []; t.push(r.space.bits); putVar(t, BigInt(r.space.base)); v1.push(...r.space.target, ...t); }
  const v2 = []; putVar(v2, r.seq);
  const v3 = []; putVar(v3, r.time);
  // sections by tag: add, del, and any others given as r.extra [[tag, bytes], ...] (marks, later)
  const list = [];
  for (const name of ['add', 'del']) {
    const x = r[name];
    if (x == null || (!Buffer.isBuffer(x) && !x.length && !(name === 'add' && r.type === 'snapshot'))) continue;
    list.push([TAG[name], Buffer.isBuffer(x) ? x : encodeSet(x, bits)]);
  }
  for (const [tag, data] of r.extra || []) list.push([tag, Buffer.from(data)]);
  list.sort((x, y) => x[0] - y[0]);
  const secs = [];
  for (const [tag, data] of list) { const sh = []; putVar(sh, tag); putVar(sh, data.length); secs.push(Buffer.from(sh), data); }
  const ns = []; putVar(ns, list.length);
  return Buffer.concat([MAGIC, head, pub, Buffer.from(v1), Buffer.from(v2), r.prev || ZERO32, Buffer.from(v3), Buffer.from(ns), ...secs]);
}
// the record in buf (at most o.max bytes, MAX_RECORD by default), its signature checked (ok; o.verify false: not checked, ok undefined). Its sets are decoded only
// when the signature holds (and, with o.src, the record is that source's), within o.limits (LIMITS by default; null for
// our own records); o.sets false: never. Their bytes are in raw.add / raw.del either way
function decodeRecord(buf, o = {}) {
  if (typeof o === 'boolean') o = { sets: o };
  if (!Buffer.isBuffer(buf) || buf.length < MAGIC.length + 1 + 32 + 64 || !buf.subarray(0, 5).equals(MAGIC)) throw new Error('bprx: not a record');
  if (buf.length > (o.max || MAX_RECORD)) throw new Error('bprx: a record past ' + (o.max || MAX_RECORD) + ' bytes');
  const p = { i: 5 }, type = TYPE_NAME[buf[p.i++]];
  if (!type) throw new Error('bprx: unknown type');
  const src = buf.subarray(p.i, p.i + 32); p.i += 32;
  const N = getVar(buf, p);
  let space = null;
  if (!N) { const target = buf.subarray(p.i, p.i + 20); p.i += 20; const bits = buf[p.i++]; space = { target, bits, base: getVarBig(buf, p) }; if (!(bits >= 1 && bits <= 255)) throw new Error('bprx: bad space'); } else if (N > 255) throw new Error('bprx: bad puzzle');
  const bits = bitsOf(N, space);
  const seq = getVar(buf, p), prev = buf.subarray(p.i, p.i + 32); p.i += 32;
  const time = getVar(buf, p), ns = getVar(buf, p);
  const out = { type, src: Buffer.from(src), N, space, seq, prev: Buffer.from(prev), time, add: EMPTY, del: EMPTY, unknown: [], raw: {} };
  let last = -1;
  const sets = [];
  if (ns > 64) throw new Error('bprx: too many sections');
  for (let s = 0; s < ns; s++) {
    const tag = getVar(buf, p), len = getVar(buf, p);
    if (tag <= last) throw new Error('bprx: sections out of order');
    last = tag;
    if (p.i + len > buf.length - 64) throw new Error('bprx: truncated');
    const data = buf.subarray(p.i, p.i + len); p.i += len;
    if (tag === TAG.add || tag === TAG.del) { sets.push([tag, data]); out.raw[tag === TAG.add ? 'add' : 'del'] = data; }
    else if (tag === TAG.marks) out.raw.marks = data;
    else if (tag === TAG.proven) out.raw.proven = data;
    else if (tag === TAG.next) { if (data.length !== 32) throw new Error('bprx: a next key is 32 bytes'); out.next = Buffer.from(data); }
    else out.unknown.push(tag);
  }
  if (p.i !== buf.length - 64) throw new Error('bprx: trailing bytes');
  out.bits = bits;
  out.critical = out.unknown.some((t) => t % 2 === 0);
  if (o.verify === false) return out;
  const body = buf.subarray(0, p.i);
  out.id = recordId(body);
  out.ok = verifySig(out.src, out.id, buf.subarray(p.i));
  // nothing unsigned is decoded: a set's cost is paid only for the source's own bytes
  if (o.sets !== false && out.ok && (!o.src || out.src.equals(o.src))) {
    const lim = o.limits === undefined ? LIMITS : o.limits;
    for (const [tag, data] of sets) {
      const q = { i: 0 }, set = decodeSet(data, q, bits, tag === TAG.add ? 'in' : 'out', lim);
      if (q.i !== data.length) throw new Error('bprx: set length');
      out[tag === TAG.add ? 'add' : 'del'] = set;
    }
  }
  return out;
}

// a record's head from its first bytes (a few hundred are enough): { type, src, N, seq, time }; nothing checked but the form
function recordHead(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 40 || !buf.subarray(0, 5).equals(MAGIC)) throw new Error('bprx: not a record');
  const p = { i: 5 }, type = TYPE_NAME[buf[p.i++]];
  if (!type) throw new Error('bprx: unknown type');
  const src = Buffer.from(buf.subarray(p.i, p.i + 32)); p.i += 32;
  const N = getVar(buf, p);
  if (!N) { p.i += 21; getVarBig(buf, p); }
  const seq = getVar(buf, p); p.i += 32;
  return { type, src, N, seq, time: getVar(buf, p) };
}

// ---------- a follower's copy of one feed ----------
// Takes a snapshot, then deltas in order; anything that does not chain (seq, prev, src, space) or is not signed is
// refused with the reason, and the copy stays as it was.
class Chain {
  constructor(src, N) { this.src = Buffer.from(src); this.N = N; this.seq = 0; this.id = ZERO32; this.set = EMPTY; this.ended = false; this.time = 0; }
  check(r) {
    if (!r.ok) return 'bad signature';
    if (!r.src.equals(this.src)) return 'another source';
    if (r.N !== this.N) return 'another space';
    if (r.critical) return 'a section this reader does not know';
    return null;
  }
  // a snapshot: its seq and prev (the id of the delta it reflects) become the head
  snapshot(r) {
    const e = this.check(r) || (r.type !== 'snapshot' ? 'not a snapshot' : null) || (r.seq < this.seq ? 'older than the copy' : null);
    if (e) return e;
    this.set = r.add; this.seq = r.seq; this.id = r.prev; this.time = r.time; this.ended = false;
    return null;
  }
  next(r) {
    const e = this.check(r) || (this.ended ? 'the feed ended' : null) || (r.type === 'snapshot' ? 'a snapshot' : null)
      || (r.type === 'delta' && r.seq !== this.seq + 1 ? 'seq ' + r.seq + ' after ' + this.seq : null)
      || (r.type === 'end' && r.seq !== this.seq + 1 ? 'end ' + r.seq + ' after ' + this.seq : null)
      || (!r.prev.equals(this.id) ? 'prev does not match' : null);
    if (e) return e;
    if (r.type === 'end') { this.ended = true; return null; }
    this.set = apply(this.set, r.add, r.del); this.seq = r.seq; this.id = r.id; this.time = r.time;
    return null;
  }
}

// ---------- marks: proof of work (BPRX.md section 4) ----------
// A key is a mark of a feed when the first D bits of its hash160 equal the feed's pattern: the first D bits of
// sha256("BPRX/mark" || src || u8 N) (another space: || target hash160 || u8 bits). Engines get it as 8 bytes, the
// first D bits set as the pattern, the rest zero (prefixOf).
let SECP = null;
function secp() {
  if (!SECP) { for (const p of ['./secp.js', '../web/engine/secp.js']) { try { SECP = require(p); break; } catch (_) { /* next */ } } }
  if (!SECP) throw new Error('bprx: secp.js not found');
  return SECP;
}
function markPattern(src, N, D, space) {
  if (!(D >= 8 && D <= 48)) throw new Error('bprx: D is 8 to 48');
  const tail = N ? Buffer.from([N]) : Buffer.concat([space.target, Buffer.from([space.bits])]);
  const h = sha256(Buffer.from('BPRX/mark'), Buffer.from(src), tail), p = Buffer.alloc(8);
  h.copy(p, 0, 0, 8);
  // only the first D bits count
  for (let i = 0; i < 64; i++) if (i >= D) p[i >> 3] &= ~(0x80 >> (i & 7));
  return p;
}
// the first D bits of hash160 (20 bytes) equal the pattern's
function prefixMatch(h160, pattern, D) {
  for (let i = 0; i < D; i++) if (((h160[i >> 3] ^ pattern[i >> 3]) & (0x80 >> (i & 7))) !== 0) return false;
  return true;
}
const hash160Of = (key) => Buffer.from(secp().hash160OfKey(key), 'hex');
const isMark = (key, pattern, D) => prefixMatch(hash160Of(key), pattern, D);

// sorted BigInt values (ranks) as `keys`: varint count, u8 code, gaps (first: value; later: value - previous - 1)
// the code: the cheapest for the gaps (Rice for geometric ones, Exp-Golomb when one is far out), unless given
function encodeKeys(vals, code) {
  const head = []; putVar(head, vals.length);
  if (!vals.length) return Buffer.from(head);
  const gaps = [];
  let prev = -1n;
  for (const v of vals) {
    const g = prev < 0n ? v : v - prev - 1n;
    if (g < 0n) throw new Error('bprx: keys not strictly increasing');
    if (g >= BigInt(MAXV) / 2n) throw new Error('bprx: a key gap past 2^52');
    gaps.push(Number(g)); prev = v;
  }
  if (code == null) { const h = new Hist(); for (const g of gaps) h.add(g); code = h.best()[0]; }
  head.push(code);
  const w = new BitW(64);
  for (const g of gaps) codePut(w, g, code);
  return Buffer.concat([Buffer.from(head), w.bytes()]);
}
function decodeKeys(buf, p, max) {
  const n = getVar(buf, p);
  if (n > max) throw new Error('bprx: too many keys (' + n + ')');
  if (!n) return [];
  if (n > (buf.length - p.i) * 8) throw new Error('bprx: count past the data');
  const code = buf[p.i++], r = new BitR(buf, p.i), out = [];
  let prev = -1n;
  for (let i = 0; i < n; i++) { const g = codeGetBig(r, code); prev = prev < 0n ? g : prev + g + 1n; out.push(prev); }
  p.i = r.end();
  return out;
}
// a marks section: u8 D, then the ranks as keys (Rice of order about D - 1 for an honest feed)
function encodeMarks(D, ranks) { return Buffer.concat([Buffer.from([D]), encodeKeys(ranks)]); }
function decodeMarks(buf, max = 1 << 24) {
  if (!buf || buf.length < 2) throw new Error('bprx: no marks');
  const p = { i: 1 }, ranks = decodeKeys(buf, p, max);
  if (p.i !== buf.length) throw new Error('bprx: marks length');
  return { D: buf[0], ranks };
}
// a set's intervals exactly, in keys (BigInt offsets), whatever its tiers: [[a, b], ...] canonical. For a record's add
// (hours of work: thousands of intervals), never a snapshot
function exactIntervals(buf, bits, maxIntervals = 1 << 22) {
  const p = { i: 0 }, nt = getVar(buf, p), all = [];
  if (nt > 64) throw new Error('bprx: too many tiers');
  for (let t = 0; t < nt; t++) {
    const uw = buf[p.i++], n = getVar(buf, p), kg = buf[p.i++], kl = buf[p.i++];
    if (uw > bits) throw new Error('bprx: unit past the space');
    if (all.length + n > maxIntervals) throw new Error('bprx: a set past the limits');
    const r = new BitR(buf, p.i), U = BigInt(uw), MB = 1n << BigInt(bits), cells = kl === 255;
    let prev = -1n;
    for (let i = 0; i < n; i++) {
      const gap = codeGetBig(r, kg);
      let a, b;
      if (cells) { a = prev < 0n ? gap << U : prev + (gap << U); b = a + (1n << U); } else { a = prev < 0n ? gap << U : prev + ((gap + 1n) << U); b = a + ((codeGetBig(r, kl) + 1n) << U); }
      if (b > MB) throw new Error('bprx: interval past the space');
      all.push([a, b]); prev = b;
    }
    p.i = r.end();
  }
  all.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const out = [];
  for (const [a, b] of all) { const l = out[out.length - 1]; if (l && a <= l[1]) { if (b > l[1]) l[1] = b; } else out.push([a, b]); }
  return out;
}
// ranks of sorted key offsets (BigInt) within exact intervals; throws if one is outside
function ranksOf(iv, offs) {
  const out = [];
  let i = 0, before = 0n;
  for (const k of offs) {
    while (i < iv.length && iv[i][1] <= k) { before += iv[i][1] - iv[i][0]; i++; }
    if (i >= iv.length || k < iv[i][0]) throw new Error('bprx: a mark outside the set');
    out.push(before + (k - iv[i][0]));
  }
  return out;
}
// key offsets of sorted ranks within exact intervals, or null for a rank past the set's keys
function offsetsOf(iv, ranks) {
  const out = [];
  let i = 0, before = 0n;
  for (const r of ranks) {
    while (i < iv.length && before + (iv[i][1] - iv[i][0]) <= r) { before += iv[i][1] - iv[i][0]; i++; }
    if (i >= iv.length) return null;
    out.push(iv[i][0] + (r - before));
  }
  return out;
}
// the largest power of two every endpoint divides by: the producer's unit, as the record shows it
function unitBits(iv, bits) {
  let u = bits;
  for (const [a, b] of iv) for (const x of [a, b]) { if (x === 0n) continue; let t = 0; let y = x; while (!(y & 1n) && t < u) { y >>= 1n; t++; } if (t < u) u = t; }
  return u;
}
// a proven record checked (BPRX.md 4.5): every mark valid; its counts for the feed's statistics. base: the space's
// first key. { ok, why, fraud (a signed lie: a key that is not a mark, a rank out of order or past the keys),
// unproven (a record that cannot place its work: its unit under D, or another D than opts.D), keys (BigInt), marks, D,
// unit, n0, n1, n2 (units with 0, 1, 2+ marks) }. Throws on what it cannot read (limits, form): not a fraud
function checkMarks(rec, src, base, opts = {}) {
  const bits = rec.bits, { D, ranks } = decodeMarks(rec.raw.marks, opts.maxMarks);
  if (!(D >= 8 && D <= 48)) throw new Error('bprx: marks of D ' + D);
  if (!rec.raw.add) return { ok: false, fraud: true, why: 'marks with no add' };
  const iv = exactIntervals(rec.raw.add, bits, opts.maxIntervals);
  let keys = 0n;
  for (const [a, b] of iv) keys += b - a;
  for (let i = 1; i < ranks.length; i++) if (ranks[i] <= ranks[i - 1]) return { ok: false, fraud: true, why: 'ranks not increasing' };
  const offs = offsetsOf(iv, ranks);
  if (!offs) return { ok: false, fraud: true, why: 'a rank past the keys of add' };
  const pat = markPattern(src, rec.N, D, rec.space);
  for (const off of offs) if (!isMark(base + off, pat, D)) return { ok: false, fraud: true, why: 'not a mark', key: base + off };
  // its units: whole units of at least 2^D keys (BPRX.md 4.3), else the spread cannot place the work: unproven
  const unit = unitBits(iv, bits);
  if (unit < D) return { ok: false, unproven: true, why: 'units of 2^' + unit + ' keys under D ' + D };
  if (opts.D != null && D !== opts.D) return { ok: false, unproven: true, why: 'D ' + D + ', not the feed\'s ' + opts.D };
  const U = 1n << BigInt(unit), per = new Map();
  for (const off of offs) { const c = off / U; per.set(c, (per.get(c) || 0) + 1); }
  let units = 0n;
  for (const [a, b] of iv) units += (b - a) / U;
  let n1 = 0, n2 = 0;
  for (const c of per.values()) { if (c === 1) n1++; else n2++; }
  return { ok: true, keys, marks: ranks.length, D, unit, n0: Number(units) - n1 - n2, n1, n2 };
}
// the expected units with 0, 1 and 2+ marks among `units` units of 2^unit keys at one mark in 2^D (Poisson)
function spreadExpected(units, unit, D) {
  const l = 2 ** (unit - D), p0 = Math.exp(-l), p1 = l * p0;
  return { e0: units * p0, e1: units * p1, e2: units * (1 - p0 - p1) };
}
// a feed's verdict from its proven records' counts summed (BPRX.md 4.5): { invalid, expected (E), marks (O), n0, n1,
// n2 (units seen with 0, 1, 2+ marks), e0, e1, e2 (expected) }
function verdict(st) {
  if (st.invalid) return { state: 'failed', why: 'an invalid mark' };
  const E = st.expected, O = st.marks;
  if (!(E >= 10000)) return { state: 'unproven', E, O };
  const Z = (O - E) / Math.sqrt(E);
  if (Z < -5) return { state: 'failed', why: 'marks short: Z ' + Z.toFixed(1), E, O, Z };
  let chi = 0;
  if (st.n0 + st.n1 + st.n2 >= 1000) {
    for (const [o, e] of [[st.n0, st.e0], [st.n1, st.e1], [st.n2, st.e2]]) if (e > 5) chi += (o - e) ** 2 / e;
    if (chi > 30) return { state: 'failed', why: 'marks spread: chi2 ' + chi.toFixed(1), E, O, Z, chi };
  }
  return { state: 'verified', E, O, Z, chi };
}

// ---------- a feed's state as a stream ----------
// recs: the feed's records in order, checked (a snapshot first, or deltas from 1), as decodeRecord gave them with
// o.sets false. A factory of streams of the state after the last: (((S ∪ add1) \ del1) ∪ add2) ..., records without a
// del merged in one union. Each set is read once here (checked against lim) and then streamed
function chainStream(recs, lim = LIMITS) {
  const steps = recs.map((r) => {
    const st = {};
    // each set within the limits as it is read; the state's own size is the caller's to count (it merges)
    if (r.raw.add) st.add = setStream(r.raw.add, { i: 0 }, r.bits, 'in', lim);
    if (r.raw.del) st.del = setStream(r.raw.del, { i: 0 }, r.bits, 'out', lim);
    return st;
  });
  return () => {
    let it = new ArrayIter(EMPTY), group = [];
    for (const st of steps) {
      if (st.add) group.push(st.add.iter());
      if (st.del) { it = new SubIter(new UnionIter([it, ...group]), st.del.iter()); group = []; }
    }
    return group.length ? new UnionIter([it, ...group]) : it;
  };
}
// the proven state S* (BPRX.md 1, 4): the snapshot's proven set, then the add of each record with marks; del as in
// chainStream
function provenStream(recs, lim = LIMITS) {
  const steps = recs.map((r, i) => {
    const st = {};
    if (i === 0 && r.type === 'snapshot') { if (r.raw.proven) st.add = setStream(r.raw.proven, { i: 0 }, r.bits, 'in', lim); }
    else if (r.raw.add && r.raw.marks) st.add = setStream(r.raw.add, { i: 0 }, r.bits, 'in', lim);
    if (r.raw.del) st.del = setStream(r.raw.del, { i: 0 }, r.bits, 'out', lim);
    return st;
  });
  return () => {
    let it = new ArrayIter(EMPTY), group = [];
    for (const st of steps) {
      if (st.add) group.push(st.add.iter());
      if (st.del) { it = new SubIter(new UnionIter([it, ...group]), st.del.iter()); group = []; }
    }
    return group.length ? new UnionIter([it, ...group]) : it;
  };
}
// a feed's records checked as a chain, with nothing decoded: the records that chain (a snapshot or delta 1 first),
// where they stop and why
function checkChain(recs, src, N) {
  const ok = [];
  let seq = 0, id = ZERO32, ended = false, why = null;
  for (const r of recs) {
    why = !r.ok ? 'bad signature' : !r.src.equals(src) ? 'another source' : r.N !== N ? 'another space' : r.critical ? 'a section this reader does not know' : ended ? 'the feed ended' : null;
    if (!why) {
      if (!ok.length && r.type === 'snapshot') { seq = r.seq; id = r.prev; ok.push(r); continue; }
      if (r.type === 'snapshot') why = 'a snapshot';
      else if (r.seq !== seq + 1) why = 'seq ' + r.seq + ' after ' + seq;
      else if (!r.prev.equals(id)) why = 'prev does not match';
    }
    if (why) return { ok, seq, id, ended, why, at: r.seq };
    if (r.type === 'end') ended = true; else { seq = r.seq; id = r.id; }
    ok.push(r);
  }
  return { ok, seq, id, ended, why: null };
}

module.exports = {
  LIMITS, recordHead, provenStream, markPattern, prefixMatch, isMark, hash160Of, encodeKeys, decodeKeys, encodeMarks, decodeMarks, exactIntervals, ranksOf, offsetsOf, unitBits, checkMarks, spreadExpected, verdict, grainOf, normalize, union, ArrayIter, UnionIter, SubIter, TierIter, materialize, setStream, encodeStream, Packed, EMPTY_PACKED, chainStream, checkChain, recordBody, subtract, apply, total, covers, overlaps, inside, toPairs, same, EMPTY,
  encodeSet, decodeSet, encodeRecord, decodeRecord, signer, verifySig, recordId, Chain, ZERO32, TYPE, TAG,
  _bits: { BitW, BitR, codePut, codeGet, putVar, getVar, tz, bitlen },
};
