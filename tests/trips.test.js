'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildTrips, nearestStay, reentersVietnam, scoreOf, addDays } = require('../frontend/app/build.js');

const D0 = '2027-10-01';
const day = (n) => addDays(D0, n);

/** Small fare world: lookups from plain tables. */
function world({ rt = {}, ow = {}, hops = {}, asiaRT = {} }) {
  return {
    homes: ['YVR'],
    cities: ['DAD', 'HAN', 'ICN', 'MNL'],
    anchors: { DAD: 0, HAN: 1 },
    departures: [D0],
    asiaRT: (from, to, out) => asiaRT[`${from}-${to}|${out}`] ?? [],
    roundTrip: (home, city, cabin, out) => rt[`${home}-${city}-${cabin}|${out}`] ?? [],
    oneWay: (from, to, cabin, date) => ow[`${from}-${to}-${cabin}|${date}`] ?? null,
    hop: (from, to, date) => hops[`${from}-${to}|${date}`] ?? null,
  };
}
const find = (trips, cls, i, o, set = '') => trips.find((t) => !t.via && t.cls === cls && t.in === i && t.out === o && t.set === set);

test('round trip to a city needs hops into and out of Da Nang for 5 nights', () => {
  const trips = buildTrips(world({
    rt: { [`YVR-ICN-J|${D0}`]: [{ ret: day(14), price: 4000 }] },
    hops: {
      [`ICN-DAD|${day(3)}`]: 200,
      [`DAD-ICN|${day(7)}`]: 150, // only 4 nights: not enough
      [`DAD-ICN|${day(8)}`]: 180,
    },
  }));
  const t = find(trips, 'hybrid', 'ICN', 'ICN');
  assert.strictEqual(t.total, 4380);
  assert.deepStrictEqual(t.tickets.map((k) => `${k.from}-${k.to} ${k.date}`), [
    `YVR-ICN ${D0}`, `ICN-DAD ${day(3)}`, `DAD-ICN ${day(8)}`,
  ]);
  assert.strictEqual(t.sameDay, false);
  assert.strictEqual(find(trips, 'economy', 'ICN', 'ICN'), undefined); // no economy long legs priced
});

test('open jaw: in one city, home from another; cheapest wins; cabins never mixed', () => {
  const trips = buildTrips(world({
    ow: {
      [`YVR-DAD-J|${D0}`]: 2500,
      [`MNL-YVR-J|${day(15)}`]: 2000,
      [`DAD-YVR-J|${day(15)}`]: 3000,
      [`MNL-YVR-Y|${day(15)}`]: 500, // economy back must not pair with business out
    },
    hops: { [`DAD-MNL|${day(10)}`]: 120 },
  }));
  assert.strictEqual(find(trips, 'hybrid', 'DAD', 'MNL').total, 4620);
  assert.strictEqual(find(trips, 'hybrid', 'DAD', 'DAD').total, 5500);
  assert.ok(!trips.some((t) => t.cls === 'economy'));
  assert.ok(trips.every((t) => t.tickets.every((k) => k.cabin === (k.from === 'YVR' || k.to === 'YVR' ? 'J' : 'Y'))));
});

test('same-day connection is allowed but marked; trip length stays within 14-21 days', () => {
  const trips = buildTrips(world({
    rt: { [`YVR-ICN-J|${D0}`]: [{ ret: day(13), price: 100 }, { ret: day(14), price: 4000 }] },
    hops: {
      [`ICN-MNL|${day(1)}`]: 90, // the day the Pacific flight lands
      [`MNL-DAD|${day(1)}`]: 80, // and on again the same day
      [`DAD-ICN|${day(14)}`]: 100, // the day the flight home leaves
    },
  }));
  // No night in Seoul either way: still its row, the crossing (Da Nang is Hoi An's, never named).
  const t = find(trips, 'hybrid', 'ICN', 'ICN');
  assert.strictEqual(t.total, 4270);
  assert.strictEqual(t.days, 14);
  assert.strictEqual(t.sameDay, true);
});

test('alts counts other date sets about the same price (business 2%, economy 5%), per month and overall', () => {
  const { similarCount } = require('../frontend/app/build.js');
  // As buildTrips keeps them: route → month → (day number × 64 + length) → cheapest total.
  const table = (route, list) => {
    const months = new Map();
    for (const [depart, ret, total] of list) {
      const m = months.get(depart.slice(0, 7)) ?? new Map();
      m.set((Date.parse(depart) / 864e5) * 64 + (Date.parse(ret) - Date.parse(depart)) / 864e5, total);
      months.set(depart.slice(0, 7), m);
    }
    return new Map([[route, months]]);
  };
  const sets = table('YVR|hybrid|MNL|MNL|', [
    ['2027-09-05', '2027-09-22', 4000], // the best
    ['2027-09-06', '2027-09-23', 4080], // +2%: counts
    ['2027-09-07', '2027-09-24', 4081], // just over
    ['2027-10-01', '2027-10-18', 4010], // other month
  ]);
  const trip = { home: 'YVR', cls: 'hybrid', in: 'MNL', out: 'MNL', set: '', total: 4000, depart: '2027-09-05', ret: '2027-09-22' };
  assert.equal(similarCount(sets, trip, '2027-09'), 1);
  assert.equal(similarCount(sets, trip), 2);
  const eco = table('YVR|economy|MNL|MNL|', [['2027-09-05', '2027-09-22', 1000], ['2027-09-06', '2027-09-23', 1050], ['2027-09-07', '2027-09-24', 1051]]);
  assert.equal(similarCount(eco, { ...trip, cls: 'economy', total: 1000 }), 1);
});

test('isSafe: no flight on the day the previous one lands (long haul counted as landing day 1)', () => {
  const { isSafe } = require('../frontend/app/build.js');
  const hop = (date) => ({ from: 'A', to: 'B', date, price: 1 });
  assert.equal(isSafe('2027-09-01', [hop('2027-09-03'), hop('2027-09-08')], '2027-09-15'), true);
  assert.equal(isSafe('2027-09-01', [hop('2027-09-02')], '2027-09-15'), false); // hop on landing day
  assert.equal(isSafe('2027-09-01', [hop('2027-09-03'), hop('2027-09-03')], '2027-09-15'), false); // same-day chain
  assert.equal(isSafe('2027-09-01', [hop('2027-09-15')], '2027-09-15'), false); // home the day of the last hop
});

test('Vietnam open jaw: in at Hanoi, Hoi An overland (a ground day each way from Hanoi), out of Da Nang', () => {
  const trips = buildTrips(world({
    ow: { [`YVR-HAN-Y|${D0}`]: 700, [`DAD-YVR-Y|${day(15)}`]: 800 },
    hops: {},
  }));
  // Landed day 1 in Hanoi, 1 day overland, 5 nights, 0 days to Da Nang: free from day 7 on.
  const t = find(trips, 'economy', 'HAN', 'DAD');
  assert.strictEqual(t.total, 1500);
  assert.deepStrictEqual(t.order, [[0, 'out'], [1, 'out']]);
  // Returning from Hanoi instead: the ground days count against the stay, still 1 + 1 + 5 + 1 ≤ 14.
  const back = buildTrips(world({ ow: { [`YVR-HAN-Y|${D0}`]: 700, [`HAN-YVR-Y|${day(14)}`]: 800 } }));
  assert.strictEqual(find(back, 'economy', 'HAN', 'HAN').total, 1500);
});

test('a return inside Asia, nested in the long-haul return, beats two one-ways', () => {
  const trips = buildTrips(world({
    rt: { [`YVR-MNL-Y|${D0}`]: [{ ret: day(17), price: 900 }] },
    hops: { [`MNL-DAD|${day(2)}`]: 150, [`DAD-MNL|${day(10)}`]: 150 },
    asiaRT: { [`MNL-DAD|${day(2)}`]: [{ ret: day(10), price: 180 }] },
  }));
  const t = find(trips, 'economy', 'MNL', 'MNL');
  assert.strictEqual(t.total, 1080);
  assert.deepStrictEqual(t.tickets.map((x) => `${x.kind} ${x.from}-${x.to}`), ['rt YVR-MNL', 'rt MNL-DAD']);
  assert.deepStrictEqual(t.order, [[0, 'out'], [1, 'out'], [1, 'back'], [0, 'back']]);
});

