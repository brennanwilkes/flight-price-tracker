'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { loadBookings, saveBookings, applyBookings, stripBookings, bookingCandidates, bookingPass, passLine, listedOf, keyOf, boardHold, freshLine } = require('../scraper/src/trips/bookings');
const { bookingUrl, inCabin } = require('../scraper/src/gflights/booking');

const leg = (code, from, to, depDate) => ({ code, from, to, depDate });
const OUT = [leg('PR117', 'YVR', 'MNL', '2027-09-10'), leg('PR318', 'MNL', 'HKG', '2027-09-12')];
const BACK = [leg('PR311', 'HKG', 'MNL', '2027-09-25'), leg('PR116', 'MNL', 'YVR', '2027-09-26')];
const ticket = { kind: 'rt', from: 'YVR', to: 'HKG', date: '2027-09-10', ret: '2027-09-25', cabin: 'J', price: 4870, flights: { out: { legs: OUT }, back: { legs: BACK } } };

function mapOf(entries) {
  const m = new Map(entries);
  m.byOut = new Map();
  for (const [k, b] of m) { const [c, o, r] = k.split('|'); if (r) m.byOut.set(`${c}|${o}`, b); }
  return m;
}

test('booking link: the same bytes as Google\'s own for those flights', () => {
  assert.strictEqual(bookingUrl(ticket), 'https://www.google.com/travel/flights/booking?tfs=CBwQAhpgEgoyMDI3LTA5LTEwIh8KA1lWUhIKMjAyNy0wOS0xMBoDTU5MKgJQUjIDMTE3Ih8KA01OTBIKMjAyNy0wOS0xMhoDSEtHKgJQUjIDMzE4agcIARIDWVZScgcIARIDSEtHGmASCjIwMjctMDktMjUiHwoDSEtHEgoyMDI3LTA5LTI1GgNNTkwqAlBSMgMzMTEiHwoDTU5MEgoyMDI3LTA5LTI2GgNZVlIqAlBSMgMxMTZqBwgBEgNIS0dyBwgBEgNZVlJAAUgDcAGCAQsI____________AZgBAQ&hl=en&gl=CA&curr=CAD');
});

test('a booked price lowers the search rows with those flights: outbound list, returns with it chosen, one-way', () => {
  const m = mapOf([[keyOf(ticket), { price: 2785, seller: 'Trip.com', at: '2026-11-11T20:00:00Z' }], ['Y|VN595@2027-09-13|', { price: 390, seller: 'Kiwi.com', at: '2026-11-11T20:00:00Z' }]]);
  const outQ = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', cabin: 'J', ret: '2027-09-25' });
  const outs = applyBookings(m, outQ, [{ price: 4870, legs: OUT }, { price: 4770, legs: [leg('PR117', 'YVR', 'MNL', '2027-09-10'), leg('PR318', 'MNL', 'HKG', '2027-09-13')] }]);
  assert.deepStrictEqual(outs.map((o) => o.price), [2785, 4770]);
  assert.strictEqual(outs[0].seller, 'Trip.com');
  const retQ = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', ret: '2027-09-25', cabin: 'J', selected: OUT.map((l) => ({ from: l.from, to: l.to, date: l.depDate, airline: l.code.slice(0, 2), number: l.code.slice(2) })) });
  assert.strictEqual(applyBookings(m, `full ${retQ}`, [{ price: 4870, legs: BACK }])[0].price, 2785);
  const owQ = JSON.stringify({ from: 'HKG', to: 'SGN', out: '2027-09-13', cabin: 'Y' });
  assert.strictEqual(applyBookings(m, owQ, [{ price: 413, legs: [leg('VN595', 'HKG', 'SGN', '2027-09-13')] }])[0].price, 390);
  // Saved as searched; a dearer booking leaves the row alone.
  assert.deepStrictEqual(stripBookings(outs).map((o) => [o.price, o.seller]), [[4870, undefined], [4770, undefined]]);
  const dear = mapOf([[keyOf(ticket), { price: 6000, seller: 'X', at: '2026-11-11T20:00:00Z' }], ['Y|VN595@2027-09-13|', { price: 900, seller: 'VN', at: '2026-11-11T20:00:00Z' }]]);
  assert.strictEqual(applyBookings(dear, outQ, [{ price: 4870, legs: OUT }])[0].price, 4870);
  // On the exact flights a dearer price in the cabin stands (the listed one was another cabin's).
  assert.strictEqual(applyBookings(dear, `full ${retQ}`, [{ price: 4870, legs: BACK }])[0].price, 6000);
  assert.strictEqual(applyBookings(dear, owQ, [{ price: 413, legs: [leg('VN595', 'HKG', 'SGN', '2027-09-13')] }])[0].price, 900);
  // A page without the listed offer: never applied.
  const part = mapOf([['Y|VN595@2027-09-13|', { price: 300, seller: 'X', at: '2026-11-11T20:00:00Z', partial: true }]]);
  assert.strictEqual(applyBookings(part, owQ, [{ price: 413, legs: [leg('VN595', 'HKG', 'SGN', '2027-09-13')] }])[0].price, 413);
});

