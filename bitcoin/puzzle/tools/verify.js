#!/usr/bin/env node
// Is puzzle.bumblebeam.org running the public source? From a copy of this repository, trusting nothing of the site:
// - the release it names (/version.json) and its list of files: every text file of the site at that commit, no more
//   and no less;
// - every listed file fetched from the site (pages as their files, as plain text from /_raw/, which the CDN does not
//   rewrite; each with the release's ?v=, as the pages ask for them, so no copy kept from before answers) and compared
//   with this repository's at that commit, made the way the build makes it (web/release.js: a page gets the release in
//   its ?v= and its pins);
// - every page at the address the browser loads it from (release.js ROUTES): the bytes of the build's page, or for
//   the ones filled with live numbers the same pinned scripts and styles; no other script on any; the
//   Content-Security-Policy that default.conf of that commit sends.
// Exit 0: all match; 1: not.
//   node bitcoin/puzzle/tools/verify.js [site, default https://puzzle.bumblebeam.org]
// The commit must be in this copy (git fetch origin first). Node 22+ (fetch), git, tar.
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const R = require('../web/release.js');

const SITE = (process.argv[2] || 'https://puzzle.bumblebeam.org').replace(/\/$/, '');
const REPO = path.join(__dirname, '..', '..', '..');
const CONF = 'deploy/docker/containers/puzzle-web/default.conf';
const sha = (alg, b) => crypto.createHash(alg).update(b).digest();

// a network error is tried again twice; { status, body, csp }
async function get(p, tries = 3) {
  let r;
  try { r = await fetch(SITE + p, { headers: { 'cache-control': 'no-cache' }, redirect: 'manual' }); } catch (e) {
    if (tries > 1) { await new Promise((ok) => setTimeout(ok, 300)); return get(p, tries - 1); }
    throw new Error(`${p}: ${(e.cause && e.cause.code) || e.message}`);
  }
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()), csp: r.headers.get('content-security-policy') };
}
async function ok200(p) { const r = await get(p); if (r.status !== 200) throw new Error(`${p}: the site answered ${r.status}`); return r.body; }

(async () => {
  const v = JSON.parse(await ok200('/version.json?t=' + Date.now()));
  console.log(`${SITE}: release ${v.version}, commit ${v.commit || 'none'}, built ${v.built || '?'}`);
  try { const a = JSON.parse(await ok200('/api/version')); console.log(`its server says: release ${a.api && a.api.version}, code ${a.api && a.api.code} (its code cannot be checked from outside)`); } catch (e) { console.log('its server: ' + e.message); }
  if (!/^[0-9a-f]{40}$/.test(v.commit || '') || !/^[\w.-]{1,40}$/.test(v.version || '')) { console.log('no commit or release named: nothing to compare'); process.exit(1); }
  try { execFileSync('git', ['cat-file', '-e', v.commit + '^{commit}'], { cwd: REPO, stdio: 'ignore' }); } catch (_) { console.log(`commit ${v.commit} is not in this copy: git fetch origin, then again`); process.exit(1); }

  // the commit's files, read once (git archive), and its list of paths
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-verify-'));
  execFileSync('tar', ['-x', '-C', dir], { input: execFileSync('git', ['archive', v.commit, 'bitcoin/puzzle/web', 'ui', CONF], { cwd: REPO, maxBuffer: 256 << 20 }) });
  const repoPaths = execFileSync('git', ['ls-tree', '-r', '--name-only', v.commit, 'bitcoin/puzzle/web', 'ui'], { cwd: REPO, maxBuffer: 64 << 20 }).toString().split('\n').filter(Boolean);
  const file = (served) => { const f = path.join(dir, R.source(served)); return fs.existsSync(f) ? fs.readFileSync(f) : null; };
  const made = (served) => {
    const b = file(served);
    if (b === null || !/\.html$/.test(served)) return b;
    return Buffer.from(R.stamp(b.toString('utf8'), v.version, (p) => { const x = file(p); return x === null ? null : 'sha384-' + sha('sha384', x).toString('base64'); }), 'utf8');
  };
  const conf = fs.readFileSync(path.join(dir, CONF), 'utf8');
  const bad = [];

  // the list: every text file of the site at the commit, no more and no less, plain paths only
  const all = Object.keys(v.files || {}).sort(), want = R.served(repoPaths);
  const names = all.filter((n) => R.plain(n));
  all.filter((n) => !R.plain(n)).forEach((n) => bad.push(`${JSON.stringify(n)}: not a plain path of the site (not fetched)`));
  want.filter((n) => !all.includes(n)).forEach((n) => bad.push(`${n}: a file of the commit the release does not list`));
  names.filter((n) => !want.includes(n)).forEach((n) => bad.push(`${n}: listed, but no file of the commit`));

  // every listed file
  let i = 0;
  async function worker() {
    while (i < names.length) {
      const n = names[i++];
      try {
        const ours = await ok200((/\.html$/.test(n) ? '/_raw' + n : n) + '?v=' + encodeURIComponent(v.version)), h = sha('sha256', ours).toString('hex');
        const m = made(n);
        if (m === null) continue; // said above
        if (sha('sha256', m).toString('hex') !== h) bad.push(`${n}: differs from the repository's`);
        else if (h !== v.files[n]) bad.push(`${n}: not the sha256 the release lists`);
      } catch (e) { bad.push(`${n}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));

  // every page at its address
  for (const r of R.ROUTES) {
    try {
      const got = await get(r.url), m = made(r.file), html = got.body.toString('utf8');
      if (got.status !== (r.status || 200)) bad.push(`${r.url}: answered ${got.status}, not ${r.status || 200}`);
      if (m === null) { bad.push(`${r.url}: ${r.file} is not in the commit`); continue; }
      if (r.live) { if (R.pinned(html).join('\n') !== R.pinned(m.toString('utf8')).join('\n')) bad.push(`${r.url}: its pinned scripts and styles are not ${r.file}'s`); }
      else if (!got.body.equals(m)) bad.push(`${r.url}: not the bytes of ${r.file} as the release builds it`);
      R.others(html).forEach((s) => bad.push(`${r.url}: a script it does not pin: ${s}`));
      const pol = R.csp(conf, r.file);
      if (got.csp !== pol) bad.push(`${r.url}: its Content-Security-Policy is not the one ${CONF} of the commit sends`);
    } catch (e) { bad.push(`${r.url}: ${e.message}`); }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  const checks = all.length + R.ROUTES.length;
  if (bad.length) { console.log(`\n✗ ${bad.length} problems:`); bad.forEach((b) => console.log('  ' + b)); process.exit(1); }
  console.log(`\n✓ ${checks} checks: the ${all.length} files are exactly commit ${v.commit.slice(0, 7)}'s, built as the release builds them; the ${R.ROUTES.length} pages at their addresses are the release's, with no other script and the commit's policy`);
})().catch((e) => { console.error('✗ ' + ((e && e.message) || e)); process.exit(1); });
