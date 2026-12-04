/* Trip builder (SCOPE.md: Trip builder and dashboard; Decisions 2026-10-31, coverage).
 *
 * A trip: a long leg home → city X (round trip, or a one-way), any tickets within Asia (economy
 * one-ways, and returns nested inside the trip), a long leg city Y → home. A one-way long leg can
 * be broken up at a Pacific stop (Honolulu, Guam: cities.js): two one-ways in its cabin, up to
 * STOP_NIGHTS nights between them. 14-21 days home to home,
 * both long legs in the same cabin, and ≥ 5 nights in Hoi An somewhere along the way, reached
 * overland from a Vietnam anchor city (Da Nang, Hue, Hanoi, Saigon; ground days each way from
 * fares.anchors): in at one anchor, out at any. Ranked by total price, nothing else.
 *
 * The flights in Asia don't depend on the long legs, so for each arrival city X and departure day a
 * forward DP over (day, city, Hoi An done?, open return?) finds the cheapest plan to every (Y, day);
 * each long-leg fare then just adds its price on top. An Asia return A⇄B opens an obligation: be in
 * B on its return day and fly B → A (already paid), staying in B (or Hoi An) until then; closed
 * before flying home.
 *
 * Day 0 is the departure from home; the Pacific crossing lands on day 1 (date line). Hops land the
 * day they leave. A flight on the day the previous ticket lands is a same-day connection: allowed
 * (≥ 4 h, SCOPE) but the price graph has no times, so the trip is marked `sameDay` to verify.
 */

import { samePrice } from './price.js';
import { CITIES, inVietnam, isPacific, landsAfter } from './cities.js';

const MIN_DAYS = 14;
const MAX_DAYS = 21;
const HOI_AN_NIGHTS = 5;
// The board's trip-length filter: two-day bands, 14–15 … 20–21, named by their first day; each
// gets its cheapest trips per cell (buildTrips keep), so a band's cell is its own trip.
const bandOf = (days) => MIN_DAYS + 2 * Math.floor((days - MIN_DAYS) / 2);
const STOP_NIGHTS = 3; // at a Pacific stop, each way (0: a connection on separate tickets)
// A Pacific trip within this share of the cheapest so far for its cell (before shape penalties)
// is built; dearer ones would only fill the cell's fallbacks, at many times the work.
const STOP_SLACK = 0.1;
// Fallbacks per cell, for when the detail pass finds a connection no listed flight makes.
const FALLBACKS = 4;
// Throw-in plans per (end city, day) besides the cheapest (hopPlans): the board's rows by cities
// slept in each get a trip, not only the ones the cheapest plans happen to pass.
const THROUGH = 4;
const PER_CITY = 3; // throughs: each city's cheapest ways kept besides (hopPlans)
const HOLD = 3; // and for this many days after they land

/**
 * How a trip ranks, lower first: its price plus its shape penalties (pen: nights before Hoi An and
 * the hub at both ends, hopPlans; conn: long connections on a ticket, details.js), all
 * together at most the "same price" tolerance (price.js): a pick never costs more than that over
 * the cheapest it beat.
 */
const scoreOf = (t, reentry = true) => (t ? t.total + Math.min(samePrice(t) * t.total, (t.pen ?? 0) + (t.conn ?? 0) + (reentry && t.reentry ? REENTRY : 0)) : Infinity);
// Day arithmetic on ISO dates, memoized: the planner asks the same few hundred dates millions of times.
const dayCache = new Map(); // iso → { n: day number, plus: Map(offset → iso) }
const dayOf = (iso) => {
  let d = dayCache.get(iso);
  if (!d) dayCache.set(iso, (d = { n: Date.parse(`${iso}T00:00:00Z`) / 864e5, plus: new Map() }));
  return d;
};
const addDays = (iso, n) => {
  const d = dayOf(iso);
  let r = d.plus.get(n);
  if (r === undefined) d.plus.set(n, (r = new Date((d.n + n) * 864e5).toISOString().slice(0, 10)));
  return r;
};

// Trip-shape preferences (SCOPE), in dollars added to a plan's score (never its price), so they
// only decide between plans at about the same price (scoreOf caps them at the tolerance):
const PRE_NIGHT = 4; // a night away from Hoi An before it: time elsewhere goes after Hoi An
const BOTH_ENDS = 30; // 2+ nights in the arrival city both before and after Hoi An
const ONE_NIGHT = 25; // flying on after a single night (a ~14 h overnight): 0 nights or 2+ suit better
// Into Vietnam a second time (visas): the whole tolerance, so it only wins clearly cheaper. Scored
// on finished trips only (trip.reentry), not inside the planner nor in a cell's shortlist (keep):
// a trip that one ticket makes far cheaper (build-trips multiSaving) still gets its chance.
const REENTRY = 10000;

/**
 * Best plans within Asia from arrival city `x`, landing day 1 after departure `d0`: the cheapest,
 * or with `prefs` the best by price plus the trip-shape penalties (PRE_NIGHT, BOTH_ENDS,
 * ONE_NIGHT; shapePen scores the same). Returns plans(y, t): the best ways to be in city y on day
 * t, ready to fly home, Hoi An done, no return open and a night in each of `need` (the via filter's
 * cities; staysOf's sense: a night there, or either end of the Hoi An stay); one with a night in x
 * first and one without (different trips, kept both for the builder's choice); without prefs, also
 * up to THROUGH more by way of other cities (throughs: the board's throw-in rows);
 * [{ cost, hops: [{ kind: 'ow'|'rt'|'back'|'stay', from, to, date, ret?, price }] }]
 * ('back' is a nested return's second flight, paid with its 'rt'; 'stay' marks the Hoi An stay).
 */
function hopPlans(x, d0, fares, need = [], prefs = false) {
  // Searched on the first ask: a (city, day) whose long leg has no way home priced never asks.
  let plans = null;
  return (y, t) => (plans ??= searchPlans(x, d0, fares, need, prefs))(y, t);
}