test('booking candidates: long-haul tickets first, then their cheapest other outbounds with the same return', () => {
  const hop = { kind: 'ow', from: 'HKG', to: 'SGN', date: '2027-09-13', cabin: 'Y', price: 413, flights: { out: { legs: [leg('VN595', 'HKG', 'SGN', '2027-09-13')] } } };
  const other = [leg('PR117', 'YVR', 'MNL', '2027-09-10'), leg('PR300', 'MNL', 'HKG', '2027-09-12')];
  const q = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', cabin: 'J', ret: '2027-09-25' });
  const rows = new Map([[q, [{ price: 4870, legs: OUT }, { price: 4870, legs: other }, { price: 9000, legs: [leg('CX867', 'YVR', 'HKG', '2027-09-10')] }]]]);
  const got = bookingCandidates([hop, ticket], (k) => rows.get(k) ?? null, new Map(), ['YVR', 'YYJ']);
  assert.deepStrictEqual(got.map((t) => t.flights.out.legs.map((l) => l.code).join('+')), ['PR117+PR318', 'PR117+PR300', 'VN595']);
  assert.strictEqual(got[1].flights.back.legs[0].code, 'PR311');
});

test('booking candidates: past the board, other outbounds after the tier\'s own tickets', () => {
  const other = [leg('PR117', 'YVR', 'MNL', '2027-09-10'), leg('PR300', 'MNL', 'HKG', '2027-09-12')];
  const q = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', cabin: 'J', ret: '2027-09-25' });
  const rows = new Map([[q, [{ price: 4870, legs: OUT }, { price: 4870, legs: other }]]]);
  const y = { ...ticket, cabin: 'Y', price: 1500, flights: { out: { legs: [leg('CX865', 'YVR', 'HKG', '2027-09-10')] }, back: { legs: [leg('CX888', 'HKG', 'YVR', '2027-09-25')] } } };
  const board = bookingCandidates([[ticket, y], []], (k) => rows.get(k) ?? null, new Map(), ['YVR']);
  assert.deepStrictEqual(board.map((t) => t.flights.out.legs.at(-1).code), ['PR318', 'PR300', 'CX865']);
  const filters = bookingCandidates([[], [ticket, y]], (k) => rows.get(k) ?? null, new Map(), ['YVR']);
  assert.deepStrictEqual(filters.map((t) => t.flights.out.legs.at(-1).code), ['PR318', 'CX865', 'PR300']);
});

