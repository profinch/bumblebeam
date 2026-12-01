#!/usr/bin/env python3
# web/index.html (the board's page) and web/display.html (review page for the screens of display boards, never served
# by the firmware) + the exact pool logo -> web/out/; index.html also goes to firmware/main/www/ for the firmware;
# build.py <dir> also copies both there with the favicon.
# The page goes into the firmware gzipped: CSS and HTML comments are dropped and the script is minified with terser
# (when installed: names stay, so inline handlers keep working); the source stays readable.
import gzip, os, re, shutil, subprocess, sys
d = os.path.dirname(os.path.abspath(__file__))
# the logo is the shared one (ui/components/bb.js, <bb-logo>), drawn here by node so the page needs no script for it
_bb = os.path.join(d, '..', '..', '..', 'ui', 'components', 'bb.js')
logo = subprocess.run(['node', '-e', 'global.window={};global.document={readyState:"complete"};require(process.argv[1]);'
                       'process.stdout.write(window.BB.logoSvg(42))', _bb], capture_output=True, text=True, check=True).stdout
if not logo.startswith('<svg'): sys.exit('no logo from ui/components/bb.js')
logocss = open(os.path.join(d, 'logo.css')).read()
def slim(s):
    s = re.sub(r'<!--.*?-->', '', s, flags=re.S)
    # CSS: comments out, no whitespace next to { } ; , > or after a property's colon, other runs to one space
    def css(m):
        c = re.sub(r'/\*.*?\*/', '', m.group(2), flags=re.S)
        c = re.sub(r'\s*([{};,>])\s*', r'\1', c); c = re.sub(r'(--[\w-]+|[a-z-]+):\s+', r'\1:', c); c = re.sub(r'\s+', ' ', c).replace(';}', '}')
        return m.group(1) + c.strip() + m.group(3)
    s = re.sub(r'(<style>)(.*?)(</style>)', css, s, flags=re.S)
    if not shutil.which('terser'): sys.exit('terser is needed: npm i -g terser')
    if True:
        def js(m):
            r = subprocess.run(['terser', '-c', '-m'], input=m.group(2), capture_output=True, text=True)
            if r.returncode or not r.stdout: sys.exit('terser failed (a syntax error in the script?):\n' + r.stderr[:2000])   # never ship a broken page
            return m.group(1) + r.stdout + m.group(3)
        s = re.sub(r'(<script>)(.*?)(</script>)', js, s, flags=re.S)
    return s
o = os.path.join(d, 'out'); os.makedirs(o, exist_ok=True)
www = os.path.join(d, '..', 'firmware', 'main', 'www')
# The shared design tokens (ui/tokens.css at the repository root), Bitcoin's accent: 3BMiner is always data-chain=bitcoin,
# so the chain's values are folded into one :root, and only the variables the page uses (and those they refer to) go in
def ui_tokens(page):
    t = re.sub(r'/\*.*?\*/', '', open(os.path.join(d, '..', '..', '..', 'ui', 'tokens.css')).read(), flags=re.S)
    decl = {}
    for sel, body in re.findall(r'([^{}]+)\{([^{}]*)\}', t):
        if not {x.strip() for x in sel.split(',')} & {':root', ':root[data-chain="bitcoin"]'}: continue   # 'a, b' selectors too
        for k, v in re.findall(r'(--[\w-]+)\s*:\s*([^;]+);', body): decl[k] = re.sub(r'\s+', ' ', v.strip())
    need, todo = set(), set(re.findall(r'var\((--[\w-]+)', page))
    while todo:
        k = todo.pop()
        if k in need or k not in decl: continue
        need.add(k); todo |= set(re.findall(r'var\((--[\w-]+)', decl[k]))
    miss = set(re.findall(r'var\((--[\w-]+)', page)) - set(decl) - set(re.findall(r'(--[\w-]+)\s*:', page))
    if miss: sys.exit('variables the page uses that ui/tokens.css does not have: ' + ', '.join(sorted(miss)))
    return ':root{' + ';'.join(k + ':' + decl[k] for k in sorted(need)) + '}'
# our own mempool explorer, asked before mempool.space: MEMPOOL_API from the environment or web/local.env (gitignored:
# its address stays out of the public repository); without it the pages ask mempool.space only
def mempool():
    v = os.environ.get('MEMPOOL_API', '')
    f = os.path.join(d, 'local.env')
    if not v and os.path.exists(f):
        for line in open(f):
            if line.startswith('MEMPOOL_API='): v = line.split('=', 1)[1].strip()
    if not v: return ''
    if not re.fullmatch(r'https://[A-Za-z0-9.-]+(/[A-Za-z0-9/._-]*)?', v): sys.exit('MEMPOOL_API must be an https:// URL: ' + v)
    return "'" + v.rstrip('/') + "',"
MEMPOOL = mempool()
def page(name, mp):
    s = open(os.path.join(d, name + '.html')).read().replace('{{LOGO}}', logo).replace('{{LOGOCSS}}', logocss)
    s = s.replace('{{UI_TOKENS}}', ui_tokens(s)).replace('{{MEMPOOL}}', mp)
    return slim(s)
for name in ('index', 'display'):
    s = page(name, MEMPOOL)
    open(os.path.join(o, name + '.html'), 'w').write(s)
    print(name + '.html', len(s.encode()), 'gzip', len(gzip.compress(s.encode(), 9)))
# the firmware serves the built page as firmware/main/www/index.html: that file is in the public repository, so it is
# built without our explorer's address (mempool.space only) unless FIRMWARE_MEMPOOL=1 asks for it (a local image)
open(os.path.join(www, 'index.html'), 'w').write(page('index', MEMPOOL if os.environ.get('FIRMWARE_MEMPOOL') == '1' else ''))
if len(sys.argv) > 1:
    out = sys.argv[1]; os.makedirs(out, exist_ok=True)
    for f in ('index.html', 'display.html'): shutil.copy(os.path.join(o, f), out)
    shutil.copy(os.path.join(www, 'favicon.svg'), out)
