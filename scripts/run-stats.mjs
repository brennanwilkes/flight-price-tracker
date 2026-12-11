#!/usr/bin/env node
// Saturation numbers from the last N Sweep runs' logs, and projections computed from all of them
// (a least-squares trend), not from one run's change: one-run deltas gave wrong ETAs (the "3 pm
// Nov 14" estimate). Times are Vancouver (UTC−7).
//
//   node scripts/run-stats.mjs [N=8] [--cache DIR] [--detail]
//
// Logs are cached in DIR (default ~/.cache/flight-run-logs; a finished run's log never changes).
// --detail prints the newest run's telemetry lines (page phases and CPU, slot time, CPU by kind).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const N = Number(args.find((a) => /^\d+$/.test(a)) ?? 8);
const ci = args.indexOf('--cache');
const dir = ci >= 0 ? args[ci + 1] : path.join(os.homedir(), '.cache', 'flight-run-logs');
fs.mkdirSync(dir, { recursive: true });

const gh = (...a) => execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 30 });
const runs = JSON.parse(gh('run', 'list', '-w', 'Sweep', '-L', String(N + 3), '--json', 'databaseId,createdAt,status,conclusion,headSha'))
  .filter((r) => r.status === 'completed').slice(0, N).reverse();

const van = (iso) => new Date(Date.parse(iso) - 7 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
const num = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));
const m = (log, re) => log.match(re);