test('a nested return has to be flown on its day: too short for the Hoi An stay, no trip', () => {
  const trips = buildTrips(world({
    rt: { [`YVR-MNL-Y|${D0}`]: [{ ret: day(17), price: 900 }] },
    asiaRT: { [`MNL-DAD|${day(2)}`]: [{ ret: day(5), price: 100 }] },
  }));
  assert.strictEqual(find(trips, 'economy', 'MNL', 'MNL'), undefined);
});

test('the Hoi An stay is checked against real flights: an overnight flight in leaves it short', async () => {
  const { addDetails } = require('../scraper/src/trips/details');
  const [t] = buildTrips(world({
    rt: { [`YVR-ICN-Y|${D0}`]: [{ ret: day(14), price: 900 }] },
    hops: { [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(8)}`]: 180 },
  })).filter((x) => !x.via && x.cls === 'economy');
  assert.deepStrictEqual(t.stay, { after: 1, need: 5 });
  const opt = (from, to, depDate, arrDate, price) => ({ price, min: 300, airlines: ['X'], stops: [], legs: [{ code: 'X1', airline: 'X', from, to, dep: '10:00', arr: '15:00', depDate, arrDate, min: 300 }] });
  const run = async (dadArrives) => {
    const trip = structuredClone(t);
    const answers = {
      ICN: [opt('YVR', 'ICN', D0, day(1), 900)],
      DAD: [opt('ICN', 'DAD', day(3), dadArrives, 200)],
      back: [opt('DAD', 'ICN', day(8), day(8), 180)],
      home: [opt('ICN', 'YVR', day(14), day(14), 0)],
    };
    const cache = new Map();
    const { flightsOf } = require('../scraper/src/trips/details');
    for (const f of flightsOf(trip)) {
      const k = f.dir === 'back' ? 'home' : f.query.to === 'ICN' && f.query.from === 'YVR' ? 'ICN' : f.query.to === 'DAD' ? 'DAD' : 'back';
      cache.set(JSON.stringify(f.query), Promise.resolve(answers[k]));
    }
    const stats = await addDetails([trip], cache);
    return { connects: trip.connects, stay: stats.stay };
  };
  assert.deepStrictEqual(await run(day(3)), { connects: true, stay: 0 });
  assert.deepStrictEqual(await run(day(4)), { connects: false, stay: 1 }); // lands next day: 4 nights
});

test('stay ranges: a hop that can move a few days at about the same price widens the stays around it', () => {
  const hops = { [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(8)}`]: 180 };
  for (let n = 9; n <= 11; n++) hops[`DAD-ICN|${day(n)}`] = 185; // within 5% (economy) of a 1280 total
  hops[`DAD-ICN|${day(12)}`] = 400;
  hops[`ICN-DAD|${day(1)}`] = 260; // over day 3 by more than its shape penalties (2 nights before Hoi An, Seoul at both ends: build.js)
  const fares = world({ rt: { [`YVR-ICN-Y|${D0}`]: [{ ret: day(14), price: 900 }] }, hops });
  const t = buildTrips(fares).find((x) => !x.via && x.cls === 'economy');
  const { flexOf } = require('../frontend/app/flex.js');
  // Stays: 0 = Seoul before Da Nang (lands day 1, hop day 3), 1 = Da Nang (5 nights), 2 = Seoul after.
  // Da Nang can't get shorter (Hoi An minimum). One flight moves at a time: the hop out can wait
  // until day 11 (Da Nang +3, Seoul after −3); the hop in can go 2 days early (Seoul before −2).
  assert.deepStrictEqual(flexOf(t, fares), [[0, 2, 0], [1, 0, 3], [2, 3, 0]]);
});

test('lowest ever: the ledger marks any-date and same-date lows, and only records checked cells', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { markLows } = require('../scraper/src/trips/lows');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lows-'));
  // Two tickets: the long return (total - 200) and a hop; the hop's price stays put.
  const cell = (total, depart, connects = true) => ({ total, depart, ret: addDays(depart, 14), connects, tickets: [
    { kind: 'rt', cabin: 'J', from: 'YVR', to: 'MNL', date: depart, ret: addDays(depart, 14), price: total - 200 },
    { kind: 'ow', cabin: 'Y', from: 'MNL', to: 'DAD', date: addDays(depart, 2), price: 200 },
  ] });
  const row = (trip) => ({ in: 'MNL', out: 'MNL', hybrid: trip, economy: null, months: {} });
  const at = '2026-11-01T00:00:00Z';
  markLows(dir, [[{ YVR: [row(cell(4000, '2027-09-01'))] }]], at);
  markLows(dir, [[{ YVR: [row(cell(3900, '2027-09-05'))] }]], at);
  markLows(dir, [[{ YVR: [row(cell(3000, '2027-09-09', false))] }]], at); // not checked: not recorded
  const r = row(cell(4100, '2027-09-01'));
  const r2 = row(cell(4200, '2027-09-01'));
  // A marking-only pass and a recording pass in one call: both are marked against the lows before it.
  markLows(dir, [[{ YVR: [r] }, { record: false }], [{ YVR: [r2] }, { record: true }]], at);
  assert.deepStrictEqual(r2.hybrid.low, r.hybrid.low);
  assert.deepStrictEqual(r.hybrid.low, { any: { total: 3900, depart: '2027-09-05', ret: '2027-09-19' }, same: { total: 4000, at } });
  // Per ticket: the long return went up on these dates (it moved the total); the hop didn't.
  assert.deepStrictEqual(r.hybrid.tickets[0].low, { any: { total: 3700, dates: '2027-09-05,2027-09-19' }, same: { total: 3800, at } });
  assert.deepStrictEqual(r.hybrid.tickets[1].low, { any: { total: 200, dates: '2027-09-03' }, same: { total: 200, at } });
});

test('multi-city: two long one-ways become one open-jaw ticket, flights and order carried over', () => {
  const { merge, groupsOf } = require('../scraper/src/trips/multi');
  const [t] = buildTrips(world({
    ow: { [`YVR-ICN-J|${D0}`]: 3000, [`DAD-YVR-J|${day(15)}`]: 3200 },
    hops: { [`ICN-DAD|${day(3)}`]: 200 },
  })).filter((x) => !x.via && x.cls === 'hybrid');
  t.tickets[0].flights = { out: { legs: ['a'] } };
  const [g] = groupsOf(t, ['YVR']);
  assert.deepStrictEqual(g.replace, [0, 2]);
  merge(t, g, 4500);
  assert.deepStrictEqual(t.tickets.map((x) => `${x.kind} ${x.from}-${x.to} ${x.price}`), ['multi YVR-YVR 4500', 'ow ICN-DAD 200']);
  assert.deepStrictEqual(t.order, [[0, 'leg0'], [1, 'out'], [0, 'leg1']]);
  assert.deepStrictEqual(t.tickets[0].flights, { leg0: { legs: ['a'] } });
  assert.strictEqual(t.total, 4700);
  assert.match(t.tickets[0].url, /tfs=/);
});

test('need: only trips with a night in every listed city, the cheapest of those', () => {
  const w = world({
    rt: { [`YVR-ICN-J|${D0}`]: [{ ret: day(16), price: 4000 }] },
    hops: {
      [`ICN-DAD|${day(3)}`]: 100,
      [`DAD-ICN|${day(8)}`]: 100, // cheapest: never in Manila
      [`DAD-MNL|${day(8)}`]: 150,
      [`MNL-ICN|${day(9)}`]: 150, // a night in Manila
      [`MNL-ICN|${day(8)}`]: 10, // same day through Manila: changes planes, no night
    },
  });
  const all = find(buildTrips(w), 'hybrid', 'ICN', 'ICN');
  assert.strictEqual(all.total, 4200);
  const trips = buildTrips(w, { need: ['MNL'] });
  const t = find(trips, 'hybrid', 'ICN', 'ICN');
  assert.strictEqual(t.total, 4400);
  assert.ok(trips.every((x) => !x.via));
  assert.strictEqual(buildTrips(w, { need: ['MNL', 'HAN'] }).length, 0);
});

test('flights are picked together: a cheaper long haul landing later wins if the next flight still connects', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const leg = (from, to, depDate, dep, arrDate, arr, price, airline) => ({ price, min: 0, airlines: [airline], stops: [], legs: [{ code: `${airline}1`, airline, from, to, dep, arr, depDate, arrDate, min: 0 }] });
  const trip = {
    order: [[0, 'out'], [1, 'out']],
    tickets: [
      { kind: 'ow', cabin: 'J', from: 'YVR', to: 'BKK', date: '2027-09-01', price: 5100 },
      { kind: 'ow', cabin: 'Y', from: 'BKK', to: 'HAN', date: '2027-09-03', price: 232 },
    ],
  };
  const answers = [
    [leg('YVR', 'BKK', '2027-09-01', '14:00', '2027-09-02', '23:00', 5220, 'JL'), leg('YVR', 'BKK', '2027-09-01', '23:55', '2027-09-03', '12:05', 5066, 'PR')],
    [leg('DMK', 'HAN', '2027-09-03', '06:40', '2027-09-03', '08:30', 232, 'FD'), leg('BKK', 'HAN', '2027-09-03', '17:00', '2027-09-03', '19:00', 260, 'VN')],
  ];
  const cache = new Map(flightsOf(trip).map((f, i) => [JSON.stringify(f.query), Promise.resolve(answers[i])]));
  await addDetails([trip], cache);
  assert.deepStrictEqual(trip.tickets.map((t) => t.flights.out.airlines[0]), ['PR', 'VN']);
  assert.strictEqual(trip.total, 5326);
});

