// What faults.js and limits.js share: pool.db opened read-only from `node <script> [DATA_DIR] [days, 30]`, and a
// plain-text table (numbers right-aligned)
'use strict';
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function open() {
  const dir = process.argv[2] || process.env.DATA_DIR || path.join(__dirname, 'data');
  const days = Number(process.argv[3] || 30);
  return { db: new DatabaseSync(path.join(dir, 'pool.db'), { readOnly: true }), days };
}
function table(head, rows) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const cell = (c, i) => (typeof c === 'number' ? String(c).padStart(w[i]) : String(c).padEnd(w[i]));
  const line = (r) => r.map(cell).join('  ');
  console.log(line(head));
  rows.forEach((r) => console.log(line(r)));
}

module.exports = { open, table };
