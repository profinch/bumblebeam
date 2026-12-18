// GET /api/page/<name>: the page's HTML from puzzle-web (/_tpl/, so never a stale copy) with each
// <!--ssr:id-->…<!--/ssr--> filled by render.js, for crawlers and first paint. On 503 nginx sends the page unfilled.
'use strict';

const TPL_FRESH = 60000, TPL_KEEP = 3600000, PAGE_FRESH = 10000;

// o: { R: render.js, webUrl, parts(name, arg) -> { text, html, head? } | null (null: no such page) }
function createPages(o) {
  const R = o.R, web = String(o.webUrl || '').replace(/\/$/, '');
  const tpls = new Map(), pages = new Map();

  // the template, read again every minute; the last good one serves for an hour if puzzle-web does not answer
  async function template(file) {
    const t = tpls.get(file);
    if (t && Date.now() - t.at < TPL_FRESH) return t.html;
    try {
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 2000);
      let r;
      try { r = await fetch(web + '/_tpl/' + file, { signal: ctl.signal }); } finally { clearTimeout(timer); }
      if (!r.ok) throw new Error(file + ': ' + r.status);
      const html = await r.text();
      if (!html.includes('<!--ssr:')) throw new Error(file + ': no marks in it');
      tpls.set(file, { at: Date.now(), html });
      return html;
    } catch (e) {
      if (t && Date.now() - t.at < TPL_KEEP) return t.html;
      throw e;
    }
  }
  // text escaped, html as is; a mark with nothing for it keeps the page's own content
  function fill(html, v) {
    html = html.replace(/<!--ssr:([a-z0-9-]+)-->([\s\S]*?)<!--\/ssr-->/g, (m, id, stub) => (v.html[id] != null ? v.html[id] : v.text[id] != null ? R.esc(v.text[id]) : stub));
    if (v.head) {
      // each one given (a page may give only its description); the rest stays the page's own
      const h = v.head, e = R.esc;
      if (h.title != null) html = html.replace(/<title>[^<]*<\/title>/, '<title>' + e(h.title) + '</title>');
      if (h.ogTitle != null) html = html.replace(/<meta property="og:title" content="[^"]*">/, '<meta property="og:title" content="' + e(h.ogTitle) + '">');
      if (h.description != null) {
        html = html.replace(/<meta name="description" content="[^"]*">/, '<meta name="description" content="' + e(h.description) + '">')
          .replace(/<meta property="og:description" content="[^"]*">/, '<meta property="og:description" content="' + e(h.description) + '">');
      }
    }
    return html;
  }
  const FILES = { index: 'index.html', pool: 'pool.html', bench: 'bench.html', proof: 'proof.html', rules: 'rules.html', puzzle: 'puzzle.html' };
  // name: index | pool | bench | proof | rules | puzzle; arg: the puzzle's number. -> [status, html | null]
  async function page(name, arg) {
    const key = name + '/' + (arg || ''), c = pages.get(key);
    if (c && Date.now() - c.at < PAGE_FRESH) return [200, c.html];
    const v = o.parts(name, arg);
    if (!v) return [404, null];
    let tpl;
    try { tpl = await template(FILES[name]); } catch (e) { console.error('pages: ' + e.message); return [503, null]; }
    const html = fill(tpl, v);
    if (pages.size > 400) pages.clear();
    pages.set(key, { at: Date.now(), html });
    return [200, html];
  }
  // true when it answered
  async function handle(req, res, url) {
    const m = url.pathname.match(/^\/api\/page\/(index|pool|bench|proof|rules|puzzle\/(\d{1,3}))$/);
    if (!m) return false;
    const name = m[2] ? 'puzzle' : m[1], n = m[2] ? Number(m[2]) : 0;
    const [code, html] = await page(name, n);
    // nginx adds cache and policy headers and chooses the error page
    res.writeHead(code, { 'content-type': code === 200 ? 'text/html; charset=utf-8' : 'text/plain' });
    res.end(code === 200 && req.method !== 'HEAD' ? html : code === 200 ? undefined : String(code));
    return true;
  }
  // a knock note approved or hidden (server.js decideKnock): every page filled in again at its next request
  function forget() { pages.clear(); }
  // a new release of the site (server.js readRelease): its templates read afresh too, so a page that reloads itself into
  // the release named in /api/pool gets that release's page, not one kept from before
  function fresh() { pages.clear(); tpls.clear(); }
  return { handle, page, fill, forget, fresh };
}

module.exports = { createPages };
