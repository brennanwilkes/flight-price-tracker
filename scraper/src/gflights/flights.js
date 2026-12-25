'use strict';
/* Flight details for a priced ticket: which flights Google lists at that price.
 *
 * The price graph only gives a price per date. The search page (plain HTTP, no browser; page.js)
 * inlines its result rows, each with airline, flight numbers, aircraft, times and layovers. For a
 * ticket the caller picks the row whose price is closest to the graph's (trips/details.js).
 */
const { fetchPage, extractBlobs } = require('./page');

const hm = (t) => `${String(t?.[0] ?? 0).padStart(2, '0')}:${String(t?.[1] ?? 0).padStart(2, '0')}`;
const iso = (d) => d && `${d[0]}-${String(d[1]).padStart(2, '0')}-${String(d[2]).padStart(2, '0')}`;

/** Result rows of a search page: [{ price, min, airlines, legs: [...], stops: [{ at, min }] }]. */
function parseOptions(html) {
  const ds1 = extractBlobs(html)['ds:1'];
  return ds1 ? parseResults(ds1) : null;
}

/** Result rows from the page's inline ds:1 blob or a GetShoppingResults payload (same layout). */
function parseResults(ds1) {
  const rows = [...(ds1[2]?.[0] ?? []), ...(ds1[3]?.[0] ?? [])];
  return rows.map((row) => {
    const d = row[0];
    return {
      price: row[1]?.[0]?.at(-1) ?? null,
      min: d[9],
      airlines: d[1] ?? [],
      legs: (d[2] ?? []).map((l) => ({
        code: `${l[22]?.[0] ?? ''}${l[22]?.[1] ?? ''}`,
        airline: l[22]?.[3] ?? null,
        from: l[3], to: l[6],
        dep: hm(l[8]), arr: hm(l[10]),
        depDate: iso(l[20]), arrDate: iso(l[21]),
        min: l[11],
        plane: l[17] ?? null,
      })),
      stops: (d[13] ?? []).map((s) => ({ at: s[1], min: s[0] })),
    };
  }).filter((o) => o.price != null && o.legs.length);
}

// Search pages inline their results only this many days out; past it the page loads them in the
// browser (probed 2026-11-02: HAN-DAD rows to 300 days out, none at 302).
const INLINE_DAYS = 300;
// The flight checks' limit: by Dec 25 pages inlined rows to 328 days out (none at 330). The sweep's plain
// graphs stay at INLINE_DAYS: every date more slows the round of all of them.
const SEARCH_DAYS = 328;

const dedupe = (opts) => [...new Map(opts.map((o) => [`${o.price} ${o.legs.map((l) => `${l.code} ${l.depDate}`)}`, o])).values()];

/**
 * A search as the caches key it (JSON.stringify, so the field order counts): the flight checks
 * (trips/details.js) and the sweep's plain pages (sweep/plain.js) must build the same one.
 */
const searchQuery = ({ from, to, out, cabin, ret = null }) => (ret === null ? { from, to, out, cabin } : { from, to, out, cabin, ret });

/**
 * One search's result rows from the plain page: [] when the page inlined none. Google now and
 * then serves a page without its results blob: one retry.
 */
async function searchPlain(query, tries = 2) {
  const r = await fetchPage(query);
  const opts = r.status === 200 ? parseOptions(r.html) : null;
  if (opts) return opts;
  if (tries > 1) return searchPlain(query, tries - 1);
  throw new Error(r.status === 200 ? 'no results blob' : `HTTP ${r.status}`);
}

/**
 * One search's result rows. Some searches come back with none inlined although flights exist
 * (seen: YVR⇄DAD, HAN→DAD); the page then loads them through GetShoppingResults, so with
 * `browser` (browser.shoppingResults bound to a context: its payloads) an empty answer is asked
 * again in a real page.
 */
async function search(query, { browser = null, tries = 2 } = {}) {
  const opts = await searchPlain(query, tries);
  if (opts.length || !browser) return opts;
  return dedupe((await browser(query)).flatMap(parseResults));
}

module.exports = { parseOptions, parseResults, search, searchPlain, searchQuery, dedupe, INLINE_DAYS, SEARCH_DAYS };
