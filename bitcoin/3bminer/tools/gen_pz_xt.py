#!/usr/bin/env python3
# generates firmware/main/pz_xt.S: the puzzle engine's hot pieces as straight-line Xtensa (base ISA plus MULL/MULUH, so the
# classic ESP32 and the S3 alike), checked here in a small simulator against Python.
#   pz_sha33(const uint32_t w[9], uint32_t out[8])  SHA-256 of a compressed public key: one block from the IV, words 0..8
#       the key and its padding byte, 9..14 zero, 15 the length (264). The rounds and the schedule are gen_sha_s3.py's
#       (31 instructions a round, the schedule two words at a time, padding words folded into constants)
# --check runs the code in the simulator and checks that pz_xt.S is this script's output (tests/run.sh does).
import os, sys, struct, hashlib, random, re
HERE = os.path.dirname(os.path.abspath(__file__)); sys.path.insert(0, HERE)
import gen_sha_s3 as g

M = os.path.join(HERE, '..', 'firmware', 'main')
MASK = 0xffffffff
# the frame's top 32 bytes stay free (the window overflow handler's, as in gen_sha_s3.py)
FRAME, SAVE_A0, SAVE_P = 304, 256, 260

def gen_sha33():
    g.out = []; g.consts = []
    e = g.e
    e(f'entry   a1, {FRAME}')
    e(f's32i    a0, a1, {SAVE_A0}')
    e(f's32i    a3, a1, {SAVE_P}')
    e('movi    a0, pz_xt_k')
    for n in range(0, 9, 3):
        for k in range(3): e(f'l32i    a{4 + k}, a2, {4 * (n + k)}')
        for k in range(3): e(f's32i    a{4 + k}, a1, {4 * (n + k)}')
    known = {n: 0 for n in range(9, 15)}; known[15] = 264
    g.schedule(16, 63, known)
    A, B, C, D, E, F, G, H = ['a%d' % i for i in range(2, 10)]
    # round 0 from the IV: constants but for w0
    a, b, c, d, e_, f, gg, h = g.IV
    p0 = h + g.S1(e_) + g.CH(e_, f, gg) + g.K[0]
    e('l32i    a10, a1, 0')
    e(f'l32i    {A}, a0, {g.const(p0 + g.S0(a) + g.MAJ(a, b, c))}'); e(f'l32i    {E}, a0, {g.const(d + p0)}')
    for r, v in ((B, a), (C, b), (D, c), (F, e_), (G, f), (H, gg)): e(f'l32i    {r}, a0, {g.const(v)}')
    e(f'add     {A}, {A}, a10'); e(f'add     {E}, {E}, a10')
    regs = g.rounds(1, 63, [A, B, C, D, E, F, G, H], lambda i: ('c', g.K[i] + known[i]) if i in known else ('w', g.K[i]), 63, carry=a ^ b)
    e(f'l32i    a10, a1, {SAVE_P}')
    for n in range(0, 8, 4):
        for k in range(4): e(f'l32i    a{11 + k}, a0, {g.const(g.IV[n + k])}')
        for k in range(4): e(f'add     a{11 + k}, a{11 + k}, {regs[n + k]}')
        for k in range(4): e(f's32i    a{11 + k}, a10, {4 * (n + k)}')
    e(f'l32i    a0, a1, {SAVE_A0}')
    e('retw')
    return g.hoist(g.out), list(g.consts)

# ---- 256x256 -> 512-bit products (t = a*b, t = a*a), the field's hot path (pz_field.c reduces t mod p).
# No carry flag on Xtensa (nor SALTU on the classic ESP32): a 64-bit accumulate costs compares and branches, so each 32x32
# product's two halves go in as 16-bit digits instead: column k's products add their low halves' digits into the
# column's X0, X1 and their high halves' into Y0, Y1 (the next column's). A column has at most 8 products, so a digit
# sum stays under 2^20 and nothing carries until the column is joined, 16 bits at a time: no branches at all.
# Per product: 2 loads, MULL, MULUH, 8 ALU (fewer for a column's first); per column 8 more to join it.
# Registers: a2 t, a3 a, a4 b; a0 (saved) and a5..a15 the digits, the carry, temporaries and operands.

