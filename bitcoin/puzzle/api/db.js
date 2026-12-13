// pool.db's upkeep: what the file holds, a copy of it taken while the API runs, and the file rewritten small.
//   node api/db.js [DATA_DIR]                 every table and index: its size, how full its pages are, its rows
//   node api/db.js [DATA_DIR] backup <file>   a whole, compact copy of the database as of one moment, the API running
//   node api/db.js [DATA_DIR] vacuum          the file rewritten without its empty room: only with the API stopped
// backup: VACUUM INTO, one read transaction. It reads a snapshot, so the API's writes neither wait for it nor start it
// again (sqlite3's `.backup` from another process starts again at every write of the API and never ends under load);
// written under another name, checked, synced, then renamed: <file> is never half a copy.
// vacuum: SQLite's VACUUM takes the write lock for as long as it runs (every lease and report would fail meanwhile),
// so it is refused while another process has the database open. pool.js runs the same at a start, once, after the
// check keys moved out of the lease rows (compact(); README, Deploy).
'use strict';
const fs = require('fs');
const path = require('path');

const MB = 1048576;
const one = (db, sql) => Object.values(db.prepare(sql).get())[0];
// the file's size as the database counts it (pages), what its pages hold (dbstat reads every page: seconds on a file
// of gigabytes), and the pages free for the next writes
function sizes(db) {
  const page = one(db, 'PRAGMA page_size');
  return { file: one(db, 'PRAGMA page_count') * page, free: one(db, 'PRAGMA freelist_count') * page, used: one(db, 'SELECT COALESCE(SUM(pgsize - unused), 0) FROM dbstat') };
}
// the room a VACUUM needs in `dir`, for a database holding `used` bytes: its copy (SQLite's temporary file, put in
// `dir`: the container's /tmp is memory) and the WAL the copy is written back through. Each is somewhat more than
// `used` (the pages made anew are not full to the last byte, the WAL adds a header a page), and a VACUUM that runs
// out of disk halfway leaves its WAL behind until the next checkpoint: a quarter over each, and 128 MB
const vacuumRoom = (used) => 2.5 * used + 128 * MB;
const freeIn = (dir) => { try { const f = fs.statfsSync(dir); return f.bavail * f.bsize; } catch (_) { return Infinity; } };
// VACUUM, its temporary file in `dir`; the WAL emptied after it. All or nothing: cut off (a stop, a full disk), the
// database is as it was. Returns the sizes before and after, and the seconds it took
function vacuum(db, dir) {
  const page = one(db, 'PRAGMA page_size'), was = one(db, 'PRAGMA page_count') * page, t0 = process.hrtime.bigint();
  // (deprecated in SQLite, yet its only way to say where at run time: SQLITE_TMPDIR is read once, when the library starts)
  db.exec(`PRAGMA temp_store_directory = '${path.resolve(dir).replace(/'/g, "''")}'`);
  try { db.exec('VACUUM'); } catch (e) {
    // cut off (a full disk): what it wrote into the WAL so far is dropped with it, the file given back at once
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) { /* the next checkpoint does it */ }
    throw e;
  } finally { db.exec("PRAGMA temp_store_directory = ''"); }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  return { was, now: one(db, 'PRAGMA page_count') * page, s: Number(process.hrtime.bigint() - t0) / 1e9 };
}
// a copy of the database as of now in `file` (not there yet, or a copy made here before: replaced)
function backup(db, file) {
  const out = path.resolve(file), tmp = out + '.part';
  fs.rmSync(tmp, { force: true });
  const t0 = process.hrtime.bigint();
  try {
    // SQLite makes the file by the umask: the owner's only from its first byte (it holds what pool.db holds)
    const mask = process.umask(0o077);
    try { db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`); } finally { process.umask(mask); }
    const { DatabaseSync } = require('node:sqlite');
    const copy = new DatabaseSync(tmp, { readOnly: true });
    let bad;
    try { bad = copy.prepare('PRAGMA quick_check').all().map((r) => Object.values(r)[0]).filter((x) => x !== 'ok'); } finally { copy.close(); }
    if (bad.length) throw new Error('the copy does not pass its check: ' + bad.slice(0, 3).join('; '));
    // VACUUM INTO does not sync what it wrote: synced here, so a copy that has its name is whole on the disk
    const fd = fs.openSync(tmp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, out);
    // the new name too (where a directory can be synced: not on every system)
    try { const dfd = fs.openSync(path.dirname(out), 'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); } } catch (_) { /* the copy itself is synced */ }
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return { file: out, bytes: fs.statSync(out).size, s: Number(process.hrtime.bigint() - t0) / 1e9 };
}

module.exports = { sizes, vacuum, vacuumRoom, freeIn, backup };

if (require.main === module) {
  const { DatabaseSync } = require('node:sqlite');
  const { table } = require('./report.js');
  const CMDS = ['stat', 'backup', 'vacuum'], args = process.argv.slice(2);
  const dir = args.length && !CMDS.includes(args[0]) ? args.shift() : process.env.DATA_DIR || path.join(__dirname, 'data');
  const cmd = args.shift() || 'stat', file = path.join(dir, 'pool.db');
  const mb = (b) => (b / MB).toFixed(1) + ' MB';
  const fail = (msg) => { console.error(msg); process.exit(1); };
  if (!CMDS.includes(cmd) || (cmd === 'backup') !== (args.length === 1)) fail('node api/db.js [DATA_DIR] [stat | backup <file> | vacuum]');
  if (!fs.existsSync(file)) fail('no database at ' + file);
  if (cmd === 'stat') {
    const db = new DatabaseSync(file, { readOnly: true });
    const s = sizes(db);
    console.log(`pool.db: ${mb(s.file)} in the file, ${mb(s.used)} in use, ${mb(s.free)} in free pages (taken by the next writes), ${mb(s.file - s.used - s.free)} empty room inside used pages\n`);
    const kind = new Map(db.prepare('SELECT name, type, tbl_name FROM sqlite_master').all().map((r) => [r.name, r.type === 'index' ? 'index of ' + r.tbl_name : r.type]));
    table(['name', 'what', 'MB', 'pages', 'full %', 'rows or entries'], db.prepare(`SELECT name, SUM(pgsize) AS size, COUNT(*) AS pages, SUM(pgsize - unused) AS used, SUM(CASE WHEN pagetype = 'leaf' THEN ncell ELSE 0 END) AS cells
      FROM dbstat GROUP BY name ORDER BY size DESC`).all().map((r) => [r.name, kind.get(r.name) || 'table', (r.size / MB).toFixed(1), r.pages, Math.round(100 * r.used / r.size), r.cells]));
    if (kind.has('lease_checks')) {
      const n = (sql) => one(db, sql);
      console.log(`\nleases: ${db.prepare('SELECT status, COUNT(*) AS n FROM leases GROUP BY status ORDER BY n DESC').all().map((r) => r.n + ' ' + r.status).join(', ') || 'none'}`);
      console.log(`check keys kept (lease_checks): ${n('SELECT COUNT(*) FROM lease_checks')} rows; of a lease no longer open ${n("SELECT COUNT(*) FROM lease_checks WHERE id NOT IN (SELECT id FROM leases WHERE status = 'open')")}, open leases without ${n("SELECT COUNT(*) FROM leases WHERE status = 'open' AND id NOT IN (SELECT id FROM lease_checks)")}, lease rows still holding theirs the old way ${n('SELECT COUNT(*) FROM leases WHERE checks IS NOT NULL')} (each 0 but in the moment of a write; the API sets them right at its start and once a day)`);
    } else console.log('\nthis database is from a build that kept the check keys in the lease rows: the first start of this build moves them out and rewrites the file');
    db.close();
  } else if (cmd === 'backup') {
    const db = new DatabaseSync(file, { readOnly: true });
    try { const r = backup(db, args[0]); console.log(`${r.file}: ${mb(r.bytes)}, a whole copy as of when it began, checked and synced, in ${r.s.toFixed(1)} s`); } catch (e) { fail('backup: ' + e.message); } finally { db.close(); }
  } else {
    const db = new DatabaseSync(file);
    // alone with the file, or not at all: in exclusive mode the lock is refused while any other process has the
    // database open, the API even when idle
    try { db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT'); } catch (e) { fail('vacuum: another process has the database open (' + e.message + '): stop the API first, it would fail every lease and report while the file is rewritten'); }
    const s = sizes(db), free = freeIn(dir);
    if (free < vacuumRoom(s.used)) fail(`vacuum: ${mb(free)} free in ${dir}, ${mb(vacuumRoom(s.used))} needed (the copy and its way back): left as it is`);
    try {
      const r = vacuum(db, dir);
      if (one(db, "SELECT COUNT(*) FROM sqlite_master WHERE name = 'meta'")) db.exec("UPDATE meta SET v = 'done' WHERE k = 'vacuum' AND v = 'due'");
      console.log(`pool.db rewritten: ${mb(r.was)} -> ${mb(r.now)} in ${r.s.toFixed(1)} s`);
    } catch (e) { fail('vacuum: ' + e.message + ' (the database is as it was)'); } finally { db.close(); }
  }
}
