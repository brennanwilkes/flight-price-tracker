#!/usr/bin/env node
'use strict';
/* Price-graph sweep across the travel window (config/sweep.json, src/sweep/plan.js): long legs,
 * hops and Asia round trips, each graph refreshed by its tier's max age, the most overdue first,
 * until the time budget runs out (the rest waits for the next sweep). Before that, a slice of the
 * hop network is re-checked (src/network). State: state/graphs.json, state/graph-fails.json,
 * state/network.json, state/plain-offset.json ({ '<routeId>|<tripLen>': days into the window its last
 * plain dates started }; the next visit starts a day later, so PLAIN_STRIDE visits cover every date).
 *
 *   node scraper/bin/sweep.js --data <dataDir> [--egress vpn|direct] [--routes YVR-ICN,ICN-DAD]
 *
 * --routes: only graphs of those city pairs, whatever their age (no network check).
 *
 * SWEEP_SOURCE=plain: graphs (and the control) from plain search pages instead (src/sweep/plain.js),
 * for while Google refuses our browsers' graph requests (Dec 16 2026 on).
 *
 *   node scraper/bin/sweep.js --data <snapshot> --plain-slice <k> --plain-out <file.json.gz> --until <epoch s>
 *
 * A plain helper on another job's IP (each IP has its own plain-page budget): plans like the sweep,
 * prices slice k of the due graphs (PLAIN_MAX_PAGES' worth, slice 0 being the sweep's own) from plain
 * pages and writes the done graphs' cells, touching no data. The next sweep applies them (--plain-in)
 * before planning, and with PLAIN_HELPERS=n leaves slices 1..n to the helpers.
 *
 * Control route first: if it returns no prices, Google (or our scraper) is broken, not the market,
 * so the run aborts as failed. Writes route files (src/store/routes.js), state/health.json, and a
 * one-line summary to <dataDir>/.sweep-summary for the commit message. Exits 1 on a failed run.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const config = require('../config/sweep.json');
const { bgrTally, isBlock, Blocked, openBrowser, priceGraph, shoppingResults, addDays } = require('../src/gflights/browser');
const { recordCells, readJson, writeJson } = require('../src/store/routes');
const { planSweep, networkPairs, graphKey } = require('../src/sweep/plan');
const { countSales } = require('../src/sweep/sales');
const { plainGraph, plainDates, splitPlain, sparseAgain } = require('../src/sweep/plain');
const { planNetwork, checkPairs, routesOf } = require('../src/network');
const { airportsOf } = require('../../frontend/app/cities.js');

const MAX_FAILED_SHARE = 0.25; // more failed combos than this = failed run
const HEALTH_RUNS_HOURS = 24; // sweeps kept in state/health.json (the newest always)
const CONCURRENCY = Number(process.env.SWEEP_CONCURRENCY || 3); // pages open at once
// While a big backlog builds up (new graphs' first scrapes), more pages at once and a bigger hop
// network slice until every pair has been checked once; both back to normal by themselves.
const BACKLOG = 200;
const CONCURRENCY_BACKLOG = 6;

/** Run `fn` over `items` with at most `n` in flight. */
async function pool(items, n, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}

// Scraping stops starting combos after this, leaving the trip build and push inside the job limit.
const BUDGET_MS = config.budgetMinutes * 60_000;
// SCRAPE_UNTIL (epoch s, CI): the budget ends there at the latest, counted from the job's start, so a
// late start (data fetches of 11-24 min over the VPN, 2026-11-09) costs scrape time, not the build.
const budgetFrom = (t0) => Math.min(BUDGET_MS, process.env.SCRAPE_UNTIL ? Number(process.env.SCRAPE_UNTIL) * 1000 - t0 : Infinity);

