'use strict';
/* Lowest prices ever shown, for the dashboard's markers (SCOPE, Decisions 2026-10-31):
 *   ★ the cheapest this route has been, at any dates
 *   these exact dates were cheaper before (bad: the price went up)
 *   another date set on this route was cheaper (mildly bad)
 *
 * state/lows.json: { 'home,class,in,out[+set]': { 'depart,ret': { total, at } } }, from cells checked
 * against listed flights only (graph prices can be stale). Date sets already flown are dropped.
 *
 * And per ticket, so the trip view shows which leg moved the price: state/ticket-lows.json
 * { 'kind,cabin,route': { dates: { total, at } } } (route "YVR-MNL", or a multi-city ticket's
 * "YVR-MNL SGN-YVR"; dates its flights' days, a return's two), each ticket's `low` alike.
 *
 * And each ticket's price changes over the last 2 days, for its ▲/▼ like the board's (vs 24 h ago):
 * state/ticket-prices.json { 'kind,cabin,route': { dates: [[at, total], …] } }, each ticket's `was`.
 */
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJson } = require('../store/routes');
const { lowestEver, keyOf } = require('./history');

/*
 * On disk, the two ledgers are compact (they grew past 45 MB and ~1.8 MB a day as plain JSON):
 * { v: 2, r: { route: [[total, at, day0, gap1, …], …] } }. `at` is epoch seconds when that
 * round-trips to the same ISO string, else the string; day0 counts days from 2020-01-01 (UTC) and
 * each later date is its gap from the one before. A key that isn't a date list is kept as a
 * string in place of the days. The old plain { route: { key: { total, at } } } file is still read.
 */
const EPOCH_DAY = Date.UTC(2020, 0, 1) / 864e5;
const DATES_KEY = /^\d{4}-\d\d-\d\d(,\d{4}-\d\d-\d\d)*$/;
const dayNo = (d) => Date.parse(d) / 864e5 - EPOCH_DAY;
const dayStr = (n) => new Date((n + EPOCH_DAY) * 864e5).toISOString().slice(0, 10);
const atOut = (at) => {
  const ms = Date.parse(at);
  return ms % 1000 === 0 && new Date(ms).toISOString() === at ? ms / 1000 : at;
};
const atIn = (at) => (typeof at === 'number' ? new Date(at * 1000).toISOString() : at);

