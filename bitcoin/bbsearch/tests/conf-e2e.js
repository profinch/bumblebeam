// What searches, by the options, bbsearch.conf and the cards of the machine (none, one that does not open, a good one):
// a bbsearch.conf of 0.3.4's bbsearch-cpu goes on working, a start for the cards ends where none is usable and says how
// to use the processor, a build without cards (BIN of linux-nogpu's test build), --list's exit code. No pool: the server is a closed port, so nothing is leased. The cards are
// hidden or failed by the test build (BB_TEST_CARD=none, fails); the cases with a good card are skipped without one.
// Needs a test build: make test-linux, on a Mac make test-mac (or BIN=path). Run: node tests/conf-e2e.js
'use strict';
const path = require('path'), fs = require('fs'), os = require('os'), { spawn } = require('child_process');
const BIN = process.env.BIN || path.join(__dirname, '..', process.platform === 'darwin' ? 'bbsearch-mac-test' : 'bbsearch-test');
const ADDR = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', SERVER = 'http://127.0.0.1:9';
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c ? '' : '\n' + x)); };

// a run in a folder of its own, ended once it searches (or by itself)
function run(card, args, conf, state) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-conf-')), exe = path.join(dir, process.platform === 'win32' ? 'bbsearch.exe' : 'bbsearch');
  fs.copyFileSync(BIN, exe); fs.chmodSync(exe, 0o755);
  if (conf != null) fs.writeFileSync(path.join(dir, 'bbsearch.conf'), conf);
  if (state) fs.writeFileSync(path.join(dir, 'bbsearch-state.json'), JSON.stringify(state));
  return new Promise((res) => {
    const p = spawn(exe, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { HOME: dir, BB_TEST_CARD: card, BB_TEST_SERVER: SERVER }) });
    let log = '', searching = false;
    const on = (d) => { log += d; if (!searching && /no piece:/.test(log)) { searching = true; p.kill('SIGKILL'); } };
    p.stdout.on('data', on); p.stderr.on('data', on);
    const t = setTimeout(() => p.kill('SIGKILL'), 60000);
    p.on('close', (code) => { clearTimeout(t); fs.rmSync(dir, { recursive: true, force: true }); res({ code, log, searching, cpu: /CPU: self-test passed/.test(log), gpu: /GPU \d+: self-test passed/.test(log) }); });
  });
}
(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux (on a Mac test-mac) first'); process.exit(2); }
  const conf = 'addr = ' + ADDR + '\npower = 100\n', opts = ['--addr', ADDR, '--server', SERVER];
  const list = await run('', ['--list']), NOGPU = /^CPU: (?!.*\(with --cpu)/m.test(list.log), good = !NOGPU && list.code === 0;
  const CPU = { who: { 'cpu:X@0000:00:00': 'a'.repeat(32) } }, CARD = { who: { 'X@0000:00:00': 'b'.repeat(32) } }, BOTH = { who: Object.assign({}, CPU.who, CARD.who) };
  const hint = /To search on the processor: --cpu/;
  const T = [
    ['no card, only the processor searched here before: the processor', 'none', [], conf, (r) => r.searching && r.cpu && !r.gpu && /goes on alone/.test(r.log), CPU],
    ['the same with threads and gpus lines', 'none', [], conf + 'threads = 2\ngpus = 0\n', (r) => r.searching && r.cpu && /CPU: .*, 2 threads,/.test(r.log), CPU],
    ['no card, a conf with threads: the processor, that many', 'none', [], conf + 'threads = 2\n', (r) => r.searching && r.cpu && /CPU: .*, 2 threads,/.test(r.log) && /sets threads/.test(r.log)],
    ['no card, the cards searched here before: ends, exit 1, says cpu = yes', 'none', [], conf, (r) => r.code === 1 && !r.cpu && /cpu = yes in bbsearch.conf/.test(r.log), CARD],
    ['a card that does not open, the cards searched here before: ends, exit 1', 'fails', [], conf, (r) => r.code === 1 && !r.cpu, CARD],
    ['no card, cpu = no: ends, exit 1', 'none', [], conf + 'cpu = no\n', (r) => r.code === 1 && !r.cpu, CPU],
    ['no card, only the processor searched here before, gpus = all: the processor', 'none', [], conf + 'gpus = all\n', (r) => r.searching && r.cpu && /goes on alone/.test(r.log), CPU],
    ['no card, gpus set in conf: ends, exit 1', 'none', [], conf + 'gpus = 0\n', (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['gpu = no: the processor only', '', [], conf + 'gpu = no\n', (r) => r.searching && r.cpu && !r.gpu],
    ['gpu = no and threads: the processor only', '', [], conf + 'gpu = no\nthreads = 2\n', (r) => r.searching && r.cpu && !r.gpu && /, 2 threads,/.test(r.log)],
    ['gpu = no and cpu = no: refused, exit 2', '', [], conf + 'gpu = no\ncpu = no\n', (r) => r.code === 2 && /nothing to search with/.test(r.log)],
    ['remarks after the values (0.3.4\'s lines uncommented)', 'none', [], conf + 'cpu = yes            (search on the processor)\nthreads = 2         (how many threads)\n', (r) => r.searching && r.cpu && /, 2 threads,/.test(r.log)],
    ['a # remark after a value', 'none', [], conf + 'cpu = yes # mine\n', (r) => r.searching && r.cpu],
    ['a file with a BOM, its first line a comment', 'none', [], '\ufeff# settings\r\n' + conf + 'cpu = yes\r\n', (r) => r.searching && r.cpu],
    ['cpu = maybe: refused, exit 2', '', [], conf + 'cpu = maybe\n', (r) => r.code === 2 && /cpu = yes or no/.test(r.log)],
    ['no card, options: ends, exit 1, says --cpu', 'none', opts, null, (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['a card that does not open, options: ends, exit 1, says --cpu', 'fails', opts, null, (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['no card, --cpu --gpu: the processor goes on', 'none', ['--cpu', '--gpu'].concat(opts), null, (r) => r.searching && r.cpu],
    ['--list without a card: exit 1, the processor shown', 'none', ['--list'], null, (r) => r.code === 1 && /^CPU: /m.test(r.log)],
    ['--cpu --list without a card: exit 0', 'none', ['--cpu', '--list'], null, (r) => r.code === 0],
    ['--selftest without a card: exit 1, says --cpu', 'none', ['--selftest'], null, (r) => r.code === 1 && hint.test(r.log)],
    ['--cpu --gpu --selftest without a card: exit 1', 'none', ['--cpu', '--gpu', '--selftest'], null, (r) => r.code === 1 && r.cpu],
    ['--cpu --selftest without a card: exit 0', 'none', ['--cpu', '--selftest'], null, (r) => r.code === 0 && r.cpu],
    ['the first line is the version, with the settings file', 'none', [], conf + 'threads = 2\n', (r) => /^\S+ +bbsearch \d+\.\d+\.\d+, settings from /.test(r.log)],
  ];
  // a build without cards: what an ARM64 machine runs
  if (NOGPU) T.splice(0, T.length,
    ['no cards in the build, conf: the processor', '', [], conf, (r) => r.searching && r.cpu],
    ['no cards in the build, a gpus line: the processor', '', [], conf + 'gpus = 0\n', (r) => r.searching && r.cpu],
    ['no cards in the build, gpus = all: the processor', '', [], conf + 'gpus = all\n', (r) => r.searching && r.cpu],
    ['no cards in the build, gpu = yes: the processor', '', [], conf + 'gpu = yes\n', (r) => r.searching && r.cpu],
    ['no cards in the build, --gpu: ends, exit 1, no NVIDIA named', '', ['--gpu'].concat(opts), null, (r) => r.code === 1 && /no cards/.test(r.log) && !/NVIDIA/.test(r.log)],
    ['no cards in the build, gpus and threads lines', '', [], conf + 'gpus = 0\nthreads = 2\n', (r) => r.searching && r.cpu && /, 2 threads,/.test(r.log)],
    ['no cards in the build, cpu = no: refused, exit 2', '', [], conf + 'cpu = no\n', (r) => r.code === 2 && /processor only/.test(r.log)],
    ['no cards in the build, options: the processor', '', opts, null, (r) => r.searching && r.cpu],
    ['no cards in the build, --list: exit 0', '', ['--list'], null, (r) => r.code === 0]);
  else if (good) T.push(
    ['a card, conf: the card only', '', [], conf, (r) => r.searching && r.gpu && !r.cpu && !/searched here before/.test(r.log)],
    ['a card, a conf shared with bbsearch-cpu (threads): both', '', [], conf + 'threads = 2\n', (r) => r.searching && r.gpu && r.cpu],
    ['a card, threads and cpu = no: the card only', '', [], conf + 'threads = 2\ncpu = no\n', (r) => r.searching && r.gpu && !r.cpu],
    ['a card, both searched here before: the card only, said', '', [], conf, (r) => r.gpu && !r.cpu && /searched here before/.test(r.log), BOTH],
    ['a card, only the processor searched here before: the processor only', '', [], conf, (r) => r.searching && r.cpu && !r.gpu && /goes on alone/.test(r.log), CPU],
    ['a card, cpu = yes: the processor only, the card named', '', [], conf + 'cpu = yes\n', (r) => r.searching && r.cpu && !r.gpu && /a card here too/.test(r.log)],
    ['a card, cpu = yes and gpu = no: not named', '', [], conf + 'cpu = yes\ngpu = no\n', (r) => r.searching && r.cpu && !r.gpu && !/a card here too/.test(r.log)],
    ['a card, cpu = yes and gpu = yes: both', '', [], conf + 'cpu = yes\ngpu = yes\n', (r) => r.searching && r.cpu && r.gpu],
    ['a card, options: the card only', '', opts, null, (r) => r.searching && r.gpu && !r.cpu]);
  else console.log('  (no usable card here: its cases skipped)');
  // four at a time
  const q = T.slice(), out = [];
  // four at a time; one on a Mac, where the system refuses the GPU to several at once ("Impacting Interactivity")
  await Promise.all((process.platform === 'darwin' ? [0] : [0, 1, 2, 3]).map(async () => { while (q.length) { const t = q.shift(); out[T.indexOf(t)] = await run(t[1], t[2], t[3], t[5]); } }));
  T.forEach((t, i) => ok(t[4](out[i]), t[0], out[i].code + '\n' + out[i].log));
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