// Google refuses graphs in bursts of a few minutes, daytime UTC (error 13 / "Loading results"
// forever; every refused request carried the bgr header: 58 of 58, 2026-11-04 17-00 UTC). A refused
// control was retried once and the hour lost (09, 13, 14:05 on 2026-11-04, budget left unused), so
// it's asked again after growing pauses; a run of failures pauses new graphs; failed ones get a
// second try at the end.
const CONTROL_PAUSES_MS = [60, 120, 180, 240, 300].map((s) => s * 1000);
const BURST_FAILS = 3; // failures in a row that pause new graphs
// Pauses grow while the block lasts (it did last past 9 pauses of a flat 2 min in the 15:05 UTC run
// of 2026-12-04) and start over at the next success.
const BURST_PAUSES_MS = [120, 240, 480].map((s) => s * 1000);
const SECOND_TRY_MS = 5 * 60_000; // budget kept for the failed graphs' second try
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SOURCE = process.env.SWEEP_SOURCE || 'graph';
// both: plain pages first (to the page cap), then the browser's graphs for the rest; the two draw on
// separate Google limits (the IP's plain budget recovered within an hour while graph mode ran, Dec 18 22:05).
if (!['graph', 'plain', 'both'].includes(SOURCE)) throw new Error(`SWEEP_SOURCE must be graph, plain or both, not ${SOURCE}`);
const PLAIN_CONCURRENCY = Number(process.env.PLAIN_CONCURRENCY || 4); // plain pages at once
const PLAIN_STRIDE = Number(process.env.PLAIN_STRIDE || 1); // days between a plain graph's dates
// Share of a plain graph's pages that must come back priced for it to count as done. Google throttles
// plain pages by answering with no rows inlined (first sweep, Dec 18: ~90% priced for the first ~700
// pages, then ~5%), so mostly-empty graphs are throttled, not unpriced.
const PLAIN_MIN_SHARE = 0.5;
// Pages a run may load. 2,816 in one run (Dec 18 20:05) left the IP throttled for over an hour, from its
// first page, and the warm checks' own plain fetches with it (~93% empty against ~30% normally).
const PLAIN_MAX_PAGES = Number(process.env.PLAIN_MAX_PAGES || 500);
// Google throttles an IP that bursts plain pages (Dec 18 23:05: ~330 pages in 3 min, then ~30 min of empty pages).
const PLAIN_PAGES_PER_MIN = Number(process.env.PLAIN_PAGES_PER_MIN || 0);
// Throttled graphs in a row that start a cooldown: more pages then only prolong the throttle. Blocks can be brief:
// Dec 20 00:05 stopped for good after 100 pages on two 302s while netprobe stayed healthy the whole run.
const PLAIN_STOP_AFTER = 2;
const PLAIN_COOLDOWN_MS = 8 * 60000;
const PLAIN_COOLDOWNS = 2; // cooldowns whose control page is still empty before the run's plain sweep ends
const PLAIN_HELPERS = Number(process.env.PLAIN_HELPERS || 0); // slices after the sweep's own that helpers price
// A helper's slice is left to it only while its last file is this fresh and priced something: on a throttled
// IP (0 graphs in 41 runs, Dec 19-21) the most overdue graphs would go unpriced.
const PLAIN_HELPER_HOURS = 3;
const PLAIN_PROBE_PAGES = 3;
// Below PLAIN_MIN_SHARE but with the control priced, a graph with this share priced is done: that's what
// its pages inline (benching its whole route lost OSA-DAD-Y, 110 of 150 pages priced, Dec 20-21).
const PLAIN_THIN_SHARE = 0.2;
// Days after the control's usual date its page is also tried before a graph counts as throttled: one empty
// or refused page used to be enough, and pauses took 357 s a run (Dec 20-21), a quarter of the scrape.
const PLAIN_CONTROL_OFFSETS = [0, 7];

/** Days into the window a graph's plain dates start this visit. */
const nextOffset = (plainOffset, k) => (plainOffset[k] === undefined ? 0 : (plainOffset[k] + 1) % PLAIN_STRIDE);

/** Graphs in one plain slice: PLAIN_MAX_PAGES' worth. */
const plainSliceSize = (w) => Math.floor(PLAIN_MAX_PAGES / plainDates(w.start, w.end, Date.now(), PLAIN_STRIDE).length);

/**
 * A plain helper's graphs (--plain-out) into the data: a graph refreshed since (state newer) is skipped,
 * and so is a cell seen since, so an old file applied again changes nothing.
 */
