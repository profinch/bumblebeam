// puzzle.bumblebeam.org API: the 160 puzzle addresses read from the node's esplora-style REST API, the radar
// (solved, exposed, claiming, top-ups; optional Telegram), knocks, the benchmark, and the pool (pool.js).
// Node 22.13+ (node:sqlite without a flag), no dependencies. Endpoints and env: see README.
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// required by a test, not run: only its pure helpers, nothing started
if (require.main !== module) { module.exports = { startedText }; return; }

const PORT = Number(process.env.PORT || 8080);
const NODE_API = (process.env.NODE_API || '').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || '/data';
// SQLite's temporary files (a large sort, BPRX shadow mode's freeze of a week) on the data disk, never the container's
// /tmp (a tmpfs counted against its memory): SQLite reads the variable once, before the first database is opened
{ const t = process.env.SQLITE_TMPDIR || path.join(DATA_DIR, 'tmp'); try { fs.mkdirSync(t, { recursive: true }); process.env.SQLITE_TMPDIR = t; } catch (e) { console.error('server: no ' + t + ' for SQLite\'s temporary files: ' + e.message); } }
const POLL_MS = Number(process.env.POLL_SECONDS || 60) * 1000;
// a node read, headers and body, ends after this (an address's history pages get twice as long)
const NODE_TIMEOUT_MS = Number(process.env.NODE_TIMEOUT_SECONDS || 30) * 1000;
// an address's mempool txs when the node's own lists do not show its spend (see mempoolTxs): public Esplora-style
// APIs, asked in turn (comma-separated)
const MEMPOOL_APIS = (process.env.MEMPOOL_API || 'https://mempool.space/api,https://blockstream.info/api').split(',').map((u) => u.trim().replace(/\/$/, '')).filter(Boolean);
const SOLVED_POLL_MS = 30 * 60 * 1000;
const TG_TOKEN = process.env.TG_BOT_TOKEN || '';
const TG_CHAT = process.env.TG_CHAT_ID || '';
const TG_OWNER = process.env.TG_OWNER_CHAT_ID || '';
// tests point it at a stand-in
const TG_API = (process.env.TG_API_URL || 'https://api.telegram.org').replace(/\/$/, '');
const PUBLIC = (process.env.PUBLIC_URL || 'https://puzzle.bumblebeam.org').replace(/\/$/, '');
const EXPLORER = (process.env.EXPLORER_URL || 'https://mempool.bumblebeam.org').replace(/\/$/, '');
const UA = 'bumblebeam-puzzle/1.0';

const PUZZLE_TX = '08389f34c98c606322740c0be6a7125d9860bb8d5cb182c02f98461e5fa6cd15';
const PUZZLES = 160;
const SAT = 1e8;

if (!NODE_API) { console.error('NODE_API is not set'); process.exit(1); }
// every file this process makes (state.json, pool.db, telegram.json, keys made on a first start) is the owner's only
process.umask(0o077);
// and older ones (pool.db and its -wal/-shm, the keys, state.json, the vault) closed too
(function closeData() {
  let names;
  try { names = fs.readdirSync(DATA_DIR, { recursive: true }); } catch (_) { return; } // a first start
  for (const p of [DATA_DIR].concat(names.map((n) => path.join(DATA_DIR, n)))) {
    try { const st = fs.lstatSync(p); if (st.isDirectory()) fs.chmodSync(p, 0o700); else if (st.isFile()) fs.chmodSync(p, 0o600); } catch (e) { console.error(`settings: ${p} cannot be closed to the owner (${e.message})`); }
  }
})();

// shared with the site: found next to this file in the image, or in ../web(/engine) in the repo
function load(name) {
  for (const p of [path.join(__dirname, name), path.join(__dirname, '../web/engine', name), path.join(__dirname, '../web', name)]) if (fs.existsSync(p)) return require(p);
  throw new Error(name + ' not found');
}
const SECP = load('secp.js');
const GPUNAME = load('gpuname.js');
const TXL = load('tx.js');
const KIT = load('claimkit.js');
const RENDER = load('render.js');
// the public read API, described once (its index, OpenAPI, the 404's list, the MCP server's tools)
const APICAT = load('apicat.js');
// the 160 addresses, built in (as the pages have them): the node's copy of the puzzle transaction is checked against
// them
load('puzzles.js');
const KNOWN = globalThis.BBPuzzles;
const WEB_URL = (process.env.PUZZLE_WEB_URL || 'http://puzzle-web:8080').replace(/\/$/, '');
const TEST_PUZZLE = Number(process.env.POOL_TEST_PUZZLE) || 0;
if (TEST_PUZZLE) console.log(`POOL_TEST_PUZZLE: the pool searches #${TEST_PUZZLE}, for tests only`);
// tests: POOL_TEST_PUZZLE or POOL_ALLOW_TEST_KEYS=1 (test keys allowed, no Telegram warning or "started" notice)
const TESTING = !!(TEST_PUZZLE || process.env.POOL_ALLOW_TEST_KEYS === '1');
// without them the owner's notices (finds, the vault, a crash) stay in this log: said loudly, the start not refused
const TG_NAMES = { token: 'TG_BOT_TOKEN (PUZZLE_TG_BOT_TOKEN in .env)',
  owner: 'TG_OWNER_CHAT_ID (PUZZLE_TG_OWNER_CHAT_ID in .env)', radar: 'TG_CHAT_ID (PUZZLE_TG_CHAT_ID in .env)' };
if (!TESTING && (!TG_TOKEN || !TG_OWNER)) {
  const unset = [!TG_TOKEN && TG_NAMES.token, !TG_OWNER && TG_NAMES.owner].filter(Boolean).join(' and ');
  console.error(`settings: !!! ${unset} not set: the owner's notices (finds, the vault, a crash) reach nobody, only `
    + 'this log');
}
// the code this process runs, for the "started" notice: its files' hash (the image has no version of its own)
const CODE_ID = (() => {
  try {
    const h = crypto.createHash('sha256');
    for (const n of fs.readdirSync(__dirname).filter((x) => x.endsWith('.js')).sort()) {
      h.update(n + '\0').update(fs.readFileSync(path.join(__dirname, n)));
    }
    return h.digest('hex').slice(0, 8);
  } catch (_) { return 'unknown'; }
})();

// ---------- the release served ----------
// puzzle-web's version.json (written at its build by web/release.js: the release, the commit, a sha256 of every file
// it serves), read every minute; this process's own from its image (PUZZLE_VERSION, PUZZLE_COMMIT: the CI's build args)
// and the hash of its code. /api/version tells them all, /api/pool the web's release (pool.js reloads an open searching
// page between two pieces once it is another). Locally (tests/serve.js has no version.json): null, nothing reloads
const RELEASE = { web: null, api: { version: process.env.PUZZLE_VERSION || 'dev', commit: process.env.PUZZLE_COMMIT || null, code: CODE_ID } };
async function readRelease() {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 3000);
  try {
    const r = await fetch(WEB_URL + '/_tpl/version.json', { signal: ctl.signal });
    const j = r.ok ? await r.json() : null;
    if (j && typeof j.version === 'string' && /^[\w.-]{1,40}$/.test(j.version)) {
      if (RELEASE.web && RELEASE.web.version !== j.version) pages.fresh();
      RELEASE.web = { version: j.version, commit: typeof j.commit === 'string' ? j.commit : null, built: typeof j.built === 'string' ? j.built : null,
        files: j.files && typeof j.files === 'object' ? Object.keys(j.files).length : 0 };
    } else if (r.status === 404) RELEASE.web = null;
  } catch (_) { /* puzzle-web not answering: the last one read stays */ } finally { clearTimeout(t); }
}

// ---------- node ----------
async function node(p, timeoutMs = NODE_TIMEOUT_MS) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(NODE_API + p, { signal: ctl.signal, headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error(`${p}: node answered ${r.status}`);
    const ct = r.headers.get('content-type') || '';
    // awaited here, so the timeout covers the body too (a body that stalls would hold the poll for good)
    return await (ct.includes('json') ? r.json() : r.text());
  } finally { clearTimeout(t); }
}

// all confirmed txs of an address, newest first, down to (not including) a txid we already have
async function newConfirmed(addr, knownIds) {
  const out = [];
  let after = '';
  for (let page = 0; page < 500; page++) {
    const txs = await node(`/address/${addr}/txs${after ? `?after_txid=${after}` : ''}`, 2 * NODE_TIMEOUT_MS);
    const conf = txs.filter((x) => x.status && x.status.confirmed);
    if (!conf.length) break;
    for (const x of conf) {
      if (knownIds.has(x.txid)) return out;
      out.push(x);
    }
    after = conf[conf.length - 1].txid;
    if (txs.length < 10) break;
  }
  return out;
}