test('ticket ▲/▼: its price 24 h before, from state/ticket-prices.json', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { markLows } = require('../scraper/src/trips/lows');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prices-'));
  const cell = (price) => ({ total: price, depart: '2027-09-01', ret: '2027-09-15', connects: true, tickets: [
    { kind: 'ow', cabin: 'Y', from: 'YVR', to: 'MNL', date: '2027-09-01', price },
  ] });
  const run = (price, at) => { const r = { in: 'MNL', out: 'MNL', hybrid: cell(price), economy: null, months: {} }; markLows(dir, [[{ YVR: [r] }]], at); return r.hybrid.tickets[0].was; };
  assert.strictEqual(run(1200, '2026-11-01T00:00:00Z'), undefined);
  assert.strictEqual(run(1250, '2026-11-01T12:00:00Z'), undefined); // nothing a day old yet
  assert.strictEqual(run(1231, '2026-11-02T06:00:00Z'), 1200); // in force 24 h before: the first price
  assert.strictEqual(run(1231, '2026-11-02T13:00:00Z'), 1250);
  assert.strictEqual(run(1231, '2026-11-05T00:00:00Z'), undefined); // unchanged for days: no change shown
});

test('trip shape, at about the same price: Hoi An first, then the other city (C)', () => {
  // Seoul 6 nights then Hoi An, or Hoi An then Seoul 6 nights: same price, Hoi An first wins.
  const fares = (first) => world({
    rt: { [`YVR-ICN-Y|${D0}`]: [{ ret: day(14), price: 900 }] },
    hops: { [`ICN-DAD|${day(1)}`]: 200 + first, [`DAD-ICN|${day(7)}`]: 200, [`ICN-DAD|${day(7)}`]: 200, [`DAD-ICN|${day(13)}`]: 200 },
  });
  const hops = (t) => t.tickets.slice(1).map((k) => `${k.from}-${k.to} ${k.date}`);
  const pick = (first) => buildTrips(fares(first)).find((x) => !x.via && x.cls === 'economy');
  assert.strictEqual(hops(pick(0))[0], `ICN-DAD ${day(1)}`); // straight to Hoi An
  // Hoi An first $60 dearer: more than Seoul first's penalties (6 nights before Hoi An, one night
  // in Seoul at the end: $49), so price wins.
  assert.deepStrictEqual(hops(pick(60)), [`ICN-DAD ${day(7)}`, `DAD-ICN ${day(13)}`]);
});

test('trip shape: 2+ nights in the hub at both ends counts against a trip (B)', () => {
  // Seoul 3 nights first either way (no earlier flight to Vietnam). After Hoi An: back to Seoul for
  // 3 nights, or Manila then home through Seoul the same day: $20 more, but Seoul at only one end.
  const t = buildTrips(world({
    rt: { [`YVR-ICN-Y|${D0}`]: [{ ret: day(14), price: 900 }] },
    hops: { [`ICN-DAD|${day(4)}`]: 180, [`DAD-ICN|${day(11)}`]: 180, [`DAD-MNL|${day(10)}`]: 100, [`MNL-ICN|${day(14)}`]: 100 },
  })).find((x) => !x.via && x.cls === 'economy');
  assert.deepStrictEqual(t.tickets.slice(1).map((k) => `${k.from}-${k.to}`), ['ICN-DAD', 'DAD-MNL', 'MNL-ICN']);
  assert.strictEqual(t.total, 900 + 380);
});

test('flights at about the same price: a short connection on a ticket beats a long one (A)', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const opt = (price, layover) => ({ price, min: 0, airlines: ['PR'], stops: [{ at: 'MNL', min: layover }], legs: [
    { code: 'PR1', airline: 'PR', from: 'YVR', to: 'MNL', dep: '10:00', arr: '15:00', depDate: '2027-09-01', arrDate: '2027-09-02', min: 0 },
    { code: 'PR2', airline: 'PR', from: 'MNL', to: 'BKK', dep: '18:00', arr: '20:00', depDate: '2027-09-03', arrDate: '2027-09-03', min: 0 },
  ] });
  const run = async (opts) => {
    const trip = { order: [[0, 'out']], tickets: [{ kind: 'ow', cabin: 'J', from: 'YVR', to: 'BKK', date: '2027-09-01', price: 5000 }] };
    const cache = new Map(flightsOf(trip).map((f) => [JSON.stringify(f.query), Promise.resolve(opts)]));
    await addDetails([trip], cache);
    return trip.tickets[0].price;
  };
  assert.strictEqual(await run([opt(5000, 22 * 60), opt(5060, 3 * 60)]), 5060); // 1.2% more, 19 h less
  assert.strictEqual(await run([opt(5000, 22 * 60), opt(5200, 3 * 60)]), 5000); // 4% more: price wins
});

test('stay ranges: the long flight home can move too, the trip kept 14–21 days', () => {
  const fares = world({
    ow: { [`YVR-ICN-Y|${D0}`]: 500, [`ICN-YVR-Y|${day(14)}`]: 500, [`ICN-YVR-Y|${day(15)}`]: 510, [`ICN-YVR-Y|${day(16)}`]: 530, [`ICN-YVR-Y|${day(17)}`]: 600 },
    hops: { [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(8)}`]: 180 },
  });
  const t = buildTrips(fares).find((x) => !x.via && x.cls === 'economy');
  const { flexOf } = require('../frontend/app/flex.js');
  // The last stay (Seoul, before flying home): 2 more nights within 5% of $1,380; never shorter
  // than a 14-day trip.
  assert.deepStrictEqual(flexOf(t, fares).find(([k]) => k === 2), [2, 0, 2]);
});

test('trip shape: a single overnight between flights counts against a trip', () => {
  // Into Hoi An from Seoul after 1 night, or after 2 nights for $10 more: 2 nights wins.
  const t = buildTrips(world({
    rt: { [`YVR-ICN-Y|${D0}`]: [{ ret: day(14), price: 900 }] },
    hops: { [`ICN-DAD|${day(2)}`]: 190, [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(13)}`]: 180 }, // back for 1 night: no hub at both ends
  })).find((x) => !x.via && x.cls === 'economy');
  assert.strictEqual(t.tickets[1].date, day(3));
});