function applyPlainExtra(file, dataDir, state, fails, plainOffset) {
  const x = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)));
  let graphs = 0;
  let cells = 0;
  for (const g of x.graphs) {
    if ((state[g.key] ?? '') >= x.at) continue;
    const current = readJson(path.join(dataDir, 'routes', g.routeId, 'current.json'), {});
    const fresh = g.cells.filter((c) => (current[`${c.out}|${g.tripLen}`]?.seen ?? '') < x.at);
    recordCells(dataDir, g.routeId, g.tripLen, fresh, { observedAt: x.at, egress: x.egress });
    state[g.key] = x.at;
    plainOffset[g.key] = g.offset;
    delete fails[g.key];
    graphs++;
    cells += fresh.length;
  }
  console.log(`plain helper (${x.egressIp}, ${x.at}): ${graphs} of ${x.graphs.length} graphs applied, ${cells} cells`);
  return { at: x.at, priced: x.graphs.length, graphs, cells };
}

async function withRetry(fn, label) {
  try {
    return await fn();
  } catch (e) {
    if (isBlock(e)) throw e; // asked again at once, it only adds requests to a limited IP: the pause and the second try ask again
    console.log(`  ${label}: retrying after ${e.message}`);
    return fn();
  }
}

/** state/graphs.json from the old state/hops.json ('A-B' → last scrape), once. */
function migrateHops(dataDir) {
  const hops = readJson(path.join(dataDir, 'state', 'hops.json'), {});
  fs.rmSync(path.join(dataDir, 'state', 'hops.json'), { force: true });
  return Object.fromEntries(Object.entries(hops).map(([k, at]) => [`${k}-Y-OW|0`, at]));
}

/** The control from plain pages: its days' cells, throwing when none priced. */
async function plainControl(c, start) {
  const dates = Array.from({ length: c.days }, (_, i) => addDays(start, i));
  const r = await plainGraph({ ...c, from: airportsOf(c.from), to: airportsOf(c.to) }, dates, { concurrency: PLAIN_CONCURRENCY, stop: () => false });
  if (!r.cells.length) throw new Error(`plain control: no priced page of ${dates.length} (${r.empty} empty, ${r.errors} errors${r.lastError ? `, last: ${r.lastError}` : ''})`);
  return r.cells;
}

/**
 * The due graphs from plain pages, one graph at a time, PLAIN_CONCURRENCY pages at once. A graph
 * with fewer than PLAIN_MIN_SHARE of its pages priced is throttled (due again next sweep, new graphs paused,
 * as the browser path does) if the control pages are empty too or most of its misses were refusals; else
 * done if PLAIN_THIN_SHARE priced, sparse if not. Mostly errors: a failure (graph-fails).
 */