test('booking candidates: an other outbound with a fruitless last page waits for a listed-price move; its own ticket doesn\'t', () => {
  const other = [leg('PR117', 'YVR', 'MNL', '2027-09-10'), leg('PR300', 'MNL', 'HKG', '2027-09-12')];
  const q = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', cabin: 'J', ret: '2027-09-25' });
  const rows = (price) => new Map([[q, [{ price: 4870, legs: OUT }, { price, legs: other }]]]);
  const altKey = keyOf({ ...ticket, flights: { out: { legs: other }, back: { legs: BACK } } });
  const map = new Map();
  map.prev = new Map([[altKey, { price: null, listed: 4870, at: '2026-11-23T10:00:00Z', n: 3 }], [keyOf(ticket), { price: null, listed: 4870, at: '2026-11-23T10:00:00Z', n: 3 }]]);
  const codes = (r) => bookingCandidates([ticket], (k) => r.get(k) ?? null, map, ['YVR']).map((t) => t.flights.out.legs.at(-1).code);
  assert.deepStrictEqual(codes(rows(4870)), ['PR318']);
  assert.deepStrictEqual(codes(rows(4500)), ['PR318', 'PR300']); // listed price moved
});

test('booking candidates: the board\'s tickets, hops too, before any filter\'s', () => {
  const hop = { kind: 'ow', from: 'HKG', to: 'SGN', date: '2027-09-13', cabin: 'Y', price: 413, flights: { out: { legs: [leg('VN595', 'HKG', 'SGN', '2027-09-13')] } } };
  const band = { ...ticket, price: 3000, flights: { out: { legs: [leg('CX865', 'YVR', 'HKG', '2027-09-10')] }, back: { legs: [leg('CX888', 'HKG', 'YVR', '2027-09-25')] } } };
  const got = bookingCandidates([[ticket, hop], [band, hop, ticket]], () => null, new Map(), ['YVR', 'YYJ']);
  assert.deepStrictEqual(got.map((t) => t.flights.out.legs[0].code), ['PR117', 'VN595', 'CX865']);
});

test('booking candidates: a recheck at the listed price, listed the same since, after the tier\'s other due tickets, until 36 h on', () => {
  const h = 3600e3; const now = Date.parse('2027-01-10T12:00:00Z');
  const at = (hoursAgo) => new Date(now - hoursAgo * h).toISOString();
  const mk = (code, price) => ({ ...ticket, price, listed: price, flights: { out: { legs: [leg(code, 'YVR', 'HKG', '2027-09-10')] }, back: { legs: BACK } } });
  const quietT = mk('AA1', 3000); const never = mk('AA2', 3100); const below = mk('AA3', 3200); const old = mk('AA4', 3300); const moved = mk('AA5', 3400); const board = mk('AA6', 5000);
  const m = new Map();
  m.prev = new Map([
    [keyOf(quietT), { price: 3000, listed: 3000, at: at(14), n: 12 }],
    [keyOf(below), { price: 2700, listed: 3200, at: at(14), n: 12 }], // a discount: rechecked in place
    [keyOf(old), { price: 3300, listed: 3300, at: at(40), n: 12 }], // past 36 h: in place
    [keyOf(moved), { price: 3000, listed: 3000, at: at(14), n: 12 }], // listed at 3,400 now: in place
    [keyOf(board), { price: 5000, listed: 5000, at: at(14), n: 12 }],
  ]);
  const got = bookingCandidates([[board], [quietT, never, below, old, moved]], () => null, m, ['YVR'], now);
  assert.deepStrictEqual(got.map((t) => t.flights.out.legs[0].code), ['AA6', 'AA2', 'AA3', 'AA4', 'AA5', 'AA1']);
});

