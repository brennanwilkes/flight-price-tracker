'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { markHidden, hiddenFirst, plainQueue } = require('../scraper/src/trips/hidden-queue');

test('hidden cells\' searches (outbound or return) go first, order kept', () => {
  const fareKeys = new Map([['out1', 'A|B'], ['out2', 'C|D']]);
  const list = [{ keys: ['out2'] }, { keys: ['out1,"selected":[1]'] }, { keys: ['other'] }, { keys: ['out1'] }];
  assert.strictEqual(markHidden(list, { cell: 'A|B,X|Y' }, fareKeys), 2);
  assert.deepStrictEqual(hiddenFirst(list).map((s) => s.keys[0]), ['out1,"selected":[1]', 'out1', 'out2', 'other']);
});

test('plain pages: no full lists or far dates, hidden cells first, what listed nothing today last', () => {
  const now = Date.parse('2026-12-26T03:00:00Z');
  const q = { out: '2027-09-20' };
  const list = [
    { q, keys: ['empty', 'full empty'], hidden: true },
    { q, keys: ['a', 'full a'] },
    { q, keys: ['full b'] },
    { q: { out: '2027-12-01' }, keys: ['far'] },
    { q, keys: ['emptyLongAgo'] },
    { q, keys: ['c'], hidden: true },
  ];
  const tried = { empty: '2026-12-26T01:00:00Z', emptyLongAgo: '2026-12-24T01:00:00Z' };
  assert.deepStrictEqual(plainQueue(list, tried, now, '2027-11-19').map((s) => s.keys), [['c'], ['a'], ['emptyLongAgo'], ['empty']]);
});
