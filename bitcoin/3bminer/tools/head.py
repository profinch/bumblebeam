# A head on a computer (firmware/main/link.h): boards in puzzle mode on its serial ports reach the puzzle pool through it,
# with or without Wi-Fi of their own. Each port: a hello every 10 s, the board's POSTs to /api/pool/... carried to the
# pool and answered, its log printed (or only the head's lines with --quiet).
#   python head.py COM6 [COM7 ...] [--url https://puzzle.bumblebeam.org] [--quiet]
# A board on "Pool through: head, radio off" (pzlink 2) turns its Wi-Fi off behind the head. Type 'wifi [seconds] [port]'
# (default 600 s, all ports) and Enter: its Wi-Fi comes on for that long, for its page and its updates; 'wifi 0' ends it.
# Needs pyserial. A port is opened with DTR and RTS low, so a devkit is not reset by it.
import sys, time, threading, json, re, base64, os, urllib.request, urllib.error, serial

USAGE = 'python head.py COM6 [COM7 ...] [--url https://puzzle.bumblebeam.org] [--quiet]'
URL = 'https://puzzle.bumblebeam.org'
args = sys.argv[1:]
quiet = '--quiet' in args
ports, i = [], 0
while i < len(args):
    if args[i] == '--url' and i + 1 < len(args): URL = args[i + 1].rstrip('/'); i += 2; continue
    if not args[i].startswith('--'): ports.append(args[i])
    i += 1
if not ports: sys.exit(USAGE)
PATH_OK = re.compile(r'/api/pool/[a-z/]{1,37}$')   # as the P4 head: the pool's API only, no '..', '?' or '%'
NAME = 'pc-head'
out = threading.Lock()
senders = {}   # port -> its send()
osync = {}     # port -> (threading.Event, [key, value]) for the board's '@3B O' update replies

def say(port, text):
    with out: print('%s %-6s %s' % (time.strftime('%H:%M:%S'), port, text), flush=True)

def post(path, body):
    req = urllib.request.Request(URL + path, data=body.encode(), method='POST', headers={'Content-Type': 'application/json', 'User-Agent': 'BumbleBeam-head/1'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r: return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e: return e.code, e.read().decode('utf-8', 'replace')
    except Exception as e: return 0, ''

def serve(port):
    s = serial.Serial(); s.port = port; s.baudrate = 115200; s.timeout = 0.2; s.dtr = False; s.rts = False; s.open()
    wlock = threading.Lock()
    def send(line):
        with wlock: s.write((line.replace('\n', ' ').replace('\r', ' ') + '\n').encode())
    def hellos():
        while True: send('@3B H %d %s' % (int(time.time()), NAME)); time.sleep(10)
    senders[port] = send
    osync[port] = (threading.Event(), [None, None])
    threading.Thread(target=hellos, daemon=True).start()
    buf = b''
    while True:
        buf += s.read(4096)
        while b'\n' in buf:
            raw, buf = buf.split(b'\n', 1)
            line = raw.decode('utf-8', 'replace').rstrip('\r')
            if not line.startswith('@3B '):
                if not quiet and line.strip(): say(port, line)
                continue
            kind, _, rest = line[4:].partition(' ')
            if kind == 'O':   # a reply to a firmware push (update below)
                k, _, v = rest.partition(' '); ev, slot = osync[port]; slot[0], slot[1] = k, v.strip(); ev.set()
            elif kind == 'I': say(port, 'board: ' + rest)
            elif kind == 'P':
                n, _, rest = rest.partition(' '); path, _, body = rest.partition(' ')
                if not PATH_OK.match(path): send('@3B R %s 0 ' % n); say(port, 'refused path ' + path); continue
                def carry(n=n, path=path, body=body):
                    t0 = time.time(); st, ans = post(path, body)
                    send('@3B R %s %d %s' % (n, st, ans))
                    extra = ''
                    try:
                        j = json.loads(body)
                        if 'rate' in j: extra = ' rate %s' % j['rate']
                    except Exception: pass
                    say(port, '%s -> %d (%.1f s, %d bytes)%s' % (path, st, time.time() - t0, len(ans), extra))
                threading.Thread(target=carry, daemon=True).start()

def wait_o(port, key, timeout):
    """the board's '@3B O <key> ...' within timeout s, or a B (it stopped on a block): (key, value), or (None, None)"""
    ev, slot = osync[port]
    until = time.time() + timeout
    while time.time() < until:
        if not ev.wait(max(0, until - time.time())): break
        ev.clear()
        if slot[0] in (key, 'B'): return slot[0], slot[1]
    return None, None

def update(port, path):
    port = next((p for p in senders if p.lower() == port.lower()), port)
    if port not in senders: say('head', 'update: no such port'); return
    try: img = open(path, 'rb').read()
    except OSError as e: say('head', 'update: %s' % e); return
    if len(img) < 65536 or img[0] != 0xE9: say('head', 'update: not an ESP firmware image'); return
    send, (ev, slot) = senders[port], osync[port]
    say(port, 'update: %s, %d bytes' % (os.path.basename(path), len(img)))
    ev.clear(); slot[0] = None
    def fail(why, abort=True):
        if abort:
            try: send('@3B A')   # the board drops its half-written update now
            except Exception: pass
        say(port, 'update: ' + why)
    try:
        send('@3B U %d' % len(img))
        k, v = wait_o(port, 'U', 30)
        if k != 'U' or v != 'ok': return fail('board refused (%s)' % (v or 'no answer'), k is None)
        t0 = time.time(); CH = 12288
        for i in range(0, len(img), CH):
            send('@3B B %d %s' % (i, base64.b64encode(img[i:i+CH]).decode()))
            if ev.is_set() and slot[0] == 'B': return fail('board error (%s)' % slot[1], False)
        send('@3B E')
        k, v = wait_o(port, 'E', 60)
        if k == 'E' and v == 'ok': say(port, 'update: done in %.1f s, board restarting' % (time.time() - t0))
        else: fail('%s (%s)' % ('board error' if k == 'B' else 'failed', v or 'no answer'), k is None)
    except Exception as e: fail('stopped (%s)' % e)

for p in ports: threading.Thread(target=serve, args=(p,), daemon=True).start()
say('head', 'serving %s for %s' % (', '.join(ports), URL))
# commands from the keyboard only: run in the background (nohup, &) the head just serves
try:
    if sys.stdin and sys.stdin.isatty():
        for cmd in sys.stdin:
            w = cmd.split()
            if not w: continue
            if w[0] == 'update':
                if len(w) != 3: say('head', 'update: update <port> <image.bin>'); continue
                threading.Thread(target=update, args=(w[1], w[2]), daemon=True).start(); continue
            if w[0] != 'wifi': say('head', "commands: wifi [seconds] [port], update <port> <image.bin>"); continue
            try: secs = max(0, min(3600, int(w[1]))) if len(w) > 1 else 600
            except ValueError: say('head', 'wifi: seconds as a number'); continue
            to = [p for p in list(senders) if len(w) < 3 or p == w[2]]
            if not to: say('head', 'wifi: no such port'); continue
            for p in to:
                try: senders[p]('@3B W %d' % secs); say(p, 'Wi-Fi asked for %d s' % secs)
                except Exception as e: say(p, 'wifi: not sent (%s)' % e)
except (OSError, ValueError): pass
while True: time.sleep(3600)