def gen_mul512(sqr, fused=False):
    # fused: t on the stack, then reduced mod p into r (a2): pz_fe_mul(r, a, b), pz_fe_sqr(r, a)
    global TB
    out = []; e = lambda s: out.append('    ' + s)
    TB = ('a1', 16) if fused else ('a2', 0)
    # a0 at the frame's bottom: its top 32 bytes are the window overflow handler's
    e('entry   a1, 112' if fused else 'entry   a1, 48')
    e('s32i    a0, a1, 0')
    T, L, H, C = 'a0', 'a10', 'a11', 'a9'
    if not sqr:
        ops = [('a12', 'a13'), ('a14', 'a15')]   # operand pairs, alternating: the next product's loads go in early
        prods = [[(i, k - i) for i in range(max(0, k - 7), min(k, 7) + 1)] for k in range(15)]
        flat = [(k, n, ij) for k in range(15) for n, ij in enumerate(prods[k])]
        def load(p, pr):
            i, j = p; e(f'l32i    {pr[0]}, a3, {4 * i}'); e(f'l32i    {pr[1]}, a4, {4 * j}')
        X = ['a5', 'a6']; Y = ['a7', 'a8']   # column k's digits 2k, 2k+1 (the previous column's high halves first)
        load(flat[0][2], ops[0])
        for idx, (k, n, ij) in enumerate(flat):
            ai, bj = ops[idx & 1]
            e(f'mull    {L}, {ai}, {bj}'); e(f'muluh   {H}, {ai}, {bj}')
            if idx + 1 < len(flat): load(flat[idx + 1][2], ops[(idx + 1) & 1])
            if k == 0 and n == 0:
                e(f'extui   {X[0]}, {L}, 0, 16'); e(f'srli    {X[1]}, {L}, 16')
            else:
                e(f'extui   {T}, {L}, 0, 16'); e(f'add     {X[0]}, {X[0]}, {T}'); e(f'srli    {L}, {L}, 16'); e(f'add     {X[1]}, {X[1]}, {L}')
            if n == 0:
                e(f'extui   {Y[0]}, {H}, 0, 16'); e(f'srli    {Y[1]}, {H}, 16')
            else:
                e(f'extui   {T}, {H}, 0, 16'); e(f'add     {Y[0]}, {Y[0]}, {T}'); e(f'srli    {H}, {H}, 16'); e(f'add     {Y[1]}, {Y[1]}, {H}')
            if n == len(prods[k]) - 1:
                join(e, X, C, T, k, k == 0)
                X, Y = Y, X
        join(e, X, C, T, 15, False)
    else:
        X = ['a5', 'a6']; Y = ['a7', 'a8']; PY = ['a12', 'a13']; ai, aj = 'a14', 'a15'
        for k in range(15):
            cross = [(i, k - i) for i in range(max(0, k - 7), 8) if i < k - i]
            for n, (i, j) in enumerate(cross):
                e(f'l32i    {ai}, a3, {4 * i}'); e(f'l32i    {aj}, a3, {4 * j}')
                e(f'mull    {L}, {ai}, {aj}'); e(f'muluh   {H}, {ai}, {aj}')
                if n == 0:
                    e(f'extui   {X[0]}, {L}, 0, 16'); e(f'srli    {X[1]}, {L}, 16'); e(f'extui   {Y[0]}, {H}, 0, 16'); e(f'srli    {Y[1]}, {H}, 16')
                else:
                    e(f'extui   {T}, {L}, 0, 16'); e(f'add     {X[0]}, {X[0]}, {T}'); e(f'srli    {L}, {L}, 16'); e(f'add     {X[1]}, {X[1]}, {L}')
                    e(f'extui   {T}, {H}, 0, 16'); e(f'add     {Y[0]}, {Y[0]}, {T}'); e(f'srli    {H}, {H}, 16'); e(f'add     {Y[1]}, {Y[1]}, {H}')
            if cross:
                for r in X + Y: e(f'slli    {r}, {r}, 1')
            if k % 2 == 0:
                e(f'l32i    {ai}, a3, {4 * (k // 2)}')
                e(f'mull    {L}, {ai}, {ai}'); e(f'muluh   {H}, {ai}, {ai}')
                if not cross:
                    e(f'extui   {X[0]}, {L}, 0, 16'); e(f'srli    {X[1]}, {L}, 16'); e(f'extui   {Y[0]}, {H}, 0, 16'); e(f'srli    {Y[1]}, {H}, 16')
                else:
                    e(f'extui   {T}, {L}, 0, 16'); e(f'add     {X[0]}, {X[0]}, {T}'); e(f'srli    {L}, {L}, 16'); e(f'add     {X[1]}, {X[1]}, {L}')
                    e(f'extui   {T}, {H}, 0, 16'); e(f'add     {Y[0]}, {Y[0]}, {T}'); e(f'srli    {H}, {H}, 16'); e(f'add     {Y[1]}, {Y[1]}, {H}')
            if k > 0:
                e(f'add     {X[0]}, {X[0]}, {PY[0]}'); e(f'add     {X[1]}, {X[1]}, {PY[1]}')
            join(e, X, C, T, k, k == 0)
            PY, Y = Y, PY
        join(e, PY, C, T, 15, False)
    if fused: reduce_asm(e, out)
    e('l32i    a0, a1, 0')
    e('retw')
    return out

def join(e, X, C, T, k, first):
    # t[k] = the column's digits X0 + X1 << 16 with the carry in; the carry out (16-bit) to the next column
    if not first: e(f'add     {X[0]}, {X[0]}, {C}')
    e(f'srli    {C}, {X[0]}, 16'); e(f'add     {X[1]}, {X[1]}, {C}')
    e(f'extui   {X[0]}, {X[0]}, 0, 16'); e(f'slli    {T}, {X[1]}, 16'); e(f'or      {T}, {T}, {X[0]}')
    if k < 15: e(f'srli    {C}, {X[1]}, 16')
    e(f's32i    {T}, {TB[0]}, {TB[1] + 4 * k}')

