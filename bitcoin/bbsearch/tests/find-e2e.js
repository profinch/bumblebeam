// A find of bbsearch end to end, on a real card, against the puzzle site's local stack (#20 in pieces of 2^14): the key
// kept only sealed (the .bbfind, the site's own format) and never in the output or a file; sent at once; with the pool
// down for finds, killed and sent from the file at the next start; a .txt left by bbsearch 0.3.2 sealed and sent.
// Needs a CUDA card (or a Mac) and the test build: make test-linux (or BIN=path). Run: node tests/find-e2e.js
'use strict';
const path = require('path');
const T = path.join(__dirname, '..', '..', 'puzzle', 'tests') + '/';
const { stack, TRANSPORT_PUB } = require(T + 'stack.js');
const { FINDER, KEY, wif } = require(T + 'engine.js');
const SEAL = require(T + '../web/engine/seal.js');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), http = require('http'), crypto = require('crypto');
const BIN = process.env.BIN || path.join(__dirname, '..', process.platform === 'darwin' ? 'bbsearch-mac-test' : 'bbsearch-test');
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x).slice(0, 400))); };
const keyForms = () => { const h = KEY.toString(16); return [h, h.padStart(64, '0'), wif(KEY)]; };
// the short hex form as a token of its own (#20's key, 5 digits, turns up inside hashes by chance)
const noKey = (txt, name) => { const t = txt.toLowerCase(), hit = keyForms().filter((f, i) => i ? txt.includes(f) || t.includes(f.toLowerCase()) : new RegExp('(^|[^0-9a-f])(0x)?0*' + f + '($|[^0-9a-f])').test(t)); ok(!hit.length, name + ': no form of the key (hex, 64 hex, WIF)', hit); };
function run(server, out, until, ms) {
  return new Promise((res) => {
    const p = spawn(BIN, ['--addr', FINDER, '--server', server, '--transport-pub', TRANSPORT_PUB, '--out', out, '--grid', '4'], { env: Object.assign({}, process.env, { HOME: out }) });
    let log = '';
    const end = setTimeout(() => p.kill('SIGKILL'), ms);
    const on = (d) => { log += d; if (until && until(log)) { clearTimeout(end); p.kill('SIGKILL'); } };
    p.stdout.on('data', on); p.stderr.on('data', on);
    p.on('exit', (code) => { clearTimeout(end); res({ code, log }); });
  });
}
// a proxy that answers /api/pool/found 503 (the pool down for finds), the rest passed on
function proxy(port) {
  return new Promise((r) => {
    const s = http.createServer((q, w) => {
      if (q.url.startsWith('/api/pool/found')) { q.resume(); w.writeHead(503, { 'content-type': 'text/html' }); return w.end('<h1>down</h1>'); }
      const u = http.request({ host: '127.0.0.1', port, path: q.url, method: q.method, headers: q.headers }, (a) => { w.writeHead(a.statusCode, a.headers); a.pipe(w); });
      q.pipe(u);
    });
    s.listen(0, '127.0.0.1', () => r(s));
  });
}
const files = (d) => fs.readdirSync(d).filter((n) => n.startsWith('bbsearch-FOUND-'));
const allText = (d) => fs.readdirSync(d).map((n) => { try { return fs.readFileSync(path.join(d, n), 'utf8'); } catch (_) { return ''; } }).join('\n');
async function check(base, f) {
  const r = await fetch(base + '/api/pool/found/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.check.sealed) });
  return r.json();
}

(async () => {
  // the oldest bbsearch taken set: this build must be at it or past it
  const env = { POOL_CHUNK_BITS: '14', POOL_BBSEARCH_MIN: '0.3.3' };
  console.log('1. a find, sent at once');
  {
    const st = await stack(env), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-e2e-'));
    const r = await run(st.base, out, (l) => /Follow it on/.test(l), 240000);
    console.log(r.log.split('\n').filter((l) => /FOUND|sealed|Kept|Safe|pool has|answer|Sending/.test(l)).join('\n'));
    noKey(r.log, 'the output');
    const fl = files(out);
    ok(fl.length === 2 && fl.some((n) => n.endsWith('.bbfind')) && fl.some((n) => n.endsWith('.bbfind.answer.json')) && !fl.some((n) => n.endsWith('.txt')), 'only the .bbfind and its answer note', fl);
    noKey(allText(out), 'the files in --out');
    const f = JSON.parse(fs.readFileSync(path.join(out, fl.find((n) => n.endsWith('.bbfind'))), 'utf8'));
    ok(f.v === 2 && f.path === '/api/pool/found' && f.sealed.seal === 1 && typeof f.sealed.epk === 'string' && /^[0-9a-f]{64}$/.test(f.commitment) && f.check.path === '/api/pool/found/check' && f.lease && f.payout === FINDER && f.puzzle === 20 && f.source === 'pool', 'the .bbfind is the site\'s v2 format', Object.keys(f));
    ok(!('salt' in f) && !('key' in f), 'no salt, no key in the clear');
    const priv = await SEAL.importPrivate('55'.repeat(32), TRANSPORT_PUB), body = (await SEAL.open(priv, f.path, f.sealed)).body;
    ok(BigInt(body.key) === KEY && body.lease === f.lease && body.commitment === f.commitment && body.payout === FINDER, 'the server opens the find: the key, its lease and commitment');
    const ck = await check(st.base, f);
    ok(ck.recorded === true && ck.commitment === f.commitment, 'found/check with the file\'s sealed check: recorded', ck);
    // the file as /send posts it: the same find again
    const again = await fetch(st.base + f.path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.sealed) });
    const aj = await again.json();
    ok(again.status === 200 && aj.seal === 1, 'the file\'s sealed body posted as /send does: the server\'s sealed 200', again.status);
    // a restart: nothing to send
    const r2 = await run(st.base, out, (l) => /Searching for payout address/.test(l), 120000);
    ok(!/has not answered yet/.test(r2.log), 'a restart sends nothing again (answered)');
    await st.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
  console.log('2. the pool down for finds: kept sealed, the program killed, the next start sends the file');
  {
    const st = await stack(env), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-e2e-'));
    const px = await proxy(st.apiPort);
    const r = await run('http://127.0.0.1:' + px.address().port, out, (l) => /did not get through/.test(l), 240000);
    console.log(r.log.split('\n').filter((l) => /FOUND|Kept|did not get/.test(l)).join('\n'));
    noKey(r.log, 'the output');
    let fl = files(out);
    ok(fl.length === 1 && fl[0].endsWith('.bbfind'), 'killed while sending: the .bbfind alone', fl);
    const f = JSON.parse(fs.readFileSync(path.join(out, fl[0]), 'utf8'));
    ok((await check(st.base, f)).recorded === false, 'the server has no find yet');
    px.close();
    const r2 = await run(st.base, out, (l) => /Follow it on/.test(l), 120000);
    console.log(r2.log.split('\n').filter((l) => /answered yet|pool has|answer|Follow/.test(l)).join('\n'));
    noKey(r2.log, 'the restart\'s output');
    fl = files(out);
    ok(fl.some((n) => n.endsWith('.bbfind.answer.json')), 'the restart: the find sent from the file, the answer noted', fl);
    const note = JSON.parse(fs.readFileSync(path.join(out, fl.find((n) => n.endsWith('.answer.json'))), 'utf8'));
    ok(note.taken && note.find && note.find.recorded && note.commitment === f.commitment, 'the note holds found/check\'s state', note);
    ok((await check(st.base, f)).recorded === true, 'the server has the find');
    noKey(allText(out), 'the files in --out');
    await st.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
  console.log('3. a .txt left by bbsearch 0.3.2 (the key in the clear): sealed in memory and sent');
  {
    const st = await stack(env), out = fs.mkdtempSync(path.join(os.tmpdir(), 'bbs-e2e-'));
    const L = await (await fetch(st.base + '/api/pool/lease', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ addr: FINDER, slots: 65536, who: 'legacy' }) })).json();
    const salt = crypto.randomBytes(32), kb = Buffer.from(KEY.toString(16).padStart(64, '0'), 'hex');
    const c = crypto.createHash('sha256').update(Buffer.concat([kb, Buffer.from(FINDER), salt])).digest('hex');
    const name = 'bbsearch-FOUND-puzzle20-1700000000-gpu0.txt';
    fs.writeFileSync(path.join(out, name), 'BumbleBeam puzzle pool: the key of puzzle #20\n\naddress     x\nkey (hex)   0x' + KEY.toString(16).padStart(64, '0') + '\nkey (WIF)   ' + wif(KEY) + '\n\nlease       ' + L.lease + '\npayout      ' + FINDER + '\nsalt        ' + salt.toString('hex') + '\ncommitment  ' + c + '   (sha256 of key | payout | salt)\n', { mode: 0o600 });
    const r = await run(st.base, out, (l) => /delete that file/.test(l), 120000);
    console.log(r.log.split('\n').filter((l) => /answered yet|pool has|older bbsearch|Follow/.test(l)).join('\n'));
    noKey(r.log, 'the output');
    ok(fs.existsSync(path.join(out, name + '.answer.json')), 'answered: noted as 0.3.2 did (<file>.txt.answer.json)');
    await st.stop();
    fs.rmSync(out, { recursive: true, force: true });
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