function searchPlans(x, d0, fares, need, prefs) {
  const { anchors = { DAD: 0 } } = fares;
  const { hopsFrom, returnsFrom } = indexOf(fares);
  const bit = (c) => (need.includes(c) ? 1 << need.indexOf(c) : 0);
  const all = (1 << need.length) - 1;
  // best[t] maps a state's key (keyOf: a number from city, done, open, seen, xs) → { city, done, open, seen, xs, cost, score, prev: { t, key }, hop }
  // open: an open return (openOf: fly B → A on that day, already paid) or NONE; seen: bits of `need` stayed in;
  // xs: nights in x before Hoi An, 0, 1 or 2 (2+); once 2, nights there after it: 3 after one, and
  // back to 1 with BOTH_ENDS paid after two. run: nights here since landing, 0, 1 or 2 (2+; the
  // Hoi An stay counts as 2). Without prefs, xs is only 0 or 1 and run stays 0.
  const best = Array.from({ length: MAX_DAYS + 1 }, () => new Map());
  // An open return, interned: { id (for the keys), b, a, due }: fly b → a on day due; NONE: none.
  const NONE = { id: 0, due: Infinity };
  const opens = new Map();
  const openOf = (b, a, due) => {
    const k = (cityId.get(b) * nc + cityId.get(a)) * 32 + due; // due <= MAX_DAYS < 32
    let o = opens.get(k);
    if (!o) opens.set(k, (o = { id: opens.size + 1, b, a, due }));
    return o;
  };
  const cityId = new Map(fares.cities.map((c, i) => [c, i]));
  const nc = fares.cities.length;
  const keyF = (open, city, done, xs, run, seen) => (((((open.id * nc + cityId.get(city)) * 2 + done) * 4 + xs) * 3 + run) * (all + 1)) + seen;
  const keyOf = (s, seen = s.seen) => keyF(s.open, s.city, s.done, s.xs, s.run, seen);
  let today = 0, fresh = null; // states improved on the day being flown, to fly on from again
  // n nights in `city` from a state (the stay-a-night step below, without the state): the xs, run and
  // score it ends with, in wx, wr, ws.
  let wx = 0, wr = 0, ws = 0;
  const nights = (city, done, xs, run, score, n) => {
    for (let i = 0; i < n; i++) {
      if (!prefs) { if (!done && city === x) xs = 1; continue; }
      if (!done) { score += PRE_NIGHT; if (city === x) xs = Math.min(xs + 1, 2); }
      else if (city === x && xs >= 2) {
        if (xs === 2) xs = 3;
        else { xs = 1; score += BOTH_ENDS; }
      }
      run = Math.min(run + 1, 2);
    }
    wx = xs; wr = run; ws = score;
  };
  // A state is only built (and its prev and hop) once nothing already there beats it: most moves
  // are refused, and each used to allocate all three first (GC was 19% of the planning). The fields
  // come as arguments; hop: kind 0 none (a night), 1 'ow', 2 'rt', 3 'back', 4 'stay' (hx: its late
  // or need). Returns the state's key when it is put, -1 when refused.
  const put = (t, city, done, open, seen, xs, run, cost, score, pt, pk, kind, hfrom, hto, hdate, hret, hprice, hx) => {
    if (t > MAX_DAYS || t > open.due) return -1;
    const key = keyF(open, city, done, xs, run, seen);
    const at = best[t];
    // Not if a state that has seen as much or more scores as well, or the same state 2+ nights in
    // (it never owes ONE_NIGHT; a key's run part is run * (all + 1)).
    if (at.get(key)?.score <= score) return -1;
    if (run < 2 && (done || prefs) && at.get(key + (2 - run) * (all + 1))?.score <= score) return -1;
    for (let m = (seen + 1) | seen; m <= all; m = (m + 1) | seen) if (at.get(keyF(open, city, done, xs, run, m))?.score <= score) return -1;
    let hop = null;
    if (kind === 1) hop = hx ? { kind: 'ow', from: hfrom, to: hto, date: hdate, price: hprice, late: hx } : { kind: 'ow', from: hfrom, to: hto, date: hdate, price: hprice };
    else if (kind === 2) hop = { kind: 'rt', from: hfrom, to: hto, date: hdate, ret: hret, price: hprice };
    else if (kind === 3) hop = { kind: 'back', from: hfrom, to: hto, date: hdate, price: 0 };
    else if (kind === 4) hop = { kind: 'stay', from: hfrom, to: hto, need: hx };
    at.set(key, { city, done, open, seen, xs, run, cost, score, prev: pt < 0 ? null : { t: pt, key: pk }, hop });
    if (t === today) fresh.add(key);
    return key;
  };
  // Landing at a Vietnam anchor also offers the Hoi An stay: overland there, the nights, overland
  // to any anchor (open jaw); done on the day that leaves.
  const land = (t, city, done, open, seen, xs, run, cost, score, pt, pk, kind, hfrom, hto, hdate, hret, hprice, hx) => {
    put(t, city, done, open, seen, xs, run, cost, score, pt, pk, kind, hfrom, hto, hdate, hret, hprice, hx);
    if (!done && city in anchors && best[t]?.get(keyF(open, city, done, xs, run, seen))?.score === score) { // t past MAX_DAYS: put refused it
      const key = keyF(open, city, done, xs, run, seen);
      for (const [w, g] of Object.entries(anchors)) {
        if (open !== NONE && w !== open.b) continue; // an open return is flown back from its far end only: elsewhere the state waits for nothing
        const days = anchors[city] + HOI_AN_NIGHTS + g; // from landing at `city` to flying out of `w`
        put(t + days, w, 1, open, seen | bit(city) | bit(w), xs, 2, cost, score, t, key, 4, city, w, null, null, 0, days);
      }
    }
  };
  land(arrival(x, d0, fares), x, 0, NONE, 0, 0, 0, 0, 0, -1, 0, 0);

  for (let t = 1; t <= MAX_DAYS; t++) {
    if (t > 1) { // stay a night
      for (const [key, s] of best[t - 1]) {
        const seen = s.seen | bit(s.city);
        if (!prefs) {
          put(t, s.city, s.done, s.open, seen, !s.done && s.city === x ? 1 : s.xs, s.run, s.cost, s.score, t - 1, key, 0);
          continue;
        }
        let xs = s.xs, score = s.score;
        if (!s.done) { score += PRE_NIGHT; if (s.city === x) xs = Math.min(s.xs + 1, 2); }
        else if (s.city === x && s.xs >= 2) {
          if (s.xs === 2) xs = 3;
          else { xs = 1; score += BOTH_ENDS; }
        }
        put(t, s.city, s.done, s.open, seen, xs, Math.min(s.run + 1, 2), s.cost, score, t - 1, key, 0);
      }
    }
    const date = addDays(d0, t);
    // Flights on this day, chained same-day from each state that improved (prices > 0 but a
    // nested return's second flight, which only closes an open return, so this ends).
    today = t;
    for (let todo = [...best[t].keys()]; todo.length;) {
      fresh = new Set();
      for (const key of todo) {
        const s = best[t].get(key);
        const owe = s.run === 1 ? ONE_NIGHT : 0;
        if (s.open !== NONE) {
          const { b, a, due } = s.open;
          if (s.city === b && due === t) {
            land(t, a, s.done, NONE, s.seen, s.xs, 0, s.cost, s.score + owe, t, key, 3, b, a, date, null, 0, 0);
          }
          // Until it flies back, stay at its far end (or the Hoi An stay, land): flying on from an
          // open return made every one its own search (75x slower) and never found a cheaper plan.
          continue;
        }
        for (const [to, price, late] of hopsFrom(s.city, date)) {
          // Lands the next day when every listed flight does (overnight): the night is on the way.
          land(t + late, to, s.done, s.open, s.seen, s.xs, 0, s.cost + price, s.score + price + owe, t, key, 1, s.city, to, date, null, price, late);
        }
        for (const [to, ret, price, days] of returnsFrom(s.city, date)) {
          const due = t + days;
          if (due > MAX_DAYS) continue;
          // A round trip that ends where it began on its return day is refused there (put) when
          // staying put (the same nights, from this state) scores strictly less in the same state
          // or the 2+ nights one: it would only fill the tables for days. Not when it lands in
          // Vietnam before the Hoi An stay (land), nor with cities to see (need).
          if (!need.length && price > 0 && !(!s.done && to in anchors)) {
            nights(to, s.done, s.xs, 0, s.score + price + owe, days);
            const [kxs, kscore] = [wx, ws + (wr === 1 ? ONE_NIGHT : 0)];
            nights(s.city, s.done, s.xs, s.run, s.score, days);
            if (wx === kxs && (wr === 0 || wr === 2) && ws < kscore) continue;
          }
          land(t, to, s.done, openOf(to, s.city, due), s.seen, s.xs, 0, s.cost + price, s.score + price + owe, t, key, 2, s.city, to, date, ret, price, 0);
        }
      }
      todo = [...fresh];
    }
  }

  // The flight home leaves the last city too: after one night there, ONE_NIGHT.
  const endOf = (y, t, xs) => [0, 1, 2].map((run) => best[t]?.get(keyOf({ city: y, done: 1, open: NONE, seen: all, xs, run })))
    .filter(Boolean).map((e) => ({ e, score: e.score + (e.run === 1 ? ONE_NIGHT : 0) })).reduce(better, null);
  const better = (a, b) => (!a || (b && b.score < a.score) ? b : a);
  const hopsOf = (end) => {
    const hops = [];
    for (let s = end; s.prev; s = best[s.prev.t].get(s.prev.key)) if (s.hop) hops.push(s.hop);
    return hops.reverse();
  };
  // Throw-ins (the board's rows by cities slept in, setOf): the cheapest way through each city c,
  // Hoi An done and 2+ nights in c, then one hop to y (any nights there). Built on first ask:
  // through.get(y)[t] → [{ cost, c, end, hop }], the THROUGH cheapest, each c once.
  let through = null;
  const throughs = () => {
    through = new Map();
    const doneAt = new Map(); // c → [day → cheapest state there, Hoi An done, nothing open]
    for (let t = 1; t <= MAX_DAYS; t++) {
      for (const s of best[t].values()) {
        if (!s.done || s.open !== NONE || (s.seen | bit(s.city)) !== all || anchors[s.city] === 0) continue;
        const at = doneAt.get(s.city) ?? doneAt.set(s.city, []).get(s.city);
        if (!(at[t]?.score <= s.score)) at[t] = s;
      }
    }
    for (const [c, at] of doneAt) {
      const runs = new Map(); // y → [day → cheapest via c landing by then]
      for (let t2 = 3; t2 <= MAX_DAYS; t2++) {
        const s = at[t2 - 2];
        if (!s) continue;
        const date = addDays(d0, t2);
        for (const [y, price] of hopsFrom(c, date)) {
          const days = runs.get(y) ?? runs.set(y, []).get(y);
          if (!(days[t2]?.cost <= s.cost + price)) days[t2] = { cost: s.cost + price, score: s.score + price, c, end: s, hop: { kind: 'ow', from: c, to: y, date, price } };
        }
      }
      for (const [y, days] of runs) {
        const list = through.get(y) ?? through.set(y, Array.from({ length: MAX_DAYS + 1 }, () => [])).get(y);
        let held = null; // stay on in y: the cheapest landed by day t
        for (let t = 3; t <= MAX_DAYS; t++) {
          if (days[t] && !(held?.cost <= days[t].cost)) held = days[t];
          if (held) list[t].push(held);
        }
      }
    }
    // Each (y, t): the THROUGH cheapest, and each c's PER_CITY cheapest ways into y, held on
    // HOLD days after landing, wherever they rank: a city never among the cheapest still gets a row.
    for (const list of through.values()) {
      const ways = new Map(); // c → Map(way → the day it lands)
      list.forEach((l, t) => l.forEach((p) => {
        const w = ways.get(p.c) ?? ways.set(p.c, new Map()).get(p.c);
        if (!w.has(p)) w.set(p, t);
      }));
      const extra = new Map([...ways.values()].flatMap((w) => [...w].sort(([a], [b]) => a.cost - b.cost).slice(0, PER_CITY)));
      list.forEach((l, t) => {
        l.sort((a, b) => a.cost - b.cost);
        l.splice(THROUGH, Infinity, ...l.slice(THROUGH).filter((p) => t - extra.get(p) <= HOLD));
      });
    }
  };
  return (y, t) => {
    const plans = [endOf(y, t, 0), [1, 2, 3].map((xs) => endOf(y, t, xs)).reduce(better, null)].filter(Boolean)
      .map(({ e: end }) => ({ cost: end.cost, hops: hopsOf(end) }));
    if (prefs) return plans;
    if (!through) throughs();
    return [...plans, ...(through.get(y)?.[t] ?? []).filter((p) => p.c !== x).map((p) => ({ cost: p.cost, hops: [...hopsOf(p.end), p.hop] }))];
  };
}

