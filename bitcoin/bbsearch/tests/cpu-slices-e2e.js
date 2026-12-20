// bbsearch-cpu against the puzzle site's local stack: it takes slices (and, when it proves it is fast, whole pieces),
// searches them to the end, and the pool credits its payout address. No GPU: the processor build only. Pieces of 2^20
// keys (slices of 2^11), puzzle #30 (so pieces are sliceable), POOL_SLICES on. Needs the CPU test build:
// make test-cpu-linux, on a Mac make test-cpu-mac (or BIN=path). Run: node tests/cpu-slices-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER } = require(T + 'engine.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os');
const MAC = process.platform === 'darwin';
const BIN = process.env.BIN || path.join(__dirname, '..', MAC ? 'bbsearch-cpu-mac-test' : 'bbsearch-cpu-test');
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 300))); };

function run(server, out, until, ms, env) {
  return new Promise((res) => {
    const p = spawn(BIN, ['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out],
      { env: Object.assign({}, process.env, { HOME: out }, env || {}) });
    let log = '';
    const end = setTimeout(() => p.kill('SIGKILL'), ms);
    const on = (d) => { log += d; if (until && until(log)) { clearTimeout(end); setTimeout(() => p.kill('SIGINT'), 200); } };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', (code) => { clearTimeout(end); res({ code, log }); });
  });
}
const get = async (base, p) => (await fetch(base + p)).json();

(async () => {
  if (!fs.existsSync(BIN)) { console.log('no ' + BIN + ': make ' + (MAC ? 'test-cpu-mac' : 'test-cpu-linux') + ' first'); process.exit(2); }
  const env = { POOL_CHUNK_BITS: '20', POOL_TEST_PUZZLE: '30', POOL_SLICES: '1', POOL_SLICES_PER_MINUTE: '100000', POOL_SLICES_PER_MINUTE_CAP: '100000', POOL_LEASES_PER_MINUTE: '100000' };
  const st = await stack(env);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-cpu-'));
  console.log('running bbsearch-cpu for a few seconds against the local pool...');
  // stop once the pool has credited some keys, or after 40 s
  let done = 0;
  const r = await run(st.base, out, (l) => { done++; return /credited|piece|slice/i.test(l) && done > 3; }, 40000);
  console.log(r.log.split('\n').filter((l) => /self-test|hashes|field|Searching|Pool:|credited|slice|piece/i.test(l)).slice(0, 12).join('\n'));
  ok(/self-test passed/i.test(r.log), 'the CPU self-test passed (planted keys found exactly)');
  ok(/field, hashes with/i.test(r.log), 'it reported its field and hash code');

  // give the background reports a moment, then read the pool
  await new Promise((r) => setTimeout(r, 1500));
  const pool = await get(st.base, '/api/pool');
  ok(pool.keys_done > 0, 'the pool credited keys', { keys_done: pool.keys_done, slices_done: pool.slices_done });
  ok(pool.slices_done > 0, 'at least one slice was credited', { slices_done: pool.slices_done });
  const top = await get(st.base, '/api/pool/top');
  const me = (top.players || []).find((p) => p.addr === FINDER);
  ok(me && me.keys > 0, 'the payout address is in the top with credited keys', me);

  await st.stop();
  fs.rmSync(out, { recursive: true, force: true });
  console.log(`\n${fail ? 'FAILED' : 'all ok'}: ${pass} ok, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