async function plainSweep({ work, run, state, fails, plainSparse, plainOffset, searches = null, record, observedAt, t0, budget, window: w, control }) {
  const allDates = plainDates(w.start, w.end, Date.now(), 1);
  const perGraph = Math.ceil(allDates.length / PLAIN_STRIDE);
  const p = (run.plain = { dates: perGraph, stride: PLAIN_STRIDE, pages: 0, empty: 0, errors: 0, refused: 0 });
  console.log(`plain graphs: up to ${perGraph} departure dates each (${allDates[0]} to ${allDates.at(-1)}, every ${PLAIN_STRIDE} d, starting a day later each visit), ${PLAIN_CONCURRENCY} pages at once, at most ${PLAIN_MAX_PAGES} pages${PLAIN_PAGES_PER_MIN ? `, ${PLAIN_PAGES_PER_MIN} a minute` : ''}`);
  let tp = Date.now();
  let pausesInARow = 0;
  let cooldowns = 0;
  let stopped = null;
  const over = () => Date.now() - t0 > budget;
  // Paused time moves the pacing clock on, so the pages after a pause aren't sent as a catch-up burst.
  const pause = async (ms) => { const w = Math.min(ms, Math.max(0, budget - (Date.now() - t0))); await sleep(w); tp += w; };
  const controlPriced = async () => {
    for (const offset of PLAIN_CONTROL_OFFSETS) {
      p.pages++;
      const r = await plainGraph({ ...control, from: airportsOf(control.from), to: airportsOf(control.to) }, [addDays(observedAt.slice(0, 10), control.daysOut + offset)], { concurrency: 1, stop: () => false });
      if (r.cells.length) return true;
    }
    return false;
  };
  for (const q of work) {
    const offset = nextOffset(plainOffset, graphKey(q));
    const dates = plainDates(w.start, w.end, Date.now(), PLAIN_STRIDE, offset);
    if (!stopped && p.pages + dates.length > PLAIN_MAX_PAGES) stopped = `page cap ${PLAIN_MAX_PAGES}`;
    while (!stopped && !over() && pausesInARow >= PLAIN_STOP_AFTER) {
      if (cooldowns >= PLAIN_COOLDOWNS) { stopped = `${pausesInARow} throttled graphs in a row, still throttled after ${cooldowns} cooldowns`; break; }
      cooldowns++;
      p.cooldowns = cooldowns;
      await pause(PLAIN_COOLDOWN_MS);
      if (over()) break;
      const ok = await controlPriced();
      console.log(`  cooldown ${cooldowns} (${PLAIN_COOLDOWN_MS / 60000} min): control page ${ok ? 'priced, resuming' : 'still empty'}`);
      if (ok) pausesInARow = 0;
    }
    if (stopped || over()) { run.skipped = (run.skipped ?? 0) + 1; continue; }
    if (PLAIN_PAGES_PER_MIN) {
      await sleep(Math.max(0, Math.min(tp + (p.pages / PLAIN_PAGES_PER_MIN) * 60000 - Date.now(), budget - (Date.now() - t0))));
      if (over()) { run.skipped = (run.skipped ?? 0) + 1; continue; }
    }
    const label = q.tripLen == null ? q.routeId : `${q.routeId} ${q.tripLen}d`;
    run.tries = (run.tries ?? 0) + 1;
    const g = { ...q, from: airportsOf(q.from), to: airportsOf(q.to) };
    // A few spread dates first: an empty probe with the control priced is sparse, without the graph's other pages.
    const probeDates = Array.from({ length: Math.min(PLAIN_PROBE_PAGES, dates.length) }, (_, i) => dates[Math.floor((dates.length * (i + 0.5)) / PLAIN_PROBE_PAGES)]);
    const r = await plainGraph(g, probeDates, { concurrency: PLAIN_CONCURRENCY, stop: over, searches });
    const probeSparse = !r.cells.length && !r.refused && r.empty === probeDates.length && (await controlPriced());
    if (!probeSparse) {
      const rest = await plainGraph(g, dates.filter((d) => !probeDates.includes(d)), { concurrency: PLAIN_CONCURRENCY, stop: over, searches });
      r.cells.push(...rest.cells);
      r.cells.sort((a, b) => a.out.localeCompare(b.out));
      for (const k of ['empty', 'errors', 'refused']) r[k] += rest[k];
      r.lastError = rest.lastError ?? r.lastError;
    }
    const asked = r.cells.length + r.empty + r.errors;
    p.pages += asked;
    p.empty += r.empty;
    p.errors += r.errors;
    p.refused += r.refused;
    const changes = r.cells.length ? record(q, r.cells) : 0;
    run.cells += asked;
    run.priced += r.cells.length;
    run.changes += changes;
    const min = r.cells.length ? Math.min(...r.cells.map((x) => x.price)) : '-';
    const note = `${r.cells.length}/${asked} priced, min ${min}, ${changes} changed${r.empty ? `, ${r.empty} empty` : ''}${r.errors ? `, ${r.errors} errors (${r.refused} refused; last ${r.lastError})` : ''}`;
    if (!probeSparse && asked < dates.length) { console.log(`${label}: stopped at the budget, ${note}`); run.skipped = (run.skipped ?? 0) + 1; continue; }
    // A mostly-empty graph is throttling only if a page known to inline rows comes back empty too. Some graphs
    // never inline (DLI-BJS-Y-OW: 0/15 on a healthy IP), and as the oldest due they headed every run and
    // stopped it after 30 pages (Dec 19 02:05, 03:05).
    const enough = r.cells.length >= PLAIN_MIN_SHARE * asked;
    const refused = r.refused * 2 > r.empty + r.errors;
    const failed = !enough && !refused && r.errors - r.refused > r.empty + r.refused;
    const inlines = probeSparse || (!enough && !refused && !failed && (await controlPriced()));
    const thin = inlines && r.cells.length >= PLAIN_THIN_SHARE * asked;
    if (inlines && !thin) {
      // Left due, so the browser gets it this sweep or the next.
      p.sparse = (p.sparse ?? 0) + 1;
      plainSparse[graphKey(q)] = sparseAgain(plainSparse[graphKey(q)], observedAt);
      pausesInARow = 0;
      console.log(`${label}: sparse (a control page priced, so not throttled), rests from plain pages (${plainSparse[graphKey(q)].n} in a row): ${note}`);
    } else if (enough || thin) {
      state[graphKey(q)] = observedAt;
      plainOffset[graphKey(q)] = offset;
      delete fails[graphKey(q)];
      delete plainSparse[graphKey(q)];
      run.ok++;
      pausesInARow = 0;
      console.log(`${label}: ${thin ? 'thin (a control page priced, so not throttled), done: ' : ''}${note}`);
    } else if (!failed) {
      run.deferred = (run.deferred ?? 0) + 1;
      const ms = BURST_PAUSES_MS[Math.min(pausesInARow++, BURST_PAUSES_MS.length - 1)];
      run.pauses = (run.pauses ?? 0) + 1;
      run.pausedMs = (run.pausedMs ?? 0) + ms;
      console.log(`${label}: ${refused ? 'refused' : 'throttled (rows not inlined)'}, due again next sweep; new graphs paused ${ms / 1000} s: ${note}`);
      if (pausesInARow < PLAIN_STOP_AFTER) await pause(ms);
    } else {
      run.failed++;
      fails[graphKey(q)] = { n: (fails[graphKey(q)]?.n ?? 0) + 1, at: observedAt };
      run.errors.push(`${label}: plain ${note}`);
      console.log(`${label}: FAILED ${note}`);
    }
  }
  p.stopped = stopped;
  console.log(`plain pages: ${p.pages} (${p.empty} empty, ${p.errors} errors, ${p.refused} refused${p.sparse ? `, ${p.sparse} sparse graphs` : ''}${p.cooldowns ? `, ${p.cooldowns} cooldowns` : ''})${stopped ? `; stopped: ${stopped}` : ''}`);
}