// ---------- state ----------
// state.addr[n-1] = { address, txs: [{txid, time, height, in, out}] (in/out = sats to/from the address), checked }
const STATE_FILE = path.join(DATA_DIR, 'state.json');
let state = { puzzleTime: 0, addr: [], events: [], baseline: false, bench: [] };
(function loadState() {
  let text = null;
  try { text = fs.readFileSync(STATE_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return; // first start
    // not readable (permissions, disk): starting empty would write over it
    console.error(`state: ${STATE_FILE} cannot be read (${e.message}): refusing to start`);
    process.exit(1);
  }
  try { state = Object.assign(state, JSON.parse(text)); } catch (e) {
    // the radar's history, events and the benchmark table are lost from view, not from disk: the bad file is kept
    const bad = STATE_FILE + '.bad-' + Date.now();
    try { fs.copyFileSync(STATE_FILE, bad); } catch (e2) { console.error('state: the copy failed:', e2.message); }
    console.error(`state: !!! ${STATE_FILE} does not parse (${e.message}): starting with an empty state; the file is kept as ${bad}`);
  }
})();
// written whole or not at all, and on the disk: a temp file synced, then a rename and the directory synced
// (state.json, telegram.json)
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file + '.tmp', 'w', 0o600);
  try { fs.writeFileSync(fd, Buffer.from(data, 'utf8')); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(file + '.tmp', file);
  try { const d = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch (_) { /* not every system syncs a directory */ }
}
function saveNow() { writeAtomic(STATE_FILE, JSON.stringify(state)); }
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { saveNow(); } catch (e) { console.error('save:', e.message); } }, 2000);
}

// lastPoll: the last round, with errors or not; lastOk: the last good round (/api/health)
const live = { tip: null, btcUsd: null, pricesAt: 0, mempool: {}, lastPoll: 0, lastOk: 0, lastError: null, ready: false };

function slim(addr, x) {
  let i = 0, o = 0;
  for (const v of x.vin || []) if (v.prevout && v.prevout.scriptpubkey_address === addr) i += v.prevout.value;
  for (const v of x.vout || []) if (v.scriptpubkey_address === addr) o += v.value;
  return { txid: x.txid, time: x.status.block_time || 0, height: x.status.block_height || 0, in: o, out: i };
}

// solved: the first spend taking at least half (net of change); exposed: an earlier spend (public key on chain).
// Only txs after the puzzle transaction: #1 was used before
function analyse(n) {
  const a = state.addr[n - 1];
  const txs = a.txs.filter((t) => t.time >= state.puzzleTime).sort((x, y) => x.time - y.time || x.height - y.height);
  let bal = 0, peak = 0, solved = null, exposed = null;
  for (const t of txs) {
    const before = bal;
    bal += t.in - t.out;
    // by the net amount: solvers often send change back to the same address
    if (t.out > 0 && !solved) {
      if (before > 0 && t.out - t.in >= before * 0.5) solved = { time: t.time, txid: t.txid, height: t.height, amount: before };
      else if (!exposed) exposed = { time: t.time, txid: t.txid };
    }
    peak = Math.max(peak, bal);
  }
  // a spend shortly before the solve is the solver's own (splitting, testing the key), not an earlier exposure
  if (solved && exposed && solved.time - exposed.time < 86400) exposed = null;
  const mp = live.mempool[a.address] || null;
  return {
    n,
    address: a.address,
    bits: n,
    range: { from: n === 1 ? '1' : '2^' + (n - 1), to: '2^' + n + ' - 1' },
    balance: bal / SAT,
    peak: peak / SAT,
    status: solved || bal <= 0 ? 'solved' : 'open',
    solved: solved ? { time: solved.time, txid: solved.txid, height: solved.height, amount: solved.amount / SAT } : null,
    exposed: exposed ? { time: exposed.time, txid: exposed.txid } : null,
    claiming: mp && mp.spending ? { txid: mp.txid, seen: mp.seen } : null,
    txs: txs.length,
    ...(unread(n) ? { unread: true } : {}),
  };
}

// an address never read (a first start, or one the node keeps failing on): what it holds is unknown. Its puzzle is
// never solved for the pool or /solo, and never a target; nor is any puzzle after it (it may be the one)
const unread = (n) => !(state.addr[n - 1] && state.addr[n - 1].checked);
function snapshot() {
  const list = [];
  for (let n = 1; n <= state.addr.length; n++) list.push(analyse(n));
  const open = list.filter((p) => p.status === 'open');
  const first = list.findIndex((p) => unread(p.n)), upTo = first < 0 ? list.length : first;
  // the pool's targets: the open puzzles with a hidden public key, up to the first address not read yet; the target
  // is the smallest
  const targets = list.slice(0, upTo).filter((p) => p.status === 'open' && !p.exposed).map((p) => p.n);
  return {
    updated: live.lastPoll ? Math.floor(live.lastPoll / 1000) : null,
    tip: live.tip,
    btc_usd: live.btcUsd,
    target: targets.length ? targets[0] : null,
    // the pool skips past a puzzle whose find's claim is mined (pool.js target)
    targets,
    // addresses not read yet: a puzzle among them shows as solved with nothing on it until it is read
    unread: list.filter((p) => unread(p.n)).length,
    open: open.length,
    open_btc: Math.round(open.reduce((s, p) => s + p.balance, 0) * SAT) / SAT,
    solved: list.length - open.length,
    puzzles: list,
  };
}

