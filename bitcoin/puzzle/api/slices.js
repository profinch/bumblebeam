// The slices' owner tools, from pool.db alone (pool.js's slices: a piece cut into 512 for slow devices).
//   node api/slices.js status [DATA_DIR]     split pieces, open slices, subretry, subkeyed
//   node api/slices.js unsplit [DATA_DIR]    before going back to a pool without slices: every unfinished split piece
//                                            goes back whole (to `retry`), its slices' rows with it
// unsplit is for a rollback only, with the API stopped and POOL_SLICES=0 for the last lease's life before it (an old
// pool reading a slice lease would take it for its whole piece). It refuses while a slice lease is open. A split piece
// with a slice holding a find's key (`subkeyed`) is left as it is: searching it whole would hand that key out. Slices
// credited stay credited (totals, searchers); their piece is searched again whole: double work, never a hole.
'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const cmd = process.argv[2], dir = process.argv[3] || process.env.DATA_DIR || path.join(__dirname, 'data');
if (cmd !== 'status' && cmd !== 'unsplit') { console.error('usage: node api/slices.js status|unsplit [DATA_DIR]'); process.exit(2); }
const db = new DatabaseSync(path.join(dir, 'pool.db'), { readOnly: cmd === 'status' });
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'splits'").get()) { console.log('no slices in this database'); process.exit(0); }
const n = (sql, ...v) => db.prepare(sql).get(...v).n;
const openSlices = n("SELECT COUNT(*) AS n FROM leases WHERE status = 'open' AND sub IS NOT NULL");

if (cmd === 'status') {
  console.log(`split pieces ${n('SELECT COUNT(*) AS n FROM splits')}, still handing out slices ${n('SELECT COUNT(*) AS n FROM splits WHERE next < 512')}, every slice handed out but not all credited ${n('SELECT COUNT(*) AS n FROM splits WHERE next >= 512 AND done < 512')}`);
  console.log(`slice leases open ${openSlices}, slices waiting in subretry ${n('SELECT COUNT(*) AS n FROM subretry')}, slices holding a find's key ${n('SELECT COUNT(*) AS n FROM subkeyed')}`);
  process.exit(0);
}
if (openSlices) { console.error(`${openSlices} slice leases are open: set POOL_SLICES=0 and wait until none is (at most ~7 h), with the API stopped for the unsplit`); process.exit(1); }
db.exec('BEGIN IMMEDIATE');
try {
  const rows = db.prepare('SELECT puzzle, chunk, done FROM splits WHERE done < 512').all();
  let back = 0, kept = 0;
  for (const s of rows) {
    if (n('SELECT COUNT(*) AS n FROM subkeyed WHERE puzzle = ? AND chunk = ?', s.puzzle, s.chunk)) { kept++; continue; }
    db.prepare('INSERT OR IGNORE INTO retry (puzzle, chunk) VALUES (?, ?)').run(s.puzzle, s.chunk);
    db.prepare('DELETE FROM subretry WHERE puzzle = ? AND chunk = ?').run(s.puzzle, s.chunk);
    db.prepare('DELETE FROM splits WHERE puzzle = ? AND chunk = ?').run(s.puzzle, s.chunk);
    back++;
  }
  db.exec('COMMIT');
  console.log(`${back} unfinished split pieces back to retry whole; ${kept} kept (a slice holds a find's key); finished splits stay`);
} catch (e) { db.exec('ROLLBACK'); throw e; }
