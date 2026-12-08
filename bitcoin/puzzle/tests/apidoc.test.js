// The public API's descriptions (API.md, the /api page's tables, the agents' skill, llms.txt's list) are what
// tools/apidoc.js writes from web/apicat.js; every MCP tool and every endpoint is described.
// Run: node bitcoin/puzzle/tests/apidoc.test.js
'use strict';
const fs = require('fs');
const { ok, done } = require('./engine.js');
const D = require('../tools/apidoc.js');
const C = require('../web/apicat.js');

const w = D.want();
for (const [f, text] of Object.entries(w)) ok(fs.existsSync(f) && fs.readFileSync(f, 'utf8') === text, require('path').basename(f) + ' is up to date with web/apicat.js (else: node bitcoin/puzzle/tools/apidoc.js)');
const md = w[D.OUT.md], page = w[D.OUT.page];
ok(C.ENDPOINTS.every((e) => md.includes('`GET ' + e.path)) && C.TOOLS.every((t) => md.includes('`' + t.name + '`')), 'API.md describes every endpoint and every MCP tool');
ok(C.TOOLS.every((t) => page.includes('>' + t.name + '<')) && page.includes(C.MCP.url), 'the /api page lists every tool and the MCP server\'s address');
ok(C.ENDPOINTS.every((e) => /^\/api\//.test(e.path) && e.what && e.fields && typeof e.cache === 'number'), 'every endpoint has a path under /api/, what it answers, its fields and its cache');
ok(C.ENDPOINTS.filter((e) => e.tool).every((e) => C.TOOLS.some((t) => t.name === e.tool)), 'every endpoint\'s tool is one of the tools');
ok(new Set(C.TOOLS.map((t) => t.name)).size === C.TOOLS.length && C.TOOLS.every((t) => /^puzzle_[a-z_]+$/.test(t.name)), 'tool names unique, puzzle_*');
done();