// ---------- knocks ----------
// knocks: payments under 0.01 BTC into an open puzzle address with nothing going out; larger ones are radar top-ups
const KNOCK_MAX = 0.01 * SAT;
// OP_RETURN notes are shown only for txids approved: in knock-notes.json (a reviewed commit) or by the owner from the
// dashboard (POST /dash/knocks/approve, kept in DATA_DIR/knock-approvals.json), less those the owner hid there (a
// knock-notes.json one too)
let APPROVED = new Set();
try { APPROVED = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'knock-notes.json'), 'utf8')).approved || []); } catch (e) { console.error('knock-notes.json:', e.message); }
const DECIDED_FILE = path.join(DATA_DIR, 'knock-approvals.json');
// `broken`: knock-approvals.json is there but cannot be read or parsed. Then no note at all is shown (fail closed: a
// note the owner hid must not come back), the owner told once (Telegram, critical, at the start), the dash stats say
// `decisions_broken`, and no decision is taken (409) until the owner fixes or removes the file and restarts
const DECIDED = { approved: new Set(), hidden: new Set(), broken: null };
(function loadDecided() {
  let text;
  try { text = fs.readFileSync(DECIDED_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return;
    DECIDED.broken = `it cannot be read (${e.code || e.message})`;
    console.error(`knock-approvals.json: !!! ${DECIDED.broken}: every knock note is off the site until it is fixed`);
    return;
  }
  try {
    const j = JSON.parse(text), hex = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('not an object');
    for (const k of ['approved', 'hidden']) for (const x of Array.isArray(j[k]) ? j[k] : []) if (hex(x)) DECIDED[k].add(x);
  } catch (e) {
    // kept aside, not written over by the next decision without a trace
    const bad = DECIDED_FILE + '.bad-' + Date.now();
    try { fs.copyFileSync(DECIDED_FILE, bad); } catch (_) { /* said below */ }
    DECIDED.approved.clear(); DECIDED.hidden.clear();
    DECIDED.broken = `it does not parse (${e.message}); a copy kept as ${path.basename(bad)}`;
    console.error(`knock-approvals.json: !!! ${DECIDED.broken}: every knock note is off the site until it is fixed`);
  }
})();
const noteShown = (txid) => !DECIDED.broken && (APPROVED.has(txid) || DECIDED.approved.has(txid)) && !DECIDED.hidden.has(txid);
// U+200B-U+200F, U+202A-U+202E, U+2066-U+2069, U+FEFF, U+061C: invisible and bidi controls (a note that reads one way
// and shows another); with C0, DEL and U+FFFD (not UTF-8) such a note is dropped, not cleaned
const NOTE_BAD = /[\u0000-\u001f\u007f\ufffd\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u061c]/;
function opReturnText(tx) {
  for (const o of tx.vout || []) {
    if (o.scriptpubkey_type !== 'op_return') continue;
    const hex = String(o.scriptpubkey_asm || '').split(' ').filter((p) => !p.startsWith('OP_') && /^[0-9a-f]+$/.test(p)).join('');
    const text = Buffer.from(hex, 'hex').toString('utf8');
    if (text && text.length <= 80 && !NOTE_BAD.test(text)) return text.trim();
  }
  return '';
}
async function refreshNotes() {
  state.notes = state.notes || {};
  const todo = [];
  // knocks on open puzzles first, then small payments to any puzzle address; 40 node reads a round
  for (const k of knocks(0, 100000).knocks) if (!(k.txid in state.notes) && !todo.includes(k.txid)) todo.push(k.txid);
  for (const a of state.addr) {
    if (todo.length >= 40) break;
    for (const t of a.txs) if (t.time >= state.puzzleTime && t.out === 0 && t.in > 0 && t.in < KNOCK_MAX && !(t.txid in state.notes) && !todo.includes(t.txid)) todo.push(t.txid);
  }
  for (const txid of todo.slice(0, 40)) {
    try {
      const text = opReturnText(await node(`/tx/${txid}`));
      state.notes[txid] = text;
      if (text && !noteShown(txid)) console.log('knock note waiting for approval:', txid, JSON.stringify(text));
    } catch (e) { break; }
  }
}
function history(n) {
  return state.addr[n - 1].txs.filter((t) => t.time >= state.puzzleTime).map((t) => {
    const note = noteShown(t.txid) && state.notes && state.notes[t.txid];
    return Object.assign({ txid: t.txid, time: t.time, height: t.height, in: t.in / SAT, out: t.out / SAT }, note ? { note } : {});
  });
}

function knocks(offset, limit) {
  const snap = prev || snapshot(), out = [];
  for (const p of snap.puzzles) {
    if (p.status !== 'open') continue;
    for (const t of state.addr[p.n - 1].txs) {
      if (t.time >= state.puzzleTime && t.out === 0 && t.in > 0 && t.in < KNOCK_MAX) {
        const note = noteShown(t.txid) && state.notes && state.notes[t.txid];
        out.push(Object.assign({ n: p.n, time: t.time, sats: t.in, txid: t.txid }, note ? { note } : {}));
      }
    }
  }
  out.sort((x, y) => y.time - x.time || x.n - y.n);
  return { total: out.length, offset, knocks: out.slice(offset, offset + limit) };
}
// for the dash stats (dash.js): the knock notes the site does not show, for the owner to read and approve or not
// (`hidden`: one the owner hid), and the last ones shown (to hide again). From state.notes only (no node read): every
// small payment into a puzzle address with a note, as refreshNotes finds them; newest first, at most 200 and 50, each
// text at most 300 characters (a plain string: the dashboard escapes it). No payer address: the txid and the puzzle
// are what the public knocks list shows already
const DASH_KNOCKS = 200, DASH_SHOWN = 50, DASH_NOTE_MAX = 300;
function noteKnocks() {
  const notes = state.notes || {}, out = [];
  state.addr.forEach((a, i) => {
    for (const t of a.txs) {
      if (!(t.time >= state.puzzleTime && t.out === 0 && t.in > 0 && t.in < KNOCK_MAX)) continue;
      const text = notes[t.txid];
      if (text) out.push({ txid: t.txid, puzzle: i + 1, time: t.time, sats: t.in, text: String(text).slice(0, DASH_NOTE_MAX) });
    }
  });
  return out.sort((x, y) => y.time - x.time || x.puzzle - y.puzzle);
}
function dashKnocks() {
  const all = noteKnocks(), shown = all.filter((k) => noteShown(k.txid));
  const waiting = all.filter((k) => !noteShown(k.txid)).map((k) => (DECIDED.hidden.has(k.txid) ? Object.assign(k, { hidden: true }) : k));
  return Object.assign({ waiting: waiting.slice(0, DASH_KNOCKS), approved: shown.length, total_with_text: all.length, approved_recent: shown.slice(0, DASH_SHOWN) },
    DECIDED.broken ? { decisions_broken: true } : {});
}
// the owner's decision from the dashboard (POST /dash/knocks/approve): approve shows the note on the site, a hide keeps
// it off (a knock-notes.json one too). Kept in knock-approvals.json (written whole); the pages filled in again at
// once (dash.js drops the stats' cache). null: no knock with a note under that txid (404); throws on a write that
// fails (500) or with the file broken (409), nothing changed
function decideKnock(txid, approve) {
  if (DECIDED.broken) throw Object.assign(new Error('knock-approvals.json cannot be read: fix or remove it and restart'), { status: 409 });
  if (!noteKnocks().some((k) => k.txid === txid)) return null;
  // the new sets written first; memory (and so the site) changes only once they are on the disk. A write that fails
  // throws: dash.js answers 500, nothing changed
  const next = { approved: new Set(DECIDED.approved), hidden: new Set(DECIDED.hidden) };
  next[approve ? 'approved' : 'hidden'].add(txid);
  next[approve ? 'hidden' : 'approved'].delete(txid);
  writeAtomic(DECIDED_FILE, JSON.stringify({ approved: [...next.approved].sort(), hidden: [...next.hidden].sort() }));
  DECIDED.approved = next.approved; DECIDED.hidden = next.hidden;
  console.log(`knock note ${approve ? 'approved' : 'hidden'} by the owner (dash): ${txid}`);
  pages.forget();
  return dashKnocks();
}

// ---------- radar ----------
const fmtBtc = (x) => (Math.round(x * 1e4) / 1e4).toString();
const T = {
  solved: (p) => `🧩 Puzzle #${p.n} is solved: ${fmtBtc(p.solved.amount)} BTC taken from ${p.address}`,
  claiming: (p) => `🚨 Puzzle #${p.n}: a transaction spending ${fmtBtc(p.balance)} BTC is in the mempool right now`,
  exposed: (p) => `🔑 Puzzle #${p.n}: its public key is now on the chain (kangaroo applies)`,
  topup: (p, d) => `➕ Puzzle #${p.n}: +${fmtBtc(d)} BTC, prize now ${fmtBtc(p.balance)} BTC`,
  target: (from, to) => `🎯 The pool target moves from #${from} to #${to}`,
};

// pending posts, awaited briefly on stop so a find's notice isn't lost
const tgPending = new Set();
// level: 'info' (an owner notice anyone could cause, e.g. a public key of a solved puzzle kept in the vault) or
// 'critical' (finds, claim trouble, reorganisations, the vault, a crash: every other owner notice)
function telegram(text, chat, level) {
  const p = tgSend(text, chat, level);
  tgPending.add(p);
  p.finally(() => tgPending.delete(p));
  return p;
}
// Posts an hour, whatever asks for them, so nothing outside can make the server flood Telegram: the radar's chat 30,
// the owner's 'info' notices 20, critical ones 100 (a reserve the others can't use up: in practice never dropped).
// What was dropped is said once in the owner's next post, or within 15 min. Kept in DATA_DIR/telegram.json, so a
// restart doesn't reset it; `once` holds when the crash and refused-start notices last went (at most one per 10 min)
const TG_LIMIT = { radar: 30, info: 20, critical: 100 }, TG_FILE = path.join(DATA_DIR, 'telegram.json');
let tgBook = { sent: { radar: [], info: [], critical: [] }, dropped: 0, once: {} };
// for the dash stats (memory only): posts dropped at a limit (times), and the last post that failed, until one goes
let tgDrops = [], tgLastError = null;
// read with care: a damaged book only loses the counts, never stops the server (or its refusal notice)
try {
  const b = JSON.parse(fs.readFileSync(TG_FILE, 'utf8')) || {}, nums = (a) => (Array.isArray(a) ? a.filter((x) => Number.isFinite(x)) : []);
  tgBook = { sent: Object.fromEntries(Object.keys(TG_LIMIT).map((k) => [k, nums(b.sent && b.sent[k])])),
    dropped: Number.isFinite(b.dropped) ? b.dropped : 0, once: {} };
  for (const k of ['crash', 'refused']) if (b.once && Number.isFinite(b.once[k])) tgBook.once[k] = b.once[k];
} catch (_) { /* none yet, or damaged: counts start again */ }
function tgKeep() {
  try { writeAtomic(TG_FILE, JSON.stringify(tgBook)); } catch (e) { console.error('telegram: its book:', e.message); }
}
function tgAllow(which) {
  // the last hour's; one dated in the future (a clock set back) counts too, but no longer than an hour from now
  const t = Date.now(), list = (tgBook.sent[which] = (tgBook.sent[which] || []).filter((x) => x - t < 3600000 && t - x < 3600000));
  if (list.length >= TG_LIMIT[which]) return false;
  list.push(t);
  return true;
}
// true once per `gap` seconds for `what` (a restart loop must not flood the owner)
function tgOnce(what, gap) {
  const t = Date.now();
  const last = tgBook.once[what] || 0;
  if (last <= t && t - last < gap * 1000) return false;
  tgBook.once[what] = t; tgKeep();
  return true;
}
setInterval(() => { if (tgBook.dropped) telegram('ℹ️ The hourly limit on owner notices was reached.', 'owner', 'critical'); }, 15 * 60000).unref();
async function tgSend(text, chat, level) {
  // radar posts go to the public chat with the site's link; owner notices (finds, vault) only to the owner's chat
  const owner = chat === 'owner', to = owner ? TG_OWNER : TG_CHAT;
  if (!TG_TOKEN || !to) return;
  const which = owner ? (level === 'info' ? 'info' : 'critical') : 'radar';
  if (!tgAllow(which)) {
    if (owner) tgBook.dropped++;
    tgDrops = tgDrops.filter((x) => Date.now() - x < 3600000).concat(Date.now());
    tgKeep();
    console.error(`telegram: ${TG_LIMIT[which]} ${which} posts this hour already: not sent${owner ? ` (${tgBook.dropped} owner notices dropped)` : ''}: ${text.slice(0, 80)}`);
    return;
  }
  if (owner && tgBook.dropped) { text += `\n(${tgBook.dropped} owner notice(s) dropped at the hourly limit before this one: see the server's log)`; tgBook.dropped = 0; }
  tgKeep();
  // three tries, 10 s each, 2 and 4 s apart: a network blip or a Telegram 5xx/429 must not lose a find's notice. A
  // refusal (another 4xx: a wrong token or chat) is not sent again
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((r) => setTimeout(r, 2000 * i));
    try {
      const r = await fetch(`${TG_API}/bot${TG_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: to, text: owner ? text : `${text}\n${PUBLIC}`, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) { tgLastError = null; return; }
      tgLastError = `${r.status < 500 && r.status !== 429 ? 'refused' : 'failed'} (${r.status})`;
      console.error('telegram:', r.status, (await r.text()).slice(0, 300));
      // a refusal is a setting: 401/404 the token, anything else the chat (not found, the bot blocked); a 400 may
      // also be the message itself (too long, bad text)
      if (r.status < 500 && r.status !== 429) {
        const chat = owner ? TG_NAMES.owner : TG_NAMES.radar;
        const bad = r.status === 401 || r.status === 404 ? TG_NAMES.token
          : r.status === 400 ? `${chat}, or the message itself may be refused (its text above)` : chat;
        console.error(`telegram: !!! ${owner ? 'an owner notice' : 'a radar post'} refused (${r.status}): check `
          + bad);
        return;
      }
    } catch (e) { tgLastError = 'no answer'; console.error('telegram:', e.message); }
  }
}

function event(kind, p, extra = {}) {
  const ev = Object.assign({ time: Math.floor(Date.now() / 1000), kind, n: p ? p.n : null }, extra);
  state.events.unshift(ev);
  state.events = state.events.slice(0, 200);
  save();
  console.log('event', JSON.stringify(ev));
  if (!state.baseline) return;
  const text = kind === 'target' ? T.target(extra.from, extra.to) : kind === 'topup' ? T.topup(p, extra.delta) : T[kind](p);
  telegram(text);
}

// The radar's last view: the pool's target and the puzzles it counts as solved (the pool and /solo). Made only once
// the target is known (every address up to it read): before that, a puzzle whose address failed would look solved
// and the pool would move past it. On start, from state.json when it knows the target already (a restart then needs
// no full round of reads before the pool hands out pieces)
const known = (snap) => snap.target !== null || !snap.unread;
let prev = null, prevFromDisk = false;
if (state.addr.length >= PUZZLES) { const s = snapshot(); if (known(s)) { prev = s; prevFromDisk = true; } }
function compare() {
  const now = snapshot();
  if (!known(now)) return now;
  if (prev) {
    for (const p of now.puzzles) {
      const q = prev.puzzles[p.n - 1];
      if (!q || q.unread) continue;
      if (p.status === 'solved' && q.status === 'open' && p.solved) event('solved', p, { txid: p.solved.txid, amount: p.solved.amount });
      // the mempool is not in state.json: a spend seen there before the restart was told then
      if (p.claiming && !q.claiming && p.status === 'open' && !prevFromDisk) event('claiming', p, { txid: p.claiming.txid, amount: p.balance });
      if (p.exposed && !q.exposed && p.status === 'open') event('exposed', p, { txid: p.exposed.txid });
      if (p.status === 'open' && p.balance - q.balance >= 0.01) event('topup', p, { delta: p.balance - q.balance });
    }
    if (now.target !== prev.target && prev.target && now.target) event('target', null, { from: prev.target, to: now.target });
  }
  prev = now; prevFromDisk = false;
  return now;
}

// ---------- polling ----------
// Strictness for the owner, not the site's pill: no good round for NODE_ALERT_MINUTES (15), or one puzzle's address
// failing for ADDRESS_ALERT_MINUTES (60), is told once (critical; the puzzle's number, never its address), and once
// it is over. The addresses of a round go in one notice, and none while the round is not good: the node as a whole
// fails then, nodeWatch() tells it (an outage once made 160 notices, past the hourly limit). Memory only: a restart
// starts the clocks again
const NODE_ALERT_S = Number(process.env.NODE_ALERT_MINUTES || 15) * 60, ADDR_ALERT_S = Number(process.env.ADDRESS_ALERT_MINUTES || 60) * 60;
const started = Date.now(), addrFail = new Map(); // n -> { since, told }
let addrBack = []; // told, and read again since the last notice
let nodeTold = false;
function nodeWatch() {
  const ref = live.lastOk || started, gone = (Date.now() - ref) / 1000;
  if (!nodeTold && gone >= NODE_ALERT_S) {
    nodeTold = true;
    telegram(`⚠️ puzzle-api: no good read of the Bitcoin node for ${Math.round(gone / 60)} min (the site shows the last numbers it has). Details in the server's log`, 'owner', 'critical');
  } else if (nodeTold && gone < NODE_ALERT_S) {
    nodeTold = false;
    telegram('✅ puzzle-api: the Bitcoin node reads well again', 'owner', 'critical');
  }
}
// [1, 2, 3, 7] -> '#1-#3, #7'
function ranges(ns) {
  const out = [];
  for (const n of [...ns].sort((a, b) => a - b)) {
    const r = out[out.length - 1];
    if (r && r[1] === n - 1) r[1] = n; else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `#${a}` : `#${a}-#${b}`)).join(', ');
}
function addrWatch(good) {
  if (addrBack.length) {
    const ns = addrBack; addrBack = [];
    telegram(ns.length === 1 ? `✅ puzzle-api: puzzle #${ns[0]}'s address reads again` : `✅ puzzle-api: ${ns.length} puzzles' addresses read again: ${ranges(ns)}`, 'owner', 'critical');
  }
  if (!good) return;
  const due = [...addrFail].filter(([, f]) => !f.told && Date.now() - f.since >= ADDR_ALERT_S * 1000);
  if (!due.length) return;
  for (const [, f] of due) f.told = true;
  const min = Math.round((Date.now() - Math.min(...due.map(([, f]) => f.since))) / 60000), ns = due.map(([n]) => n);
  telegram(ns.length === 1 ? `⚠️ puzzle-api: puzzle #${ns[0]}'s address has not been read for ${min} min (the node fails on it). Details in the server's log`
    : `⚠️ puzzle-api: ${ns.length} puzzles' addresses have not been read for up to ${min} min (the node fails on them): ${ranges(ns)}. Details in the server's log`, 'owner', 'critical');
}
async function refreshWatched(n) {
  try {
    await refreshAddress(n);
    const f = addrFail.get(n);
    if (f) { addrFail.delete(n); if (f.told) addrBack.push(n); }
  } catch (e) {
    if (!addrFail.has(n)) addrFail.set(n, { since: Date.now(), told: false });
    throw e;
  }
}
// how deep a reorganisation is looked for (blocks)
const REORG_DEPTH = 100;
async function refreshAddress(n) {
  const a = state.addr[n - 1];
  const s = await node(`/address/${a.address}`);
  const count = s.chain_stats.tx_count;
  // fewer than we hold: a tx we have left the chain (a reorganisation); the whole history read again. A reading
  // that lost a tx more than REORG_DEPTH blocks deep (any tx while the tip is unknown) is a bad node answer, not a
  // reorganisation: an error of this round, the address kept as it was, or it would turn solved (balance 0) and
  // /solo, the pieces and the target would follow it
  const again = async () => {
    const txs = (await newConfirmed(a.address, new Set())).map((x) => slim(a.address, x)), ids = new Set(txs.map((t) => t.txid));
    const lost = a.txs.filter((t) => !ids.has(t.txid) && (!live.tip || !t.height || t.height <= live.tip - REORG_DEPTH));
    if (lost.length) throw new Error(`puzzle #${n}: the node's history of its address lacks ${lost.length} tx(s) deeper than ${REORG_DEPTH} blocks: not taken, the address kept as it was`);
    a.txs = txs;
  };
  if (count < a.txs.length) await again();
  else if (count !== a.txs.length) {
    const fresh = await newConfirmed(a.address, new Set(a.txs.map((t) => t.txid)));
    a.txs = fresh.map((x) => slim(a.address, x)).concat(a.txs);
  } else if (count && live.tip && a.txs.reduce((m, t) => Math.max(m, t.height), 0) >= live.tip - REORG_DEPTH) {
    // same count, newest tx we hold still near the tip: a tx replaced by a reorganisation shows on the newest page
    // as a txid we don't hold. If that page fails, the check waits for the next round; the rest of the address (its
    // spend in the mempool) is read all the same
    const ids = new Set(a.txs.map((t) => t.txid));
    let page = null;
    try { page = await node(`/address/${a.address}/txs`, 2 * NODE_TIMEOUT_MS); } catch (e) { console.error(`puzzle #${n}: the newest page of its address could not be read (${e.message}): its check for a reorganisation is left for the next round`); }
    if (page && page.some((x) => x.status && x.status.confirmed && !ids.has(x.txid))) await again();
  }
  // every puzzle address holds its funding tx (the puzzle transaction, 2015): a first read with none (tx_count 0, or
  // an empty history) is a bad node answer (index not built yet, a backend fault), an error of this round, never
  // "read, empty", which would make the puzzle solved (balance 0) for the target, the pieces and /solo. The address
  // stays unread and is read again next round
  if (!a.checked && !a.txs.length) throw new Error(`puzzle #${n}: the node knows no tx of its address at its first read (it holds at least its funding tx): not taken, read again next round`);
  // any sign of the address in the mempool. In electrum mode funded/spent_txo_sum are one net number (a spend smaller
  // than coins coming in shows as funded) and tx_count counts only entries with a fee: none of them alone rules a spend out
  const ms = s.mempool_stats;
  if (ms && (ms.tx_count > 0 || ms.spent_txo_sum > 0 || ms.funded_txo_sum > 0)) {
    const mtx = await mempoolTxs(a.address, ms);
    const spend = mtx.find(spendsFrom(a.address));
    const was = live.mempool[a.address];
    live.mempool[a.address] = spend ? { spending: true, txid: spend.txid, seen: was && was.txid === spend.txid ? was.seen : Math.floor(Date.now() / 1000) } : null;
  } else live.mempool[a.address] = null;
  a.checked = Date.now();
}

const spendsFrom = (addr) => (x) => (x.vin || []).some((v) => v.prevout && v.prevout.scriptpubkey_address === addr);

// an address's mempool txs. The node's backend (mempool in electrum mode) has no /txs/mempool route (404); its
// /txs page lists mempool txs first, except one spending an unconfirmed coin too (height -1 from the indexer:
// sorted last, past the first page). So: /txs/mempool; else the unconfirmed txs of /txs when they hold a spend, or
// when they are all of them (tx_count) and no coins leave; else MEMPOOL_APIS in turn: the first list when no coins
// leave, else the first holding a spend. Coins leaving (net spent_txo_sum) with no list showing the spend is an error of the round, not "no
// spend": the address alert then tells the owner
async function mempoolTxs(addr, ms) {
  try { return await node(`/address/${addr}/txs/mempool`); } catch (e) {
    if (!/ answered 404$/.test(e.message)) throw e;
  }
  const page = await node(`/address/${addr}/txs`, 2 * NODE_TIMEOUT_MS);
  const own = (Array.isArray(page) ? page : []).filter((x) => x.status && !x.status.confirmed);
  if (own.some(spendsFrom(addr))) return own;
  const leaving = ms.spent_txo_sum > 0;
  if (!leaving && own.length >= (ms.tx_count || 0)) return own;
  const fails = [];
  for (const base of MEMPOOL_APIS) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), NODE_TIMEOUT_MS);
    try {
      const r = await fetch(`${base}/address/${addr}/txs/mempool`, { signal: ctl.signal, headers: { 'User-Agent': UA } });
      if (!r.ok) { fails.push(`${base} ${r.status}`); if (r.body) r.body.cancel().catch(() => {}); continue; }
      const v = await r.json();
      if (!Array.isArray(v)) { fails.push(`${base} not a list`); continue; }
      if (!leaving || v.some(spendsFrom(addr))) return v;
      fails.push(`${base} no spend`);
    } catch (e) { fails.push(`${base} ${e.name === 'AbortError' ? 'timeout' : e.message}`); } finally { clearTimeout(t); }
  }
  throw new Error(`/address/${addr}/txs/mempool: node 404${leaving ? ', coins leaving and no list shows the spend' : ''}; ${fails.join(', ') || 'no MEMPOOL_API'}`);
}

