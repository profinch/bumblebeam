#!/usr/bin/env python3
# generates firmware/main/sha_s3.S: the software hasher of the ESP32-S3 and the classic ESP32 (base Xtensa only), sha256d_h7 (sha256.h) as straight-line Xtensa.
# Why by hand: the compiler's version (sha256.c) runs ~6,750 instructions a hash, ~1,000 of them spills and address
# arithmetic (8 state words, temporaries and pointers do not fit its 16 registers); this one runs 5,218, measured
# ~5,400 cycles against ~6,900 on the board. Every round is 31 instructions (S1, Ch, the K+W adds, S0, and Maj as
# b ^ ((a^b) & (b^c)) with a^b carried into the next round as its b^c), the schedule goes two words at a time (one SAR
# setting serves both), the padding words are folded into constants (with K where a round's W is one), round 3 of the
# first hash starts from sha256d_prep's e3, a3 and round 0 of the second from the IV's constants, and rounds 57..60 of
# the second only compute the e that word 7 needs. Loads are moved two instructions ahead of their use (a load's result
# is a cycle late). PIE (EE.*) cannot do it four nonces at a time: its 32-bit lane adds only saturate (EE.VADDS.S32).
# Registers: a0 the constant table (its return address saved on the stack), a1 the stack (the 64 schedule words), a2..a15
# free; 14.5 KB of IRAM. --check runs the code in a small Xtensa simulator against hashlib and checks that sha_s3.S is
# this script's output (tests/run.sh does).
import os, sys, struct, hashlib, random

M = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'firmware', 'main')
K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]
IV = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]
MASK = 0xffffffff
ror = lambda x, n: ((x >> n) | (x << (32 - n))) & MASK
s0 = lambda x: ror(x, 7) ^ ror(x, 18) ^ (x >> 3)
s1 = lambda x: ror(x, 17) ^ ror(x, 19) ^ (x >> 10)
# sha256d_pre_t (sha256.h): mid[8] @0, w[3] @32, st3[8] @44, w16 @76, w17 @80, e3 @84, a3 @88
P_MID, P_W, P_ST3, P_W16, P_W17, P_E3, P_A3 = 0, 32, 44, 76, 80, 84, 88
S1 = lambda x: ror(x, 6) ^ ror(x, 11) ^ ror(x, 25)
S0 = lambda x: ror(x, 2) ^ ror(x, 13) ^ ror(x, 22)
CH = lambda e, f, g: (e & f) ^ (~e & g)
MAJ = lambda a, b, c: (a & b) ^ (a & c) ^ (b & c)
# the frame's top 32 bytes stay free: the window overflow handler spills this function's a4..a7 and its caller's a0..a3
# there (writing them crashed the caller once it was spilled)
FRAME, SAVE_A0, SAVE_P = 304, 256, 260
NAME = 'sha256d_h7'

out = []; consts = []
def e(s): out.append('    ' + s)
def const(v):   # offset of a constant in the table (a0)
    v &= MASK
    if v not in consts: consts.append(v)
    return 4 * consts.index(v)

