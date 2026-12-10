// The slices' state, from pool.db alone (pool.js's slices: a piece cut into 512 for slow devices), read only.
//   node api/slices.js [DATA_DIR]     split pieces, open slices, subretry, subkeyed
// There is no way back to a build without slices once they ran: that build would take every credited slice for its
// whole piece (credit, totals and the limits wrong, a redo taking back pieces never credited). Turning them off is
// POOL_SLICES=0 on this build or a later one: no new slices, the open split waits for the next time (FLOWS §10).
'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const dir = process.argv[2] || process.env.DATA_DIR || path.join(__dirname, 'data');
const db = new DatabaseSync(path.join(dir, 'pool.db'), { readOnly: true });
if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'splits'").get()) { console.log('no slices in this database'); process.exit(0); }
const n = (sql) => db.prepare(sql).get().n;
console.log(`split pieces ${n('SELECT COUNT(*) AS n FROM splits')}, still handing out slices ${n('SELECT COUNT(*) AS n FROM splits WHERE next < 512')}, every slice handed out but not all credited ${n('SELECT COUNT(*) AS n FROM splits WHERE next >= 512 AND done < 512')}`);
console.log(`slice leases open ${n("SELECT COUNT(*) AS n FROM leases WHERE status = 'open' AND sub IS NOT NULL")}, slices waiting in subretry ${n('SELECT COUNT(*) AS n FROM subretry')}, slices holding a find's key ${n('SELECT COUNT(*) AS n FROM subkeyed')}`);
