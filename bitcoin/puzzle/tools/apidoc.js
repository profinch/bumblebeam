#!/usr/bin/env node
// Writes the public API's descriptions from web/apicat.js, so they never drift from what the API serves:
//   bitcoin/puzzle/API.md                  the reference (GitHub; the /api page links to it)
//   bitcoin/puzzle/web/api.html            the endpoint and tool tables of the /api page (<!--gen:api-->…<!--/gen-->)
//   skills/bumblebeam-puzzle/SKILL.md      the agents' skill
//   bitcoin/puzzle/web/llms.txt            its API list (<!--gen:api-->…<!--/gen-->)
// node bitcoin/puzzle/tools/apidoc.js          writes them
// node bitcoin/puzzle/tools/apidoc.js --check  exit 1 if any is not what it would write (tests/apidoc.test.js)
'use strict';
const fs = require('fs');
const path = require('path');
const C = require('../web/apicat.js');

const PZ = path.join(__dirname, '..'), REPO = path.join(PZ, '..', '..');
const OUT = { md: path.join(PZ, 'API.md'), page: path.join(PZ, 'web', 'api.html'), skill: path.join(REPO, 'skills', 'bumblebeam-puzzle', 'SKILL.md'), llms: path.join(PZ, 'web', 'llms.txt') };
const GROUPS = [['Puzzles', 'The puzzle, live from a Bitcoin node'], ['Pool', 'The pool that searches it in browsers'], ['Site', 'The site and the API itself']];
const call = (e) => 'GET ' + e.path + (e.params.some((x) => x.in === 'query') ? '?' + e.params.filter((x) => x.in === 'query').map((x) => x.name + '=').join('&') : '');
const cache = (e) => (e.cache ? e.cache + ' s' : 'none');
const cell = (s) => String(s).replace(/\|/g, '\\|');
const htmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// `code` in the catalog's words -> the site's code style
const htmlText = (s) => htmlEsc(s).replace(/`([^`]+)`/g, '<code class="mark">$1</code>');
const params = (e) => e.params.map((x) => '`' + x.name + '`: ' + x.about + (x.enum ? ' (' + x.enum.join(', ') + ')' : '')).join('; ');
const READING = [
  'Amounts are in **BTC** (`balance`, `amount`, `open_btc`, a transaction\'s `in` and `out`), except where a field says sats (`sats`, `value`, `finder_sats`). Times are **unix seconds**; keys per second are plain numbers.',
  'Prizes and statuses change as the chain moves: quote a number with the answer\'s `updated` (or `t`, `time`) and read it again rather than keep it.',
  'A puzzle with `unread: true` has not been read from the node since the API started: its status is not known yet (neither open nor solved). `target` stays null until every address before the first open puzzle is read.',
  '`status` is `open` or `solved`; `solved` is {time, txid, height, amount} of the spend that took the prize; `claiming` is a spend of it waiting in the mempool; `exposed` means its public key is on the chain (Pollard\'s kangaroo then finds the key far faster).',
  'The key of puzzle #n is a number in [2^(n-1), 2^n - 1]. The pool searches the easiest open puzzle (`target`, `/api/pool` `puzzle`); a find pays `finder_btc` to the finder and `work_btc` to the top `work_top` searchers of that puzzle by keys checked, in proportion (`/api/pool/top` `share_sats`), of `prize_btc`; the pool keeps the rest.',
  '`/api/health` answers **503** with the same body when the node has not been read for five minutes: read the body. Every endpoint answers 503 `{ error }` while the API starts (the node not read yet), and 429 when a client asks more than about 10 times a second.',
];
const MCP_CMD = 'claude mcp add --transport http ' + C.MCP.name + ' ' + C.MCP.url;

function md() {
  const L = [];
  L.push('# BumbleBeam Puzzle: HTTP API and MCP server', '');
  L.push('The public, read-only API of [puzzle.bumblebeam.org](' + C.SITE + '): the Bitcoin puzzle (the 1000 BTC puzzle of 2015) read live from a Bitcoin node, and the pool that searches the easiest open puzzle on its searchers\' devices (browsers and the native client). Base URL `' + C.SITE + '`, plain JSON, no key, `Access-Control-Allow-Origin: *`, about 10 requests a second per client network. Each answer is cached for the seconds given (`Cache-Control: public, max-age`): polling faster gains nothing.', '');
  L.push('The same as JSON: [`/api/`](' + C.SITE + '/api/), as OpenAPI 3.1: [`/api/openapi.json`](' + C.SITE + '/api/openapi.json). For agents: the MCP server below, [`/llms.txt`](' + C.SITE + '/llms.txt) and the skill in [`skills/bumblebeam-puzzle`](../../skills/bumblebeam-puzzle/SKILL.md). This file is written by `tools/apidoc.js` from [`web/apicat.js`](web/apicat.js).', '');
  for (const [g, about] of GROUPS) {
    L.push('## ' + g, '', about + '.', '', '| Endpoint | What | Fields | Cache |', '|---|---|---|---|');
    for (const e of C.ENDPOINTS.filter((x) => x.group === g)) {
      const what = e.what + (e.params.length ? '. ' + params(e) : '') + (e.example ? ' ([try](' + C.SITE + e.example + '))' : '');
      L.push('| `' + cell(call(e)) + '` | ' + cell(what) + ' | ' + cell(e.fields) + ' | ' + cache(e) + ' |');
    }
    L.push('');
  }
  L.push('```sh', 'curl -s ' + C.SITE + '/api/puzzles | jq \'.puzzles[] | select(.status == "open") | {n, balance, exposed}\'', 'curl -s ' + C.SITE + '/api/pool | jq \'{puzzle, speed, active, keys_done, finder_btc, prize_btc}\'', '```', '');
  L.push('## Reading the answers', '');
  READING.forEach((r) => L.push('- ' + r));
  L.push('', '## MCP for agents', '');
  L.push('`' + C.MCP.url + '` is the site\'s MCP server (Streamable HTTP, stateless, read-only). Each tool reads the endpoints above, with their caches. JSON only (`Content-Type: application/json`), about 2 requests a second per client network, a batch of at most 3 messages with one tool call among them; a tool call sent as a notification is not run.', '');
  L.push('| tool | what it answers |', '|---|---|');
  C.TOOLS.forEach((t) => L.push('| `' + t.name + '` | ' + cell(t.about) + ' |'));
  L.push('', '```sh', MCP_CMD, '```', '');
  L.push('Beam mining has its own: `https://pool.bumblebeam.org/mcp`, the Beam blockchain `https://explorer.bumblebeam.org/mcp`.', '');
  L.push('## What is not this API', '');
  L.push('The `POST` endpoints under `/api/pool/` and `/api/bench` are the site\'s own pages talking to their server (pieces of the search, finds sealed for the server, benchmark runs): they are no interface for others and may change with any release. They are described in [`README.md`](README.md#api), with the limits of every endpoint.', '');
  return L.join('\n');
}