/**
 * The day (after departure d0, landing day 1 at the earliest) the long flight out lands in x: day 2
 * when every listed flight from every home lands two days on (long connections through the US).
 */
function arrival(x, d0, fares) {
  return 1 + Math.max(0, Math.min(...fares.homes.map((h) => (fares.lands?.(h, x, d0) ?? 1) - 1)));
}

/**
 * A plan's trip-shape penalty (hopPlans with prefs scores the same): PRE_NIGHT per night before
 * Hoi An, ONE_NIGHT per stay of exactly one night (the Hoi An stay and its exit city aside; the
 * last stay too, before the flight home on day t), BOTH_ENDS for 2+ nights in x both before and
 * after Hoi An. x: the arrival city (landed day 1).
 */
function shapePen(x, d0, hops, t) {
  const day = (iso) => dayOf(iso).n - dayOf(d0).n;
  let at = { city: x, since: 1, done: 0, exit: false }, pen = 0, xBefore = 0, xAfter = 0;
  const leave = (until) => {
    const n = until - at.since;
    if (!at.done) { pen += PRE_NIGHT * n; if (at.city === x) xBefore += n; } else if (at.city === x) xAfter += n;
    if (n === 1 && !at.exit) pen += ONE_NIGHT;
  };
  for (const h of hops) {
    if (h.kind === 'stay') { at = { city: h.to, since: at.since + h.need, done: 1, exit: true }; continue; }
    leave(day(h.date));
    at = { city: h.to, since: day(h.date), done: at.done, exit: false };
  }
  leave(t);
  return pen + (xBefore >= 2 && xAfter >= 2 ? BOTH_ENDS : 0);
}

