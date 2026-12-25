// Both nginx configs (puzzle-web's own and the host's), read from the files: limit_req counts IPv6 by its /48 as the
// API does (api/pool.js clientNet) and IPv4 as is; a path with a backslash or a dot segment is refused before any
// location; every API location has its own add_header (so the server's Cache-Control is not added to the API's); the
// host waits longer than puzzle-web for a find. The maps' regexes run here (PCRE and JS agree on these).
// Run: node bitcoin/puzzle/tests/nginx.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ok, eq, done } = require('./engine.js');

const ROOT = path.join(__dirname, '..', '..', '..', 'deploy', 'docker', 'containers');
const WEB_FILE = fs.readFileSync(path.join(ROOT, 'puzzle-web', 'default.conf'), 'utf8');
// the lines every API location shares, in a file of their own (included; the Dockerfile copies it there)
const INC_AT = '/etc/nginx/puzzle-api.inc';
const INC = fs.readFileSync(path.join(ROOT, 'puzzle-web', 'puzzle-api.inc'), 'utf8');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'puzzle-web', 'Dockerfile'), 'utf8');
// default.conf as nginx reads it: the include replaced by the file's lines
const WEB = WEB_FILE.replace(/^( +)include \/etc\/nginx\/puzzle-api\.inc;\n/gm, (_, ind) => INC.split('\n').filter((l) => l.trim() && !l.startsWith('#')).map((l) => ind + l + '\n').join(''));
const HOST = fs.readFileSync(path.join(ROOT, 'nginx', 'conf', 'bumblebeam.conf'), 'utf8');

// a map block `map $from $name { ... }`: its lines in order, the default last; (value, vars) -> the result, the
// default's variable given as vars[name] or as '$name'
function mapOf(text, from, name) {
  const m = new RegExp('map \\$' + from + ' \\$' + name + ' \\{([\\s\\S]*?)\\n\\}').exec(text);
  if (!m) return null;
  const rules = [], exact = new Map();
  let def = null;
  for (const line of m[1].split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const d = /^default\s+"?([^";]*)"?;$/.exec(t);
    if (d) { def = d[1]; continue; }
    const q = /^"(~\*?)(.*?)"\s+"?([^";]*)"?;$/.exec(t) || /^(~\*?)(\S+)\s+"?([^";]*)"?;$/.exec(t);
    if (q) { rules.push({ re: new RegExp(q[2], q[1] === '~*' ? 'i' : ''), to: q[3] }); continue; }
    const e = /^"?([^"~\s]\S*?)"?\s+"?([^";]*)"?;$/.exec(t);
    if (e) exact.set(e[1], e[2]);
  }
  // a regex's named groups and its numbered ones ($1)
  const fill = (s, x, vars) => s.replace(/\$([a-z_0-9]+)/g, (_, v) => (x && /^\d$/.test(v) && x[v] !== undefined ? x[v] : x && x.groups && x.groups[v] !== undefined ? x.groups[v] : vars && vars[v] !== undefined ? vars[v] : '$' + v));
  // as nginx: an exact value first, then the regexes in order
  return (value, vars) => {
    if (exact.has(value)) return fill(exact.get(value), null, vars);
    for (const r of rules) { const x = r.re.exec(value); if (x) return fill(r.to, x, vars); }
    return fill(def, null, vars);
  };
}
// the API's own: api/pool.js clientNet, taken from the file (createPool needs a whole server)
const clientNet = (() => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'api', 'pool.js'), 'utf8');
  const m = /function clientNet\(ip\) \{[\s\S]*?\n {2}\}/.exec(src);
  return new Function(m[0] + '; return clientNet;')(); // eslint-disable-line no-new-func
})();
// an IPv6 address as nginx writes it (ngx_inet6_ntop): small letters, no leading zeros, the longest run of zero
// groups (the first of equal ones, two or more) as ::
function ntop(g) {
  let best = -1, len = 0;
  for (let i = 0; i < 8;) {
    if (g[i]) { i++; continue; }
    let j = i; while (j < 8 && !g[j]) j++;
    if (j - i > len) { best = i; len = j - i; }
    i = j;
  }
  const h = g.map((x) => x.toString(16));
  if (len < 2) return h.join(':');
  return h.slice(0, best).join(':') + '::' + h.slice(best + len).join(':');
}
function randomV6() {
  const g = Array.from({ length: 8 }, () => (crypto.randomInt(3) ? crypto.randomInt(65536) : 0));
  if (crypto.randomInt(2)) { const a = crypto.randomInt(8), b = a + crypto.randomInt(8 - a) + 1; for (let i = a; i < b; i++) g[i] = 0; }
  return g;
}