test('booking candidates: YVR\'s long hauls before YYJ\'s, then the hops; YYJ and hops at the listed price held 36 h', async () => {
  const mk = (from, code, price, cabin = 'J') => ({ ...ticket, from, cabin, price, listed: price, flights: { out: { legs: [leg(code, from, 'HKG', '2027-09-10')].map((l) => ({ ...l, min: 760 })) }, back: { legs: [leg('PR311', 'HKG', from, '2027-09-25')].map((l) => ({ ...l, min: 760 })) } } });
  const yyj = mk('YYJ', 'AA1', 2000); const yvrY = mk('YVR', 'AA2', 1500, 'Y'); const yvrJ = mk('YVR', 'AA3', 4000);
  const hop = { kind: 'ow', from: 'HKG', to: 'SGN', date: '2027-09-13', cabin: 'Y', price: 413, listed: 413, flights: { out: { legs: [{ ...leg('VN595', 'HKG', 'SGN', '2027-09-13'), min: 160 }] } } };
  const got = bookingCandidates([hop, yyj, yvrY, yvrJ], () => null, new Map(), ['YVR', 'YYJ']);
  assert.deepStrictEqual(got.map((t) => t.flights.out.legs[0].code), ['AA3', 'AA2', 'AA1', 'VN595']);
  const m = mapOf([]);
  await bookingPass([yyj, yvrJ, hop], async (t) => [{ sellerName: 'Air', price: t.price, cabins: t.cabin === 'J' ? [3, 3] : [1] }], m, { until: Date.now() + 60e3, pages: 1, inCabin, primary: 'YVR' });
  assert.deepStrictEqual([m.get(keyOf(yyj)).hours, m.get(keyOf(yvrJ)).hours, m.get(keyOf(hop)).hours], [36, undefined, 36]);
  // The board's groups: YVR business 2.5 h, economy 5.5 h, YYJ business 7.5 h, under the listed
  // price too; the hops as before.
  const b = mapOf([]);
  const sellers = async (t) => [{ sellerName: 'Air', price: t === yvrJ ? t.price - 500 : t.price, cabins: t.cabin === 'J' ? [3, 3] : [1] }];
  await bookingPass([yyj, yvrJ, yvrY, hop], sellers, b, { until: Date.now() + 60e3, pages: 1, inCabin, primary: 'YVR', hold: boardHold(['YVR', 'YYJ']) });
  assert.deepStrictEqual([yyj, yvrJ, yvrY, hop].map((t) => b.get(keyOf(t)).hours), [7.5, 2.5, 5.5, 36]);
  const line = freshLine([yyj, yvrJ, hop], b, ['YVR', 'YYJ']);
  assert.match(line, /YVR J 1: 100% under 3 h/);
  assert.match(line, /hops Y 1:/);
});

test('in cabin: every flight of 6 h or more in the ticket\'s cabin or better; without lengths, every leg', () => {
  assert.ok(inCabin({ cabins: [3, 3, 3, 3] }, 'J'));
  assert.ok(!inCabin({ cabins: [3, 1, 3, 3] }, 'J'));
  assert.ok(inCabin({ cabins: [2] }, 'Y'));
  // No cabins given: not proven in any.
  assert.ok(!inCabin({ cabins: null }, 'Y'));
  assert.ok(!inCabin({}, 'J'));
  // YYJ-YVR (32 min) in economy, the crossing in business: business. Premium economy on the crossing: not.
  const legs = [{ min: 32 }, { min: 760 }, { min: 270 }];
  assert.ok(inCabin({ cabins: [1, 3, 1] }, 'J', legs));
  assert.ok(!inCabin({ cabins: [1, 2, 1] }, 'J', legs));
  assert.ok(!inCabin({ cabins: [1, 3] }, 'J', legs));
});

test('a page with no seller in its cabin is kept (not asked again), never lowers a row', async () => {
  const m = mapOf([]);
  const withMin = (legs) => legs.map((l, i) => ({ ...l, min: i % 2 ? 120 : 760 }));
  const timed = { ...ticket, flights: { out: { legs: withMin(OUT) }, back: { legs: withMin(BACK) } } };
  // Without lengths: not kept.
  await bookingPass([ticket], async () => [{ sellerName: 'Air Canada', price: 2000, cabins: [1, 2, 1, 1] }], m, { until: Date.now() + 60e3, pages: 1, inCabin });
  assert.strictEqual(m.size, 0);
  const s = await bookingPass([timed], async () => [{ sellerName: 'Air Canada', price: 2000, cabins: [1, 2, 1, 1] }], m, { until: Date.now() + 60e3, pages: 1, inCabin });
  assert.deepStrictEqual([s.checked, s.none, m.get(keyOf(ticket)).price], [1, 1, null]);
  assert.deepStrictEqual(bookingCandidates([timed], () => null, m, ['YVR']), []);
  const outQ = JSON.stringify({ from: 'YVR', to: 'HKG', out: '2027-09-10', cabin: 'J', ret: '2027-09-25' });
  assert.strictEqual(applyBookings(m, outQ, [{ price: 4870, legs: OUT }])[0].price, 4870);
});