/** True when a plan flies into Vietnam a second time (REENTRY). x: the arrival city. */
function reentersVietnam(x, hops) {
  let vn = inVietnam(x), entries = +vn;
  for (const h of hops) {
    if (h.kind === 'stay') continue;
    if (inVietnam(h.to) && !vn) entries++;
    vn = inVietnam(h.to);
  }
  return entries > 1;
}

/**
 * The plan's Hoi An stay moved to the nearest anchor with the days for it (Da Nang's nights over
 * Saigon's), when it's in and out of one city; the flights and price stay, only where the nights
 * go changes. x: the arrival city (landed day `start`), t: the day home.
 */
function nearestStay(x, d0, hops, t, anchors = { DAD: 0 }, start = 1) {
  const k = hops.findIndex((h) => h.kind === 'stay');
  if (k < 0 || hops[k].from !== hops[k].to || !anchors[hops[k].from]) return hops;
  const day = (iso) => dayOf(iso).n - dayOf(d0).n;
  const flights = hops.filter((h) => h.kind !== 'stay');
  let best = null, g = anchors[hops[k].from]; // the nearest so far: ground days each way
  for (let i = 0; i <= flights.length; i++) {
    const c = i ? flights[i - 1].to : x;
    if (!(anchors[c] < g)) continue;
    const need = 2 * anchors[c] + HOI_AN_NIGHTS;
    if ((i < flights.length ? day(flights[i].date) : t) - (i ? day(flights[i - 1].date) + (flights[i - 1].late ?? 0) : start) >= need) { best = { i, c, need }; g = anchors[c]; }
  }
  if (!best) return hops;
  return [...flights.slice(0, best.i), { kind: 'stay', from: best.c, to: best.c, need: best.need }, ...flights.slice(best.i)];
}

/**
 * fares' hops and Asia returns by origin and day: hopsFrom(city, date) → [[to, price]],
 * returnsFrom(city, date) → [[to, ret, price]]. Built once per fares object, on first use.
 */
const INDEX = new WeakMap();
function indexOf(fares) {
  if (INDEX.has(fares)) return INDEX.get(fares);
  const hops = new Map(), rts = new Map();
  // By city, then date (no key string built per ask: the planner asks millions of times).
  const memo = (m, from, date, make) => {
    let byDate = m.get(from);
    if (!byDate) m.set(from, (byDate = new Map()));
    let v = byDate.get(date);
    if (v === undefined) byDate.set(date, (v = make()));
    return v;
  };
  const { cities, hop } = fares;
  const asiaRT = fares.asiaRT ?? (() => []);
  const index = {
    // [[to, price, late]]: late, the days on that every listed flight lands (overnight), 0 or more
    hopsFrom: (from, date) => memo(hops, from, date, () => cities.flatMap((to) => {
      const p = to === from ? null : hop(from, to, date);
      return p == null ? [] : [[to, p, Math.max(0, fares.lands?.(from, to, date) ?? 0)]];
    })),
    // [[to, ret, price, days]]: days, the trip's length from the day it leaves to `ret`
    returnsFrom: (from, date) => memo(rts, from, date, () => cities.flatMap((to) => (to === from ? [] : asiaRT(from, to, date).map((r) => [to, r.ret, r.price, dayOf(r.ret).n - dayOf(date).n])))),
  };
  INDEX.set(fares, index);
  return index;
}