test('rows: the crossing plus the other cities slept in 2+ nights, Vietnam named only when it is all there is', async () => {
  const { setOf, rowId } = require('../frontend/app/build.js');
  const { rowName } = await import('../frontend/app/cities.js');
  assert.strictEqual(setOf({ nights: { HAN: 3, BKK: 2, DAD: 5, MNL: 1 }, x: 'ICN', y: 'ICN' }), 'BKK');
  assert.strictEqual(setOf({ nights: { SIN: 2, BKK: 4 }, x: 'BKK', y: 'DPS' }), 'SIN');
  assert.strictEqual(setOf({ nights: { HAN: 3 }, x: 'ICN', y: 'SGN' }), '');
  assert.strictEqual(setOf({ nights: { HAN: 3, DAD: 5, PQC: 2 }, x: 'SGN', y: 'SGN' }), 'HAN+PQC');
  const r = { in: 'BKK', out: 'DPS', set: 'SIN+HAN' };
  assert.strictEqual(rowId(r), 'BKK-DPS+SIN+HAN');
  assert.strictEqual(rowName(r), 'Bangkok / Bali + Hanoi + Singapore');
  assert.strictEqual(rowName({ in: 'MNL', out: 'MNL', set: '' }), 'Manila');
});

test('rows: a crossing gets a row through another city even when that costs more than its cheapest', () => {
  const trips = buildTrips(world({
    rt: { [`YVR-ICN-J|${D0}`]: [{ ret: day(14), price: 4000 }] },
    hops: {
      [`ICN-DAD|${day(3)}`]: 200,
      [`DAD-ICN|${day(8)}`]: 180, // the cheapest: straight back to Seoul
      [`DAD-MNL|${day(8)}`]: 100,
      [`MNL-ICN|${day(11)}`]: 150, // or 3 nights in Manila first
    },
  }));
  assert.strictEqual(find(trips, 'hybrid', 'ICN', 'ICN').total, 4380);
  const t = find(trips, 'hybrid', 'ICN', 'ICN', 'MNL');
  assert.strictEqual(t.total, 4450);
  assert.deepStrictEqual(t.tickets.slice(1).map((k) => `${k.from}-${k.to}`), ['ICN-DAD', 'DAD-MNL', 'MNL-ICN']);
});

test('rows: a city never among the cheapest ways through still gets a row', () => {
  const via = (c, price) => ({ [`DAD-${c}|${day(8)}`]: price, [`${c}-ICN|${day(11)}`]: price });
  const trips = buildTrips({ ...world({
    rt: { [`YVR-ICN-J|${D0}`]: [{ ret: day(14), price: 4000 }] },
    hops: {
      [`ICN-DAD|${day(3)}`]: 200,
      ...via('MNL', 100), ...via('CEB', 100), ...via('SIN', 100), ...via('HKG', 100), ...via('TPE', 100),
      ...via('PEN', 300), // dearer than all five
    },
  }), cities: ['DAD', 'HAN', 'ICN', 'MNL', 'CEB', 'SIN', 'HKG', 'TPE', 'PEN'] });
  assert.strictEqual(find(trips, 'hybrid', 'ICN', 'ICN', 'PEN').total, 4800);
});

test('the Hoi An stay goes with the nearest Vietnam city that has the days: Da Nang over Hanoi', () => {
  // Hanoi 7 days, Seoul a night, then Da Nang 6: planned from Hanoi, moved to Da Nang (no ground days).
  const flights = [
    { kind: 'ow', from: 'MNL', to: 'HAN', date: day(2), price: 100 },
    { kind: 'ow', from: 'HAN', to: 'ICN', date: day(9), price: 100 },
    { kind: 'ow', from: 'ICN', to: 'DAD', date: day(10), price: 100 },
    { kind: 'ow', from: 'DAD', to: 'MNL', date: day(16), price: 100 },
  ];
  const stay = (at, need, i) => [...flights.slice(0, i), { kind: 'stay', from: at, to: at, need }, ...flights.slice(i)];
  const anchors = { DAD: 0, HAN: 1 };
  assert.deepStrictEqual(nearestStay('MNL', D0, stay('HAN', 7, 1), 17, anchors), stay('DAD', 5, 3));
  // Da Nang 4 nights only: stays in Hanoi. An open jaw (in at one city, out of another) is kept.
  const short = flights.map((f) => (f.to === 'DAD' ? { ...f, date: day(12) } : f));
  assert.deepStrictEqual(nearestStay('MNL', D0, [...short.slice(0, 1), { kind: 'stay', from: 'HAN', to: 'HAN', need: 7 }, ...short.slice(1)], 17, anchors)[1].from, 'HAN');
  const jaw = [flights[0], { kind: 'stay', from: 'HAN', to: 'DAD', need: 6 }, flights[3]];
  assert.deepStrictEqual(nearestStay('MNL', D0, jaw, 17, anchors), jaw);
});

test('trip shape: flying into Vietnam a second time counts the whole tolerance against a trip', () => {
  const stay = { kind: 'stay', from: 'DAD', to: 'DAD', need: 5 };
  const via = (to) => [stay, { kind: 'ow', from: 'DAD', to: 'ICN', date: day(7) }, { kind: 'ow', from: 'ICN', to, date: day(12) }];
  assert.strictEqual(reentersVietnam('DAD', via('MNL')), false);
  assert.strictEqual(reentersVietnam('DAD', via('HAN')), true);
  assert.strictEqual(reentersVietnam('MNL', [{ kind: 'ow', from: 'MNL', to: 'HAN', date: day(2) }, stay]), false);
  // Capped at the tolerance: back into Vietnam wins only when more than 5% cheaper (economy).
  const trip = (total, reentry) => ({ cls: 'economy', total, pen: 0, reentry });
  assert.ok(scoreOf(trip(1000, true)) > scoreOf(trip(1040, false)));
  assert.ok(scoreOf(trip(1000, true)) < scoreOf(trip(1060, false)));
});

test('landing days: a hop that only flies overnight lands the next day, so the Hoi An stay starts then', () => {
  const fares = (lands) => ({
    ...world({
      rt: { [`YVR-MNL-Y|${D0}`]: [{ ret: day(14), price: 900 }] },
      hops: { [`MNL-DAD|${day(2)}`]: 100, [`DAD-MNL|${day(7)}`]: 100, [`DAD-MNL|${day(8)}`]: 150 },
    }),
    lands: (from, to, date) => lands[`${from}|${to}|${date}`] ?? null,
  });
  const back = (trips) => trips.find((t) => !t.via && t.cls === 'economy').tickets.find((k) => k.from === 'DAD').date;
  assert.strictEqual(back(buildTrips(fares({}))), day(7)); // lands day 2: 5 nights by day 7
  assert.strictEqual(back(buildTrips(fares({ [`MNL|DAD|${day(2)}`]: 1 }))), day(8)); // lands day 3
  // A long flight out landing two days on (every home's): the same, from the start.
  const late = buildTrips(fares({ [`YVR|MNL|${D0}`]: 2, [`MNL|DAD|${day(2)}`]: 0 }));
  assert.ok(late.some((t) => !t.via && t.cls === 'economy'));
  const t0 = buildTrips({ ...fares({ [`YVR|MNL|${D0}`]: 2 }), hop: (f, to, d) => ({ [`MNL-DAD|${day(1)}`]: 100, [`DAD-MNL|${day(7)}`]: 100 })[`${f}-${to}|${d}`] ?? null });
  assert.strictEqual(t0.length, 0); // landed day 2: no flight on day 1 to take
});

