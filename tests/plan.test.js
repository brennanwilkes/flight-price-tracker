'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planSweep, graphKey, allGraphs, networkPairs, staleAfterHours } = require('../scraper/src/sweep/plan');
const { plainDates, plainGraph, splitPlain, sparseAgain } = require('../scraper/src/sweep/plain');
const { flightsOf } = require('../scraper/src/trips/details');
const { airportsOf } = require('../frontend/app/cities.js');

const config = {
  origins: ['YVR'], core: ['ICN'], longCabins: ['Y'],
  tiers: [{ kind: 'long', homes: ['YVR'], cities: 'core', lengths: [14], maxAgeHours: 2 }],
};
const g = { routeId: 'YVR-ICN-Y', tripLen: 14 };
const now = Date.parse('2026-11-02T12:00:00Z');
const ago = (h) => new Date(now - h * 3600e3).toISOString();

test('planSweep: a failing graph waits its max age, doubling per failure, not the front of every sweep', () => {
  const plan = (fails, state = {}) => planSweep(config, state, { pairs: {} }, now, null, fails).some((x) => graphKey(x) === graphKey(g));
  assert.ok(plan({}), 'never scraped: due');
  assert.ok(!plan({ [graphKey(g)]: { n: 1, at: ago(1) } }), 'failed an hour ago: waits 2 h');
  assert.ok(plan({ [graphKey(g)]: { n: 1, at: ago(2) } }));
  assert.ok(!plan({ [graphKey(g)]: { n: 3, at: ago(7) } }), 'third failure: waits 8 h');
  assert.ok(plan({ [graphKey(g)]: { n: 3, at: ago(8) } }));
  assert.ok(plan({ [graphKey(g)]: { n: 20, at: ago(24 * 7) } }), 'capped at a week');
});

test('planSweep: a graph that failed once moves up the queue as it waits, ahead of ones less overdue', () => {
  const cfg = { origins: ['YVR'], core: ['TYO', 'ICN'], longCabins: ['J'], tiers: [{ kind: 'long', homes: ['YVR'], cities: 'core', lengths: [14], oneWay: false, maxAgeHours: 4 }] };
  const state = { 'YVR-TYO-J|14': ago(240), 'YVR-ICN-J|14': ago(8) };
  const order = (failedAgo) => planSweep(cfg, state, { pairs: {} }, now, null, { 'YVR-TYO-J|14': { n: 1, at: ago(failedAgo) } }).map((x) => x.routeId);
  assert.deepStrictEqual(order(3), ['YVR-ICN-J'], 'still waiting');
  assert.deepStrictEqual(order(5), ['YVR-ICN-J', 'YVR-TYO-J'], 'just due again: behind');
  assert.deepStrictEqual(order(200), ['YVR-TYO-J', 'YVR-ICN-J'], 'waited long: first');
});

test('planSweep: a focus city\'s long hauls first (its country\'s other gateways too), due or not, not ones scraped within the hour', () => {
  const cfg = { origins: ['YVR'], core: ['TYO', 'OSA', 'ICN'], longCabins: ['J'], tiers: [{ kind: 'long', homes: ['YVR'], cities: 'core', lengths: [14], oneWay: true, maxAgeHours: 12 }] };
  const all = allGraphs(cfg, { pairs: {} });
  const state = Object.fromEntries(all.map((x) => [graphKey(x), ago(2)])); // none due (12 h)
  state['YVR-OSA-J-OW|0'] = ago(0.5); // scraped within the hour: not again
  const got = planSweep(cfg, state, { pairs: {} }, now, null, {}, ['TYO']);
  assert.deepStrictEqual(got.map((x) => x.routeId).sort(), ['OSA-YVR-J-OW', 'TYO-YVR-J-OW', 'YVR-OSA-J', 'YVR-TYO-J', 'YVR-TYO-J-OW'].sort());
  assert.ok(got.every((x) => x.focus));
});

test('planSweep with sales: hours since scraped × √(CAD of sales + 50), across tiers; max age still decides what is due', () => {
  const cfg = { origins: ['YVR'], core: ['ICN'], longCabins: ['Y'], tiers: [
    { kind: 'long', homes: ['YVR'], cities: 'core', lengths: [14], maxAgeHours: 2 },
    { kind: 'long', homes: ['YVR'], cities: 'other', lengths: [14], maxAgeHours: 4 }] };
  const fresh = Object.fromEntries(allGraphs(cfg, { pairs: {} }).map((x) => [graphKey(x), ago(1)]));
  const state = { ...fresh, 'YVR-ICN-Y|14': ago(10), 'YVR-TYO-Y|14': ago(16) };
  const order = (sales) => planSweep(cfg, state, { pairs: {} }, now, null, {}, [], sales).map((x) => x.routeId);
  assert.deepStrictEqual(order(null), ['YVR-ICN-Y', 'YVR-TYO-Y'], 'max-age order: 5× vs 4× overdue');
  assert.deepStrictEqual(order({}), ['YVR-TYO-Y', 'YVR-ICN-Y'], 'no sales: oldest first');
  assert.deepStrictEqual(order({ 'YVR-ICN-Y|14': 150 }), ['YVR-ICN-Y', 'YVR-TYO-Y'], '10 h × √200 beats 16 h × √50');
  assert.deepStrictEqual(order({ 'YVR-ICN-Y|14': 50 }), ['YVR-TYO-Y', 'YVR-ICN-Y'], '10 h × √100 loses to 16 h × √50');
  assert.deepStrictEqual(planSweep(cfg, fresh, { pairs: {} }, now, null, {}, [], {}), [], 'fresh: nothing due');
});