/** True when any flight leaves on the day the previous ticket lands (times to verify). */
function hasSameDay(d0, hops, backDate) {
  let landed = addDays(d0, 1);
  for (const h of hops.filter((x) => x.kind !== 'stay')) {
    if (h.date === landed) return true;
    landed = h.date;
  }
  return backDate === landed;
}

/**
 * True when no flight leaves on the day the previous one lands, counting the long haul as landing
 * day 1 at the earliest (cheap routings often land day 2): connects whatever the times are, nearly.
 */
function isSafe(d0, hops, backDate) {
  let landed = addDays(d0, 1);
  for (const h of hops.filter((x) => x.kind !== 'stay')) {
    if (h.date <= landed) return false;
    landed = h.date;
  }
  return backDate > landed;
}

/**
 * A trip's tickets and flying order from its long legs and Asia plan, and where the Hoi An stay
 * falls: stay = { after: the order index of the flight landing before it, need: days from that
 * landing to the next flight } (details.js checks it against real times): `first` (a long round trip
 * or one-way), the plan's hops (a nested return's 'back' is the second flight of its 'rt'), and
 * `last` (the one-way home, or null when `first` is a round trip); either can be a list (the long
 * leg broken up at a Pacific stop; a round trip to the stop flies its way back last).
 */
function ticketsOf(first, hops, last) {
  if (!Array.isArray(first)) first = [first];
  if (!Array.isArray(last)) last = last == null ? [] : [last];
  const { tickets, layouts } = hopTickets(hops);
  // The flying order and stay depend only on the plan and how many long tickets surround it: built
  // once, shared by every trip on this plan (none of them changes it; cells copy what they change).
  const shape = (first.length * 16 + last.length) * 2 + (first[0].kind === 'rt' ? 1 : 0); // the kind: 'rt' or 'ow' only
  if (!layouts.has(shape)) {
    const order = first.map((_, i) => [i, 'out']);
    const open = [];
    let stay = null, n = first.length;
    for (const h of hops) {
      if (h.kind === 'stay') { stay = { after: order.length - 1, need: h.need }; continue; }
      if (h.kind === 'back') { order.push([open.pop(), 'back']); continue; }
      order.push([n, 'out']);
      if (h.kind === 'rt') open.push(n);
      n++;
    }
    for (let i = 0; i < last.length; i++) order.push([n + i, 'out']);
    if (first[0].kind === 'rt') order.push([0, 'back']);
    layouts.set(shape, interned(`${JSON.stringify(order)}${JSON.stringify(stay)}`, () => ({ order, stay })));
  }
  return { tickets: [...first, ...tickets, ...last], ...layouts.get(shape) };
}

// A plan's hops as tickets, made once per plan (its hops array) and shared by its trips; equal
// tickets and layouts are one object for the whole build (interned: plans on other days fly the
// same hops).
const hopCache = new WeakMap();
let internTable = null; // buildTrips' own, for its run
const interned = (key, make) => {
  if (!internTable) return make();
  if (!internTable.has(key)) internTable.set(key, make());
  return internTable.get(key);
};
function hopTickets(hops) {
  let c = hopCache.get(hops);
  if (!c) {
    c = { tickets: hops.filter((h) => h.kind !== 'stay' && h.kind !== 'back').map(({ kind, late: _late, ...rest }) => {
      const t = { kind, ...rest, cabin: 'Y' };
      return interned(JSON.stringify(t), () => t);
    }), layouts: new Map() };
    hopCache.set(hops, c);
  }
  return c;
}

/**
 * Where a trip actually stays: cities with at least a night between landing and the next flight
 * (a long haul lands the day after it leaves). A city only changed planes in doesn't count, so it
 * isn't in the via filter. stays: in first-stayed order; nights: city → nights there (flown in and
 * out of the same city; the Hoi An stay's overland ends aren't split); x, y: where the long flight
 * out lands and the long flight home leaves (the crossing), in Asia (a Pacific stop is in stays,
 * nights or not).
 */
function staysOf(trip, homes) {
  // One pass, no object per flight (a trip is built and mostly refused: this ran per offer).
  const stays = [];
  const nights = {};
  let pacific = null; // the Pacific stops flown to, after the stays
  let x = null, y = null, firstTo, prevTo, prevLand, lastFrom;
  const order = trip.order;
  for (let k = 0; k < order.length; k++) {
    const i = order[k][0], dir = order[k][1];
    const t = trip.tickets[i];
    let from, to, date;
    if (dir === 'back') { from = t.to; to = t.from; date = t.ret; } else {
      const f = dir.startsWith('leg') ? t.legs[Number(dir.slice(3))] : t;
      from = f.from; to = f.to; date = f.date;
    }
    const leave = dayOf(date).n;
    if (k) {
      const n = leave - prevLand;
      if (n >= 1) {
        if (!stays.includes(prevTo)) stays.push(prevTo);
        if (!stays.includes(from)) stays.push(from);
        if (prevTo === from) nights[from] = (nights[from] ?? 0) + n;
      }
    } else firstTo = to;
    if (isPacific(to)) (pacific ??= []).push(to);
    else if (x === null && !homes.includes(to)) x = to;
    if (!isPacific(from) && !homes.includes(from)) y = from;
    prevTo = to;
    prevLand = leave + landsAfter(from, to, homes);
    lastFrom = from;
  }
  // A Pacific stop counts even for a connection: the trip's point is breaking up the long haul.
  if (pacific) for (const c of pacific) if (!stays.includes(c)) stays.push(c);
  return { stays, nights, x: x ?? firstTo, y: y ?? lastFrom };
}

