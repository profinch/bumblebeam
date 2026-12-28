/* The public read API of puzzle.bumblebeam.org, described once: the API serves its index (/api/), its OpenAPI
   (/api/openapi.json), the list in its 404 and the MCP server's tools (/mcp) from this; tools/apidoc.js writes
   API.md, the /api page's endpoint list and the agents' skill from it (tests/apidoc.test.js holds them to it).
   Node and browser alike (BBApiCat). Every GET here is open, CORS *, cached for `cache` seconds. */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.BBApiCat = make();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var SITE = 'https://puzzle.bumblebeam.org';
  // param: { name, in: 'path' | 'query', type, about, enum?, example? }
  function p(name, where, type, about, more) { var o = { name: name, in: where, type: type, about: about }; for (var k in more || {}) o[k] = more[k]; return o; }
  // group, path, what it answers (one line), its main fields, params, cache (s), example URL, the MCP tool reading it
  var ENDPOINTS = [
    { group: 'Puzzles', path: '/api/puzzles', what: 'All 160 puzzles, live from a Bitcoin node',
      fields: '`updated`, `tip` (block height), `btc_usd`, `target` (the pool\'s puzzle), `open`, `open_btc`, `solved`, `unread` (addresses not read yet), `puzzles[]`: `n`, `address`, `range` {from, to}, `balance` (BTC), `status` (open or solved), `solved` {time, txid, height, amount}, `exposed` (public key on the chain), `claiming` (a spend waiting in the mempool), `unread`',
      params: [], cache: 20, example: '/api/puzzles', tool: 'puzzle_list' },
    { group: 'Puzzles', path: '/api/puzzles/{n}', what: 'One puzzle, with every transaction of its address',
      fields: 'the same as one entry of `/api/puzzles`, and `history[]`: `txid`, `time`, `height`, `in`, `out` (BTC), `note` (a knock\'s approved note)',
      params: [p('n', 'path', 'integer', 'the puzzle\'s number, 1 to 160', { example: 71 })], cache: 20, example: '/api/puzzles/71', tool: 'puzzle_get' },
    { group: 'Puzzles', path: '/api/puzzles/{n}/utxos', what: 'The unspent outputs of a puzzle\'s address (asks the node each time)',
      fields: '`address`, `utxos[]`: `txid`, `vout`, `value` (sats), `confirmed`',
      params: [p('n', 'path', 'integer', 'the puzzle\'s number, 1 to 160', { example: 71 })], cache: 10, example: '/api/puzzles/71/utxos' },
    { group: 'Puzzles', path: '/api/events', what: 'The radar: the last 100 solves, spends waiting in the mempool, public keys revealed, top-ups',
      fields: '`events[]`: `time`, `kind` (solved, claiming, exposed, topup, target), `n`, and what the kind adds (`txid`, `delta`, `from`, `to`)', params: [], cache: 20, example: '/api/events', tool: 'puzzle_radar' },
    { group: 'Puzzles', path: '/api/knocks', what: 'Knocks: small payments into open puzzle addresses, with the notes approved to show',
      fields: '`total`, `offset`, `knocks[]`: `n`, `time`, `sats`, `txid`, `note`',
      params: [p('offset', 'query', 'integer', 'skip this many, newest first (default 0)'), p('limit', 'query', 'integer', '1 to 1000 (default 1000)')], cache: 30, example: '/api/knocks?limit=20', tool: 'puzzle_knocks' },
    { group: 'Pool', path: '/api/pool', what: 'The pool: the puzzle it searches, keys and pieces done, speed, searchers, the split of a prize',
      fields: '`puzzle`, `address`, `chunk_keys`, `chunks_total`, `chunks_done` (whole pieces), `slices_done` (slices of a piece searched by slow devices), `slice_keys`, `keys_done` (both), `share_done`, `ranges` (only while the pool hands out work by ranges: `keys` of one, `total`, `opened`, `done`), `speed` (keys/s), `active` (devices searching), `players`, `players_week`, `found`, `shuffle`, `prize_btc`, `finder_btc` (the finder\'s bonus), `work_btc` (the work part, shared by the top `work_top` searchers of the puzzle by keys checked), `work_top`, `early_bird` (whether new searchers still get the Early bird badge), `early_bird_keys` (the keys checked it takes), `payout_address` (the pool\'s, which also takes donations: /donate), `checks_mean`, `lease_minutes`, `release`',
      params: [], cache: 5, example: '/api/pool', tool: 'puzzle_pool' },
    { group: 'Pool', path: '/api/pool/top', what: 'The top 50 searchers of the puzzle searched now by keys checked on it (each puzzle counts from zero), and what a find now would pay each',
      fields: '`puzzle`, `work_btc`, `players[]`: `addr`, `chunks` (pieces), `slices`, `keys` (on this puzzle), `keys_all` (over all puzzles), `share_sats` (its share of the work part if the key were found now), `refs` (invited), `last`, `early` (when it got the Early bird badge, or null), `speed` (keys/s now, 0 when not searching)', params: [], cache: 30, example: '/api/pool/top', tool: 'puzzle_pool_top' },
    { group: 'Pool', path: '/api/pool/history', what: 'The pool\'s speed over time, from finished pieces',
      fields: '`range`, `step` (s), `points[]`: [unix time, keys/s]',
      params: [p('range', 'query', 'string', 'how far back (default 24h)', { enum: ['24h', '7d', '30d', 'all'] })], cache: 60, example: '/api/pool/history?range=7d', tool: 'puzzle_pool_history' },
    { group: 'Pool', path: '/api/pool/recent', what: 'The latest pieces finished or failed, runs of slices finished (each its own row), single slices finished (one row a searcher and hour) and new searchers: 30 at most, each kind its share (18 pieces, 6 runs, 2 slice hours, 2 failed, 2 new searchers)',
      fields: '`events[]`: `t`, `kind` (piece, run: a run of slices in one lease, slices: an hour\'s single slices, failed, joined), `addr`, `puzzle`, `keys`, `rate`, `n` (slices; pieces, when one lease held several)', params: [], cache: 10, example: '/api/pool/recent', tool: 'puzzle_pool_recent' },
    { group: 'Pool', path: '/api/pool/me', what: 'One searcher by payout address: keys checked, pieces, rank, its place and share on the puzzle searched now, who invited them and whom they invited',
      fields: '`rank`, `keys`, `chunks`, `slices` (over all puzzles), `puzzle`, `puzzle_keys`, `puzzle_rank` (on the puzzle searched now, or null), `share_sats` (its share of the work part if the key were found now), `first`, `last`, `speed` (keys/s now), `early` (when it got the Early bird badge, or null), `ref`, `refs`, `ref_keys`, `referrals[]`, `merged[]` (addresses merged into it: `addr`, `at`, `keys`), `merged_into`, `merged_at` (only for an address merged into another: where its work counts now, and since when)',
      params: [p('addr', 'query', 'string', 'the searcher\'s Bitcoin payout address', { example: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' })], cache: 0, example: '/api/pool/me?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', tool: 'puzzle_searcher' },
    { group: 'Pool', path: '/api/pool/me/history', what: 'One searcher\'s speed over time, from the pieces credited to the address on every device (as /api/pool/history for the pool)',
      fields: '`range`, `step` (s), `points[]`: [time, keys/s] (a bucket still running: over the part gone by), `at`, `now`: [time, keys/s live]',
      params: [p('addr', 'query', 'string', 'the searcher\'s Bitcoin payout address', { example: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), p('range', 'query', 'string', 'the chart\'s range', { enum: ['24h', '7d', '30d', 'all'], example: '24h' })], cache: 0, example: '/api/pool/me/history?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4&range=24h' },
    { group: 'Pool', path: '/api/pool/me/devices', what: 'One searcher\'s devices (browsers, cards of the native client, boards) of the last 24 hours: each one\'s card, worker name and live speed. Public, as every number of an address',
      fields: '`devices[]`: `id`, `worker` (its name: bbsearch --worker, a board\'s name, a browser\'s; or null), `app` (bbsearch 0.3.2, bbsearch-cpu 0.3.4, 3BMiner 1.3.3, Chrome…), `gpu` (the card, a board\'s model, or CPU: bbsearch-cpu, a browser\'s slices), `speed` (keys/s now), `pieces`, `slices`, `keys` (last 24 h), `last`',
      params: [p('addr', 'query', 'string', 'the searcher\'s Bitcoin payout address', { example: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' })], cache: 0, example: '/api/pool/me/devices?addr=bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' },
    { group: 'Pool', path: '/api/pool/merges', what: 'Every merge of two addresses of one owner (the work of one moved to the other for good), newest first, each with the message both addresses signed and their signatures (65-byte "sign message" or BIP-322), so anyone can check them. 500 a page',
      fields: '`merges[]`: `from`, `to` (where its work counts now), `signed_to` (the address the signatures name: `to` too, unless that one was merged on later), `at`, `keys`, `pieces`, `slices` (what moved), `message` (the text signed), `sig_from`, `sig_to`; `page`, `more` (a next page)',
      params: [p('page', 'query', 'integer', 'the page, from 0 (default 0)')], cache: 30, example: '/api/pool/merges' },
    { group: 'Pool', path: '/api/pool/merge', what: 'Before a merge: what would move from one address to another and the exact message both must sign (the merge itself: POST the same with `sig_from` and `sig_to`)',
      fields: '`from`, `to`, `message`, `keys`, `chunks`, `slices`; 404 when `from` has no credited work, 409 when either was merged already',
      params: [p('from', 'query', 'string', 'the address whose work moves', { example: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }), p('to', 'query', 'string', 'the address kept', { example: 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3' })], cache: 0 },
    { group: 'Pool', path: '/api/pool/finds', what: 'Every find of the pool once its claim is in a block: the commitment made at the moment of the find, and the key, salt and claim once 6 blocks deep',
      fields: '`finds[]`: `puzzle`, `address`, `payout`, `source` (pool, play, lucky), `commitment`, `created`, `status`, `ots`, and once published `key`, `salt`, `piece`, `coins`, `finder_sats` (the finder\'s output: the bonus and its own work share), `shares[]` (the work part the claim pays: `addr`, `keys`, `sats`; null for a find from before it), `txids`, `spend`, `receipt`', params: [], cache: 30, example: '/api/pool/finds', tool: 'puzzle_finds' },
    { group: 'Pool', path: '/api/pool/finds/{commitment}.ots', what: 'A find\'s OpenTimestamps file (binary)',
      fields: 'the .ots file', params: [p('commitment', 'path', 'string', 'the find\'s commitment, 64 hex digits')], cache: 30, example: null },
    { group: 'Pool', path: '/api/pool/live', what: 'The same as /api/pool, pushed as Server-Sent Events; with feed=1 also the latest events as they change',
      fields: 'an event stream of /api/pool bodies; with feed=1 also `event: recent`: /api/pool/recent\'s body (its latest 30 events) as the stream opens, then only the events new or changed since the last one (at most 8, `delta`: true)', params: [p('feed', 'query', 'string', '1: also the latest events (event recent)', { enum: ['1'] })], cache: 0, example: null },
    { group: 'Site', path: '/api/bench', what: 'Benchmark results by device: keys per second, timed by the server',
      fields: '`rows[]`: `gpu`, `kind` (gpu or cpu), `runs`, `best`, `median` (keys/s)', params: [], cache: 30, example: '/api/bench', tool: 'puzzle_bench' },
    { group: 'Site', path: '/api/price', what: 'The price of one bitcoin in US dollars, from the node\'s price feed',
      fields: '`usd`, `time`', params: [], cache: 60, example: '/api/price', tool: 'puzzle_site' },
    { group: 'Site', path: '/api/fees', what: 'The node\'s recommended fee rates (sat/vB)',
      fields: '`fastestFee`, `halfHourFee`, `hourFee`, `economyFee`, `minimumFee`', params: [], cache: 30, example: '/api/fees' },
    { group: 'Site', path: '/api/address/{address}', what: 'Whether a Bitcoin address has been used (20 lookups a minute per client)',
      fields: '`address`, `tx_count`', params: [p('address', 'path', 'string', 'a Bitcoin mainnet address')], cache: 60, example: null },
    { group: 'Site', path: '/api/health', what: 'Whether the data is fresh: 200 while the node was read in the last five minutes, else 503',
      fields: '`ok`, `last_poll`, `last_ok`, `error`, `tip`', params: [], cache: 0, example: '/api/health', tool: 'puzzle_site' },
    { group: 'Site', path: '/api/version', what: 'What runs: the site\'s release and commit (every file checkable on /verify), the API\'s own',
      fields: '`release`, `web` {version, commit, built, files}, `api` {version, commit, code}, `started_at`', params: [], cache: 30, example: '/api/version', tool: 'puzzle_site' },
    { group: 'Site', path: '/api/', what: 'This list, as JSON: every endpoint, the OpenAPI and the MCP server',
      fields: '`name`, `docs`, `openapi`, `mcp`, `endpoints[]`', params: [], cache: 300, example: '/api/' },
    { group: 'Site', path: '/api/openapi.json', what: 'The API as OpenAPI 3.1', fields: 'OpenAPI', params: [], cache: 300, example: '/api/openapi.json' },
  ];
  // the MCP server's tools: name, what it answers, its arguments (JSON Schema properties), required
  var TOOLS = [
    { name: 'puzzle_list', about: 'All 160 Bitcoin puzzles (the 1000 BTC puzzle) live from BumbleBeam\'s Bitcoin node: address, key range, balance in BTC, open or solved (when, in which transaction), whether the public key is on the chain. `status` keeps only the open or the solved ones.',
      args: { status: { type: 'string', enum: ['all', 'open', 'solved'], description: 'which puzzles (default all)' } } },
    { name: 'puzzle_get', about: 'One Bitcoin puzzle by number (1-160): its address, key range [2^(n-1), 2^n - 1], balance, status, how it was solved, and every transaction of its address (`history`, newest first; `history_limit` keeps that many).',
      args: { n: { type: 'integer', minimum: 1, maximum: 160, description: 'the puzzle\'s number' }, history_limit: { type: 'integer', minimum: 0, maximum: 1000, description: 'how many transactions (default 50)' } }, required: ['n'] },
    { name: 'puzzle_radar', about: 'The latest events of the Bitcoin puzzle: solves, spends waiting in the mempool, public keys revealed, top-ups.', args: {} },
    { name: 'puzzle_knocks', about: 'Knocks: small payments into open puzzle addresses, newest first, with the notes the site shows.',
      args: { offset: { type: 'integer', minimum: 0, description: 'skip this many (default 0)' }, limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'how many (default 50)' } } },
    { name: 'puzzle_pool', about: 'The BumbleBeam pool that searches the easiest open Bitcoin puzzle on its searchers\' devices: the puzzle, keys checked, share of the keyspace done, speed in keys/s, devices searching, searchers, and the split of a prize (`finder_btc` to the finder and `work_btc` to the top `work_top` searchers by keys checked, of `prize_btc`).', args: {} },
    { name: 'puzzle_pool_top', about: 'The top searchers of the puzzle the pool searches now, by keys checked on it: payout address, pieces, keys, the share of the work part a find now would pay, invited, last seen.',
      args: { limit: { type: 'integer', minimum: 1, maximum: 50, description: 'how many (default 50)' } } },
    { name: 'puzzle_pool_history', about: 'The pool\'s speed over time (keys/s), from finished pieces.',
      args: { range: { type: 'string', enum: ['24h', '7d', '30d', 'all'], description: 'how far back (default 24h)' } } },
    { name: 'puzzle_pool_recent', about: 'The latest pieces finished or failed in the pool, and new searchers.', args: {} },
    { name: 'puzzle_searcher', about: 'One searcher of the pool by Bitcoin payout address: keys checked, pieces, rank, its place and share of the work part on the puzzle searched now, first and last piece, who invited them and whom they invited.',
      args: { addr: { type: 'string', description: 'the searcher\'s Bitcoin payout address' } }, required: ['addr'] },
    { name: 'puzzle_finds', about: 'Every key the pool found once its claim is in a block: the commitment made at the moment of the find (OpenTimestamps), and the key, salt and claim once 6 blocks deep.', args: {} },
    { name: 'puzzle_bench', about: 'Benchmark results by device: how many Bitcoin keys per second graphics cards and processors check in a browser, timed by the server.', args: {} },
    { name: 'puzzle_site', about: 'The site itself: whether its data is fresh (health), the release and commit it runs (checkable file by file on https://puzzle.bumblebeam.org/verify), and the BTC price in USD.', args: {} },
  ];
  var MCP = { url: SITE + '/mcp', name: 'bumblebeam-puzzle', title: 'BumbleBeam Puzzle: the Bitcoin puzzle and its pool',
    instructions: 'Read-only tools for the Bitcoin puzzle (the 1000 BTC puzzle of 2015: 160 addresses, the key of #n in [2^(n-1), 2^n - 1]) read live from BumbleBeam\'s Bitcoin node, and for the BumbleBeam pool that searches the easiest open puzzle on its searchers\' devices. Amounts are in BTC unless a field says sats; times are unix seconds. Prizes and statuses change: quote them with the answer\'s `updated` time.' };
  var DOCS = 'https://github.com/profinch/bumblebeam/blob/main/bitcoin/puzzle/API.md';

  // the index (/api/)
  function index(release) {
    return { name: 'BumbleBeam Puzzle API', release: release || null, page: SITE + '/api', docs: DOCS, openapi: SITE + '/api/openapi.json', mcp: MCP.url, llms: SITE + '/llms.txt',
      cors: '*', limits: 'about 10 requests a second per client network',
      endpoints: ENDPOINTS.map(function (e) { return { path: e.path, what: e.what, params: e.params.map(function (x) { return x.name; }), cache: e.cache }; }) };
  }
  // OpenAPI 3.1
  function openapi(release) {
    var paths = {};
    ENDPOINTS.forEach(function (e) {
      if (e.path === '/api/openapi.json') return;
      paths[e.path] = { get: { summary: e.what, description: 'Fields: ' + e.fields.replace(/`/g, ''),
        parameters: e.params.map(function (x) { var s = { type: x.type }; if (x.enum) s.enum = x.enum; return { name: x.name, in: x.in, required: x.in === 'path' || (/^\/api\/pool\/me/.test(e.path) && x.name === 'addr'), description: x.about, schema: s }; }),
        responses: { 200: { description: e.path === '/api/pool/live' ? 'text/event-stream' : /\.ots$/.test(e.path) ? 'the .ots file' : 'JSON' }, 400: { description: 'a bad parameter' }, 404: { description: 'not found' }, 429: { description: 'too many requests' }, 503: { description: 'starting: the node not read yet' } } } };
    });
    return { openapi: '3.1.0', info: { title: 'BumbleBeam Puzzle API', version: release || 'dev',
      description: 'The Bitcoin puzzle (the 1000 BTC puzzle) live from a Bitcoin node, and the BumbleBeam pool that searches it in browsers. Read-only, no key, CORS *, about 10 requests a second per client. Amounts in BTC unless a field says sats; times in unix seconds. MCP: ' + MCP.url + '.' },
      servers: [{ url: SITE }], externalDocs: { url: DOCS }, paths: paths };
  }
  return { SITE: SITE, ENDPOINTS: ENDPOINTS, TOOLS: TOOLS, MCP: MCP, DOCS: DOCS, index: index, openapi: openapi };
});