# t (16 words at a1+16) mod p into r (a2). 2^256 = 2^32 + 977 (mod p): word i of r gets t[i] + 977 t[8+i] + t[7+i], all
# as 16-bit digits again (977 times a 16-bit digit stays under 2^26, so the digit sums stay under 2^28: no carries). What
# passes 2^256 (top, under 2^33) is folded once more into r0, r1 and carried into r2; a carry out of r2 (r2 + 2 wraps) or
# r >= p (r2..r7 all ones) are the rare paths, plain code with branches.
def reduce_asm(e, out):
    lab = lambda s: out.append(s + ':')
    t = lambda i: 16 + 4 * i
    R977, D0, D1, C, X, M, ACC, R0, R1, R2 = 'a3', 'a4', 'a5', 'a10', 'a11', 'a12', 'a13', 'a14', 'a15', 'a0'
    U, PU = ['a6', 'a7'], ['a8', 'a9']
    e(f'movi    {R977}, 977')
    for i in range(8):
        e(f'l32i    {X}, a1, {t(i)}'); e(f'l32i    {M}, a1, {t(8 + i)}')
        e(f'extui   {D0}, {X}, 0, 16'); e(f'srli    {D1}, {X}, 16')
        e(f'extui   {U[0]}, {M}, 0, 16'); e(f'srli    {U[1]}, {M}, 16')
        e(f'mull    {M}, {U[0]}, {R977}'); e(f'mull    {X}, {U[1]}, {R977}')
        e(f'add     {D0}, {D0}, {M}'); e(f'add     {D1}, {D1}, {X}')
        if i > 0:
            e(f'add     {D0}, {D0}, {PU[0]}'); e(f'add     {D1}, {D1}, {PU[1]}'); e(f'add     {D0}, {D0}, {C}')
        e(f'srli    {C}, {D0}, 16'); e(f'add     {D1}, {D1}, {C}'); e(f'extui   {D0}, {D0}, 0, 16')
        dst = {0: R0, 1: R1, 2: R2}.get(i, M)
        e(f'slli    {dst}, {D1}, 16'); e(f'or      {dst}, {dst}, {D0}'); e(f'srli    {C}, {D1}, 16')
        if i >= 3:
            e(f's32i    {M}, a2, {4 * i}')
            if i == 3: e(f'mov     {ACC}, {M}')
            else: e(f'and     {ACC}, {ACC}, {M}')
        U, PU = PU, U
    # top = PU0 + C + PU1 << 16 (digits): r += top * 977 + top << 32
    E0, E1 = PU[0], PU[1]
    e(f'add     {E0}, {E0}, {C}')
    e(f'mull    {M}, {E0}, {R977}'); e(f'mull    {X}, {E1}, {R977}')
    e(f'extui   {D0}, {R0}, 0, 16'); e(f'srli    {D1}, {R0}, 16'); e(f'add     {D0}, {D0}, {M}'); e(f'add     {D1}, {D1}, {X}')
    e(f'srli    {C}, {D0}, 16'); e(f'add     {D1}, {D1}, {C}'); e(f'extui   {D0}, {D0}, 0, 16')
    e(f'slli    {R0}, {D1}, 16'); e(f'or      {R0}, {R0}, {D0}'); e(f'srli    {C}, {D1}, 16')
    e(f'extui   {D0}, {R1}, 0, 16'); e(f'srli    {D1}, {R1}, 16'); e(f'add     {D0}, {D0}, {E0}'); e(f'add     {D1}, {D1}, {E1}')
    e(f'add     {D0}, {D0}, {C}')
    e(f'srli    {C}, {D0}, 16'); e(f'add     {D1}, {D1}, {C}'); e(f'extui   {D0}, {D0}, 0, 16')
    e(f'slli    {R1}, {D1}, 16'); e(f'or      {R1}, {R1}, {D0}'); e(f'srli    {C}, {D1}, 16')
    e(f'add     {R2}, {R2}, {C}')
    e(f's32i    {R0}, a2, 0'); e(f's32i    {R1}, a2, 4'); e(f's32i    {R2}, a2, 8')
    L1, L2, L3, L4 = f'.Lpzr{_lab()}', f'.Lpzr{_lab()}', f'.Lpzr{_lab()}', f'.Lpzr{_lab()}'
    e(f'bltu    {R2}, {C}, {L1}')                # r2 wrapped: carry on (rare)
    e(f'and     {ACC}, {ACC}, {R2}')
    e(f'addi    {X}, {ACC}, 1')
    e(f'beqz    {X}, {L2}')                       # r2..r7 all ones: maybe r >= p (rare)
    e(f'j       {L4}')
    lab(L1)                                        # the carry through r3..r7, from memory
    for i in range(3, 8):
        e(f'l32i    {X}, a2, {4 * i}'); e(f'addi    {X}, {X}, 1'); e(f's32i    {X}, a2, {4 * i}'); e(f'bnez    {X}, {L2}')
    # past 2^256 again: r is small now (under 2^67), + 2^32 + 977 once more ends it
    e(f'l32i    {X}, a2, 0'); e(f'movi    {M}, 977'); e(f'add     {X}, {X}, {M}'); e(f's32i    {X}, a2, 0')
    e(f'movi    {C}, 1'); e(f'bgeu    {X}, {M}, {L3}'); e(f'movi    {C}, 2')     # C = 1 + r0's carry
    lab(L3)
    e(f'l32i    {D1}, a2, 4'); e(f'add     {D1}, {D1}, {C}'); e(f's32i    {D1}, a2, 4')
    # r1 + C wrapped (D1 < C): into r2 (r is under 2^67 after a wrap, so r2 is small and takes it)
    e(f'bgeu    {D1}, {C}, {L2}')
    e(f'l32i    {X}, a2, 8'); e(f'addi    {X}, {X}, 1'); e(f's32i    {X}, a2, 8')
    lab(L2)                                        # r >= p? (r2..r7 all ones and r1:r0 >= FFFFFFFE:FFFFFC2F) then r - p
    e(f'l32i    {ACC}, a2, 8')
    for i in range(3, 8): e(f'l32i    {X}, a2, {4 * i}'); e(f'and     {ACC}, {ACC}, {X}')
    e(f'addi    {X}, {ACC}, 1'); e(f'bnez    {X}, {L4}')
    e(f'l32i    {D0}, a2, 0'); e(f'l32i    {D1}, a2, 4')
    e(f'movi    {M}, -2'); e(f'bltu    {D1}, {M}, {L4}')        # r1 < FFFFFFFE
    e(f'bne     {D1}, {M}, {L3}x')                               # r1 = FFFFFFFF: r >= p
    e(f'movi    {M}, -977'); e(f'bltu    {D0}, {M}, {L4}')       # r1 = FFFFFFFE, r0 < FFFFFC2F
    lab(f'{L3}x')                                  # r - p = r + 2^32 + 977 - 2^256: r0 + 977, r1 + 1 + carry, the rest 0
    e(f'movi    {M}, 977'); e(f'add     {D0}, {D0}, {M}'); e(f's32i    {D0}, a2, 0')
    e(f'addi    {D1}, {D1}, 1'); e(f'bgeu    {D0}, {M}, {L3}y'); e(f'addi    {D1}, {D1}, 1')
    lab(f'{L3}y')
    e(f's32i    {D1}, a2, 4'); e(f'movi    {X}, 0')
    for i in range(2, 8): e(f's32i    {X}, a2, {4 * i}')
    lab(L4)

