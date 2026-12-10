#!/usr/bin/env python3
"""Runs ./field_test on edge and random field values and checks every result exactly. Usage: field_test.py ./field_test"""
import random, struct, subprocess, sys
P = 2**256 - 2**32 - 977
C = 2**32 + 977
M = 2**256
edges = [0, 1, 2, 977, C - 1, C, C + 1, P - 2, P - 1, P, P + 1, P + C - 1, M - 1, M - 2, M - C, M - C - 1, M - C + 1,
         2**255, 2**255 - 1, 2**224 - 1, (2**224 - 1) << 32, M - 2**32, M - 2**43, 2**43, M - 978]
vals = []
for x in edges:
    for y in edges:
        vals.append((x, y))
rnd = random.Random(7)
for _ in range(200000):
    kind = rnd.random()
    def pick():
        r = rnd.random()
        if r < 0.3: return rnd.randrange(M)
        if r < 0.5: return M - 1 - rnd.randrange(2**40)
        if r < 0.7: return rnd.randrange(2**40)
        if r < 0.85: return P - 2**20 + rnd.randrange(2**21)
        return rnd.choice(edges)
    vals.append((pick(), pick()))
n = len(vals)
inp = struct.pack('<i', n) + b''.join(x.to_bytes(32, 'little') for x, _ in vals) + b''.join(y.to_bytes(32, 'little') for _, y in vals)
out = subprocess.run([sys.argv[1]], input=inp, stdout=subprocess.PIPE, check=True).stdout
bad = 0
for i, (x, y) in enumerate(vals):
    got = [int.from_bytes(out[128 * i + 32 * j:128 * i + 32 * j + 32], 'little') for j in range(4)]
    want = [(x + y) % P, (x - y) % P, (x * y) % P, x % P]
    for j, name in enumerate(['add', 'sub', 'mul', 'norm']):
        if got[j] != want[j]:
            bad += 1
            if bad <= 10: print('MISMATCH', name, hex(x), hex(y), hex(got[j]), hex(want[j]))
print('%d pairs, %d mismatches' % (n, bad))
sys.exit(1 if bad else 0)
