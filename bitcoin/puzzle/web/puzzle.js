/* /puzzle/<n>: refreshes the server-rendered page every minute with the same BBRender.puzzle the server uses
   (api/pages.js). Runs again on every visit (nav.js). */
(function () {
  'use strict';
  var R = window.BBRender;
  function $(id) { return document.getElementById(id); }
  if (!$('pz-intro')) return;
  var m = location.pathname.match(/^\/puzzle\/(\d{1,3})$/), n = m ? Number(m[1]) : 0;
  if (!(n >= 1 && n <= 160)) return;
  var get = window.BBLive.get;
  function put(id, v, html) {
    var el = $(id); if (!el) return;
    if (html) window.BBLive.html(el, v); else if (el.textContent !== v) el.textContent = v;
  }
  // nav.js swapped in another page: an answer on its way writes nothing into it
  var left = false;
  function load() {
    Promise.all([get('/api/puzzles/' + n), get('/api/puzzles').catch(function () { return null; })]).then(function (r) {
      if (left) return;
      var v = R.puzzle(r[0], r[1]);
      Object.keys(v.text).forEach(function (id) { put(id, v.text[id]); });
      Object.keys(v.html).forEach(function (id) { put(id, v.html[id], true); });
      document.title = v.head.title;
    }).catch(function () { if (!left && window.BBNoData) window.BBNoData(); });
  }
  load();
  // every minute while the tab is seen (head.js), and at once when it is shown again
  var timer = window.BBLive.every(load, 60000);
  window.addEventListener('bb:leave', function () { left = true; timer.stop(); }, { once: true });
})();
