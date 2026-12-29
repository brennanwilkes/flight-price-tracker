'use strict';
/* What a sweep scrapes (SCOPE, coverage): every price graph has a tier with a max age; a sweep does
 * the most overdue graphs first until its time budget runs out, so important routes stay fresh and
 * the long tail gets done when there's room.
 *
 * Graphs (one price-graph page each, every departure day in the window):
 *   long  — home ⇄ gateway, per cabin: a round trip per trip length, and one-ways both ways
 *   hops  — economy one-ways between Asia cities, only over the hop network (src/network). `vietnam`:
 *            only those touching a Vietnam anchor (false: only the others); `gateways`: only between
 *            gateways and anchors, no hop-only cities
 *   asiaRT — economy round trips between a Vietnam anchor city and each city it has flights with
 *            (either end as origin), per trip length: a return nested inside the long-haul trip;
 *            lengths by direction (fromVietnam / toVietnam, see below)
 *   pacific — one-ways per long cabin, home ⇄ each Pacific stop (cities.js) and the stop ⇄ each
 *            gateway it has flights with (the network): the long haul broken up (build.js); with
 *            lengthRange, round trips home ⇄ stop per trip length instead (the trip inside them)
 * state/graphs.json: { '<routeId>|<tripLen>': last successful scrape (ISO) }.
 * state/graph-fails.json: { '<routeId>|<tripLen>': { n, at } }, failures since the last success; a
 * graph that keeps failing (a route with nothing listed in the window shows no price graph) waits
 * its max age, doubling per failure up to a week, instead of taking the front of every sweep.
 */
const { citiesWith, countryOf, CITIES } = require('../../../frontend/app/cities.js');
const { routesOf } = require('../network');

const key = (g) => `${g.routeId}|${g.tripLen ?? 0}`;
// A tier's round-trip lengths: `lengths` as listed, or every day in `lengthRange`.
const lengthsOf = (t) => t.lengths ?? (t.lengthRange ? Array.from({ length: t.lengthRange[1] - t.lengthRange[0] + 1 }, (_, i) => t.lengthRange[0] + i) : []);

/** Every graph the config asks for: [{ routeId, from, to, cabin, tripLen, maxAgeHours, tier }]. */
function allGraphs(config, network) {
  const gateways = citiesWith('gateway');
  const core = new Set(config.core);
  const vietnam = Object.keys(CITIES).filter((c) => CITIES[c].vietnam != null);
  const out = [];
  for (const [tier, t] of config.tiers.entries()) {
    const add = (g) => out.push({ ...g, maxAgeHours: t.maxAgeHours, tier });
    if (t.kind === 'long') {
      const cities = gateways.filter((c) => (t.cities === 'core' ? core.has(c) : t.cities === 'other' ? !core.has(c) : true));
      for (const home of t.homes) {
        for (const city of cities) {
          // `cabins`: this tier's cabins only (YVR business every 2 h, its economy slower; Nov 17).
          for (const cabin of config.longCabins.filter((c) => !t.cabins || t.cabins.includes(c))) {
            for (const tripLen of lengthsOf(t)) add({ routeId: `${home}-${city}-${cabin}`, from: home, to: city, cabin, tripLen });
            if (t.oneWay) {
              add({ routeId: `${home}-${city}-${cabin}-OW`, from: home, to: city, cabin, tripLen: null });
              add({ routeId: `${city}-${home}-${cabin}-OW`, from: city, to: home, cabin, tripLen: null });
            }
          }
        }
      }
    } else if (t.kind === 'hops') {
      for (const pair of routesOf(network)) {
        const [a, b] = pair.split('-');
        const touchesVietnam = vietnam.includes(a) || vietnam.includes(b);
        if ((t.vietnam ?? touchesVietnam) !== touchesVietnam) continue;
        if (t.gateways && ![a, b].every((c) => gateways.includes(c) || vietnam.includes(c))) continue;
        add({ routeId: `${a}-${b}-Y-OW`, from: a, to: b, cabin: 'Y', tripLen: null });
      }
    } else if (t.kind === 'pacific' && t.lengthRange) { // round trips home ⇄ stop, the whole trip long
      for (const cabin of config.longCabins) for (const p of citiesWith('pacific')) for (const home of config.origins) {
        for (const tripLen of lengthsOf(t)) add({ routeId: `${home}-${p}-${cabin}`, from: home, to: p, cabin, tripLen });
      }
    } else if (t.kind === 'pacific') {
      const ow = (from, to, cabin) => add({ routeId: `${from}-${to}-${cabin}-OW`, from, to, cabin, tripLen: null });
      for (const cabin of config.longCabins) {
        for (const p of citiesWith('pacific')) for (const home of config.origins) { ow(home, p, cabin); ow(p, home, cabin); }
        for (const pair of routesOf(network, true)) { const [a, b] = pair.split('-'); ow(a, b, cabin); }
      }
    } else if (t.kind === 'asiaRT') {
      const routes = new Set(routesOf(network));
      for (const v of vietnam) {
        for (const p of citiesWith('gateway', 'hop')) {
          if (p === v || !routes.has(`${v}-${p}`) || !routes.has(`${p}-${v}`)) continue;
          for (const [a, b] of [[v, p], [p, v]]) {
            if (vietnam.includes(a) && vietnam.includes(b) && a > b) continue; // both anchors: one origin is enough
            // From Vietnam it fits beside the Hoi An stay (≤ 15 days); to Vietnam it holds it (≥ 5).
            const r = !vietnam.includes(a) ? t.toVietnam : !vietnam.includes(b) ? t.fromVietnam : [t.fromVietnam[0], t.toVietnam[1]];
            for (const tripLen of lengthsOf({ lengthRange: r })) add({ routeId: `${a}-${b}-Y`, from: a, to: b, cabin: 'Y', tripLen });
          }
        }
      }
    }
  }
  // A graph in two tiers keeps the stricter one.
  const byKey = new Map();
  for (const g of out) if (!byKey.has(key(g)) || byKey.get(key(g)).maxAgeHours > g.maxAgeHours) byKey.set(key(g), g);
  return [...byKey.values()];
}