// a server's locations: { at, body }, one-line ones (`location = /404.html { internal; }`) too
const blocks = (text) => [...text.matchAll(/\n {4}location ([^{\n]*)\{(?:([^\n]*)\}|([\s\S]*?)\n {4}\})/g)].map((m) => ({ at: m[1].trim(), body: m[2] || m[3] }));

console.log('limit_req (puzzle-web): IPv4 as is, IPv6 by its /48, as the API counts');
for (const [file, text, from, name, zone, raw] of [
  ['puzzle-web/default.conf', WEB, 'http_cf_connecting_ip', 'puzzle_client_net', 'puzzle_api', 'http_cf_connecting_ip'],
]) {
  const map = mapOf(text, from, name);
  ok(!!map, file + ': the map $' + name + ' read');
  if (!map) continue;
  ok(new RegExp('\\nlimit_req_zone \\$' + name + ' zone=' + zone + ':').test(text), file + ': the zone ' + zone + ' keyed on $' + name);
  ok(!new RegExp('limit_req_zone \\$(binary_remote_addr|http_cf_connecting_ip|remote_addr) ').test(text), file + ': no zone on a full address');
  const net = (ip) => map(ip, { [raw]: '<' + ip + '>', [from]: ip });
  // IPv4: the address itself (the host: its binary form)
  for (const ip of ['203.0.113.9', '10.1.0.1', '1.2.3.4']) eq(net(ip), raw === 'binary_remote_addr' ? '<' + ip + '>' : ip, file + ': ' + ip + ' as is');
  eq(net('::ffff:1.2.3.4'), raw === 'binary_remote_addr' ? '<::ffff:1.2.3.4>' : '::ffff:1.2.3.4', file + ': an IPv4-mapped address as is');
  eq(net(''), raw === 'binary_remote_addr' ? '<>' : '', file + ': no address: empty (nginx does not count an empty key), as before');
  for (const [ip, want] of [['2001:db8:aa:1::1', '2001:db8:aa::/48'], ['2001:db8:aa:ffff:1:2:3:4', '2001:db8:aa::/48'], ['2001:db8::1', '2001:db8:0::/48'],
    ['2a02:1:2:3:4:5:6:7', '2a02:1:2::/48'], ['fe80::1', 'fe80:0:0::/48'], ['::1', '0:0:0::/48'], ['2001:0:0:1::', '2001:0:0::/48'], ['2001:db8:0:0:1::1', '2001:db8:0::/48'],
    ['::3568:2516:acd5:0:5d03:ea4f', '0:0:3568::/48'], ['::1:2:3:4:5:6:7', '0:1:2::/48'], ['1::2:3:4:5:6:7', '1:0:2::/48'], ['64:ff9b::1.2.3.4', '64:ff9b:0::/48'],
    // ::ffff: before three groups, or two in hex: IPv6, not an IPv4-mapped address
    ['::ffff:0:81ea:5d04', '0:0:0::/48'], ['::ffff:102:304', '0:0:0::/48']]) {
    eq(net(ip), want, file + ': ' + ip + ' -> ' + want);
    eq(net(ip), clientNet(ip), file + ': ' + ip + ': the API\'s clientNet says the same');
  }
  let same = 0;
  const N = 2000;
  for (let i = 0; i < N; i++) { const ip = ntop(randomV6()); if (net(ip) === clientNet(ip)) same++; else if (same >= 0) { ok(false, file + ': ' + ip + ': ' + net(ip) + ' vs clientNet ' + clientNet(ip)); same = -Infinity; } }
  eq(same, N, file + ': ' + N + ' random addresses as nginx writes them: the same /48 as clientNet');
}

