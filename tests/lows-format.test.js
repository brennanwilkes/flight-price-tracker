'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLedger, writeLedger, encodeLedger, decodeLedger } = require('../scraper/src/trips/lows');

const sample = () => ({
  'YVR,hybrid,MNL,MNL': {
    '2026-12-20,2027-01-10': { total: 1234, at: '2026-12-04T10:15:30.000Z' },
    '2027-02-01,2027-02-15': { total: 999.5, at: '2026-12-04T10:15:30.123Z' },
  },
  'YVR,economy,HAN,HAN+SGN': { '2027-03-01,2027-03-20': { total: 800, at: '2026-11-30T00:00:00Z' } },
  'multi,economy,YVR-MNL SGN-YVR': { '2027-01-05,2027-01-12,2027-01-19': { total: 1500, at: '2026-12-01T05:00:00.000Z' } },
  odd: { 'not-a-date,x': { total: 1, at: 'whenever' }, '2026-02-30,2026-03-01': { total: 2, at: '2026-12-04T10:15:30.000Z' } },
});

test('compact format round-trips exactly', () => {
  const ledger = sample();
  assert.deepEqual(decodeLedger(JSON.parse(JSON.stringify(encodeLedger(ledger)))), ledger);
});

test('file round-trip is smaller than the old format', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lows-'));
  const file = path.join(dir, 'state', 'lows.json');
  const stats = {};
  writeLedger(file, sample(), stats);
  assert.equal(stats.bytes, fs.statSync(file).size);
  assert.deepEqual(readLedger(file), sample());
  assert.ok(stats.bytes < JSON.stringify(sample(), null, 1).length / 2);
});

test('the old plain format is still read, and a missing file is empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lows-'));
  const file = path.join(dir, 'lows.json');
  fs.writeFileSync(file, `${JSON.stringify(sample(), null, 1)}\n`);
  assert.deepEqual(readLedger(file), sample());
  assert.deepEqual(readLedger(path.join(dir, 'none.json')), {});
});
