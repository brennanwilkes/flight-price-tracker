'use strict';
/* Detail pass: the actual flights behind the dashboard's top trips (gflights/flights.js).
 *
 * A trip's flights are picked together: the cheapest set where each leaves ≥ MIN_CONNECT after the
 * previous one lands (separate tickets, SCOPE), so a same-day connection the price graph couldn't
 * check gets checked here. A flight with no departure late enough is recorded as { miss: 'connection' }; a date Google
 * lists no flights for at all (schedules not loaded that far yet) as { miss: 'none' }.
 *
 * Writes `flights` onto each ticket: { out, back? } (back only for a round trip), each one
 * option: { price, min, airlines, legs: [{ code, airline, from, to, dep, arr, depDate, arrDate,
 * min, plane }], stops: [{ at, min }], likely? }.
 */
const { parseResults, searchQuery, dedupe, SEARCH_DAYS } = require('../gflights/flights');
// In a thread of its own, off the checks' event loop (gflights/plain-thread.js).
const { searchPlain } = require('../gflights/plain-thread');
const { airportsOf, isLong } = require('../../../frontend/app/cities.js');
const { fareKey } = require('./fares');
const { samePrice } = require('../../../frontend/app/price.js');
const { SELF_HOURS, SELF_PEN } = require('./multi');