console.log('a backslash or a dot segment in the path: 400 before any location (puzzle-web)');
{
  const bad = mapOf(WEB, 'request_uri', 'puzzle_bad_path');
  ok(!!bad, 'the map $puzzle_bad_path read');
  ok(/\n {4}if \(\$puzzle_bad_path\) \{ return 400; \}\n/.test(WEB.slice(WEB.indexOf('server {'), WEB.indexOf('\n    location '))), '... and refused at the server\'s level, before the first location');
  for (const u of ['/api/x/..\\page/index', '/api/x/%2e%2e/page/index', '/api/x/%2E%2e/page/index', '/api/x/.%2e/page/index', '/api/x/..%5cpage/index', '/api/x/..%5Cpage/index',
    '/api/x/../page/index', '/api/./puzzles', '/api/puzzles/..', '/..', '/api/x/..?a', '/a\\b'])
    eq(bad(u), '1', u + ': refused');
  for (const u of ['/', '/api/puzzles', '/api/puzzles/71', '/pool/bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', '/engine/gpu.js?v=1.2.3',
    '/api/puzzles?x=a/../b\\c', '/a..b/c', '/api/knocks?offset=..', '/.well-known/x', '/x.y..z'])
    eq(bad(u), '0', u + ': as before');
}

console.log('every API location has its own add_header: the server\'s Cache-Control is not added to the API\'s');
{
  const locs = blocks(WEB);
  const api = locs.filter((l) => /proxy_pass http:\/\/\$api;/.test(l.body));
  ok(api.length >= 13, api.length + ' locations proxy to the API');
  for (const l of api) ok(/\n\s+add_header /.test(l.body), 'location ' + l.at + ': an add_header of its own');
  for (const at of ['= /api/bench', '= /api/bench/challenge', '= /api/bench/check']) ok(api.some((l) => l.at === at), at + ' among them');
  ok(/\n {4}add_header Cache-Control \$puzzle_cache always;/.test(WEB), '(the server\'s Cache-Control, which those drop)');
}

console.log('the API locations\' shared lines: one file, included by each, copied by the Dockerfile where it is included (not under conf.d)');
{
  const incs = [...WEB_FILE.matchAll(/\binclude ([^;]+);/g)].map((m) => m[1]);
  ok(incs.length >= 13 && incs.every((x) => x === INC_AT), incs.length + ' includes, each of ' + INC_AT, incs);
  ok(DOCKERFILE.includes('COPY deploy/docker/containers/puzzle-web/puzzle-api.inc ' + INC_AT + '\n') && !/conf\.d/.test(INC_AT), 'the Dockerfile copies puzzle-api.inc to ' + INC_AT + ', outside conf.d (nginx would read it there as a config of its own)');
  for (const line of ['add_header X-Robots-Tag "noindex" always;', 'resolver 127.0.0.11 valid=30s;', 'set $api puzzle-api:8080;', 'proxy_pass http://$api;']) ok(INC.split('\n').includes(line), 'puzzle-api.inc: ' + line);
  const api = blocks(WEB_FILE).filter((l) => /^= \/api\/|^\^~ \/api\/$/.test(l.at) && !/return 404/.test(l.body));
  ok(api.length >= 13 && api.every((l) => /\n\s+include \/etc\/nginx\/puzzle-api\.inc;/.test(l.body) && !/proxy_pass|resolver|set \$api|limit_req_status/.test(l.body)), api.length + ' API locations, each with the include and none of its lines of its own');
  ok(/\n {4}limit_req_status 429;\n/.test(WEB_FILE.slice(WEB_FILE.indexOf('server {'), WEB_FILE.indexOf('\n    location '))), 'limit_req_status 429 once, for the server (it was in every location with a zone)');
}