test('booked at the listed price: held listedHours; due again at once when listed at another price', async () => {
  const m = mapOf([]);
  const withMin = (legs) => legs.map((l, i) => ({ ...l, min: i % 2 ? 120 : 760 }));
  const t = { ...ticket, listed: 4870, flights: { out: { legs: withMin(OUT) }, back: { legs: withMin(BACK) } } };
  await bookingPass([t], async () => [{ sellerName: 'Air Canada', price: 4870, cabins: [3, 3, 3, 3] }], m, { until: Date.now() + 60e3, pages: 1, inCabin, listedHours: 24 });
  assert.strictEqual(m.get(keyOf(t)).hours, 24);
  assert.deepStrictEqual(bookingCandidates([t], () => null, m, ['YVR']), []);
  assert.strictEqual(bookingCandidates([{ ...t, listed: 4100 }], () => null, m, ['YVR']).length, 1);
  // A discount below the listed price keeps BOOKING_HOURS.
  const d = mapOf([]);
  await bookingPass([t], async () => [{ sellerName: 'Trip.com', price: 3400, cabins: [3, 3, 3, 3] }], d, { until: Date.now() + 60e3, pages: 1, inCabin, listedHours: 24 });
  assert.strictEqual(d.get(keyOf(t)).hours, undefined);
});

test('a page without the listed offer in any cabin: held as partial, a dearer one in the cabin counted as mixed', async () => {
  const m = mapOf([]);
  const hop = (code, price) => ({ kind: 'ow', from: 'HKG', to: 'SGN', date: '2027-09-13', cabin: 'Y', price, flights: { out: { legs: [{ ...leg(code, 'HKG', 'SGN', '2027-09-13'), min: 160 }] } } });
  const pages = { VN1: [{ sellerName: 'VN', price: 600, cabins: [1] }], VN2: [{ sellerName: 'X', price: 400, cabins: [] }, { sellerName: 'VN', price: 700, cabins: [1] }] };
  const s = await bookingPass([hop('VN1', 400), hop('VN2', 410)], async (t) => pages[t.flights.out.legs[0].code], m, { until: Date.now() + 60e3, pages: 1, inCabin });
  assert.deepStrictEqual([s.partial, s.mixed, s.noCabins], [1, 1, 1]);
  assert.strictEqual(m.get('Y|VN1@2027-09-13|').partial, true);
  assert.deepStrictEqual([m.get('Y|VN2@2027-09-13|').price, m.get('Y|VN2@2027-09-13|').n, m.get('Y|VN2@2027-09-13|').any], [700, 2, 400]);
});

test('the second page running without the listed offer, hours apart on the full list: the page\'s price is the ticket\'s, until a page has the listed offer', async () => {
  const hop = { kind: 'ow', from: 'HKG', to: 'SGN', date: '2027-09-13', cabin: 'Y', price: 400, flights: { out: { legs: [{ ...leg('VN1', 'HKG', 'SGN', '2027-09-13'), min: 160 }] } } };
  const k = keyOf(hop);
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const page = async () => [{ sellerName: 'VN', price: 600, cabins: [1] }];
  const opts = { until: Date.now() + 60e3, pages: 1, inCabin };
  const owQ = JSON.stringify({ from: 'HKG', to: 'SGN', out: '2027-09-13', cabin: 'Y' });
  const row = () => [{ price: 400, legs: hop.flights.out.legs }];
  // The first page, and a second one minutes on: unapplied.
  const m = mapOf([]);
  await bookingPass([hop], page, m, opts);
  await bookingPass([hop], page, m, opts);
  assert.deepStrictEqual([m.get(k).partial, m.get(k).partialN], [true, 1]);
  assert.strictEqual(applyBookings(m, owQ, row())[0].price, 400);
  // Hours on: applied.
  m.set(k, { ...m.get(k), at: ago(3) });
  const s = await bookingPass([hop], page, m, opts);
  assert.deepStrictEqual([s.partial, s.gone, m.get(k).gone, m.get(k).partial, m.get(k).price], [1, 1, true, undefined, 600]);
  const applied = applyBookings(m, owQ, row())[0];
  assert.deepStrictEqual([applied.price, applied.listedPrice, applied.seller], [600, 400, 'VN']);
  // On the short list: not counted as gone.
  const sh = mapOf([[k, { price: 600, at: ago(3), listed: 400, partial: true, partialN: 1, n: 1 }]]);
  await bookingPass([hop], page, sh, { ...opts, short: () => true });
  assert.strictEqual(sh.get(k).partial, true);
  // A page with the listed offer again: the listed price.
  m.set(k, { ...m.get(k), at: ago(13) });
  await bookingPass([hop], async () => [{ sellerName: 'VN', price: 400, cabins: [1] }], m, opts);
  assert.deepStrictEqual([m.get(k).gone, m.get(k).price], [undefined, 400]);
});