async function pool(items, k, fn) {
  let i = 0;
  const errs = [];
  await Promise.all(Array.from({ length: k }, async () => {
    while (i < items.length) {
      const it = items[i++];
      try { await fn(it); } catch (e) { errs.push(e.message); }
    }
  }));
  return errs;
}

async function init() {
  if (!state.puzzleTime || state.addr.length < PUZZLES) {
    const tx = await node(`/tx/${PUZZLE_TX}`);
    // the node's copy must list the addresses known from the start (puzzles.js), each in its place
    const wrong = Array.from({ length: PUZZLES }, (_, i) => i).find((i) => !tx.vout[i] || tx.vout[i].scriptpubkey_address !== KNOWN.address(i + 1));
    if (wrong !== undefined) throw new Error(`the node's puzzle transaction does not list puzzle #${wrong + 1}'s address in its place: not used`);
    state.puzzleTime = tx.status.block_time;
    state.addr = tx.vout.slice(0, PUZZLES).map((o, i) => (state.addr[i] && state.addr[i].address === o.scriptpubkey_address ? state.addr[i] : { address: o.scriptpubkey_address, txs: [], checked: 0 }));
    save();
  }
}

let polling = false;
async function poll() {
  if (polling) return;
  polling = true;
  try {
    if (!state.addr.length) await init();
    const cur = prev || snapshot();
    const due = [];
    for (let n = 1; n <= state.addr.length; n++) {
      const a = state.addr[n - 1];
      const solved = cur.puzzles[n - 1] && cur.puzzles[n - 1].status === 'solved' && a.txs.length;
      if (!solved || Date.now() - (a.checked || 0) > SOLVED_POLL_MS) due.push(n);
    }
    const errs = await pool(due, 4, refreshWatched), addrErrs = errs.length;
    try { live.tip = Number(await node('/blocks/tip/height')); } catch (e) { errs.push(e.message); }
    const nodeErrs = errs.length, tipOk = nodeErrs === addrErrs; // the price below is not the node's health
    if (Date.now() - live.pricesAt > 10 * 60 * 1000) {
      try { const pr = await node('/v1/prices'); live.btcUsd = pr.USD || null; live.pricesAt = Date.now(); } catch (e) { errs.push(e.message); }
    }
    live.lastError = errs.length ? `${errs.length} errors, first: ${errs[0]}` : null;
    if (errs.length) console.error('poll:', live.lastError);
    live.lastPoll = Date.now();
    // a good round for /api/health: the tip read and at most a quarter of the addresses failing (one address whose
    // history won't read, or the price, is for the log, not for the site's status)
    const good = tipOk && addrErrs <= due.length / 4;
    if (good) live.lastOk = live.lastPoll;
    nodeWatch();
    addrWatch(good);
    live.ready = true;
    compare();
    try { await refreshNotes(); } catch (e) { console.error('notes:', e.message); }
    if (!state.baseline && !nodeErrs) { state.baseline = true; save(); console.log('baseline taken: radar posts on from now'); }
    save();
  } catch (e) {
    live.lastError = e.message;
    console.error('poll:', e.message);
    nodeWatch();
  } finally {
    polling = false;
  }
}