test('staleAfterHours: twice the max age, never under config.staleMinHours', () => {
  const hours = (maxAgeHours) => staleAfterHours({ ...config, staleMinHours: 240, tiers: [{ ...config.tiers[0], maxAgeHours }] }, { pairs: {} })('YVR-ICN-Y', 14);
  assert.strictEqual(hours(2), 240);
  assert.strictEqual(hours(150), 300);
  assert.strictEqual(staleAfterHours({ ...config, staleMinHours: 240 }, { pairs: {} })('YYJ-ICN-Y', 14), -Infinity, 'not in the config: stale at any age');
});

test('hops with `gateways`: Vietnam anchors to and from gateways only; the network checks no other pairs', () => {
  const cfg = { ...config, tiers: [...config.tiers, { kind: 'hops', vietnam: true, gateways: true, maxAgeHours: 10 }] };
  const pairs = [['TYO', 'HAN'], ['HAN', 'TYO'], ['HUI', 'SGN'], ['CNX', 'HAN'], ['TYO', 'ICN'], ['HNL', 'TYO']];
  assert.deepStrictEqual([...networkPairs(cfg, pairs)].sort(), ['HAN-TYO', 'HUI-SGN', 'TYO-HAN']);
});

test('splitPlain: an empty graph rests alone, not its route, 12 h doubling to a week', () => {
  const work = [{ routeId: 'YVR-TYO-Y', tripLen: 14 }, { routeId: 'YVR-TYO-Y', tripLen: 15 }];
  const resting = (entry) => splitPlain(work, { 'YVR-TYO-Y|14': entry }, now).browser.map(graphKey);
  assert.deepStrictEqual(splitPlain(work, {}, now), { plain: work, browser: [] });
  assert.deepStrictEqual(resting({ n: 1, at: ago(11) }), ['YVR-TYO-Y|14']);
  assert.deepStrictEqual(resting({ n: 1, at: ago(12) }), []);
  assert.deepStrictEqual(resting({ n: 2, at: ago(23) }), ['YVR-TYO-Y|14']);
  assert.deepStrictEqual(resting({ n: 2, at: ago(24) }), []);
  assert.deepStrictEqual(resting({ n: 30, at: ago(24 * 7) }), [], 'capped at a week');
  assert.deepStrictEqual(sparseAgain(undefined, ago(0)), { n: 1, at: ago(0) });
  assert.deepStrictEqual(sparseAgain({ n: 1, at: ago(12) }, ago(0)), { n: 2, at: ago(0) });
});

test('plainGraph: its pages\' flights are kept under the keys the flight checks look up', async () => {
  const rows = [{ price: 900, legs: [{}] }, { price: 800, legs: [{}] }];
  const run = async (tripLen) => {
    const searches = [];
    const search = async (q) => (q.out === '2027-09-06' ? [] : rows);
    const r = await plainGraph({ from: airportsOf('YVR'), to: airportsOf('TYO'), cabin: 'J', tripLen }, ['2027-09-01', '2027-09-06'], { concurrency: 1, stop: () => false, searches, search });
    assert.strictEqual(r.empty, 1);
    assert.strictEqual(r.cells[0].price, 800);
    assert.strictEqual(searches.length, 1, 'an empty page is not kept');
    assert.deepStrictEqual(searches[0][2], rows);
    return searches[0][0];
  };
  const keyOf = (ticket) => JSON.stringify(flightsOf({ order: [[0, 'out']], tickets: [ticket] })[0].query);
  const ticket = { from: 'YVR', to: 'TYO', cabin: 'J', date: '2027-09-01' };
  assert.strictEqual(await run(14), keyOf({ ...ticket, kind: 'rt', ret: '2027-09-15' }));
  assert.strictEqual(await run(null), keyOf({ ...ticket, kind: 'ow' }));
});

test('plainDates: the offsets of a stride cover every day once', () => {
  const dates = (offset) => plainDates('2027-09-01', '2027-09-12', Date.parse('2027-01-01T00:00:00Z'), 5, offset);
  assert.deepStrictEqual(dates(0), ['2027-09-01', '2027-09-06', '2027-09-11']);
  assert.deepStrictEqual(dates(4), ['2027-09-05', '2027-09-10']);
  const all = [0, 1, 2, 3, 4].flatMap(dates);
  assert.strictEqual(all.length, 12);
  assert.strictEqual(new Set(all).size, 12);
});