_labn = [0]
def _lab():
    _labn[0] += 1; return _labn[0]

def check_mul(body, sqr, n):
    rnd = random.Random(2)
    for t in range(n):
        a = rnd.getrandbits(256) if t > 3 else [0, 2**256 - 1, 2**256 - 1, 1][t]
        b = a if sqr else (rnd.getrandbits(256) if t > 3 else [0, 2**256 - 1, 1, 2**256 - 1][t])
        mem = {}
        for i in range(8): mem[0x200 + 4 * i] = (a >> (32 * i)) & MASK; mem[0x300 + 4 * i] = (b >> (32 * i)) & MASK
        R, ins = simulate(body, [], {'a2': 0x400, 'a3': 0x200, 'a4': 0x300, 'a0': 0xdead}, mem)
        got = sum(mem[0x400 + 4 * i] << (32 * i) for i in range(16))
        if got != a * b or R['a0'] != 0xdead: print('pz_%s512 MISMATCH' % ('sqr' if sqr else 'mul'), t, hex(got), hex(a * b)); sys.exit(1)
    return ins

# ---- RIPEMD-160 of a 32-byte message (one block): pz_rmd32(const uint32_t m[8], uint32_t h[5]), m and h little-endian words.
# ~1,750 cycles against the C's ~2,270: the classic ESP32's (a copy a core, as the field).
# The two lines interleaved a step each, so one SAR setting (22) serves both lines' c = rol(c, 10); the padding words
# folded (0x80, 256 as immediates, the zeros dropped); ~(x) as x ^ ONES. a0 (saved) and a2..a15: the ten state words,
# a temporary, the message word, both lines' K and the ones
RL = [0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15, 7,4,13,1,10,6,15,3,12,0,9,5,2,14,11,8, 3,10,14,4,9,15,8,1,2,7,0,6,13,11,5,12,
      1,9,11,10,0,8,12,4,13,3,7,15,14,5,6,2, 4,0,5,9,7,12,2,10,14,1,3,8,11,6,15,13]
RR = [5,14,7,0,9,2,11,4,13,6,15,8,1,10,3,12, 6,11,3,7,0,13,5,10,14,15,8,12,4,9,1,2, 15,5,1,3,7,14,6,9,11,8,12,2,10,0,4,13,
      8,6,4,1,3,11,15,0,5,12,2,13,9,7,10,14, 12,15,10,4,1,5,8,7,6,2,13,14,0,3,9,11]
SL = [11,14,15,12,5,8,7,9,11,13,14,15,6,7,9,8, 7,6,8,13,11,9,7,15,7,12,15,9,11,7,13,12, 11,13,6,7,14,9,13,15,14,8,13,6,5,12,7,5,
      11,12,14,15,14,15,9,8,9,14,5,6,8,6,5,12, 9,15,5,11,6,8,13,12,5,12,13,14,11,8,5,6]
SR = [8,9,9,11,13,15,15,5,7,7,8,11,14,14,12,6, 9,13,15,7,12,8,9,11,7,7,12,7,6,15,13,11, 9,7,15,11,8,6,6,14,12,13,5,14,13,13,7,5,
      15,5,8,11,14,14,6,14,6,9,12,9,12,5,15,8, 8,5,12,9,12,5,14,6,8,13,6,5,15,13,11,11]
KLc = [0, 0x5A827999, 0x6ED9EBA1, 0x8F1BBCDC, 0xA953FD4E]; KRc = [0x50A28BE6, 0x5C4DD124, 0x6D703EF3, 0x7A6D76E9, 0]
RIV = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0]
MCONST = {8: 0x80, 14: 256}

