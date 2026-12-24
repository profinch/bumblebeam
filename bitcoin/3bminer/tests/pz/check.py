#!/usr/bin/env python3
"""Checks the puzzle engine (firmware/main/pz_*.c) on the host against a plain Python secp256k1: single keys, then
walks whose targets are keys placed at the edges and inside of every group shape (first/last key, partial groups)."""
import hashlib, os, random, subprocess, sys
HERE = os.path.dirname(os.path.abspath(__file__)); MAIN = os.path.join(HERE, '..', '..', 'firmware', 'main')
P = 2**256 - 2**32 - 977; N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798, 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8)
def add(a, b):
    if a is None: return b
    if b is None: return a
    if a[0] == b[0]:
        if (a[1] + b[1]) % P == 0: return None
        l = 3 * a[0] * a[0] * pow(2 * a[1], P - 2, P) % P
    else: l = (b[1] - a[1]) * pow(b[0] - a[0], P - 2, P) % P
    x = (l * l - a[0] - b[0]) % P
    return (x, (l * (a[0] - x) - a[1]) % P)
def mul(k):
    r, q = None, G
    while k:
        if k & 1: r = add(r, q)
        q = add(q, q); k >>= 1
    return r
def h160(k):
    x, y = mul(k)
    pub = bytes([2 + (y & 1)]) + x.to_bytes(32, 'big')
    return hashlib.new('ripemd160', hashlib.sha256(pub).digest()).hexdigest()
K = int(sys.argv[1]) if len(sys.argv) > 1 else 128
DD = 0 if 'nodd' in sys.argv[2:] else 1          # nodd: the x differences computed twice (the S3's walk)
exe = os.path.join(HERE, f'pz_host_{K}' + ('' if DD else '_nodd'))
subprocess.check_call(['gcc', '-O2', f'-DPZ_K={K}', f'-DPZ_KEEP_DD={DD}', '-I', MAIN, '-o', exe, os.path.join(HERE, 'pz_host.c'),
                       os.path.join(MAIN, 'pz_field.c'), os.path.join(MAIN, 'pz_engine.c'), os.path.join(MAIN, 'pz_bprx.c'), os.path.join(MAIN, 'sha256.c')])
