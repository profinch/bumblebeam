// The vault (finds.js): per puzzle address a found key, its salt and every tx signed with it (a signed claim shows the
// public key). One file per address in DATA_DIR/vault/, 0600 in 0700, AES-256-GCM under POOL_VAULT_KEY, which never
// lies in the data dir, so a copy of it gives nothing. The address is the AAD, so a renamed file doesn't open. Never
// remove a file: a restart resumes from it. Doesn't stop root on the host, or someone with both the .env and the disk.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ADDR = /^(1[1-9A-HJ-NP-Za-km-z]{24,34}|3[1-9A-HJ-NP-Za-km-z]{24,34}|bc1[02-9ac-hj-np-z]{11,71})$/;

function createVault(dir, key, opts) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('vault: the key must be 32 bytes');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const file = (addr) => { if (!ADDR.test(String(addr))) throw new Error('vault: not an address'); return path.join(dir, addr + '.key'); };
  const aad = (addr) => Buffer.from('bumblebeam-puzzle vault|' + addr);

  function seal(addr, obj) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
    c.setAAD(aad(addr));
    const data = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
    return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64') });
  }
  function unseal(addr, text) {
    const f = JSON.parse(text);
    if (f.v !== 1) throw new Error('vault: a file of another version');
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(f.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(aad(addr));
    // require the full 16-byte tag: GCM accepts shorter ones, which are easier to forge
    const tag = Buffer.from(f.tag, 'base64');
    if (tag.length !== 16) throw new Error('vault: a tag of ' + tag.length + ' bytes');
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(Buffer.from(f.data, 'base64')), d.final()]).toString('utf8'));
  }
  // obj sealed (addr picks the AAD) into f, 0600, atomic and durable: temp file written whole (writeFileSync loops or
  // throws; one write(2) may write less on a full disk), fsync, read back and opened, the old file kept as f.prev,
  // rename, fsync the directory. A temp file that doesn't open as written throws, the old file stays. For put(), .check
  function writeSealed(f, addr, obj) {
    const tmp = f + '.tmp', text = seal(addr, obj);
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, Buffer.from(text, 'utf8')); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const back = fs.readFileSync(tmp, 'utf8');
    let fine = back === text;
    try { if (fine) unseal(addr, back); } catch (_) { fine = false; }
    if (!fine) throw new Error(`vault: ${path.basename(tmp)} did not read back as written (a full disk?): the file before it is kept`);
    // the file it replaces becomes .prev only if it opens: a damaged one never takes the place of a good .prev
    let opens = false;
    try { unseal(addr, fs.readFileSync(f, 'utf8')); opens = true; } catch (_) { /* gone or damaged: .prev stays as it is */ }
    if (opens) { try { fs.rmSync(f + '.prev', { force: true }); fs.linkSync(f, f + '.prev'); } catch (e) { if (e.code !== 'ENOENT') console.error(`vault: ${path.basename(f)}.prev not kept (${e.message})`); } }
    fs.renameSync(tmp, f);
    try { const d = fs.openSync(dir, 'r'); try { fs.fsyncSync(d); } finally { fs.closeSync(d); } } catch (_) { /* not every system syncs a directory */ }
  }
  function put(addr, obj) { writeSealed(file(addr), addr, obj); }
  // null only when there is no file; one that doesn't open is an error, never null. A file gone or not opening (a
  // disk fault) falls back on its .prev (the write before the last: has the key, maybe not the last signed tx nor a
  // later salt), logged loudly and told to the owner once per address (opts.onPrev(addr, why), critical: finds.js
  // signs again what the .prev lacks); the next put() writes the whole file again
  const toldPrev = new Set();
  function get(addr) {
    const f = file(addr);
    let text = null, why = null;
    try { text = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') why = e.message; }
    if (text !== null) { try { return unseal(addr, text); } catch (e) { why = e.message; } }
    let prev = null;
    try { prev = fs.readFileSync(f + '.prev', 'utf8'); } catch (_) { /* none */ }
    if (prev !== null) {
      try {
        const obj = unseal(addr, prev);
        if (!toldPrev.has(addr)) {
          toldPrev.add(addr);
          console.error(`vault: !!! ${addr}.key ${why ? 'does not open (' + why + ')' : 'is gone'}: read from ${addr}.key.prev (the write before the last)`);
          try { if (opts && opts.onPrev) opts.onPrev(addr, why || 'gone'); } catch (e) { console.error('vault: onPrev:', e.message); }
        }
        return obj;
      } catch (_) { /* below */ }
    }
    if (!why) return null;
    throw new Error('vault: ' + addr + '.key does not open with POOL_VAULT_KEY (' + why + ')');
  }
  // the addresses with a file (or only its .prev)
  function list() {
    const names = fs.readdirSync(dir);
    return [...new Set(names.filter((n) => n.endsWith('.key') || n.endsWith('.key.prev')).map((n) => n.replace(/\.key(\.prev)?$/, '')))].filter((a) => ADDR.test(a));
  }
  // On start the key is checked against `.check` (sealed under it on the first start) and against POOL_VAULT_KEY_ID
  // if set (opts.keyId: the key's fingerprint, the first 8 hex digits of sha256("vault-id" ‖ key), kept with the
  // off-server copy of the key). Never start under a wrong key: it would seal new keys the right one can't read, and
  // resume nothing.
  //  - .check opens: right key. Every other file is opened once; one that doesn't (a disk fault) goes into `bad`
  //    (finds.js tells the owner), and the server starts anyway
  //  - .check doesn't open but a key file does: .check is damaged, made again (`checkRemade`, told)
  //  - neither .check nor any key file opens: wrong key, refused
  //  - no .check yet: made now (`checkMade`: the fingerprint is told, to compare with the copy). An empty vault with
  //    no POOL_VAULT_KEY_ID can't tell a wrong key yet: said loudly
  const keyId = crypto.createHash('sha256').update(Buffer.concat([Buffer.from('vault-id'), key])).digest('hex').slice(0, 8);
  if (opts && opts.keyId && String(opts.keyId).toLowerCase() !== keyId) throw new Error(`vault: POOL_VAULT_KEY's fingerprint is ${keyId}, not POOL_VAULT_KEY_ID ${opts.keyId}: the wrong key? Refusing to start`);
  const CHECK = path.join(dir, '.check'), CHECK_AAD = 'bumblebeam-puzzle vault check';
  const bad = [];
  let opened = 0;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.key'))) {
    const addr = name.slice(0, -4);
    try { if (!ADDR.test(addr)) throw new Error('not an address'); unseal(addr, fs.readFileSync(path.join(dir, name), 'utf8')); opened++; } catch (e) { bad.push(name); console.error(`vault: ${name} does not open (${e.message})`); }
  }
  function makeCheck() { writeSealed(CHECK, CHECK_AAD, { check: 'bumblebeam-puzzle vault', made: new Date().toISOString() }); }
  let check = null, checkMade = false, checkRemade = false;
  try { check = fs.readFileSync(CHECK, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (check !== null) {
    let fine = false;
    try { fine = unseal(CHECK_AAD, check).check === 'bumblebeam-puzzle vault'; } catch (_) { /* below */ }
    if (!fine && !opened) throw new Error(`vault: POOL_VAULT_KEY does not open ${CHECK}${bad.length ? ' nor any of the ' + bad.length + ' key file(s)' : ''} (the wrong key?): refusing to start`);
    if (!fine) {
      console.error(`vault: !!! ${CHECK} is damaged (the key opens ${opened} key file(s)): made again`);
      makeCheck(); checkRemade = true;
    }
  } else {
    if (bad.length && !opened) throw new Error(`vault: POOL_VAULT_KEY does not open any of the ${bad.length} file(s) in ${dir} (the wrong key?): refusing to start`);
    makeCheck(); checkMade = true;
    console.log(`vault: the check file made under the key with fingerprint ${keyId} (POOL_VAULT_KEY_ID): compare it with the copy of the key off the server`);
    if (!opened && !(opts && opts.keyId)) console.error(`vault: !!! an empty vault and no POOL_VAULT_KEY_ID: nothing can tell yet whether POOL_VAULT_KEY is the right key. Its fingerprint is ${keyId}: compare it with the copy off the server, and set POOL_VAULT_KEY_ID=${keyId}`);
  }
  return { put, get, list, bad, keyId, checkMade, checkRemade };
}

module.exports = { createVault };
