'use strict';
// node compare.js [out.json]: another implementation's results against expected.json
const fs = require('fs');
const path = require('path');
const { diff } = require('./run.js');
const want = JSON.parse(fs.readFileSync(path.join(__dirname, 'expected.json'), 'utf8')).results;
const got = JSON.parse(fs.readFileSync(process.argv[2] || path.join(__dirname, 'out.json'), 'utf8')).results;
const d = diff(want, got);
console.log(d.length ? d.join('\n') : `all ${want.length} cases match expected.json byte for byte`);
process.exitCode = d.length ? 1 : 0;
