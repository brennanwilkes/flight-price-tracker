'use strict';
/* A price graph rebuilt from plain search pages (SWEEP_SOURCE=plain): one page per departure date,
 * its cheapest row the graph's price for that date (YVR-ICN Y, Sep 15 and Oct 1 2027: 1366 and 1258,
 * the graph's own, Dec 18 2026). From Dec 16 2026 Google refuses most GetCalendarGraph requests from
 * our browsers while plain pages still load. Pages inline results only INLINE_DAYS out, so a graph's
 * later dates aren't refreshed; a date whose page inlined no rows is left as it was (some routes
 * never inline: YVR⇄DAD), never recorded as unpriced.
 */
const { searchPlain } = require('../gflights/plain-thread');
const { INLINE_DAYS, searchQuery } = require('../gflights/flights');
const { graphKey } = require('./plan');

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

// A graph whose probe pages were all empty while a control page priced rests this long, doubling each
// time in a row (a full round of the graphs takes ~12 h, so one unlucky probe costs one visit).
const SPARSE_REST_HOURS = 12;
const SPARSE_REST_MAX_HOURS = 24 * 7;

/** A sparse graph's entry ({ n: times in a row, at }) after another empty visit at `at`. */
const sparseAgain = (entry, at) => ({ n: (entry?.n ?? 0) + 1, at });
/** Whether a graph with `entry` still rests from plain pages at `now` (ms). */
const sparseRests = (entry, now) => now - Date.parse(entry.at) < Math.min(SPARSE_REST_MAX_HOURS, SPARSE_REST_HOURS * 2 ** (entry.n - 1)) * 3600e3;

/**
 * Due graphs for plain pages, in order, and those resting from them (`sparse`: graph key → entry),
 * for the browser. Per graph: until Dec 24 2026 one empty probe took its whole route off plain pages
 * for 7 days, and 275 of 481 graphs were off within two days, on routes pricing 75-90% of their pages.
 */
function splitPlain(work, sparse, now) {
  const rests = (q) => { const e = sparse[graphKey(q)]; return e !== undefined && sparseRests(e, now); };
  return { plain: work.filter((q) => !rests(q)), browser: work.filter(rests) };
}

/**
 * Cells ({ out, ret, price }) for graph `q` ({ from, to, cabin, tripLen }; from/to an airport or a
 * list) over `dates`, `concurrency` pages at once. `stop()` true: no new pages. Returns { cells,
 * empty, errors, refused } (counts of pages with no rows, errors, refusals). `search`: a page's rows.
 * `searches` (optional array) gets each priced page as a search-cache row, [key, ISO time, rows].
 */
async function plainGraph(q, dates, { concurrency, stop, searches = null, search = searchPlain }) {
  const cells = [];
  const r = { cells, empty: 0, errors: 0, refused: 0, lastError: null };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, dates.length) }, async () => {
    while (next < dates.length && !stop()) {
      const out = dates[next++];
      const ret = q.tripLen == null ? null : addDays(out, q.tripLen);
      try {
        const query = searchQuery({ from: q.from, to: q.to, out, cabin: q.cabin, ret });
        const rows = await search(query);
        if (!rows.length) { r.empty++; continue; }
        searches?.push([JSON.stringify(query), new Date().toISOString().replace(/\.\d+Z$/, 'Z'), rows]);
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

module.exports = { plainGraph, plainDates, splitPlain, sparseAgain };
