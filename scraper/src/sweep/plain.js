'use strict';
/* A price graph rebuilt from plain search pages (SWEEP_SOURCE=plain): one page per departure date,
 * its cheapest row the graph's price for that date (YVR-ICN Y, Sep 15 and Oct 1 2027: 1366 and 1258,
 * the graph's own, Dec 18 2026). From Dec 16 2026 Google refuses most GetCalendarGraph requests from
 * our browsers while plain pages still load. Pages inline results only INLINE_DAYS out, so a graph's
 * later dates aren't refreshed; a date whose page inlined no rows is left as it was (some routes
 * never inline: YVR⇄DAD), never recorded as unpriced.
 */
const { searchPlain } = require('../gflights/plain-thread');
const { INLINE_DAYS } = require('../gflights/flights');

const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Google refusing the IP rather than the search: a redirect (to /sorry) or 429.
const isRefusal = (e) => /^HTTP (302|429|403)/.test(e.message);

/** Departure dates a plain graph covers: the window's from `offset` days in, up to INLINE_DAYS out, every `stride` days. */
function plainDates(start, end, now, stride, offset = 0) {
  const last = [end, addDays(new Date(now).toISOString().slice(0, 10), INLINE_DAYS)].sort()[0];
  const out = [];
  for (let d = addDays(start, offset); d <= last; d = addDays(d, stride)) out.push(d);
  return out;
}

/**
 * Cells ({ out, ret, price }) for graph `q` ({ from, to, cabin, tripLen }; from/to an airport or a
 * list) over `dates`, `concurrency` pages at once. `stop()` true: no new pages. Returns { cells,
 * empty, errors, refused } (counts of pages with no rows, errors, refusals).
 */
async function plainGraph(q, dates, { concurrency, stop }) {
  const cells = [];
  const r = { cells, empty: 0, errors: 0, refused: 0, lastError: null };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, dates.length) }, async () => {
    while (next < dates.length && !stop()) {
      const out = dates[next++];
      const ret = q.tripLen == null ? null : addDays(out, q.tripLen);
      try {
        const rows = await searchPlain({ from: q.from, to: q.to, out, ret, cabin: q.cabin });
        if (!rows.length) { r.empty++; continue; }
        cells.push({ out, ret, price: Math.min(...rows.map((x) => x.price)) });
      } catch (e) {
        r.errors++;
        if (isRefusal(e)) r.refused++;
        r.lastError = e.message;
      }
    }
  }));
  cells.sort((a, b) => a.out.localeCompare(b.out));
  return r;
}

module.exports = { plainGraph, plainDates };