def schedule(lo, hi, known):
    # w[lo..hi] into the stack; known: {index: value} for the padding words (the rest are on the stack)
    free = ['a%d' % i for i in range(2, 16)]
    cache = {}   # schedule index -> register holding it (the last two words computed)
    def take(): return free.pop(0)
    def give(r): free.append(r)
    def load(i):
        if i in cache: return cache[i], False
        r = take(); e(f'l32i    {r}, a1, {4 * i}'); return r, True
    def sig(xs, a, b, sh):   # [(reg or None)] -> sigma registers: ROR a ^ ROR b ^ >> sh, one SAR setting per pair
        if not any(xs): return [None for x in xs]
        res = [take() if x else None for x in xs]; tmp = [take() if x else None for x in xs]
        e(f'ssai    {a}')
        for x, r in zip(xs, res):
            if x: e(f'src     {r}, {x}, {x}')
        e(f'ssai    {b}')
        for x, r, t in zip(xs, res, tmp):
            if x: e(f'src     {t}, {x}, {x}'); e(f'xor     {r}, {r}, {t}')
        for x, r, t in zip(xs, res, tmp):
            if x: e(f'srli    {t}, {x}, {sh}'); e(f'xor     {r}, {r}, {t}'); give(t)
        return res
    i = lo
    while i <= hi:
        grp = [j for j in (i, i + 1) if j <= hi]
        c = {j: 0 for j in grp}
        # s0(w[j-15]), s1(w[j-2]): from registers or the stack unless they are padding constants
        x0 = []; own0 = []
        for j in grp:
            k = j - 15
            if k in known: c[j] += s0(known[k]); x0.append(None); own0.append(False)
            else: r, o = load(k); x0.append(r); own0.append(o)
        y1 = []; own1 = []
        for j in grp:
            k = j - 2
            if k in known: c[j] += s1(known[k]); y1.append(None); own1.append(False)
            else: r, o = load(k); y1.append(r); own1.append(o)
        r0 = sig(x0, 7, 18, 3)
        for x, o in zip(x0, own0):
            if x and o: give(x)
        r1 = sig(y1, 17, 19, 10)
        for x, o in zip(y1, own1):
            if x and o: give(x)
        newcache = {}
        for n, j in enumerate(grp):
            acc = None
            def addreg(r):
                nonlocal acc
                if acc is None: acc = r
                else: e(f'add     {acc}, {acc}, {r}'); give(r)
            if r0[n]: addreg(r0[n])
            if r1[n]: addreg(r1[n])
            for k in (j - 16, j - 7):
                if k in known: c[j] += known[k]
                else:
                    if k in cache: r = take(); e(f'mov     {r}, {cache[k]}')
                    else: r = take(); e(f'l32i    {r}, a1, {4 * k}')
                    addreg(r)
            if c[j] & MASK:
                r = take(); e(f'l32i    {r}, a0, {const(c[j])}'); addreg(r)
            e(f's32i    {acc}, a1, {4 * j}')
            newcache[j] = acc
        for k, r in cache.items(): give(r)
        cache = newcache
        i += len(grp)
    for r in cache.values(): give(r)

def rounds(lo, hi, regs, kw, full_until, carry=None):
    # rounds lo..hi on state regs [a..h]; kw(i) = ('c', value) for a constant K+W, ('w', K) for K + the stack's w[i];
    # rounds after full_until only compute the new e. Temps a10..a15: T U V X, the a^b carry CN CO
    T, U, V, X, CN, CO = 'a10', 'a11', 'a12', 'a13', 'a14', 'a15'
    A, B, C, D, E, F, G, H = regs
    if carry is None: e(f'xor     {CO}, {B}, {C}')   # b ^ c, the first Maj's
    else: e(f'l32i    {CO}, a0, {const(carry)}')
    for i in range(lo, hi + 1):
        k = kw(i)
        if k[0] == 'c': e(f'l32i    {V}, a0, {const(k[1])}')
        else: e(f'l32i    {V}, a1, {4 * i}'); e(f'l32i    {X}, a0, {const(k[1])}')
        e('ssai    6'); e(f'src     {T}, {E}, {E}'); e('ssai    11'); e(f'src     {U}, {E}, {E}'); e(f'xor     {T}, {T}, {U}')
        e('ssai    25'); e(f'src     {U}, {E}, {E}'); e(f'xor     {T}, {T}, {U}')
        e(f'add     {H}, {H}, {V}')
        if k[0] != 'c': e(f'add     {H}, {H}, {X}')
        e(f'xor     {U}, {F}, {G}'); e(f'and     {U}, {U}, {E}'); e(f'xor     {U}, {U}, {G}')
        e(f'add     {H}, {H}, {T}'); e(f'add     {H}, {H}, {U}')
        e(f'add     {D}, {D}, {H}')                                  # the new e
        if i <= full_until:
            e('ssai    2'); e(f'src     {T}, {A}, {A}'); e('ssai    13'); e(f'src     {U}, {A}, {A}'); e(f'xor     {T}, {T}, {U}')
            e('ssai    22'); e(f'src     {U}, {A}, {A}'); e(f'xor     {T}, {T}, {U}')
            e(f'xor     {CN}, {A}, {B}'); e(f'and     {CO}, {CO}, {CN}'); e(f'xor     {CO}, {CO}, {B}')
            e(f'add     {H}, {H}, {T}'); e(f'add     {H}, {H}, {CO}')   # the new a
            CN, CO = CO, CN
        A, B, C, D, E, F, G, H = H, A, B, C, D, E, F, G
    return [A, B, C, D, E, F, G, H]