test('a page is held to the listed price, not an earlier booking price', async () => {
  // Board ticket priced $2,785 by an earlier booking; Google listed $4,870. Now $4,612 is the cheapest: a full page.
  const booked = { ...ticket, price: 2785, flights: { out: { legs: OUT.map((l) => ({ ...l, min: 300 })) }, back: { legs: BACK.map((l) => ({ ...l, min: 300 })), listedPrice: 4870 } } };
  assert.strictEqual(listedOf(booked), 4870);
  const m = mapOf([]);
  const s = await bookingPass([booked], async () => [{ sellerName: 'FlightHub', price: 4612, cabins: [3, 3, 3, 3] }], m, { until: Date.now() + 60e3, pages: 1, inCabin });
  assert.deepStrictEqual([s.partial, s.cheaper, m.get(keyOf(booked)).price], [0, 1, 4612]);
  // The queue's `listed` and an other outbound's own row price come first.
  assert.strictEqual(listedOf({ ...booked, listed: 5000 }), 5000);
});

test('a recheck is compared with the expired price kept 48 h (map.prev), which is saved again', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bk-')), 'b.json');
  const timed = { ...ticket, flights: { out: { legs: OUT.map((l) => ({ ...l, min: 300 })) }, back: { legs: BACK.map((l) => ({ ...l, min: 300 })) } } };
  const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  fs.writeFileSync(f, JSON.stringify({ [keyOf(timed)]: { price: 4500, seller: 'X', at: ago(20), listed: 4870, n: 9 }, 'Y|OLD@2027-01-01|': { price: 1, at: ago(60), listed: 1, n: 9 } }));
  const m = loadBookings([f]);
  assert.deepStrictEqual([m.size, m.prev.size], [0, 1]);
  const s = await bookingPass([timed], async () => [{ sellerName: 'Trip.com', price: 3450, cabins: [3, 3, 3, 3] }], m, { until: Date.now() + 60e3, pages: 1, inCabin });
  assert.deepStrictEqual(s.again, { 'was below listed: listed same, booked lower': 1 });
  assert.match(passLine(s), /biggest drop with the listed price unmoved .*\$4500 → \$3450/);
  saveBookings(f, m);
  const back = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.deepStrictEqual(Object.keys(back), [keyOf(timed)]);
  assert.strictEqual(back[keyOf(timed)].price, 3450);
});

test('the canary: no seller at all is its flights gone, not a short list, and pages go on', async () => {
  const { canary, canaryOk } = require('../scraper/src/gflights/booking');
  const sellers = (n, price) => async () => Array.from({ length: n }, () => ({ price, sellerName: 'X' }));
  assert.match(await canary(sellers(0)), /^gone:/);
  assert.match(await canary(sellers(5, 4612)), /^short:5/);
  assert.match(await canary(sellers(4, 3969)), /^full:4/);
  assert.deepStrictEqual(await Promise.all([sellers(0), sellers(5, 4612), sellers(4, 3969), async () => { throw new Error('no reply'); }].map(async (s) => canaryOk(await canary(s)))), [true, false, true, false]);
});