def gen_rmd():
    out = []; e = lambda s: out.append('    ' + s)
    e('entry   a1, 96')                         # m[0..7] at a1+16, h's pointer at a1+48, a0 at a1+0; the top 32 bytes free
    e('s32i    a0, a1, 0'); e('s32i    a3, a1, 48')
    for n in range(0, 8, 4):
        for k in range(4): e(f'l32i    a{4 + k}, a2, {4 * (n + k)}')
        for k in range(4): e(f's32i    a{4 + k}, a1, {16 + 4 * (n + k)}')
    Ls = ['a2', 'a3', 'a4', 'a5', 'a6']; Rs = ['a7', 'a8', 'a9', 'a10', 'a11']
    T, M, KL, KR, ONES = 'a12', 'a13', 'a14', 'a15', 'a0'
    for r, v in zip(Ls, RIV): e(f'movi    {r}, 0x{v:08x}')
    for r, v in zip(Rs, RIV): e(f'movi    {r}, 0x{v:08x}')
    e(f'movi    {ONES}, -1')
    def f(n, b, c, d):                              # T = the step's function of b, c, d (n: 0..4)
        if n == 0: e(f'xor     {T}, {b}, {c}'); e(f'xor     {T}, {T}, {d}')
        elif n == 1: e(f'xor     {T}, {c}, {d}'); e(f'and     {T}, {T}, {b}'); e(f'xor     {T}, {T}, {d}')
        elif n == 2: e(f'xor     {T}, {c}, {ONES}'); e(f'or      {T}, {T}, {b}'); e(f'xor     {T}, {T}, {d}')
        elif n == 3: e(f'xor     {T}, {b}, {c}'); e(f'and     {T}, {T}, {d}'); e(f'xor     {T}, {T}, {c}')
        else: e(f'xor     {T}, {d}, {ONES}'); e(f'or      {T}, {T}, {c}'); e(f'xor     {T}, {T}, {b}')
    def step(st, j, fn, K, mi, s):
        a, b, c, d, ee = st
        if mi < 8: e(f'l32i    {M}, a1, {16 + 4 * mi}')
        f(fn, b, c, d)
        e(f'add     {a}, {a}, {T}')
        if mi < 8: e(f'add     {a}, {a}, {M}')
        elif mi in MCONST:
            if MCONST[mi] == 256: e(f'addmi   {a}, {a}, 256')
            else: e(f'addi    {a}, {a}, 127'); e(f'addi    {a}, {a}, 1')
        if K: e(f'add     {a}, {a}, {K}')
        e(f'ssai    {32 - s}'); e(f'src     {a}, {a}, {a}'); e(f'add     {a}, {a}, {ee}')
    for j in range(80):
        g16 = j // 16
        if j % 16 == 0:
            if KLc[g16]: e(f'movi    {KL}, 0x{KLc[g16]:08x}')
            if KRc[g16]: e(f'movi    {KR}, 0x{KRc[g16]:08x}')
        step(Ls, j, g16, KL if KLc[g16] else None, RL[j], SL[j])
        step(Rs, j, 4 - g16, KR if KRc[g16] else None, RR[j], SR[j])
        e('ssai    22'); e(f'src     {Ls[2]}, {Ls[2]}, {Ls[2]}'); e(f'src     {Rs[2]}, {Rs[2]}, {Rs[2]}')
        Ls = [Ls[4]] + Ls[:4]; Rs = [Rs[4]] + Rs[:4]     # (a, b, c, d, e) <- (e, a, b, c, d)
    al, bl, cl, dl, el = Ls; ar, br, cr, dr, er = Rs
    e(f'l32i    {M}, a1, 48')
    for k, (x, y, v) in enumerate(((cl, dr, RIV[1]), (dl, er, RIV[2]), (el, ar, RIV[3]), (al, br, RIV[4]), (bl, cr, RIV[0]))):
        e(f'movi    {T}, 0x{v:08x}'); e(f'add     {T}, {T}, {x}'); e(f'add     {T}, {T}, {y}'); e(f's32i    {T}, {M}, {4 * k}')
    e('l32i    a0, a1, 0')
    e('retw')
    return out

def check_rmd(body, n):
    rnd = random.Random(4)
    for t in range(n):
        msg = bytes(rnd.getrandbits(8) for _ in range(32))
        mem = {0x200 + 4 * i: struct.unpack('<8I', msg)[i] for i in range(8)}
        R, ins = simulate(body, [], {'a2': 0x200, 'a3': 0x300, 'a0': 0xdead}, mem)
        got = b''.join(struct.pack('<I', mem[0x300 + 4 * i]) for i in range(5))
        if got != hashlib.new('ripemd160', msg).digest() or R['a0'] != 0xdead: print('pz_rmd32 MISMATCH', t); sys.exit(1)
    return ins

P = 2**256 - 2**32 - 977
def check_fe(body, sqr, n):
    # r = a*b mod p, fully reduced, for random and edge inputs (any a, b < 2^256); the rare paths must all be taken
    rnd = random.Random(3); seen = set(); edge = [0, 1, 2, 977, 2**32, P - 1, P - 2, P, P + 1, 2**256 - 1, 2**256 - 2**32, 2**255, 2**128 - 1]
    def limbs():
        return sum(rnd.choice([0, 1, 0xFFFFFFFF, 0xFFFFFFFE, 0xFFFFFC2F, rnd.getrandbits(32)]) << (32 * i) for i in range(8))
    cases = [(a, b) for a in edge for b in edge] + [(limbs(), limbs()) for _ in range(n)] + [(rnd.getrandbits(256), rnd.getrandbits(256)) for _ in range(n)]
    # products whose first fold lands just under/over 2^256 and p: r = a * 1 for a near them
    cases += [(x, 1) for x in [P - k for k in range(4)] + [2**256 - 1 - k for k in range(4)] + [P + k for k in range(4)]]
    for a, b in cases:
        if sqr: b = a
        mem = {}
        for i in range(8): mem[0x200 + 4 * i] = (a >> (32 * i)) & MASK; mem[0x300 + 4 * i] = (b >> (32 * i)) & MASK
        R, ins = simulate(body, [], {'a2': 0x400, 'a3': 0x200, 'a4': 0x300, 'a0': 0xdead}, mem, seen)
        got = sum(mem[0x400 + 4 * i] << (32 * i) for i in range(8))
        if got != a * b % P or R['a0'] != 0xdead: print('pz_fe_%s MISMATCH' % ('sqr' if sqr else 'mul'), hex(a), hex(b), hex(got), hex(a * b % P)); sys.exit(1)
    return len(cases), seen