def gen():
    global out, consts
    out = []; consts = []
    e(f'entry   a1, {FRAME}')
    e(f's32i    a0, a1, {SAVE_A0}')
    e(f's32i    a2, a1, {SAVE_P}')
    e('movi    a0, sha_s3_k')
    # the first hash's block 2: header words 16..18 (the job's), the nonce, padding; schedule words 16, 17 from sha256d_prep
    e('s32i    a3, a1, 12')
    cp = ((0, P_W), (1, P_W + 4), (2, P_W + 8), (16, P_W16), (17, P_W17))
    for k, (n, off) in enumerate(cp): e(f'l32i    a{4 + k}, a2, {off}')
    for k, (n, off) in enumerate(cp): e(f's32i    a{4 + k}, a1, {4 * n}')
    knownA = {4: 0x80000000, 15: 640}; knownA.update({n: 0 for n in range(5, 15)})
    schedule(18, 63, knownA)
    # round 3: its state is the job's, so sha256d_prep has its new e and a but for the nonce (w3)
    e(f'l32i    a10, a1, {SAVE_P}')
    A, B, C, D, E, F, G, H = ['a%d' % i for i in range(2, 10)]
    e(f'l32i    {A}, a10, {P_A3}'); e(f'l32i    {E}, a10, {P_E3}')
    for r, n in ((B, 0), (C, 1), (D, 2), (F, 4), (G, 5), (H, 6)): e(f'l32i    {r}, a10, {P_ST3 + 4 * n}')
    e('l32i    a11, a1, 12')   # the nonce
    e(f'add     {A}, {A}, a11'); e(f'add     {E}, {E}, a11')
    regs = rounds(4, 63, [A, B, C, D, E, F, G, H], lambda i: ('c', K[i] + knownA[i]) if i in knownA else ('w', K[i]), 63)
    # the first digest = midstate + state: the second hash's words 0..7
    e(f'l32i    a10, a1, {SAVE_P}')
    for n in range(0, 8, 4):
        for k in range(4): e(f'l32i    a{11 + k}, a10, {P_MID + 4 * (n + k)}')
        for k in range(4): e(f'add     a{11 + k}, a{11 + k}, {regs[n + k]}')
        for k in range(4): e(f's32i    a{11 + k}, a1, {4 * (n + k)}')
    knownB = {8: 0x80000000, 15: 256}; knownB.update({n: 0 for n in range(9, 15)})
    schedule(16, 60, knownB)
    # round 0 from the IV: constants but for w0
    A, B, C, D, E, F, G, H = ['a%d' % i for i in range(2, 10)]
    a, b, c, d, e_, f, g, h = IV
    p0 = h + S1(e_) + CH(e_, f, g) + K[0]
    e(f'l32i    a10, a1, 0')
    e(f'l32i    {A}, a0, {const(p0 + S0(a) + MAJ(a, b, c))}'); e(f'l32i    {E}, a0, {const(d + p0)}')
    for r, v in ((B, a), (C, b), (D, c), (F, e_), (G, f), (H, g)): e(f'l32i    {r}, a0, {const(v)}')
    e(f'add     {A}, {A}, a10'); e(f'add     {E}, {E}, a10')
    # word 7 of the digest is IV[7] + the e of round 60: rounds 57..60 need only their e (a of round 56 is d of round 60)
    regs = rounds(1, 60, [A, B, C, D, E, F, G, H], lambda i: ('c', K[i] + knownB[i]) if i in knownB else ('w', K[i]), 56, carry=a ^ b)
    e(f'l32i    a10, a0, {const(IV[7])}')
    e(f'add     a2, a10, {regs[4]}')   # round 60's new e (renamed into the e slot)
    e(f'l32i    a0, a1, {SAVE_A0}')
    e('retw')
    return out, consts

