// What bbsearch shows on a terminal, against the puzzle site's local stack, on the processor of a test build in a
// pseudo-terminal (term-e2e.py keeps its screen): the short start, one live line redrawn in place, credits and the power
// as lines above it, one line for Ctrl-C, no trace of the live line at the end; a narrow and a resized window; a card too
// with CARD=1 (several live lines). Without a terminal: the log's lines, and no escape. ~40 s, Linux and Mac (python3).
// Needs a test build: make test-linux-nogpu or test-linux, on a Mac test-mac (or BIN=path). Run: node tests/term-e2e.js
'use strict';
const path = require('path'), fs = require('fs'), os = require('os');
const { spawn } = require('child_process');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const CARD = !!process.env.CARD;
const names = process.platform === 'darwin' ? ['bbsearch-mac-test'] : CARD ? ['bbsearch-test'] : ['bbsearch-nogpu-test', 'bbsearch-test'];
const BIN = process.env.BIN || names.map((n) => path.join(__dirname, '..', n)).find((p, i, a) => fs.existsSync(p) || i === a.length - 1);
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : '\n' + (Array.isArray(x) ? x.join('\n') : JSON.stringify(x)))); };
const show = (l) => console.log(l.map((x) => '    | ' + x).join('\n'));

function run(st, { cols = 110, rows = 30, acts, args = ['--cpu', '--threads', '2'] }) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-term-'));
  const a = args.concat(['--addr', FINDER, '--server', st.base, '--transport-pub', TRANSPORT_PUB, '--out', out]);
  const p = acts ? spawn('python3', [path.join(__dirname, 'term-e2e.py'), cols, rows, acts, BIN].concat(a)) : spawn(BIN, a);
  let s = '', e = '';
  p.stdout.on('data', (d) => { s += d; });
  p.stderr.on('data', (d) => { e += d; });
  if (!acts) setTimeout(() => p.kill('SIGINT'), 34000);
  return new Promise((r) => p.on('close', (code) => { fs.rmSync(out, { recursive: true, force: true }); if (!acts) return r({ code, log: s }); try { r(JSON.parse(s)); } catch (_) { r({ snaps: [[], []], end: [s, e], code: -1 }); } }));
}
const LIVE = /\[[#-]{10,20}\] +\d+%|waiting for a piece/;
const live = (l) => l.filter((x) => LIVE.test(x));

(async () => {
  // pieces of ~5 s and of ~0.3 s on two threads of a processor
  const [big, small, large] = await Promise.all(['27', '22', '31'].map((b) => stack({ POOL_CHUNK_BITS: b, POOL_TEST_PUZZLE: '50', POOL_LEASES_PER_MINUTE: '100000' })));
  const [one, twice, narrow, resized, card, log, both] = await Promise.all([
    run(big, { acts: '9:snap,9.1:3,11:snap,12:^C' }),
    run(big, { acts: '8:^C,8.6:^C' }),
    run(small, { cols: 50, acts: '9:snap,10:^C' }),
    run(small, { acts: '8:cols60,12:cols110,13:stop,16:snap,17:^C' }),
    CARD ? run(large, { args: ['--gpus', '0'], acts: '12:snap,13:^C' }) : null,
    run(small, {}),
    CARD ? run(small, { args: ['--cpu', '--gpu', '--threads', '2'], acts: '0.6:snap,0.9:snap,1.2:snap,1.6:snap,12:snap,13:^C' + Array.from({ length: 20 }, (_, i) => ',' + (13.1 + i / 5).toFixed(1) + ':snap').join('') }) : null,
  ]);
  console.log('1) a terminal');
  if (one.snaps.length < 2 || !one.snaps[1]) { console.log(JSON.stringify(one).slice(0, 2000)); process.exit(1); }
  show(one.snaps[1]); console.log('    end:'); show(one.end);
  ok(one.snaps[0].some((l) => /^bbsearch \S+$/.test(l)) && ['Puzzle', 'Prize', 'Payout', 'Files', 'Keys'].every((k) => one.snaps[0].some((l) => l.startsWith(k + ' '))), 'the short start', one.snaps[0]);
  ok(one.snaps.every((s) => live(s).length === 1 && LIVE.test(s[s.length - 1])), 'one live line, the last');
  ok(one.snaps[1].some((l) => /^[\d:]{8}  Power 50%\.$/.test(l)) && /power 50%$/.test(one.snaps[1][one.snaps[1].length - 1]), 'key 3: the power said, and in the live line');
  ok(one.end.filter((l) => /Ctrl-C again/.test(l)).length === 1 && /Stopping: finishing \d+ pieces?, .* left\. Ctrl-C again/.test(one.end.join('\n')), 'Ctrl-C: one line, with the time left');
  ok(one.code === 0 && live(one.end).length === 0 && !/Sending/.test(one.end.join('\n')) && /Done: [1-9]\d* pieces? credited \(.* keys\) in \d+:\d\d\.$/.test(one.end.filter(Boolean).pop()), 'the end: the live line gone, what was done');
  ok([one, twice, narrow, resized].every((r) => r.hidden === false), 'the cursor is back at every end');
  console.log('2) Ctrl-C twice');
  ok(twice.code === 130 && live(twice.end).length === 0 && twice.end.filter((l) => /Quitting now/.test(l)).length === 1 && /given back/.test(twice.end.join('\n')), 'said once, what went back, the live line gone', twice.end);
  console.log('3) a narrow window, a resized one, a stopped program');
  ok(live(narrow.snaps[0]).length === 1 && narrow.snaps[0].every((l) => l.length <= 50) && live(narrow.end).length === 0, 'the live line cut to 50 columns', narrow.snaps[0]);
  ok(live(resized.snaps[0]).length <= 3 && LIVE.test(resized.snaps[0][resized.snaps[0].length - 1]) && resized.code === 0, 'goes on after them', resized.snaps[0]);
  ok(resized.snaps[0].some((l) => /  \+\d+ pieces? credited, total \d+ \(/.test(l)), 'credits as a line', resized.snaps[0]);
  console.log('4) a log');
  ok(log.code === 0 && !log.log.includes('\x1b') && !log.log.includes('\r') && /CPU: self-test passed/.test(log.log) && /keys\/s, pack \d+%, \d+ pieces credited \(.* keys\)/.test(log.log), 'a log: its lines, the progress in them, no escapes', log.log.split('\n'));
  if (both) {
    console.log('5) a card and the processor');
    const s = both.snaps[4], all = both.snaps.flat();
    show(s);
    const at = (l, w) => l.indexOf(w), top = s.find((l) => /^Device /.test(l)) || '', test = all.filter((l) => /, testing\.\.\.$/.test(l)), done = all.filter((l) => /^(GPU 0|CPU) .* done$/.test(l)), rate = s.find((l) => /^GPU 0 .*\/s /.test(l)) || '';
    ok(test.length > 0 && test.every((l) => /^GPU/.test(l) ? at(l, 'RTX') === at(top, 'Model') || !/RTX/.test(l) : at(l, 'AMD') === at(top, 'Model') || !/AMD/.test(l)), 'a device being tested: its name under Model', test);
    ok(done.every((l) => l.length === at(rate, '/s') + 2), 'done: under the speeds (' + done.length + ' seen)', done.concat(rate));
    ok(/^GPU 0 +[0-9a-f:.]*0 /.test(s[s.length - 3]) && /^CPU /.test(s[s.length - 2]) && /^Total /.test(s[s.length - 1]) && live(s).length === 2, 'a live line each, and the total');
    ok(s.some((l) => /^Device +PCI +Model/.test(l)) && s.some((l) => /^GPU 0 .* OK +OK$/.test(l)) && s.some((l) => /^CPU .* threads .* OK +OK$/.test(l)), 'the table');
    ok(both.code === 0 && live(both.end).length === 0, 'all gone at the end', both.end);
  }
  if (card) {
    console.log('6) a card alone');
    const s = card.snaps[0];
    show(s);
    ok(s.some((l) => /^ {10}PCI .* SMs \| compute .* display$/.test(l)) && s.some((l) => /^ {10}self-test OK \(\d+ planted keys found\) \| BPRX OK$/.test(l)), 'what it is and its tests under its name');
    ok(/\| +\d+ C(, slowed by heat)?  \d+ W +\|/.test(s[s.length - 1]), 'its temperature and power (NVIDIA)');
  }
  await Promise.all([big.stop(), small.stop(), large.stop()]);
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
