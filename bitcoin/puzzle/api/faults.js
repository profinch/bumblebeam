// What the searchers' engines ran into, from pool.db alone (fault_stats, sent with credited reports): per graphics
// card and browser, pieces credited, networks, and how many saw failed checks, repair passes, hard faults, step-downs,
// pauses, relapses (a hard fault within 30 min of a passed self-test that replayed the card's wrong keys: a fault the
// replay's one-step dispatch does not show). Statistics only: a card or browser with many troubles is one to look at.
// Networks are keyed hashes, never IPs.
// Then the suspect pieces (`suspects`, never dropped), per puzzle and per card: how many are in the retry list now,
// searched again and credited since, or neither. Read only: putting them back is the owner's call, by hand.
// Usage: node faults.js [DATA_DIR] [days, 30]
'use strict';
const { open, table, FAULT_KEYS: K, faultRows, hasSuspects, suspectsBy } = require('./report.js');

const { db, days } = open();
const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const rows = faultRows(db, since);
console.log(`Engine troubles over the last ${days} days, from credited reports: ${rows.reduce((a, r) => a + r.pieces, 0)} pieces and ${rows.reduce((a, r) => a + (r.slices || 0), 0)} slices, ${rows.length} card/browser pairs`);
console.log('Each count: total (networks that saw it). A count from one network can be one odd machine, or a lie: look at the networks\n');
if (rows.length) table(['card', 'browser', 'networks', 'pieces', 'slices', ...K], rows.map((r) => [r.gpu, r.browser, r.nets, r.pieces, r.slices || 0, ...K.map((k) => r[k] ? `${r[k]} (${r[k + '_nets']})` : '0')]));

if (hasSuspects(db)) {
  const events = db.prepare('SELECT COUNT(*) AS n FROM suspect_events').get().n;
  const p = suspectsBy(db, 'puzzle');
  console.log(`\nSuspect pieces: credited to a network and card that later reported wrong results (${events} such reports). Nothing acts on them`);
  if (p.length) {
    const rowOf = (r) => [r.k == null ? 'unknown' : r.k, r.n, r.nets, r.retry, r.again, r.rest];
    table(['puzzle', 'pieces', 'networks', 'in retry', 'credited again', 'neither'], p.map(rowOf));
    console.log('');
    table(['card', 'pieces', 'networks', 'in retry', 'credited again', 'neither'], suspectsBy(db, 'gpu').map(rowOf));
  }
}