// ---------- HTTP ----------
function send(res, status, body, maxAge = 0) {
  const s = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-cache',
    'access-control-allow-origin': '*',
  });
  res.end(s);
}

// ---------- benchmark results (/bench): what visitors' GPUs and CPUs did ----------
const benchSeen = new Map(); // client -> last post time
// /api/fees: the node's fee rates, read at most once in FEES_MS (as /api/price's are, by the poll)
const FEES_MS = 30000, fees = { at: 0, p: null };
const addrCache = new Map(); // address -> { at, v }
const utxoCache = new Map(); // puzzle -> { at, v }, for ten seconds
// uncached /api/address lookups: 20 a minute per client, 5 a second in all, so nobody can make the node look up
// addresses by the thousand
const addrLookups = new Map();
let addrLookupsAll = [];
function addrLookupOk(who) {
  const t = Date.now(), mine = (addrLookups.get(who) || []).filter((x) => t - x < 60000);
  addrLookupsAll = addrLookupsAll.filter((x) => t - x < 1000);
  if (mine.length >= 20 || addrLookupsAll.length >= 5) return false;
  mine.push(t); addrLookupsAll.push(t);
  if (addrLookups.size > 10000) for (const [k, v] of addrLookups) if (!v.length || t - v[v.length - 1] > 60000) addrLookups.delete(k);
  addrLookups.set(who, mine);
  return true;
}
// names are remade from the browser's own words on every read (gpuname.js), so a rule change renames old rows and a
// typed name never shows; no card named, no row
function benchName(b) {
  if (b.kind === 'cpu') return GPUNAME.cpu(b.threads || (/^CPU, (\d+) threads$/.exec(b.gpu || '') || [])[1]);
  return GPUNAME.of(b.info, b.ua || '');
}
// A result counts only with a proven speed: a challenge range of about BENCH_SECONDS at the claimed rate, with 8 to
// 16 hidden keys among decoys (a random count, so stopping early misses some), must be searched in full. The rate is
// the server's own timing, less 0.25 s for the network; the page's number is never taken
const BENCH_SECONDS = 5, BENCH_TARGETS = 24;
const benchChallenges = new Map(); // id -> { who, kind, from, size, keys, issued, rate (once checked) }
// stored `who`: the network (IPv6 by /48, as the pool) as an HMAC under the pool's secret, since a plain hash of an
// IPv4 address can be reversed by trying them all. Kept only for the ten-a-day limit, wiped after a day
function hashWho(who) { return coordinator.whoHash(who); }
// the client's network as the pool counts it (IPv4 as is, IPv6 by its /48): one home's addresses share a limit
function benchWho(req) { return coordinator.clientNet(coordinator.clientIp(req)); }
function benchBody(req, res, then) {
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { req.resume(); return send(res, 400, { error: 'a JSON body (application/json), please' }); }
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
  req.on('end', () => {
    let b;
    try { b = JSON.parse(body); } catch (_) { return send(res, 400, { error: 'JSON body' }); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) return send(res, 400, { error: 'a JSON object, please' });
    try { then(b); } catch (e) { send(res, 400, { error: 'a malformed request' }); }
  });
}
function benchChallenge(req, res) {
  benchBody(req, res, (b) => {
    const now = Date.now(), who = benchWho(req);
    for (const [id, c] of benchChallenges) if (now - c.issued > 15 * 60000) benchChallenges.delete(id);
    if ([...benchChallenges.values()].filter((c) => c.who === who && now - c.issued < 60000).length >= 6) return send(res, 429, { error: 'too many challenges, please wait a minute' });
    const rate = Number(b.rate);
    if (!(rate >= 1e5 && rate < 1e12)) return send(res, 400, { error: 'rate (keys/s) is needed' });
    const size = BigInt(Math.max(1e6, Math.min(2 ** 45, Math.round(rate * BENCH_SECONDS))));
    const rnd = (bytes) => BigInt('0x' + crypto.randomBytes(bytes).toString('hex'));
    // a random spot in #71's range: no pool piece asks for these exact keys
    const from = (1n << 70n) + (rnd(8) << 2n);
    const keys = [];
    const nChecks = 8 + crypto.randomInt(9);
    while (keys.length < nChecks) { const k = from + rnd(8) % size; if (!keys.includes(k)) keys.push(k); }
    // the first target is a decoy: a search ends when its first target is found
    const decoys = () => crypto.randomBytes(20).toString('hex');
    const rest = keys.map((k) => SECP.hash160OfKey(k));
    while (rest.length < BENCH_TARGETS - 1) rest.push(decoys());
    for (let i = rest.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [rest[i], rest[j]] = [rest[j], rest[i]]; }
    const id = crypto.randomBytes(16).toString('hex');
    benchChallenges.set(id, { id, who, kind: b.kind === 'cpu' ? 'cpu' : 'gpu', from, size, keys, issued: now, rate: 0 });
    if (benchChallenges.size > 20000) benchChallenges.clear();
    send(res, 200, { id, from: '0x' + from.toString(16), to: '0x' + (from + size - 1n).toString(16), targets: [decoys()].concat(rest) });
  });
}
function benchCheck(req, res) {
  benchBody(req, res, (b) => {
    const c = benchChallenges.get(String(b.id || '')), now = Date.now();
    if (!c || c.who !== benchWho(req)) return send(res, 404, { error: 'no such challenge (they last 15 minutes)' });
    if (c.rate) return send(res, 409, { error: 'this challenge is answered already' });
    let got = [];
    try { got = (Array.isArray(b.keys) ? b.keys : []).slice(0, 64).map((k) => BigInt(String(k))); } catch (_) { got = []; }
    if (!c.keys.every((k) => got.includes(k))) { benchChallenges.delete(c.id); return send(res, 422, { error: 'the hidden keys are not all there: the range was not searched in full' }); }
    const sec = (now - c.issued) / 1000;
    c.rate = Number(c.size) / Math.max(sec - 0.25, sec * 0.9);
    send(res, 200, { ok: true, rate: Math.round(c.rate), seconds: sec });
  });
}

