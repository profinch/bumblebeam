#!/usr/bin/env node
// Is puzzle.bumblebeam.org running the public source? From a copy of this repository, trusting nothing of the site:
// the release it names (/version.json), then every file it lists fetched from the site (pages as their files, as plain
// text: /_raw/, which the CDN does not rewrite)
// and compared with this repository's file at that commit, made the way the build makes it (web/release.js: a page
// gets the release in its ?v= and its pins). The pages the server fills with live numbers: their pinned tags must be
// their file's. Exit 0: all match; 1: not.
//   node bitcoin/puzzle/tools/verify.js [site, default https://puzzle.bumblebeam.org]
// The commit must be in this copy (git fetch origin first). Node 22+ (fetch), git.
'use strict';
const crypto = require('crypto');
const path = require('path');
const { execFileSync } = require('child_process');
const R = require('../web/release.js');

const SITE = (process.argv[2] || 'https://puzzle.bumblebeam.org').replace(/\/$/, '');
const REPO = path.join(__dirname, '..', '..', '..');
const LIVE = [['/', '/index.html'], ['/pool', '/pool.html'], ['/proof', '/proof.html'], ['/bench', '/bench.html'], ['/puzzle/71', '/puzzle.html']];
const sha = (alg, b) => crypto.createHash(alg).update(b).digest();

// a network error is tried again twice (git show runs synchronously, and a connection idle meanwhile may be gone)
async function get(p, tries = 3) {
  let r;
  try { r = await fetch(SITE + p, { headers: { 'cache-control': 'no-cache' } }); } catch (e) {
    if (tries > 1) { await new Promise((ok) => setTimeout(ok, 300)); return get(p, tries - 1); }
    throw new Error(`${p}: ${e.cause && e.cause.code || e.message}`);
  }
  if (!r.ok) throw new Error(`${p}: the site answered ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
const git = {};
function file(commit, served) {
  if (!(served in git)) {
    try { git[served] = execFileSync('git', ['show', `${commit}:${R.source(served)}`], { cwd: REPO, maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] }); } catch (_) { git[served] = null; }
  }
  return git[served];
}
function made(commit, version, served) {
  const b = file(commit, served);
  if (b === null || !/\.html$/.test(served)) return b;
  const text = b.toString('utf8');
  return Buffer.from(R.stamp(text, version, (p) => { const x = file(commit, p); return x === null ? null : 'sha384-' + sha('sha384', x).toString('base64'); }), 'utf8');
}
function pinned(html) {
  const re = /<script src="(\/[^"]+)"(?: integrity="([^"]+)")?><\/script>|<link rel="stylesheet" href="(\/[^"]+)"(?: integrity="([^"]+)")?>/g;
  return [...html.matchAll(re)].map((m) => (m[1] || m[3]) + ' ' + (m[2] || m[4] || '-'));
}

(async () => {
  const v = JSON.parse(await get('/version.json'));
  console.log(`${SITE}: release ${v.version}, commit ${v.commit || 'none'}, built ${v.built || '?'}`);
  try { const a = JSON.parse(await get('/api/version')); console.log(`its server says: release ${a.api && a.api.version}, code ${a.api && a.api.code} (its code cannot be checked from outside)`); } catch (e) { console.log('its server: ' + e.message); }
  if (!/^[0-9a-f]{40}$/.test(v.commit || '')) { console.log('no commit named: nothing to compare'); process.exit(1); }
  try { execFileSync('git', ['cat-file', '-e', v.commit + '^{commit}'], { cwd: REPO, stdio: 'ignore' }); } catch (_) { console.log(`commit ${v.commit} is not in this copy: git fetch origin, then again`); process.exit(1); }
  // only plain paths of this site (a name like "@other.host/x" would send the request elsewhere)
  const all = Object.keys(v.files).sort(), names = all.filter((n) => /^\/[\w.-]+(\/[\w.-]+)*$/.test(n) && !n.split('/').includes('..'));
  const bad = all.filter((n) => !names.includes(n)).map((n) => `${JSON.stringify(n)}: not a plain path of the site (not fetched)`), note = new Set();
  let i = 0;
  async function worker() {
    while (i < names.length) {
      const n = names[i++];
      try {
        const ours = await get(/\.html$/.test(n) ? '/_raw' + n : n), h = sha('sha256', ours).toString('hex');
        const want = made(v.commit, v.version, n);
        if (want === null) bad.push(`${n}: not in the repository at ${v.commit.slice(0, 7)}`);
        else if (sha('sha256', want).toString('hex') !== h) bad.push(`${n}: differs from the repository's`);
        else if (h !== v.files[n]) bad.push(`${n}: not the sha256 the release lists`);
      } catch (e) { bad.push(`${n}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
  for (const [page, f] of LIVE) {
    try {
      const html = (await get(page)).toString('utf8'), a = pinned(html), b = pinned((await get('/_raw' + f)).toString('utf8'));
      if (!a.length || a.join('\n') !== b.join('\n')) bad.push(`${page}: its pinned scripts and styles are not ${f}'s`);
      // a script it does not pin: the CDN's own e-mail protection is said, any other fails
      for (const m of html.matchAll(/<script\b([^>]*)>/g)) {
        const s = /\bsrc="([^"]+)"/.exec(m[1]);
        if (!s || /^ src="\/[^"]+"( integrity="[^"]+")?$/.test(m[1])) continue;
        if (/^\/cdn-cgi\//.test(s[1])) note.add(`${page}: Cloudflare adds its own script ${s[1]} (its e-mail address protection, not ours)`);
        else bad.push(`${page}: a script it does not pin: ${s[1]}`);
      }
    } catch (e) { bad.push(`${page}: ${e.message}`); }
  }
  note.forEach((x) => console.log('note: ' + x));
  if (bad.length) { console.log(`\n✗ ${bad.length} of ${names.length + LIVE.length} checks failed:`); bad.forEach((b) => console.log('  ' + b)); process.exit(1); }
  console.log(`\n✓ all ${names.length} files are commit ${v.commit.slice(0, 7)}'s, built as the release builds them; the ${LIVE.length} pages with live numbers pin the same scripts`);
})().catch((e) => { console.error('✗ ' + (e && e.message || e)); process.exit(1); });
