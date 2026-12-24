'use strict';
// The set codec of BPRX.md section 2 for large sets, in Numbers: a window of a fast pool holds millions of pieces, and
// bset.js (BigInt, every code tried on every value) would take minutes. Input: sorted, disjoint intervals in chunk
// units (2^16 keys) as a Float64Array [a0, b0, a1, b1, ...], every value an exact integer (multiples of a power of two
// up to 2^54 are). Output: the same bytes form as bset.encodeSet (one tier in the coarsest unit, the cheapest code
// and mode); bset.decodeSet reads it (tests/bprx-shadow.test.js checks both ways).

const P2 = []; for (let i = 0; i <= 64; i++) P2.push(2 ** i);
function bitlen(v) { if (v === 0) return 0; if (v < P2[32]) return 32 - Math.clz32(v); return 32 + bitlen(Math.floor(v / P2[32])); }
function tz(v) { if (v === 0) return 1024; let n = 0; while (v % 2 === 0) { v /= 2; n++; } return n; }

class BitW {
  constructor(cap) { this.buf = new Uint8Array(Math.max(16, cap)); this.pos = 0; }
  room(n) { const need = ((this.pos + n) >> 3) + 2; if (need > this.buf.length) { const b = new Uint8Array(Math.max(need, this.buf.length * 2)); b.set(this.buf); this.buf = b; } }
  zeros(n) { this.room(n); this.pos += n; }
  bits(v, n) { // 0 <= v < 2^n, n <= 60 (exact while v is an exact integer)
    this.room(n);
    for (let i = n - 1; i >= 0; i--) {
      const bit = Math.floor(v / P2[i]) % 2;
      if (bit) this.buf[this.pos >> 3] |= 0x80 >> (this.pos & 7);
      this.pos++;
    }
  }
  bytes() { return Buffer.from(this.buf.buffer, 0, (this.pos + 7) >> 3); }
}
function put(w, v, c) {
  if (c >= 128) { const k = c - 128, q = Math.floor(v / P2[k]); w.zeros(q); w.bits(1, 1); w.bits(v - q * P2[k], k); return; }
  const x = v + P2[c], n = bitlen(x);
  w.zeros(n - 1 - c); w.bits(x, n);
}
function cost(vals, n, c) {
  let s = 0;
  if (c >= 128) { const k = c - 128; for (let i = 0; i < n; i++) { const q = Math.floor(vals[i] / P2[k]); if (q > 1e6) return Infinity; s += q + 1 + k; } return s; }
  for (let i = 0; i < n; i++) s += 2 * bitlen(vals[i] + P2[c]) - 1 - c;
  return s;
}
// the orders worth trying sit around log2 of the mean value (geometric gaps: Rice there is optimal); both codes over
// that neighbourhood and order 0, each costed exactly
function best(vals, n, maxK) {
  let sum = 0; for (let i = 0; i < n; i++) sum += vals[i];
  const m = Math.max(0, Math.floor(Math.log2(sum / n + 1)));
  const ks = new Set([0]); for (let k = m - 4; k <= m + 3; k++) if (k >= 0 && k <= maxK) ks.add(k);
  let b = 0, bc = Infinity;
  for (const k of ks) for (const c of [k, 128 + k]) { const x = cost(vals, n, c); if (x < bc) { bc = x; b = c; } }
  return [b, bc];
}
const varint = (v) => { const o = []; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; o.push(b); } while (v); return o; };

// iv: Float64Array of chunk-unit intervals; bits: the space's bits. Bytes of the set in keys
function encodeChunkSet(iv, bits) {
  const n = iv.length / 2;
  if (!n) return Buffer.from([0]);
  let t = 1024;
  for (let i = 0; i < iv.length; i++) { const z = tz(iv[i]); if (z < t) t = z; }
  t = Math.min(t, bits - 16);
  const U = P2[t], u = 16 + t;
  const gaps = new Float64Array(n), lens = new Float64Array(n);
  let prev = -1, cells = 0;
  for (let i = 0; i < n; i++) {
    const a = iv[2 * i], b = iv[2 * i + 1];
    if (!(b > a) || a <= prev || !Number.isSafeInteger(a / U) || !Number.isSafeInteger(b / U) || b > P2[bits - 16]) throw new Error('fastset: intervals not sorted, disjoint, apart and inside the space');
    gaps[i] = prev < 0 ? a / U : (a - prev) / U - 1;
    lens[i] = (b - a) / U - 1;
    cells += (b - a) / U;
    prev = b;
  }
  const maxK = Math.min(bits - u + 1, 60);
  const [kg, cg] = best(gaps, n, maxK), [kl, cl] = best(lens, n, maxK);
  let mode = 'iv', kc = 0, cc = Infinity, cv = null;
  if (cells <= 4 * n) {
    cv = new Float64Array(cells);
    let m = 0; prev = -1;
    for (let i = 0; i < n; i++) {
      const a = iv[2 * i], b = iv[2 * i + 1];
      cv[m++] = prev < 0 ? a / U : (a - prev) / U;
      for (let x = a + U; x < b; x += U) cv[m++] = 0;
      prev = b;
    }
    [kc, cc] = best(cv, cells, maxK);
    if (cc < cg + cl) mode = 'cells';
  }
  const w = new BitW(Math.ceil(Math.min(cc, cg + cl) / 8) + 16);
  if (mode === 'cells') for (let i = 0; i < cells; i++) put(w, cv[i], kc);
  else for (let i = 0; i < n; i++) { put(w, gaps[i], kg); put(w, lens[i], kl); }
  const head = [1, u, ...varint(mode === 'cells' ? cells : n), mode === 'cells' ? kc : kg, mode === 'cells' ? 255 : kl];
  return Buffer.concat([Buffer.from(head), w.bytes()]);
}

module.exports = { encodeChunkSet, bitlen, tz };