function benchTable() {
  const by = new Map();
  for (const b of state.bench || []) {
    if (!b.proven) continue; // a result without a proven speed doesn't count
    const n = benchName(b);
    if (!n) continue;
    const k = b.kind + ':' + n.name + ':' + n.sure;
    if (!by.has(k)) by.set(k, { gpu: n.name, sure: n.sure, kind: b.kind, rates: [] });
    by.get(k).rates.push(b.rate);
  }
  const rows = [...by.values()].map((g) => {
    const r = g.rates.sort((a, b) => a - b);
    const h = r.length >> 1, median = r.length % 2 ? r[h] : Math.round((r[h - 1] + r[h]) / 2);
    return { gpu: g.gpu, sure: g.sure, kind: g.kind, runs: r.length, best: r[r.length - 1], median };
  });
  // by median, so one lucky (or bent) run can't lift a card to the top
  return rows.sort((a, b) => b.median - a.median).slice(0, 200);
}
function benchPost(req, res) {
  const who = benchWho(req);
  const now = Date.now();
  if (now - (benchSeen.get(who) || 0) < 60000) return send(res, 429, { error: 'one result a minute' });
  benchBody(req, res, (b) => {
    const c = benchChallenges.get(String(b.id || ''));
    if (!c || c.who !== who || !c.rate) return send(res, 400, { error: 'run the benchmark first: a result needs its proven run' });
    // ten a day per client, so nobody can push the others out of the table
    for (const x of state.bench || []) if (x.who && x.time <= now / 1000 - 86400) delete x.who; // needed for a day only
    const hw = hashWho(who);
    if ((state.bench || []).filter((x) => x.who === hw && x.time > now / 1000 - 86400).length >= 10) return send(res, 429, { error: 'ten results a day, please' });
    // never a name typed by the visitor: only what gpuname.js makes of the browser's info and user agent
    const kind = c.kind;
    const info = String(b.info || '').slice(0, 300), ua = String(req.headers['user-agent'] || '').slice(0, 300);
    const n = kind === 'cpu' ? GPUNAME.cpu(b.threads) : GPUNAME.of(info, ua);
    if (!n) return send(res, 400, { error: kind === 'cpu' ? 'threads (a number) is needed' : 'the browser did not name a graphics card we know' });
    const gpu = n.name;
    benchChallenges.delete(String(b.id));
    benchSeen.set(who, now);
    if (benchSeen.size > 10000) benchSeen.clear();
    state.bench = (state.bench || []).concat([{ time: Math.floor(now / 1000), who: hw, gpu, kind, rate: Math.round(c.rate), proven: 1, cfg: String(b.cfg || '').slice(0, 30), info, ua: kind === 'gpu' && /Firefox\//.test(ua) ? 'Firefox/' : '', threads: kind === 'cpu' ? Math.floor(Number(b.threads)) : undefined }]).slice(-5000);
    save();
    send(res, 200, { ok: true, gpu, sure: n.sure, rate: Math.round(c.rate) });
  });
}

// unread for the pool and /solo: also an address read in the round under way while the last round's list (prev, which
// solved() reads) still has it unread, so solved there with nothing on it
const unknown = (n) => unread(n) || !!(prev && prev.puzzles[n - 1] && prev.puzzles[n - 1].unread);
let coordinator;
try {
  coordinator = require('./pool.js').createPool({
    dataDir: DATA_DIR, secp: SECP, tx: TXL, kit: KIT, node,
    // a vault key on this disk only in testing (checkSettings below)
    vaultKeyOnDisk: TESTING,
    target: () => TEST_PUZZLE || (prev ? prev.target : null),
    targets: () => (TEST_PUZZLE ? [TEST_PUZZLE] : prev ? prev.targets || [prev.target] : []),
    address: (n) => state.addr[n - 1] && state.addr[n - 1].address,
    // by the radar: solved (not 'claiming': a spend in the mempool may yet lose to a claim; nor an address never
    // read). The test puzzle never is
    solved: (n) => n !== TEST_PUZZLE && !unknown(n) && n <= state.addr.length && (prev ? prev.puzzles[n - 1] : analyse(n)).status === 'solved',
    // not known yet either way (/solo: 503, sent again)
    unread: (n) => n !== TEST_PUZZLE && unknown(n),
    tip: () => live.tip,
    blockHash: async (h) => String(await node(`/block-height/${h}`)).trim(),
    // finds and vault keys: owner's chat only, never the radar's; never a piece, range or address in the text
    notify: (text, level) => { console.log('owner notice: ' + text); return telegram(text, 'owner', level); },
    // the fault counters' card names, made as for /bench (gpuname.js)
    gpuName: (raw, ua) => GPUNAME.of(raw, ua),
    // the web's release, for open pages to load it (/api/pool `release`)
    release: () => (RELEASE.web ? RELEASE.web.version : null),
  });
} catch (e) {
  // a setting the pool can't work with (a key, the vault's key): said once, plainly
  refuseStart([e.message]);
}
// Refusing to start: said in the log and, at most once per 10 min (a restart loop), to the owner, then out. The post
// goes from a child process waited for (at most 3 s): this runs while the module loads, so nothing async can finish
function refuseStart(msgs) {
  msgs.forEach((m) => console.error('settings: ' + m));
  console.error('settings: refusing to start');
  if (TG_TOKEN && TG_OWNER && tgOnce('refused', 600) && tgAllow('critical')) {
    tgKeep();
    const code = "fetch(process.env.TG_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: process.env.TG_TO, text: process.env.TG_TEXT, disable_web_page_preview: true }) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))";
    const r = require('child_process').spawnSync(process.execPath, ['-e', code], { timeout: 3000, stdio: 'ignore',
      env: { PATH: process.env.PATH || '', TG_URL: `${TG_API}/bot${TG_TOKEN}/sendMessage`, TG_TO: TG_OWNER, TG_TEXT: `⚠️ puzzle-api refuses to start (compose keeps trying): ${msgs.join('; ').slice(0, 300)}` } });
    if (r.status !== 0) console.error('telegram: the refusal notice did not go');
  }
  process.exit(1);
}

// the pages' live numbers for pages.js
const pages = require('./pages.js').createPages({
  R: RENDER, webUrl: WEB_URL,
  parts(name, n) {
    const d = prev || snapshot();
    let v;
    if (name === 'index') v = RENDER.home(d, state.events.slice(0, 100), knocks(0, 1000).knocks, coordinator.stats(), { knocks: 40 });
    else if (name === 'pool') {
      const s = coordinator.stats(), m = RENDER.poolMarks(s);
      v = RENDER.poolTiles(s);
      Object.assign(v.html, m.html);
    } else if (name === 'bench') {
      // the open target's even chance (as /api/puzzles names it, else the pool's puzzle; neither: the page's own)
      const n = d.target || coordinator.stats().puzzle;
      v = n ? { text: RENDER.benchHeads(n), html: { 'b-table': RENDER.benchRows(benchTable(), n) } } : { text: {}, html: {} };
    } else if (name === 'rules') v = RENDER.rules(coordinator.stats());
    else if (name === 'proof') v = RENDER.proof(coordinator.finds.list().finds);
    else if (name === 'puzzle') {
      if (!(n >= 1 && n <= state.addr.length)) return null;
      v = RENDER.puzzle(Object.assign(analyse(n), { history: history(n) }), d);
    } else return null;
    if (d.btc_usd) v.text['btc-price-v'] = '$' + RENDER.fmtInt(d.btc_usd);
    return v;
  },
});

// Refuse to start with settings that break finds: a bad pool payout address, a vault key on this disk, transport or
// receipt keys that aren't the published ones. Tests: POOL_ALLOW_TEST_KEYS=1 or POOL_TEST_PUZZLE
(function checkSettings() {
  const pay = process.env.POOL_PAYOUT_ADDRESS || '', testing = TESTING;
  const bad = [];
  if (!pay) bad.push('POOL_PAYOUT_ADDRESS is not set (the pool\'s part of a prize goes there)');
  else if (!TXL.isAddress(pay)) bad.push('POOL_PAYOUT_ADDRESS is not a Bitcoin mainnet address');
  else if (state.addr.some((a) => a && a.address === pay)) bad.push('POOL_PAYOUT_ADDRESS is a puzzle address');
  if (coordinator.vaultKeyOnDisk) bad.push('POOL_VAULT_KEY is not set: the vault\'s key would lie on this disk next to the keys it seals');
  if (coordinator.transportPub !== coordinator.transportPublished) (testing ? console.warn : (m) => bad.push(m))('the transport key (POOL_TRANSPORT_KEY) is not the one published in seal.js: no page could send a find');
  if (coordinator.receiptPub !== KIT.RECEIPT_PUB) (testing ? console.warn : (m) => bad.push(m))('the receipt key (POOL_RECEIPT_KEY) is not the one published in claimkit.js: receipts would prove nothing');
  if (bad.length && !testing) return refuseStart(bad);
  if (bad.length) bad.forEach((m) => console.warn('settings (testing, so going on): ' + m));
})();
// the dash stats' listener (dash.js): off unless DASH_PORT and DASH_TOKEN are both set; a bad one refuses the
// start, in tests too
const DASH = (() => {
  const set = ['DASH_PORT', 'DASH_TOKEN'].filter((k) => String(process.env[k] || '').trim());
  if (set.length === 1) console.log(`settings: ${set[0]} is set without ${set[0] === 'DASH_PORT' ? 'DASH_TOKEN' : 'DASH_PORT'}: the dash stats are off`);
  try { return require('./dash.js').dashSettings(process.env); } catch (e) { return refuseStart([e.message]); }
})();

// a closed stdout (test runner killed): reporting it to the same log would loop at full CPU
for (const out of [process.stdout, process.stderr]) out.on('error', () => {});
// started by a test (stack.js, IPC): exit with it
if (process.send) process.on('disconnect', () => process.exit(0));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));
// Stopping, by docker stop (SIGTERM) or a bug (an uncaught exception: the process may be in any state, so it ends and
// compose starts it again): no new connections; the finds under way finished (a find cut off between its vault file
// and its row is resumed on start, finds.js reconcile, but better not cut); state.json written whole; the database
// closed; pending Telegram posts given up to 2.5 s. Bounded: compose gives puzzle-api 40 s (stop_grace_period)
const DRAIN_MS = { stop: 30000, crash: 10000 };
let stopping = false;
async function shutdown(code, why) {
  if (stopping) return;
  stopping = true;
  console.log(`stopping (${why})`);
  const drainMs = DRAIN_MS[code ? 'crash' : 'stop'];
  setTimeout(() => process.exit(code), drainMs + 5000); // whatever hangs below
  // a crash told to the owner, at most once per 10 min (a restart loop shows without flooding)
  if (code && tgOnce('crash', 600)) telegram(`⚠️ puzzle-api stopped on an uncaught exception (${why}); compose starts it again. Details in the server's log`, 'owner', 'critical');
  let closed = Promise.resolve();
  try { closed = new Promise((r) => server.close(() => r())); } catch (_) { /* not listening */ }
  try { if (dashServer) { dashServer.close(); dashServer.closeIdleConnections(); } } catch (_) { /* not listening */ }
  try { if (!(await coordinator.finds.drain(drainMs))) console.error('stop: a find was still under way: resumed on start (finds.js reconcile)'); } catch (e) { console.error('stop:', e.message); }
  // the answers just written (a find's sealed receipt) leave before the process does: idle connections closed, the
  // rest given up to 2 s
  try { server.closeIdleConnections(); } catch (_) { /* older Node */ }
  await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
  clearTimeout(saveTimer);
  try { saveNow(); } catch (e) { console.error('save on exit:', e.message); }
  try { coordinator.stop(code); coordinator.db.close(); } catch (e) { console.error('database on exit:', e.message); }
  if (tgPending.size) await Promise.race([Promise.allSettled([...tgPending]), new Promise((r) => setTimeout(r, 2500))]);
  process.exit(code);
}
process.on('uncaughtException', (e) => { console.error('uncaught exception: stopping, to be started again:', e); shutdown(1, String((e && e.message) || e).replace(/[0-9a-f]{16,}|[13][1-9A-HJ-NP-Za-km-z]{25,34}|bc1[0-9a-z]{11,71}/gi, '…').slice(0, 120)); });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => shutdown(0, sig));