console.log('a find, a report, a lease and a ping each count in a zone of their own: the pings and page reads behind one NAT never 429 the others');
{
  const zones = {};
  for (const m of WEB.matchAll(/\nlimit_req_zone (\S+) zone=(\w+):(\d+)m rate=(\d+)r\/s;/g)) zones[m[2]] = { key: m[1], mb: Number(m[3]), rate: Number(m[4]) };
  for (const z of ['puzzle_api', 'puzzle_read', 'puzzle_send', 'puzzle_ping', 'puzzle_lease', 'puzzle_report', 'puzzle_mcp']) ok(zones[z] && zones[z].key === '$puzzle_client_net' && zones[z].mb >= 10, 'the zone ' + z + ', keyed on $puzzle_client_net (the /48)', zones[z]);
  eq(Object.keys(zones).length, 7, 'seven zones, no other', Object.keys(zones));
  const locs = blocks(WEB), lim = (at) => { const l = locs.find((x) => x.at === at); const m = l && /limit_req zone=(\w+) burst=(\d+) nodelay;/.exec(l.body); return m && { zone: m[1], burst: Number(m[2]) }; };
  const zone = (at) => { const x = lim('= ' + at); return x && x.zone; };
  for (const at of ['/api/pool/found', '/api/pool/solo', '/api/pool/found/address']) eq(zone(at), 'puzzle_send', at + ': puzzle_send');
  for (const [at, z] of [['/api/pool/ping', 'puzzle_ping'], ['/api/pool/lease', 'puzzle_lease'], ['/api/pool/release', 'puzzle_lease'], ['/api/pool/report', 'puzzle_report']]) eq(zone(at), z, at + ': ' + z);
  for (const at of ['/api/bench', '/api/bench/challenge', '/api/bench/check']) eq(zone(at), 'puzzle_api', at + ': puzzle_api as before');
  eq(lim('^~ /api/').zone, 'puzzle_api', '^~ /api/ (the other GETs): puzzle_api as before');
  // the MCP server: a tool call reads up to three endpoints inside, which no zone sees, so a zone of its own, small
  ok(zones.puzzle_mcp.rate <= 2 && lim('= /mcp').zone === 'puzzle_mcp' && lim('= /mcp').burst <= 5, '= /mcp: puzzle_mcp, at most 2 a second, burst at most 5 (a tool call is up to three reads inside)', { rate: zones.puzzle_mcp.rate, lim: lim('= /mcp') });
  // a searcher page's reads and a find's state: their own zone (a farm's two reads for each piece credited would
  // take all of puzzle_api)
  for (const at of ['/api/pool', '/api/pool/me', '/api/pool/found/check']) eq(zone(at), 'puzzle_read', at + ': puzzle_read');
  for (const at of ['/api/pool', '/api/pool/me']) { const l = locs.find((x) => x.at === '= ' + at); ok(!!l && /limit_except GET HEAD \{ deny all; \}/.test(l.body), at + ': GET and HEAD only, as under ^~ /api/'); }
  // every zone used, and only these: each POST of the pool by its exact path (an exact match wins over ^~ /api/)
  const used = new Set(locs.map((l) => { const m = /limit_req zone=(\w+)/.exec(l.body); return m && m[1]; }).filter(Boolean));
  eq([...used].sort().join(), Object.keys(zones).sort().join(), 'every zone used by a location');
  // the sizes: ~200 searching browsers behind one network (an office, a CGNAT) or 8 x RTX 5090 behind one IP, the
  // targets of the API's own limits (api/pool.js: 300 leases a minute plus 2 for each piece credited; 256 open plus 3
  // for each browser credited); still a cap per network
  const BROWSERS = 200, PING_S = 5, FARM_PER_MIN = 290;
  ok(zones.puzzle_ping.rate >= BROWSERS / PING_S && zones.puzzle_ping.rate <= 100, 'pings: ' + zones.puzzle_ping.rate + ' a second, enough for ' + BROWSERS + ' tabs pinging every ' + PING_S + ' s (' + BROWSERS / PING_S + ' a second), at most 100');
  ok(lim('= /api/pool/ping').burst >= BROWSERS / 2, '... a burst of ' + lim('= /api/pool/ping').burst + ' (pings of many tabs at once, after an outage)');
  const api = fs.readFileSync(path.join(__dirname, '..', 'api', 'pool.js'), 'utf8'), base = Number(/envNum\('POOL_LEASES_PER_MINUTE', (\d+),/.exec(api)[1]);
  for (const z of ['puzzle_lease', 'puzzle_report']) ok(zones[z].rate * 60 >= 2 * base && zones[z].rate * 60 >= 2 * FARM_PER_MIN && zones[z].rate <= 50, z + ': ' + zones[z].rate + ' a second, twice the API\'s base of ' + base + ' leases a minute and the farm\'s ' + FARM_PER_MIN + ' (with the pieces asked for ahead), at most 50');
  for (const at of ['/api/pool/lease', '/api/pool/release', '/api/pool/report']) ok(lim('= ' + at).burst >= 40, at + ': a burst of ' + lim('= ' + at).burst);
  ok(zones.puzzle_api.rate === 10 && zones.puzzle_send.rate === 10, 'puzzle_api and puzzle_send: 10 a second as before');
  // the farm's tabs read /api/pool and /api/pool/me after a piece credited, at most once in 5 s each (web/pool.js
  // READ_GAP); sized for two reads for every piece the farm is credited, twice over (a page's first reads, found/check)
  const gap = Number(/var READ_GAP = (\d+)/.exec(fs.readFileSync(path.join(__dirname, '..', 'web', 'pool.js'), 'utf8'))[1]);
  ok(gap >= 5000 && zones.puzzle_read.rate >= 2 * 2 * FARM_PER_MIN / 60 && zones.puzzle_read.rate <= 50 && lim('= /api/pool/me').burst >= 20, 'puzzle_read: ' + zones.puzzle_read.rate + ' a second, twice the farm\'s two reads for each of its ' + FARM_PER_MIN + ' pieces a minute (' + (2 * FARM_PER_MIN / 60).toFixed(1) + ' a second; a tab reads at most once in ' + gap / 1000 + ' s), at most 50');
}

console.log('found/check takes a sealed .ots (48k, as the API), a report 512k (a run of 16); every other body limit as before');
{
  const locs = blocks(WEB), size = (at) => { const l = locs.find((x) => x.at === '= ' + at); const m = l && /client_max_body_size (\w+);/.exec(l.body); return m && m[1]; };
  eq(size('/api/pool/found/check'), '48k', '/api/pool/found/check: 48k (it was 4k: a check carrying a large .ots got 413)');
  eq(size('/api/pool/report'), '512k', '/api/pool/report: 512k, as the API (a run of 16 reports of 254 check keys of #160)');
  const api = fs.readFileSync(path.join(__dirname, '..', 'api', 'pool.js'), 'utf8');
  ok(/p === '\/api\/pool\/report' \? 32768 \* PIECES_MAX : 8192/.test(api), '... the API reads a report up to 32 KB a report (a run of PIECES_MAX), the rest up to 8 KB');
  for (const [at, v] of [['/api/pool/found', '2m'], ['/api/pool/solo', '128k'], ['/api/pool/found/address', '16k'], ['/api/pool/lease', '8k'], ['/api/pool/ping', '8k'], ['/api/pool/release', '8k'], ['/api/bench', '4k'], ['/api/bench/challenge', '4k'], ['/api/bench/check', '4k']]) eq(size(at), v, at + ': ' + v + ' as before');
  const host = HOST.slice(HOST.lastIndexOf('server_name puzzle.bumblebeam.org;')); // its server on 443 (the last; the one on 80 only moves to https)
  ok(!/location = \/api\/pool\/found\/check/.test(host) && /\n {4}client_max_body_size 2m;/.test(host), 'the host: no location of its own for found/check, its server-wide 2m above 48k');
}

console.log('a find: the host waits longer than puzzle-web and the API');
{
  const inner = (at) => { const m = new RegExp('location = ' + at.replace(/\//g, '\\/') + ' \\{[\\s\\S]*?proxy_read_timeout (\\d+)s;').exec(WEB); return m && Number(m[1]); };
  const host = HOST.slice(HOST.lastIndexOf('server_name puzzle.bumblebeam.org;')); // its server on 443 (the last; the one on 80 only moves to https)
  const locs = blocks(host).map((l) => { const t = /proxy_read_timeout (\d+)(s|h);/.exec(l.body); return Object.assign(l, { t: t && Number(t[1]) * (t[2] === 'h' ? 3600 : 1) }); });
  // nginx: an exact match first, then the regexes in order, else the longest prefix (here only `/`)
  const pick = (u) => locs.find((l) => l.at === '= ' + u) || locs.find((l) => /^~ /.test(l.at) && new RegExp(l.at.slice(2)).test(u)) || locs.find((l) => l.at === '/');
  for (const u of ['/api/pool/found', '/api/pool/solo', '/api/pool/found/address']) {
    const h = pick(u), i = inner(u);
    ok(i === 60 && h && h.t > i && /proxy_pass http:\/\/127\.0\.0\.1:8092;/.test(h.body) && /CF-Connecting-IP \$remote_addr/.test(h.body), u + ': the host waits ' + (h && h.t) + ' s, puzzle-web ' + i + ' s');
  }
  for (const u of ['/api/pool/found/check', '/api/pool/lease', '/api/puzzles', '/', '/api/pool/foundx', '/x/api/pool/found']) eq(pick(u).t, 30, u + ': 30 s as before');
  eq(pick('/api/pool/live').t, 3600, '/api/pool/live: an hour as before');
}

console.log('deploy: the pool\'s per-network limits, slices, Early bird and BPRX shadow mode can be set in the server\'s .env');
{
  const D = path.join(__dirname, '..', '..', '..', 'deploy', 'docker');
  const compose = fs.readFileSync(path.join(D, 'compose-bumblebeam.yaml'), 'utf8'), env = fs.readFileSync(path.join(D, '.env.example'), 'utf8');
  for (const v of ['POOL_MAX_OPEN', 'POOL_MAX_OPEN_CAP', 'POOL_LEASES_PER_MINUTE', 'POOL_MAX_BACK_ADDR', 'POOL_MAX_BACK_NET', 'POOL_SHUFFLE_WAIT_MS', 'POOL_KEEP_DAYS', 'POOL_DB_VACUUM_MB', 'POOL_SLICES', 'POOL_EARLY_BIRD', 'POOL_EARLY_BIRD_PIECES', 'POOL_BPRX', 'POOL_BPRX_THREADS', 'POOL_BPRX_WORKER_MB', 'POOL_BPRX_PROVER_KEYS', 'POOL_BPRX_AGREE']) {
    ok(new RegExp('\\n {6}' + v + ': \\$\\{PUZZLE_' + v + ':-\\}\\n').test(compose) && new RegExp('\\nPUZZLE_' + v + '=\\n').test(env), v + ': passed to puzzle-api from PUZZLE_' + v + ' (empty: the API\'s default), listed in .env.example');
  }
}

console.log('the dash stats (puzzle-api DASH_PORT) are never reached through puzzle-web');
{
  // each location: its modifier, its path or regex (quotes off), its text up to the next one (blocks() stops at a
  // regex's own braces)
  const heads = [...WEB.matchAll(/\n {4}location (?:(=|\^~|~\*|~) +)?("[^"]*"|[^\s{]+)\s*\{/g)];
  const locs = heads.map((m, i) => ({ mod: m[1] || '', path: m[2].replace(/^"|"$/g, ''), body: WEB.slice(m.index + m[0].length, i + 1 < heads.length ? heads[i + 1].index : WEB.length) }));
  // nginx's choice: an exact match, else the longest prefix if it is ^~, else the first regex that matches, else the
  // longest prefix
  const pick = (u) => {
    const exact = locs.find((l) => l.mod === '=' && l.path === u);
    if (exact) return exact;
    const pre = locs.filter((l) => (l.mod === '' || l.mod === '^~') && u.startsWith(l.path)).sort((a, b) => b.path.length - a.path.length)[0];
    if (pre && pre.mod === '^~') return pre;
    return locs.find((l) => l.mod[0] === '~' && new RegExp(l.path, l.mod === '~*' ? 'i' : '').test(u)) || pre;
  };
  for (const u of ['/dash/stats', '/dash/', '/dash', '/Dash/stats', '/admin/stats']) {
    const l = pick(u);
    ok(l && !/proxy_pass|puzzle-api\.inc/.test(l.body), u + ': location ' + (l && (l.mod + ' ' + l.path).trim()) + ' (a file or a redirect), no proxy to the API');
  }
  ok(/proxy_pass/.test(pick('/api/puzzles').body) && /proxy_pass/.test(pick('/puzzle/71').body), '(the choice above is nginx\'s: /api/puzzles and /puzzle/71 do reach the API)');
  ok(!/8095|dash|admin/i.test(WEB), 'puzzle-web\'s config names no dash port or path (nor the old admin one)');
  const hostAll = fs.readdirSync(path.join(ROOT, 'nginx', 'conf')).map((f) => fs.readFileSync(path.join(ROOT, 'nginx', 'conf', f), 'utf8')).join('\n');
  ok(!/8095|\/(dash|admin)\/stats/i.test(hostAll), 'the public host\'s nginx configs name no dash port or stats path either (the dashboard reaches it on PUZZLE_DASH_BIND only)');
  const puzzleHost = hostAll.split(/\nserver \{/).filter((b) => /server_name puzzle\.bumblebeam\.org;/.test(b));
  ok(puzzleHost.length >= 2 && puzzleHost.every((b) => !/\/dash|\/admin/i.test(b)), '... and its puzzle.bumblebeam.org blocks no /dash or /admin path at all', puzzleHost.length);
  const targets = [...WEB.matchAll(/set \$api ([^;]+);/g)].map((m) => m[1]);
  ok(targets.length > 0 && targets.every((x) => x === 'puzzle-api:8080'), 'every proxy of puzzle-web goes to puzzle-api:8080 (the site\'s listener), never the dash one', targets);
  const D = path.join(__dirname, '..', '..', '..', 'deploy', 'docker');
  const compose = fs.readFileSync(path.join(D, 'compose-bumblebeam.yaml'), 'utf8'), env = fs.readFileSync(path.join(D, '.env.example'), 'utf8');
  const api = compose.slice(compose.indexOf('\n  puzzle-api:'), compose.indexOf('\n  puzzle-web:'));
  ok(/\n {6}DASH_PORT: 8095\n/.test(api) && /\n {6}DASH_TOKEN: \$\{PUZZLE_DASH_TOKEN:-\}\n/.test(api), 'compose: puzzle-api gets DASH_PORT 8095 and DASH_TOKEN from PUZZLE_DASH_TOKEN (empty: off)');
  const ports = [...api.matchAll(/\n {6}- "([^"]+)"/g)].map((m) => m[1]);
  ok(ports.length === 1 && ports[0] === '${PUZZLE_DASH_BIND:-127.0.0.1}:8098:8095', 'compose: only the dash port published, the container\'s 8095 as host port 8098 (8095 may be taken on the VM), on PUZZLE_DASH_BIND (127.0.0.1 unless set)', ports);
  ok(/\nPUZZLE_DASH_TOKEN=\n/.test(env) && /\nPUZZLE_DASH_BIND=\n/.test(env), '.env.example lists PUZZLE_DASH_TOKEN and PUZZLE_DASH_BIND');
  ok(/dash stats \(8095 in the container, published on host port 8098/.test(env) && !/dash stats \(port 8095\)/.test(env), '.env.example names the host port 8098 for the dash stats');
}
console.log('the pages with live numbers: default.conf, serve.js, api/pages.js and the release\'s checks name the same');
(async () => {
  const { ssrOf } = require('./serve.js');
  const ssr = mapOf(WEB, 'uri', 'puzzle_ssr'), page = mapOf(WEB, 'uri', 'puzzle_page');
  const LIVE = ['/', '/pool', '/bench', '/proof', '/rules', '/puzzle/1', '/puzzle/71', '/puzzle/160'];
  const STATIC = ['/play', '/learn', '/send', '/verify', '/donate', '/api', '/bprx', '/pools', '/rules.html', '/x/rules', '/pool/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'];
  for (const u of LIVE.concat(STATIC)) {
    const s = ssrOf(u);
    eq(ssr(u), s ? s[0] : '', u + ': $puzzle_ssr is serve.js\'s');
    if (!/^\/puzzle\//.test(u)) eq(page(u), s ? s[1] : '', u + ': $puzzle_page is serve.js\'s');
  }
  // the locations that proxy to $puzzle_ssr take every page with live numbers, and the static pages' location none
  const live = blocks(WEB).filter((b) => /proxy_pass http:\/\/\$api\$puzzle_ssr;/.test(b.body)).map((b) => new RegExp(b.at.replace(/^~\s*"?|"?\s*$/g, '')));
  const plain = blocks(WEB).filter((b) => /try_files \/\$1\.html =404;/.test(b.body)).map((b) => new RegExp(b.at.replace(/^~\s*"?|"?\s*$/g, '')));
  ok(LIVE.filter((u) => !/^\/puzzle\//.test(u)).every((u) => live.some((re) => re.test(u))), 'every page with live numbers has a location that fills it', live.map(String));
  ok(/\n {4}location ~ "\^\/puzzle\/\(\[1-9\]\[0-9\]\{0,2\}\)\$" \{\n[^}]*proxy_pass http:\/\/\$api\$puzzle_ssr;/.test(WEB), '... a puzzle\'s page too');
  ok(LIVE.every((u) => !plain.some((re) => re.test(u))), '... and none of them is served as a plain file', plain.map(String));
  // api/pages.js answers for each (a page it knows: parts() asked; null here, so 404), and for nothing else
  const asked = [];
  const P = require('../api/pages.js').createPages({ R: require('../web/render.js'), webUrl: 'http://127.0.0.1:1', parts: (name, n) => { asked.push(name + (n ? '/' + n : '')); return null; } });
  const res = () => ({ code: 0, writeHead(c) { this.code = c; }, end() {} });
  for (const u of LIVE) {
    const r = res(), url = new URL('http://x' + ssrOf(u)[0]);
    ok(await P.handle({ method: 'GET' }, r, url) && r.code === 404, ssrOf(u)[0] + ': api/pages.js knows the page');
  }
  eq(asked.join(' '), 'index pool bench proof rules puzzle/1 puzzle/71 puzzle/160', 'parts() asked for each by its name');
  ok(!(await P.handle({ method: 'GET' }, res(), new URL('http://x/api/page/play'))), '/api/page/play: no such page there');
  // /verify checks a page with live numbers by its pins, not its bytes
  const R = require('../web/release.js');
  const routes = R.ROUTES.filter((r) => r.live).map((r) => r.url).sort();
  eq(routes.join(' '), ['/', '/bench', '/pool', '/proof', '/puzzle/71', '/rules'].join(' '), 'release.js: the pages it checks as live are these');
  done();
})();