/**
 * A row's throw-ins: the cities besides the crossing (x, y) a trip spends 2+ nights in, leaving out
 * Vietnam (Hoi An is in every trip) unless the crossing is Vietnam too and there's nothing else;
 * Hoi An's own anchors never; a Pacific stop always (its own rows). Codes sorted, "+"-joined; ''
 * for none.
 */
function setOf({ nights, x, y, stays = [] }) {
  const kept = (vn) => Object.keys(nights).filter((c) => nights[c] >= 2 && c !== x && c !== y && !isPacific(c) && inVietnam(c) === vn && CITIES[c]?.vietnam !== 0);
  let set = kept(false);
  if (!set.length && inVietnam(x) && inVietnam(y)) set = kept(true);
  return [...set, ...stays.filter(isPacific)].sort().join('+');
}

/** A row's id, for links and the page: "BKK-DPS", "BKK-DPS+HAN+SIN" (in-out+throw-ins). */
const rowId = (r) => `${r.in}-${r.out}${r.set ? `+${r.set}` : ''}`;

/**
 * Every trip worth showing, as the cheapest per (home, class, crossing, throw-ins, departure month,
 * and for the dashboard (via '') trip-length band, bandOf):
 * in, out the crossing (staysOf x, y), set the throw-ins (setOf).
 *
 * fares: {
 *   homes, cities,                                  // e.g. ['YVR','YYJ'], ['DAD','ICN',…]
 *   anchors                            → { city: ground days to Hoi An } (Vietnam anchors)
 *   lands(from, to, date)              → days after leaving the earliest flight lands | null (unknown:
 *                                        a hop lands that day, a long flight the next)
 *   roundTrip(from, to, cabin, out)    → [{ ret, price }]   (any trip lengths Google priced)
 *   oneWay(from, to, cabin, date)      → price | null      (long legs, either direction)
 *   hop(from, to, date)                → price | null      (economy within Asia)
 *   asiaRT(from, to, date)             → [{ ret, price }]   (economy returns within Asia)
 *   departures                         → sorted ISO dates to try as day 0
 * }
 * Returns [{ home, cls: 'hybrid'|'economy', in, out, set, month, total, depart, ret, days, sameDay, safe, tickets, order, alts, fallbacks }],
 * tickets: [{ kind: 'rt'|'ow', from, to, date, ret?, cabin, price }]; order: the flights in flying
 * order as [ticket index, 'out'|'back'].
 * fallbacks being the next cheapest trips for the same cell plus the cheapest safe one (isSafe).
 * via: '' for the cell's cheapest overall; a city code for its cheapest that stays in that city
 * (in, out or a hop's destination), for the dashboard's via filter. alts is 0 for those.
 * where alts counts the trip's other date sets (depart, ret) in its month within SIMILAR of its
 * price. The array also carries `.dateSets`: "home|cls|in|out|set" → Map(month → Map(setKey → cheapest
 * total)), for counting across months (similarCount).
 *
 * opts.need: cities every trip must stay in (the page's multi-city via filter; then only via '');
 * opts.homes: a subset of fares.homes.
 */
function buildTrips(fares, { need = [], homes = fares.homes } = {}) {
  return finishTrips(planCities(fares, { need, homes }));
}

/**
 * buildTrips' planning for the trips arriving in `cities` only: { top, safe, dateSets }, every
 * key holding its arrival city, so parts for different cities never share a key and join by
 * union (finishTrips). The build plans its cities on several threads (scraper/src/trips/threads.js).
 */
function planCities(fares, { need = [], homes = fares.homes, cities = fares.cities } = {}) {
  internTable = new Map();
  try {
    return planParts(fares, { need, homes, cities });
  } finally {
    internTable = null;
  }
}