def regs_of(line):   # (written, read, store address) of one generated instruction
    op, *args = line.split(None, 1); a = [x.strip() for x in args[0].split(',')] if args else []
    if op == 'l32i': return {a[0]}, {a[1]}, None
    if op == 's32i': return set(), {a[0], a[1]}, (a[1], a[2])
    if op in ('ssai', 'retw', 'entry', 'movi'): return {'*'}, {'*'}, None   # barriers
    if op in ('src', 'xor', 'and', 'add'): return {a[0]}, {a[1], a[2]}, None
    if op in ('srli', 'mov'): return {a[0]}, {a[1]}, None
    raise ValueError(line)

def hoist(body, dist=2):
    # a load's result is one cycle late (measured: load then use 3 cycles, load, one other, use 3): move each load up to
    # dist instructions earlier, past ones that neither use its register nor store to its address
    body = list(body)
    for i in range(len(body)):
        if not body[i].split()[0] == 'l32i': continue
        w, r, _ = regs_of(body[i]); rd = next(iter(w)); base, off = [x.strip() for x in body[i].split(None, 1)[1].split(',')][1:]
        j = i
        while j > 0 and i - j < dist:
            pw, pr, st = regs_of(body[j - 1])
            if body[j - 1].split()[0] == 'ssai': pw, pr = set(), set()   # SAR only
            if '*' in pw or rd in pw or rd in pr or base in pw or (st and st == (base, off)): break
            j -= 1
        if j < i: body.insert(j, body.pop(i))
    return body

def emit():
    body, cs = gen()
    body = hoist(body)
    s = ['// generated by tools/gen_sha_s3.py - do not edit',
         '// uint32_t sha256d_h7(const sha256d_pre_t *p, uint32_t nonce): see the generator for how and why', '',
         '    .section .dram1.sha_s3_k, "aw"', '    .align 4', 'sha_s3_k:']
    for n in range(0, len(cs), 8): s.append('    .word ' + ', '.join('0x%08x' % v for v in cs[n:n + 8]))
    # the S3 runs it from IRAM; the classic ESP32 from flash through the cache: there IRAM is the engine kernel's bank on
    # core 0, and core 1 fetching this code from it too cut the engine from ~966 to ~664 KH/s (from flash: ~965 kept)
    s += ['', '#include "sdkconfig.h"', '#if CONFIG_IDF_TARGET_ESP32', '    .section .text.sha256d_h7, "ax"', '#else',
          '    .section .iram1.sha_s3, "ax"', '#endif', '    .align 4', f'    .global {NAME}', f'    .type {NAME}, @function', f'{NAME}:']
    s += body
    s += [f'    .size {NAME}, . - {NAME}', '']
    return '\n'.join(s), body, cs

# ---- a simulator for the instructions above, to check the generated code against hashlib
def simulate(body, cs, pre, nonce):
    R = {'a%d' % i: 0 for i in range(16)}; mem = {}; sar = 0
    stack = 0x1000; pbase = 0x100; cbase = 0x8000
    for n, v in enumerate(pre): mem[pbase + 4 * n] = v
    for n, v in enumerate(cs): mem[cbase + 4 * n] = v
    R['a2'] = pbase; R['a3'] = nonce; R['a0'] = 0xdead; n_ins = 0
    for line in body:
        op, *args = line.split(None, 1); a = [x.strip() for x in args[0].split(',')] if args else []
        n_ins += 1
        if op == 'entry': R['a1'] = stack
        elif op == 'retw': return R['a2'], n_ins, R['a0']
        elif op == 'movi': R[a[0]] = cbase
        elif op == 'l32i': R[a[0]] = mem[(R[a[1]] + int(a[2])) & MASK]
        elif op == 's32i': mem[(R[a[1]] + int(a[2])) & MASK] = R[a[0]]
        elif op == 'ssai': sar = int(a[0])
        elif op == 'src': R[a[0]] = (((R[a[1]] << 32) | R[a[2]]) >> sar) & MASK
        elif op == 'srli': R[a[0]] = R[a[1]] >> int(a[2])
        elif op == 'xor': R[a[0]] = R[a[1]] ^ R[a[2]]
        elif op == 'and': R[a[0]] = R[a[1]] & R[a[2]]
        elif op == 'add': R[a[0]] = (R[a[1]] + R[a[2]]) & MASK
        elif op == 'mov': R[a[0]] = R[a[1]]
        else: raise ValueError(line)