const rows = runs.map((r) => {
  const f = path.join(dir, `${r.databaseId}.log`);
  // A run whose job log GitHub never stored ("log not found") reads as an empty log, not a crash.
  if (!fs.existsSync(f)) {
    let text = '';
    try { text = gh('run', 'view', String(r.databaseId), '--log'); } catch (e) { console.error(`run ${r.databaseId}: no log (${String(e.stderr || e.message).trim()})`); }
    if (text) fs.writeFileSync(f, text);
  }
  if (!fs.existsSync(f)) return null;
  const raw = fs.readFileSync(f, 'utf8');
  // Strip the "job\tstep\ttimestamp " prefix of each line.
  const log = raw.split('\n').map((l) => l.replace(/^[^\t]*\t[^\t]*\t\S+ /, '')).join('\n');
  // Minutes from the sweep job's start to the build's publish (the job's limit is 58).
  const tsOf = (re) => { const x = raw.match(re); return x ? Date.parse(x[1]) : null; };
  const jobStart = tsOf(/^sweep\t[^\t]*\t﻿?(\S+Z) /m), published = tsOf(/^sweep\t[^\t]*\t(\S+Z) Pages deploy dispatched/m);
  const where = m(log, /priced as listed: \d+ cells hidden.*?where: ([^\n]*)/)?.[1] ?? '';
  const g = (re, i = 1) => num(m(log, re)?.[i]);
  // Summed over the booking runners (jobs `booking`, `booking2` from Nov 18).
  const sum = (re) => { const v = [...log.matchAll(new RegExp(re, 'g'))].map((x) => num(x[1])); return v.length ? v.reduce((a, b) => a + b, 0) : null; };
  return {
    id: r.databaseId, at: r.createdAt, when: van(r.createdAt), ok: r.conclusion, sha: r.headSha.slice(0, 7), log,
    boardDone: sum(/booking runner, board: (\d+) of/), boardDue: sum(/booking runner, board: \d+ of (\d+)/),
    tiesPages: g(/booking runner, unchecked dates: .*?; (\d+) booking pages/),
    // With the second shard's pages from the first shard's tail (", the first shard's from its tail").
    filtersDone: sum(/booking runner, filters[^:]*: (\d+) of/),
    // Plan churn: itineraries due with no check in 48 h (mostly new to the queue), the first shard's due line.
    newBoard: g(/booking runner, board due: .*?(\d+) never checked/), newFilters: g(/booking runner, filters due: .*?(\d+) never checked/),
    boardN: g(/booking queue: (\d+) board itineraries/), boardFresh: g(/booking queue: \d+ board itineraries \((\d+)/),
    filtersN: g(/booking queue: .*?, (\d+) filters'/), filtersFresh: g(/booking queue: .*?, \d+ filters' \((\d+)\)/),
    searched: g(/(\d+) of \d+ searched in/), lost: g(/more flights \{[^}]*"lost":(\d+)/),
    backlog: g(/search queue: \d+ browser searches for the search runner \((\d+) left/),
    hidden: g(/priced as listed: (\d+) cells hidden/),
    hiddenBoard: where ? [...where.matchAll(/board [a-z]+ (\d+)/g)].reduce((a, x) => a + +x[1], 0) : null,
    // Build timing, to see slow runners and the walk's growth: planning, the details walk, the
    // multi-city pass (it fills the time left to the deadline), the whole build, the publish minute.
    planS: g(/planning (\d+) s\)/), walkS: g(/walked \d+ of \d+ cells in (\d+) s/), walkCells: g(/walked (\d+) of/),
    multiS: (() => { const v = g(/multi-city: .*?; (\d+)ms/); return v == null ? null : Math.round(v / 1000); })(),
    buildS: (() => { const v = g(/departure days in (\d+)ms/); return v == null ? null : Math.round(v / 1000); })(),
    publishMin: jobStart && published ? Math.round((published - jobStart) / 6e3) / 10 : null,
    used: g(/search demand: (\d+) searches used/), needSearch: g(/that takes (\d+) a run/),
    neverSearched: g(/search demand: .*?(\d+) never searched/),
    // The window's fill (build log `scaling:`) and the queue's per-day demand, and what the booking
    // passes left undone (the primary board/filters passes only, over both runners).
    loadedDays: g(/scaling: (\d+) of the window's \d+ departure days/), windowDays: g(/scaling: \d+ of the window's (\d+) departure days/),
    boardPerDay: g(/scaling: .*?board \d+ itineraries \(([\d.]+) a day/), filtersPerDay: g(/scaling: .*?filters' \d+ \(([\d.]+) a day/),
    capLeftOut: g(/scaling: .*?(\d+) past the queue's cap/), searchesPerDay: g(/scaling: .*?searches used \d+ \(([\d.]+) a day/),
    boardLeft: sum(/booking runner, board: \d+ of \d+ checked.*?(\d+) left;/), filtersLeft: sum(/booking runner, filters: \d+ of \d+ checked.*?(\d+) left;/),
    cpu: m(log, /CPU averages over .*/)?.[0], load: m(log, /load \(1 min\) average \d.*/)?.[0],
    // The catch chance for a sale only a booking page shows (bookings.js freshLine, at a booking
    // runner's start): per group, the share checked under 6 h and 12 h.
    fresh: Object.fromEntries(['board', 'filters'].map((v) => [v, Object.fromEntries([...(m(log, new RegExp(`booking freshness, ${v}: .*`))?.[0] ?? '')
      .matchAll(/(YVR|YYJ|hops) ([JY]) \d+: \d+% under 3 h, (\d+)% under 6 h, (\d+)% under 12 h/g)].map((x) => [`${x[1]} ${x[2]}`, `${x[3]}/${x[4]}`]))])),
    // The adaptive pace's end-of-run line (src/pacer.js summary), per runner: gap min/median/max ms, time at the floor, slots, back-offs.
    pace: Object.fromEntries(['booking', 'search'].map((k) => [k, [...log.matchAll(new RegExp(`${k} runner, pace summary: gap min (\\d+) / median (\\d+) / max (\\d+) ms .*?, (\\d+)% of the run at the floor, slots (\\d+) → (\\d+) \\(most (\\d+)[^,]*, \\d+ gap cuts, \\d+ slots added, back-offs: ([^;\\n]*)`, 'g'))].map((x) => ({ gap: `${x[1]}/${x[2]}/${x[3]}`, floor: x[4], slots: x[7], back: x[8].trim() }))])),
    // The sweep's "block telemetry:" line (sweep.js): IP, graph tries before the first block, blocks by kind, pause time.
    blockLine: m(log, /block telemetry: (.*)/)?.[1] ?? null,
    sweepLine: m(log, /sweep \d{4}-[^|]*\| (OK|FAILED) \| (\d+)\/(\d+) combos/)?.slice(1, 4)?.join(' ') ?? null,
    good: (() => { const x = m(log, /more flights \{"ok":(\d+),"okReload":(\d+),"rejected":(\d+)/); return x ? { ok: +x[1] + +x[2], rejected: +x[3] } : null; })(),
  };
}).filter(Boolean);

const pad = (v, w) => String(v ?? '-').padStart(w);
console.log(`Last ${rows.length} runs (Vancouver time):`);
console.log('run          board  ties filters  filt.fresh  board.fresh searched lost backlog hidden');
for (const r of rows) {
  console.log(`${r.when} ${pad(r.boardDone, 4)}/${pad(r.boardDue, 4)} ${pad(r.tiesPages, 4)} ${pad(r.filtersDone, 6)} ${pad(r.filtersFresh, 5)}/${pad(r.filtersN, 5)} ${pad(r.boardFresh, 5)}/${pad(r.boardN, 5)} ${pad(r.searched, 7)} ${pad(r.lost, 4)} ${pad(r.backlog, 7)} ${pad(r.hidden, 6)}`);
}

// Catch chance for an agency-only sale (% of itineraries booking-checked under 6 h / 12 h), and
// the search runner's good searches against Google's rejections.
const GROUPS = ['YVR J', 'YVR Y', 'YYJ J', 'YYJ Y'];
console.log('\nAgency-only sale caught, 6 h / 12 h (% booking-checked within):');
console.log(`run          ${['board', 'filters'].flatMap((v) => GROUPS.map((g) => `${v[0]}:${g}`.padStart(8))).join(' ')}  searches ok/rejected  new (48 h) b/f`);
for (const r of rows) {
  console.log(`${r.when} ${['board', 'filters'].flatMap((v) => GROUPS.map((g) => pad(r.fresh[v][g], 8))).join(' ')}  ${(r.good ? `${r.good.ok}/${r.good.rejected}` : '-').padStart(20)}  ${r.newBoard ?? '-'}/${r.newFilters ?? '-'}`);
}

// Google blocks of the sweep: one row per run from the "block telemetry:" line (runs before it show "-").
console.log('\nSweep blocks (egress IP | graph tries | first block | blocks by kind | deferred | pause):');
for (const r of rows) console.log(`${r.when} ${(r.sweepLine ?? '-').padEnd(12)} ${r.blockLine ?? '-'}`);

// The adaptive pace (booking runners, search runner): gap min/median/max in ms, % of the run at the floor, most slots, back-offs.
console.log('\nAdaptive pace per runner (gap ms min/median/max | % at floor | most slots | back-offs; "-" before the pacer):');
for (const r of rows) {
  const cell = (p) => (p ? `${p.gap} | ${p.floor}% | ${p.slots} | ${p.back}` : '-');
  console.log(`${r.when} booking ${r.pace.booking.map(cell).join('  ||  ') || '-'}   search ${r.pace.search.map(cell).join('') || '-'}`);
}

// Build timing: a slow runner shows as planning and walk both up (Dec 11 1:05 am: 295 s / 1051 s,
// published 52.8 min in against the job's 58).
console.log('\nBuild timing (s; published = minutes from the sweep job\'s start, limit 62):');
console.log('run          planning   walk  cells   multi  build  published  hidden board/via');
for (const r of rows) {
  console.log(`${r.when} ${pad(r.planS, 8)} ${pad(r.walkS, 6)} ${pad(r.walkCells, 6)} ${pad(r.multiS, 7)} ${pad(r.buildS, 6)} ${pad(r.publishMin, 10)}  ${r.hiddenBoard ?? '-'}/${r.hidden != null && r.hiddenBoard != null ? r.hidden - r.hiddenBoard : '-'}`);
}

// Least-squares slope per run of a series (nulls skipped), and the run count to reach `target`.
function trend(key) {
  const pts = rows.map((r, i) => [i, r[key]]).filter(([, v]) => v != null);
  if (pts.length < 3) return null;
  const n = pts.length, sx = pts.reduce((a, [x]) => a + x, 0), sy = pts.reduce((a, [, y]) => a + y, 0);
  const sxx = pts.reduce((a, [x]) => a + x * x, 0), sxy = pts.reduce((a, [x, y]) => a + x * y, 0);
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  const last = pts.at(-1)[1];
  return { slope, last, n };
}
const eta = (runsAway) => {
  const lastAt = Date.parse(rows.at(-1).at);
  return van(new Date(lastAt + runsAway * 3600e3).toISOString());
};
const avg = (key) => { const v = rows.map((r) => r[key]).filter((x) => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };

console.log('\nProjections (trend over these runs; one run an hour):');
const ff = trend('filtersFresh'), fN = rows.at(-1).filtersN;
if (ff) console.log(`  filters fresh: ${ff.last} of ${fN}, ${ff.slope >= 0 ? '+' : ''}${ff.slope.toFixed(0)} a run → ${ff.slope > 0 ? `all fresh in ~${Math.ceil((fN - ff.last) / ff.slope)} runs (${eta(Math.ceil((fN - ff.last) / ff.slope))})` : 'not converging'}`);
const bl = trend('backlog');
if (bl) console.log(`  search backlog: ${bl.last}, ${bl.slope >= 0 ? '+' : ''}${bl.slope.toFixed(0)} a run → ${bl.slope < 0 ? `drained in ~${Math.ceil(bl.last / -bl.slope)} runs (${eta(Math.ceil(bl.last / -bl.slope))})` : 'not draining'}`);
const hd = trend('hidden');
if (hd) console.log(`  hidden cells (board and via): ${hd.last},${hd.slope >= 0 ? '+' : ''}${hd.slope.toFixed(0)} a run → ${hd.slope < 0 ? `0 in ~${Math.ceil(hd.last / -hd.slope)} runs (${eta(Math.ceil(hd.last / -hd.slope))})` : 'not falling'}`);

const hb = trend('hiddenBoard');
if (hb) console.log(`  hidden board cells: ${hb.last}, ${hb.slope >= 0 ? '+' : ''}${hb.slope.toFixed(1)} a run`);
const pm = trend('publishMin');
if (pm) console.log(`  publish minute: ${pm.last} (slowest ${Math.max(...rows.map((r) => r.publishMin ?? 0))}), ${pm.slope >= 0 ? '+' : ''}${pm.slope.toFixed(2)} a run`);

console.log('\nCapacity (averages over these runs):');
const bookingPages = avg('boardDone') + (avg('tiesPages') ?? 0) + (avg('filtersDone') ?? 0);
const boardNeed = (avg('boardN') ?? 0) / 12, filtNeed = [(avg('filtersN') ?? 0) / 24, (avg('filtersN') ?? 0) / 12];
console.log(`  booking pages: ~${Math.round(bookingPages)} a run (board ${Math.round(avg('boardDone'))}, unchecked dates ${Math.round(avg('tiesPages') ?? 0)}, filters ${Math.round(avg('filtersDone') ?? 0)}); steady state needs board ~${Math.round(boardNeed)} + filters ${Math.round(filtNeed[0])}-${Math.round(filtNeed[1])} + unchecked dates, plus price moves`);
const need = avg('needSearch');
console.log(`  browser searches: ~${Math.round(avg('searched') ?? 0)} a run by the search runner${need ? `; all searches kept fresh need ~${Math.round(need)} a run (plain fetches and the sweep's pages do part)` : ' (search demand logged from the telemetry commit on)'}`);

// Demand against capacity, now and with the whole window loaded. Demand per loaded day is steady
// (build log `scaling:`: ~127 board and ~253 filter itineraries, ~580 searches a day), so it grows
// with the days that have fares (+1 a day to the window's end). Booking demand = the pages done
// plus those left undone (board and filters passes); search demand = the build's "kept fresh" count.
{
  const withDays = rows.filter((r) => r.loadedDays && r.boardDone != null);
  const lastD = withDays.at(-1);
  if (lastD) {
    const full = lastD.windowDays ?? 182, k = full / lastD.loadedDays;
    const cap = bookingPages;
    const left = avg('filtersLeft') + (avg('boardLeft') ?? 0);
    const demand = cap + left;
    const sCap = avg('searched') ?? 0, sNeed = avg('needSearch') ?? 0;
    const capLeft = avg('capLeftOut') ?? 0;
    const f = (x) => Math.round(x).toLocaleString('en-US');
    console.log(`\nDemand vs capacity per run (${lastD.loadedDays} of ${full} departure days have fares; x${k.toFixed(2)} at full window):`);
    console.log(`  booking pages due at a run's start (the pages done + those left; the queue's stock, an upper bound on one run's flow): ~${f(demand)} now (${f(cap)} done + ${f(left)} left) → ~${f(demand * k)} at ${full} days; capacity ${f(cap)} (${(cap / demand * 100).toFixed(0)}% of it now, ${(cap / (demand * k) * 100).toFixed(0)}% at full window)`);
    console.log(`  queue cap (20,000): ${f(capLeft)} itineraries left out now; the full window's ~${f(((lastD.boardPerDay ?? 0) + (lastD.filtersPerDay ?? 0)) * full)} itineraries would leave ~${f(((lastD.boardPerDay ?? 0) + (lastD.filtersPerDay ?? 0)) * full - 20000)} out`);
    if (sNeed) console.log(`  browser searches: demand ~${f(sNeed)} now → ~${f(sNeed * k)} at ${full} days; the search runner does ${f(sCap)} (${(sCap / sNeed * 100).toFixed(0)}% / ${(sCap / (sNeed * k) * 100).toFixed(0)}%); ${f(lastD.searchesPerDay * full)} searches used at ${full} days`);
    const busy = [...lastD.log.matchAll(/booking runner, slot time \(.*?pages (\d+)%/g)].map((x) => +x[1]);
    const sBusy = m(lastD.log, /search runner, slot time \(.*?pages (\d+)%/)?.[1];
    console.log(`  slots busy in pages (newest run): booking ${busy.join('% / ') || '-'}%, search ${sBusy ?? '-'}%`);
  }
}

const last = rows.at(-1);
if (last.cpu || last.load) console.log(`\nNewest run's booking machine: ${[last.load, last.cpu].filter(Boolean).join('; ')}`);
if (args.includes('--detail')) {
  console.log(`\nNewest run (${last.when}) telemetry:`);
  for (const l of last.log.split('\n')) if (/pages: \d+ \(\d+ failed\); time a page|slot time \(|CPU averages|load \(1 min\) average \d|search demand:|booking demand:|more flights \{/.test(l)) console.log(`  ${l.trim()}`);
}