test('Pacific stop: the long haul broken up at Honolulu, nights there both ways, its own row', () => {
  const w = world({
    ow: {
      [`YVR-ICN-J|${D0}`]: 3000, // direct, both ways: the plain row
      [`ICN-YVR-J|${day(16)}`]: 3000,
      [`YVR-HNL-J|${day(-2)}`]: 700, // out two days early, two nights in Honolulu
      [`HNL-ICN-J|${D0}`]: 1500, // lands day 1, like a flight from home
      [`ICN-HNL-J|${day(16)}`]: 1400, // home the same way, a night there
      [`HNL-YVR-J|${day(17)}`]: 600,
    },
    hops: { [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(9)}`]: 180 },
  });
  w.pacific = ['HNL'];
  const trips = buildTrips(w);
  assert.strictEqual(find(trips, 'hybrid', 'ICN', 'ICN').total, 6380);
  const t = find(trips, 'hybrid', 'ICN', 'ICN', 'HNL');
  assert.strictEqual(t.total, 4580);
  assert.strictEqual(t.depart, day(-2));
  assert.strictEqual(t.ret, day(17));
  assert.strictEqual(t.days, 19);
  assert.deepStrictEqual(t.tickets.map((k) => `${k.from}-${k.to} ${k.date} ${k.cabin}`), [
    `YVR-HNL ${day(-2)} J`, `HNL-ICN ${D0} J`, `ICN-DAD ${day(3)} Y`, `DAD-ICN ${day(9)} Y`, `ICN-HNL ${day(16)} J`, `HNL-YVR ${day(17)} J`,
  ]);
  const { staysOf } = require('../frontend/app/build.js');
  assert.deepStrictEqual(staysOf(t, ['YVR']).nights.HNL, 3); // 2 out, 1 back
  // The via filter: the Honolulu trips, and a 'need' build finds them too.
  assert.ok(trips.some((x) => x.via === 'HNL' && x.set === 'HNL'));
  assert.strictEqual(buildTrips(w, { need: ['HNL'] }).filter((x) => !x.via).every((x) => x.set.includes('HNL')), true);
});

test('long-haul cap: the same trip re-picked from its searches with every long flight under the cap', async () => {
  const { addDetails, flightsOf, capped, longestOf } = require('../scraper/src/trips/details');
  const leg = (from, to, depDate, dep, arrDate, arr, price, airline, min) => ({ price, min, airlines: [airline], stops: [], legs: [{ code: `${airline}1`, airline, from, to, dep, arr, depDate, arrDate, min }] });
  // Through Taipei: 26 h door to door, but its longest flight is 13 h.
  const via = { ...leg('YVR', 'BKK', '2027-09-01', '01:00', '2027-09-02', '23:00', 4300, 'BR', 26 * 60), legs: [{ min: 13 * 60, from: 'YVR', to: 'TPE', dep: '01:00', depDate: '2027-09-01', arr: '05:00', arrDate: '2027-09-02' }, { min: 4 * 60, from: 'TPE', to: 'BKK', dep: '19:00', depDate: '2027-09-02', arr: '23:00', arrDate: '2027-09-02' }] };
  const trip = {
    order: [[0, 'out'], [1, 'out']],
    tickets: [
      { kind: 'ow', cabin: 'J', from: 'YVR', to: 'BKK', date: '2027-09-01', price: 4000 },
      { kind: 'ow', cabin: 'Y', from: 'BKK', to: 'HAN', date: '2027-09-05', price: 200 },
    ],
  };
  const answers = [
    [leg('YVR', 'BKK', '2027-09-01', '01:00', '2027-09-02', '23:00', 4000, 'PR', 26 * 60), leg('YVR', 'BKK', '2027-09-01', '12:00', '2027-09-02', '18:00', 4600, 'CX', 15 * 60), via],
    [leg('BKK', 'HAN', '2027-09-05', '06:40', '2027-09-05', '08:30', 200, 'VN', 15 * 60 + 50)], // a hop: never capped
  ];
  const cache = new Map(flightsOf(trip).map((f, i) => [JSON.stringify(f.query), Promise.resolve(answers[i])]));
  await addDetails([trip], cache);
  assert.strictEqual(longestOf(trip, ['YVR']), 26 * 60);
  assert.strictEqual((await capped(trip, cache, 16 * 60, ['YVR'])).tickets[0].flights.out.airlines[0], 'BR'); // cheaper than CX, no flight over 13 h
  const fast = await capped(trip, cache, 15 * 60, ['YVR']);
  assert.strictEqual(fast.tickets[0].flights.out.airlines[0], 'BR');
  assert.strictEqual(fast.total, 4500);
  assert.strictEqual(trip.total, 4200); // the cell's own trip unchanged
  assert.strictEqual((await capped(trip, cache, 14 * 60, ['YVR'])).tickets[0].flights.out.airlines[0], 'BR');
  assert.strictEqual(await capped(trip, cache, 12 * 60, ['YVR']), null);
});

test('Pacific stop: a round trip home ⇄ Honolulu holds the trip; one ticket through the stop is a grouping', () => {
  const w = world({
    rt: { [`YVR-HNL-J|${day(-1)}`]: [{ ret: day(17), price: 900 }] },
    ow: { [`HNL-ICN-J|${D0}`]: 1500, [`ICN-HNL-J|${day(16)}`]: 1400 },
    hops: { [`ICN-DAD|${day(3)}`]: 200, [`DAD-ICN|${day(9)}`]: 180 },
  });
  w.pacific = ['HNL'];
  const t = find(buildTrips(w), 'hybrid', 'ICN', 'ICN', 'HNL');
  assert.strictEqual(t.total, 4180);
  assert.deepStrictEqual(t.order.map(([i, dir]) => `${t.tickets[i].kind} ${dir}`), ['rt out', 'ow out', 'ow out', 'ow out', 'ow out', 'rt back']);
  assert.strictEqual(t.days, 18);
  const { groupsOf } = require('../scraper/src/trips/multi');
  const g = groupsOf(t, ['YVR']).find((x) => x.legs.length === 4);
  assert.deepStrictEqual(g.legs.map((l) => `${l.from}-${l.to}`), ['YVR-HNL', 'HNL-ICN', 'ICN-HNL', 'HNL-YVR']);
});

test('search slots: a job still queued when the deadline passes is dropped (Late), not run', async () => {
  const { slots, Late } = require('../scraper/src/trips/details');
  let ran = 0;
  const slow = () => new Promise((done) => setTimeout(() => { ran++; done([]); }, 60));
  const run = slots(new Map(), 'pages', 4);
  const deadline = Date.now() + 20;
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => run(0, deadline, slow)));
  assert.equal(ran, 4, 'the four with a slot run');
  assert.deepEqual(results.slice(4).map((r) => r.reason instanceof Late), [true, true]);
});

test('search slots: the waiting job with the lowest priority goes next', async () => {
  const { slots } = require('../scraper/src/trips/details');
  const run = slots(new Map(), 'plain', 1);
  const order = [];
  const job = (n) => () => new Promise((done) => setTimeout(() => { order.push(n); done(); }, 5));
  await Promise.all([run(0, Infinity, job('first')), run(30, Infinity, job('via')), run(9, Infinity, job('dashboard, 10th try')), run(1e6, Infinity, job('refresh'))]);
  assert.deepEqual(order, ['first', 'dashboard, 10th try', 'via', 'refresh']);
});

test('a stale search serves its flights at once at the price they were listed at (never the graph\'s), and nothing is listed from it', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const leg = (from, to, depDate, price) => ({ price, min: 60, airlines: ['VN'], stops: [], legs: [{ code: 'VN1', airline: 'VN', from, to, dep: '08:00', arr: '09:00', depDate, arrDate: depDate, min: 60 }] });
  const trip = { order: [[0, 'out']], tickets: [{ kind: 'ow', cabin: 'Y', from: 'HAN', to: 'DAD', date: '2027-09-03', price: 80 }] };
  const [f] = flightsOf(trip);
  const cache = new Map();
  cache.stale = new Map([[JSON.stringify(f.query), [leg('HAN', 'DAD', '2027-09-03', 95)]]]);
  const listed = new Map();
  // Past the deadline: no search may start, the refresh among them.
  const s = await addDetails([trip], cache, null, listed, Date.now() - 1);
  assert.strictEqual(trip.connects, true);
  assert.strictEqual(trip.tickets[0].flights.out.legs[0].code, 'VN1');
  assert.strictEqual(trip.tickets[0].price, 95, 'the price its flights were listed at');
  assert.strictEqual(trip.tickets[0].graph, 80);
  assert.strictEqual(trip.total, 95);
  assert.strictEqual(listed.size, 0);
  assert.deepStrictEqual([s.searches, s.late], [0, 0]);
});

test('self-transfer: two one-ways connecting within 12 h become one ticket at about the same price, and count against the trip until then', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { applyMulti, groupsOf, multiSaving, SELF_PEN } = require('../scraper/src/trips/multi');
  const flight = (from, to, depDate, dep, arr) => ({ price: 0, min: 60, airlines: ['KE'], stops: [], legs: [{ code: 'KE1', airline: 'KE', from, to, dep, arr, depDate, arrDate: depDate, min: 60 }] });
  const trip = () => ({
    cls: 'economy',
    order: [[0, 'out'], [1, 'out']],
    tickets: [
      { kind: 'ow', cabin: 'Y', from: 'YVR', to: 'ICN', date: '2027-09-01', price: 700, flights: { out: flight('YVR', 'ICN', '2027-09-01', '01:00', '06:00') } },
      { kind: 'ow', cabin: 'Y', from: 'ICN', to: 'SGN', date: '2027-09-01', price: 300, flights: { out: flight('ICN', 'SGN', '2027-09-01', '12:00', '16:00') } },
    ],
  });
  const self = groupsOf(trip(), ['YVR']).filter((g) => g.self);
  assert.deepStrictEqual(self.map((g) => g.replace), [[0, 1]]);
  // Over 12 h between them: not a self-transfer.
  const apart = trip();
  apart.tickets[1].flights.out.legs[0].dep = '19:00';
  assert.strictEqual(groupsOf(apart, ['YVR']).filter((g) => g.self).length, 0);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'self-'));
  const run = async (listed) => {
    const t = trip();
    fs.rmSync(path.join(dir, 'state'), { recursive: true, force: true });
    // One GetShoppingResults row listed at `listed` (flights.js parseResults' layout), flying KE1.
    const leg = []; leg[3] = 'ICN'; leg[6] = 'SGN'; leg[22] = ['KE', '1'];
    const asked = [];
    await applyMulti(dir, [t], ['YVR'], async (q) => { asked.push(q); return [{ 2: [[[[null, ['KE'], [leg]], [[listed]]]]] }]; }, { budget: 0 });
    return { t, asked };
  };
  // $1,040 is within economy's 5% of $1,000: one ticket wins; $1,060 isn't.
  const same = await run(1040);
  assert.strictEqual(same.t.tickets.length, 1);
  assert.strictEqual(same.t.total, 1040);
  assert.strictEqual(same.t.tickets[0].proven, true);
  // Proved: searched again with the trip's first flight chosen, its last flight's row taken.
  assert.deepStrictEqual(same.asked[1].legs[0].selected, [{ from: 'YVR', to: 'ICN', date: '2027-09-01', airline: 'KE', number: '1' }]);
  assert.strictEqual(same.asked[1].legs[1].selected, undefined);
  const dearer = await run(1060);
  assert.strictEqual(dearer.t.tickets.length, 2);
  // The ranking credits the one ticket with the self-transfer's penalty.
  assert.strictEqual(multiSaving({ [`Y YVR-ICN 2027-09-01, ICN-SGN 2027-09-01`]: { price: 1040 } }, trip(), ['YVR']), 1000 - 1040 + SELF_PEN);
});

test('no top flight connects: the flights leaving after the connection are searched plain, no browser', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const leg = (from, to, depDate, dep, arrDate, arr, price, airline) => ({ price, min: 0, airlines: [airline], stops: [], legs: [{ code: `${airline}1`, airline, from, to, dep, arr, depDate, arrDate, min: 0 }] });
  const trip = {
    order: [[0, 'out'], [1, 'out']],
    tickets: [
      { kind: 'ow', cabin: 'J', from: 'YVR', to: 'BKK', date: '2026-09-01', price: 5100 },
      { kind: 'ow', cabin: 'Y', from: 'BKK', to: 'HAN', date: '2026-09-03', price: 232 },
    ],
  };
  const [a, b] = flightsOf(trip); // dates in the past: inside the inline horizon
  const cache = new Map([
    [JSON.stringify(a.query), Promise.resolve([leg('YVR', 'BKK', '2026-09-01', '23:55', '2026-09-03', '12:05', 5066, 'PR')])],
    [JSON.stringify(b.query), Promise.resolve([leg('BKK', 'HAN', '2026-09-03', '06:40', '2026-09-03', '08:30', 232, 'FD')])],
    // 12:05 + 4 h: from 16:00
    [JSON.stringify({ ...b.query, after: 16 }), Promise.resolve([leg('BKK', 'HAN', '2026-09-03', '17:00', '2026-09-03', '19:00', 260, 'VN')])],
  ]);
  await addDetails([trip], cache);
  assert.strictEqual(trip.connects, true);
  assert.deepStrictEqual(trip.tickets.map((t) => t.flights.out.airlines[0]), ['PR', 'VN']);
  assert.deepStrictEqual([cache.tally.windowTry, cache.tally.windowHit, cache.tally.full], [1, 1, 0]);
});

test('past the inline horizon: one browser page per search, its full list reused when nothing connects', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const far = new Date(Date.now() + 340 * 864e5).toISOString().slice(0, 10);
  const next = new Date(Date.parse(far) + 2 * 864e5).toISOString().slice(0, 10);
  const ymd = (s) => s.split('-').map(Number);
  // One GetShoppingResults payload row, laid out like the page's (flights.js parseResults).
  const row = (from, to, date, dep, arr, price, airline) => {
    const l = [];
    Object.assign(l, { 3: from, 6: to, 8: [dep, 0], 10: [arr, 0], 11: 120, 20: ymd(date), 21: ymd(date), 22: [airline, '1', null, airline] });
    return [[null, [airline], [l], null, null, null, null, null, null, 120, null, null, null, []], [[null, price]]];
  };
  const trip = {
    order: [[0, 'out'], [1, 'out']],
    tickets: [
      { kind: 'ow', cabin: 'Y', from: 'BKK', to: 'HAN', date: far, price: 200 },
      { kind: 'ow', cabin: 'Y', from: 'HAN', to: 'DAD', date: next, price: 50 },
    ],
  };
  let pages = 0;
  const browser = async (q) => {
    pages++;
    const r = q.to.includes('HAN') ? [row('BKK', 'HAN', far, 8, 10, 200, 'VN')] : [row('HAN', 'DAD', next, 9, 10, 50, 'VJ')];
    return [[null, null, [r]]];
  };
  const cache = new Map();
  await addDetails([trip], cache, browser);
  assert.strictEqual(trip.connects, true);
  assert.strictEqual(pages, 2); // one per search, no plain fetch, no second page for a full list
  assert.strictEqual(cache.tally.far, 2);
  assert.ok(cache.has(`full ${JSON.stringify(flightsOf(trip)[0].query)}`));
});

test('a search at the head of the search runner\'s queue is left to it: not paged, kept wanted', async () => {
  const { addDetails, flightsOf } = require('../scraper/src/trips/details');
  const far = new Date(Date.now() + 340 * 864e5).toISOString().slice(0, 10);
  const trip = { order: [[0, 'out']], tickets: [{ kind: 'ow', cabin: 'Y', from: 'BKK', to: 'HAN', date: far, price: 200 }] };
  const key = JSON.stringify(flightsOf(trip)[0].query);
  let pages = 0;
  const cache = new Map();
  cache.runnerKeys = new Set([key]);
  await addDetails([trip], cache, async () => { pages++; return []; });
  assert.strictEqual(pages, 0);
  assert.ok(cache.tally.runner >= 1);
  assert.ok(cache.wanted.has(key), 'still wanted: in the next queue if the runner missed it');
});

test("a round trip's return is from the search with its outbound chosen, not the cheapest one-way home", async () => {
  const { addDetails, returnsDone, flightsOf } = require('../scraper/src/trips/details');
  const opt = (price, ...legs) => ({ price, min: 0, airlines: [...new Set(legs.map((l) => l[0].slice(0, 2)))], stops: [],
    legs: legs.map(([code, from, to, depDate, dep, arrDate, arr]) => ({ code, airline: code.slice(0, 2), from, to, dep, arr, depDate, arrDate, min: 0 })) });
  const trip = {
    order: [[0, 'out'], [0, 'back']],
    tickets: [{ kind: 'rt', cabin: 'J', from: 'YVR', to: 'ICN', date: '2027-09-01', ret: '2027-09-22', price: 3900 }],
  };
  const outs = [opt(3857, ['PR117', 'YVR', 'MNL', '2027-09-01', '23:55', '2027-09-03', '04:10'], ['PR400', 'MNL', 'ICN', '2027-09-04', '00:50', '2027-09-04', '05:55'])];
  const oneWayHome = [opt(2100, ['CI163', 'ICN', 'TPE', '2027-09-22', '08:00', '2027-09-22', '09:40'], ['CI32', 'TPE', 'YVR', '2027-09-22', '23:40', '2027-09-22', '19:30'])];
  const returns = [
    opt(4817, ['PR403', 'ICN', 'MNL', '2027-09-22', '20:30', '2027-09-22', '23:45'], ['PR136', 'MNL', 'YVR', '2027-09-23', '11:05', '2027-09-23', '08:00']),
    opt(3857, ['PR401', 'ICN', 'MNL', '2027-09-22', '07:20', '2027-09-22', '10:35'], ['PR116', 'MNL', 'YVR', '2027-09-22', '20:10', '2027-09-22', '17:00']),
  ];
  const [fo, fb] = flightsOf(trip);
  const cache = new Map([[JSON.stringify(fo.query), Promise.resolve(outs)], [JSON.stringify(fb.query), Promise.resolve(oneWayHome)]]);
  const asked = [];
  const browser = async (q) => { asked.push(q); return []; }; // answered from the cache below
  const key = JSON.stringify({ from: 'YVR', to: 'ICN', out: '2027-09-01', ret: '2027-09-22', cabin: 'J',
    selected: [{ from: 'YVR', to: 'MNL', date: '2027-09-01', airline: 'PR', number: '117' }, { from: 'MNL', to: 'ICN', date: '2027-09-04', airline: 'PR', number: '400' }] });
  cache.set(key, Promise.resolve(returns));
  await addDetails([trip], cache, browser);
  await returnsDone(cache);
  assert.strictEqual(asked.length, 0);
  assert.deepStrictEqual(trip.tickets[0].flights.back.legs.map((l) => l.code), ['PR401', 'PR116']);
  assert.ok(!trip.tickets[0].flights.back.likely);
  assert.strictEqual(trip.total, 3857);

  // That search failing: the guess stands, marked likely.
  const again = { ...trip, tickets: [{ ...trip.tickets[0], flights: undefined, price: 3900 }] };
  cache.delete(key);
  await addDetails([again], cache, async () => { throw new Error('refused'); });
  await returnsDone(cache);
  assert.deepStrictEqual(again.tickets[0].flights.back.legs.map((l) => l.code), ['CI163', 'CI32']);
  assert.ok(again.tickets[0].flights.back.likely);
  // Still wanted: the search runner's plain pages list what the browser's time out on.
  assert.deepStrictEqual([cache.wanted.get(key).why, cache.wanted.get(key).q.selected.length], ['failed in a browser page', 2]);
});

test("a kept trip's return is searched when its cell keeps it, before the deadline; after it, counted as skipped", async () => {
  const { addDetails, returnsFor, returnsDone, flightsOf } = require('../scraper/src/trips/details');
  const leg = (code, from, to, d) => ({ code, airline: code.slice(0, 2), from, to, dep: '08:00', arr: '12:00', depDate: d, arrDate: d, min: 0 });
  const opt = (price, l) => ({ price, min: 0, airlines: [l.airline], stops: [], legs: [l] });
  const mk = () => ({ order: [[0, 'out'], [0, 'back']], tickets: [{ kind: 'rt', cabin: 'J', from: 'YVR', to: 'ICN', date: '2027-09-01', ret: '2027-09-22', price: 3900 }] });
  const run = async (wait, start) => {
    const trip = mk();
    const [fo, fb] = flightsOf(trip);
    const cache = new Map([[JSON.stringify(fo.query), Promise.resolve([opt(3857, leg('KE72', 'YVR', 'ICN', '2027-09-01'))])],
      [JSON.stringify(fb.query), Promise.resolve([opt(2000, leg('KE71', 'ICN', 'YVR', '2027-09-22'))])]]);
    const asked = [];
    const browser = async (q) => { asked.push(q); return []; };
    await addDetails([trip], cache, browser, null, Date.now() + 40);
    await new Promise((r) => setTimeout(r, wait));
    await start(cache, trip);
    return { asked, tally: cache.tally };
  };
  const now = await run(0, (cache, trip) => returnsFor(cache, trip, 5));
  assert.strictEqual(now.asked.length, 1);
  assert.ok(now.asked[0].selected);
  assert.strictEqual(now.tally.returns, 1);
  const late = await run(80, (cache) => returnsDone(cache));
  assert.strictEqual(late.asked.length, 0);
  assert.strictEqual(late.tally.returns, 0);
  assert.strictEqual(late.tally.returnLate, 1);
});

test('a round trip shows its cheapest return with long stops counted as price, not the shortest stops at any price', async () => {
  const { addDetails, returnsFor, flightsOf } = require('../scraper/src/trips/details');
  const leg = (code, from, to, d) => ({ code, airline: code.slice(0, 2), from, to, dep: '08:00', arr: '12:00', depDate: d, arrDate: d, min: 0 });
  const opt = (price, l, stopMin) => ({ price, min: 0, airlines: [l.airline], stops: stopMin ? [{ at: 'MNL', min: stopMin }] : [], legs: [l] });
  const trip = { order: [[0, 'out'], [0, 'back']], tickets: [{ kind: 'rt', cabin: 'J', from: 'YVR', to: 'HAN', date: '2027-09-01', ret: '2027-09-15', price: 4309 }] };
  const [fo, fb] = flightsOf(trip);
  const cache = new Map([[JSON.stringify(fo.query), Promise.resolve([opt(4309, leg('PR117', 'YVR', 'HAN', '2027-09-01'))])],
    [JSON.stringify(fb.query), Promise.resolve([opt(2000, leg('PR592', 'HAN', 'YVR', '2027-09-15'))])]]);
  const backs = [opt(11327, leg('CZ372', 'HAN', 'YVR', '2027-09-15')), opt(4309, leg('PR592', 'HAN', 'YVR', '2027-09-15'), 20 * 60), opt(4800, leg('PR594', 'HAN', 'YVR', '2027-09-15'), 4 * 60)];
  // The return search (its outbound chosen), already made: its rows.
  const { airportsOf } = require('../frontend/app/cities.js');
  const selected = [{ from: 'YVR', to: 'HAN', date: '2027-09-01', airline: 'PR', number: '117' }];
  cache.set(JSON.stringify({ from: airportsOf('YVR'), to: airportsOf('HAN'), out: '2027-09-01', ret: '2027-09-15', cabin: 'J', selected }), Promise.resolve(backs));
  await addDetails([trip], cache, async () => { throw new Error('searched again'); }, null, Date.now() + 5000);
  await returnsFor(cache, trip, 5);
  assert.strictEqual(cache.tally.returnHit, 1);
  assert.strictEqual(trip.tickets[0].price, 4309);
  assert.strictEqual(trip.tickets[0].flights.back.legs[0].code, 'PR592');
});

test("a round trip's outbound whose returns hold none that fits is passed over for the next; none left, the trip doesn't connect", async () => {
  const { addDetails, returnsFor, flightsOf } = require('../scraper/src/trips/details');
  const { airportsOf } = require('../frontend/app/cities.js');
  const leg = (code, from, to, d, dep, arr) => ({ code, airline: code.slice(0, 2), from, to, dep, arr, depDate: d, arrDate: d, min: 0 });
  const opt = (price, l) => ({ price, min: 0, airlines: [l.airline], stops: [], legs: [l] });
  // Out to Jakarta, a hop landing back there at 12:30 on the day home, then the return.
  const make = () => ({ order: [[0, 'out'], [1, 'out'], [0, 'back']], tickets: [
    { kind: 'rt', cabin: 'J', from: 'YVR', to: 'JKT', date: '2027-09-01', ret: '2027-09-18', price: 4000 },
    { kind: 'ow', cabin: 'Y', from: 'SIN', to: 'JKT', date: '2027-09-18', price: 100 }] });
  const sel = (code) => ({ from: airportsOf('YVR'), to: airportsOf('JKT'), out: '2027-09-01', ret: '2027-09-18', cabin: 'J',
    selected: [{ from: 'YVR', to: 'CGK', date: '2027-09-01', airline: code.slice(0, 2), number: code.slice(2) }] });
  const cacheOf = (outs) => {
    const [fo, fh, fb] = flightsOf(make());
    return new Map([[JSON.stringify(fo.query), Promise.resolve(outs)],
      [JSON.stringify(fh.query), Promise.resolve([opt(100, leg('TR1', 'SIN', 'CGK', '2027-09-18', '10:30', '12:30'))])],
      [JSON.stringify(fb.query), Promise.resolve([opt(2000, leg('PR9', 'CGK', 'YVR', '2027-09-18', '20:00', '23:00'))])],
      // Philippine's returns with PR117 chosen all leave at 01:20, before the hop lands.
      [JSON.stringify(sel('PR117')), Promise.resolve([opt(4000, leg('PR536', 'CGK', 'YVR', '2027-09-18', '01:20', '11:00'))])],
      [JSON.stringify(sel('CX889')), Promise.resolve([opt(4400, leg('CX718', 'CGK', 'YVR', '2027-09-18', '19:00', '23:00'))])]]);
  };
  const never = async () => { throw new Error('searched again'); };
  const pr = opt(4000, leg('PR117', 'YVR', 'CGK', '2027-09-01', '08:00', '12:00')), cx = opt(4400, leg('CX889', 'YVR', 'CGK', '2027-09-01', '08:00', '12:00'));
  const a = make();
  const cache = cacheOf([pr, cx]);
  await addDetails([a], cache, never, null, Date.now() + 5000);
  await returnsFor(cache, a, 5);
  assert.strictEqual(a.connects, true);
  assert.strictEqual(a.tickets[0].flights.out.legs[0].code, 'CX889');
  assert.strictEqual(a.tickets[0].flights.back.legs[0].code, 'CX718');
  assert.strictEqual(a.tickets[0].price, 4400);
  const b = make();
  await addDetails([b], cacheOf([pr]), never, null, Date.now() + 5000);
  assert.strictEqual(b.connects, false);
});

test('a long-haul capped trip whose return was never searched has no price; with search, its return is searched and priced', async () => {
  const { capped, flightsOf, listedOnly } = require('../scraper/src/trips/details');
  const leg = (code, from, to, d) => ({ code, airline: code.slice(0, 2), from, to, dep: '08:00', arr: '12:00', depDate: d, arrDate: d, min: 600 });
  const opt = (price, l) => ({ price, min: 600, airlines: [l.airline], stops: [], legs: [l] });
  const trip = { order: [[0, 'out'], [0, 'back']], tickets: [{ kind: 'rt', cabin: 'Y', from: 'YVR', to: 'ICN', date: '2027-09-01', ret: '2027-09-22', price: 1500 }] };
  const [fo, fb] = flightsOf(trip);
  const cache = new Map([[JSON.stringify(fo.query), Promise.resolve([opt(1565, leg('KE72', 'YVR', 'ICN', '2027-09-01'))])],
    [JSON.stringify(fb.query), Promise.resolve([opt(900, leg('KE71', 'ICN', 'YVR', '2027-09-22'))])]]);
  const none = await capped(trip, cache, 11 * 60, ['YVR']);
  assert.strictEqual(none.tickets[0].price, null);
  assert.strictEqual(listedOnly(none), false);
  const asked = [];
  const got = await capped(trip, cache, 11 * 60, ['YVR'], { search: async (q) => { asked.push(q); return [opt(1565, leg('KE71', 'ICN', 'YVR', '2027-09-22'))]; } });
  assert.strictEqual(asked.length, 1);
  assert.ok(asked[0].selected);
  assert.strictEqual(got.tickets[0].price, 1565);
  assert.strictEqual(listedOnly(got), true);
});

test('a shown trip costs what its flights were listed at: a graph price, a missing listing or a stale total is refused', () => {
  const { listedOnly, listedPrice } = require('../scraper/src/trips/details');
  const row = (price, likely) => ({ price, min: 60, airlines: ['PR'], stops: [], legs: [{ code: 'PR1', from: 'YVR', to: 'MNL', dep: '08:00', arr: '09:00', depDate: '2027-09-07', arrDate: '2027-09-08', min: 600 }], ...(likely ? { likely } : {}) });
  const rt = (price, back) => ({ kind: 'rt', price, flights: { out: row(3981), back } });
  const trip = (...tickets) => ({ tickets, total: tickets.reduce((s, t) => s + t.price, 0) });
  assert.strictEqual(listedOnly(trip(rt(3981, row(3981, true)))), false, 'a guessed return proves no price');
  assert.strictEqual(listedOnly(trip(rt(3637, row(3981, true)))), false, 'the graph $3,637 under a $3,981 listing (seen)');
  assert.strictEqual(listedOnly(trip(rt(4500, row(4500)))), true, 'the return searched with its outbound: its row');
  assert.strictEqual(listedOnly(trip(rt(3981, row(4500)))), false);
  assert.strictEqual(listedOnly(trip({ kind: 'ow', price: 300 })), false, 'no flights listed');
  assert.strictEqual(listedOnly({ ...trip(rt(4500, row(4500))), total: 3637 }), false, 'total not the tickets\' sum');
  assert.strictEqual(listedPrice({ kind: 'ow', flights: { out: { miss: 'connection' } } }), null);
  assert.strictEqual(listedOnly(trip({ kind: 'rt', price: null, flights: { out: row(6786), back: { ...row(11639), likely: undefined } } })), false, 'no price: $0, not proven');
  assert.strictEqual(listedOnly({ tickets: [], total: 0 }), false, 'no tickets: $0');
});

test('prefetch: the last build\'s queue searched ahead, cached under every key; made ones skipped; stop ends it', async () => {
  const { prefetch } = require('../scraper/src/trips/details');
  const ymd = (s) => s.split('-').map(Number);
  const row = (from, to, date, price) => {
    const l = [];
    Object.assign(l, { 3: from, 6: to, 8: [8, 0], 10: [10, 0], 11: 120, 20: ymd(date), 21: ymd(date), 22: ['VN', '1', null, 'VN'] });
    return [[null, ['VN'], [l], null, null, null, null, null, null, 120, null, null, null, []], [[null, price]]];
  };
  const mk = (to) => { const q = { from: 'BKK', to, out: '2027-09-01' }; return { q, keys: [JSON.stringify(q), `full ${JSON.stringify(q)}`] }; };
  const entries = ['HAN', 'DAD', 'SGN', 'HKG'].map(mk);
  const cache = new Map([[entries[1].keys[0], Promise.resolve([{ price: 1 }])], [entries[1].keys[1], Promise.resolve([{ price: 1 }])]]);
  const asked = [];
  const browser = async (q) => { asked.push(q.to); return [[null, null, [[row('BKK', q.to, '2027-09-01', 100)]]]]; };
  const a = prefetch(cache, entries, browser, { pages: 4, workers: 2 });
  await a.done;
  assert.deepStrictEqual(asked.sort(), ['HAN', 'HKG', 'SGN']);
  assert.strictEqual(a.st.made, 3);
  assert.strictEqual(a.st.skipped, 1);
  assert.strictEqual(a.st.keys.size, 6);
  for (const k of entries[0].keys) assert.strictEqual((await cache.get(k))[0].price, 100);
  assert.strictEqual((await cache.get(entries[1].keys[0]))[0].price, 1); // the made one untouched
  // stopped as it starts: the two searches already on a page finish, no others start
  const b = prefetch(new Map(), entries, browser, { pages: 4, workers: 2 });
  b.stop();
  await b.done;
  assert.strictEqual(b.st.started, 2);
  assert.strictEqual(asked.length, 5);
});