def prep(hdr):   # sha256d_prep from an 80-byte header (as sha256.c)
    w = list(struct.unpack('>20I', hdr))
    def compress(st, blk):
        ww = list(blk) + [0] * 48
        for i in range(16, 64): ww[i] = (ww[i-16] + s0(ww[i-15]) + ww[i-7] + s1(ww[i-2])) & MASK
        a, b, c, d, e_, f, g, h = st
        for i in range(64):
            t1 = (h + (ror(e_,6)^ror(e_,11)^ror(e_,25)) + ((e_&f)^(~e_&g)) + K[i] + ww[i]) & MASK
            t2 = ((ror(a,2)^ror(a,13)^ror(a,22)) + ((a&b)^(a&c)^(b&c))) & MASK
            h, g, f, e_, d, c, b, a = g, f, e_, (d + t1) & MASK, c, b, a, (t1 + t2) & MASK
        return [(x + y) & MASK for x, y in zip(st, (a, b, c, d, e_, f, g, h))]
    mid = compress(IV, w[:16]); w3 = w[16:19]
    a, b, c, d, e_, f, g, h = mid
    for i in range(3):
        t1 = (h + (ror(e_,6)^ror(e_,11)^ror(e_,25)) + ((e_&f)^(~e_&g)) + K[i] + w3[i]) & MASK
        t2 = ((ror(a,2)^ror(a,13)^ror(a,22)) + ((a&b)^(a&c)^(b&c))) & MASK
        h, g, f, e_, d, c, b, a = g, f, e_, (d + t1) & MASK, c, b, a, (t1 + t2) & MASK
    w16 = (w3[0] + s0(w3[1])) & MASK; w17 = (w3[1] + s0(w3[2]) + s1(640)) & MASK
    p3 = (h + S1(e_) + CH(e_, f, g) + K[3]) & MASK
    return mid + w3 + [a, b, c, d, e_, f, g, h] + [w16, w17, (d + p3) & MASK, (p3 + S0(a) + MAJ(a, b, c)) & MASK]

if __name__ == '__main__':
    text, body, cs = emit()
    if '--check' in sys.argv:
        rnd = random.Random(1); n = int(sys.argv[sys.argv.index('--check') + 1]) if len(sys.argv) > sys.argv.index('--check') + 1 else 200
        for t in range(n):
            hdr = bytes(rnd.getrandbits(8) for _ in range(76)); nonce = rnd.getrandbits(32)
            pre = prep(hdr + b'\0\0\0\0')
            got, ins, a0 = simulate(body, cs, pre, nonce)
            d = hashlib.sha256(hashlib.sha256(hdr + struct.pack('>I', nonce)).digest()).digest()
            want = struct.unpack('>8I', d)[7]
            if got != want or a0 != 0xdead: print('MISMATCH', t, hex(got), hex(want)); sys.exit(1)
        if open(os.path.join(M, 'sha_s3.S')).read() != text: print('sha_s3.S is not this script\'s output: run tools/gen_sha_s3.py'); sys.exit(1)
        print(f'sha_s3.S: {n} hashes OK, {ins} instructions a hash, {len(cs)} constants')
    else:
        open(os.path.join(M, 'sha_s3.S'), 'w').write(text); print('wrote sha_s3.S,', len(body), 'instructions')
