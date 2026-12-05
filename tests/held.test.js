'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { plan, useHeld } = require('../scraper/src/trips/details');
const { fareKey } = require('../scraper/src/trips/fares');
const { legsKey } = require('../scraper/src/trips/bookings');

const ticket = { kind: 'ow', from: 'YVR', to: 'TYO', cabin: 'J', date: '2027-09-15', price: 2000 };
const opt = (code, price) => ({ price, min: 600, airlines: ['X'], stops: [], legs: [{ code, from: 'YVR', to: 'NRT', dep: '10:40', arr: '12:40', depDate: '2027-09-15', arrDate: '2027-09-16', min: 600 }] });
const flights = [{ ticket, dir: 'out', query: {}, price: 2000 }];
const pick = (list) => plan(flights, [list])[0].legs[0].code;

test('the outbound shown before holds within STICK, and gives way past it', () => {
  const shown = opt('ZG21', 2000);
  useHeld(new Map([[`${fareKey(ticket)}|out`, legsKey(shown.legs)]]), 0.03);
  assert.strictEqual(pick([opt('AC3', 1960), shown]), 'ZG21', '2% cheaper: held');
  assert.strictEqual(pick([opt('AC3', 1900), shown]), 'AC3', '5% cheaper: replaced');
  useHeld(null, 0.03);
  assert.strictEqual(pick([opt('AC3', 1960), shown]), 'AC3', 'nothing held: the cheapest');
});
