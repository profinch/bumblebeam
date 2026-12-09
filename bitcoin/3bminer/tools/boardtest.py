#!/usr/bin/env python3
"""Checks a running 3BMiner board over the network: every endpoint answers, pages from other sites are refused, bad
settings are refused, an image for another board is refused.

    tools/boardtest.py <board ip> [--find] [--bench] [--ota]

By default it changes nothing on the board. Settings checks send only values the firmware must refuse, and only to
1.0 or later (an older firmware could take one, save it and restart). --find blinks the LED for a moment, --bench runs
a short engine check (mining pauses for a second), --ota sends two images the board must refuse, made from dist/ (another board's,
and its own with the marker spoilt; a camera board restarts after a refused upload). Exit code 0 when nothing failed.
"""
import json, sys, http.client

ip = next((a for a in sys.argv[1:] if not a.startswith('--')), None)
if not ip:
    sys.exit(__doc__)
FLAGS = {a for a in sys.argv[1:] if a.startswith('--')}
LAN = 'http://192.168.0.50'   # a page on the LAN (any private address does)
EVIL = 'https://evil.example'
res = {'PASS': 0, 'FAIL': 0, 'SKIP': 0}


def req(path, method='GET', body=None, headers=None, host=None):
    """(status, headers, body bytes); raw http.client so Host and odd headers go out as given"""
    c = http.client.HTTPConnection(ip, 80, timeout=20)
    h = dict(headers or {})
    if host:
        h['Host'] = host
    data = body.encode() if isinstance(body, str) else json.dumps(body).encode() if isinstance(body, (dict, list)) else body
    c.request(method, path, body=data, headers=h)
    r = c.getresponse()
    out = (r.status, {k.lower(): v for k, v in r.getheaders()}, r.read())
    c.close()
    return out


def check(name, ok, detail=''):
    k = 'PASS' if ok else 'FAIL'
    res[k] += 1
    print(f'{k:4}  {name}' + (f'  ({detail})' if detail and not ok else ''))


def skip(name, why):
    res['SKIP'] += 1
    print(f'SKIP  {name}  ({why})')


def js(path, **kw):
    st, h, b = req(path, **kw)
    try:
        return st, h, json.loads(b)
    except ValueError:
        return st, h, None


# ---- what the board is
st, _, info = js('/api/system/info')
if st != 200 or not info:
    sys.exit(f'{ip}: /api/system/info did not answer ({st})')
ident = info['identity']
ver = ident.get('fwVersion', '').lstrip('v')
try:
    vt = tuple(int(x) for x in ver.split('.')[:3])
except ValueError:
    vt = (0, 0, 0)
new = vt >= (1, 0, 0)
print(f"{ip}: {ident.get('hostName')} board {ident.get('boardId')} firmware {ver}" + ('' if new else ' (older than 1.0: settings checks skipped)'))

# ---- endpoints
st, h, b = req('/')
check('page /', st == 200 and h.get('content-encoding') == 'gzip' and len(b) > 10000, f'{st} {len(b)} bytes')
if 'etag' in h:
    st2, _, _ = req('/', headers={'If-None-Match': h['etag']})
    check('page unchanged: 304', st2 == 304, st2)
st, _, p = js('/probe')
check('/probe', st == 200 and p and {'model', 'hostname', 'ver'} <= p.keys(), st)
check('/api/system/info', {'identity', 'miner', 'stratum'} <= info.keys())
if new:
    miss = [k for k in ('boardName', 'setupAp', 'findLeft') if k not in ident] + \
           [k for k in ('resetReasonText', 'blkhits') if k not in info['miner']] + \
           [k for k in ('submitLost', 'lastRejectCode', 'fallback', 'height') if k not in info['stratum']]
    check('/api/system/info: 1.0 values', not miss, ', '.join(miss))
if vt >= (1, 0, 1):
    check('/api/system/info: stratum.tls (1.0.1)', 'tls' in info['stratum'])
st, _, c = js('/api/config')
check('/api/config', st == 200 and c and 'wallet' in c, st)
check('/api/config keeps the Wi-Fi password', c is not None and 'pass' not in c)
st, _, hi = js('/api/history')
check('/api/history', st == 200 and hi and hi.get('step') == 60, st)
st, _, al = js('/alive')
check('/alive', st == 200 and al is not None, st)
st, h, b = req('/api/logs')
if new:
    check('/api/logs', st == 200 and h.get('content-type', '').startswith('text/plain') and b.count(b'\n') > 3, f'{st} {len(b)} bytes')
else:
    skip('/api/logs', 'from 1.0')

# ---- who may read
_, h, _ = req('/api/system/info', headers={'Origin': LAN})
check('a LAN page may read', h.get('access-control-allow-origin') == LAN, h.get('access-control-allow-origin'))
_, h, _ = req('/api/system/info', headers={'Origin': EVIL})
check('another site may not read', 'access-control-allow-origin' not in h, h.get('access-control-allow-origin'))

