// What searches, by the options, bbsearch.conf and the cards of the machine (none, one that does not open, a good one):
// a bbsearch.conf of 0.3.4's bbsearch-cpu goes on working, a start with options ends where no card is usable and says how
// to use the processor, --list's exit code. No pool: the server is a closed port, so nothing is leased. The cards are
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-conf-')), exe = path.join(dir, 'bbsearch');
  fs.copyFileSync(BIN, exe); fs.chmodSync(exe, 0o755);
  if (conf != null) fs.writeFileSync(path.join(dir, 'bbsearch.conf'), conf);
  if (state) fs.writeFileSync(path.join(dir, 'bbsearch-state.json'), JSON.stringify(state));
  return new Promise((res) => {
    const p = spawn(exe, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { HOME: dir, BB_TEST_CARD: card, BB_TEST_SERVER: SERVER }) });
    let log = '', searching = false;
    const on = (d) => { log += d; if (!searching && /no piece:/.test(log)) { searching = true; p.kill('SIGKILL'); } };
    p.stdout.on('data', on); p.stderr.on('data', on);
    const t = setTimeout(() => p.kill('SIGKILL'), 60000);
    p.on('exit', (code) => { clearTimeout(t); fs.rmSync(dir, { recursive: true, force: true }); res({ code, log, searching, cpu: /CPU: self-test passed/.test(log), gpu: /GPU \d+: self-test passed/.test(log) }); });
  });
}
(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make test-linux (on a Mac test-mac) first'); process.exit(2); }
  const conf = 'addr = ' + ADDR + '\npower = 100\n', opts = ['--addr', ADDR, '--server', SERVER];
  const good = (await run('', ['--list'])).code === 0;
  const hint = /To search on the processor: --cpu/;
  const T = [
    ['no card, a bbsearch-cpu conf without threads: the processor', 'none', [], conf, (r) => r.searching && r.cpu && !r.gpu && /the processor searches instead/.test(r.log)],
    ['no card, a bbsearch-cpu conf with threads: the processor, that many', 'none', [], conf + 'threads = 2\n', (r) => r.searching && r.cpu && /CPU: .*, 2 threads,/.test(r.log) && /sets threads/.test(r.log)],
    ['a card that does not open, conf: the processor', 'fails', [], conf, (r) => r.searching && r.cpu && !r.gpu],
    ['no card, cpu = no: ends, exit 1', 'none', [], conf + 'cpu = no\n', (r) => r.code === 1 && !r.cpu],
    ['no card, gpus set in conf: ends, exit 1', 'none', [], conf + 'gpus = 0\n', (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['no card, options: ends, exit 1, says --cpu', 'none', opts, null, (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['a card that does not open, options: ends, exit 1, says --cpu', 'fails', opts, null, (r) => r.code === 1 && !r.cpu && hint.test(r.log)],
    ['no card, --cpu --gpu: the processor goes on', 'none', ['--cpu', '--gpu'].concat(opts), null, (r) => r.searching && r.cpu],
    ['--list without a card: exit 1, the processor shown', 'none', ['--list'], null, (r) => r.code === 1 && /^CPU: /m.test(r.log)],
    ['--cpu --list without a card: exit 0', 'none', ['--cpu', '--list'], null, (r) => r.code === 0],
    ['--selftest without a card: exit 1, says --cpu', 'none', ['--selftest'], null, (r) => r.code === 1 && hint.test(r.log)],
    ['the first line is the version, with the settings file', 'none', [], conf + 'threads = 2\n', (r) => /^\S+ +bbsearch \d+\.\d+\.\d+, settings from /.test(r.log)],
  ];
  if (good) T.push(
    ['a card, conf: the card only', '', [], conf, (r) => r.searching && r.gpu && !r.cpu && !/searched here before/.test(r.log)],
    ['a card, a conf shared with bbsearch-cpu (threads): both', '', [], conf + 'threads = 2\n', (r) => r.searching && r.gpu && r.cpu],
    ['a card, threads and cpu = no: the card only', '', [], conf + 'threads = 2\ncpu = no\n', (r) => r.searching && r.gpu && !r.cpu],
    ['a card, the processor searched here before: said', '', [], conf, (r) => r.gpu && !r.cpu && /searched here before/.test(r.log), { who: { 'cpu:X@0000:00:00': 'a'.repeat(32) } }],
    ['a card, options: the card only', '', opts, null, (r) => r.searching && r.gpu && !r.cpu]);
  else console.log('  (no usable card here: its cases skipped)');
  // four at a time
  const q = T.slice(), out = [];
  await Promise.all([0, 1, 2, 3].map(async () => { while (q.length) { const t = q.shift(); out[T.indexOf(t)] = await run(t[1], t[2], t[3], t[5]); } }));
  T.forEach((t, i) => ok(t[4](out[i]), t[0], out[i].code + '\n' + out[i].log));
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
