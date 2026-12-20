# A head on a computer (firmware/main/link.h): boards in puzzle mode on its serial ports reach the puzzle pool through it,
# with or without Wi-Fi of their own. Each port: a hello every 10 s, the board's POSTs to /api/pool/... carried to the
# pool and answered, its log printed (or only the head's lines with --quiet).
#   python head.py COM6 [COM7 ...] [--url https://puzzle.bumblebeam.org] [--quiet]
# A board on "Pool through: head, radio off" (pzlink 2) turns its Wi-Fi off behind the head. Type 'wifi [seconds] [port]'
# (default 600 s, all ports) and Enter: its Wi-Fi comes on for that long, for its page and its updates; 'wifi 0' ends it.
# Needs pyserial. A port is opened with DTR and RTS low, so a devkit is not reset by it.
import sys, time, threading, json, re, urllib.request, urllib.error, serial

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
            if kind == 'I': say(port, 'board: ' + rest)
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

for p in ports: threading.Thread(target=serve, args=(p,), daemon=True).start()
say('head', 'serving %s for %s' % (', '.join(ports), URL))
# commands from the keyboard only: run in the background (nohup, &) the head just serves
try:
    if sys.stdin and sys.stdin.isatty():
        for cmd in sys.stdin:
            w = cmd.split()
            if not w: continue
            if w[0] != 'wifi': say('head', "commands: wifi [seconds] [port]"); continue
            try: secs = max(0, min(3600, int(w[1]))) if len(w) > 1 else 600
            except ValueError: say('head', 'wifi: seconds as a number'); continue
            to = [p for p in list(senders) if len(w) < 3 or p == w[2]]
            if not to: say('head', 'wifi: no such port'); continue
            for p in to:
                try: senders[p]('@3B W %d' % secs); say(p, 'Wi-Fi asked for %d s' % secs)
                except Exception as e: say(p, 'wifi: not sent (%s)' % e)
except (OSError, ValueError): pass
while True: time.sleep(3600)