function encodeLedger(ledger) {
  const r = {};
  for (const [route, entry] of Object.entries(ledger)) {
    r[route] = Object.entries(entry).map(([key, { total, at }]) => {
      if (!DATES_KEY.test(key) || key.split(',').some((d) => dayStr(dayNo(d)) !== d)) return [total, atOut(at), key];
      const days = key.split(',').map(dayNo);
      return [total, atOut(at), days[0], ...days.slice(1).map((d, i) => d - days[i])];
    });
  }
  return { v: 2, r };
}
function decodeLedger(raw) {
  if (raw?.v !== 2) return raw ?? {};
  const ledger = {};
  for (const [route, entries] of Object.entries(raw.r)) {
    const entry = (ledger[route] = {});
    for (const [total, at, first, ...gaps] of entries) {
      let day = first;
      const key = typeof first === 'string' ? first : [dayStr(day), ...gaps.map((g) => dayStr((day += g)))].join(',');
      entry[key] = { total, at: atIn(at) };
    }
  }
  return ledger;
}
/** Read a ledger file (either format); stats: { bytes, ms } for the build log. */
function readLedger(file, stats) {
  const t = Date.now();
  const ledger = decodeLedger(readJson(file, {}));
  if (stats) { stats.ms = Date.now() - t; stats.bytes = fs.existsSync(file) ? fs.statSync(file).size : 0; }
  return ledger;
}
function writeLedger(file, ledger, stats) {
  const t = Date.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(encodeLedger(ledger))}\n`);
  if (stats) { stats.ms = Date.now() - t; stats.bytes = fs.statSync(file).size; }
}
const countEntries = (ledger) => Object.values(ledger).reduce((n, e) => n + Object.keys(e).length, 0);
/** One build-log line: what a ledger holds and costs to read and write. */
function ledgerLine(name, ledger, read, write) {
  return `${name}: ${countEntries(ledger)} entries, ${Object.keys(ledger).length} routes, ${write.bytes} B on disk (was ${read.bytes} B), read ${read.ms} ms, write ${write.ms} ms`;
}

const routeOf = (home, cls, r) => keyOf({ home, cls, ...r });
const ticketRoute = (t) => `${t.kind},${t.cabin},${t.kind === 'multi' ? t.legs.map((l) => `${l.from}-${l.to}`).join(' ') : `${t.from}-${t.to}`}`;
const ticketDates = (t) => (t.kind === 'multi' ? t.legs.map((l) => l.date) : t.kind === 'rt' ? [t.date, t.ret] : [t.date]).join(',');

/** The lows of one ledger entry ({ dates: { total, at } }) for `dates`: { any: { total, dates }, same? }. */
function lowIn(entry, dates) {
  const seen = Object.entries(entry ?? {});
  if (!seen.length) return null;
  const [best, low] = seen.reduce((a, b) => (b[1].total < a[1].total ? b : a));
  return { any: { total: low.total, dates: best }, ...(entry[dates] ? { same: entry[dates] } : {}) };
}
const keepLow = (ledger, route, dates, total, at) => {
  ledger[route] ??= {};
  if (!(ledger[route][dates]?.total <= total)) ledger[route][dates] = { total, at };
};
const DAY = 864e5;
/** A price series' value at `when` (the last change at or before it), or null. */
const priceAt = (series, when) => series?.findLast(([at]) => Date.parse(at) <= when)?.[1] ?? null;
/** Keep 2 days of changes, and the one in force at the start of them. */
function trimSeries(prices, now) {
  for (const route of Object.values(prices)) {
    for (const [k, series] of Object.entries(route)) {
      const from = series.findLastIndex(([at]) => Date.parse(at) <= now - 2 * DAY);
      if (from > 0) route[k] = series.slice(from);
    }
  }
}
/** Drop date sets already flown (a key's first date before today) and emptied routes. */
function prune(ledger, today) {
  for (const route of Object.keys(ledger)) {
    for (const k of Object.keys(ledger[route])) if (k.slice(0, 10) < today) delete ledger[route][k];
    if (!Object.keys(ledger[route]).length) delete ledger[route];
  }
}

/**
 * Mark every cell of each pass's rows ({ home: rows }) with `low` ({ any?: { total, depart, ret },
 * same?: { total, at } }: the lows before this build), then record the overall cells' prices of
 * the passes with `record` (the via views only mark: the main view already has their cells).
 * passes: [[rowsByHome, { record }], …]. The ledgers and the price history are read once for all
 * of them (read per view, 48 views took ~8 min a build past its deadline, Dec 6).
 */
function markLows(dataDir, passes, at) {
  const file = path.join(dataDir, 'state', 'lows.json');
  const ticketFile = path.join(dataDir, 'state', 'ticket-lows.json');
  const lowsRead = {}, ticketsRead = {};
  const ledger = readLedger(file, lowsRead);
  const tickets = readLedger(ticketFile, ticketsRead);
  const priceFile = path.join(dataDir, 'state', 'ticket-prices.json');
  const prices = readJson(priceFile, {});
  const dayAgo = Date.parse(at) - DAY;
  // The route's any-dates low also counts its price history from before the ledger (History tab):
  // its dates aren't known, and aren't shown.
  const ever = lowestEver(dataDir);
  // An entry's cheapest dates, once per entry: nothing is recorded until every pass is marked.
  const bests = new Map();
  const lowOfEntry = (entry, dates) => {
    if (!entry) return null;
    if (!bests.has(entry)) bests.set(entry, lowIn(entry, '')?.any ?? null);
    const any = bests.get(entry);
    return any && { any, ...(entry[dates] ? { same: entry[dates] } : {}) };
  };
  const lowOf = (route, trip) => {
    const low = lowOfEntry(ledger[route], `${trip.depart},${trip.ret}`);
    const hist = ever.get(route);
    if (!low) return hist == null ? null : { any: { total: hist } };
    const [depart, ret] = low.any.dates.split(',');
    return { ...low, any: hist < low.any.total ? { total: hist } : { total: low.any.total, depart, ret } };
  };
  const record = [];
  for (const [rowsByHome, { record: save = true } = {}] of passes) {
    for (const [home, rows] of Object.entries(rowsByHome)) {
      for (const r of rows) {
        for (const cls of ['hybrid', 'economy']) {
          const route = routeOf(home, cls, r);
          for (const trip of cellTrips(r, cls)) {
            const low = lowOf(route, trip);
            if (low) trip.low = low;
            for (const t of trip.tickets ?? []) {
              const tl = lowOfEntry(tickets[ticketRoute(t)], ticketDates(t));
              if (tl) t.low = tl;
              const was = priceAt(prices[ticketRoute(t)]?.[ticketDates(t)], dayAgo);
              if (was != null && was !== t.price) t.was = was;
            }
          }
          if (save && r[cls]?.connects === true) record.push([route, r[cls]]);
        }
      }
    }
  }
  if (!passes.some(([, o]) => o?.record ?? true)) return;
  for (const [route, trip] of record) {
    keepLow(ledger, route, `${trip.depart},${trip.ret}`, trip.total, at);
    for (const t of trip.tickets ?? []) {
      keepLow(tickets, ticketRoute(t), ticketDates(t), t.price, at);
      const route = (prices[ticketRoute(t)] ??= {});
      const series = (route[ticketDates(t)] ??= []);
      if (series.at(-1)?.[1] !== t.price) series.push([at, t.price]);
    }
  }
  prune(ledger, at.slice(0, 10));
  prune(tickets, at.slice(0, 10));
  const lowsWrite = {}, ticketsWrite = {};
  writeLedger(file, ledger, lowsWrite);
  writeLedger(ticketFile, tickets, ticketsWrite);
  console.log(ledgerLine('lows', ledger, lowsRead, lowsWrite));
  console.log(ledgerLine('ticket lows', tickets, ticketsRead, ticketsWrite));
  prune(prices, at.slice(0, 10));
  trimSeries(prices, Date.parse(at));
  writeJson(priceFile, prices);
}

/**
 * Every trip a row shows for a class: its cell, the month and length-band cells, and each one's
 * trips under the long-haul filter (build-trips.js fastOf).
 */
function cellTrips(r, cls) {
  const cells = [r[cls], ...Object.values(r.months ?? {}).map((m) => m[cls]), ...Object.values(r.bands ?? {}).map((b) => b[cls])].filter(Boolean);
  return [...cells, ...cells.flatMap((t) => Object.values(t.fast ?? {}).filter(Boolean))];
}

module.exports = { markLows, cellTrips, readLedger, writeLedger, encodeLedger, decodeLedger };
