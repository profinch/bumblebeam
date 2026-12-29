# runs a program in a pseudo-terminal, keeps the screen as a terminal would (lines scrolled off included) and presses keys.
# Used by term-e2e.js: term-e2e.py COLS ROWS ACTIONS PROGRAM ARGS...; ACTIONS: "SECONDS:WHAT,...", WHAT: snap, a character
# to type, ^C, colsN (the window's width), stop (SIGTSTP + SIGCONT). Prints JSON: the snapshots, the last screen, the exit code
import fcntl, json, os, pty, re, select, signal, struct, sys, termios, time

cols, rows = int(sys.argv[1]), int(sys.argv[2])
acts = [(float(a.split(':', 1)[0]), a.split(':', 1)[1]) for a in sys.argv[3].split(',') if a]


class Screen:
    def __init__(self):
        self.lines, self.r, self.c, self.hidden = [''], 0, 0, False

    def put(self, ch):
        if self.c == cols:
            self.newline()
            self.c = 0
        s = self.lines[self.r].ljust(self.c)
        self.lines[self.r] = s[:self.c] + ch + s[self.c + 1:]
        self.c += 1

    def newline(self):
        self.r += 1
        if self.r == len(self.lines):
            self.lines.append('')

    def feed(self, t):
        for m in re.finditer(r'\x1b\[(\??\d*)([A-Za-z])|\r|\n|[^\x1b]', t):
            x = m.group(0)
            if x == '\r': self.c = 0
            elif x == '\n': self.newline()
            elif x[0] != '\x1b': self.put(x)
            elif m.group(2) == 'm': pass
            elif m.group(2) == 'K': self.lines[self.r] = self.lines[self.r][:self.c]
            elif m.group(1) == '?25': self.hidden = m.group(2) == 'l'
            elif m.group(2) == 'A': self.r = max(0, self.r - int(m.group(1) or 1))
            elif m.group(2) == 'J':
                self.lines[self.r] = self.lines[self.r][:self.c]
                del self.lines[self.r + 1:]
            else: raise SystemExit('unknown escape ' + repr(x))


pid, fd = pty.fork()
if pid == 0:
    os.environ['TERM'] = 'xterm'
    os.execv(sys.argv[4], sys.argv[4:])
size = lambda: fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
size()
scr, snaps, t0, raw = Screen(), [], time.time(), 0
while True:
    while acts and time.time() - t0 >= acts[0][0]:
        a = acts.pop(0)[1]
        if a == 'snap': snaps.append(list(scr.lines))
        elif a == '^C': os.write(fd, b'\x03')
        elif a.startswith('cols'): cols = int(a[4:]); size()
        elif a == 'stop': os.kill(pid, signal.SIGSTOP); time.sleep(0.5); os.kill(pid, signal.SIGCONT)
        else: os.write(fd, a.encode())
    if not select.select([fd], [], [], 0.05)[0]:
        if time.time() - t0 > 120: os.kill(pid, signal.SIGKILL)
        continue
    try: b = os.read(fd, 65536)
    except OSError: break
    if not b: break
    raw += len(b)
    scr.feed(b.decode('utf-8', 'replace'))
st = os.waitpid(pid, 0)[1]
print(json.dumps({'snaps': snaps, 'end': scr.lines, 'hidden': scr.hidden, 'bytes': raw, 'code': os.WEXITSTATUS(st) if os.WIFEXITED(st) else -os.WTERMSIG(st)}))