function planParts(fares, { need, homes, cities }) {
  const classes = [['hybrid', 'J'], ['economy', 'Y']];
  const top = new Map(); // key → cheapest FALLBACKS + 1 trips, cheapest first
  const safe = new Map(); // key → cheapest safe trip
  const dateSets = new Map();
  // Kept per cell (via ''), and again per cell and city the trip stays in (the via filter).
  // Most offers are refused by every list they could join (a full cell holds a better trip): the
  // strings every trip repeats (a month, dates, a row's cities) are shared only once one is kept.
  const worst = new Map(); // key → the score of a full list's last trip (no scoreOf per refusal)
  let shared = false; // this offer's strings shared already
  const share = (trip) => {
    const str = (v) => interned(`s${v}`, () => v);
    trip.set = str(trip.set);
    trip.month = str(trip.month);
    trip.depart = str(trip.depart);
    trip.ret = str(trip.ret);
    shared = true;
  };
  const offer = (trip) => {
    const st = staysOf(trip, fares.homes);
    trip.set = setOf(st);
    shared = false;
    const route = `${trip.home}|${trip.cls}|${trip.in}|${trip.out}|${trip.set}`;
    const score = scoreOf(trip, false);
    keep(trip, '', route, score);
    if (!(need.length || stopNeed.length)) for (const via of st.stays) keep(trip, via, route, score);
    if (!dateSets.has(route)) dateSets.set(route, new Map());
    const months = dateSets.get(route);
    if (!months.has(trip.month)) months.set(trip.month, new Map());
    const sets = months.get(trip.month), set = setKey(trip);
    if (!(sets.get(set) <= trip.total)) sets.set(set, trip.total);
  };
  const keep = (trip, via, route, score) => {
    // The dashboard's per band too (the length filter); a via list's is one per month.
    const key = `${route}|${trip.month}|${via ? '' : bandOf(trip.days)}|${via}`;
    let list = top.get(key);
    if (!list || list.length <= FALLBACKS || worst.get(key) > score) {
      if (!shared) share(trip);
      if (!list) top.set(key, list = []);
      const at = list.findIndex((t) => scoreOf(t, false) > score);
      list.splice(at < 0 ? list.length : at, 0, trip);
      if (list.length > FALLBACKS + 1) list.pop();
      if (list.length > FALLBACKS) worst.set(key, scoreOf(list.at(-1), false));
    }
    if (trip.safe && !(scoreOf(safe.get(key)) <= scoreOf(trip))) {
      if (!shared) share(trip);
      safe.set(key, trip);
    }
  };

  // Pacific stops (cities.js): x reached from one, and the way home through one, per class.
  const pacific = fares.pacific ?? [];
  const stopNeed = need.filter(isPacific);
  need = need.filter((c) => !isPacific(c));
  const cheapest = new Map(); // a Pacific trip's cell → the cheapest total yet (STOP_SLACK)
  const backs = new Map(); // "home|cabin|y|ret" → the ways home from y, the last flight on ret
  const backsOf = (home, cabin, y, ret) => {
    const k = `${home}|${cabin}|${y}|${ret}`;
    if (backs.has(k)) return backs.get(k);
    const list = [];
    const price = fares.oneWay(y, home, cabin, ret);
    if (price != null) list.push({ m: 0, price, date: ret, tickets: { kind: 'ow', from: y, to: home, date: ret, cabin, price } });
    for (const p of pacific) {
      const on = fares.oneWay(p, home, cabin, ret);
      if (on == null) continue;
      for (let m = 0; m <= STOP_NIGHTS; m++) {
        const date = addDays(ret, -m);
        const to = fares.oneWay(y, p, cabin, date);
        if (to != null) list.push({ m, stop: p, price: to + on, date, tickets: [{ kind: 'ow', from: y, to: p, date, cabin, price: to }, { kind: 'ow', from: p, to: home, date: ret, cabin, price: on }] });
      }
    }
    backs.set(k, list);
    return list;
  };
  // Day 0 of the plans in Asia: the departure from home, or with a stop on the way out up to
  // STOP_NIGHTS days after it.
  const last = fares.departures.at(-1);
  const bases = last ? [...fares.departures, ...Array.from({ length: pacific.length ? STOP_NIGHTS : 0 }, (_, i) => addDays(last, i + 1))] : [];
  // The flight on from a Pacific stop that lands in x on day 1.
  const onFrom = (p, x, cabin, d0) => {
    const date = addDays(d0, 1 - CITIES[p].land[1]);
    const price = fares.oneWay(p, x, cabin, date);
    return price == null ? null : { date, price };
  };

  let planned = 0;
  for (const d0 of bases) {
    for (const x of cities) {
      // Only cities a long leg flies to that day.
      if (!homes.some((h) => ['J', 'Y'].some((c) => fares.oneWay(h, x, c, d0) != null || fares.roundTrip(h, x, c, d0).length))
        && !pacific.some((p) => ['J', 'Y'].some((c) => onFrom(p, x, c, d0)))) continue;
      // The cheapest plans and the preferred ones: every row keeps the cheapest it has, and a
      // preferred plan at about the same price can beat it (scoreOf).
      // A planning thread collects now and then (threads-worker.js sets this): the DP's tables are
      // garbage after each (city, day), and left to V8 each thread grew to 1.6 GB (RSS ~7 GB on 4).
      if ((++planned & 7) === 0) globalThis.collectGarbage?.();
      const [cheap, pref] = [false, true].map((prefs) => hopPlans(x, d0, fares, need, prefs));
      const plans = new Map(); // "y|t" → the plans, each once (asked again per home and class)
      const plan = (y, t) => {
        const k = `${y}|${t}`;
        if (!plans.has(k)) {
          const sigs = new Set();
          plans.set(k, [...cheap(y, t), ...pref(y, t)].map((p) => ({ ...p, hops: nearestStay(x, d0, p.hops, t, fares.anchors, arrival(x, d0, fares)) })).filter((p) => {
            const sig = p.hops.map((h) => `${h.kind}${h.from}${h.to}${h.date ?? ''}${h.ret ?? ''}`).join();
            if (sigs.has(sig)) return false;
            sigs.add(sig);
            p.pen = shapePen(x, d0, p.hops, t);
            p.reentry = reentersVietnam(x, p.hops);
            return true;
          }));
        }
        return plans.get(k);
      };
      for (const home of homes) {
        for (const [cls, cabin] of classes) {
          const base = { home, cls, in: x };
          // Round trip: home on the same ticket, so in = out.
          if (!stopNeed.length) {
            for (const { ret, price } of fares.roundTrip(home, x, cabin, d0)) {
              const days = dayOf(ret).n - dayOf(d0).n;
              if (days < MIN_DAYS || days > MAX_DAYS) continue;
              const rt = { kind: 'rt', from: home, to: x, date: d0, ret, cabin, price }; // one ticket, every plan's trips
              for (const p of plan(x, days)) offer({
                ...base, month: d0.slice(0, 7), depart: d0, out: x, total: price + p.cost, pen: p.pen, reentry: p.reentry, ret, days, sameDay: hasSameDay(d0, p.hops, ret), safe: isSafe(d0, p.hops, ret),
                ...ticketsOf(rt, p.hops, null),
              });
            }
          }
          // One-ways: in and out may differ; out leaves home on d0, or n nights before it by a Pacific stop.
          const outs = [];
          const direct = fares.oneWay(home, x, cabin, d0);
          if (direct != null) outs.push({ n: 0, price: direct, depart: d0, tickets: { kind: 'ow', from: home, to: x, date: d0, cabin, price: direct } });
          for (const p of pacific) {
            const on = onFrom(p, x, cabin, d0);
            if (!on) continue;
            for (let n = 0; n <= STOP_NIGHTS; n++) {
              const depart = addDays(d0, -n);
              const to = fares.oneWay(home, p, cabin, depart);
              if (to != null) outs.push({ n, stop: p, price: to + on.price, depart, tickets: [{ kind: 'ow', from: home, to: p, date: depart, cabin, price: to }, { kind: 'ow', from: p, to: x, date: on.date, cabin, price: on.price }] });
            }
          }
          // A round trip home ⇄ Pacific stop holding the whole trip: out through the stop to x, back
          // through the same stop (m nights there) on its return.
          for (const p of pacific) {
            const on = onFrom(p, x, cabin, d0);
            if (!on) continue;
            for (let n = 0; n <= STOP_NIGHTS; n++) {
              const depart = addDays(d0, -n);
              for (const { ret, price } of fares.roundTrip(home, p, cabin, depart)) {
                const days = dayOf(ret).n - dayOf(depart).n;
                if (days < MIN_DAYS || days > MAX_DAYS || !stopNeed.every((c) => c === p)) continue;
                const rt = [{ kind: 'rt', from: home, to: p, date: depart, ret, cabin, price }, { kind: 'ow', from: p, to: x, date: on.date, cabin, price: on.price }];
                for (const y of fares.cities) {
                  for (let m = 0; m <= STOP_NIGHTS; m++) {
                    const date = addDays(ret, -m);
                    const back = fares.oneWay(y, p, cabin, date);
                    if (back == null) continue;
                    const home1 = { kind: 'ow', from: y, to: p, date, cabin, price: back };
                    const tight = n === 0 || m === 0;
                    for (const pl of plan(y, days - n - m).slice(0, 2)) {
                      const total = price + on.price + pl.cost + back;
                      const cell = `${home}|${cls}|${x}|${y}|${p}|${depart.slice(0, 7)}`;
                      if (total > (cheapest.get(cell) ?? Infinity) * (1 + STOP_SLACK)) continue;
                      if (!(cheapest.get(cell) <= total)) cheapest.set(cell, total);
                      offer({
                        ...base, month: depart.slice(0, 7), depart, out: y, total, pen: pl.pen, reentry: pl.reentry, ret, days,
                        sameDay: tight || hasSameDay(d0, pl.hops, date), safe: !tight && isSafe(d0, pl.hops, date),
                        ...ticketsOf(rt, pl.hops, home1),
                      });
                    }
                  }
                }
              }
            }
          }
          for (const o of outs) {
            for (let days = MIN_DAYS; days <= MAX_DAYS; days++) {
              const ret = addDays(o.depart, days);
              for (const y of fares.cities) {
                for (const b of backsOf(home, cabin, y, ret)) {
                  const stops = [o.stop, b.stop].filter(Boolean);
                  if (!stopNeed.every((c) => stops.includes(c))) continue;
                  const t = days - o.n - b.m; // the day (from d0) the flight home leaves y
                  // A connection on separate tickets at the stop: same day, times to check.
                  const tight = (o.stop && o.n === 0) || (b.stop && b.m === 0);
                  const list = plan(y, t);
                  for (const p of stops.length ? list.slice(0, 2) : list) {
                    const total = o.price + p.cost + b.price;
                    if (stops.length) {
                      const cell = `${home}|${cls}|${x}|${y}|${stops.join()}|${o.depart.slice(0, 7)}`;
                      if (total > (cheapest.get(cell) ?? Infinity) * (1 + STOP_SLACK)) continue;
                      if (!(cheapest.get(cell) <= total)) cheapest.set(cell, total);
                    }
                    offer({
                      ...base, month: o.depart.slice(0, 7), depart: o.depart, out: y, total, pen: p.pen, reentry: p.reentry, ret, days,
                      sameDay: tight || hasSameDay(d0, p.hops, b.date), safe: !tight && isSafe(d0, p.hops, b.date),
                      ...ticketsOf(o.tickets, p.hops, b.tickets),
                    });
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  return { top, safe, dateSets };
}

/** The trips from planCities' parts (one, or several for disjoint cities, in order). */
function finishTrips(...parts) {
  // Joined by moving the entries (a part's maps are emptied as they go: no copy of every entry
  // beside the parts, which at 800k+ trips was a few GB at the peak).
  const join = (k) => {
    if (parts.length === 1) return parts[0][k];
    const all = new Map();
    for (const p of parts) { for (const [key, v] of p[k]) all.set(key, v); p[k].clear(); }
    return all;
  };
  const [top, safe, dateSets] = ['top', 'safe', 'dateSets'].map(join);
  // A trip can head several lists (its cell's and its cities'), so each entry is its own copy.
  const trips = [];
  for (const [key, list] of top) {
    const [first, ...rest] = list.toSorted((a, b) => scoreOf(a) - scoreOf(b)); // REENTRY now counted
    const s = safe.get(key);
    const via = key.slice(key.lastIndexOf('|') + 1);
    trips.push({ ...first, via, fallbacks: s && !rest.includes(s) && s !== first ? [...rest, s] : rest });
  }
  trips.sort((a, b) => scoreOf(a) - scoreOf(b));
  for (const t of trips) t.alts = t.via ? 0 : similarCount(dateSets, t, t.month);
  trips.dateSets = dateSets;
  return trips;
}

// A date set (depart, ret) as a number: the departure's day since 1970 × 64 + the trip's length.
const setKey = (t) => dayOf(t.depart).n * 64 + dayOf(t.ret).n - dayOf(t.depart).n;

/** Other date sets for trip's route and class (in `month`, or any) priced about the same (price.js). */
function similarCount(dateSets, trip, month = null) {
  const months = dateSets.get(`${trip.home}|${trip.cls}|${trip.in}|${trip.out}|${trip.set}`);
  if (!months) return 0;
  const own = setKey(trip), max = trip.total * (1 + samePrice(trip.cls));
  let n = 0;
  for (const sets of month ? [months.get(month) ?? []] : months.values()) {
    for (const [set, total] of sets) if (set !== own && total <= max) n++;
  }
  return n;
}

export { bandOf, buildTrips, planCities, finishTrips, similarCount, scoreOf, hopPlans, ticketsOf, staysOf, setOf, rowId, hasSameDay, isSafe, nearestStay, reentersVietnam, addDays, HOI_AN_NIGHTS };