async function main() {
  const dataDir = arg('data');
  if (!dataDir) throw new Error('--data <dir> is required');
  const egress = arg('egress', 'direct');
  const only = arg('routes')?.split(',');
  const stateFile = path.join(dataDir, 'state', 'graphs.json');
  const failsFile = path.join(dataDir, 'state', 'graph-fails.json');
  const networkFile = path.join(dataDir, 'state', 'network.json');
  const state = readJson(stateFile, null) ?? migrateHops(dataDir);
  const network = readJson(networkFile, { pairs: {} });
  const fails = readJson(failsFile, {});
  // Written by the sweep when SWEEP_ORDER=sales, removed when off; every job plans from the data branch's copy.
  const salesFile = path.join(dataDir, 'state', 'sales.json');
  const sales = readJson(salesFile, null);
  const plainSparseFile = path.join(dataDir, 'state', 'plain-sparse.json');
  // Entries from before Dec 25 2026 (a bare time, benching the whole route for 7 days) are dropped.
  const plainSparse = Object.fromEntries(Object.entries(readJson(plainSparseFile, {})).filter(([, e]) => typeof e !== 'string'));
  const plainOffsetFile = path.join(dataDir, 'state', 'plain-offset.json');
  const plainOffset = readJson(plainOffsetFile, {});
  const observedAt = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const t0 = Date.now();
  const run = { at: observedAt, egress, control: null, ok: 0, failed: 0, cells: 0, priced: 0, changes: 0, errors: [] };
  const extras = (arg('plain-in') ?? '').split(',').filter(Boolean);
  if (extras.length) run.plainExtra = extras.map((f) => applyPlainExtra(f, dataDir, state, fails, plainOffset));

  const slice = arg('plain-slice');
  if (slice) {
    const out = arg('plain-out');
    const until = Number(arg('until'));
    if (!out || !until) throw new Error('--plain-slice needs --plain-out and --until');
    const n = plainSliceSize(config.window);
    const work = splitPlain(planSweep(config, state, network, Date.now(), null, fails, [], sales), plainSparse, Date.now()).plain.slice(n * Number(slice), n * (Number(slice) + 1));
    console.log(`plain helper: slice ${slice}, ${work.length} graphs${sales ? ', sales order' : ''}`);
    const got = new Map();
    const record = (q, cells) => { got.set(graphKey(q), { q, cells }); return cells.length; };
    await plainSweep({ work, run, state, fails, plainSparse, plainOffset, record, observedAt, t0, budget: until * 1000 - t0, window: config.window, control: config.control });
    const graphs = [...got].filter(([k]) => state[k] === observedAt).map(([key, { q, cells }]) => ({ key, routeId: q.routeId, tripLen: q.tripLen ?? 0, offset: plainOffset[key], cells }));
    fs.writeFileSync(out, zlib.gzipSync(JSON.stringify({ at: observedAt, egress, egressIp: process.env.EGRESS_IP ?? egress, graphs })));
    console.log(`plain helper: ${graphs.length} graphs done of ${work.length}, ${graphs.reduce((a, g) => a + g.cells.length, 0)} cells, ${Math.round((Date.now() - t0) / 1000)} s`);
    return;
  }

  const searches = []; // the plain pages' flights, for the build's flight checks (--searches-out)
  const budget = budgetFrom(t0);
  if (budget < BUDGET_MS) console.log(`started late: scrape budget ${Math.max(0, Math.round(budget / 60_000))} of ${config.budgetMinutes} min`);

  const { browser, ctx } = await openBrowser();
  try {
    const c = config.control;
    const start = addDays(observedAt.slice(0, 10), c.daysOut);
    for (let i = 0; ; i++) {
      try {
        const cells = SOURCE !== 'graph'
          ? await plainControl(c, start)
          : await withRetry(() => priceGraph(ctx, { ...c, start, end: addDays(start, c.days - 1) }), 'control');
        run.control = cells.filter((x) => x.price != null).length;
      } catch (e) {
        run.control = 0;
        if (i >= CONTROL_PAUSES_MS.length || Date.now() - t0 > budget / 2) { run.errors.push(`control: ${e.message}`); break; }
        console.log(`  control: asked again in ${CONTROL_PAUSES_MS[i] / 1000} s after ${e.message.slice(0, 120)}`);
        run.controlTries = i + 2;
        await sleep(CONTROL_PAUSES_MS[i]);
        continue;
      }
      break;
    }
    console.log(`control ${c.from}-${c.to} ${c.cabin}: ${run.control} priced days`);

    if (run.control > 0) {
      // A slice of the hop network first (plain requests, ~2 min): the plan below uses it.
      if (!only) {
        const wanted = networkPairs(config, planNetwork({ pairs: {} }, Date.now(), Infinity));
        const unchecked = [...wanted].some((k) => !network.pairs?.[k]);
        const stale = planNetwork(network, Date.now(), Infinity).filter(([a, b]) => wanted.has(`${a}-${b}`));
        const s = await checkPairs(network, stale.slice(0, config.networkPerSweep * (unchecked ? 2 : 1)),
          { browser: (q) => shoppingResults(ctx, q), at: observedAt });
        run.network = { ...s, routes: routesOf(network).length };
        writeJson(networkFile, network);
        console.log(`network: ${s.checked} pairs checked, ${s.kept} short, ${s.failed} failed; ${run.network.routes} routes known`);
      }
      const { start: wStart, end: wEnd } = config.window;
      const focus = arg('focus')?.split(',').filter((c) => /^[A-Z]{3}$/.test(c)) ?? [];
      let forPlain = null; // both: the plain sweep's graphs, the browser taking the rest of `work`
      let work = planSweep(config, state, network, Date.now(), only, fails, focus, sales);
      console.log(`plan: ${work.length} due, ${sales ? 'sales order (state/sales.json)' : 'max-age order'}`);
      if (SOURCE !== 'graph') {
        // The sweep's plain slice first, then the graphs plain pages can't price, then what the helpers leave.
        const n = plainSliceSize(config.window);
        const live = (run.plainExtra ?? []).filter((x) => x.priced > 0 && Date.now() - Date.parse(x.at) < PLAIN_HELPER_HOURS * 3600e3).length;
        const helpers = !only && !focus.length ? Math.min(PLAIN_HELPERS, live) : 0;
        if (PLAIN_HELPERS) console.log(`plain helpers: ${live} of ${PLAIN_HELPERS} priced graphs in the last ${PLAIN_HELPER_HOURS} h`);
        const { plain, browser } = splitPlain(work, plainSparse, Date.now());
        if (helpers) console.log(`plain helpers: plain graphs ${n + 1}-${n * (helpers + 1)} of ${plain.length} left to them`);
        console.log(`plain-sparse: ${browser.length} due graphs left to the browser (plain pages empty last time, resting)`);
        // Twice the graphs the page cap covers: sparse ones take 4-5 pages, not a graph's worth, and come
        // first (never done, they stay the most overdue). Helpers' slices start at n, so none with them.
        const take = helpers ? n : 2 * n;
        forPlain = plain.slice(0, take);
        work = [...forPlain, ...browser, ...plain.slice(helpers ? n * (helpers + 1) : take)];
      }
      if (focus.length) console.log(`focus (an opened deal alert): ${focus.join(', ')}; ${work.filter((g) => g.focus).length} graphs first`);
      run.due = work.length;
      run.pages = work.length > BACKLOG ? Math.max(CONCURRENCY, CONCURRENCY_BACKLOG) : CONCURRENCY;
      let inARow = 0;
      let pausedUntil = 0;
      let pausesInARow = 0;
      const retry = [];
      const graph = async (q, second) => {
        const label = q.tripLen == null ? q.routeId : `${q.routeId} ${q.tripLen}d`;
        for (let w; (w = pausedUntil - Date.now()) > 0;) await sleep(w);
        if (Date.now() - t0 > budget - (second ? 0 : SECOND_TRY_MS)) { run.skipped = (run.skipped ?? 0) + 1; return; } // next sweep
        run.tries = (run.tries ?? 0) + 1;
        try {
          const cells = await withRetry(() => priceGraph(ctx, { ...q, from: airportsOf(q.from), to: airportsOf(q.to), start: wStart, end: wEnd }), label);
          const changes = recordCells(dataDir, q.routeId, q.tripLen ?? 0, cells, { observedAt, egress });
          state[graphKey(q)] = observedAt;
          delete fails[graphKey(q)];
          const priced = cells.filter((x) => x.price != null);
          run.ok++;
          inARow = 0;
          pausesInARow = 0;
          if (second) run.secondOk = (run.secondOk ?? 0) + 1;
          run.cells += cells.length;
          run.priced += priced.length;
          run.changes += changes;
          const min = priced.length ? Math.min(...priced.map((x) => x.price)) : '-';
          console.log(`${label}: ${priced.length}/${cells.length} priced, min ${min}, ${changes} changed`);
        } catch (e) {
          const blocked = isBlock(e);
          if (blocked) {
            const b = (run.blocks ??= { graph: 0, page: 0, firstAfterS: Math.round((Date.now() - t0) / 1000), firstAfterTries: run.tries - 1 });
            b[e instanceof Blocked ? 'page' : 'graph']++;
          }
          if (++inARow >= BURST_FAILS && Date.now() >= pausedUntil) {
            const ms = BURST_PAUSES_MS[Math.min(pausesInARow++, BURST_PAUSES_MS.length - 1)];
            pausedUntil = Date.now() + ms;
            run.pauses = (run.pauses ?? 0) + 1;
            run.pausedMs = (run.pausedMs ?? 0) + ms;
            console.log(`  ${inARow} failed in a row: new graphs paused ${ms / 1000} s`);
          }
          if (!second) { retry.push(q); console.log(`${label}: failed, tried again later: ${e.message}`); return; }
          if (blocked) {
            // Google limiting the IP says nothing about this graph: no entry in graph-fails (its wait
            // is a day or more), so it stays at the front of the next sweep.
            run.deferred = (run.deferred ?? 0) + 1;
            console.log(`${label}: blocked, due again next sweep: ${e.message.slice(0, 120)}`);
            return;
          }
          run.failed++;
          fails[graphKey(q)] = { n: (fails[graphKey(q)]?.n ?? 0) + 1, at: observedAt };
          run.errors.push(`${label}: ${e.message}`);
          console.log(`${label}: FAILED ${e.message}`);
        }
      };
      if (SOURCE === 'graph') await pool(work, run.pages, (q) => graph(q, false));
      else {
        const record = (q, cells) => recordCells(dataDir, q.routeId, q.tripLen ?? 0, cells, { observedAt, egress });
        if (SOURCE === 'plain') await plainSweep({ work, run, state, fails, plainSparse, plainOffset, searches, record, observedAt, t0, budget, window: config.window, control: config.control });
        else {
          // Both at once on their own graphs: the plain pages are paced, so the browser waiting for them
          // left it ~1 graph a run (Dec 19), and graph RPCs don't use up the IP's plain budget.
          const n = forPlain.length;
          console.log(`both: plain pages take graphs 1-${n}, the browser ${n + 1}-${work.length} beside them`);
          await Promise.all([
            plainSweep({ work: forPlain, run, state, fails, plainSparse, plainOffset, searches, record, observedAt, t0, budget, window: config.window, control: config.control }),
            pool(work.slice(n), run.pages, (q) => graph(q, false)),
          ]);
        }
      }
      if (retry.length) {
        console.log(`second try: ${retry.length} failed graphs`);
        inARow = 0;
        await pool(retry, run.pages, (q) => graph(q, true));
      }
    }
  } finally {
    await browser.close();
  }

  if (arg('searches-out')) {
    fs.writeFileSync(arg('searches-out'), zlib.gzipSync(searches.map((r) => `${JSON.stringify(r)}\n`).join('')));
    console.log(`plain pages' flights: ${searches.length} searches kept for the build`);
  }
  writeJson(stateFile, Object.fromEntries(Object.entries(state).sort()));
  writeJson(failsFile, Object.fromEntries(Object.entries(fails).sort()));
  writeJson(plainSparseFile, Object.fromEntries(Object.entries(plainSparse).sort()));
  writeJson(plainOffsetFile, Object.fromEntries(Object.entries(plainOffset).sort()));
  if (process.env.SWEEP_ORDER === 'sales') {
    const counted = countSales(dataDir, Date.now());
    writeJson(salesFile, Object.fromEntries(Object.entries(counted).sort()));
    console.log(`sales.json: ${Object.keys(counted).length} graphs had sales in 30 days (CAD ${Object.values(counted).reduce((a, b) => a + b, 0)} dropped)`);
  } else if (process.env.SWEEP_ORDER === 'off' && sales) {
    fs.rmSync(salesFile);
    console.log('sales.json removed (SWEEP_ORDER=off): max-age order from next sweep');
  }
  run.seconds = Math.round((Date.now() - t0) / 1000);
  const total = run.ok + run.failed;
  // Nothing due (every graph fresh) is a healthy sweep, not a failed one.
  // Graphs Google blocked (run.deferred) aren't failures while the rest got through: they're due
  // again next sweep (not in graph-fails). A sweep where nothing got through is still a failure.
  const noneGotThrough = run.ok === 0 && (run.deferred ?? 0) > 0;
  const success = run.control > 0 && !noneGotThrough && (total > 0 ? run.failed / total <= MAX_FAILED_SHARE : run.due === 0);
  const healthFile = path.join(dataDir, 'state', 'health.json');
  const health = readJson(healthFile, { consecutiveFailures: 0, lastSuccess: null, runs: [] });
  health.consecutiveFailures = success ? 0 : health.consecutiveFailures + 1;
  if (success) health.lastSuccess = observedAt;
  health.runs = [{ ...run, success }, ...health.runs.filter((r) => Date.now() - Date.parse(r.at) <= HEALTH_RUNS_HOURS * 36e5)];
  writeJson(healthFile, health);

  const summary = `sweep ${observedAt} | ${success ? 'OK' : 'FAILED'} | ${run.ok}/${total} combos${run.skipped ? ` (${run.skipped} left for next sweep)` : ''} | ${run.priced} priced, ${run.changes} changed | control ${run.control}${run.controlTries ? ` (try ${run.controlTries})` : ''} |${run.secondOk || run.pauses ? ` ${run.secondOk ?? 0} ok on second try, ${run.pauses ?? 0} pauses |` : ''} ${egress} | ${run.seconds}s`;
  fs.writeFileSync(path.join(dataDir, '.sweep-summary'), `${summary}\n${run.errors.map((e) => `- ${e}`).join('\n')}\n`);
  // One line per run for run-stats.mjs: which IP, how far in the first block came, what kind, how long paused.
  const b = run.blocks;
  console.log(`block telemetry: egress ${process.env.EGRESS_IP || egress} | graph tries ${run.tries ?? 0} | ${b ? `first block ${b.firstAfterS} s in, after ${b.firstAfterTries} tries` : 'no block'} | blocks graph ${b?.graph ?? 0} page ${b?.page ?? 0} network ${run.network?.failed ?? 0} | deferred ${run.deferred ?? 0} | paused ${Math.round((run.pausedMs ?? 0) / 1000)} s in ${run.pauses ?? 0}`);
  console.log(`rpc replies: ok ${bgrTally.ok.bgr} with bgr header / ${bgrTally.ok.none} without; rejected ${bgrTally.rejected.bgr} with / ${bgrTally.rejected.none} without`);
  console.log(summary);
  if (!success) process.exitCode = 1;
}
main().catch((e) => { console.error(e); process.exit(1); });
