// What the searchers' engines ran into, from pool.db alone (fault_stats, sent with credited reports): per graphics
// card and browser, pieces credited, networks, and how many saw failed checks, repair passes, hard faults, step-downs,
// pauses, relapses (a hard fault within 30 min of a passed self-test that replayed the card's wrong keys: a fault the
// replay's one-step dispatch does not show). Statistics only: a card or browser with many troubles is one to look at.
// Networks are keyed hashes, never IPs.
// Then the suspect pieces (`suspects`, never dropped), per puzzle and per card: how many are in the retry list now,
// searched again and credited since, or neither. Read only: putting them back is the owner's call, by hand.
// Usage: node faults.js [DATA_DIR] [days, 30]
'use strict';
const { open, table } = require('./report.js');

const { db, days } = open();
const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
// relapses: a newer column, added by pool.js on start; 0 until then
const has = new Set(db.prepare('PRAGMA table_info(fault_stats)').all().map((c) => c.name));
const K = ['checks', 'repairs', 'faults', 'steps', 'pauses', 'relapses'], col = (k) => (has.has(k) ? k : '0');

const rows = db.prepare(`SELECT gpu, browser, COUNT(DISTINCT client) AS nets, SUM(pieces) AS pieces,
  ${K.map((k) => `SUM(${col(k)}) AS ${k}, COUNT(DISTINCT CASE WHEN ${col(k)} > 0 THEN client END) AS ${k}_nets`).join(', ')}
  FROM fault_stats WHERE day >= ? GROUP BY gpu, browser ORDER BY faults DESC, checks DESC, pieces DESC`).all(since);
console.log(`Engine troubles over the last ${days} days, from credited reports: ${rows.reduce((a, r) => a + r.pieces, 0)} pieces, ${rows.length} card/browser pairs`);
console.log('Each count: total (networks that saw it). A count from one network can be one odd machine, or a lie: look at the networks\n');
if (rows.length) table(['card', 'browser', 'networks', 'pieces', ...K], rows.map((r) => [r.gpu, r.browser, r.nets, r.pieces, ...K.map((k) => r[k] ? `${r[k]} (${r[k + '_nets']})` : '0')]));

// suspects: a newer table, made by pool.js on start
if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'suspects'").get()) {
  // a piece credited again: a done lease of it finished after the suspect one (one walk over the done leases)
  const by = (key) => db.prepare(`WITH latest AS (SELECT l.puzzle, l.chunk, MAX(l.done_at) AS t FROM leases l WHERE l.status = 'done'
      AND EXISTS (SELECT 1 FROM suspects s WHERE s.puzzle = l.puzzle AND s.chunk = l.chunk) GROUP BY l.puzzle, l.chunk),
    x AS (SELECT s.*, EXISTS (SELECT 1 FROM retry r WHERE r.puzzle = s.puzzle AND r.chunk = s.chunk) AS inr, COALESCE(a.t > s.done_at, 0) AS again
      FROM suspects s LEFT JOIN latest a ON a.puzzle = s.puzzle AND a.chunk = s.chunk)
    SELECT ${key} AS k, COUNT(*) AS n, COUNT(DISTINCT client) AS nets, SUM(inr) AS retry, SUM(again) AS again, SUM(NOT inr AND NOT again) AS rest
    FROM x GROUP BY ${key} ORDER BY n DESC`).all();
  const events = db.prepare('SELECT COUNT(*) AS n FROM suspect_events').get().n;
  const p = by('puzzle');
  console.log(`\nSuspect pieces: credited to a network and card that later reported wrong results (${events} such reports). Nothing acts on them`);
  if (p.length) {
    const rowOf = (r) => [r.k == null ? 'unknown' : r.k, r.n, r.nets, r.retry, r.again, r.rest];
    table(['puzzle', 'pieces', 'networks', 'in retry', 'credited again', 'neither'], p.map(rowOf));
    console.log('');
    table(['card', 'pieces', 'networks', 'in retry', 'credited again', 'neither'], by('gpu').map(rowOf));
  }
}
