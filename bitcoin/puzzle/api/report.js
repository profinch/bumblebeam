// What faults.js, limits.js and the dash stats (dash.js) share: pool.db opened read-only from `node <script>
// [DATA_DIR] [days, 30]`, a plain-text table (numbers right-aligned), and the queries over pool.db's statistics
// tables, so each is written once
'use strict';
const path = require('path');

function open() {
  const { DatabaseSync } = require('node:sqlite');
  const dir = process.argv[2] || process.env.DATA_DIR || path.join(__dirname, 'data');
  const days = Number(process.argv[3] || 30);
  return { db: new DatabaseSync(path.join(dir, 'pool.db'), { readOnly: true }), days };
}
function table(head, rows) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const cell = (c, i) => (typeof c === 'number' ? String(c).padStart(w[i]) : String(c).padEnd(w[i]));
  const line = (r) => r.map(cell).join('  ');
  console.log(line(head));
  rows.forEach((r) => console.log(line(r)));
}

// ---------- fault_stats (pool.js countFaults) ----------
const FAULT_KEYS = ['checks', 'repairs', 'faults', 'steps', 'pauses', 'relapses'];
// per card and browser since `day` (YYYY-MM-DD): pieces, networks, and each count with the networks that saw it
// (k, k_nets). relapses is a newer column (pool.js adds it on start): 0 until then
function faultRows(db, day) {
  const has = new Set(db.prepare('PRAGMA table_info(fault_stats)').all().map((c) => c.name)), col = (k) => (has.has(k) ? k : '0');
  return db.prepare(`SELECT gpu, browser, COUNT(DISTINCT client) AS nets, SUM(pieces) AS pieces, SUM(${col('slices')}) AS slices,
    ${FAULT_KEYS.map((k) => `SUM(${col(k)}) AS ${k}, COUNT(DISTINCT CASE WHEN ${col(k)} > 0 THEN client END) AS ${k}_nets`).join(', ')}
    FROM fault_stats WHERE day >= ? GROUP BY gpu, browser ORDER BY faults DESC, checks DESC, pieces DESC`).all(day);
}

// ---------- suspects (pool.js flagSuspects): a newer table, made by pool.js on start ----------
const hasSuspects = (db) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'suspects'").get();
// per `key` (puzzle or gpu): pieces (a pack counts as all of its own), networks, in the retry list now, credited again since (a done lease of it
// finished after the suspect one), neither
function suspectsBy(db, key) {
  return db.prepare(`WITH latest AS (SELECT l.puzzle, l.chunk, MAX(l.done_at) AS t FROM leases l WHERE l.status = 'done'
      AND EXISTS (SELECT 1 FROM suspects s WHERE s.puzzle = l.puzzle AND s.chunk = l.chunk) GROUP BY l.puzzle, l.chunk),
    x AS (SELECT s.*, COALESCE(s.pn, 1) AS pcs, (EXISTS (SELECT 1 FROM retry r WHERE r.puzzle = s.puzzle AND r.chunk = s.chunk)
        -- (a piece of an opened range is free in the range's bits, not in retry: sent back and not searched since)
        OR (EXISTS (SELECT 1 FROM leases b WHERE b.id = s.lease AND b.status = 'redo') AND NOT COALESCE(a.t > s.done_at, 0))) AS inr, COALESCE(a.t > s.done_at, 0) AS again
      FROM suspects s LEFT JOIN latest a ON a.puzzle = s.puzzle AND a.chunk = s.chunk)
    SELECT ${key} AS k, SUM(pcs) AS n, COUNT(DISTINCT client) AS nets, SUM(inr * pcs) AS retry, SUM(again * pcs) AS again, SUM((NOT inr AND NOT again) * pcs) AS rest
    FROM x GROUP BY ${key} ORDER BY n DESC`).all();
}
// reports of wrong results since t (s), and the pieces first listed since t, in all and per card
function suspectsSince(db, t) {
  if (!hasSuspects(db)) return { events: 0, pieces: 0, byGpu: [] };
  const byGpu = db.prepare('SELECT gpu, SUM(COALESCE(pn, 1)) AS pieces FROM suspects WHERE flagged_at >= ? GROUP BY gpu ORDER BY pieces DESC').all(t);
  return { events: db.prepare('SELECT COUNT(*) AS n FROM suspect_events WHERE t >= ?').get(t).n,
    pieces: byGpu.reduce((a, r) => a + r.pieces, 0), byGpu };
}

// ---------- limit_log (pool.js refused) ----------
// the refusals after t (s): kind 'open', 'rate', 'back', 'live' or 'live_all'; client a keyed network hash
const limitLog = (db, t) => db.prepare('SELECT t, kind, client, addr, open_client, open_addr FROM limit_log WHERE t > ?').all(t);

module.exports = { open, table, FAULT_KEYS, faultRows, hasSuspects, suspectsBy, suspectsSince, limitLog };
