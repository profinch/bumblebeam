// The dash stats, GET /dash/stats, and the owner's decision on a knock note, POST /dash/knocks/approve, on a listener
// of its own (server.js): for the owner's dashboard, behind a bearer token, never through puzzle-web. Counts and
// statuses only (README, Dash stats): no key, salt, commitment, payout address, client or network hash, lease id,
// transaction or IP; what is read here is counted, not passed on. Two exceptions: `knocks`, the knock notes with their
// txid and puzzle (public on chain), for the owner to approve or hide; and GET /dash/searchers, every searcher's payout
// address with its keys and pieces (the public top's columns, for all of them), for the owner's own labels.
'use strict';
const crypto = require('crypto');
const report = require('./report.js');
const { envNum } = require('./finds.js');

// a body made at most once in CACHE_MS, however often it is asked for
const CACHE_MS = 15000;
const TOKEN_MIN = 32;
// POST /dash/knocks/approve's body
const BODY_MAX = 1024;
// GET /dash/searchers: at most this many, by keys checked
const SEARCHERS_MAX = 5000;

// { port, token } from the env, or null (off) unless both DASH_PORT and DASH_TOKEN are set; a bad one throws,
// naming it (server.js refuses to start). Port 0: one the system picks (tests)
function dashSettings(env) {
  const set = (k) => String(env[k] || '').trim() !== '';
  if (!set('DASH_PORT') || !set('DASH_TOKEN')) return null;
  const port = envNum('DASH_PORT', 0, 0, 65535, true), token = String(env.DASH_TOKEN);
  // a short or spaced token is a typo or a guessable one: refused, its length said, never the token
  if (token.length < TOKEN_MIN || /\s/.test(token)) throw new Error(`DASH_TOKEN (PUZZLE_DASH_TOKEN in .env) must be ${TOKEN_MIN} characters or more, without spaces (it has ${token.length}): the dash stats are not served with it`);
  return { port, token };
}