# ---- the field's add and sub (the classic ESP32): pz_fe_add / pz_fe_sub (r, a, b), r may be a or b; a, b < p.
# No carry flag: the carry is the path taken, a limb's code twice (carry in or not, each falling through to its own next
# limb and branching across when the carry changes). ~75 cycles against the C's ~135 and ~160
def gen_addsub(sub):
    out = []; e = lambda s: out.append('    ' + s); L = lambda: f'.Lpzr{_lab()}'
    N = [L() for _ in range(9)]; C = [L() for _ in range(9)]; ret, loop, ge, one = L(), L(), L(), L()
    op = 'sub' if sub else 'add'
    e('entry   a1, 32')
    for i in range(8):                               # no carry (borrow) in
        if i: out.append(N[i] + ':')
        e(f'l32i    a5, a3, {4 * i}'); e(f'l32i    a6, a4, {4 * i}'); e(f'{op}     a7, a5, a6'); e(f's32i    a7, a2, {4 * i}')
        e(f'bltu    a5, a6, {C[i + 1]}' if sub else f'bltu    a7, a5, {C[i + 1]}')
    out.append(N[8] + ':')
    if not sub: e('addi    a5, a7, 1'); e(f'beqz    a5, {ge}')     # no carry out: r >= p needs the top limb all ones
    e('retw')
    for i in range(1, 8):                            # carry (borrow) in
        out.append(C[i] + ':')
        e(f'l32i    a5, a3, {4 * i}'); e(f'l32i    a6, a4, {4 * i}'); e(f'{op}     a7, a5, a6'); e(f'addi    a7, a7, {-1 if sub else 1}'); e(f's32i    a7, a2, {4 * i}')
        e(f'bltu    a6, a5, {N[i + 1]}' if sub else f'bltu    a5, a7, {N[i + 1]}')
    out.append(C[8] + ':')                           # r -= p (add) or r += p (sub): 0x1000003D1 added or taken, mod 2^256
    e('l32i    a5, a2, 0'); e('movi    a6, 977'); e(f'{op}     a7, a5, a6'); e('s32i    a7, a2, 0'); e('movi    a8, 1')
    e(f'bgeu    a5, a6, {one}' if sub else f'bgeu    a7, a5, {one}'); e('movi    a8, 2')
    out.append(one + ':')
    e('l32i    a5, a2, 4'); e(f'{op}     a7, a5, a8'); e('s32i    a7, a2, 4')
    e(f'bgeu    a5, a8, {ret}' if sub else f'bgeu    a7, a5, {ret}')
    e('addi    a3, a2, 8'); e('addi    a7, a2, 32')  # rare: the carry (borrow) runs on from limb 2 (out of the top after r >= p)
    out.append(loop + ':')
    e('l32i    a5, a3, 0'); e(f'addi    a6, a5, {-1 if sub else 1}'); e('s32i    a6, a3, 0'); e('addi    a3, a3, 4')
    e(f'bnez    {"a5" if sub else "a6"}, {ret}'); e(f'bne     a3, a7, {loop}')
    out.append(ret + ':'); e('retw')
    if not sub:                                      # rare: limbs 2..7 all ones and limbs 1, 0 >= p's
        out.append(ge + ':')
        for i in range(6, 1, -1): e(f'l32i    a5, a2, {4 * i}'); e('addi    a5, a5, 1'); e(f'bnez    a5, {ret}')
        e('l32i    a5, a2, 4'); e('addi    a6, a5, 1'); e(f'beqz    a6, {C[8]}'); e('addi    a6, a5, 2'); e(f'bnez    a6, {ret}')
        e('l32i    a5, a2, 0'); e('movi    a6, -977'); e(f'bltu    a5, a6, {ret}'); e(f'j       {C[8]}')
    return out

