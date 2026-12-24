'use strict';
// The vectors of ../vectors (cases.json -> expected.json), byte for byte, from the inputs alone: no native search
// (each case carries its truth table). A change to the protocol code that moves one byte of a record fails here;
// regenerate with `node vectors/gen.js` only when the spec changed, and check a second implementation against it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { runAll, diff } = require('../vectors/run.js');

test('vectors: every case of cases.json gives expected.json', () => {
  const want = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vectors', 'expected.json'), 'utf8')).results;
  const d = diff(want, runAll());
  assert.deepStrictEqual(d, []);
});