const MIN_CONNECT_MIN = 4 * 60;
const OUT_TRIES = 6; // outbounds of a round trip passed over in one check for returns that don't fit
const CONCURRENCY = 12; // plain searches in flight (~2 s each)
const PAGES = 4; // browser pages at once (10-60 s each), by default: a search waiting on one doesn't hold up the plain ones
// Google refusing plain searches (HTTP 429, or a redirect to its "unusual traffic" page): none
// start for this long, so the price graphs on the same connection aren't refused too.
const BLOCKED_PAUSE_MS = 60_000;
// Refreshing a stale search (cache.stale) waits behind every search a check still needs.
const REFRESH_PRIO = 1e6;
// A round trip's returns with its outbound chosen (returnQuery): after every check's search, before
// the refreshes. Only the flights shown depend on it, not whether the trip connects.
const RETURN_PRIO = 5e5;
// Telemetry: whose search a priority is. build-trips.js gives a cell rank × 10 + try: ranks 0-4 the
// board's cells, 5-9 a via view's, 1000 up the long-haul filter's trips; refreshes and unkept
// returns add REFRESH_PRIO / RETURN_PRIO on top. 0 board, 1 via, 2 long-haul caps.
const viewOf = (p) => { const x = p % RETURN_PRIO; return x < 50 ? 0 : x < 100 ? 1 : 2; };
// Lists served from cache.stale: their flights and times hold, their prices are only a hint.
const STALE = new WeakSet();
// Booking-page prices (bookings.js), applied to every search's rows as they come in (useBookings).
const { applyBookings, legsKey } = require('./bookings');
let bookings = null;
const useBookings = (map) => { bookings = map; };
// The flights the last build showed for each ticket ("<fareKey>|out" / "|back" → legsKey), held
// unless another option is more than `stick` of its price cheaper (useHeld; build-trips.js STICK).
// The booking page's key is the flights: an outbound swapped for a near-twin was a new booking page
// and a new return search (320 board and 744 filter tickets a build, Dec 5).
let held = null;
let stick = 0;
const useHeld = (map, s) => { held = map; stick = s; };
const heldKey = (f) => held?.get(`${fareKey(f.ticket)}|${f.dir}`);
const isHeld = (f, o) => { const k = heldKey(f); return !!k && !!o.legs && legsKey(o.legs) === k; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SLOW_PAGE_MS = 60_000; // retries and full lists: some searches (YYJ business returns) take Google > 30 s

const at = (date, hm) => Date.parse(`${date}T${hm}:00Z`) / 60000; // minutes, local clock (comparisons only within one city)
// Each option's first departure and last arrival, worked out once: plan() compares every option
// with every one before it, and parsing the dates each time was most of the checks' CPU.
const TIMES = new WeakMap();
function timesOf(o) {
  let t = TIMES.get(o);
  if (!t) {
    const a = o.legs[0], b = o.legs.at(-1);
    t = { dep: at(a.depDate, a.dep), arr: at(b.arrDate, b.arr), depDay: Date.parse(a.depDate) / 864e5, arrDay: Date.parse(b.arrDate) / 864e5 };
    TIMES.set(o, t);
  }
  return t;
}
const arrival = (o) => timesOf(o).arr;
const cheapest = (opts) => opts.slice().sort((a, b) => a.price - b.price || a.min - b.min)[0];

const priceOf = (f, o) => (f.dir === 'out' ? o.price : 0); // a return's price is on its outbound
// A long connection on one ticket (not a stop between tickets, where you see the city): beyond
// SHORT_CONNECT, a penalty growing to the "same price" tolerance (price.js) of the ticket at LONG_CONNECT
// hours more, so a 3 h connection beats a 22 h one at about the same price.
const SHORT_CONNECT = 3 * 60;
const LONG_CONNECT = 21 * 60;
const connPen = (f, o) => {
  const over = (o.stops ?? []).reduce((sum, s) => sum + Math.max(0, s.min - SHORT_CONNECT), 0);
  return over && samePrice(f.ticket.cabin) * (f.dir === 'out' ? o.price : f.ticket.price) * Math.min(1, over / LONG_CONNECT);
};
const far = (q) => (Date.parse(q.out) - Date.now()) / 864e5 > SEARCH_DAYS;
/**
 * The hour on `date` from which a flight can follow the earliest of `before` (the previous
 * flight's options), for a search of only those flights; null when every flight that day would
 * do already, or none could.
 */
function afterHour(date, before) {
  if (!before?.length || before.error) return null;
  const need = Math.min(...before.map(arrival)) + MIN_CONNECT_MIN - at(date, '00:00');
  return need > 0 && need < 24 * 60 ? Math.floor(need / 60) || null : null;
}
const misses = (picks) => picks.filter((p) => p?.miss === 'connection').length;
/** Flight b (flight i of the trip) can follow a: leaves ≥ MIN_CONNECT after a lands, and keeps the Hoi An stay. */
function fits(stay, i, a, b) {
  const ta = timesOf(a), tb = timesOf(b);
  if (tb.dep < ta.arr + MIN_CONNECT_MIN) return false;
  return !stay || i !== stay.after + 1 || tb.depDay - ta.arrDay >= stay.need;
}
/**
 * Each flight's pick: the cheapest flights that connect (long connections on a ticket count against
 * them: connPen), chosen together (a cheaper flight that
 * lands later can beat an earlier one if the next flight still connects). A shortest path over the
 * options, flight by flight. A failed search (null pick) breaks the chain; a flight with no listed
 * option is { miss: 'none' }, one where nothing connects { miss: 'connection' }.
 */
function plan(flights, lists, stay = null) {
  const picks = new Array(flights.length).fill(null);
  let layer = null; // the previous flight's options: [{ o, cost, prev }], cost of the cheapest path to each
  const close = (i) => { // pick along the cheapest path ending at flight i - 1
    let e = layer?.reduce((a, b) => (b.cost < a.cost ? b : a));
    for (let j = i - 1; e; j--, e = e.prev) picks[j] = e.o;
    layer = null;
  };
  for (const [i, f] of flights.entries()) {
    const opts = lists[i];
    const hk = heldKey(f); // the flights shown before for this ticket and way, if any
    if (opts.error || !opts.length) { close(i); picks[i] = opts.error ? null : { miss: 'none' }; continue; }
    const next = [];
    for (const o of opts.slice().sort((a, b) => a.price - b.price || a.min - b.min)) {
      let best = null;
      if (layer) for (const p of layer) if (fits(stay, i, p.o, o) && (!best || p.cost < best.cost)) best = p;
      if (layer && !best) continue;
      next.push({ o, cost: (best?.cost ?? 0) + priceOf(f, o) * (hk && o.legs && legsKey(o.legs) === hk ? 1 - stick : 1) + connPen(f, o), prev: best });
    }
    if (!next.length) { close(i); picks[i] = { miss: 'connection' }; continue; }
    layer = next;
  }
  close(flights.length);
  return picks;
}
/** A search that got its slot after the deadline: dropped, not a failure. */
class Late extends Error {}

/**
 * `n` slots shared by every addDetails call on `cache`: run(prio, deadline, job). The waiting job
 * with the lowest prio goes next (a dashboard cell's searches before a via cell's, any check
 * before a refresh). A job that gets its slot after `deadline` hands it on and throws Late: a
 * queue drained past the deadline ran builds minutes over.
 */
function slots(cache, name, n) {
  const s = ((cache.slots ??= {})[name] ??= { free: n, waiting: [] });
  const release = () => {
    if (!s.waiting.length) { s.free++; return; }
    let i = 0;
    for (let j = 1; j < s.waiting.length; j++) if (s.waiting[j].prio < s.waiting[i].prio) i = j;
    s.waiting.splice(i, 1)[0].go();
  };
  return async (prio, deadline, job) => {
    if (s.free) s.free--;
    else await new Promise((go) => s.waiting.push({ prio, go }));
    if (Date.now() > deadline) { release(); throw new Late(); }
    try {
      return await job();
    } finally {
      release();
    }
  };
}

/** The trip's flights in flying order (trip.order, build.js): [{ ticket, dir: 'out'|'back', query, price? }]. */
function flightsOf(trip) {
  return trip.order.map(([i, dir]) => {
    const t = trip.tickets[i];
    if (dir === 'back') return { ticket: t, dir, query: searchQuery({ from: airportsOf(t.to), to: airportsOf(t.from), out: t.ret, cabin: t.cabin }) };
    const query = searchQuery({ from: airportsOf(t.from), to: airportsOf(t.to), out: t.date, cabin: t.cabin, ret: t.kind === 'rt' ? t.ret : null });
    return { ticket: t, dir, query, price: t.price };
  });
}
/**
 * The search listing a round trip's returns with its outbound `out` (an option) chosen: the page
 * Google shows once that outbound row is clicked (tfs segment field 4, probed in CI 2026-11-05: the
 * one-way search home showed CI via TPE for a PR-via-MNL outbound whose real returns are PR401/403 +
 * PR116). Its rows are returns priced as the whole round trip.
 */
// A returnQuery key's ticket: the key up to its chosen outbound.
const SELECTED = ',"selected":[';
const ticketOf = (key) => key.slice(0, key.indexOf(SELECTED));
function returnQuery(t, out) {
  return {
    from: airportsOf(t.from), to: airportsOf(t.to), out: t.date, ret: t.ret, cabin: t.cabin,
    selected: out.legs.map((l) => ({ from: l.from, to: l.to, date: l.depDate, airline: l.code.slice(0, 2), number: l.code.slice(2) })),
  };
}
/**
 * The return to show from `list` (returnQuery's rows) for flights[i], fitting the picks either
 * side: the cheapest with its long connections counted as price (connPen), as the planner weighs
 * them; not the shortest connections at any price (HAN: a $11,327 return over $4,309 with a long
 * stop). null when none is a return that fits.
 */
function chosenReturn(trip, flights, picks, i, list) {
  const f = flights[i];
  const from = [f.query.from].flat();
  const [prev, next] = [picks[i - 1], picks[i + 1]].map((p) => (p?.legs ? p : null));
  const ok = list.filter((o) => from.includes(o.legs[0].from) && o.legs[0].depDate === f.query.out
    && (!prev || fits(trip.stay, i, prev, o)) && (!next || fits(trip.stay, i + 1, o, next)));
  const cost = (o) => o.price + connPen(f, o);
  return ok.sort((a, b) => cost(a) - cost(b) || a.price - b.price)[0] ?? null;
}
const outPick = (flights, picks, t) => picks[flights.findIndex((g) => g.ticket === t && g.dir === 'out')];

/**
 * Fill `flights` on the given trips' tickets, and set each trip's `connects` (false when some
 * connection has no flight, or the real flights leave the Hoi An stay short; null when a search
 * was skipped or failed). A ticket with a
 * listed flight takes its price (the graph's kept as `graph`) and the trip's total is re-summed. Pass the same `cache` across calls to reuse searches;
 * `browser` (query → GetShoppingResults payload) answers searches whose page inlined no results.
 * Returns { searches, failed, late, full, connection, none, stay } (full: full-list page loads; connection,
 * none: misses; stay: trips whose real flights leave the Hoi An stay short).
 * `listed` (optional Map): each searched fare's cheapest listed price, by fareKey (fares.js).
 * After `deadline` (ms) no new search starts: those flights stay unknown (stats.late: each
 * search counted once per cache, however many calls ask for it).
 * Searches share CONCURRENCY plain slots and `pages` browser pages across every call on `cache`,
 * by `prio` (lowest first). `cache.stale` (optional Map, key → result): searches from earlier
 * builds, past their fresh hours, used at once (their flights; the fare's price stands, nothing
 * goes into `listed`) and searched again after everything else (cache.at loses the key: made now).
 * cache.tally counts across calls: empty pages, pages, full lists, refreshed, blocked (Google refusing plain searches).
 */
async function addDetails(trips, cache = new Map(), browser = null, listed = null, deadline = Infinity, { prio = 0, pages = PAGES } = {}) {
  const LATE = { error: 'out of time', late: true }; // not cached
  const plain = slots(cache, 'plain', CONCURRENCY);
  const page = browser && slots(cache, 'pages', pages);
  const tally = (cache.tally ??= { returns: 0, returnHit: 0, returnLate: 0, pages: 0, full: 0, far: 0, window: 0, windowTry: 0, windowHit: 0, refreshed: 0, blocked: 0, plain: 0, plainEmpty: 0, timeouts: 0, errors: 0, plainMs: [], netMs: [], pageMs: [] });
  const stale = cache.stale ?? new Map(); // key → result, from earlier builds past their fresh hours
  const stats = { searches: 0, failed: 0, late: 0, full: 0, connection: 0, none: 0, stay: 0 };
  // A result into the cache as it comes; out of time: out again, not a result.
  const settle0 = (key, p) => {
    const r = p.catch((e) => (e instanceof Late ? LATE : { error: e.message }))
      .then((v) => { if (v === LATE && cache.get(key) === r) cache.delete(key); return applyBookings(bookings, key, v); });
    cache.set(key, r);
    const done = () => cache.pending.delete(key);
    (cache.pending ??= new Set()).add(key); // in flight (pickFlights doesn't wait on a return's)
    r.then(done, done);
    return r;
  };
  // `cache.plainMax` ({ checks, returns }, build-trips.js): plain fetches a build may make of each kind,
  // most wanted first; past it a search goes to a browser page, as one with none inlined does.
  const plainMade = (cache.plainMade ??= { checks: 0, returns: 0 });
  const fetchPlain = (p, q, tries) => plain(p, deadline, async () => {
    const kind = q.selected ? 'returns' : 'checks';
    if (cache.plainMax && plainMade[kind] >= cache.plainMax[kind]) { tally.plainCapped = (tally.plainCapped ?? 0) + 1; return []; }
    plainMade[kind]++;
    for (let w; (w = (cache.blockedUntil ?? 0) - Date.now()) > 0;) await sleep(w);
    const t0 = Date.now();
    try {
      // A window with no flights in it comes back without a results blob: none, not a failure.
      const r = q.after ? await searchPlain(q, 1).catch((e) => { if (/no results blob/.test(e.message)) { tally.netMs.push(e.netMs); return []; } throw e; }) : await searchPlain(q, tries);
      if (r.netMs != null) tally.netMs.push(r.netMs);
      if (!r.length) {
        tally.plainEmpty++;
        const route = `${[q.from].flat()[0]}-${[q.to].flat()[0]} ${q.cabin}${q.ret ? ' rt' : ''}`;
        (tally.emptyBy ??= {})[route] = (tally.emptyBy[route] ?? 0) + 1;
      }
      return r;
    } catch (e) {
      if (e.netMs != null) tally.netMs.push(e.netMs);
      if (/HTTP (429|30\d)/.test(e.message)) { tally.blocked++; cache.blockedUntil = Date.now() + BLOCKED_PAUSE_MS; }
      if (/timeout|abort/i.test(e.message)) tally.timeouts++;
      else tally.errors++;
      // Why, for the log: most plain fetches have failed since 2026-11-10 at least, unexplained.
      const why = `${e.message}${e.cause ? ` (${e.cause.code ?? e.cause.message})` : ''}`.replace(/\d+/g, 'N').slice(0, 80);
      (tally.errorBy ??= {})[why] = (tally.errorBy[why] ?? 0) + 1;
      throw e;
    } finally {
      tally.plain++;
      tally.plainMs.push(Date.now() - t0);
    }
  });
  // `keys`: the cache keys the page's list goes under. One left out of time is kept in cache.wanted
  // for the search runner on the booking job's runner (bin/search-runner.js, build-trips.js
  // --search-queue): this runner made ~100-180 browser pages a build of ~10,700 wanted (2:05 pm
  // Vancouver, 2026-11-13), CPU-bound.
  // `cache.runnerKeys`: searches the search runner is making this hour (the head of its queue,
  // build-trips.js --runner-queue). Paged here too, both made the same search: of the runner's
  // 1,177 rows merged at 11:05 am Vancouver (Nov 14), 518 were older than the sweep's own. Left
  // to the runner (out of time here: served stale, in the next queue if the runner missed it).
  const runnerHas = (keys) => keys && cache.runnerKeys?.size && keys.some((k) => cache.runnerKeys.has(k));
  const inPage = async (p, q, opts, keys) => {
    const skip = runnerHas(keys);
    if (skip) tally.runner = (tally.runner ?? 0) + 1;
    const r = await (skip ? Promise.reject(new Late()) : page(p, deadline, async () => {
      tally.pages++;
      const t0 = Date.now();
      try { return await browser(q, opts); } finally { tally.pageMs.push(Date.now() - t0); }
    })).catch((e) => {
      // Failed ones too: browser pages mostly time out since Dec 2026, and these are the most wanted.
      const why = !(e instanceof Late) ? 'failed in a browser page' : skip ? 'left to the runner' : 'no page free before the deadline';
      if (keys) (cache.wanted ??= new Map()).set(keys[0], { q, keys, prio: p, had: keys.some((k) => stale.has(k)), why });
      throw e;
    });
    return dedupe(r.flatMap(parseResults));
  };
  // Plain first; a page with none inlined, in a browser. (Asked again plain 20 s on, 0 of 291 had
  // them: 06:05 sweep, 2026-11-02.)
  // Past SEARCH_DAYS no page inlines anything: straight to a browser. A browser page loads the full
  // list ("View more flights" included), kept as the search's full list too.
  const plainThenPage = async (q, p, key) => {
    if (!(page && far(q))) {
      const opts = await fetchPlain(p, q);
      if (opts.length || !page || q.after) return opts; // a window empty: the full list decides
    } else tally.far++;
    const all = await inPage(p, q, { timeout: SLOW_PAGE_MS }, key && [key, `full ${key}`]);
    if (key) cache.set(`full ${key}`, Promise.resolve(all));
    return all;
  };
  // A round trip's returns: a plain page inlines them too (Dec 25: 3 of 4, the other refused), where a
  // browser page mostly waits out its 60 s. None, refused or late: the browser's (inPage keeps it wanted).
  const returnPage = async (p, q, key) => {
    if (cache.plainMax && !far(q)) {
      const rows = await fetchPlain(p, q, 1).catch(() => []);
      if (rows.length) { tally.returnPlain = (tally.returnPlain ?? 0) + 1; return rows; }
    }
    return inPage(p, q, { timeout: SLOW_PAGE_MS }, [key]);
  };
  // A stale result serves now; a fresh one replaces it once searched, after every check's search.
  const refresh = (key, run) => {
    (cache.refreshing ??= new Set());
    if (cache.refreshing.has(key)) return;
    cache.refreshing.add(key);
    run(REFRESH_PRIO + prio).then((v) => {
      if (!Array.isArray(v) || !v.length || cache.has(key)) return;
      cache.set(key, Promise.resolve(v));
      cache.at?.delete(key); // made now
      stale.delete(key);
      tally.refreshed++;
    }, () => {});
  };
  // Demand telemetry (build-trips.js "search demand"): each distinct search this build looked up,
  // and whether it was fresh, stale or missing then.
  const used = (cache.used ??= new Map());
  // `want` ({ q, keys }): the search as the search runner would make it. A search never made and
  // asked for past the deadline went nowhere (only inPage filled cache.wanted, and it wasn't
  // reached): of 9,868 queued at 8:05 pm Vancouver Nov 14, 9,855 were refreshes of stale searches,
  // while 596 returns and 374 checks never searched were dropped that build, their cells hidden.
  const usedTier = (cache.usedTier ??= new Map()); // key → the most important view that looked it up (viewOf)
  const once = (key, run, p, want = null) => {
    if (!used.has(key)) used.set(key, cache.has(key) ? 'fresh' : stale.has(key) ? 'stale' : 'none');
    const tr = viewOf(p ?? prio);
    if (!(usedTier.get(key) <= tr)) usedTier.set(key, tr);
    if (cache.has(key)) return cache.get(key);
    const old = stale.get(key);
    if (old) { STALE.add(old); refresh(key, run); return Promise.resolve(old); }
    if (Date.now() > deadline) {
      if (want && browser && !(cache.wanted ??= new Map()).has(want.keys[0])) {
        cache.wanted.set(want.keys[0], { q: want.q, keys: want.keys, prio: p ?? prio, had: false, why: 'asked past the deadline' });
        tally.wantedLate = (tally.wantedLate ?? 0) + 1;
      }
      return Promise.resolve(LATE);
    }
    return settle0(key, run(p));
  };
  // A search loaded from an earlier build (cache.at) made before the fare's graph price last changed.
  const outdated = (f, list) => {
    if (f.dir !== 'out' || !cache.changed) return false;
    const changed = cache.changed.get(fareKey(f.ticket));
    const ats = [cache.at?.get(f.key), cache.at?.get(`full ${f.key}`)].filter(Boolean);
    if (!changed || !ats.length || ats.every((at) => at >= changed)) return false;
    // Telemetry: how many fresh searches graph moves throw out, and which way the graph moved
    // against what the search listed.
    if (Date.now() - Math.min(...ats.map(Date.parse)) < 24 * 3600e3) {
      tally.outdated = (tally.outdated ?? 0) + 1;
      const graph = f.ticket.graph ?? f.ticket.price;
      const was = Array.isArray(list) && list.length ? cheapest(list).price : null;
      if (was != null && graph > was) tally.outdatedUp = (tally.outdatedUp ?? 0) + 1;
      else if (was != null && graph < was) tally.outdatedDown = (tally.outdatedDown ?? 0) + 1;
    }
    // Served as a stale search from here on (its flights stand, not its prices) until made again.
    if (!stale.has(f.key) && Array.isArray(list) && list.length) { STALE.add(list); stale.set(f.key, list); }
    for (const k of [f.key, `full ${f.key}`]) { cache.delete(k); cache.at?.delete(k); }
    refresh(f.key, (pp) => plainThenPage(f.query, pp, f.key));
    return true;
  };
  // When a list was searched: an earlier build's search at its time, else now.
  const seenOf = (key) => [cache.at?.get(key), cache.at?.get(`full ${key}`)].filter(Boolean).sort()[0] ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  // A round trip's return with its outbound chosen, for capped (the long-haul filter's trips).
  cache.searchReturn = (q, p = RETURN_PRIO + prio) => {
    const key = JSON.stringify(q);
    if (!cache.has(key) && !stale.has(key) && Date.now() > deadline) tally.returnLate++;
    return once(key, (pp) => { tally.returns++; return returnPage(pp, q, key); }, p, { q, keys: [key] });
  };
  // A window (q.after) is a plain search only: not the runner's.
  const searchOnce = (q, key = JSON.stringify(q), p = prio) => once(key, (pp) => plainThenPage(q, pp, key), p, q.after ? null : { q, keys: [key, `full ${key}`] });
  const hasFull = (key) => cache.has(`full ${key}`) || stale.has(`full ${key}`);
  // A plain search lists only Google's top flights (the cheapest among them); when none of those
  // connects, or the search failed, the page's full list ("View more flights").
  const fullOnce = (q) => {
    const key = `full ${JSON.stringify(q)}`;
    if (!cache.has(key) && !stale.has(key)) { stats.full++; tally.full++; }
    return once(key, (pp) => inPage(pp, q, { timeout: SLOW_PAGE_MS }, [key]), prio, { q, keys: [key] });
  };

  // Each trip's flights and their search keys worked out once; every search not made yet started
  // (the slots order them), then each trip picked as its searches come in.
  const flown = trips.map((t) => flightsOf(t).map((f) => Object.assign(f, { key: JSON.stringify(f.query) })));
  const queries = [...new Map(flown.flat().map((f) => [f.key, f.query])).values()]
    .filter((q) => !cache.has(JSON.stringify(q)) && !stale.has(JSON.stringify(q)));
  cache.late ??= new Set();
  await Promise.all(queries.map(async (q) => {
    const key = JSON.stringify(q);
    const r = await searchOnce(q, key);
    if (r.late) { if (!cache.late.has(key)) { cache.late.add(key); stats.late++; } return; }
    stats.searches++;
    if (r.error && browser) { const all = await fullOnce(q); if (!all.late && !all.error) cache.set(key, Promise.resolve(all)); } // retried in a page
    const now = await searchOnce(q, key);
    if (now.error) { stats.failed++; stats.error ??= `${q.from}-${q.to} ${q.out}: ${now.error}`; }
  }));
  await Promise.all(trips.map((t, i) => pickFlights(t, flown[i])));
  return stats;

  async function pickFlights(trip, flights) {
    const lists = await Promise.all(flights.map((f) => searchOnce(f.query, f.key)));
    // A plain search lists only Google's top flights; where none of those connects, the top
    // flights leaving after the connection (plain), then the full list (a browser page).
    let picks;
    for (let windowed = new Set(), full = new Set(), tried = -1; ;) {
      picks = choose(trip, flights, lists);
      if (tried >= 0 && picks[tried]?.miss !== 'connection') tally.windowHit++;
      tried = -1;
      const i = picks.findIndex((p, j) => p?.miss === 'connection' && !(windowed.has(j) && full.has(j)));
      if (i < 0) break;
      const after = !windowed.has(i) && !hasFull(flights[i].key) && !far(flights[i].query) && afterHour(flights[i].query.out, lists[i - 1]);
      windowed.add(i);
      if (after) {
        const wq = { ...flights[i].query, after };
        if (!cache.has(JSON.stringify(wq))) tally.window++;
        const more = await searchOnce(wq);
        tally.windowTry++;
        tried = i;
        if (!more.error && more.length) {
          const merged = dedupe([...lists[i], ...more]);
          if (STALE.has(lists[i]) || STALE.has(more)) STALE.add(merged);
          lists[i] = merged;
        }
        continue;
      }
      if (!browser) break;
      full.add(i);
      const all = await fullOnce(flights[i].query);
      if (!all.error && all.length) lists[i] = all;
    }
    let s = settle(trip, flights, lists, picks);
    // A round trip's outbound whose returns (the search with it chosen, already made) hold none
    // that fits the flights either side can't be flown in this trip: the next outbound that
    // connects is picked (its returns searched in turn), and with none left the trip doesn't
    // connect, so its cell walks on. Left as picked, the cell stayed hidden as "return not
    // searched" with nothing left to search: 1,056 cells, 9:05 pm Vancouver Nov 15 (934 of 997
    // such returns: a long-haul ticket whose returns all leave before the flight before lands).
    const full = lists.slice(); // every outbound listed: the fare's listed price is from these
    for (let n = 0; n < OUT_TRIES; n++) {
      let dropped = false;
      for (const [i, f] of flights.entries()) {
        const out = f.dir === 'back' && s.picks[i]?.likely && outPick(flights, s.picks, f.ticket);
        if (!out?.legs) continue;
        const key = JSON.stringify(returnQuery(f.ticket, out));
        if (cache.pending?.has(key)) continue; // being searched now: not waited for here
        const list = cache.has(key) ? await cache.get(key) : stale.get(key);
        if (!Array.isArray(list) || !list.length || chosenReturn(trip, flights, s.picks, i, list)) continue;
        const j = flights.findIndex((g) => g.ticket === f.ticket && g.dir === 'out');
        const rest = lists[j].filter((o) => o !== out);
        tally.outDropped = (tally.outDropped ?? 0) + 1;
        (cache.passedOver ??= new Set()).add(ticketOf(key));
        if (!rest.length) { s = { ...s, connects: false }; tally.outNone = (tally.outNone ?? 0) + 1; n = OUT_TRIES; break; }
        if (STALE.has(lists[j])) STALE.add(rest);
        lists[j] = rest;
        dropped = true;
        break;
      }
      if (!dropped) break;
      picks = choose(trip, flights, lists);
      s = settle(trip, flights, lists, picks);
    }
    for (const [i, f] of flights.entries()) {
      f.ticket.flights ??= {};
      // Its listed prices from an earlier day, or from before the graph's price last changed: the
      // fare's own price stands (and the outdated search is made again, after the rest).
      // Telemetry (build-trips.js searchChurn): which fare each outbound search prices.
      if (f.dir === 'out' && (f.ticket.kind === 'ow' || f.ticket.kind === 'rt')) (cache.fareKeys ??= new Map()).set(f.key, fareKey(f.ticket));
      const old = STALE.has(full[i]) || outdated(f, full[i]);
      if (listed && !old && f.dir === 'out' && !full[i].error && full[i].length && (f.ticket.kind === 'ow' || f.ticket.kind === 'rt')) {
        listed.set(fareKey(f.ticket), cheapest(full[i]).price);
        // When the listing was searched (an earlier build's search: its time; else now).
        const ats = [cache.at?.get(f.key), cache.at?.get(`full ${f.key}`)].filter(Boolean).sort();
        (listed.at ??= new Map()).set(fareKey(f.ticket), ats[0] ?? new Date().toISOString().replace(/\.\d+Z$/, 'Z'));
      }
      const pick = s.picks[i];
      if (!pick) continue; // search failed, or a return whose outbound is unknown
      f.ticket.flights[f.dir] = pick;
      if (pick.miss) { stats[pick.miss]++; continue; }
      // The listed price is what booking costs; the graph's can be stale (seen: $4,262 graph,
      // $5,012 cheapest listed; $3,637 graph, flights listed at $3,981 and $5,670). Shown is
      // always the price its flights were listed at, an earlier day's listing too (searched again
      // after the rest): never a graph price no listing had.
      if (f.dir === 'out') { f.ticket.graph ??= f.ticket.price; f.ticket.price = pick.price; f.ticket.seen = seenOf(f.key); }
    }
    if (s.short) stats.stay++;
    trip.connects = s.connects;
    trip.conn = s.conn;
    trip.total = trip.tickets.reduce((sum, t) => sum + t.price, 0);
    // Each round trip's return from the list with its outbound chosen (a browser page: plain pages
    // inline nothing that far out), applied when it comes; whether the trip connects doesn't wait
    // on it. Out of time or failed: the guess stands, marked likely (the build gate hides it).
    // Searched by returnsFor as a cell keeps the trip (a check walks past most of the trips it
    // checks); returnsDone runs or drops the rest.
    for (const [i, f] of flights.entries()) {
      const out = f.dir === 'back' && s.picks[i]?.likely && outPick(flights, s.picks, f.ticket);
      if (!out?.legs) continue;
      const q = returnQuery(f.ticket, out);
      const key = JSON.stringify(q);
      const jobs = (cache.returns ??= new Map()).get(trip) ?? [];
      cache.returns.set(trip, jobs);
      // Telemetry: why a return search never made is asked for (its cell is hidden until it lands).
      // Counted as the job runs: for a trip its cell keeps.
      const whyNew = () => {
        if (cache.has(key) || stale.has(key) || (cache.returnNew ??= new Set()).has(key)) return;
        cache.returnNew.add(key);
        if (!cache.returnTickets) {
          cache.returnTickets = new Set();
          for (const m of [cache, stale]) for (const k of m.keys()) if (k.includes(SELECTED)) cache.returnTickets.add(ticketOf(k));
        }
        const w = cache.passedOver?.has(ticketOf(key)) ? 'its outbound before was passed over (no return that fits)'
          : cache.returnTickets.has(ticketOf(key)) ? 'the ticket has returns searched with another outbound' : 'the ticket has no return search';
        (tally.returnNew ??= {})[w] = (tally.returnNew[w] ?? 0) + 1;
      };
      // ready: its search is already made (returnsReady), so running it searches nothing.
      const run = (p = RETURN_PRIO + prio) => {
        whyNew();
        if (!cache.has(key) && !stale.has(key) && Date.now() > deadline) tally.returnLate++;
        return once(key, (pp) => { tally.returns++; return returnPage(pp, q, key); }, p, { q, keys: [key] }).then((list) => {
          // Telemetry: how each kept trip's return search ended (a trip left `likely` is hidden as
          // "return not searched" whatever the reason).
          const ended = (w) => { (tally.returnEnd ??= {})[w] = (tally.returnEnd[w] ?? 0) + 1; };
          if (!Array.isArray(list)) return ended(list?.late ? 'out of time' : 'failed');
          if (!list.length) return ended('listed nothing');
          if (f.ticket.flights.back !== s.picks[i]) return ended('return already set');
          const back = chosenReturn(trip, flights, s.picks, i, list);
          if (!back) {
            // Why none fits (the cell stays hidden with nothing left to search): which test fails.
            const from = [f.query.from].flat();
            const day = list.filter((o) => from.includes(o.legs[0].from) && o.legs[0].depDate === f.query.out);
            const [prev, next] = [s.picks[i - 1], s.picks[i + 1]].map((p) => (p?.legs ? p : null));
            const w = !day.length ? (list.some((o) => o.legs[0].depDate === f.query.out) ? 'none from that airport' : 'none on that day')
              : prev && !day.some((o) => fits(trip.stay, i, prev, o)) ? (trip.stay?.after === i - 1 ? 'all leave too soon after the flight before (Hoi An stay)' : 'all leave too soon after the flight before')
                : next && !day.some((o) => fits(trip.stay, i + 1, o, next)) ? 'all land too late for the next flight' : 'none fits both sides';
            const kind = `${isLong(f.ticket.from, f.ticket.to, cache.homes ?? []) ? 'long' : 'Asia'} return, ${w}`;
            (tally.returnMiss ??= {})[kind] = (tally.returnMiss[kind] ?? 0) + 1;
            if ((tally.returnMissEx ??= []).length < 8 && !tally.returnMissEx.some((x) => x.startsWith(kind))) {
              tally.returnMissEx.push(`${kind}: ${f.ticket.from}-${f.ticket.to} ${f.ticket.cabin} ${f.ticket.date}/${f.ticket.ret}, out ${out.legs.map((l) => l.code).join('+')}, ${list.length} rows (${day.length} that day), first row ${list[0].legs.map((l) => `${l.code} ${l.from}-${l.to} ${l.depDate} ${l.dep}`).join(' + ')}${prev ? `, before: lands ${prev.legs.at(-1).arrDate} ${prev.legs.at(-1).arr}` : ''}${next ? `, next: leaves ${next.legs[0].depDate} ${next.legs[0].dep}` : ''}`);
            }
            return ended(STALE.has(list) ? 'no return fits (stale list)' : 'no return fits');
          }
          ended('shown');
          tally.returnHit++;
          f.ticket.flights.back = back;
          // A return row is priced as the whole round trip with it (seen: $3,857 or $4,817 by
          // return): the ticket costs what that row lists.
          f.ticket.graph ??= f.ticket.price;
          f.ticket.price = back.price;
          f.ticket.seen = seenOf(key);
          trip.total = trip.tickets.reduce((sum, t) => sum + t.price, 0);
        }, () => {});
      };
      run.ready = () => (cache.has(key) && !cache.pending?.has(key)) || stale.has(key);
      jobs.push(run);
    }
  }
}

/** Are `trip`'s return searches (addDetails, not run yet) all made already? Then returnsFor searches nothing. */
const returnsReady = (cache, trip) => (cache.returns?.get(trip) ?? []).every((run) => run.ready());

/** Is every search a check of `trip` needs made already (fresh or stale)? Then addDetails searches nothing. */
function searched(cache, trip) {
  return flightsOf(trip).every((f) => {
    const k = JSON.stringify(f.query);
    return cache.has(k) || cache.has(`full ${k}`) || cache.stale?.has(k) || cache.stale?.has(`full ${k}`);
  });
}

/**
 * Search the round trips' returns with the outbound chosen (addDetails, since the last call) for
 * the trips in `keep` (a Set; all when omitted), and wait for them. The rest are dropped.
 */
async function returnsDone(cache, keep = null) {
  const jobs = [...(cache.returns ?? [])].filter(([trip]) => !keep || keep.has(trip)).flatMap(([, js]) => js);
  cache.returns?.clear();
  await Promise.all(jobs.map((run) => run()));
}

/**
 * Start `trip`'s return searches now (a cell kept it), at `prio`: a check's turn, not after every
 * check (by then the search deadline is past, and none would run). Resolves when they're done.
 */
function returnsFor(cache, trip, prio) {
  const jobs = cache.returns?.get(trip) ?? [];
  cache.returns?.delete(trip);
  return Promise.all(jobs.map((run) => run(prio)));
}

/** Each flight's pick (plan), the Hoi An stay kept when any pick can, else as many connections as can be. */
function choose(trip, flights, lists) {
  const picks = plan(flights, lists, trip.stay);
  if (!trip.stay || !misses(picks)) return picks;
  const loose = plan(flights, lists);
  return misses(loose) < misses(picks) ? loose : picks;
}

/**
 * The picks made final: a return's flight back chosen, the long connections' penalty summed, and
 * whether the trip connects (false: a missed connection, or the real flights leave the Hoi An stay
 * short; null: a search skipped or failed). { picks, connects, conn, short }.
 */
function settle(trip, flights, lists, chosen) {
  const picks = [];
  let connects = true, conn = 0;
  for (const [i, f] of flights.entries()) {
    let pick = chosen[i];
    if (!pick || pick.miss) { picks.push(pick); if (pick?.miss === 'connection') connects = false; continue; }
    if (f.dir === 'back') {
      // A return's price is on its outbound, so which return goes with it is a guess: the same
      // airline as the outbound, of those that still fit the flights either side.
      const airlines = chosen[flights.findIndex((g) => g.ticket === f.ticket && g.dir === 'out')]?.airlines;
      if (!airlines) { picks.push(null); continue; } // unknown outbound: can't tell
      const [prev, next] = [chosen[i - 1], chosen[i + 1]].map((p) => (p?.legs ? p : null));
      const ok = lists[i].filter((o) => (!prev || fits(trip.stay, i, prev, o)) && (!next || fits(trip.stay, i + 1, o, next)));
      const same = ok.filter((o) => o.airlines.some((a) => airlines.includes(a)));
      const pool = same.length ? same : ok;
      const top = pool.slice().sort((a, b) => connPen(f, a) - connPen(f, b) || a.price - b.price)[0];
      // The return shown before, while it connects no worse (useHeld).
      const was = top && pool.find((o) => isHeld(f, o));
      pick = { ...(was && connPen(f, was) <= connPen(f, top) ? was : top), likely: true };
    }
    picks.push(pick);
    conn += connPen(f, pick);
    // A self-transfer: the previous flight on another ticket, landing within SELF_HOURS of this one leaving.
    const prev = picks[i - 1];
    if (prev?.legs && flights[i - 1].ticket !== f.ticket && pick.legs && at(pick.legs[0].depDate, pick.legs[0].dep) - arrival(prev) < SELF_HOURS * 60) conn += SELF_PEN;
  }
  // The Hoi An stay, from the real landing to the real departure: a flight that lands the next
  // day (overnight connection, long haul) eats into it. Short: not a trip, like a missed connection.
  let short = false;
  if (trip.stay) {
    const [a, b] = [picks[trip.stay.after], picks[trip.stay.after + 1]];
    if (a?.legs && b?.legs && (Date.parse(b.legs[0].depDate) - Date.parse(a.legs.at(-1).arrDate)) / 864e5 < trip.stay.need) { connects = false; short = true; }
  }
  // A search skipped (out of time) or failed: the trip is unknown, not a trip that connects.
  if (connects && lists.some((l) => l.error)) connects = null;
  return { picks, connects, conn, short };
}

// An option's longest single flight in minutes (a connection splits it: YVR-TPE-SGN is its YVR-TPE).
const longestLeg = (o) => Math.max(0, ...(o.legs ?? []).map((g) => g.min ?? 0));
/** The longest single flight on a checked trip's long-haul tickets, minutes (cities.js isLong; 0 when none is known). */
function longestOf(trip, homes) {
  return Math.max(0, ...trip.tickets.filter((t) => isLong(t.from, t.to, homes)).flatMap((t) => Object.values(t.flights ?? {}).map(longestLeg)));
}

/**
 * The trip with no single flight on its long-haul tickets (cities.js isLong) over `maxMin`, from searches
 * already in `cache` (the full list where there is one): its own copy with those flights and
 * their listed prices, or null when the searches aren't there or no such flights connect. The board's
 * long-haul filter, from what the checks found; a round trip's return not searched yet leaves its
 * ticket unpriced, unless `search` (returnQuery → promise of its rows) is given: then searched.
 */
async function capped(trip, cache, maxMin, homes, { search = null } = {}) {
  const flights = flightsOf(trip);
  const lists = [];
  for (const f of flights) {
    const key = JSON.stringify(f.query);
    const got = async (k) => (cache.has(k) ? cache.get(k) : cache.stale?.get(k) ?? null);
    let l = await got(`full ${key}`);
    if (!Array.isArray(l) || !l.length) l = await got(key);
    if (!Array.isArray(l) || !l.length) return null;
    if (isLong(f.ticket.from, f.ticket.to, homes)) l = l.filter((o) => longestLeg(o) <= maxMin);
    if (!l.length) return null;
    lists.push(l);
  }
  // Each round trip's return from its outbound-chosen search, where the checks made it. An
  // outbound whose returns hold none that fits is passed over for the next under the cap, as in
  // pickFlights (left as picked, the cap read "no trip" though another outbound flies it). One
  // search a call at most: the outbounds after it only from searches already made.
  let s;
  let canSearch = !!search;
  for (let n = 0; ; n++) {
    s = settle(trip, flights, lists, choose(trip, flights, lists));
    if (s.connects !== true || s.picks.some((p) => !p?.legs)) return null;
    let dropped = false;
    for (const [i, f] of flights.entries()) {
      const out = f.dir === 'back' && s.picks[i].likely && outPick(flights, s.picks, f.ticket);
      if (!out) continue;
      const key = JSON.stringify(returnQuery(f.ticket, out));
      let list = cache.has(key) ? await cache.get(key) : cache.stale?.get(key);
      if (!list && canSearch) { canSearch = false; list = await search(returnQuery(f.ticket, out)).catch(() => null); }
      const back = Array.isArray(list) && chosenReturn(trip, flights, s.picks, i, list);
      if (back) { s.picks[i] = back; s.seen = { ...s.seen, [i]: cache.at?.get(key) }; continue; }
      if (!Array.isArray(list) || !list.length || n >= OUT_TRIES) continue;
      const j = flights.findIndex((g) => g.ticket === f.ticket && g.dir === 'out');
      lists[j] = lists[j].filter((o) => o !== out);
      if (!lists[j].length) return null;
      if (cache.tally) cache.tally.capOutDropped = (cache.tally.capOutDropped ?? 0) + 1;
      dropped = true;
      break;
    }
    if (!dropped) break;
  }
  const copies = new Map(trip.tickets.map((t) => [t, { ...t, flights: {} }]));
  for (const [i, f] of flights.entries()) {
    const t = copies.get(f.ticket);
    t.flights[f.dir] = s.picks[i];
    if (s.seen?.[i]) t.seen = s.seen[i];
  }
  for (const t of copies.values()) { if (t.kind !== 'multi') { t.graph = t.graph ?? t.price; t.price = listedPrice(t); } }
  const tickets = trip.tickets.map((t) => copies.get(t));
  return { ...trip, tickets, conn: s.conn, connects: true, total: tickets.reduce((sum, t) => sum + t.price, 0) };
}

/**
 * What a one-way or round-trip ticket costs as listed for its shown flights: a round trip's return
 * row from the search with its outbound chosen (not `likely`) is priced as the whole round trip;
 * else the outbound row. null when no flights are listed for it.
 */
function listedPrice(t) {
  const { out, back } = t.flights ?? {};
  if (!out?.legs || out.miss) return null;
  // A round trip: only its return row from the search with the outbound chosen proves the price of
  // the pair shown; a guessed return (`likely`) proves nothing.
  if (t.kind === 'rt') return back?.legs && !back.miss && !back.likely ? back.price : null;
  return out.price;
}

/**
 * Shown trips must cost what their flights were listed at: a ticket priced at anything else (a price
 * graph's number, a guess) or with no flights listed, and its trip isn't shown. A multi-city ticket
 * only at the price listed for its own flights (multi.js proof search).
 */
function listedOnly(trip) {
  return !unlistedWhy(trip);
}
/** Why a trip isn't priced as listed (the first ticket that fails), or null when it is. */
function unlistedWhy(trip) {
  if (!trip.tickets?.length || !(trip.total > 0)) return 'no listed price';
  for (const t of trip.tickets) {
    if (t.kind === 'multi') {
      if (t.proven !== true) return 'one ticket unproven';
      if (Object.keys(t.flights ?? {}).length !== t.legs.length || !(t.price > 0)) return 'one ticket missing flights';
      continue;
    }
    const { out, back } = t.flights ?? {};
    if (!out?.legs || out.miss) return 'no flights listed';
    if (t.kind === 'rt' && (!back?.legs || back.miss)) return 'return not listed';
    if (t.kind === 'rt' && back.likely) return 'return not searched';
    if (!(t.price > 0)) return 'no listed price'; // null === null is no proof ($0 cells, 2026-11-08)
    if (listedPrice(t) !== t.price) return 'price not the listed one';
  }
  return trip.total === trip.tickets.reduce((sum, t) => sum + t.price, 0) ? null : 'total not the tickets\' sum';
}

/**
 * Browser searches made ahead of a plan (the checks beside the scrape plan for minutes before they
 * know what to search): `entries` are the last build's queue ({ q, keys }, most wanted first, the
 * search runner's head already left out), made like the runner makes them (a page, the list under
 * every key) into `cache` as they come. `workers` pages at a time, through the same page slots as
 * the walk but behind every one of its searches (prio), so they use pages only while the walk
 * isn't. stop(): none started after it (the plan's own walk begins); the ones in flight finish.
 * A failed or empty page caches nothing: the walk makes the search itself if it wants it.
 */
function prefetch(cache, entries, browser, { pages, workers = 2, deadline = Infinity, prio = 2 * REFRESH_PRIO } = {}) {
  const run = slots(cache, 'pages', pages);
  const stale = cache.stale ?? new Map();
  const st = { entries: entries.length, started: 0, made: 0, empty: 0, failed: 0, skipped: 0, keys: new Set(), stopped: false, ms: 0 };
  let next = 0;
  const t0 = Date.now();
  const worker = async () => {
    for (let s; !st.stopped && Date.now() < deadline && (s = entries[next++]);) {
      if (s.keys.every((k) => cache.has(k))) { st.skipped++; continue; }
      st.started++;
      try {
        const list = await run(prio, deadline, async () => {
          if (st.stopped) throw new Late();
          const t1 = Date.now();
          try { return dedupe((await browser(s.q, { timeout: SLOW_PAGE_MS })).flatMap(parseResults)); } finally { (cache.tally?.pageMs)?.push(Date.now() - t1); }
        });
        if (!list.length) { st.empty++; continue; }
        for (const k of s.keys) {
          if (cache.has(k)) continue; // the walk made it meanwhile
          cache.set(k, Promise.resolve(applyBookings(bookings, k, list)));
          cache.at?.delete(k); // made now
          stale.delete(k);
          st.keys.add(k);
        }
        st.made++;
      } catch (e) { if (!(e instanceof Late)) st.failed++; }
    }
  };
  const done = Promise.all(Array.from({ length: workers }, worker)).then(() => { st.ms = Date.now() - t0; });
  return { st, done, stop: () => { st.stopped = true; } };
}

module.exports = { viewOf, useBookings, useHeld, plan, listedPrice, listedOnly, unlistedWhy, addDetails, prefetch, returnsDone, returnsFor, returnsReady, searched, flightsOf, capped, longestOf, slots, Late, STALE };
