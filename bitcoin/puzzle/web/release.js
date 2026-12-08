/* A release of the site, as puzzle-web's image is built and as anyone checks it. The build (puzzle-web's Dockerfile:
   `node release.js <site dir> <version> <commit>`) writes the release into every page's ?v= and pins each page's
   scripts and stylesheets with integrity="sha384-…" (the browser runs none whose bytes differ), then writes
   /version.json: the release, the commit, and the sha256 of every text file served. /verify (verify.js) and
   tools/verify.js do the same from GitHub's files of that commit and compare. Node and browser alike (BBRelease). */
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.BBRelease = make();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // the pinned tags, exactly as the pages write them (release.test.js holds every page to it)
  var SCRIPT = /<script src="(\/[^"?#]+)(\?v=[^"]*)?"><\/script>/g;
  var STYLE = /<link rel="stylesheet" href="(\/[^"?#]+)(\?v=[^"]*)?">/g;
  // the files /version.json lists: the text ones (code, styles, pages, robots, sitemap, the favicon); never itself
  var TEXT = /\.(html|js|css|json|txt|xml|svg)$/;
  var VERSION = /^[\w.-]{1,40}$/;

  // the local files a page pins (its scripts' and stylesheets' paths), in order
  function refs(html) {
    var out = [], m;
    [SCRIPT, STYLE].forEach(function (re) { re.lastIndex = 0; while ((m = re.exec(html))) if (out.indexOf(m[1]) < 0) out.push(m[1]); });
    return out;
  }
  // the page as served: ?v=dev -> ?v=<version>, each pinned tag with its file's integrity (sri(path): 'sha384-…', or
  // null for a file the site does not have: that tag is left as it is)
  function stamp(html, version, sri) {
    if (!VERSION.test(version)) throw new Error('release: not a version: ' + version);
    var v = html.replace(/\?v=dev\b/g, '?v=' + version);
    v = v.replace(SCRIPT, function (all, p, q) { var h = sri(p); return h ? '<script src="' + p + (q || '') + '" integrity="' + h + '"></script>' : all; });
    v = v.replace(STYLE, function (all, p, q) { var h = sri(p); return h ? '<link rel="stylesheet" href="' + p + (q || '') + '" integrity="' + h + '">' : all; });
    return v;
  }
  // a served path's file in the repository: /ui/... is ui/, the rest bitcoin/puzzle/web/
  function source(served) { return served.indexOf('/ui/') === 0 ? served.slice(1) : 'bitcoin/puzzle/web' + served; }

  // ---------- the build, in Node ----------
  function build(dir, version, commit) {
    var fs = require('fs'), path = require('path'), crypto = require('crypto');
    var files = [];
    (function walk(d, rel) {
      fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
        var p = path.join(d, e.name), r = rel + '/' + e.name;
        if (e.isDirectory()) walk(p, r); else if (e.isFile() && TEXT.test(e.name) && r !== '/version.json') files.push(r);
      });
    })(dir, '');
    files.sort();
    var sri = function (p) {
      var f = path.join(dir, p);
      return fs.existsSync(f) ? 'sha384-' + crypto.createHash('sha384').update(fs.readFileSync(f)).digest('base64') : null;
    };
    // the pages first: their pins are of the files as they are (no page pins a page)
    files.filter(function (r) { return /\.html$/.test(r); }).forEach(function (r) {
      var f = path.join(dir, r);
      fs.writeFileSync(f, stamp(fs.readFileSync(f, 'utf8'), version, sri));
    });
    var out = { version: version, commit: commit || null, built: new Date().toISOString(), files: {} };
    files.forEach(function (r) { out.files[r] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, r))).digest('hex'); });
    fs.writeFileSync(path.join(dir, 'version.json'), JSON.stringify(out, null, 1) + '\n');
    return out;
  }

  if (typeof require === 'function' && typeof module === 'object' && require.main === module) {
    var a = process.argv.slice(2);
    if (a.length < 2) { console.error('usage: node release.js <site dir> <version> [commit]'); process.exit(2); }
    var r = build(a[0], a[1], a[2]);
    console.log('release ' + r.version + (r.commit ? ' (' + r.commit + ')' : '') + ': ' + Object.keys(r.files).length + ' files listed, pages pinned');
  }
  return { refs: refs, stamp: stamp, source: source, build: build, TEXT: TEXT };
});