def check_addsub(body, sub, n):
    rnd = random.Random(5); seen = set(); F = 2**256; cases = []
    for t in range(n): cases.append((rnd.randrange(P), rnd.randrange(P)))
    for t in range(n): cases.append((rnd.randrange(P) & rnd.getrandbits(256), rnd.randrange(2**rnd.randrange(1, 256))))
    edge = [0, 1, 2, 976, 977, 978, 2**32 - 1, 2**32, 2**32 + 976, 2**32 + 977, 2**32 + 978, 2**64 - 1, 2**64, 2**255, P - 1, P - 2, P - 977, P - 978, P - 2**32, P - 2**32 - 1, P - 2**64, (P - 1) // 2, (P + 1) // 2]
    cases += [(a, b) for a in edge for b in edge]
    if sub:   # a - b + 2^256 = d for chosen d (the borrow's run after + p)
        for d in [2**255 + 5, 2**255 + 2**32 + 5, 2**255 + 2**32 + 1000, 2**255 + 1000, F - P + 1, F - P + 2**32, 2**200 + 2**64 + 976, 2**200 + 2**33]:
            for a in (0, 1, 12345): cases.append((a, a + F - d))
    else:     # a + b = s for chosen s: at and past p without a carry out, and the carry's run after - p
        top = F - 2**64
        for s in [P, P + 1, P + 976, F - 1, P - 1, P - 2, top + 5, top + (0xFFFFFFFE << 32), top + (0xFFFFFFFD << 32) + 7, F - 2**224 + 3, F - 2**96, (0xFFFFFFFF << 224) + 99,
                  F + (0xFFFFFFFF << 32) + 5, F + (0xFFFFFFFE << 32) + 0xFFFFFFF0, F + (0xFFFFFFFF << 96) + (0xFFFFFFFFFFFFFFFF << 32) + 1, F + (0xFFFFFFFE << 32) + 5, F + 2**64 - 1]:
            for a in (P - 1, P - 12345, (s + 1) // 2): cases.append((a, s - a))
    cases = [(a, b) for a, b in cases if 0 <= a < P and 0 <= b < P]
    for alias in (0, 1, 2):                          # r apart, r = a, r = b
        for a, b in cases:
            mem = {}
            for i in range(8): mem[0x200 + 4 * i] = (a >> (32 * i)) & MASK; mem[0x300 + 4 * i] = (b >> (32 * i)) & MASK
            if alias == 2 and a == b: continue
            ra = (0x400, 0x200, 0x300)[alias]
            if alias == 0:
                for i in range(8): mem[0x400 + 4 * i] = 0xdeadbeef
            R, ins = simulate(body, [], {'a2': ra, 'a3': 0x200, 'a4': 0x300, 'a0': 0xdead}, mem, seen)
            got = sum(mem[ra + 4 * i] << (32 * i) for i in range(8)); want = (a - b if sub else a + b) % P
            if got != want or R['a0'] != 0xdead: print('pz_fe_%s MISMATCH' % ('sub' if sub else 'add'), hex(a), hex(b), hex(got), hex(want)); sys.exit(1)
    labs = {l[:-1] for l in body if l.endswith(':')}
    if seen != labs: print('pz_fe_%s: paths never taken:' % ('sub' if sub else 'add'), sorted(labs - seen)); sys.exit(1)
    return 3 * len(cases)

def emit():
    sha, cs = gen_sha33()
    s = ['// generated by tools/gen_pz_xt.py - do not edit', '// the puzzle engine\'s hot pieces in Xtensa: see the generator for how and why', '',
         '    .section .dram1.pz_xt_k, "aw"', '    .align 4', 'pz_xt_k:']
    for n in range(0, len(cs), 8): s.append('    .word ' + ', '.join('0x%08x' % v for v in cs[n:n + 8]))
    # pz_sha33 from flash: the walk hashes on the SHA engine (pz_engine.c), this is its fallback. The field in IRAM: on
    # the classic ESP32 from flash the cache cannot hold the walk (~10 times slower); on the S3 (the rest of the walk
    # from flash there, its IRAM is internal RAM) these two in IRAM took it from ~26,100 to ~42,500 keys/s for ~5.6 KB
    fn = lambda name, body: ['    .align 4', f'    .global {name}', f'    .type {name}, @function', f'{name}:'] + body + [f'    .size {name}, . - {name}', '']
    s += ['', '#include "sdkconfig.h"', '    .section .text.pz_xt_hash, "ax"']
    s += fn('pz_sha33', sha)
    # The field as a macro: on the classic ESP32 a second copy (_b, section .pzb: linker.lf) for core 1. Its two cores stall
    # each other when both run code from the same 16 KB block of IRAM
    s += ['    .macro pz_field sfx']
    for name, sq in (('pz_fe_mul', False), ('pz_fe_sqr', True)):
        s += fn(name + '\\sfx', [re.sub(r'(\.Lpzr\w+)(:?)$', r'\1\\sfx\2', l) for l in gen_mul512(sq, True)])
    s += ['    .endm', '    .macro pz_classic sfx'] + fn('pz_rmd32\\sfx', gen_rmd())
    for name, sub in (('pz_fe_add', False), ('pz_fe_sub', True)): s += fn(name + '\\sfx', [re.sub(r'(\.Lpzr\w+)(:?)$', r'\1\\sfx\2', l) for l in gen_addsub(sub)])
    s += ['    .endm']
    s += ['    .section .iram1.pz_xt_fe, "ax"', '    pz_field', '#if CONFIG_IDF_TARGET_ESP32', '    pz_classic', '    .section .pzb, "ax"', '    pz_field _b', '    pz_classic _b', '#endif', '']
    return '\n'.join(s), sha, cs

# ---- the simulator (the instructions the code above uses)
def simulate(body, cs, regs, mem, seen=None):
    R = {'a%d' % i: 0 for i in range(16)}; R.update(regs); sar = 0; cbase = 0x8000; n_ins = 0
    for n, v in enumerate(cs): mem[cbase + 4 * n] = v
    labels = {l[:-1]: i for i, l in enumerate(body) if l.endswith(':')}
    pc = 0
    while True:
        line = body[pc]; pc += 1
        if line.endswith(':'):
            if seen is not None: seen.add(line[:-1])
            continue
        op, *args = line.split(None, 1); a = [x.strip() for x in args[0].split(',')] if args else []
        n_ins += 1
        if op == 'entry': R['a1'] = 0x1000
        elif op == 'retw': return R, n_ins
        elif op == 'movi':
            R[a[0]] = cbase if a[1] == 'pz_xt_k' else int(a[1], 0) & MASK
        elif op == 'l32i': R[a[0]] = mem[(R[a[1]] + int(a[2])) & MASK]
        elif op == 's32i': mem[(R[a[1]] + int(a[2])) & MASK] = R[a[0]]
        elif op == 'ssai': sar = int(a[0])
        elif op == 'src': R[a[0]] = (((R[a[1]] << 32) | R[a[2]]) >> sar) & MASK
        elif op == 'srli': R[a[0]] = R[a[1]] >> int(a[2])
        elif op == 'slli': R[a[0]] = (R[a[1]] << int(a[2])) & MASK
        elif op == 'extui': R[a[0]] = (R[a[1]] >> int(a[2])) & ((1 << int(a[3])) - 1)
        elif op == 'xor': R[a[0]] = R[a[1]] ^ R[a[2]]
        elif op == 'and': R[a[0]] = R[a[1]] & R[a[2]]
        elif op == 'or': R[a[0]] = R[a[1]] | R[a[2]]
        elif op == 'add': R[a[0]] = (R[a[1]] + R[a[2]]) & MASK
        elif op == 'addi':
            assert -128 <= int(a[2]) <= 127, line
            R[a[0]] = (R[a[1]] + int(a[2])) & MASK
        elif op == 'sub': R[a[0]] = (R[a[1]] - R[a[2]]) & MASK
        elif op == 'mull': R[a[0]] = (R[a[1]] * R[a[2]]) & MASK
        elif op == 'muluh': R[a[0]] = (R[a[1]] * R[a[2]]) >> 32
        elif op == 'mov': R[a[0]] = R[a[1]]
        elif op == 'addmi': assert int(a[2]) % 256 == 0; R[a[0]] = (R[a[1]] + int(a[2])) & MASK
        elif op == 'bltu': pc = labels[a[2]] if R[a[0]] < R[a[1]] else pc
        elif op == 'bgeu': pc = labels[a[2]] if R[a[0]] >= R[a[1]] else pc
        elif op == 'bne': pc = labels[a[2]] if R[a[0]] != R[a[1]] else pc
        elif op == 'beqz': pc = labels[a[1]] if R[a[0]] == 0 else pc
        elif op == 'bnez': pc = labels[a[1]] if R[a[0]] != 0 else pc
        elif op == 'j': pc = labels[a[0]]
        else: raise ValueError(line)

def check_sha(body, cs, n):
    rnd = random.Random(1)
    for t in range(n):
        key = bytes([2 + rnd.getrandbits(1)]) + bytes(rnd.getrandbits(8) for _ in range(32))
        blk = key + b'\x80' + b'\0' * 22 + struct.pack('>Q', 264)
        w = struct.unpack('>16I', blk)
        mem = {0x200 + 4 * i: w[i] for i in range(9)}
        R, ins = simulate(body, cs, {'a2': 0x200, 'a3': 0x300, 'a0': 0xdead}, mem)
        got = b''.join(struct.pack('>I', mem[0x300 + 4 * i]) for i in range(8))
        if got != hashlib.sha256(key).digest() or R['a0'] != 0xdead: print('pz_sha33 MISMATCH', t); sys.exit(1)
    return ins

if __name__ == '__main__':
    text, sha, cs = emit()
    if '--check' in sys.argv:
        n = int(sys.argv[sys.argv.index('--check') + 1]) if len(sys.argv) > sys.argv.index('--check') + 1 else 100
        ins = check_sha(sha, cs, n)
        if open(os.path.join(M, 'pz_xt.S')).read() != text: print('pz_xt.S is not this script\'s output: run tools/gen_pz_xt.py'); sys.exit(1)
        im = check_mul(gen_mul512(False), False, 4 * n); isq = check_mul(gen_mul512(True), True, 4 * n)
        for sq in (False, True):
            body = gen_mul512(sq, True); nc, seen = check_fe(body, sq, 20 * n)
            labs = {l[:-1] for l in body if l.endswith(':')}
            if seen != labs: print('pz_fe_%s: paths never taken:' % ('sqr' if sq else 'mul'), sorted(labs - seen)); sys.exit(1)
            _, ins_fe = simulate(body, [], {'a2': 0x400, 'a3': 0x200, 'a4': 0x300}, {0x200 + 4 * i: 0x12345678 * (i + 1) for i in range(8)} | {0x300 + 4 * i: 0x9abcdef1 * (i + 3) & MASK for i in range(8)})
            print(f'pz_fe_{"sqr" if sq else "mul"}: {nc} products mod p OK, every path taken, {ins_fe} instructions on the common path')
        print(f'pz_rmd32: {n} hashes OK, {check_rmd(gen_rmd(), n)} instructions')
        for sub in (False, True): print(f'pz_fe_{"sub" if sub else "add"}: {check_addsub(gen_addsub(sub), sub, 40 * n)} sums mod p OK, every path taken')
        print(f'pz_xt.S: pz_sha33 {n} hashes OK, {ins} instructions; {len(cs)} constants; 512-bit products ({im}, {isq} instructions) OK')
    else:
        open(os.path.join(M, 'pz_xt.S'), 'w').write(text); print('wrote pz_xt.S,', len(sha), 'instructions in pz_sha33')