// A path with a backslash or a dot segment (as sent, or %-encoded) never reaches a route: Node's URL reads `\` as `/`
// and resolves `..`, so /api/x/..\page/index would be /api/page/index, which nginx keeps to itself. Browsers resolve
// both before they send, so no page sends one
function oddPath(u) {
  const p = String(u).split('?')[0];
  return /\\|%5c/i.test(p) || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(p);
}
const server = http.createServer(async (req, res) => {
  let url;
  if (oddPath(req.url)) return send(res, 400, { error: 'bad request path' });
  try { url = new URL('http://x' + (req.url.startsWith('/') ? req.url : '/' + req.url)); } catch (_) { return send(res, 400, { error: 'bad request path' }); }
  try { await route(req, res, url); } catch (e) {
    console.error('request', req.method, req.url, e);
    if (!res.headersSent) send(res, 500, { error: 'internal error' });
  }
}).listen(PORT, () => {
  const port = server.address().port;
  console.log(`puzzle-api on :${port}, node ${NODE_API.replace(/\/\/[^/]+/, '//…')}`);
  // started by a test (stack.js) with PORT=0: the port the system gave, told to it (a port picked free beforehand could
  // be held by another process on every interface, and the test would talk to that one's API)
  if (process.send) process.send({ listening: port });
  // each start told to the owner, so a silent Telegram shows ('info': a restart loop can't use up the critical ones)
  if (!TESTING && TG_TOKEN && TG_OWNER) {
    let target = null;
    try { target = coordinator.target(); } catch (_) { /* not known yet */ }
    telegram(startedText(CODE_ID, target), 'owner', 'info');
  }
  // an unreadable knock-approvals.json: told once (this start), every note off the site meanwhile
  if (DECIDED.broken && TG_TOKEN && TG_OWNER) telegram(`⚠️ puzzle-api: knock-approvals.json is broken (${DECIDED.broken}): every knock note is off the site and no decision is taken until it is fixed or removed and puzzle-api restarted`, 'owner', 'critical');
});
// GET /dash/stats and POST /dash/knocks/approve on DASH_PORT (dash.js), apart from the site's listener: puzzle-web
// never reaches it. A failure to listen there (the port taken, EADDRINUSE; not allowed) only turns the dash stats off,
// said in the log: without this handler it would be an uncaught exception, and the site would stop with it
const dashServer = DASH && http.createServer(require('./dash.js').createDash({ token: DASH.token, pool: coordinator, health: dashHealth, knocks: dashKnocks, decide: decideKnock }).handle);
if (dashServer) {
  dashServer.on('error', (e) => console.error(`dash stats: cannot listen on DASH_PORT ${DASH.port} (${(e && e.code) || (e && e.message) || e}): the dash stats are off, the site goes on`));
  dashServer.listen(DASH.port, () => console.log(`dash stats on :${dashServer.address().port}`));
}
// server.js's part of the dash stats: the node, Telegram (memory and telegram.json), when and what started
function dashHealth() {
  const t = Date.now(), hour = (k) => (tgBook.sent[k] || []).filter((x) => t - x < 3600000 && x - t < 3600000).length;
  let unreadN = 0;
  for (let n = 1; n <= PUZZLES; n++) if (unread(n)) unreadN++;
  return {
    node: { last_ok_s: live.lastOk ? Math.max(0, Math.floor((t - live.lastOk) / 1000)) : null, unread: unreadN },
    telegram: { owner_set: !!(TG_TOKEN && TG_OWNER), sent_1h: { critical: hour('critical'), info: hour('info'), radar: hour('radar') },
      dropped_1h: tgDrops.filter((x) => t - x < 3600000).length, last_error: tgLastError },
    started_at: Math.floor(started / 1000), version: CODE_ID,
    // the site's release (puzzle-web's version.json; the API's own image while that is not read)
    release: RELEASE.web ? RELEASE.web.version : RELEASE.api.version,
  };
}
// the owner's "started" notice; target: the pool's puzzle, null before the first read of the node
function startedText(code, target) {
  return `▶️ puzzle-api started (code ${code}): the pool's target is `
    + (target ? '#' + target : 'not known yet (the first read of the node)');
}

