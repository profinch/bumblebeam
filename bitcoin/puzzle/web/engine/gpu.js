/* The WebGPU search engine: generated WGSL over 20 x 13-bit limbs (no u64 in WGSL; a column of 20 limb products
   fits a u32). Classic script; needs BBSecp, exposes BBGpu. The inversion stays a loop: unrolled, D3D took most
   of a minute to compile it. */
(function (root) {
  'use strict';
  var S = root.BBSecp;

  // ---------- WGSL ----------
  function hex(x) { return '0x' + (x >>> 0).toString(16) + 'u'; }

  // SHA-256 of a compressed key's 33 bytes: one block; the constant padding words 9..15 are folded into the
  // schedule and the round constants here.
  function shaCode() {
    var K = S.SHA256_K, rotr = S.rotr;
    var sig = {
      ssig0: function (x) { return (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0; },
      ssig1: function (x) { return (rotr(x, 17) ^ rotr(x, 19) ^ (x >>> 10)) >>> 0; },
    };
    // w[i]: a WGSL variable name, or a number known here
    var w = [], i, c = 'fn sha256_33(m: array<u32, 9>) -> array<u32, 8> {\n';
    for (i = 0; i < 9; i++) { c += '  let w' + i + ' = m[' + i + '];\n'; w.push('w' + i); }
    for (i = 9; i < 15; i++) w.push(0);
    w.push(264);
    for (i = 16; i < 64; i++) {
      var k = 0, terms = [];
      [[w[i - 16]], [w[i - 15], 'ssig0'], [w[i - 7]], [w[i - 2], 'ssig1']].forEach(function (t) {
        if (typeof t[0] === 'number') k = (k + (t[1] ? sig[t[1]](t[0]) : t[0])) >>> 0;
        else terms.push(t[1] ? t[1] + '(' + t[0] + ')' : t[0]);
      });
      if (!terms.length) { w.push(k); continue; }
      c += '  let w' + i + ' = ' + terms.join(' + ') + (k ? ' + ' + hex(k) : '') + ';\n';
      w.push('w' + i);
    }
    c += '  var a = 0x6a09e667u; var b = 0xbb67ae85u; var c = 0x3c6ef372u; var d = 0xa54ff53au; var e = 0x510e527fu; var f = 0x9b05688cu; var g = 0x1f83d9abu; var h = 0x5be0cd19u;\n  var t1: u32; var t2: u32;\n';
    for (i = 0; i < 64; i++) {
      var kw = typeof w[i] === 'number' ? hex((K[i] + w[i]) >>> 0) : hex(K[i]) + ' + ' + w[i];
      c += '  t1 = h + bsig1(e) + ((e & f) ^ (~e & g)) + ' + kw + '; t2 = bsig0(a) + ((a & b) ^ (a & c) ^ (b & c)); h = g; g = f; f = e; e = d + t1; d = c; c = b; b = a; a = t1 + t2;\n';
    }
    c += '  return array<u32, 8>(a + 0x6a09e667u, b + 0xbb67ae85u, c + 0x3c6ef372u, d + 0xa54ff53au, e + 0x510e527fu, f + 0x9b05688cu, g + 0x1f83d9abu, h + 0x5be0cd19u);\n}\n';
    return c;
  }
  // RIPEMD-160 of those 32 bytes: one block, the padding words 8..15 folded into each step's constant
  function ripemdCode() {
    var R = S.RIPEMD160, RL = R.RL, RR = R.RR, SL = R.SL, SR = R.SR, KL = R.KL, KR = R.KR;
    var PAD = { 8: 0x80, 14: 256 }; // words 8..15; the others are zero
    function f(j, x, y, z) {
      if (j < 16) return '(' + x + ' ^ ' + y + ' ^ ' + z + ')';
      if (j < 32) return '((' + x + ' & ' + y + ') | (~' + x + ' & ' + z + '))';
      if (j < 48) return '((' + x + ' | ~' + y + ') ^ ' + z + ')';
      if (j < 64) return '((' + x + ' & ' + z + ') | (' + y + ' & ~' + z + '))';
      return '(' + x + ' ^ (' + y + ' | ~' + z + '))';
    }
    function xk(word, k) {
      var n = word < 8 ? k : (k + (PAD[word] || 0)) >>> 0;
      return (word < 8 ? ' + x' + word : '') + (n ? ' + ' + hex(n) : '');
    }
    var c = 'fn ripemd160_32(m: array<u32, 8>) -> array<u32, 5> {\n';
    for (var i = 0; i < 8; i++) c += '  let x' + i + ' = m[' + i + '];\n';
    c += '  var al = 0x67452301u; var bl = 0xefcdab89u; var cl = 0x98badcfeu; var dl = 0x10325476u; var el = 0xc3d2e1f0u;\n';
    c += '  var ar = al; var br = bl; var cr = cl; var dr = dl; var er = el; var t: u32;\n';
    for (var j = 0; j < 80; j++) {
      var r = j >> 4;
      c += '  t = rotl(al + ' + f(j, 'bl', 'cl', 'dl') + xk(RL[j], KL[r]) + ', ' + SL[j] + 'u) + el; al = el; el = dl; dl = rotl(cl, 10u); cl = bl; bl = t;\n';
      c += '  t = rotl(ar + ' + f(79 - j, 'br', 'cr', 'dr') + xk(RR[j], KR[r]) + ', ' + SR[j] + 'u) + er; ar = er; er = dr; dr = rotl(cr, 10u); cr = br; br = t;\n';
    }
    c += '  return array<u32, 5>(0xefcdab89u + cl + dr, 0x98badcfeu + dl + er, 0x10325476u + el + ar, 0xc3d2e1f0u + al + br, 0x67452301u + bl + cr);\n}\n';
    return c;
  }

  // ---------- the field ----------
  // Twenty 13-bit limbs, least significant first. Bounds that keep every u32 from overflowing:
  //   loose: limbs 0..18 <= 8192, limb 19 <= 511 (value < 2p); what routines return unless "raw"
  //   raw:   limb-wise a - b (+2p, limbs <= 24574, may be fe_mul's b) or a - b - c (+4p, <= 32765); fe_norm makes loose
  //   canonical: below p, limbs < 8192 (fe_canon), for hashing
  // Folds: 2^260 = limbs (7440, 1, 1024), 2^256 = (977, 0, 64) mod p. Each routine is a list of [name, expr]
  // emitted as WGSL here and run against BigInt in tests/field.test.js, which proves no value reaches 2^32:
  // change a routine and rerun that test.
  var NL = 20, LB = 13;
  function fe13(b) { var o = []; b = BigInt(b); for (var i = 0; i < NL; i++) { o.push(Number(b & 8191n)); b >>= 13n; } return o; }
  // 2k·p with every limb >= k times the largest loose limb, so a + padP(k) - (k loose values) never goes negative
  function padP(k) {
    var c = fe13(BigInt(2 * k) * S.P);
    for (var i = 0; i < NL - 1; i++) { c[i] += k * 8192; c[i + 1] -= k; }
    for (i = 0; i < NL; i++) if (c[i] < k * (i < NL - 1 ? 8192 : 511)) throw new Error('padP');
    return c;
  }
  function chain(st, v, n) { // carries along v0..v(n-1); the last carry is left in c
    for (var k = 0; k < n; k++) { if (k) st.push([v + k, v + k + ' + c']); st.push(['c', v + k + ' >> 13']); st.push([v + k, v + k + ' & 8191']); }
  }
  // a·b (or a² when sq: each cross product once, against the doubled limb). a loose, b loose or raw. Result r0..r19.
  function mulProg(sq) {
    var st = [], i, j, k;
    if (sq) for (i = 1; i < NL; i++) st.push(['d' + i, 'a' + i + ' * 2']);
    for (k = 0; k < 2 * NL - 1; k++) {
      var terms = [];
      for (i = Math.max(0, k - NL + 1); i <= Math.min(k, NL - 1); i++) {
        j = k - i;
        if (!sq) terms.push('a' + i + ' * b' + j);
        else if (i < j) terms.push('a' + i + ' * d' + j);
        else if (i === j) terms.push('a' + i + ' * a' + i);
      }
      st.push(['t' + k, terms.join(' + ')]);
    }
    chain(st, 't', 39);
    st.push(['t39', 'c']);
    // limbs 20..39 stand for multiples of 2^260: folded down by (7440, 1, 1024) into r0..r21
    for (j = 0; j < 22; j++) {
      var e = [];
      if (j < 20) e.push('t' + j, '7440 * t' + (20 + j));
      if (j >= 1 && j <= 20) e.push('t' + (19 + j));
      if (j >= 2) e.push('1024 * t' + (18 + j));
      st.push(['r' + j, e.join(' + ')]);
    }
    chain(st, 'r', 22);
    st.push(['r22', 'c']);
    // fold the rest above 2^256 once more; it is small, so the carries stop within the first limbs
    st.push(['g', 'r19 >> 9'], ['r19', 'r19 & 511']);
    st.push(['r0', 'r0 + 977 * g + 7440 * r20'], ['r1', 'r1 + r20 + 7440 * r21'], ['r2', 'r2 + 64 * g + 1024 * r20 + r21 + 7440 * r22'], ['r3', 'r3 + 1024 * r21 + r22'], ['r4', 'r4 + 1024 * r22']);
    chain(st, 'r', 6);
    st.push(['r6', 'r6 + c']);
    return st;
  }
  // a raw value made loose: the carries, then what stands above 2^256 folded back
  function normProg() {
    var st = [['r0', 'a0']], i;
    for (i = 0; i < NL - 1; i++) st.push(['c', 'r' + i + ' >> 13'], ['r' + i, 'r' + i + ' & 8191'], ['r' + (i + 1), 'a' + (i + 1) + ' + c']);
    st.push(['g', 'r19 >> 9'], ['r19', 'r19 & 511']);
    st.push(['r0', 'r0 + 977 * g'], ['c', 'r0 >> 13'], ['r0', 'r0 & 8191'], ['r1', 'r1 + c'], ['c', 'r1 >> 13'], ['r1', 'r1 & 8191']);
    st.push(['r2', 'r2 + 64 * g + c'], ['c', 'r2 >> 13'], ['r2', 'r2 & 8191'], ['r3', 'r3 + c']);
    return st;
  }
  // a + (2^256 - p): the carry out at 2^256 says a >= p (a loose, so < 2p); then a - p is that sum without it
  function geChain(st, keep) {
    for (var i = 0; i < NL; i++) {
      var e = 'a' + i + (i === 0 ? ' + 977' : i === 2 ? ' + 64' : '') + (i ? ' + c' : '');
      if (keep) { st.push(['w' + i, e]); if (i < NL - 1) st.push(['c', 'w' + i + ' >> 13'], ['w' + i, 'w' + i + ' & 8191']); }
      else if (i < NL - 1) st.push(['c', '(' + e + ') >> 13']);
      else st.push(['ge', '(' + e + ') >> 9']);
    }
    if (keep) st.push(['ge', 'w19 >> 9'], ['w19', 'w19 & 511']);
  }
  function canonProg() {
    var st = [['u0', 'a0']], i;
    for (i = 0; i < NL - 1; i++) st.push(['c', 'u' + i + ' >> 13'], ['u' + i, 'u' + i + ' & 8191'], ['u' + (i + 1), 'a' + (i + 1) + ' + c']);
    geChain(st, true);
    for (i = 0; i < NL; i++) st.push(['r' + i, 'select(u' + i + ', w' + i + ', ge == 1)']);
    return st;
  }
  // whether the canonical form of a (loose) is odd: p is odd, so taking it off flips the lowest bit
  function oddProg() {
    var st = [];
    geChain(st, false);
    st.push(['odd', '(a0 ^ ge) & 1']);
    return st;
  }
  var each = function (f) { var o = []; for (var i = 0; i < NL; i++) o.push(f(i)); return o; };
  function subrProg() { var c = padP(1); return each(function (i) { return ['r' + i, 'a' + i + ' + ' + c[i] + ' - b' + i]; }); }
  function sub2rProg() { var c = padP(2); return each(function (i) { return ['r' + i, 'a' + i + ' + ' + c[i] + ' - b' + i + ' - c' + i]; }); }
  var PROGS = { mul: mulProg(false), sqr: mulProg(true), norm: normProg(), canon: canonProg(), odd: oddProg(), subr: subrProg(), sub2r: sub2rProg() };

  // a routine as a WGSL function: Fe arguments `ins` read into a0.., b0..
  function fnCode(name, ins, prog, ret) {
    var count = {}, seen = {}, c = 'fn ' + name + '(' + ins.map(function (v) { return v + ': Fe'; }).join(', ') + ') -> ' + (ret ? 'u32' : 'Fe') + ' {\n';
    prog.forEach(function (s) { count[s[0]] = (count[s[0]] || 0) + 1; });
    ins.forEach(function (v) { c += '  ' + each(function (i) { return 'let ' + v + i + ' = ' + v + '[' + i + '];'; }).join(' ') + '\n'; });
    prog.forEach(function (s) {
      c += '  ' + (seen[s[0]] ? '' : count[s[0]] > 1 ? 'var ' : 'let ') + s[0] + ' = ' + s[1].replace(/\b\d+\b/g, '$&u') + ';\n';
      seen[s[0]] = 1;
    });
    return c + '  return ' + (ret || 'Fe(' + each(function (i) { return 'r' + i; }).join(', ') + ')') + ';\n}\n';
  }
  // the same multiplication as loops, for the init kernel: it runs once per chunk and compiles fast
  var MUL_LOOP = `
fn fe_mul(a: Fe, b: Fe) -> Fe {
  var t: array<u32, 40>;
  for (var i = 0u; i < 20u; i++) { for (var j = 0u; j < 20u; j++) { t[i + j] += a[i] * b[j]; } }
  var c = 0u;
  for (var k = 0u; k < 39u; k++) { let v = t[k] + c; t[k] = v & 8191u; c = v >> 13u; }
  t[39] = c;
  var r: array<u32, 23>;
  for (var j = 0u; j < 20u; j++) { let h = t[20u + j]; r[j] += t[j] + 7440u * h; r[j + 1u] += h; r[j + 2u] += 1024u * h; }
  c = 0u;
  for (var k = 0u; k < 22u; k++) { let v = r[k] + c; r[k] = v & 8191u; c = v >> 13u; }
  r[22] = c;
  let g = r[19] >> 9u; r[19] &= 511u;
  r[0] += 977u * g + 7440u * r[20]; r[1] += r[20] + 7440u * r[21]; r[2] += 64u * g + 1024u * r[20] + r[21] + 7440u * r[22];
  r[3] += 1024u * r[21] + r[22]; r[4] += 1024u * r[22];
  c = 0u;
  for (var k = 0u; k < 6u; k++) { let v = r[k] + c; r[k] = v & 8191u; c = v >> 13u; }
  r[6] += c;
  var o: Fe;
  for (var k = 0u; k < 20u; k++) { o[k] = r[k]; }
  return o;
}
fn fe_sqr(a: Fe) -> Fe { return fe_mul(a, a); }
`;
  var INV_CHAIN = `  var cnts = array<u32, 15>(1u, 1u, 3u, 3u, 2u, 11u, 22u, 44u, 88u, 44u, 3u, 23u, 5u, 3u, 2u);
  var sels = array<u32, 15>(0u, 0u, 3u, 2u, 1u, 3u, 3u, 3u, 3u, 5u, 2u, 4u, 0u, 1u, 0u);`;
  // 1/a = a^(p-2), libsecp256k1's addition chain. Kept values are separate variables, not an array: with an array
  // Apple's Metal compiler can return garbage for whole SIMD groups (keys silently not searched). A loop so
  // fe_mul/fe_sqr have one call site each (short compile).
  var INV_LOOP = `
fn fe_inv(a: Fe) -> Fe {
${INV_CHAIN}
  var r = a; var x2: Fe; var x3: Fe; var x22: Fe; var x44: Fe;
  for (var k = 0u; k < 15u; k++) {
    let cnt = cnts[k]; let sel = sels[k];
    let base = r;
    for (var i = 0u; i < cnt; i++) { r = fe_sqr(r); }
    var m = a;
    if (sel == 1u) { m = x2; } else if (sel == 2u) { m = x3; } else if (sel == 3u) { m = base; } else if (sel == 4u) { m = x22; } else if (sel == 5u) { m = x44; }
    r = fe_mul(r, m);
    if (k == 0u) { x2 = r; } else if (k == 1u) { x3 = r; } else if (k == 5u) { x22 = r; } else if (k == 6u) { x44 = r; }
  }
  return r;
}
`;
  // The init kernel's fe_inv: kept values in a 6-element array (small enough not to trip Metal), as Firefox (naga)
  // on Vulkan runs INV_LOOP 10x slower with the looped fe_mul. Not for the step kernel: 10% slower on Metal.
  var INV_INIT = `
fn fe_inv(a: Fe) -> Fe {
${INV_CHAIN}
  var kept: array<Fe, 6>; kept[0] = a; var r = a;
  for (var k = 0u; k < 15u; k++) {
    let cnt = cnts[k]; let sel = sels[k];
    kept[3] = r;
    for (var i = 0u; i < cnt; i++) { r = fe_sqr(r); }
    r = fe_mul(r, kept[sel]);
    if (k == 0u) { kept[1] = r; } else if (k == 1u) { kept[2] = r; } else if (k == 5u) { kept[4] = r; } else if (k == 6u) { kept[5] = r; }
  }
  return r;
}
`;
  // MAXTARGETS: the most a caller may give (the pool's puzzle and 255 places). Targets and the engine's sentinels
  // share one table of NBKT buckets of BW places; a hash's bucket is its third word mixed with a salt new for each
  // target list (a fault striking hashes of some pattern must not find their buckets crowded by targets of that
  // pattern, its sentinels left out). A key that passes the sieves looks at BW places, never a list, and a target's
  // place is no different from a sentinel's (a lane that drops hits at some places drops sentinels' there too). A
  // target whose bucket is full goes to the overflow places (0 .. OVF - 1, looked at on every pass, almost always
  // empty); a sentinel takes another key of its lane. At most NSENT sentinels at a time, a quarter of the places:
  // a band of BAND lanes' plus AGAIN planted again after a failed walk.
  var MAXTARGETS = 256;
  var OVF = MAXTARGETS, BW = 8, NBKT_BITS = 10, NBKT = 1 << NBKT_BITS, BANK = BW * NBKT, NSENT = 2048, AGAIN = 64, BAND = NSENT - AGAIN, PLACES = OVF + BANK;
  // a place's owner in the host's copy of the table: a target's index, SENTOWN (a sentinel), or -1
  var SENTOWN = 1 << 20;
  // Every match, a target's or a sentinel's, goes through the same write: a ring of RING hits (4 words each) that
  // the host empties at every readback. A readback brings at most its sentinels and one hit per target: the search
  // queues no more than the ring holds; more is a fault.
  var RING = 16384;
  // out buffer: [0] hits written, the ring; at CHK_AT the chain check: failed count, passed count, failed list; then
  // a spare word (see check())
  var CHK_AT = 1 + RING * 4, MAXBAD = 2046, SPARE = CHK_AT + 2 + MAXBAD, OUTWORDS = SPARE + 1;
  // tgs: the count of overflow places in use, 5 words a place (the overflow, then the table), then the two sieves
  var SIEVE_BITS = 20, SIEVE_MASK = (1 << SIEVE_BITS) - 1, SIEVE_WORDS = (1 << SIEVE_BITS) / 32, SIEVE_AT = 1 + PLACES * 5;
  // ini: the probe's own copy of the targets (count, 5 words each), the init tables, the mask
  var INI_PROBE = 0, INI_T = INI_PROBE + 1 + MAXTARGETS * 5;
  // a walk lasts this many times its check (the chain check, the probe), 2 to 20 s
  var CHECK_SHARE = 300;
  // most dispatches per readback (two timestamps each)
  var MAXQ = 128;

  // the eight 32-bit words of a canonical element c, least significant first
  function words32() {
    var o = [];
    for (var j = 0; j < 8; j++) {
      var parts = [];
      for (var i = 0; i < NL; i++) {
        var sh = LB * i - 32 * j;
        if (sh >= 32 || sh <= -LB) continue;
        parts.push(sh === 0 ? 'c[' + i + ']' : sh > 0 ? '(c[' + i + '] << ' + sh + 'u)' : '(c[' + i + '] >> ' + (-sh) + 'u)');
      }
      o.push('  let x' + j + ' = ' + parts.join(' | ') + ';\n');
    }
    return o.join('');
  }
  // an Fe read from 20 words `step` apart in a buffer
  function feRead(buf, base, step) { return 'Fe(' + each(function (i) { return buf + '[' + base + (i ? ' + ' + (step ? i + 'u * ' + step : i + 'u') : '') + ']'; }).join(', ') + ')'; }
  // a point's x (which 0) or y (1) from a limb-major point buffer
  function loadFn(name, buf) {
    return 'fn ' + name + '(p: u32, which: u32) -> Fe {\n  let n = prm.npts; let b = which * 20u * n + p;\n  return ' + feRead(buf, 'b', 'n') + ';\n}';
  }
  // a thread left out by the mask (setMask) does nothing
  var LIVE = 'if (((ini[prm.mask_at + (t >> 5u)] >> (t & 31u)) & 1u) == 0u) { return; }';

  // part: 'init' (a chunk's centre points; looped mul, no hashes) or 'step' (the search, the chain check, the probe).
  // Keep the output text stable: browsers cache compiled shaders by it.
  function wgsl(WG, part, nonce) {
    var step = part !== 'init';
    return (nonce ? '// ' + nonce + '\n' : '') + `
alias Fe = array<u32, 20>;
struct Params { npts: u32, steps: u32, step_base: u32, K: u32, mask_at: u32, salt: u32, p1: u32, p2: u32 };
@group(0) @binding(0) var<uniform> prm: Params;
@group(0) @binding(1) var<storage, read_write> pts: array<u32>;
@group(0) @binding(2) var<storage, read_write> outb: array<atomic<u32>>;
@group(0) @binding(3) var<storage, read> ini: array<u32>;
@group(0) @binding(4) var<storage, read> tbl: array<u32>;
@group(0) @binding(5) var<storage, read> tgs: array<u32>;
@group(0) @binding(6) var<storage, read_write> pre: array<u32>;
@group(0) @binding(7) var<storage, read> pts2: array<u32>;

${step ? fnCode('fe_mul', ['a', 'b'], PROGS.mul) + fnCode('fe_sqr', ['a'], PROGS.sqr) : MUL_LOOP}
${fnCode('fe_norm', ['a'], PROGS.norm)}
${fnCode('fe_subr', ['a', 'b'], PROGS.subr)}
${fnCode('fe_sub2r', ['a', 'b', 'c'], PROGS.sub2r)}
${step ? INV_LOOP : INV_INIT}
// points: limb-major (limb c of point p at c * npts + p), x then y, loose
${loadFn('load', 'pts')}
${loadFn('load2', 'pts2')}
fn store(p: u32, which: u32, v: Fe) {
  let n = prm.npts; let b = which * 20u * n + p;
  ${each(function (i) { return 'pts[b + ' + i + 'u * n] = v[' + i + '];'; }).join(' ')}
}
` + (step ? `
${fnCode('fe_canon', ['a'], PROGS.canon)}
${fnCode('fe_odd', ['a'], PROGS.odd, 'odd')}
fn rotr(x: u32, n: u32) -> u32 { return (x >> n) | (x << (32u - n)); }
fn rotl(x: u32, n: u32) -> u32 { return (x << n) | (x >> (32u - n)); }
fn ssig0(x: u32) -> u32 { return rotr(x, 7u) ^ rotr(x, 18u) ^ (x >> 3u); }
fn ssig1(x: u32) -> u32 { return rotr(x, 17u) ^ rotr(x, 19u) ^ (x >> 10u); }
fn bsig0(x: u32) -> u32 { return rotr(x, 2u) ^ rotr(x, 13u) ^ rotr(x, 22u); }
fn bsig1(x: u32) -> u32 { return rotr(x, 6u) ^ rotr(x, 11u) ^ rotr(x, 25u); }
fn bswap(x: u32) -> u32 { return (x >> 24u) | ((x >> 8u) & 0xff00u) | ((x << 8u) & 0xff0000u) | (x << 24u); }
${shaCode() + ripemdCode()}
// hash160 of the compressed public key of the point (x, y), both loose, as five little-endian words
fn hash160(x: Fe, y: Fe) -> array<u32, 5> {
  let c = fe_canon(x);
${words32()}  let h = sha256_33(array<u32, 9>(((2u + fe_odd(y)) << 24u) | (x7 >> 8u), (x7 << 24u) | (x6 >> 8u), (x6 << 24u) | (x5 >> 8u), (x5 << 24u) | (x4 >> 8u),
    (x4 << 24u) | (x3 >> 8u), (x3 << 24u) | (x2 >> 8u), (x2 << 24u) | (x1 >> 8u), (x1 << 24u) | (x0 >> 8u), (x0 << 24u) | 0x800000u));
  return ripemd160_32(array<u32, 8>(bswap(h[0]), bswap(h[1]), bswap(h[2]), bswap(h[3]), bswap(h[4]), bswap(h[5]), bswap(h[6]), bswap(h[7])));
}
// the table: entry i is x, y and -y of (i + 1)·G for i < K, entry K those of (2K + 1)·G; canonical
fn tbl_pt(i: u32, which: u32) -> Fe {
  let b = (i * 3u + which) * 20u;
  return ${feRead('tbl', 'b', '')};
}
// the prefix products of a step, per thread: K + 1 loose elements, two limbs to a word, limb-major as the points
fn pre_put(t: u32, i: u32, v: Fe) {
  let n = prm.npts; let b = i * 10u * n + t;
  ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (w) { return 'pre[b + ' + w + 'u * n] = v[' + 2 * w + '] | (v[' + (2 * w + 1) + '] << 14u);'; }).join(' ')}
}
fn pre_get(t: u32, i: u32) -> Fe {
  let n = prm.npts; let b = i * 10u * n + t;
  ${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (w) { return 'let w' + w + ' = pre[b + ' + w + 'u * n];'; }).join(' ')}
  return Fe(${[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(function (w) { return 'w' + w + ' & 0x3fffu, w' + w + ' >> 14u'; }).join(', ')});
}
// targets: tgs[0] = the overflow places in use, then the places, five words each (${OVF} overflow, then ${NBKT}
// buckets of ${BW}), then two sieves of 2^20 bits each: one bit set per target or sentinel at the low 20 bits of its
// first word, and one at those of its second. Almost every key stops at the first look; few reach a bucket. Scanning
// a list per key would cost 5-13% of the speed: one thread on the list holds up its whole group. A sentinel's match and
// the probe's are written exactly as a target's (the ring); the host tells them apart.
// Keep this function this small: a second loop or the hit as a function of its own costs a few percent. Its first line
// is never taken (prm.p1 is 0) but stays: the store there makes Metal compile the search ~6% faster.
fn check(h: array<u32, 5>, t: u32, s: u32, off: u32) {
  if (prm.p1 != 0u) { atomicStore(&outb[${SPARE}u], 0u); }
  let bit = h[0] & ${SIEVE_MASK}u;
  if (((tgs[${SIEVE_AT}u + (bit >> 5u)] >> (bit & 31u)) & 1u) == 0u) { return; }
  let bit2 = h[1] & ${SIEVE_MASK}u;
  if (((tgs[${SIEVE_AT + SIEVE_WORDS}u + (bit2 >> 5u)] >> (bit2 & 31u)) & 1u) == 0u) { return; }
  // its bucket (targets and sentinels alike), then the targets whose bucket was full: one loop, one way to a hit
  let b0 = ${OVF}u + (((h[2] ^ prm.salt) * 2654435761u) >> ${32 - NBKT_BITS}u) * ${BW}u;
  let n = ${BW}u + tgs[0];
  for (var j = 0u; j < n; j++) {
    let i = select(b0 + j, j - ${BW}u, j >= ${BW}u);
    let b = 1u + i * 5u;
    if (h[0] == tgs[b] && h[1] == tgs[b + 1u] && h[2] == tgs[b + 2u] && h[3] == tgs[b + 3u] && h[4] == tgs[b + 4u]) {
      let k = atomicAdd(&outb[0], 1u); let o = 1u + (k & ${RING - 1}u) * 4u;
      atomicStore(&outb[o], t); atomicStore(&outb[o + 1u], prm.step_base + s); atomicStore(&outb[o + 2u], off); atomicStore(&outb[o + 3u], i);
    }
  }
}

// each thread holds one centre point C (key c) and per step checks the block c-K .. c+K: C ± i·G share the
// denominator x(i·G) - x(C), so one inversion (over K + 1 values, the last one for the move) serves 2K + 1 keys.
// Then C moves by (2K + 1)·G. Nothing computed from a mode here: such an index costs Metal ~4% of the speed.
@compute @workgroup_size(${WG})
fn step(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x;
  if (t >= prm.npts) { return; }
  ${LIVE}
  let K = prm.K;
  var cx = load(t, 0u); var cy = load(t, 1u);
  for (var s = 0u; s < prm.steps; s++) {
    var acc = Fe(1u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u, 0u);
    for (var i = 0u; i <= K; i++) { pre_put(t, i, acc); acc = fe_mul(acc, fe_subr(tbl_pt(i, 0u), cx)); }
    var iv = fe_inv(acc);
    var nx: Fe; var ny: Fe;
    for (var ii = i32(K); ii >= 0; ii--) {
      let i = u32(ii);
      let tx = tbl_pt(i, 0u);
      let id = fe_mul(iv, pre_get(t, i));
      iv = fe_mul(iv, fe_subr(tx, cx));
      // side 0: C + T, side 1: C - T (the same denominator, -y from the table); the last entry is the move, in
      // whose round the centre itself is hashed
      for (var side = 0u; side < 2u; side++) {
        if (i == K && side == 1u) { break; }
        let l = fe_mul(id, fe_subr(tbl_pt(i, 1u + side), cy));
        let x3 = fe_norm(fe_sub2r(fe_sqr(l), cx, tx));
        let y3 = fe_norm(fe_subr(fe_mul(l, fe_subr(cx, x3)), cy));
        var hx = cx; var hy = cy; var off = K;
        if (i == K) { nx = x3; ny = y3; }
        else { hx = x3; hy = y3; off = select(K - i - 1u, K + i + 1u, side == 0u); }
        check(hash160(hx, hy), t, s, off);
      }
    }
    cx = nx; cy = ny;
  }
  store(t, 0u, cx); store(t, 1u, cy);
}
// the chain check: thread t's centre against the point it must have reached (pts2, made by init)
@compute @workgroup_size(${WG})
fn verify(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t = gid.x;
  if (t >= prm.npts) { return; }
  ${LIVE}
  let ax = fe_canon(load(t, 0u)); let bx = fe_canon(load2(t, 0u));
  let ay = fe_canon(load(t, 1u)); let by = fe_canon(load2(t, 1u));
  var bad = 0u;
  for (var i = 0u; i < 20u; i++) { if (ax[i] != bx[i] || ay[i] != by[i]) { bad = 1u; } }
  let k = atomicAdd(&outb[${CHK_AT}u + 1u - bad], 1u);
  if (bad == 1u && k < ${MAXBAD}u) { atomicStore(&outb[${CHK_AT + 2}u + k], t); }
}
// the probe: each target, from the host's own copy in ini, looked up through the sieves and the table as a key's
// hash would be, its hit written to the ring as any (thread = the target it looked up): a target the card's copy
// lost (a sieve bit, a word) is not found
@compute @workgroup_size(${WG})
fn probe(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i = gid.x;
  if (i >= ini[${INI_PROBE}u]) { return; }
  let b = ${INI_PROBE + 1}u + i * 5u;
  check(array<u32, 5>(ini[b], ini[b + 1u], ini[b + 2u], ini[b + 3u], ini[b + 4u]), i, 0u, 0u);
}
` : `
fn ini_pt(i: u32, which: u32) -> Fe {
  let b = ${INI_T}u + (i * 2u + which) * 20u;
  return ${feRead('ini', 'b', '')};
}
// the centre points from two small tables the host computed (Q_j and R_i, J = prm.steps of the first): thread
// p = i·J + j starts at Q_j + R_i, one affine addition (the host keeps the two tables apart: initPoints)
@compute @workgroup_size(${WG})
fn init(@builtin(global_invocation_id) gid: vec3<u32>) {
  let p = gid.x;
  if (p >= prm.npts) { return; }
  let J = prm.steps; let j = p % J; let i = p / J;
  let qx = ini_pt(j, 0u); let qy = ini_pt(j, 1u);
  let rx = ini_pt(J + i, 0u); let ry = ini_pt(J + i, 1u);
  let l = fe_mul(fe_inv(fe_norm(fe_subr(rx, qx))), fe_subr(ry, qy));
  let x3 = fe_norm(fe_sub2r(fe_sqr(l), qx, rx));
  store(p, 0u, x3);
  store(p, 1u, fe_norm(fe_subr(fe_mul(l, fe_subr(qx, x3)), qy)));
}
`);
  }

  // ---------- engine ----------
  // the card returned wrong results: the caller stops searching on it (err.code 'gpu-wrong') and searches the piece
  // again from its start once the card passes a full self-test (err.restart: keys may be missing before the pos)
  function wrong(m) { var e = new Error(m); e.code = 'gpu-wrong'; e.restart = true; return e; }
  // The shape (K, threads) is set by the host (reshape), not compiled in: one compile serves every shape.
  function Engine(device, adapterInfo, opts) {
    this.device = device; this.info = adapterInfo || {};
    // ms per dispatch: 16 on Apple GPUs, which also draw the 120 Hz screen (smooth at no speed cost); 12 on a Mac
    // in Firefox, which names no vendor (16 drops the screen to 75 fps); elsewhere 60
    var vendor = String(this.info.vendor || '').toLowerCase(), nav = root.navigator || {};
    this.paceMs = vendor === 'apple' ? 16 : !vendor && /Mac/.test(nav.platform || nav.userAgent || '') ? 12 : 60;
    // dispatches per readback: more where readbacks come late (Firefox: a 100 ms timer) so the GPU never idles
    this.depth = 1;
    this.WG = opts.WG;
    var d = device;
    this.modInit = d.createShaderModule({ code: wgsl(this.WG, 'init', opts.nonce) });
    this.modStep = d.createShaderModule({ code: wgsl(this.WG, 'step', opts.nonce) });
    this.bgl = d.createBindGroupLayout({ entries: [0, 1, 2, 3, 4, 5, 6, 7].map(function (b) {
      return { binding: b, visibility: GPUShaderStage.COMPUTE, buffer: { type: b === 0 ? 'uniform' : (b >= 3 && b <= 5) || b === 7 ? 'read-only-storage' : 'storage' } };
    }) });
    this.layout = d.createPipelineLayout({ bindGroupLayouts: [this.bgl] });
    this.uni = d.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.outBytes = OUTWORDS * 4; this.zeros = new Uint32Array(OUTWORDS);
    this.out = d.createBuffer({ size: this.outBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
    this.tgs = d.createBuffer({ size: (SIEVE_AT + 2 * SIEVE_WORDS) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    // Timestamps where available: the pace reads the GPU's own time, not the time between readbacks, which the
    // browser delays (Firefox up to 100 ms). Two read buffers: one is mapped while the next dispatch runs.
    this.tsq = device.features && device.features.has && device.features.has('timestamp-query') ? device.createQuerySet({ type: 'timestamp', count: 2 * MAXQ }) : null;
    if (this.tsq) this.tsRes = d.createBuffer({ size: 2 * MAXQ * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
    this.tsAt = Math.ceil(this.outBytes / 8) * 8;
    this.readBytes = this.tsq ? this.tsAt + 2 * MAXQ * 8 : this.outBytes;
    this.read = d.createBuffer({ size: this.readBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    this.read2 = d.createBuffer({ size: this.readBytes, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    // the sentinels that came back wrong when a search last ended with gpu-wrong ({ lane, step, off, key }): the next
    // self-test asks for them again
    this.failed = [];
    this.reshape(opts.K, opts.threads);
  }
  // the largest buffer of a shape: the prefix products
  function preBytes(K, threads) { return threads * (K + 1) * 40; }
  Engine.prototype.fits = function (K, threads) {
    var lim = this.device.limits || {};
    return preBytes(K, threads) <= Math.min(lim.maxStorageBufferBindingSize || 134217728, lim.maxBufferSize || 268435456);
  };
  // Not while a search runs (back: tryShape0 restoring the shape it left, not yet read by a search queued
  // meanwhile). A resume pos of the old shape then restarts its chunk (see search).
  Engine.prototype.reshape = function (K, threads, back) {
    var d = this.device, self = this;
    if (this.busy && !back) throw new Error('the shape cannot change while a search runs');
    if (!(K >= 1 && K <= 4096) || K !== Math.floor(K)) throw new Error('K must be a whole number from 1 to 4096');
    var J = Math.min(256, threads);
    if (!(threads >= 1) || threads % J) throw new Error('threads must be a multiple of ' + J);
    if (!this.fits(K, threads)) throw new Error('this graphics card cannot hold ' + threads + ' threads of ' + (2 * K + 1) + ' keys a step');
    ['pts', 'pts2', 'ini', 'tbl', 'pre'].forEach(function (k) { if (self[k]) self[k].destroy(); });
    this.K = K; this.threads = this.npts = threads; this.B = 2 * K + 1; this.J = J;
    this.iniFor = null; this.stepMs = 0;
    this.pts = d.createBuffer({ size: threads * 40 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    this.pts2 = d.createBuffer({ size: threads * 40 * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.maskAt = INI_T + (J + threads / J) * 40;
    this.ini = d.createBuffer({ size: (this.maskAt + Math.ceil(threads / 32)) * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    this.setMask(-1);
    this.pre = d.createBuffer({ size: preBytes(K, threads), usage: GPUBufferUsage.STORAGE });
    // i·G for i = 1..K, then (2K + 1)·G: x, y, -y each
    var tb = new Uint32Array((K + 1) * 60), g = [S.GX, S.GY];
    row(g, g, K).concat([S.mulG(BigInt(this.B))]).forEach(function (q, i) {
      tb.set(fe13(q[0]), i * 60); tb.set(fe13(q[1]), i * 60 + 20); tb.set(fe13(S.mod(-q[1])), i * 60 + 40);
    });
    this.tbl = d.createBuffer({ size: tb.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    d.queue.writeBuffer(this.tbl, 0, tb);
    this.bg = d.createBindGroup({ layout: this.bgl, entries: [this.uni, this.pts, this.out, this.ini, this.tbl, this.tgs, this.pre, this.pts2].map(function (b, i) { return { binding: i, resource: { buffer: b } }; }) });
    // point buffers swapped: init writes the expected centres into pts2
    this.bg2 = d.createBindGroup({ layout: this.bgl, entries: [this.uni, this.pts2, this.out, this.ini, this.tbl, this.tgs, this.pre, this.pts].map(function (b, i) { return { binding: i, resource: { buffer: b } }; }) });
  };
  // the threads that work: the first `count`, or all (-1)
  Engine.prototype.setMask = function (count) {
    var m = new Uint32Array(Math.ceil(this.npts / 32));
    if (count < 0) m.fill(0xffffffff); else for (var i = 0; i < count; i++) m[i >>> 5] |= 1 << (i & 31);
    this.device.queue.writeBuffer(this.ini, this.maskAt * 4, m);
  };
  // keys[j]·G into slot at + j, computed on the host; other slots untouched
  Engine.prototype.putPoints = function (buf, keys, at) {
    var n = this.npts, r = keys.length, a = new Uint32Array(r * 40), q = this.device.queue;
    at = at || 0;
    for (var j = 0; j < r; j++) {
      var p = S.mulG(keys[j]), x = fe13(p[0]), y = fe13(p[1]);
      for (var c = 0; c < 20; c++) { a[c * r + j] = x[c]; a[(20 + c) * r + j] = y[c]; }
    }
    for (c = 0; c < 40; c++) q.writeBuffer(buf, 4 * (c * n + at), a, c * r, r);
  };
  // Threads whose centres are not centre + t·seg: [] if none, null if too many to name. The init kernel itself
  // can be wrong (on an Apple GPU shared with another program), so a thread is wrong only if it differs from three
  // separate inits. Nothing may be unread when called.
  Engine.prototype.verifyAt = async function (centre, seg) {
    var bad = null;
    for (var k = 0; k < 3; k++) {
      await this.initPoints(centre, seg, true);
      var now = await this.verifyPass(this.npts);
      bad = now && bad ? bad.filter(function (t) { return now.indexOf(t) >= 0; }) : now;
      if (!bad || !bad.length) break;
    }
    return bad;
  };
  // One chain check against the expected centres in pts2, read back: the failed threads, or null if more than MAXBAD
  // or not all `expected` answered (the dispatch never ran)
  Engine.prototype.verifyPass = async function (expected) {
    this.clearOut();
    this.params(0, 0);
    this.dispatch(this.pVerify, this.npts);
    var vo = await this.readOut(), nb = vo[CHK_AT];
    return nb <= MAXBAD && nb + vo[CHK_AT + 1] === expected ? Array.from(vo.slice(CHK_AT + 2, CHK_AT + 2 + nb)) : null;
  };
  // keyOf(t)·G written by the host for each listed thread, one putPoints per run of neighbours
  Engine.prototype.fixPoints = function (buf, list, keyOf) {
    var ts = list.slice().sort(function (a, b) { return a - b; });
    for (var i = 0; i < ts.length;) {
      var keys = [keyOf(ts[i])];
      while (i + keys.length < ts.length && ts[i + keys.length] === ts[i] + keys.length) keys.push(keyOf(ts[i] + keys.length));
      this.putPoints(buf, keys, ts[i]);
      i += keys.length;
    }
  };
  // init the centres, then the host rewrites any the init kernel got wrong
  Engine.prototype.initSure = async function (centre, seg) {
    for (var k = 0; k < 5; k++) {
      await this.initPoints(centre, seg, false, true);
      var bad = await this.verifyAt(centre, seg);
      if (!bad) continue;
      if (bad.length) this.fixPoints(this.pts, bad, function (t) { return BigInt(centre) + BigInt(t) * BigInt(seg); });
      return;
    }
    throw wrong('the graphics card keeps returning wrong starting points: the piece is not searched');
  };
  // One thing at a time on the card: a self-test, shape change, bench or tune waits for the search queued before it
  // (and a search started meanwhile waits for it), so none overwrites another's targets, mask or points (e.g. the
  // pool's card test while /play searches on the same engine).
  Engine.prototype.serial = function (fn) {
    var before = this.running;
    var p = (async function () { if (before) await before.catch(function () { /* its own caller saw that */ }); return fn(); })();
    this.running = p;
    return p;
  };
  Engine.prototype.selftest = function (log) { var self = this; return this.serial(function () { return self.selftest0(log); }); };
  Engine.prototype.tryShape = function (K, threads) { var self = this; return this.serial(function () { return self.tryShape0(K, threads); }); };
  Engine.prototype.bench = function (seconds, onProgress) { var self = this; return this.serial(function () { return self.bench0(seconds, onProgress); }); };
  Engine.prototype.tune = function (opts) { var self = this; return this.serial(function () { return self.tune0(opts); }); };
  // reshape that may fail for memory: false, with the old shape kept. tryShape and tune only before the engine is
  // handed to the pages (common.js gpu()): the pool page reads e.shape() and e.again() when it calls search
  Engine.prototype.tryShape0 = async function (K, threads) {
    if (!this.fits(K, threads)) return false;
    var was = [this.K, this.threads];
    this.device.pushErrorScope('out-of-memory');
    try { this.reshape(K, threads); } catch (e) { await this.device.popErrorScope(); throw e; }
    if (!(await this.device.popErrorScope())) return true;
    this.reshape(was[0], was[1], true);
    return false;
  };
  // async pipelines: the page stays responsive while compiling; returns ms
  Engine.prototype.compile = async function () {
    var d = this.device, L = this.layout, t0 = performance.now();
    var mods = [this.modInit, this.modStep];
    for (var i = 0; i < mods.length; i++) {
      var ci = mods[i].getCompilationInfo ? await mods[i].getCompilationInfo() : null;
      var errs = ci ? ci.messages.filter(function (m) { return m.type === 'error'; }) : [];
      if (errs.length) throw new Error('WGSL: ' + errs[0].message + ' (line ' + errs[0].lineNum + ')');
    }
    var r = await Promise.all([
      d.createComputePipelineAsync({ layout: L, compute: { module: this.modInit, entryPoint: 'init' } }),
      d.createComputePipelineAsync({ layout: L, compute: { module: this.modStep, entryPoint: 'step' } }),
      d.createComputePipelineAsync({ layout: L, compute: { module: this.modStep, entryPoint: 'verify' } }),
      d.createComputePipelineAsync({ layout: L, compute: { module: this.modStep, entryPoint: 'probe' } }),
    ]);
    this.pInit = r[0]; this.pStep = r[1]; this.pVerify = r[2]; this.pProbe = r[3];
    return performance.now() - t0;
  };
  // a hash's two sieve words (tgs index) and bits
  function sieveOf(w) {
    var b1 = w[0] & SIEVE_MASK, b2 = w[1] & SIEVE_MASK;
    return [[SIEVE_AT + (b1 >>> 5), 1 << (b1 & 31)], [SIEVE_AT + SIEVE_WORDS + (b2 >>> 5), 1 << (b2 & 31)]];
  }
  // the bucket of hash words w (as check() finds it), and a free place in it (the table's owners) or -1
  function bucketOf(w, salt) { return Math.imul((w[2] ^ salt) | 0, -1640531535) >>> (32 - NBKT_BITS); }
  function freeIn(own, w, salt) { var b0 = bucketOf(w, salt) * BW; for (var j = 0; j < BW; j++) if (own[b0 + j] < 0) return b0 + j; return -1; }
  // the hash160s to look for (hex strings); an empty list finds nothing. The table holds no sentinel then; the
  // probe's copy in ini is written too.
  Engine.prototype.targets = function (list) {
    if (list.length > MAXTARGETS) throw new Error('at most ' + MAXTARGETS + ' targets');
    var a = new Uint32Array(SIEVE_AT + 2 * SIEVE_WORDS), pr = new Uint32Array(1 + MAXTARGETS * 5);
    var tab = new Uint32Array(BANK * 5), own = new Int32Array(BANK).fill(-1), ovf = [], salt = this.salt = Math.floor(Math.random() * 4294967296) >>> 0;
    pr[0] = list.length;
    list.forEach(function (h, i) {
      var w = S.hexToWords(h), k = freeIn(own, w, salt);
      pr.set(w, 1 + i * 5);
      sieveOf(w).forEach(function (x) { a[x[0]] |= x[1]; });
      if (k < 0) { a.set(w, 1 + ovf.length * 5); ovf.push(i); } else { tab.set(w, k * 5); own[k] = i; }
    });
    a[0] = ovf.length;
    a.set(tab, 1 + OVF * 5);
    this.device.queue.writeBuffer(this.tgs, 0, a);
    this.device.queue.writeBuffer(this.ini, INI_PROBE * 4, pr);
    // the host's copy of the table (tab; own: each place's owner; ovf: the targets in the overflow places) and of
    // the sieves: the targets' alone (sieve), and as the card holds them, with the sentinels of the moment (work);
    // used: the sentinels' places, touched: the sieve words they set
    this.tab = tab; this.own = own; this.ovf = ovf; this.used = [];
    this.sieve = a.slice(SIEVE_AT); this.work = this.sieve.slice(); this.touched = [];
    this.nPub = list.length;
  };
  // the target a place holds (its index in the list), or -1 (empty, a sentinel's, or no place)
  Engine.prototype.targetAt = function (i) {
    if (i < OVF) return i < this.ovf.length ? this.ovf[i] : -1;
    var o = i < PLACES ? this.own[i - OVF] : -1;
    return o < SENTOWN ? o : -1;
  };
  // The table's sentinels, in three calls. sentClear: the last ones taken out of the host's copy (their places, their
  // sieve bits). sentPut(w): one (hash160 words) into a free place of its bucket, as a target's: its place, or -1 (the
  // bucket is full). sentWrite: the table written whole, then the sieves. Queue order keeps a dispatch already queued
  // with the table and sieves it was queued with, and one queued later with these. Buckets, not a list scanned on
  // every pass: a list costs 1.5 to 2.3% of the speed, a bucket nothing measurable.
  Engine.prototype.sentClear = function () {
    var tab = this.tab, own = this.own, cur = this.work, base = this.sieve;
    this.used.forEach(function (k) { tab.fill(0, k * 5, k * 5 + 5); own[k] = -1; });
    this.touched.forEach(function (i) { cur[i] = base[i]; });
    this.used = []; this.touched = [];
  };
  Engine.prototype.sentPut = function (w) {
    var cur = this.work, touched = this.touched, k = freeIn(this.own, w, this.salt);
    if (k < 0) return -1;
    this.tab.set(w, k * 5); this.own[k] = SENTOWN; this.used.push(k);
    sieveOf(w).forEach(function (y) { var i = y[0] - SIEVE_AT; cur[i] |= y[1]; touched.push(i); });
    return OVF + k;
  };
  Engine.prototype.sentWrite = function () {
    this.device.queue.writeBuffer(this.tgs, 4 * (1 + OVF * 5), this.tab);
    this.device.queue.writeBuffer(this.tgs, 4 * SIEVE_AT, this.work);
  };
  Engine.prototype.params = function (steps, stepBase) {
    this.device.queue.writeBuffer(this.uni, 0, new Uint32Array([this.npts, steps, stepBase, this.K, this.maskAt, this.salt || 0, 0, 0]));
  };
  // The probe: every target looked up by the card from the host's own copy; false if one is not found at its place (a
  // sieve bit or a word of it lost in the card's memory: its key alone would be missed, and no sentinel shares its
  // bits). Nothing may be unread when called. (Its dispatch's step_base is 0xffffffff, which no walk's reaches:
  // tests/faults.js tells it by that.)
  Engine.prototype.probe = async function () {
    this.clearOut();
    this.params(1, 0xffffffff);
    this.dispatch(this.pProbe, this.nPub);
    var got = new Uint8Array(this.nPub);
    (hits(await this.readOut(), 0, this) || []).forEach(function (h) { if (h.t < got.length && h.ti === h.t) got[h.t] = 1; });
    return got.every(function (x) { return x === 1; });
  };
  // q: this dispatch's timestamp slot within its readback
  Engine.prototype.dispatch = function (pipe, n, q, bg) {
    var enc = this.device.createCommandEncoder(), ts = this.tsq && q != null && q < MAXQ;
    var pass = enc.beginComputePass(ts ? { timestampWrites: { querySet: this.tsq, beginningOfPassWriteIndex: 2 * q, endOfPassWriteIndex: 2 * q + 1 } } : undefined);
    pass.setPipeline(pipe); pass.setBindGroup(0, bg || this.bg);
    pass.dispatchWorkgroups(Math.ceil(n / this.WG));
    pass.end();
    this.device.queue.submit([enc.finish()]);
  };
  // The out buffer copied into read buffer i after everything queued so far. The search queues its next dispatch
  // before waiting on this: an idle gap every 60 ms keeps a laptop GPU at half its clock. nq: dispatches with
  // timestamps since the last readback; the words get gpuMs (their GPU time) or null if absent or nonsense. words:
  // only the first that many (a search's readback: the hits written so far, not the chain check's area)
  Engine.prototype.readTo = function (i, nq, words) {
    var buf = i ? this.read2 : this.read, n = words ? words * 4 : this.outBytes, enc = this.device.createCommandEncoder(), at = this.tsAt;
    nq = this.tsq ? Math.min(nq || 0, MAXQ) : 0;
    enc.copyBufferToBuffer(this.out, 0, buf, 0, n);
    if (nq) { enc.resolveQuerySet(this.tsq, 0, 2 * nq, this.tsRes, 0); enc.copyBufferToBuffer(this.tsRes, 0, buf, at, 16 * nq); }
    this.device.queue.submit([enc.finish()]);
    var len = nq ? at + 16 * nq : n;
    return buf.mapAsync(GPUMapMode.READ, 0, len).then(function () {
      var m = buf.getMappedRange(0, len), r = new Uint32Array(m.slice(0, n)), g = null;
      if (nq) {
        var t = new BigUint64Array(m.slice(at, at + 16 * nq)), ns = 0n;
        for (var k = 0; k < nq && g !== false; k++) { if (t[2 * k + 1] < t[2 * k]) g = false; else ns += t[2 * k + 1] - t[2 * k]; }
        if (g !== false && ns > 0n) g = Number(ns) / 1e6;
      }
      r.gpuMs = g || null;
      buf.unmap();
      return r;
    });
  };
  Engine.prototype.readOut = function () { return this.readTo(0); };
  // the hits in a readback from hit `from` on: [{ t, s, off, place, ti (the target its place holds, or -1) }]; null
  // if there are more than the ring holds or than were read back (hits lost)
  function hits(o, from, e) {
    var n = o[0], r = [], cap = Math.min(RING, (o.length - 1) >> 2);
    from = from || 0;
    if (n - from > RING || (cap < RING && n > cap)) return null;
    for (var k = from; k < n; k++) { var b = 1 + (k % RING) * 4; r.push({ t: o[b], s: o[b + 1], off: o[b + 2], place: o[b + 3], ti: e.targetAt(o[b + 3]) }); }
    return r;
  }
  Engine.prototype.clearOut = function () { this.device.queue.writeBuffer(this.out, 0, this.zeros); };
  // base, base + d, ...: n affine points, one inversion for all
  function row(base, d, n) {
    var js = [], q = [base[0], base[1], 1n];
    for (var i = 0; i < n; i++) { js.push(q); q = S.jadd(q, d[0], d[1]); }
    return S.toAffineAll(js);
  }
  // Thread p = i·J + j starts at Q_j + R_i, Q_j = (centre - Z + j·seg)·G, R_i = (Z + i·J·seg)·G (R kept per seg).
  // Z far above any key keeps Q != ±R: the addition has no equal-points case (it would give a wrong point and
  // leave that thread's keys unchecked).
  var Z = 1n << 200n;
  Engine.prototype.initPoints = async function (centre, seg, second, nowait) {
    var J = this.J, I = this.npts / J, c = this.iniFor, put = function (a, pts, at) { pts.forEach(function (p, i) { a.set(fe13(p[0]), (at + i) * 40); a.set(fe13(p[1]), (at + i) * 40 + 20); }); };
    if (BigInt(centre) + BigInt(seg) * BigInt(this.npts) >= Z) throw new Error('keys from 2^200 on are not searched here');
    var d = S.mulG(BigInt(seg));
    if (!c || c.seg !== seg) {
      c = this.iniFor = { seg: seg, a: new Uint32Array((J + I) * 40) };
      put(c.a, row(S.mulG(Z), S.mulG(BigInt(seg) * BigInt(J)), I), J);
    }
    put(c.a, row(S.mulG(S.N + BigInt(centre) - Z), d, J), 0);
    this.device.queue.writeBuffer(this.ini, INI_T * 4, c.a);
    this.params(J, 0);
    this.dispatch(this.pInit, this.npts, null, second ? this.bg2 : this.bg);
    // not awaited for the check's own init or when a check follows (nowait): the compare behind it is read instead
    if (!second && !nowait) await this.readOut();
  };

  // The self-test: keys planted in random places, new ones each time, on random threads (the first and the last
  // among them), steps and offsets (a block's two edges and its centre among them), several a dispatch: each must
  // be found exactly there, under its target, and nothing else. Every thread works, from centres the init kernel
  // made (initSure). Then the keys the card got wrong when a search last ended with gpu-wrong (failed), each in its
  // lane, at its step and offset: wrong again, they stay for the next test; right, they are forgotten. Throws on a
  // fault.
  Engine.prototype.selftest0 = async function (log) {
    var n = this.npts, K = this.K, B = BigInt(this.B), steps = 2, rounds = 3, per = 8;
    var rnd = function (m) { return Math.floor(Math.random() * m); };
    var seg = BigInt(rounds * steps * this.B + 1 + rnd(1 << 20)), start = (1n << 69n) + BigInt(rnd(1 << 30)) * (1n << 30n) + BigInt(rnd(1 << 30));
    var keyAt = function (p) { return start + BigInt(p[0]) * seg + BigInt(p[1]) * B + BigInt(p[2]); };
    await this.initSure(start + BigInt(K), Number(seg));
    for (var r = 0; r < rounds; r++) {
      var ps = [], had = {};
      for (var j = 0; j < per; j++) {
        var p = [!r && !j ? 0 : !r && j === 1 ? n - 1 : rnd(n), r * steps + rnd(steps), j === 2 ? 0 : j === 3 ? 2 * K : j === 4 ? K : rnd(2 * K + 1)];
        if (!had[p]) { had[p] = 1; ps.push(p); }
      }
      // (the first target is a decoy outside the chunk: an empty place in the list never reaches the comparison)
      this.targets([S.hash160OfKey(start - 5n)].concat(ps.map(function (p) { return S.hash160OfKey(keyAt(p)); })));
      this.params(steps, r * steps);
      this.clearOut();
      this.dispatch(this.pStep, n);
      var got = hits(await this.readOut(), 0, this) || [];
      for (var i = 0; i < ps.length; i++) {
        p = ps[i];
        var h = got.filter(function (x) { return x.ti === i + 1; })[0];
        if (!h || got.length !== ps.length || h.t !== p[0] || h.s !== p[1] || h.off !== p[2]) throw wrong('self-test: the key planted at thread ' + p[0] + ', step ' + p[1] + ', offset ' + (p[2] - K) + ' was not found there (' + JSON.stringify(got.slice(0, 20)) + ')');
      }
    }
    for (i = 0; i < this.failed.length; i++) {
      var f = this.failed[i], c = f.key - BigInt(f.off) + BigInt(K);
      if (f.lane >= n || f.off > 2 * K || c <= 0n) continue;
      this.fixPoints(this.pts, [f.lane], function () { return c; });
      this.targets([S.hash160OfKey(start - 5n), S.hash160OfKey(f.key)]);
      this.params(1, f.step);
      this.clearOut();
      this.dispatch(this.pStep, n);
      got = hits(await this.readOut(), 0, this) || [];
      if (!got.some(function (x) { return x.ti === 1 && x.t === f.lane && x.s === f.step && x.off === f.off; })) throw wrong('self-test: a key the card got wrong in its last search is wrong again (thread ' + f.lane + ', offset ' + (f.off - K) + ')');
    }
    this.failed = [];
    if (log) log(rounds * per + ' keys planted in random places (the first and the last thread, a block\'s edges and its centre among them), every thread working, are found exactly, and nothing else');
    return true;
  };

  // ---------- a lighter load (search opts.load) ----------
  // The card rests between dispatches so it searches at about a share of its full speed. Measured on an RTX 3090
  // (Chrome on Vulkan, nvidia-smi): any idle gap drops an NVIDIA card to a low clock (~800 MHz, memory at half), so
  // working 95% of the time gives half the speed at half the power with as many keys per joule (6.2 vs 6.4 M/J);
  // working less loses some of that (a quarter of the speed at 37% of the power), as the card's floor stays. Hence the
  // share asked for is one of the speed, not of the time: the governor sets the working share from the speed it gets
  // against the card's full speed (the engine's fullRate: learnt while searching at full, or in a first window at full).
  // A card that keeps its clock in the gaps just works that share of the time. duty: the share of time at work
  function Governor(want, duty) { this.want = want; this.duty = duty || (want >= 0.45 ? 0.95 : 0.5); }
  // got: the share of the full speed the last window gave
  Governor.prototype.adjust = function (got) {
    if (!(got > 0) || !isFinite(got)) return;
    this.duty = Math.max(0.03, Math.min(0.97, this.duty * Math.pow(this.want / got, 0.7)));
  };
  // the speed window (ms) the governor and fullRate learn from; the most work counted for one rest (a hidden tab's
  // batch is ~2 s; a computer asleep or a frozen page must not earn an hour's rest) and the longest rest
  var LOAD_WIN = 2500, WORK_MAX = 4500, REST_MAX = 15000;
  // A rest of `ms`: timed in a worker (engine/rest.js), as a hidden tab's own timers are held back (to a second, after
  // five minutes to a minute) and a search in the background (pool.js "Keep searching in the background") would all
  // but stop; plain setTimeout where there is no worker. Never longer than ms + 2 s whatever the worker does
  var restW = null, restN = 0, restWait = {};
  var restURL = (function () { var c = root.document && root.document.currentScript; return c && c.src ? c.src.replace(/gpu\.js(\?[^#]*)?$/, 'rest.js$1') : ''; })();
  // hook(end): given the function that ends this rest at once (a Stop)
  function rest(ms, hook) {
    if (!(ms > 0)) return Promise.resolve();
    if (restW === null) {
      try {
        restW = restURL && root.Worker ? new Worker(restURL) : false;
        if (restW) {
          restW.onmessage = function (e) { var f = restWait[e.data]; if (f) { delete restWait[e.data]; f(); } };
          restW.onerror = function () { restW = false; Object.keys(restWait).forEach(function (k) { var f = restWait[k]; delete restWait[k]; f(); }); };
        }
      } catch (_) { restW = false; }
    }
    return new Promise(function (ok) {
      var id = ++restN, t = 0, end = function () { if (restWait[id]) delete restWait[id]; clearTimeout(t); ok(); };
      if (hook) hook(end);
      if (restW) { restWait[id] = end; restW.postMessage({ id: id, ms: ms }); t = setTimeout(end, ms + 2000); } else t = setTimeout(end, ms);
    });
  }

  // Steps per dispatch so one dispatch takes about `ms` (paceMs): longer ones freeze the browser or the desktop
  // where the same GPU draws the screen. stepMs: the last measured step time in this shape, to start from.
  function Pacer(ms, stepMs) { this.ms = ms || 60; this.s = 0; this.t = 0; this.steps = stepMs ? Math.max(1, Math.min(256, Math.round(this.ms / stepMs))) : 1; }
  Pacer.prototype.next = function (max) { return Math.max(1, Math.min(this.steps, max)); };
  // `ms`: time between two readbacks. With a dispatch queued ahead, a late readback is followed almost at once by
  // the next (0.1 ms), which alone would read as a far faster card (and freeze the browser). Hence decayed sums over
  // the last few: a late readback can only shrink the pace.
  Pacer.prototype.took = function (steps, ms) {
    this.s = this.s * 0.7 + steps; this.t = this.t * 0.7 + Math.max(0, ms);
    if (this.t <= 0) return;
    var want = this.s * this.ms / this.t;
    this.steps = Math.max(1, Math.min(256, Math.round(this.steps * 0.5 + want * 0.5)));
  };
  // Dispatches queued per readback, so the GPU has work when a readback is late. Learns only from readbacks at
  // the current depth once the pace has settled (otherwise the idling is the pace's). Only grows, up to `cap`,
  // when the GPU idled a fifth of the time over >= 3 readbacks (Firefox's come in bunches).
  function Depth(d, cap) { this.d = Math.min(d || 1, cap); this.cap = cap; this.g = 0; this.w = 0; this.n = 0; }
  Depth.prototype.took = function (gpuMs, ms, nb, paceMs) {
    if (nb !== this.d || gpuMs / nb < paceMs * 0.7) return;
    this.g += gpuMs; this.w += Math.max(ms, gpuMs); this.n++;
    if (this.n < 3 && this.d > 1) return;
    if (this.g < this.w * 0.8) this.d = Math.min(this.cap, Math.max(this.d + 1, Math.ceil(this.d * this.w / this.g)));
    this.g = this.w = this.n = 0;
  };
  // One readback updates the pace (by GPU time where there are timestamps, but never under ms/4, so a driver
  // with far too small timestamps cannot run the pace away) and the depth. hold: pace learns nothing (a repeat walk).
  function learn(pace, depth, o, steps, ms, nb, hold) {
    if (!hold) pace.took(steps, o.gpuMs ? Math.max(o.gpuMs, ms / 4) : ms);
    if (o.gpuMs && depth) depth.took(o.gpuMs, ms, nb, pace.ms);
  }
  // at most ~250 ms queued: a stop waits for them
  function depthCap(ms) { return Math.max(1, Math.min(MAXQ, Math.floor(250 / ms))); }
  // The time of one step: the pace's, or at 1 step a dispatch (it can go no lower) the measured one (decayed, as the
  // pace's sums), which a step longer than `ms` makes longer: the pace's would read it as `ms`, and walks sized by it
  // would run many times longer than meant
  Pacer.prototype.stepTime = function () { return this.steps > 1 || !this.s ? this.ms / this.steps : Math.max(this.ms, this.t / this.s); };
  // from an upper bound on the time (a hidden tab, see search): only ever more steps
  Pacer.prototype.grow = function (steps, ms) {
    var want = steps * this.ms / ms;
    if (want >= this.steps + 0.5) this.steps = Math.min(256, Math.max(this.steps + 1, Math.round(this.steps * 0.5 + want * 0.5)));
  };

  // The end of a walk that starts at step `safe` of a chunk of segSteps: `len` steps on, or the chunk's end where
  // the rest after it would be under half a walk, or under `need` steps: a walk needs lanes / BAND steps to give
  // every lane its sentinel (the table holds BAND of them at a time), so no walk is left shorter than that
  function walkEnd(safe, segSteps, len, need) { return segSteps - (safe + len) < Math.max(len / 2, need) ? segSteps : safe + len; }
  // each thread's segment of a chunk, in keys: at most segMax, whole steps
  Engine.prototype.seg = function (from, to, segMax) {
    var n = BigInt(this.npts), B = BigInt(this.B), seg = (BigInt(to) - BigInt(from) + n) / n, max = BigInt(segMax || 1 << 22);
    if (seg > max) seg = max;
    return ((seg + B - 1n) / B) * B;
  };
  // a resume pos of another shape cannot continue on this engine
  Engine.prototype.shape = function (from, to, segMax) { return this.K + '/' + this.npts + '/' + this.seg(from, to, segMax); };
  // Whether a search of [from, to] resumed at pos (opts.resume; null: from its start) walks key k again. It skips
  // the chunks before pos.chunk and, in that chunk, each thread's first pos.done steps (a pos of another shape: none
  // of the chunk). The pool page keeps only the check keys found there: the rest the resumed search must find itself
  Engine.prototype.again = function (from, to, pos, k, segMax) {
    if (!pos) return true;
    var c = BigInt(from) + BigInt(pos.chunk), d = BigInt(k) - c, seg = this.seg(from, to, segMax), B = BigInt(this.B);
    if (d < 0n) return false;
    var done = pos.shape === this.shape(from, to, segMax) ? BigInt(Math.max(0, Math.min(Number(seg / B), Number(pos.done) || 0))) : 0n;
    return d >= seg * BigInt(this.npts) || d % seg >= done * B;
  };
  // Brute force [from, to] for one hash160 or several (the first is the main one); resolves with the main key, or
  // null at the end or on stop(). The main key is found also where the walk passes [from, to] (the last steps' keys
  // past `to`), resolved and told to onHit as any; the other targets' hits only inside [from, to]. opts.onHit(key,
  // index) for every hit, checked against the reference. onProgress gets pos { chunk, done, shape }; opts.resume = a
  // pos continues there, but a pos of another shape (or none) restarts its chunk, so no key is ever skipped. One
  // search at a time: a new one waits for the last's final readback (else a fast Stop/Start maps the same read
  // buffer twice).
  // A chunk is walked in walks of a few seconds, and a walk counts only once it has passed every check:
  // - the chain check: each thread's centre is where it must be (a thread's that is not: its span is walked again
  //   on another lane at the chunk's end, the repair pass; too many to name: the whole walk again);
  // - sentinels: keys of the walk hashed here, put in the table among the targets and written by the card exactly
  //   as a target's hit. EVERY lane gets one in every walk, the lanes taking their turn from a random one, some at
  //   every step, at random offsets (plant), and each must come back once, from exactly its place. Never reported.
  //   (A walk of fewer steps than lanes / BAND cannot give every lane one: it gets what the table holds. No piece
  //   of the pool is that short on any shape of tune()'s ladder);
  // - every hit's key must hash to its target (else the card wrote a wrong place: a key it skipped);
  // - the probe: every target is still found in the card's copy.
  // A walk with a sentinel, a hit or the probe wrong (in threads whose centres were right) is walked again, the
  // sentinels that came back wrong planted again beside the new ones: wrong again, the fault is no one-off, and the
  // search ends with err.code 'gpu-wrong' and err.restart (the caller searches the piece again from its start, after a
  // self-test: it asks for those sentinels once more, so a card that still gets them wrong does not search), as it
  // does when the ring overflows and at the chain check's give-ups. The pos is the end of the last walk that passed:
  // a Stop inside a walk gives that walk up, never a key.
  // opts.chain false: no checks at all (tests); opts.onCheck({ sentinels, hits, probe }) at a walk that failed these,
  // opts.onRepair(threads, of) at one the chain check failed (the pool page counts them).
  Engine.prototype.search = function (from, to, targets, onProgress, opts) {
    var self = this; opts = opts || {};
    var list = (Array.isArray(targets) ? targets : [targets]).map(function (t) { return String(t).toLowerCase(); });
    // wake: ends the rest under way (a lighter load), so a Stop never waits for it
    var stopped = false, wake = null, handle = { stop: function () { stopped = true; if (wake) wake(); } };
    from = BigInt(from); to = BigInt(to);
    var seen = {}, chain = opts.chain !== false, total, n, B, K, seg, segSteps, pace, depth, shape;
    this.busy = (this.busy || 0) + 1;
    handle.done = this.serial(async function () {
      // the shape as it is when this search starts, not when it was queued: a shape change queued before it (a tune
      // that went back to the old shape on running out of memory) is over by then
      total = to - from + 1n; n = BigInt(self.npts); B = BigInt(self.B); K = BigInt(self.K);
      seg = self.seg(from, to, opts.segMax);
      segSteps = Number(seg / B); pace = new Pacer(self.paceMs, self.stepMs);
      depth = new Depth(self.depth, depthCap(pace.ms));
      shape = self.shape(from, to, opts.segMax);
      // A range from K + 1 would put a centre at 2K + 1 and add (2K + 1)·G to itself (no equal-points case):
      // start one key lower; that key is dropped like any hit outside the range (but the main target's: see handle1).
      var chunk = from === K + 1n ? from - 1n : from, checked = 0n, t0 = performance.now(), first = 0;
      if (opts.resume) {
        chunk = from + BigInt(opts.resume.chunk);
        first = opts.resume.shape === shape ? Math.max(0, Math.min(segSteps, Number(opts.resume.done) || 0)) : 0;
        checked = (chunk - from) + BigInt(first) * B * n;
        if (checked < 0n) checked = 0n;
      }
      var checked0 = checked; // the rate counts only this run's keys
      // the load asked for (opts.load(): the share of the full speed, 1 at full) and its speed window; gov: the governor
      var ld = { want: 1, t: 0, k: 0, gov: null, workT: 0 };
      // a hit's key: this, less K, plus its offset
      var centreAt = function (t, step) { return chunk + K + BigInt(t) * seg + BigInt(step) * B; };
      self.targets(list);
      // neighbouring lanes' keys at one step and offset are seg apart
      var segG = S.mulG(seg);
      while (chunk <= to && !stopped) {
        // `pend`: the previous readback, read while the next dispatch is queued. The out buffer is not cleared
        // inside a walk (a clear would race the queued dispatch): `used` counts the hits already handled.
        var pend = null, cur = null, rb = 0, used = 0, lastT = performance.now(), found = null;
        // safe: steps that passed the checks; hi: end of the current walk; jobs: thread spans to walk again
        // ({ t, e0, len, tries }); fix: the repair pass running; quiet: a repeat walk (no progress, no pace learned)
        var safe = first, done = first, lo = first, hi = segSteps, needInit = true, tries = 0, jobs = [], fix = null, quiet = false;
        // the walk's sentinels: lanes that have one (in a repair pass: slots; the first is lane `rot`, so a lane's
        // turn comes at another step in every walk), how many were planted, those that came back wrong; the lanes of
        // hits whose key did not hash to their target; the last walk's wrong sentinels, planted again in this one;
        // whether the last walk failed by these
        var lane = 0, rot = 0, planted = 0, missed = [], wrongHits = [], again = [], hashBad = false;
        // the key a lane (in a repair pass: a slot) checks at a step and offset
        var keyAt = function (t, step, off) { var j = fix ? fix.jobs[t] : null; return (j ? centreAt(j.t, j.e0 + step) : centreAt(t, step)) - K + BigInt(off); };
        var handle1 = function (o, at) {
          var hs = hits(o, used, self);
          if (!hs) throw wrong('the graphics card wrote ' + (o[0] - used) + ' hits in one readback, more than it can have: the piece is not reported');
          used = o[0];
          for (var i = 0; i < hs.length; i++) {
            var h = hs[i], pl = null;
            // a sentinel's: at a place of the plant whose steps it lies in
            for (var q = 0; q < at.plants.length && !pl; q++) if (h.s >= at.plants[q].base && h.s < at.plants[q].end) pl = at.plants[q];
            var x = pl ? pl.byPlace.get(h.place) : null;
            if (x) { x.hits.push(h); continue; }
            // a hit at a place that holds no target, from a slot with no job, or whose key does not hash to its
            // target: the card wrote a wrong place
            var key = keyAt(h.t, h.s, h.off);
            if (h.ti < 0 || h.ti >= list.length || (fix && !fix.jobs[h.t]) || key <= 0n || S.hash160OfKey(key) !== list[h.ti]) { wrongHits.push(h.t); continue; }
            // a hit outside [from, to] (segments are whole steps, so the last threads walk past `to`, up to ~0.4%
            // of a pool piece, more of a small range; a range from K + 1 starts at from - 1) is dropped, but the main
            // target's: its key, checked by its hash just above, is the find wherever it lies (the piece that holds it
            // may never be searched). The check keys lie inside the range (the pool draws them there); the sentinels
            // never get here
            if (seen[key] || (h.ti !== 0 && (key < from || key > to))) continue;
            seen[key] = 1;
            if (opts.onHit) opts.onHit(key, h.ti);
            if (h.ti === 0) found = key;
          }
          // each sentinel back once from exactly its place (in a repair pass two slots may walk the same key: there,
          // at least once and each time its key)
          at.plants.forEach(function (pl) { pl.recs.forEach(function (x) {
            var ok = x.hits.length && x.hits.every(function (h) { return keyAt(h.t, h.s, h.off) === x.key; })
              && (fix || (x.hits.length === 1 && x.hits[0].t === x.t && x.hits[0].s === x.s && x.hits[0].off === x.off));
            if (!ok) missed.push(x);
          }); });
          var now = performance.now(), ms = now - lastT;
          // the depth learns from visible readbacks only
          if (o.gpuMs || at.visible) {
            learn(pace, at.visible ? depth : null, o, at.steps, ms, at.batch, quiet);
            // (not under a lighter load: the card's clock is down then, and stepMs is its speed at full: walks, tune)
            if (!quiet && !ld.gov) self.stepMs = pace.stepTime();
            if (o.gpuMs && at.visible) self.depth = depth.d;
          }
          // hidden: grow only while the pace is a guess; a measured step beats times from a throttled tab's readbacks
          else if (!quiet && at.batch > 1 && !self.stepMs) pace.grow(at.st, (ms + 1000) / at.batch);
          lastT = now;
          if (!quiet) { lastAt = at; tell(); }
        };
        // the resume pos is the last step that passed the checks (before any span waiting to be walked again)
        var lastAt = null, tell = function () {
          if (!onProgress || !lastAt) return;
          var sec = (performance.now() - t0) / 1000, at = lastAt;
          onProgress({ checked: at.checked > total ? total : at.checked, total: total, rate: Number(at.checked - checked0) / sec, seconds: sec, pos: { chunk: (chunk - from).toString(), done: !chain ? at.done : jobs.length ? Math.min(safe, jobs[0].e0) : safe, shape: shape } });
        };
        // The sentinels of the dispatches that walk steps [base, base + steps), written to the table: the next m lanes
        // (of `live`) get one each, spread evenly over these steps (every step has some, where there are that many),
        // those of one step at one random offset, so their keys are seg apart (one multiplication, then additions, one
        // inversion for all; a repair pass's slots are not evenly spaced: a multiplication each). One whose bucket is
        // full moves to another key of its lane. With them, the last walk's wrong ones that lie in these steps: the
        // same keys. { base, end, recs, byPlace }
        var plant = function (base, steps, m, live) {
          var rnd = function (k) { return Math.floor(Math.random() * k); };
          var end = base + steps, recs = [], byPlace = new Map(), band = [], u = Math.random(), st = -1, off = 0, p = null;
          var put = function (x) { var k = x.w ? self.sentPut(x.w) : -1; if (k < 0) return false; x.hits = []; byPlace.set(k, x); recs.push(x); return true; };
          // (every lane has had its turn, and the table is the targets' alone already)
          if (!m && !again.length && !self.used.length) return { base: base, end: end, recs: recs, byPlace: byPlace };
          self.sentClear();
          again.forEach(function (x) { if (x.s >= base && x.s < end && keyAt(x.t, x.s, x.off) === x.key) put({ t: x.t, s: x.s, off: x.off, key: x.key, w: x.w, again: true }); });
          for (var j = 0; j < m; j++, lane++) {
            var sj = base + Math.min(steps - 1, Math.floor((j + u) * steps / m));
            // a new random offset at every step and every 16 lanes within it: a fault at one offset on every lane meets
            // ~16 x steps offsets a walk, not one per step
            if (sj !== st || j % 16 === 0) { st = sj; off = rnd(self.B); p = null; }
            var t = (rot + lane) % live, key = keyAt(t, st, off);
            p = key <= 0n ? null : p && t && !fix ? S.jadd(p, segG[0], segG[1]) : S.mulGJ(key);
            band.push({ t: t, s: st, off: off, key: key, p: p });
          }
          // (none is at infinity: their keys are above 0 and far below n)
          var js = band.filter(function (x) { return x.p; });
          S.toAffineAll(js.map(function (x) { return x.p; })).forEach(function (a, k) { js[k].w = S.hash160Words(a[0], a[1]); js[k].p = null; });
          band.forEach(function (x) {
            for (var k = 0; !put(x) && k < 3; k++) {
              x.s = base + rnd(steps); x.off = rnd(self.B); x.key = keyAt(x.t, x.s, x.off);
              var a = x.key > 0n ? S.mulG(x.key) : null;
              x.w = a ? S.hash160Words(a[0], a[1]) : null;
            }
          });
          self.sentWrite();
          planted += recs.length;
          return { base: base, end: end, recs: recs, byPlace: byPlace };
        };
        // a repair pass's jobs that failed again (null: none) wait for the next pass, a job's fifth failure a hard fault;
        // the search goes on with every thread
        var requeue = function (js) {
          js.forEach(function (j) {
            if (!j) return;
            if (++j.tries > 4) throw wrong('chain check: thread ' + j.t + ' failed five times over: the graphics card returns wrong results, and the piece is not reported');
            jobs.push(j);
          });
          jobs.sort(function (x, y) { return x.e0 - y.e0; });
          fix = null; self.setMask(-1); quiet = false; tell();
        };
        // the walk again from its start, a fifth time a hard fault
        var walkAgain = function () {
          if (++tries > 4) throw wrong('chain check: the threads did not end where they must, five times over: the graphics card returns wrong results, and the piece is not reported');
          quiet = true; needInit = true;
        };
        try {
        while ((safe < segSteps || jobs.length) && !stopped && found === null) {
          if (safe >= segSteps) {
            // the repair pass: the failed spans side by side, each from its own first step (no more of them than the
            // table holds sentinels for)
            fix = { jobs: jobs.splice(0, Math.min(self.npts, BAND)), len: 0 };
            fix.jobs.forEach(function (j) { fix.len = Math.max(fix.len, j.len); });
            self.putPoints(self.pts, fix.jobs.map(function (j) { return centreAt(j.t, j.e0); }));
            self.setMask(fix.jobs.length);
            lo = 0; hi = fix.len; quiet = true;
          } else {
            if (needInit) { if (!chain) await self.initPoints(centreAt(0, safe), Number(seg)); else await self.initSure(centreAt(0, safe), Number(seg)); needInit = false; }
            lo = safe;
            // a walk of 2 to 20 s, long enough that its check costs about 0.3% of the time, and that the table holds a
            // sentinel for every lane at the pace's steps a dispatch (walkEnd)
            if (!quiet) {
              var need = Math.ceil(self.npts / BAND), wl = Math.max(16, Math.round(Math.min(20000, Math.max(2000, CHECK_SHARE * (self.checkCost || 0))) / (self.stepMs || 20)), need * pace.steps);
              hi = chain ? walkEnd(safe, segSteps, wl, need) : segSteps;
            }
          }
          var live = fix ? fix.jobs.length : self.npts;
          lane = 0; rot = Math.floor(Math.random() * live); planted = 0; missed = []; wrongHits = [];
          // time from here: init and check time is not a late readback (it would grow the depth and shrink the pace)
          self.clearOut(); used = 0; lastT = performance.now(); ld.workT = lastT;
          for (done = lo; done < hi && !stopped && found === null;) {
            if (opts.isPaused && opts.isPaused()) {
              if (pend) { handle1(await pend.p, pend); pend = null; }
              var p0t = performance.now();
              while (opts.isPaused() && !stopped) await new Promise(function (r) { setTimeout(r, 250); });
              t0 += performance.now() - p0t; lastT = performance.now();
              ld.t = 0; // a paused time is no speed
              if (stopped || found !== null) break;
            }
            // A lighter load. fullRate is learnt over LOAD_WIN windows at full while the tab is seen (a hidden tab's
            // batches queue keys seconds before they are done), never from a window with a repeat walk or a repair pass
            // in it (`quiet`: no keys counted), never more than 20% lower at once. Below full (once fullRate is known:
            // until then this learns it at full), after a pace's worth of work the queue is drained, which is when the
            // keys counted are the keys done: the governor learns there, from windows of at least LOAD_WIN, then the card
            // rests for its share. The pace does not learn the rest (lastT); the rate counts it
            if (opts.load) {
              var lw = Number(opts.load());
              if (!(lw > 0 && lw < 1)) lw = 1;
              var tn = performance.now();
              if (lw !== ld.want || !ld.t) {
                if (lw !== ld.want) ld.gov = lw < 1 ? new Governor(lw, self.govDuty && self.govDuty[lw]) : null;
                ld.want = lw; ld.t = tn; ld.k = Number(checked); ld.workT = tn; ld.q = quiet;
              }
              if (quiet) ld.q = true;
              if ((lw === 1 || !self.fullRate) && tn - ld.t >= LOAD_WIN) {
                var kn = Number(checked);
                if (!ld.q && kn > ld.k && document.visibilityState !== 'hidden') {
                  var lr = (kn - ld.k) / ((tn - ld.t) / 1000);
                  self.fullRate = self.fullRate ? Math.max(0.8 * self.fullRate, 0.6 * self.fullRate + 0.4 * lr) : lr;
                }
                ld.t = tn; ld.k = kn; ld.q = quiet;
              } else if (ld.gov && self.fullRate && tn - ld.workT >= pace.ms) {
                if (pend) { handle1(await pend.p, pend); pend = null; }
                var td = performance.now(), kd = Number(checked);
                if (td - ld.t >= LOAD_WIN && kd > ld.k) {
                  if (!ld.q) { ld.gov.adjust((kd - ld.k) / ((td - ld.t) / 1000) / self.fullRate); (self.govDuty = self.govDuty || {})[lw] = ld.gov.duty; }
                  ld.t = td; ld.k = kd; ld.q = quiet;
                }
                var worked = Math.min(WORK_MAX, td - ld.workT);
                await rest(Math.min(REST_MAX, worked * (1 - ld.gov.duty) / ld.gov.duty), function (end) { wake = end; });
                wake = null;
                ld.workT = performance.now(); lastT = ld.workT;
                if (stopped || found !== null) break;
              }
            }
            // A hidden tab gets readbacks about once a second (Chrome throttles timers): queue ~2 s of dispatches
            // per readback and keep the pace learned while visible (it would read slow readbacks as a slow GPU).
            // With no measured step, the pace only grows (Pacer.grow) from an upper bound on the batch's time.
            var visible = document.visibilityState !== 'hidden';
            var st = pace.next(hi - done), base = done;
            var batch = visible ? depth.d : Math.min(MAXQ, Math.max(depth.d, Math.round(2000 / pace.ms)));
            // This readback's dispatches, in plants: the table holds one plant's sentinels at a time, so a plant
            // covers no more steps than give BAND lanes their turn (all lanes by the walk's end, some in every
            // step), and a readback no more plants than the ring holds hits for.
            var plants = [], nq = 0, room = RING - MAXTARGETS, want = Math.min(batch * st, hi - done);
            while (done - base < want && nq < MAXQ) {
              var ps = Math.min(want - (done - base), (MAXQ - nq) * st);
              if (chain) {
                var left = live - lane;
                if (left * ps > BAND * (hi - done)) ps = Math.max(1, Math.floor(BAND * (hi - done) / left));
                var m = Math.min(left, BAND, Math.ceil(left * ps / (hi - done)));
                if (plants.length && m + AGAIN > room) break;
                room -= m + AGAIN;
                plants.push(plant(done, ps, m, live));
              }
              for (var pe = done + ps; done < pe; nq++) {
                var sd = Math.min(st, pe - done);
                self.params(sd, done);
                // tests: a dropped dispatch, one thread's centre corrupted, or target i's first sieve bit lost in the
                // card's memory from this step on (again before every dispatch)
                var flt = opts.fault;
                if (flt && flt.corruptAt != null && done >= flt.corruptAt && !flt.did) { flt.did = 1; self.device.queue.writeBuffer(self.pts, 4 * (flt.thread || 0), new Uint32Array([1234])); }
                if (flt && flt.sieveAt != null && done >= flt.sieveAt) { var sw = sieveOf(S.hexToWords(list[flt.target || 0]))[0]; self.device.queue.writeBuffer(self.tgs, 4 * sw[0], new Uint32Array([(self.work[sw[0] - SIEVE_AT] & ~sw[1]) >>> 0])); }
                if (flt && flt.dropAt != null && done >= flt.dropAt && !flt.did) flt.did = 1;
                else
                self.dispatch(self.pStep, self.npts, nq);
                done += sd;
                if (!quiet) checked += BigInt(sd) * B * n;
              }
            }
            // (read back: the hits there can be so far, the ring at most)
            cur = { p: self.readTo(rb, nq, 1 + 4 * Math.min(RING, fix ? RING : planted + list.length + AGAIN)), done: done, checked: checked, steps: done - base, visible: visible, st: st, batch: nq, plants: plants };
            rb ^= 1;
            // if handling throws (a caller's callback), still await this read: the next search must not find a
            // read buffer mapped
            if (pend) { try { handle1(await pend.p, pend); } catch (err) { await cur.p.catch(function () {}); throw err; } }
            pend = cur;
          }
          // nothing left mapped or unread
          if (pend) { handle1(await pend.p, pend); pend = null; }
          if (found !== null) return found;
          // (a walk cut short is not checked: the pos stays at its start)
          if (stopped) break;
          if (!chain) { safe = hi; continue; }
          var c0 = performance.now(), probed = await self.probe(), bad;
          if (fix) { self.putPoints(self.pts2, fix.jobs.map(function (j) { return centreAt(j.t, j.e0 + fix.len); })); bad = await self.verifyPass(fix.jobs.length); }
          else bad = await self.verifyAt(centreAt(0, hi), Number(seg));
          // a check's cost sets the walk length (hi above)
          if (!fix) self.checkCost = performance.now() - c0;
          // the hash path: sentinels that came back wrong and hits that named a wrong key, in threads whose centres
          // were right (a wrong centre explains its own; with too many to name, the walk is done again anyway), a
          // target lost
          var badSet = new Set(bad || []), lost = missed.filter(function (x) { return !badSet.has(x.t); }), badHits = wrongHits.filter(function (t) { return !badSet.has(t); }).length;
          if (bad && (lost.length || badHits || !probed)) {
            if (opts.onCheck) opts.onCheck({ sentinels: lost.length, hits: badHits, probe: !probed });
            if (hashBad) {
              // what it got wrong twice, then the rest: asked again by the next self-test
              self.failed = lost.filter(function (x) { return x.again; }).concat(lost).slice(0, 8).map(function (x) { return { lane: x.t, step: x.s, off: x.off, key: x.key }; });
              throw wrong('the graphics card computed wrong results twice in a row (' + [lost.length ? lost.length + ' keys this page planted came back wrong or not at all' : '',
                badHits ? badHits + ' hits named keys that do not match their targets' : '', probed ? '' : 'a target it holds was lost'].filter(Boolean).join('; ') + '): the piece is not reported, and is searched again from its start');
            }
            // once: the targets written again, the walk (a repair pass: its jobs) again with these sentinels too
            hashBad = true; again = lost.slice(0, AGAIN);
            self.targets(list);
            if (fix) requeue(fix.jobs); else walkAgain();
            continue;
          }
          if (bad) { hashBad = false; again = []; }
          if (fix) {
            // jobs that failed again (all, if unnamed) wait for the next pass
            requeue(bad ? bad.map(function (slot) { return fix.jobs[slot]; }) : fix.jobs);
            continue;
          }
          if (bad && !bad.length) { safe = hi; tries = 0; quiet = false; tell(); continue; }
          if (opts.onRepair) opts.onRepair(bad ? bad.length : self.npts, self.npts);
          if (bad && !quiet) {
            // the failed threads' spans are walked again at the chunk's end; all centres restart from checked points
            bad.forEach(function (t) { jobs.push({ t: t, e0: safe, len: hi - safe, tries: 0 }); });
            safe = hi; needInit = true;
            continue;
          }
          // too many to name (a dropped dispatch), or a repeat walk failed: walk it all again now
          walkAgain();
        }
        } finally { if (fix) self.setMask(-1); }
        if (found !== null) return found;
        if (stopped) break;
        chunk += seg * n; first = 0;
      }
      return null;
    });
    var free = function () { self.busy--; };
    handle.done.then(free, free);
    return handle;
  };

  // keys per second for `seconds`, paced like the search
  Engine.prototype.bench0 = async function (seconds, onProgress) {
    var start = (1n << 70n) + 12345n, keys = 0, seg = 1 << 30, pace = new Pacer(this.paceMs, this.stepMs);
    var depth = new Depth(this.depth, depthCap(pace.ms)), gpuKeys = 0, gpuMs = 0;
    this.targets([S.hash160OfKey(3n)]);
    await this.initPoints(start, seg);
    var t0 = performance.now(), lastT = t0, pend = null, rb = 0;
    for (var base = 0; (performance.now() - t0) / 1000 < seconds;) {
      var st = pace.next(1 << 20), nb = 0;
      for (; nb < depth.d; nb++) { this.params(st, base); this.dispatch(this.pStep, this.npts, nb); base += st; }
      var cur = { p: this.readTo(rb, nb), st: st * nb, nb: nb }; rb ^= 1;
      if (pend) {
        var o = await pend.p;
        var now = performance.now();
        learn(pace, depth, o, pend.st, now - lastT, pend.nb, false);
        if (o.gpuMs) { gpuKeys += pend.st * this.B * this.npts; gpuMs += o.gpuMs; }
        lastT = now;
        keys += pend.st * this.B * this.npts;
        if (onProgress) { var sec = (now - t0) / 1000; onProgress(keys / sec, keys, sec); }
      }
      pend = cur;
    }
    if (pend) { await pend.p; keys += pend.st * this.B * this.npts; }
    var rate = keys / ((performance.now() - t0) / 1000);
    // with timestamps, the GPU's own rate: a short bench's last readback can be 100 ms late
    if (gpuMs > 0 && gpuKeys >= keys / 2) rate = gpuKeys / gpuMs * 1000;
    this.stepMs = this.B * this.npts / rate * 1000;
    this.depth = depth.d;
    return rate;
  };

  // tune()'s shapes [K, threads], each step about twice the keys of the one before
  var LADDER = [[32, 2048], [32, 4096], [64, 4096], [64, 8192], [128, 8192], [128, 16384], [128, 32768], [128, 65536], [128, 131072]];
  // Up the ladder while the speed grows and a step stays short (a dispatch is at least one step, and a slow card
  // with a large shape would freeze the screen). Leaves the engine in the picked shape; returns { K, threads, rate }.
  // opts: seconds (per shape, 0.5), warm (s before the first, 1), stepMs (longest step), onShape({K, threads}, rate).
  Engine.prototype.tune0 = async function (opts) {
    opts = opts || {};
    var sec = opts.seconds || 0.5, stepMs = opts.stepMs || Math.min(25, this.paceMs), best = null;
    for (var i = 0; i < LADDER.length; i++) {
      var K = LADDER[i][0], T = LADDER[i][1];
      if (!(await this.tryShape0(K, T))) break;
      if (!i && opts.warm !== 0) await this.bench0(opts.warm || 1);
      // twice, the faster counted: a card shared with other work, or still waking, reads slow now and then, and one
      // slow reading would end the climb (or pick a smaller shape) by chance
      var rate = Math.max(await this.bench0(sec), await this.bench0(sec));
      if (opts.onShape) opts.onShape({ K: K, threads: T }, rate);
      if (best && (T * (2 * K + 1) / rate * 1000 > stepMs || rate < best.rate * 1.02)) break;
      best = { K: K, threads: T, rate: rate };
    }
    if (!best) throw new Error('the graphics card could not hold the buffers of the engine');
    if (this.K !== best.K || this.threads !== best.threads) this.reshape(best.K, best.threads);
    this.stepMs = best.threads * (2 * best.K + 1) / best.rate * 1000;
    return best;
  };

  // opts: K, threads (default: small enough for any card, for tune to raise), WG, log, nonce (tests: skip the
  // shader cache)
  async function create(opts) {
    opts = Object.assign({ K: 64, WG: 64, threads: 4096, powerPreference: 'high-performance' }, opts || {});
    if (!root.navigator || !navigator.gpu) throw new Error('This browser has no WebGPU');
    var adapter = await navigator.gpu.requestAdapter({ powerPreference: opts.powerPreference });
    if (!adapter) throw new Error('No GPU adapter');
    var info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo() : {});
    if (opts.log) opts.log('Adapter: ' + ([info.vendor, info.architecture, info.description].filter(Boolean).join(' — ') || 'unnamed') + (adapter.isFallbackAdapter ? ' (software fallback)' : ''));
    // large shapes need storage buffers above the default limit
    var lim = {}, al = adapter.limits || {};
    ['maxStorageBufferBindingSize', 'maxBufferSize'].forEach(function (k) { if (al[k]) lim[k] = al[k]; });
    var feats = adapter.features && adapter.features.has && adapter.features.has('timestamp-query') ? ['timestamp-query'] : [];
    var device = await adapter.requestDevice({ requiredLimits: lim, requiredFeatures: feats });
    var lost = null;
    device.lost.then(function (l) { lost = l; });
    var e = new Engine(device, info, opts);
    e.lostReason = function () { return lost ? (lost.message || lost.reason || 'device lost') : null; };
    try { e.compileMs = await e.compile(); }
    catch (err) {
      if (lost || /dropped|lost/i.test(err && err.message)) throw new Error('the GPU driver reset while compiling the engine (' + (e.lostReason() || err.message) + '). The CPU engine still works.');
      throw err;
    }
    return e;
  }

  // layout: the buffers' places, a hash's bucket and a walk's end, for tests/checks.test.js (an emulated card)
  var layout = { OVF: OVF, BW: BW, BANK: BANK, NSENT: NSENT, BAND: BAND, AGAIN: AGAIN, RING: RING, CHK_AT: CHK_AT, MAXBAD: MAXBAD, walkEnd: walkEnd,
    SIEVE_AT: SIEVE_AT, SIEVE_WORDS: SIEVE_WORDS, SIEVE_MASK: SIEVE_MASK, INI_PROBE: INI_PROBE, INI_T: INI_T, bucketOf: bucketOf };
  root.BBGpu = { create: create, maxTargets: MAXTARGETS, wgsl: wgsl, field: { progs: PROGS, limbs: fe13, padP: padP }, Pacer: Pacer, Governor: Governor, layout: layout, ladder: LADDER };
})(typeof self !== 'undefined' ? self : globalThis);
