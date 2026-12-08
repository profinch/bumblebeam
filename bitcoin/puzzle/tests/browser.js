// Headless Chromium over the DevTools protocol (Node 22's WebSocket, no framework). CHROME=<path> picks the binary,
// else Playwright's cached Chromium, else a Mac's Chrome. Also a static file server for the engine's tests.
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  for (const d of fs.existsSync(base) ? fs.readdirSync(base).filter((x) => x.startsWith('chromium-')).sort().reverse() : []) {
    for (const sub of ['chrome-linux64', 'chrome-linux']) { const p = path.join(base, d, sub, 'chrome'); if (fs.existsSync(p)) return p; }
  }
  // a Mac's own Chrome
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (fs.existsSync(mac)) return mac;
  throw new Error('no Chromium: set CHROME');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// flags for WebGPU: on SwiftShader (slow but exact, on any machine), or on the machine's own graphics card
const WEBGPU_SWIFTSHADER = ['--headless', '--no-sandbox', '--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-webgpu-adapter=swiftshader', '--enable-unsafe-swiftshader'];
const WEBGPU_CARD = ['--headless=new', '--enable-unsafe-webgpu', '--enable-gpu', '--ignore-gpu-blocklist'];

// o.flags (default: headless, no GPU). The DevTools port is always one the system gives as Chrome listens, read from
// its DevToolsActivePort file (a port named here could be another Chrome's, an orphan of an earlier run, and the
// tests would drive that one). Chrome is killed when this process exits however it does (a test that throws, a time
// limit's SIGTERM, ^C): none is left running
async function launch(o) {
  o = o || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-chrome-'));
  const flags = o.flags || ['--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars'];
  const proc = spawn(chromePath(), flags.concat([`--user-data-dir=${dir}`, '--remote-debugging-port=0', 'about:blank']), { stdio: 'ignore' });
  const reap = () => { try { proc.kill('SIGKILL'); } catch (_) { /* gone */ } };
  const onSig = (sig) => { reap(); process.exit(sig === 'SIGINT' ? 130 : 143); };
  process.on('exit', reap); process.once('SIGINT', onSig); process.once('SIGTERM', onSig);
  const unreap = () => { process.removeListener('exit', reap); process.removeListener('SIGINT', onSig); process.removeListener('SIGTERM', onSig); };
  let ver, port = 0;
  // a Mac under load may take more than 10 s to answer; one that never does is not left running
  for (let i = 0; i < 300 && !ver && proc.exitCode === null; i++) {
    if (!port) { try { port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]) || 0; } catch (_) { /* not yet */ } }
    try { if (port) ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch (_) { /* starting */ }
    if (!ver) await sleep(100);
  }
  if (!ver) {
    proc.kill('SIGKILL'); unreap();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* the OS cleans tmp */ }
    throw new Error('Chrome did not start (DevTools port ' + port + ')');
  }
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const pend = new Map(), handlers = [];
  ws.onmessage = (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { const p = pend.get(d.id); pend.delete(d.id); d.error ? p.no(new Error(d.error.message)) : p.ok(d.result); return; }
    if (d.method) handlers.forEach((h) => h(d.method, d.params, d.sessionId));
  };
  function send(method, params, sessionId) {
    return new Promise((ok, no) => { const i = ++id; pend.set(i, { ok, no }); ws.send(JSON.stringify(Object.assign({ id: i, method, params: params || {} }, sessionId ? { sessionId } : {}))); });
  }
  // a fresh page in its own browser context (its own storage): { send, on, eval, close, context }; beside: another
  // page, to open this one as a second tab of its context (its storage, BroadcastChannel), closed on its own
  async function page(width, beside) {
    const { browserContextId } = beside ? { browserContextId: beside.context } : await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const s = (m, p) => send(m, p, sessionId);
    const listeners = [];
    handlers.push((m, p, sid) => { if (sid === sessionId) listeners.forEach((f) => f(m, p)); });
    await s('Page.enable'); await s('Runtime.enable');
    await s('Emulation.setDeviceMetricsOverride', { width: width || 1100, height: 900, deviceScaleFactor: 1, mobile: (width || 1100) < 500 });
    return {
      send: s,
      on: (f) => listeners.push(f),
      async eval(expr, timeout) {
        const r = await s('Runtime.evaluate', Object.assign({ expression: expr, awaitPromise: true, returnByValue: true }, timeout ? { timeout } : {}));
        if (r.exceptionDetails) throw new Error('page: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
        return r.result.value;
      },
      async go(url) { await s('Page.navigate', { url }); },
      context: browserContextId,
      close: () => (beside ? send('Target.closeTarget', { targetId }) : send('Target.disposeBrowserContext', { browserContextId })),
    };
  }
  // resolves once the browser has exited and its profile is removed
  function close() {
    try { ws.close(); } catch (_) { /* gone */ }
    const exited = new Promise((r) => { if (proc.exitCode !== null || proc.signalCode !== null) r(); else proc.once('exit', r); });
    proc.kill();
    return exited.then(() => { unreap(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* the OS cleans tmp */ } });
  }
  return { send, page, close, pid: proc.pid };
}

// The files under dir (as JavaScript), '/' a blank page; port 0: any free one. Resolves with the server (its port:
// srv.address().port)
async function serve(dir, port) {
  const srv = http.createServer((q, s) => {
    const u = q.url.split('?')[0];
    if (u === '/') { s.writeHead(200, { 'content-type': 'text/html' }); s.end('<!doctype html><meta charset="utf-8"><body>'); return; }
    const f = path.join(dir, u);
    if (!f.startsWith(dir)) { s.writeHead(403); s.end(); return; }
    fs.readFile(f, (e, b) => { if (e) { s.writeHead(404); s.end(); return; } s.writeHead(200, { 'content-type': 'text/javascript' }); s.end(b); });
  });
  await new Promise((r) => srv.listen(port || 0, '127.0.0.1', r));
  return srv;
}

module.exports = { launch, serve, sleep, chromePath, WEBGPU_SWIFTSHADER, WEBGPU_CARD };