// the MCP server (/mcp): its tools read this API's own GETs over loopback
let mcpServer = null;
async function route(req, res, url) {
  let m0;
  if (url.pathname === '/mcp') {
    if (!mcpServer) mcpServer = require('./mcp.js').createMcp({ cat: APICAT, base: 'http://127.0.0.1:' + PORT, version: () => (RELEASE.web ? RELEASE.web.version : null) });
    return mcpServer.handle(req, res);
  }
  if (await coordinator.handle(req, res, url, send)) return;
  if (url.pathname === '/api/bench' && req.method === 'POST') return benchPost(req, res);
  if (url.pathname === '/api/bench/challenge' && req.method === 'POST') return benchChallenge(req, res);
  if (url.pathname === '/api/bench/check' && req.method === 'POST') return benchCheck(req, res);
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET only' });
  if (url.pathname === '/api/bench') return send(res, 200, { rows: benchTable() }, 30);
  // explorer redirect, so the explorer can change without touching the pages
  if ((m0 = url.pathname.match(/^\/api\/go\/(tx|address)\/([0-9a-fA-F]{64}|[13][1-9A-HJ-NP-Za-km-z]{24,34}|bc1[02-9ac-hj-np-z]{11,71})$/))) {
    res.writeHead(302, { location: `${EXPLORER}/${m0[1]}/${m0[2]}`, 'cache-control': 'public, max-age=3600' });
    return res.end();
  }
  if (url.pathname === '/api/health') {
    // ok: a good round (the tip read, at most a quarter of the addresses failing; the price never counts) within five
    // rounds, so only a node that is down or stale turns it 503. last_poll: the last round (the pages' status pill);
    // last_ok: the last good one. No error text: what failed is in the log, not for anyone who asks
    const ok = !!live.lastOk && Date.now() - live.lastOk < POLL_MS * 5;
    const sec = (t) => (t ? Math.floor(t / 1000) : null);
    return send(res, ok ? 200 : 503, { ok, last_poll: sec(live.lastPoll), last_ok: sec(live.lastOk), error: !!live.lastError, tip: live.tip });
  }
  // what runs: the web's release and commit (each file's sha256 in /version.json: /verify compares them with GitHub's)
  // and this API's own, with the hash of its code
  // the API itself: every endpoint (web/apicat.js), as an index and as OpenAPI
  if (url.pathname === '/api/' || url.pathname === '/api') return send(res, 200, APICAT.index(RELEASE.web ? RELEASE.web.version : null), 300);
  if (url.pathname === '/api/openapi.json') return send(res, 200, APICAT.openapi(RELEASE.web ? RELEASE.web.version : null), 300);
  if (url.pathname === '/api/version') {
    return send(res, 200, { release: RELEASE.web ? RELEASE.web.version : null, web: RELEASE.web, api: RELEASE.api, started_at: Math.floor(started / 1000) }, 30);
  }
  if (!live.ready) return send(res, 503, { error: 'starting: reading the puzzle addresses from the node' });
  if (await pages.handle(req, res, url)) return;
  if (url.pathname === '/api/puzzles') return send(res, 200, prev || snapshot(), 20);
  if (url.pathname === '/api/knocks') {
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 1000)));
    return send(res, 200, knocks(offset, limit), 30);
  }
  let m;
  if ((m = url.pathname.match(/^\/api\/puzzles\/(\d{1,3})(\/utxos)?$/))) {
    const n = Number(m[1]);
    if (n < 1 || n > state.addr.length) return send(res, 404, { error: 'puzzle 1..160' });
    if (!m[2]) return send(res, 200, Object.assign(analyse(n), { history: history(n) }), 20);
    const hit = utxoCache.get(n);
    if (hit && Date.now() - hit.at < 10000) return send(res, 200, hit.v);
    try {
      const u = await node(`/address/${state.addr[n - 1].address}/utxo`);
      const v = { address: state.addr[n - 1].address, utxos: u.map((x) => ({ txid: x.txid, vout: x.vout, value: x.value, confirmed: !!(x.status && x.status.confirmed) })) };
      utxoCache.set(n, { at: Date.now(), v });
      return send(res, 200, v);
    } catch (e) { return send(res, 502, { error: 'node: ' + e.message }); }
  }
  // has this address been used? (the pool page warns about a never-used payout address)
  if ((m = url.pathname.match(/^\/api\/address\/([A-Za-z0-9]{25,90})$/))) {
    const a = m[1];
    if (!TXL.isAddress(a)) return send(res, 400, { error: 'not a Bitcoin mainnet address' });
    const hit = addrCache.get(a);
    if (hit && Date.now() - hit.at < 300000) return send(res, 200, hit.v, 60);
    if (!addrLookupOk(benchWho(req))) return send(res, 429, { error: 'too many address lookups, please slow down' });
    try {
      const st = await node(`/address/${a}`);
      const v = { address: a, tx_count: st.chain_stats.tx_count + (st.mempool_stats ? st.mempool_stats.tx_count : 0) };
      if (addrCache.size > 5000) addrCache.delete(addrCache.keys().next().value);
      addrCache.set(a, { at: Date.now(), v });
      return send(res, 200, v, 60);
    } catch (e) { return send(res, 502, { error: 'node: ' + e.message }); }
  }
  if (url.pathname === '/api/price') return send(res, 200, { usd: live.btcUsd, time: live.pricesAt ? Math.floor(live.pricesAt / 1000) : null }, 60);
  if (url.pathname === '/api/fees') {
    // asked of the node at most once in FEES_MS, however many ask (one read shared while it runs)
    if (!fees.p || Date.now() - fees.at >= FEES_MS) {
      fees.at = Date.now();
      fees.p = node('/v1/fees/recommended');
      fees.p.catch(() => { fees.p = null; }); // a failed read is not kept
    }
    try { return send(res, 200, await fees.p, 30); } catch (e) { return send(res, 502, { error: 'node: ' + e.message }); }
  }
  if (url.pathname === '/api/events') return send(res, 200, { events: state.events.slice(0, 100) }, 20);
  send(res, 404, { error: 'not found', see: APICAT.SITE + '/api/', endpoints: APICAT.ENDPOINTS.map((e) => e.path) });
}

poll();
setInterval(poll, POLL_MS);
readRelease();
setInterval(readRelease, 60000).unref();
