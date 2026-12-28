// Unit tests of api/ranges.js alone, on a database of its own: every piece handed out once and once only, packs aligned
// and of the size asked for, given back and redone pieces, the pieces from before ranges, and a cost that does not grow
// with the share done. Run: node bitcoin/puzzle/tests/ranges.test.js
'use strict';
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { createRanges, RANGE_PIECES } = require('../api/ranges.js');
let pass = 0, fail = 0;
const ok = (c, n, x) => { if (c) pass++; else fail++; console.log((c ? '  ok   ' : '  FAIL ') + n + (c || x === undefined ? '' : ' ' + JSON.stringify(x))); };

// a secret permutation by sorting: enough for small counts; for a large one, a multiplication (a permutation of 2^w)
function order(name, count) {
  const h = crypto.createHash('sha256').update(name).digest();
  if (count <= 65536n) {
    const a = Array.from({ length: Number(count) }, (_, i) => [crypto.createHash('md5').update(h).update(String(i)).digest('hex'), i]).sort((x, y) => (x[0] < y[0] ? -1 : 1));
    return { fwd: (x) => BigInt(a[Number(x)][1]) };
  }
  const m = h.readBigUInt64BE(0) | 1n, c = h.readBigUInt64BE(8);
  return { fwd: (x) => (x * m + c) % count };
}
function make(pieces, extra = {}) {
  const raw = new DatabaseSync(':memory:'), cache = new Map(), compile = raw.prepare.bind(raw);
  raw.prepare = (q) => { let s = cache.get(q); if (!s) cache.set(q, s = compile(q)); return s; };
  raw.exec("CREATE TABLE shuffles (puzzle INTEGER, idx INTEGER, height INTEGER, hash TEXT, counter INTEGER, PRIMARY KEY (puzzle, idx)); INSERT INTO shuffles VALUES (71, 1, 0, 'aa', 0)");
  const opts = Object.assign({ db: raw, pieces: () => BigInt(pieces), order, bytes: (name, n) => crypto.createCipheriv('aes-256-ctr', crypto.createHash('sha256').update(name).digest(), Buffer.alloc(16)).update(Buffer.alloc(n)), now: () => 1, randomInt: (n) => crypto.randomInt(n), open: 4,
    shuffle: (p) => raw.prepare('SELECT * FROM shuffles WHERE puzzle = ? ORDER BY idx DESC LIMIT 1').get(p) }, extra);
  return { db: raw, R: createRanges(opts), opts };
}

console.log('a puzzle with more ranges than a number holds');
{
  const { db, R } = make(2n ** 66n); // (#100: 2^99 keys, pieces of 2^33)
  let e = null; try { R.take(71, 1); } catch (x) { e = x; }
  ok(e && /more ranges than/.test(e.message), 'nothing handed out, an error');
  let s = null; try { s = R.stats(71); } catch (x) { s = x.message; }
  ok(s && s.total === 2 ** 54 && s.taken === 0, 'its numbers are still told', s);
  db.close();
  const y = make(2n ** 65n); // (#99: 2^53 ranges, the last is 2^53 - 1)
  let p = null; try { p = y.R.take(71, 1); } catch (x) { p = x.message; }
  ok(p && p.n === 1, 'the last puzzle that fits is handed out', String(p && p.n || p));
  y.db.close();
}

console.log('every piece once, packs of every size, to the very end');
{
  const N = 8 * RANGE_PIECES, { db, R } = make(N), seen = new Uint8Array(N);
  let twice = 0, crooked = 0, got = 0, p;
  while ((p = R.take(71, 1 << crypto.randomInt(8)))) {
    const c = Number(p.chunk);
    if (c % p.n || Math.floor(c / RANGE_PIECES) !== Math.floor((c + p.n - 1) / RANGE_PIECES)) crooked++;
    for (let i = c; i < c + p.n; i++) { if (seen[i]) twice++; seen[i] = 1; got++; }
    R.credit(71, p.chunk, p.n);
  }
  ok(got === N && !twice, 'all ' + N + ' pieces handed out, none twice', { got, twice });
  ok(!crooked, 'every pack aligned to its size and inside one range', crooked);
  const s = R.stats(71);
  ok(s.done === 8 && s.taken === 8 && s.working === 0, 'all 8 ranges done, no row left', s);
  ok(db.prepare('SELECT COUNT(*) AS n FROM ranges').get().n === 0 && db.prepare('SELECT COUNT(*) AS n FROM range_pages').get().n === 1, 'what stays is one page of bits');
}