p = subprocess.Popen([exe], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def ask(line, until):
    p.stdin.write(line + '\n'); p.stdin.flush(); out = []
    while True:
        s = p.stdout.readline().strip(); out.append(s)
        if s.startswith(until): return out
rnd = random.Random(7); bad = 0
# single keys: puzzle keys, small, big, near n
for k in [1, 2, 3, 863317, 0x2832ED74F2B5E35EE, 0x730FC235C1942C1AE, N - 1, N - 2, 2**255 + 12345] + [rnd.randrange(1, N) for _ in range(40)]:
    got = ask('h %x' % k, '')[0]
    if got != h160(k): bad += 1; print('hash160 wrong for key %x: %s != %s' % (k, got, h160(k)))
print('single keys checked')
G2 = 2 * K + 1
for cnt in [1, 2, K, K + 1, K + 2, G2 - 1, G2, G2 + 1, 2 * G2, 2 * G2 + K, 3 * G2 - 1, 1000, 4096]:
    for base in [2**70 + rnd.randrange(2**60), rnd.randrange(2**40, N - 2**20)]:
        offs = sorted(set([0, cnt - 1] + [rnd.randrange(cnt) for _ in range(min(cnt, 30))] +
                          [o for o in (K - 1, K, K + 1, G2 - 1, G2, G2 + K, G2 + K + 1) if o < cnt]))
        tg = [h160(base + o) for o in offs]
        decoys = [h160(base + cnt + 3), h160(base - 1)]           # just outside: must never hit
        out = ask('w %x %d %d %s' % (base, cnt, len(tg) + 2, ' '.join(tg + decoys)), 'done')
        hits = sorted((int(s.split()[1], 16) - base, int(s.split()[2])) for s in out if s.startswith('k '))
        want = sorted((o, i) for i, o in enumerate(offs))
        if hits != want or out[-1] != 'done %d' % cnt:
            bad += 1; print('walk %d from %x: hits %s want %s, %s' % (cnt, base, hits[:8], want[:8], out[-1]))
print('walks checked')
# BPRX fingerprints (bitcoin/puzzle/BPRX-CLIENTS.md's test vector): puzzle #26, origin 00..1f (prefix baa), chunks 0..3
out = ask('f 2000000 262144 baa %s 26 18' % ''.join('%02x' % i for i in range(32)), 'done')
want = ['c 0 11 baaca7881eb93ac5d974653f7fd659fc1363d3a3', 'c 1 22 0002ee43579541027eb4eff07a50e1dd2caf4024',
        'c 2 18 0009e83e739954bf027e1acf56a05a462df00d3d', 'c 3 20 000a6091ec7910514335f20ce8eb69cb539b624d',
        'j ,"bprx":{"nodes":["620df16fc25e6b88817c55a2f80b26b6164c7148a8656a6653d522d95720434e"]}', 'done 262144']
if out != want: bad += 1; print('BPRX vector: %s' % out)
# and two blocks of 2^17 keys (nodes 2): each its own node (the first is the vector's node of chunks 0 and 1)
out2 = ask('f 2000000 262144 baa %s 26 17' % ''.join('%02x' % i for i in range(32)), 'done')
if out2[:4] != want[:4] or not out2[4].startswith('j ,"bprx":{"nodes":["e9197d6e0d6d090a686d1c8c90450c22453381123e6951015d716de4b8010f3c","') or out2[4].count('"') != 8: bad += 1; print('BPRX two blocks: %s' % out2[4:])
# a slice of 2^21 keys walked whole and in the workers' blocks (2^18, then the last 2^20 in 2^16): the same counts
# and node (every key counted once, across both block sizes)
og = ''.join('%02x' % i for i in range(32)); fr = '%x' % (2**70 + 5 * 2**21)
whole, blocks = ask('f %s 2097152 baa %s 71 21' % (fr, og), 'done'), ask('g %s 2097152 baa %s 71 21' % (fr, og), 'done')
if whole != blocks or len(whole) != 34 or whole[-1] != 'done 2097152' or sum(int(x.split()[2]) for x in whole[:32]) < 300: bad += 1; print('BPRX blocks: %s vs %s' % (whole[-3:], blocks[-3:]))
print('BPRX fingerprints checked')
# the safegcd inverse on its own (fe_inv falls back to the addition chain when its check fails, which would hide a bug)
inv = os.path.join(HERE, 'inv_host')
subprocess.check_call(['gcc', '-O2', '-I', MAIN, '-o', inv, os.path.join(HERE, 'inv_host.c')])
xs = [1, 2, 3, 977, 2**32, 2**32 + 977, 2**255, (P - 1) // 2, (P + 1) // 2] + [P - k for k in range(1, 5)]
xs += [2**k for k in range(256)] + [P - 2**k for k in range(256)] + [2**k - 1 for k in range(2, 256)]
xs += [sum(rnd.choice([0, 1, 0xFFFFFFFF, 0xFFFFFFFE, 0xFFFFFC2F, 0x3FFFFFFF, 0x40000000, rnd.getrandbits(32)]) << (32 * i) for i in range(8)) % P for _ in range(5000)]
xs += [rnd.randrange(1, P) for _ in range(10000)] + [rnd.randrange(1, 2**40) for _ in range(1000)] + [P - rnd.randrange(1, 2**40) for _ in range(1000)]
xs = [x for x in xs if x % P]
out = subprocess.run([inv], input=''.join('%064x\n' % x for x in xs), capture_output=True, text=True).stdout.split()
wrong = sum(1 for x, o in zip(xs, out) if int(o, 16) != pow(x, P - 2, P)) + abs(len(out) - len(xs))
if wrong: bad += 1; print('safegcd inverse: %d of %d wrong' % (wrong, len(xs)))
else: print('safegcd inverse checked (%d values)' % len(xs))
print(ask('b 200000', 'bench')[0])
p.stdin.close(); p.wait()
print('FAILED %d' % bad if bad else 'ALL OK'); sys.exit(1 if bad else 0)
