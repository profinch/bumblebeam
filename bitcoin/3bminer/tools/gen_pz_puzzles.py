#!/usr/bin/env python3
"""firmware/main/pz_puzzles.h: hash160 of the 160 puzzle addresses, from ../bbsearch/host/puzzles.inc."""
import os, re
R = os.path.dirname(os.path.abspath(__file__))
src = open(os.path.join(R, '..', '..', 'bbsearch', 'host', 'puzzles.inc')).read()
addrs = re.findall(r'"(1[1-9A-HJ-NP-Za-km-z]{25,34})"', src)
assert len(addrs) == 160, len(addrs)
B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
def h160(a):
    n = 0
    for c in a: n = n * 58 + B58.index(c)
    return n.to_bytes(25, 'big')[1:21]
out = ['#pragma once',
       "// hash160 of the 160 puzzle addresses: a lease's first target must be its puzzle's (the server is not trusted with",
       '// the target). Written by tools/gen_pz_puzzles.py from bbsearch/host/puzzles.inc',
       '#include <stdint.h>', 'static const uint8_t PZ_PUZZLE_H160[160][20] = {']
out += ['    { ' + ', '.join('0x%02x' % x for x in h160(a)) + ' },' for a in addrs]
out.append('};')
open(os.path.join(R, '..', 'firmware', 'main', 'pz_puzzles.h'), 'w').write('\n'.join(out) + '\n')