# ---- who may change: a harmless POST (forget a miner the board does not know) from pages that must be refused
FORGET = {'ip': '192.168.0.250'}
for name, origin, since in (('another site', EVIL, (0,)), ('a name like a LAN address', 'http://10.1.evil.com', (1, 0, 0)),
                            ('a long Origin', 'http://192.168.0.1' + '.x' * 60, (1, 0, 0)), ('an IPv6 Origin', 'http://[fd00::1]', (1, 0, 0))):
    if vt < since:
        skip(f'POST from {name} refused', 'from 1.0')
        continue
    st, _, _ = req('/api/swarm/forget', 'POST', FORGET, {'Origin': origin, 'Content-Type': 'application/json'})
    check(f'POST from {name} refused', st == 403, st)
st, _, _ = req('/api/swarm/forget', 'POST', FORGET, {'Origin': LAN})
check('POST from a LAN page taken', st == 200, st)
if new:
    st, _, _ = req('/api/system/info', host='evil.example')
    check('another host name refused (DNS rebinding)', st == 421, st)
    st, _, _ = req('/api/swbench', headers={'Sec-Fetch-Site': 'cross-site', 'Referer': EVIL + '/x'})
    check('a GET that does something, from another site, refused', st == 403, st)
else:
    skip('host name and cross-site GET checks', 'from 1.0')
if new:   # an older firmware would add it to its list
    st, _, _ = req('/api/swarm/add', 'POST', {'ip': '8.8.8.8'})
    check('Swarm takes LAN addresses only', st == 400, st)

# ---- settings the firmware must refuse (each alone: nothing else in the body changes)
BAD = [('empty Wi-Fi name', {'ssid': ''}), ('short Wi-Fi password', {'pass': 'short'}), ('bad BSSID', {'bssid': 'zz'}),
       ('empty pool', {'pool': ''}), ('port 0', {'port': 0}), ('address with a bad checksum', {'wallet': 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5'}),
       ('fallback address with a bad checksum', {'wallet2': '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN3'}), ('fallback port 0', {'port2': 0}),
       ('device name with capitals', {'name': 'Kitchen'}), ('LED 5', {'led': 5}), ('quotes in the worker', {'worker': 'a"b'}),
       ('deep JSON', '[' * 100 + ']' * 100), ('mining as text', {'mining': 'yes'})]
if new:
    for name, body in BAD:
        st, _, b = req('/api/config', 'POST', body, {'Content-Type': 'application/json'})
        check(f'settings refused: {name}', st == 400, f'{st} {b[:80]!r}')
        if st == 200:
            sys.exit('the board took a bad setting and is restarting with it: stop and fix the firmware')
else:
    skip('settings checks', 'from 1.0')

# ---- optional, they do something
if '--find' in FLAGS:
    st, _, f = js('/api/swarm/find', method='POST')
    check('find board: the LED blinks', st == 200 and f and f.get('findLeft', 0) > 0, f)
    st, _, f = js('/api/swarm/find', method='POST')
    check('find board again: stops', st == 200 and f and f.get('findLeft') == 0, f)
if '--bench' in FLAGS:
    st, _, bm = js('/api/bench?n=262144')
    check('engine check', st == 200 and bm and bm.get('done') and bm.get('bad') == 0, bm)
if '--ota' in FLAGS:
    # real images from dist/ (tools/build.sh): another board's, and this board's own with its marker spoilt. Neither may be
    # taken; a firmware that did take the second one would only boot its own code again
    import glob, os
    dist = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'dist')
    me = ident.get('boardId')
    own = sorted(glob.glob(os.path.join(dist, f'3bminer-{me}-*.bin')))
    other = sorted(f for f in glob.glob(os.path.join(dist, '3bminer-*-*.bin')) if not os.path.basename(f).startswith(f'3bminer-{me}-'))
    if other:
        st, _, b = req('/update', 'POST', open(other[-1], 'rb').read())
        check(f'an image for another board refused ({os.path.basename(other[-1])})', st == 409 and b'another board' in b, f'{st} {b[:80]!r}')
    else:
        skip('an image for another board refused', 'no other board image in dist/')
    if own:
        img = open(own[-1], 'rb').read(); mark = f'3BMINER_BOARD={me};'.encode()
        if mark in img:
            st, _, b = req('/update', 'POST', img.replace(mark, mark[:-1] + b':'))
            check('an image without the board marker refused', st == 409 and b'no board marker' in b, f'{st} {b[:80]!r}')
        else:
            skip('an image without the board marker refused', 'no marker in ' + os.path.basename(own[-1]))
    else:
        skip('an image without the board marker refused', 'no image for this board in dist/')

print(f"\n{res['PASS']} passed, {res['FAIL']} failed, {res['SKIP']} skipped")
sys.exit(1 if res['FAIL'] else 0)