function page() {
  const H = [];
  for (const [g, about] of GROUPS) {
    H.push('  <section class="panel">', '    <div class="panel-head"><h2 class="panel-title">' + htmlEsc(g) + '</h2><div class="panel-meta">' + htmlEsc(about) + '</div></div>',
      '    <div class="table-wrap"><table class="api-table"><thead><tr><th>Endpoint</th><th>What</th><th class="num">Cache</th></tr></thead><tbody>');
    for (const e of C.ENDPOINTS.filter((x) => x.group === g)) {
      const ep = e.example ? '<a class="mono" href="' + htmlEsc(e.example) + '" target="_blank" rel="noopener">' + htmlEsc(call(e)) + '</a>' : '<span class="mono">' + htmlEsc(call(e)) + '</span>';
      const ps = e.params.length ? '<div class="api-params">' + e.params.map((x) => '<code class="mark">' + htmlEsc(x.name) + '</code> ' + htmlEsc(x.about) + (x.enum ? ' (' + htmlEsc(x.enum.join(', ')) + ')' : '')).join('<br>') + '</div>' : '';
      H.push('      <tr><td>' + ep + '</td><td>' + htmlText(e.what) + ps + '<div class="api-fields">' + htmlText(e.fields) + '</div></td><td class="num dim">' + htmlEsc(cache(e)) + '</td></tr>');
    }
    H.push('    </tbody></table></div>', '  </section>');
  }
  H.push('  <section class="panel" id="mcp">', '    <div class="panel-head"><h2 class="panel-title">MCP server for agents</h2><div class="panel-meta">Streamable HTTP, stateless, read-only</div></div>',
    '    <div class="code api-cmd"><pre>' + htmlEsc(MCP_CMD) + '</pre><button type="button" class="cp" data-copy="' + htmlEsc(MCP_CMD) + '" title="Copy the command" aria-label="Copy the command"><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg></button></div>',
    '    <div class="table-wrap"><table class="api-table"><thead><tr><th>Tool</th><th>What it answers</th></tr></thead><tbody>');
  C.TOOLS.forEach((t) => H.push('      <tr><td class="mono">' + htmlEsc(t.name) + '</td><td>' + htmlText(t.about) + '</td></tr>'));
  H.push('    </tbody></table></div>', '  </section>');
  H.push('  <section class="panel about-body api-about">', '    <h2 class="panel-title">Reading the answers</h2>', '    <ul>');
  READING.forEach((r) => H.push('      <li>' + htmlText(r).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>') + '</li>'));
  H.push('    </ul>', '  </section>');
  return H.join('\n');
}

function skill() {
  const L = ['---', 'name: bumblebeam-puzzle',
    'description: Check the Bitcoin puzzle (the 1000 BTC puzzle of 2015) live - which of the 160 puzzles are open or solved, their prizes, key ranges, addresses and public keys, solves and spends as they happen - and the BumbleBeam pool that searches the easiest open puzzle in browsers (its speed, searchers, a searcher by payout address, finds and their proofs). Use when asked about the Bitcoin puzzle, puzzle #71 or another number, its prize or status, or the BumbleBeam puzzle pool.',
    '---', '', '# BumbleBeam Puzzle', '',
    'The Bitcoin puzzle read live from BumbleBeam\'s own Bitcoin node, and an open-source pool that searches the easiest open puzzle on its searchers\' devices (WebGPU in the browser, or the native client). Site `' + C.SITE + '`, JSON API under `' + C.SITE + '/api/`, no key. The MCP server at `' + C.MCP.url + '` has `puzzle_*` tools that do the same.', '',
    '## Endpoints', '', '| need | call |', '|---|---|'];
  for (const e of C.ENDPOINTS.filter((x) => x.example && x.path !== '/api/' && x.path !== '/api/openapi.json')) L.push('| ' + cell(e.what) + ' | `' + cell(e.example) + '` |');
  L.push('', '```sh', 'curl -s ' + C.SITE + '/api/puzzles/71 | jq \'{n, address, balance, status, exposed}\'', 'curl -s ' + C.SITE + '/api/pool | jq \'{puzzle, speed, active, keys_done, finder_btc}\'', '```', '', '## Reading the answers', '');
  READING.forEach((r) => L.push('- ' + r));
  L.push('', '## MCP', '', '```sh', MCP_CMD, '```', '', 'Full reference: ' + C.DOCS, '');
  return L.join('\n');
}

// (not the ones robots.txt keeps crawlers from: they ask the node each time, or are one searcher's numbers)
const NOCRAWL = ['/api/puzzles/{n}/utxos', '/api/pool/merge', '/api/pool/me', '/api/pool/me/history', '/api/pool/me/devices', '/api/fees', '/api/'];
function llmsBlock() {
  return C.ENDPOINTS.filter((e) => e.example && !NOCRAWL.includes(e.path)).map((e) => '- [' + e.what + '](' + C.SITE + e.example + ')' + (e.fields ? ': ' + e.fields : '')).join('\n')
    + '\n- MCP server for agents: ' + C.MCP.url + ' (`' + MCP_CMD + '`)';
}
// a file's block between <!--gen:api--> and <!--/gen--> replaced
function splice(text, block, file) {
  const re = /(<!--gen:api-->\n)[\s\S]*?(\n?<!--\/gen-->)/;
  if (!re.test(text)) throw new Error(file + ': no <!--gen:api--> ... <!--/gen--> block');
  return text.replace(re, (m, a, b) => a + block + '\n' + b.replace(/^\n/, ''));
}

function want() {
  return {
    [OUT.md]: md(),
    [OUT.skill]: skill(),
    [OUT.page]: splice(fs.readFileSync(OUT.page, 'utf8'), page(), 'api.html'),
    [OUT.llms]: splice(fs.readFileSync(OUT.llms, 'utf8'), llmsBlock(), 'llms.txt'),
  };
}
if (require.main === module) {
  const w = want(), check = process.argv.includes('--check');
  let stale = 0;
  for (const [f, text] of Object.entries(w)) {
    const now = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (now === text) continue;
    stale++;
    if (check) console.log('stale: ' + path.relative(REPO, f));
    else { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); console.log('wrote ' + path.relative(REPO, f)); }
  }
  if (check && stale) { console.log('run: node bitcoin/puzzle/tools/apidoc.js'); process.exit(1); }
  if (!stale) console.log('up to date');
}
module.exports = { want, OUT };