console.log('given back, and taken back after the range was done');
{
  const { R } = make(RANGE_PIECES), all = [];
  let p;
  while ((p = R.take(71, 128))) all.push(p);
  ok(all.length === 32 && all.every((x) => x.n === 128), 'a range is 32 packs of 128');
  ok(R.take(71, 1) === null, 'nothing left to hand out');
  ok(R.giveBack(71, all[5].chunk, 128) === true, 'one given back');
  p = R.take(71, 128);
  ok(p && p.chunk === all[5].chunk && p.n === 128, '... goes out again');
  for (const x of all) R.credit(71, x.chunk, x.n);
  ok(R.stats(71).done === 1 && R.take(71, 1) === null, 'all credited: the range is done');
  R.credit(71, all[0].chunk, 128);
  ok(R.stats(71).done === 1, 'a second credit of a done range changes nothing');
  R.giveBack(71, all[7].chunk, 128);
  const s = R.stats(71);
  ok(s.done === 0 && s.working === 1 && s.free === 128 && s.pieces_done === RANGE_PIECES - 128, 'a redo opens it again, only those 128 free', s);
  p = R.take(71, 64);
  ok(p.n === 64 && p.chunk >= all[7].chunk && p.chunk < all[7].chunk + 128n, '... and they go out');
  R.credit(71, p.chunk, 64); p = R.take(71, 64); R.credit(71, p.chunk, 64);
  ok(R.stats(71).done === 1, '... and the range is done again');
}

console.log('small packs do not break up the large blocks');
{
  const { R } = make(4 * RANGE_PIECES, { open: 1 });
  const first = R.take(71, 1).chunk, near = [];
  for (let i = 0; i < 127; i++) near.push(R.take(71, 1).chunk);
  ok(near.every((c) => c / 128n === first / 128n), '128 single pieces come out of one block of 128');
  let n = 0;
  for (let i = 0; i < 31; i++) if (R.take(71, 128).n === 128) n++;
  ok(n === 31, 'the other 31 blocks still go out whole', n);
}

console.log('the order is secret: not the order of the keys, and another name gives another');
{
  const { R } = make(64 * RANGE_PIECES, { open: 1 }), a = [];
  for (let i = 0; i < 32; i++) a.push(Number(R.take(71, 128).chunk));
  let up = 0;
  for (let i = 1; i < a.length; i++) if (a[i] > a[i - 1]) up++;
  ok(up > 6 && up < 25, 'packs of a range come out of order (' + up + ' of 31 steps go up)', a);
}

console.log('pieces from before ranges');
{
  const old = new Map([['5', 'done'], ['6', 'out'], ['7', 'back']]), asked = [];
  const { R } = make(RANGE_PIECES, { legacy: (p, c) => { asked.push(c); const s = old.get(c) || null; if (s === 'back') old.delete(c); return s; } });
  ok(R.owns(71, 5n) === false && R.giveBack(71, 5n, 1) === false && R.credit(71, 5n, 1) === false, 'before its range is opened a piece is the old tables\'');
  const seen = new Set();
  let p;
  while ((p = R.take(71, 64))) for (let i = 0n; i < BigInt(p.n); i++) seen.add(Number(p.chunk + i));
  ok(asked.length === RANGE_PIECES && !seen.has(5) && !seen.has(6) && seen.has(7) && seen.size === RANGE_PIECES - 2, 'credited and open ones are not handed out again, one given back is');
  ok(R.owns(71, 5n) && R.stats(71).pieces_done === 1, 'the credited one counts as done');
  for (const c of seen) R.credit(71, BigInt(c), 1);
  ok(R.stats(71).done === 0, 'the range waits for the open one');
  R.credit(71, 6n, 1);
  ok(R.stats(71).done === 1, '... and is done with it');
}

console.log('a find\'s piece is never handed out, and a rollback leaves nothing behind');
{
  const { db, R } = make(RANGE_PIECES);
  R.take(71, 1);
  R.giveBack(71, 40n, 1); R.close(71, 40n, 1);
  db.exec('BEGIN'); const p = R.take(71, 128); db.exec('ROLLBACK');
  const free = R.stats(71).free;
  let q, hit = false, n = 0;
  while ((q = R.take(71, 128))) { n += q.n; if (q.chunk <= 40n && 40n < q.chunk + BigInt(q.n)) hit = true; }
  ok(!hit, 'the closed piece stayed in');
  ok(p.n === 128 && n === free, 'a pack rolled back with its lease is free again', { n, free });
}

console.log('a small puzzle: fewer pieces than one range');
{
  const { R } = make(16), seen = new Set();
  let p;
  while ((p = R.take(71, 128))) { for (let i = 0; i < p.n; i++) seen.add(Number(p.chunk) + i); R.credit(71, p.chunk, p.n); }
  ok(seen.size === 16 && R.stats(71).done === 1, 'all 16 pieces, in packs no larger than the puzzle');
}