/** Of `pairs` ([[a, b]]), those whose hop network entry the config's graphs can use, as a Set of 'A-B'. */
function networkPairs(config, pairs) {
  const all = { pairs: Object.fromEntries(pairs.map(([a, b]) => [`${a}-${b}`, {}])) };
  const used = new Set(allGraphs(config, all).map((g) => `${g.from}-${g.to}`));
  return new Set(Object.keys(all.pairs).filter((k) => used.has(k)));
}

const FAIL_WAIT_MAX_HOURS = 24 * 7;

/** Hours a graph with `fail` ({ n, at }) waits after its last failure. */
const failWait = (g, fail) => Math.min(FAIL_WAIT_MAX_HOURS, g.maxAgeHours * 2 ** (fail.n - 1));

/**
 * Graphs due this sweep, most overdue first (age / max age; never scraped counts as 1.5 so it
 * doesn't starve the hourly routes), then by tier. `only`: route prefixes (e.g. 'YVR-ICN').
 * A graph that failed last time is due once its wait is over, from 1 up as it goes on waiting. It stayed at 1
 * until Dec 28 2026: with more due than a sweep gets through, a single failure meant never tried again.
 * `focus`: gateway cities (an opened deal alert): every long-haul graph to or from them or their
 * country's other gateways, both homes and cabins, first (marked `focus`), due or not, unless it's
 * waiting out failures or was scraped within the hour.
 */
function planSweep(config, state, network, now, only = null, fails = {}, focus = [], sales = null) {
  const near = focusCities(focus);
  const due = [];
  for (const g of allGraphs(config, network)) {
    if (only && !only.some((o) => g.routeId.startsWith(`${o}-`))) continue;
    const last = state[key(g)];
    const fail = fails[key(g)];
    let overdue = last ? (now - Date.parse(last)) / (g.maxAgeHours * 3600e3) : 1.5;
    if (fail) {
      const waited = (now - Date.parse(fail.at)) / 3600e3 - failWait(g, fail);
      overdue = waited >= 0 ? Math.min(overdue, 1 + waited / g.maxAgeHours) : 0;
    }
    const hot = near.size && config.tiers[g.tier].kind === 'long' && (near.has(g.from) || near.has(g.to)) && overdue > 0 && !(last && now - Date.parse(last) < 3600e3);
    // With sales (sales.js): hours since scraped × √(CAD of sales + 50), so graphs are redone about
    // as often as √ of what their sales save; the tiers' max age still decides what is due.
    const rank = sales ? overdue * g.maxAgeHours * Math.sqrt((sales[key(g)] ?? 0) + 50) : overdue;
    if (hot) due.push({ g: { ...g, focus: true }, overdue: 100 + overdue, rank: Infinity });
    else if (only || overdue >= 1) due.push({ g, overdue, rank });
  }
  return due.sort((x, y) => (x.rank === y.rank ? y.overdue - x.overdue : y.rank - x.rank) || x.g.tier - y.g.tier).map((d) => d.g);
}

/** Focus cities with their country's other gateways. */
function focusCities(focus) {
  const out = new Set(focus ?? []);
  for (const c of focus ?? []) { const n = countryOf(c); if (n) for (const x of citiesWith('gateway')) if (countryOf(x) === n) out.add(x); }
  return out;
}

/**
 * Hours after which a graph's cells are too old to build trips from: twice its max age, at least
 * config.staleMinHours. That was 48 h until Google refused most graphs (Dec 16 2026 on): ~45 graphs an
 * hour of ~5,700 take 5+ days, so the cutoff emptied the board (1,000,000 trips planned → 1,300, Dec 20).
 * Prices only plan trips (a shown one costs what its flights were listed at); 10 days old they are off by
 * 1.1% at the median, 66-71% within 5% (Nov 30-Dec 15 history; 48 h: 86-92%).
 * A graph the config doesn't ask for is stale at any age (-Infinity), so a city or ticket type taken out
 * of the tiers leaves the board with the next build, not staleMinHours later.
 */
function staleAfterHours(config, network) {
  const m = new Map(allGraphs(config, network).map((g) => [key(g), g.maxAgeHours]));
  return (routeId, tripLen) => {
    const maxAge = m.get(`${routeId}|${tripLen ?? 0}`);
    return maxAge === undefined ? -Infinity : Math.max(config.staleMinHours, 2 * maxAge);
  };
}

module.exports = { allGraphs, networkPairs, planSweep, staleAfterHours, graphKey: key };
