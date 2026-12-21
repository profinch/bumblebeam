// The access-log masks of both nginx configs (puzzle-web's own and the host's): a payout address never lands in a log
// line next to the client's IP. The maps' regexes read from the files and run here (PCRE and JS agree on these).
// Run: node bitcoin/puzzle/tests/logmask.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const { FINDER, ok, done } = require('./engine.js');

const ROOT = path.join(__dirname, '..', '..', '..', 'deploy', 'docker', 'containers');
const A = FINDER, LEGACY = '1HsMJxNiV7TLxmoF6uJNkydxPFDog4NQum';
// a map block: its "~regex" "value" lines in order, the default last
function mapOf(text, name, from) {
  const m = new RegExp('map \\$' + (from || 'request_uri') + ' \\$' + name + ' \\{([\\s\\S]*?)\\n\\}').exec(text);
  if (!m) return null;
  const rules = [];
  for (const line of m[1].split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const q = /^"?~([^"]*?)"?\s+"?([^";]*)"?;$/.exec(t) || /^"~(.*?)"\s+"(.*?)";$/.exec(t);
    if (/^default\s/.test(t)) { rules.push({ def: true }); continue; }
    if (q) rules.push({ re: new RegExp(q[1]), to: q[2] });
  }
  // a value's $name: the regex's named group (an unset one is empty, as in nginx)
  const fill = (to, g) => to.replace(/\$([a-z_]+)/g, (_, v) => (g && v in g ? g[v] || '' : '$' + v));
  return (uri) => { for (const r of rules) { if (r.def) return uri; const x = r.re.exec(uri); if (x) return fill(r.to, x.groups); } return uri; };
}
for (const [file, name] of [['puzzle-web/default.conf', 'puzzle_log_uri'], ['nginx/conf/bumblebeam.conf', 'puzzle_host_log_uri']]) {
  const map = mapOf(fs.readFileSync(path.join(ROOT, file), 'utf8'), name);
  ok(!!map, file + ': the map $' + name + ' read');
  if (!map) continue;
  for (const uri of ['/pool/' + A, '/api/pool/me?addr=' + A, '/api/pool/me/history?addr=' + A + '&range=7d', '/api/pool/me/devices?addr=' + A, '/api/address/' + A, '/api/address/' + LEGACY, '/api/go/address/' + A, '/api/go/address/' + LEGACY, '/pool/' + A + '?ref=x', '/api/pool/merge?from=' + A + '&to=' + LEGACY, '/api/pool/merge?to=' + A + '&from=' + LEGACY]) {
    const out = map(uri);
    ok(!out.includes(A) && !out.includes(LEGACY) && out.includes('<address>'), file + ': ' + uri.replace(A, '<bc1…>').replace(LEGACY, '<1…>') + ' is logged as ' + out);
  }
  ok(['/api/pool/me/history/?addr=', '/api/pool/me/History?addr=', '/api/pool/me%2Fhistory?addr='].every((u) => !map(u + A).includes(A)), file + ': an odd /me path masked too');
  ok(map('/api/pool/me/devices?addr=' + A) === '/api/pool/me/devices?addr=<address>' && map('/api/pool/me?addr=' + A) === '/api/pool/me?addr=<address>', file + ': /me/devices keeps its path, /me its own');
  ok(map('/api/puzzles/71') === '/api/puzzles/71' && map('/api/go/tx/' + 'ab'.repeat(32)) === '/api/go/tx/' + 'ab'.repeat(32), file + ': everything else as it came');
  // an invite link (/pool?ref=<address>, web/pool.js inviteLink) and any page asked for with one
  for (const [uri, want] of [['/pool?ref=' + A, '/pool?ref=<address>'], ['/pool?ref=' + LEGACY, '/pool?ref=<address>'], ['/?x=1&ref=' + A + '&y=2', '/?ref=<address>'], ['/play?ref=' + encodeURIComponent(A), '/play?ref=<address>']]) {
    const out = map(uri);
    ok(out === want, file + ': ' + uri.replace(A, '<bc1…>').replace(LEGACY, '<1…>') + ' is logged as ' + out);
  }
  ok(map('/pool?pref=1') === '/pool?pref=1' && map('/api/pool') === '/api/pool', file + ': a parameter that only ends in ref, and no query: as they came');
  const ref = mapOf(fs.readFileSync(path.join(ROOT, file), 'utf8'), name.replace(/_uri$/, '_ref'), 'http_referer');
  ok(!!ref, file + ': the referrer map read');
  if (!ref) continue;
  for (const [r, want] of [['https://puzzle.bumblebeam.org/pool?ref=' + A, 'https://puzzle.bumblebeam.org/pool?ref=<address>'], ['https://puzzle.bumblebeam.org/?ref=' + A, 'https://puzzle.bumblebeam.org/?ref=<address>'],
    ['https://puzzle.bumblebeam.org?ref=' + A, 'https://puzzle.bumblebeam.org?ref=<address>'], ['https://puzzle.bumblebeam.org/pool/' + A, 'https://puzzle.bumblebeam.org/pool/<address>']]) {
    const out = ref(r);
    ok(out === want, file + ': the referrer ' + r.replace(A, '<bc1…>') + ' is logged as ' + out);
  }
  ok(ref('https://example.com/a?b=c') === 'https://example.com/a?b=c', file + ': any other referrer as it came');
}
// The error log is not masked by nginx: a line about a request ends with its request line and referrer as they came, at
// its message's level (an upstream down or slow, a limit_req refusal: error). The puzzle's servers write only crit and
// above, no location lower; what an upstream error told goes into the masked access log
const LEVELS = ['debug', 'info', 'notice', 'warn', 'error', 'crit', 'alert', 'emerg'];
// the server blocks of a config, each with its text (braces counted)
function servers(text) {
  const out = [];
  for (const m of text.matchAll(/^server \{$/gm)) {
    let depth = 0, i = m.index;
    for (; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) break; }
    out.push(text.slice(m.index, i + 1));
  }
  return out;
}
// the names a server block answers for
const names = (b) => { const m = /^\s*server_name\s+([^;]+);/m.exec(b); return m ? m[1].trim().split(/\s+/) : []; };
const ports = (b) => [...b.matchAll(/^\s*listen\s+(?:\[::\]:)?(\d+)\b/gm)].map((m) => Number(m[1]));
// every server block of the puzzle's host, on every port: one without the masked log (a shared block of several
// names) writes /pool/<address> and ?ref= as they came, next to the client's IP
for (const [file, pick, fmt, want] of [['puzzle-web/default.conf', () => true, 'puzzle', [8080]], ['nginx/conf/bumblebeam.conf', (b) => names(b).includes('puzzle.bumblebeam.org'), 'puzzle_host', [80, 443]]]) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const inc = fs.readFileSync(path.join(ROOT, 'puzzle-web', 'puzzle-api.inc'), 'utf8');
  const blocks = servers(text).filter(pick);
  const on = new Set(blocks.flatMap(ports));
  ok(blocks.length >= 1 && want.every((p) => on.has(p)), file + ': the puzzle\'s server blocks found, on ports ' + [...on].join(', '));
  for (const b of blocks) {
    const at = file + ' (port ' + ports(b).filter((x, i, a) => a.indexOf(x) === i).join('/') + ')';
    const logs = [...(b + '\n' + (/include \/etc\/nginx\/puzzle-api\.inc;/.test(b) ? inc : '')).matchAll(/^\s*error_log\s+(\S+)(?:\s+(\w+))?\s*;/gm)].map((m) => m[2] || 'error');
    ok(logs.length >= 1 && logs.every((l) => LEVELS.indexOf(l) >= LEVELS.indexOf('crit')), at + ': its error log writes crit and above only (no request line of an upstream error, a limit_req refusal or a client\'s error, nor its referrer: ' + logs.join(', ') + ')');
    ok(/^    error_log \S+ crit;$/m.test(b), at + ': ... set for the whole server');
    const acc = [...(b + '\n' + (/include \/etc\/nginx\/puzzle-api\.inc;/.test(b) ? inc : '')).matchAll(/^\s*access_log\s+([^;]+);/gm)].map((m) => m[1].trim().split(/\s+/));
    ok(/^    access_log \S+ \w+;$/m.test(b) && acc.length >= 1 && acc.every((a) => a[0] === 'off' || a[1] === fmt), at + ': its access log in the masked format ' + fmt + ' (or off), set for the whole server, none other', acc);
  }
  // no other block of the file answers for the puzzle's name (a shared one would log it its own way)
  if (file.includes('bumblebeam')) ok(servers(text).filter((b) => !pick(b)).every((b) => !/puzzle\.bumblebeam\.org/.test(names(b).join(' '))), file + ': no other server block names puzzle.bumblebeam.org');
  const f = new RegExp("log_format " + fmt + " '([^']*)'").exec(text);
  ok(!!f && /\$upstream_status/.test(f[1]) && /\$upstream_response_time/.test(f[1]), file + ': the access log says what the upstream answered and when (what an upstream error told)');
  ok(!!f && !/\$(request|request_uri|uri|args|query_string|arg_\w+|http_referer|request_body)\b/.test(f[1]), file + ': ... and still nothing of the request unmasked');
}
done();
