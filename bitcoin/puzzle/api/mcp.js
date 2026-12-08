// The MCP server (POST /mcp: Streamable HTTP, stateless, JSON-RPC, read-only), its tools described in
// web/apicat.js. Each tool reads the API's own public GET endpoints over loopback, so its answers are the API's,
// with its caches. The same protocol as the explorer's and the pool's (beam/explorer/api/server.js).
'use strict';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// o: { cat: web/apicat.js, base: the API's own address (http://127.0.0.1:<port>), version(): the release or null }
function createMcp(o) {
  const C = o.cat;
  // An endpoint's answer, kept for its cache time (apicat's `cache`, at least 2 s): many calls at once ask the API
  // once (a request on its way is shared). Each caller gets its own copy (a tool may cut it)
  const memo = new Map();
  const ttlOf = (path) => { const e = C.ENDPOINTS.find((x) => x.path === path.split('?')[0]); return Math.max(2, (e && e.cache) || 0) * 1000; };
  function get(path) {
    const hit = memo.get(path);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.p.then((b) => JSON.parse(b));
    const p = (async () => {
      const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15000);
      try {
        const r = await fetch(o.base + path, { signal: ctl.signal });
        const text = await r.text(), body = (() => { try { return JSON.parse(text); } catch (_) { return null; } })();
        if (!r.ok && !(path === '/api/health' && r.status === 503)) throw new Error((body && body.error) || ('the API answered ' + r.status));
        return text;
      } finally { clearTimeout(t); }
    })();
    if (memo.size > 500) memo.clear();
    memo.set(path, { at: Date.now(), ttl: ttlOf(path), p });
    p.catch(() => memo.delete(path));
    return p.then((b) => JSON.parse(b));
  }
  const int = (v, lo, hi, d) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  const RUN = {
    puzzle_list: async (a) => {
      const d = await get('/api/puzzles'), st = a.status === 'open' || a.status === 'solved' ? a.status : 'all';
      return st === 'all' ? d : Object.assign({}, d, { puzzles: d.puzzles.filter((p) => !p.unread && p.status === st) });
    },
    puzzle_get: async (a) => {
      const n = Number(a.n);
      if (!Number.isInteger(n) || n < 1 || n > 160) throw new Error('n: a puzzle number 1 to 160');
      const d = await get('/api/puzzles/' + n), k = int(a.history_limit, 0, 1000, 50);
      if (Array.isArray(d.history)) { d.history_total = d.history.length; d.history = d.history.slice(0, k); }
      return d;
    },
    puzzle_radar: () => get('/api/events'),
    puzzle_knocks: (a) => get('/api/knocks?offset=' + int(a.offset, 0, 1e9, 0) + '&limit=' + int(a.limit, 1, 1000, 50)),
    puzzle_pool: () => get('/api/pool'),
    puzzle_pool_top: async (a) => { const d = await get('/api/pool/top'); d.players = (d.players || []).slice(0, int(a.limit, 1, 50, 50)); return d; },
    puzzle_pool_history: (a) => get('/api/pool/history?range=' + (['24h', '7d', '30d', 'all'].includes(a.range) ? a.range : '24h')),
    puzzle_pool_recent: () => get('/api/pool/recent'),
    puzzle_searcher: (a) => {
      if (typeof a.addr !== 'string' || !/^[A-Za-z0-9]{25,90}$/.test(a.addr)) throw new Error('addr: a Bitcoin payout address');
      return get('/api/pool/me?addr=' + encodeURIComponent(a.addr));
    },
    puzzle_finds: () => get('/api/pool/finds'),
    puzzle_bench: () => get('/api/bench'),
    puzzle_site: async () => {
      const [health, version, price] = await Promise.all([get('/api/health'), get('/api/version'), get('/api/price')]);
      return { health, version, price };
    },
  };
  const TOOLS = C.TOOLS.map((t) => ({ name: t.name, description: t.about,
    inputSchema: Object.assign({ type: 'object', properties: t.args }, t.required ? { required: t.required } : {}, { additionalProperties: false }),
    annotations: { readOnlyHint: true, openWorldHint: true } }));
  for (const t of TOOLS) if (!RUN[t.name]) throw new Error('mcp: no run for ' + t.name);

  async function call(msg) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id: msg && msg.id != null ? msg.id : null, error: { code, message } });
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'invalid request');
    const note = msg.id === undefined;
    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion;
        return reply({ protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
          serverInfo: { name: C.MCP.name, title: C.MCP.title, version: o.version() || 'dev' }, instructions: C.MCP.instructions });
      }
      case 'notifications/initialized': case 'notifications/cancelled': return null;
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: TOOLS });
      case 'tools/call': {
        // (a notification asks for no answer: nothing is run for it)
        if (note) return null;
        const name = msg.params && msg.params.name, run = RUN[name];
        if (!run || !TOOLS.some((t) => t.name === name)) return fail(-32602, 'unknown tool ' + name);
        const args = (msg.params && msg.params.arguments) || {};
        if (typeof args !== 'object' || Array.isArray(args)) return fail(-32602, 'arguments: an object');
        try {
          const out = await run(args);
          return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: Array.isArray(out) ? { items: out } : out, isError: false });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
        }
      }
      default: return note ? null : fail(-32601, 'method not found: ' + msg.method);
    }
  }
  // the HTTP side: POST JSON-RPC (one message or a batch); OPTIONS for browsers; anything else 405
  async function handle(req, res) {
    const head = { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    const out = (status, body, extra) => { res.writeHead(status, Object.assign({}, head, extra || {})); res.end(body === undefined ? '' : JSON.stringify(body)); };
    if (req.method === 'OPTIONS') return out(204, undefined, { 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Accept' });
    if (req.method !== 'POST') return out(405, { error: 'POST JSON-RPC to /mcp (MCP Streamable HTTP, stateless). Docs: ' + C.DOCS }, { allow: 'POST, OPTIONS' });
    // JSON only: a page elsewhere cannot send a "simple" text/plain POST here without the browser asking first
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return out(415, { error: 'Content-Type: application/json' });
    const parts = [];
    let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 65536) return out(413, { error: 'too large' }); parts.push(chunk); }
    let msg;
    try { msg = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch (_) { return out(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
    if (Array.isArray(msg)) {
      // a batch (older protocols; 2025-06-18 has none): at most 3 messages, one tool call among them, so one request
      // through nginx's zone is never many reads
      if (msg.length > 3 || msg.filter((m) => m && m.method === 'tools/call').length > 1) return out(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'a batch: at most 3 messages, one tools/call' } });
      const all = (await Promise.all(msg.map(call))).filter(Boolean);
      return all.length ? out(200, all) : out(202);
    }
    const r = await call(msg);
    return r ? out(200, r) : out(202);
  }
  return { handle, call, tools: TOOLS };
}

module.exports = { createMcp, PROTOCOLS };