// o: { token, pool (pool.js createPool), health() (server.js: node, telegram, started_at, version),
//   knocks() (server.js dashKnocks: { waiting, approved, total_with_text, approved_recent }),
//   decide(txid, approve) (server.js decideKnock: the knocks block, or null for no such knock note) }
function createDash(o) {
  const want = crypto.createHash('sha256').update(o.token).digest();
  // both sides hashed first: timingSafeEqual needs equal lengths, and the time then says nothing of the token
  const authed = (req) => {
    const m = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''));
    return !!m && crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1]).digest(), want);
  };
  // the API process itself: its memory against node's heap limit (it restarts when the heap is full) and its time up
  const v8 = require('v8');
  function apiHealth() {
    const m = process.memoryUsage(), mb = (x) => Math.round(x / 1048576);
    return { heap_mb: mb(m.heapUsed), heap_limit_mb: mb(v8.getHeapStatistics().heap_size_limit), rss_mb: mb(m.rss), up_s: Math.round(process.uptime()) };
  }
  function build() {
    const P = o.pool, db = P.db, t = Math.floor(Date.now() / 1000), day = t - 86400;
    const s = P.stats(), a = P.dashStats(), f = P.finds.dashStats(), h = o.health();
    const faults = report.faultRows(db, new Date((t - 7 * 86400) * 1000).toISOString().slice(0, 10)).map((r) => Object.assign(
      { gpu: r.gpu, browser: r.browser, pieces: r.pieces, slices: r.slices || 0, networks: r.nets }, Object.fromEntries(report.FAULT_KEYS.map((k) => [k, r[k] || 0]))));
    const sus = report.suspectsSince(db, day), log = report.limitLog(db, day);
    const refused = (...kinds) => log.filter((r) => kinds.includes(r.kind)).length;
    return {
      v: 1, at: t,
      pool: {
        puzzle: s.puzzle, shuffle: s.shuffle ? { number: s.shuffle.number, of: s.shuffle.of, halving: s.shuffle.halving } : null,
        speed: s.speed, active: s.active, searchers: s.players, searchers_week: s.players_week,
        pieces: a.pieces, slices: a.slices, keys_done: a.keys_done, history: a.history,
      },
      faults,
      suspects: { pieces_24h: sus.pieces, events_24h: sus.events, by_gpu: sus.byGpu.map((r) => ({ gpu: r.gpu || 'unknown', pieces: r.pieces })) },
      // pool.js's kinds: rate (leases a minute), live and live_all (live pages: busy); no refusal of its own for keys
      limits: {
        refused: { open: refused('open'), minute: refused('rate'), slices: refused('slices'), back: refused('back'), keys: null, busy: refused('live', 'live_all') },
        networks_at_cap: new Set(log.filter((r) => r.kind === 'open').map((r) => r.client)).size,
      },
      finds: f.finds, vault: f.vault,
      // the devices of this hour and the last, by app
      devices: a.devices,
      health: { node: h.node, slipstream: f.slipstream, telegram: h.telegram, quiet: a.quiet, started_at: h.started_at, version: h.version, release: h.release, api: apiHealth() },
      // v1's extra field: the knock notes the site does not show (waiting), and the last ones it does
      knocks: o.knocks ? o.knocks() : null,
    };
  }
  // every searcher, ranked as the public top (keys, pieces, the address): address, keys, pieces, first and last seen,
  // who invited them and how many they invited
  function searchers() {
    const rows = o.pool.db.prepare('SELECT p.addr, p.chunks, p.slices, p.keys, p.first, p.last, p.ref, p.early, (SELECT COUNT(*) FROM players r WHERE r.ref = p.addr) AS refs FROM players p ORDER BY p.keys DESC, p.chunks DESC, p.addr LIMIT ?').all(SEARCHERS_MAX);
    return { v: 1, at: Math.floor(Date.now() / 1000), searchers: rows.map((r) => ({ addr: r.addr, keys: r.keys, pieces: r.chunks, slices: r.slices || 0, first: r.first, last: r.last, ref: r.ref || null, refs: r.refs, early: r.early || null })) };
  }
  let cache = null, cacheS = null;
  function send(res, status, text, extra) {
    res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, extra || {}));
    res.end(text);
  }
  // POST /dash/knocks/approve: {"txid": "<64 hex>", "approve": true|false}, application/json, at most 1 KiB; exactly
  // these two keys, else 400; no knock with a note under that txid: 404. Answers the knocks block as it is now
  function approve(req, res) {
    const bad = (why) => send(res, 400, JSON.stringify({ error: why }));
    if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] || ''))) { req.resume(); return bad('content-type must be application/json'); }
    const parts = [];
    let size = 0, over = false;
    req.on('data', (c) => { if (over) return; size += c.length; if (size > BODY_MAX) over = true; else parts.push(c); });
    req.on('error', () => { over = true; });
    req.on('end', () => {
      if (over) return bad('body over ' + BODY_MAX + ' bytes');
      let b;
      try { b = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (_) { return bad('body is not JSON'); }
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).sort().join() !== 'approve,txid'
        || typeof b.txid !== 'string' || !/^[0-9a-f]{64}$/.test(b.txid) || typeof b.approve !== 'boolean') return bad('body must be {"txid": "<64 lower-case hex>", "approve": true|false}');
      let k;
      try { k = o.decide ? o.decide(b.txid, b.approve) : null; } catch (e) {
        // 409: the decisions file is broken (server.js), said as it is; any other error (a write that failed) 500
        if (e && e.status === 409) return send(res, 409, JSON.stringify({ error: e.message }));
        console.error('dash knocks approve:', e); return send(res, 500, '{"error":"internal error"}');
      }
      if (!k) return send(res, 404, '{"error":"no knock note with this txid"}');
      cache = null;
      send(res, 200, JSON.stringify(k));
    });
  }
  // the token first: without it every path is 401, so nothing about this listener shows
  function handle(req, res) {
    if (!authed(req)) { req.resume(); return send(res, 401, '{"error":"unauthorized"}', { 'www-authenticate': 'Bearer' }); }
    const p = String(req.url).split('?')[0];
    if (p === '/dash/knocks/approve') {
      if (req.method !== 'POST') { req.resume(); return send(res, 405, '{"error":"POST only"}', { allow: 'POST' }); }
      return approve(req, res);
    }
    req.resume();
    if (p === '/dash/searchers') {
      if (req.method !== 'GET') return send(res, 405, '{"error":"GET only"}', { allow: 'GET' });
      try {
        if (!cacheS || Date.now() - cacheS.at >= CACHE_MS || Date.now() < cacheS.at) cacheS = { at: Date.now(), text: JSON.stringify(searchers()) };
      } catch (e) { console.error('dash searchers:', e); return send(res, 500, '{"error":"internal error"}'); }
      return send(res, 200, cacheS.text);
    }
    // the pieces given back, failed or searched again, the refusals and the suspects over the chart's range (24h, 7d,
    // 30d, all). all: since the start, which is what is kept (pieces and the limit log for kept_days, suspects all)
    if (p === '/dash/period') {
      if (req.method !== 'GET') return send(res, 405, '{"error":"GET only"}', { allow: 'GET' });
      const r = new URL(req.url, 'http://x').searchParams.get('range') || '24h';
      const SPAN = { '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400, all: null };
      if (!Object.hasOwn(SPAN, r)) return send(res, 400, '{"error":"range: 24h, 7d, 30d or all"}');
      try {
        const t = Math.floor(Date.now() / 1000), since = SPAN[r] == null ? 0 : t - SPAN[r], db = o.pool.db;
        const sus = report.suspectsSince(db, since), log = report.limitLog(db, since);
        const refused = (...kinds) => log.filter((x) => kinds.includes(x.kind)).length;
        const per = o.pool.dashPeriod(since);
        return send(res, 200, JSON.stringify({ v: 1, at: t, range: r, since, kept_days: o.pool.keepDays,
          pieces: { back: per.back, failed: per.failed, redo: per.redo }, slices: per.slices,
          limits: { refused: { open: refused('open'), minute: refused('rate'), slices: refused('slices'), back: refused('back'), keys: null, busy: refused('live', 'live_all') },
            networks_at_cap: new Set(log.filter((x) => x.kind === 'open').map((x) => x.client)).size },
          suspects: { pieces: sus.pieces, events: sus.events, by_gpu: sus.byGpu.map((x) => ({ gpu: x.gpu || 'unknown', pieces: x.pieces })) } }));
      } catch (e) { console.error('dash period:', e); return send(res, 500, '{"error":"internal error"}'); }
    }
    // the pool's speed over a range, as the public /api/pool/history (24h, 7d, 30d, all): the dash's chart switch
    if (p === '/dash/history') {
      if (req.method !== 'GET') return send(res, 405, '{"error":"GET only"}', { allow: 'GET' });
      const r = new URL(req.url, 'http://x').searchParams.get('range') || '24h';
      if (!['24h', '7d', '30d', 'all'].includes(r)) return send(res, 400, '{"error":"range: 24h, 7d, 30d or all"}');
      try { return send(res, 200, JSON.stringify(o.pool.history(r))); } catch (e) { console.error('dash history:', e); return send(res, 500, '{"error":"internal error"}'); }
    }
    if (p !== '/dash/stats') return send(res, 404, '{"error":"not found"}');
    if (req.method !== 'GET') return send(res, 405, '{"error":"GET only"}', { allow: 'GET' });
    try {
      if (!cache || Date.now() - cache.at >= CACHE_MS || Date.now() < cache.at) cache = { at: Date.now(), text: JSON.stringify(build()) };
    } catch (e) { console.error('dash stats:', e); return send(res, 500, '{"error":"internal error"}'); }
    send(res, 200, cache.text);
  }
  return { handle, build, searchers };
}

module.exports = { dashSettings, createDash, CACHE_MS, TOKEN_MIN, SEARCHERS_MAX };