console.log('the cost at 0 % and at 50 % of #71 done');
{
  const { db, R } = make(2n ** 37n, { open: 64 });
  const run = (n) => { let short = 0; const t = process.hrtime.bigint(); for (let i = 0; i < n; i++) { const w = [128, 64, 64, 1][i & 3], p = R.take(71, w); if (p.n < w) short++; R.credit(71, p.chunk, p.n); } return { ms: Number(process.hrtime.bigint() - t) / 1e6 / n, short }; };
  db.exec('BEGIN'); const a = run(3000); db.exec('COMMIT');
  // half of all the ranges done
  const half = Buffer.alloc(4096, 0x55);
  db.exec('DELETE FROM ranges; DELETE FROM range_pages');
  for (let i = 0; i < 1024; i++) db.prepare('INSERT INTO range_pages VALUES (71, ?, ?, ?)').run(i, half, half);
  db.exec('BEGIN'); const b = run(3000); db.exec('COMMIT');
  const mb = db.prepare('SELECT SUM(LENGTH(taken) + LENGTH(done)) AS n FROM range_pages').get().n / 1048576, rows = db.prepare('SELECT COUNT(*) AS n FROM ranges').get().n;
  console.log(`       a pack taken and credited: ${a.ms.toFixed(3)} ms at 0 %, ${b.ms.toFixed(3)} ms at 50 %; ${mb} MB of bits, ${rows} rows`);
  ok(mb <= 8 && rows <= 128, 'at 50 % the bits are 8 MB and the rows the ranges in work', { mb, rows });
  ok(b.ms < 5 && b.ms < 4 * a.ms + 1, 'and a pack costs about the same', { a, b });
  ok(a.short + b.short === 0, 'every pack of the size asked for', { a, b });
}

console.log('leftovers: thousands of ranges with one piece free (a big redo) neither slow a pack down nor make it smaller');
{
  const { db, R } = make(2n ** 37n, { open: 64 }), tx = (f) => { db.exec('BEGIN'); const v = f(); db.exec('COMMIT'); return v; };
  const time = () => { const t = performance.now(); let small = 0; tx(() => { for (let i = 0; i < 300; i++) if (R.take(71, 128).n < 128) small++; }); return { ms: (performance.now() - t) / 300, small }; };
  time();
  const few = time(), full = Buffer.alloc(512, 255); full[9] &= ~4;
  tx(() => { for (let r = 0; r < 20000; r++) db.prepare('INSERT OR IGNORE INTO ranges VALUES (71, ?, 1, 1, 0, 4095, ?, ?)').run(2 ** 24 + r, full, full); });
  const many = time();
  ok(many.small === 0 && many.ms < 3 * few.ms + 1, `a pack of 128 each time, ${few.ms.toFixed(2)} ms without them, ${many.ms.toFixed(2)} ms with 20000`, { few, many });
  const one = tx(() => R.take(71, 1));
  ok(Number(one.chunk) >= 2 ** 24 * RANGE_PIECES && Number(one.chunk) < (2 ** 24 + 20000) * RANGE_PIECES, 'a single piece comes out of the leftovers');
}

console.log('a batch of changes: the same as one by one');
{
  const a = make(2 * RANGE_PIECES), b = make(2 * RANGE_PIECES), dump = (x) => JSON.stringify([x.db.prepare('SELECT r, free, big, ndone, hex(given) AS g, hex(done) AS d FROM ranges ORDER BY r').all(), x.db.prepare('SELECT page, hex(taken) AS t, hex(done) AS d FROM range_pages').all()]);
  for (const { db, R } of [a, b]) {
    db.exec('BEGIN'); while (R.take(71, 128)); for (let i = 0; i < 2 * RANGE_PIECES; i += 128) R.credit(71, BigInt(i), 128); db.exec('COMMIT');
  }
  const back = Array.from({ length: 500 }, () => BigInt(crypto.randomInt(2 * RANGE_PIECES))), run = (R) => { for (const c of back) R.giveBack(71, c, 1); R.close(71, back[0], 1); for (const c of back.slice(100, 200)) R.credit(71, c, 1); };
  run(a.R); b.R.batch(() => run(b.R));
  ok(dump(a) === dump(b) && a.R.stats(71).working === 2, 'ranges done before, given back, closed and credited');
  const before = dump(b); let threw = false;
  b.db.exec('BEGIN'); try { b.R.batch(() => { b.R.giveBack(71, 1n, 1); throw new Error('x'); }); } catch (_) { threw = true; } b.db.exec('ROLLBACK');
  ok(threw && dump(b) === before && b.R.batch(() => 5) === 5, 'one that throws leaves nothing behind');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
