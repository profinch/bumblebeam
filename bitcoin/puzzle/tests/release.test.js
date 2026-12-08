// web/release.js, the build of a release (puzzle-web's Dockerfile): every page's scripts and stylesheets pinned, the
// release in each ?v=, /version.json listing every text file's sha256; what /verify and tools/verify.js redo from
// GitHub's files gives the same bytes. Run: node bitcoin/puzzle/tests/release.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { ok, done } = require('./engine.js');
const R = require('../web/release.js');

const WEB = path.join(__dirname, '..', 'web'), UI = path.join(__dirname, '..', '..', '..', 'ui');
const pages = fs.readdirSync(WEB).filter((f) => f.endsWith('.html'));

// every script and stylesheet tag of every page is written the one way release.js pins (else it would go unpinned)
let tags = 0, odd = [];
for (const f of pages) {
  const html = fs.readFileSync(path.join(WEB, f), 'utf8');
  for (const m of html.matchAll(/<script\b[^>]*>|<link\b[^>]*rel="stylesheet"[^>]*>/g)) {
    if (/^<script>$|type="application\/ld\+json"/.test(m[0])) continue; // inline: nothing to pin (the CSP allows none to run)
    tags++;
    if (!/^<script src="\/[^"?#]+\?v=dev">$|^<link rel="stylesheet" href="\/[^"?#]+\?v=dev">$/.test(m[0])) odd.push(f + ': ' + m[0]);
  }
}
ok(!odd.length && tags > 100, `all ${tags} script and stylesheet tags of the ${pages.length} pages are written as release.js pins them`, odd);

// the build on a copy of the site, as the Dockerfile lays it out (web/ at the root, ui/ under /ui)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-release-'));
fs.cpSync(WEB, dir, { recursive: true });
// (.dockerignore keeps ui/showcase and the docs out of the image)
fs.cpSync(UI, path.join(dir, 'ui'), { recursive: true, filter: (src) => !/[\\/]showcase([\\/]|$)|\.md$/.test(src) });
const out = R.build(dir, 'sha-abc1234', 'a'.repeat(40));
const v = JSON.parse(fs.readFileSync(path.join(dir, 'version.json'), 'utf8'));
ok(v.version === 'sha-abc1234' && v.commit === 'a'.repeat(40) && !Number.isNaN(Date.parse(v.built)), '/version.json names the release, the commit and when it was built');
const listed = Object.keys(v.files);
ok(pages.every((f) => listed.includes('/' + f)) && listed.includes('/pool.js') && listed.includes('/engine/gpu.js') && listed.includes('/engine/rest.js') && listed.includes('/ui/components/bb.js') && listed.includes('/release.js'),
  `it lists every page, the scripts, the engine (its rest worker too) and ui/ (${listed.length} files)`);
ok(!listed.includes('/version.json') && listed.every((f) => R.TEXT.test(f)), 'only text files, never itself');
ok(listed.every((f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex') === v.files[f]), 'each sha256 is of the file as it is served (the pages after stamping)');

let pins = 0, bad = [];
for (const f of pages) {
  const html = fs.readFileSync(path.join(dir, f), 'utf8');
  if (/\?v=dev\b/.test(html)) bad.push(f + ': ?v=dev left');
  for (const m of html.matchAll(/<script src="(\/[^"?]+)\?v=([^"]+)"( integrity="([^"]+)")?><\/script>|<link rel="stylesheet" href="(\/[^"?]+)\?v=([^"]+)"( integrity="([^"]+)")?>/g)) {
    const p = m[1] || m[5], ver = m[2] || m[6], integ = m[4] || m[8];
    const want = 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(path.join(dir, p))).digest('base64');
    if (ver !== 'sha-abc1234') bad.push(f + ': ' + p + ' ?v=' + ver);
    if (integ !== want) bad.push(f + ': ' + p + ' integrity ' + integ);
    pins++;
  }
}
ok(!bad.length && pins === tags, `every one of the ${pins} tags carries the release and its file's sha384, in every page`, bad.slice(0, 5));

// what /verify and tools/verify.js do: GitHub's page stamped again from GitHub's files gives the served page's bytes
const again = (f) => R.stamp(fs.readFileSync(path.join(WEB, f), 'utf8'), 'sha-abc1234', (p) => {
  const src = path.join(__dirname, '..', '..', '..', R.source(p));
  return fs.existsSync(src) ? 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(src)).digest('base64') : null;
});
ok(pages.every((f) => again(f) === fs.readFileSync(path.join(dir, f), 'utf8')), 'each page made again from the source files (the repository\'s paths: release.js source()) is byte for byte the built one');
ok(R.source('/ui/components/bb.js') === 'ui/components/bb.js' && R.source('/engine/gpu.js') === 'bitcoin/puzzle/web/engine/gpu.js', 'a served path\'s file in the repository: /ui/ in ui/, the rest in bitcoin/puzzle/web/');
let threw = false;
try { R.stamp('<p></p>', 'x"><script>', () => null); } catch (_) { threw = true; }
ok(threw, 'a release name that is not a plain word is refused (it is written into every page)');
ok(R.stamp('<script src="/nope.js?v=dev"></script>', 'v1', () => null) === '<script src="/nope.js?v=v1"></script>', 'a tag for a file the site does not have is left unpinned (the build and the checks agree on it)');
ok(out.files === undefined || Object.keys(out.files).length === listed.length, 'build() answers what it wrote');
// what the checks look at (release.js): the list the build makes is the commit's text files; every route's file is
// one; no page has a script it does not pin; the policy only /verify gets GitHub in
const repoPaths = require('child_process').execFileSync('git', ['ls-files', 'bitcoin/puzzle/web', 'ui'], { cwd: path.join(__dirname, '..', '..', '..') }).toString().split('\n').filter(Boolean);
const want = R.served(repoPaths);
ok(JSON.stringify(want) === JSON.stringify(listed.slice().sort()), `the list of a commit's files (release.js served()) is the build's list (${want.length} files)`, { notBuilt: want.filter((f) => !listed.includes(f)), notListed: listed.filter((f) => !want.includes(f)) });
ok(R.ROUTES.every((r) => fs.existsSync(path.join(WEB, r.file))) && R.ROUTES.length >= 12, 'every page address the checks load has its file (' + R.ROUTES.length + ' addresses)');
ok(pages.every((f) => !R.others(fs.readFileSync(path.join(WEB, f), 'utf8')).length), 'no page has a script it does not pin (no inline script, no other src)');
ok(JSON.stringify(R.others('<script>x</script><script type="application/ld+json">{}</script><script data-cfasync="false" src="/cdn-cgi/x.js"></script><script src="/a.js" integrity="sha384-x"></script>')) === JSON.stringify(['inline', '/cdn-cgi/x.js']), '... what the checks call another script: inline ones, a CDN\'s; not structured data, not a pinned one');
const CONFT = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'deploy', 'docker', 'containers', 'puzzle-web', 'default.conf'), 'utf8');
ok(R.csp(CONFT, '/verify.html').includes('https://raw.githubusercontent.com/profinch/bumblebeam/ https://api.github.com/repos/profinch/bumblebeam/git/trees/;') && !/githubusercontent\.com;|api\.github\.com;/.test(R.csp(CONFT, '/verify.html')) && !/github/.test(R.csp(CONFT, '/rules.html')) && !/\$/.test(R.csp(CONFT, '/rules.html')), 'the policy (default.conf): GitHub only for /verify, and there only this repository\'s raw files and trees, no variable left');
ok(R.plain('/engine/gpu.js') && !R.plain('@evil.example/x') && !R.plain('/a/../b') && !R.plain('//evil.example/x') && !R.plain('/a b'), 'only plain paths of the site are fetched (not "@host/x", "//host", "..")');
fs.rmSync(dir, { recursive: true, force: true });
done();
