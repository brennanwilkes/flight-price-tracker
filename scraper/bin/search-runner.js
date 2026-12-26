#!/usr/bin/env node
'use strict';
/* Browser searches on the booking job's runner (sweep.yml job `booking`), beside its booking pages.
 * Past 300 days out a search page inlines no results (details.js INLINE_DAYS), and some routes never
 * inline any: each such search is a browser page, 20-25 s on the sweep's runner (CPU-bound beside
 * the scrape and the build), which made ~100-180 of ~10,700 wanted a build (2:05 pm Vancouver,
 * 2026-11-13). This runner's CPU is mostly idle: a booking page every 2.5 s.
 *
 *   node scraper/bin/search-runner.js --queue .search-queue.json --out .search-extra.json.gz
 *     --until <epoch s> [--pages 3] [--gap 1500] [--session-pages 300]
 *
 * --queue: the last build's browser searches left out of time, most wanted first (build-trips.js
 * --search-queue). --out: each result as search-cache rows under the build's keys; the next build
 * merges them (build-trips.js --search-extra), so a search made here is used ~1 h after.
 * A page every --gap ms at most, --pages at once, a new browser session every --session-pages.
 * --gap and --pages are the start: the pace adapts (src/pacer.js, AIMD) between --gap-min (400) and
 * --gap-max (3000) ms and up to --slots-max (14) slots; --adapt 0 keeps them fixed.
 *
 * --plain 1 (sweep.yml job `booking2`, after its booking pages, while SEARCH_PAGES=off): plain pages instead
 * of the browser, whose searches Google mostly refuses since Dec 16 2026, --max-pages of the queue at most.
 * --tried <file>: the searches whose page listed nothing, asked last for a day.
 */
const fs = require('node:fs');
const zlib = require('node:zlib');
const { hiddenFirst, plainQueue } = require('../src/trips/hidden-queue');
const { parseResults, searchPlain, searchQuery, dedupe, SEARCH_DAYS } = require('../src/gflights/flights');
const { control } = require('../config/sweep.json');
const { openBrowserThread } = require('../src/gflights/browser-thread');
const { Pacer, cpuMeter, pacerOpts } = require('../src/pacer');

const DONE_HOURS = 3; // a search of the last runs' is not made again: the queue's build hadn't merged it
const PAGE_MS = 60_000; // as details.js SLOW_PAGE_MS: some searches (YYJ business returns) take Google > 30 s
// Plain pages in a row that list nothing (or are refused) before a control page is asked: a throttled IP's
// pages come back without rows. Control empty too: a cooldown, then again; the run ends after the last one.
const PLAIN_EMPTY_ROW = 10;
const PLAIN_COOLDOWN_MS = 8 * 60_000;
const PLAIN_COOLDOWNS = 2;
const PLAIN_CONTROL_DAYS = [0, 7]; // past control.daysOut

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const pct = (a, q) => (a.length ? `${(a.toSorted((x, y) => x - y)[Math.floor(q * (a.length - 1))] / 1000).toFixed(1)} s` : '-');

(async () => {
  const until = Number(arg('until')) * 1000;
  // --pages and --gap are the pace's start; it adapts (src/pacer.js) within --gap-min/--gap-max and
  // up to --slots-max slots unless --adapt 0 (fixed).
  const gapStart = Number(arg('gap', 1500));
  const slotsStart = Number(arg('pages', 3));
  // Error limit 40%: ~10% of searches are rejected (GetShoppingResults, per query) whatever the pace:
  // 10-12% at a 3 s gap, 6-9% at 1.7-2.3 s (Dec 4 4:05 pm); 19% in a run of 1,364 at the old fixed pace.
  const pacer = new Pacer(arg('adapt', '1') !== '0' ? pacerOpts(arg, { gap: gapStart, slots: slotsStart, maxSlots: 14, errLimit: 0.4 }) : { gap: gapStart, minGap: gapStart, maxGap: gapStart, slots: slotsStart, maxSlots: slotsStart });
  const slots = pacer.maxSlots;
  const plain = arg('plain') === '1';
  const sessionMax = plain ? Infinity : Number(arg('session-pages', 300));
  const out = arg('out');
  let queue = [], seenTo = '';
  try { const file = JSON.parse(fs.readFileSync(arg('queue'), 'utf8')); queue = file.searches ?? []; seenTo = file.extraTo ?? ''; } catch (e) { console.log(`search runner: no queue (${e.message})`); }
  console.log(`search runner: ${queue.length} browser searches queued (${queue.filter((s) => s.had).length} served stale meanwhile)`);
  if (!queue.length) return;
  const triedFile = arg('tried');
  const tried = plain && fs.existsSync(triedFile) ? JSON.parse(fs.readFileSync(triedFile, 'utf8')) : {};
  if (plain) {
    const n = queue.length;
    queue = plainQueue(queue, tried, Date.now(), new Date(Date.now() + SEARCH_DAYS * 864e5).toISOString().slice(0, 10));
    console.log(`search runner: plain pages can make ${queue.length} of ${n}; ${Object.keys(tried).length} listed nothing lately`);
  }

  // The last run's searches (--out as restored, before this run writes it): the queue was written
  // by the build that ran beside them, so its head is the searches that run just made. Skipped
  // here, and their rows kept in --out for the build that hasn't merged them (a failed sweep).
  const rows = [];
  try {
    const cut = Date.now() - DONE_HOURS * 3600e3;
    for (const line of zlib.gunzipSync(fs.readFileSync(out)).toString().split('\n')) {
      if (!line) continue;
      const r = JSON.parse(line);
      if (Date.parse(r[1]) >= cut) rows.push(r);
    }
  } catch (e) { if (e.code !== 'ENOENT') console.log(`search runner: last run's searches unread (${e.message})`); }
  // Only rows the queue's build hadn't read (newer than `extraTo`, the newest it had): one it read
  // and still queued it has thrown out (searched before the fare's price moved: details.js
  // outdated) and needs made again. Skipping those hid their cells: 158 → 603, 4:05-7:05 am Nov 16.
  const done = new Set(rows.filter((r) => r[1] > seenTo).map((r) => r[0]));
  const queued = queue.length;
  queue = queue.filter((s) => !s.keys.every((k) => done.has(k)));
  console.log(`search runner: ${queued - queue.length} of the queue searched by the last run since its build read the runner's rows (to ${seenTo || 'none read'}), skipped; ${rows.length} rows kept`);
  // Hidden cells' searches first (the build marks them: a cell is hidden until its return search is made).
  if (!plain) queue = hiddenFirst(queue);
  console.log(`search runner: ${queue.filter((s) => s.hidden).length} of ${queue.length} are of hidden cells' trips, taken first`);
  if (plain) queue = queue.slice(0, Number(arg('max-pages')));
  if (!queue.length) return;
  const save = () => {
    fs.writeFileSync(`${out}.tmp`, zlib.gzipSync(rows.map((r) => JSON.stringify(r)).join('\n')));
    fs.renameSync(`${out}.tmp`, out);
    if (plain) fs.writeFileSync(triedFile, JSON.stringify(Object.fromEntries(Object.entries(tried).filter(([, at]) => Date.now() - Date.parse(at) < 7 * 864e5))));
  };
  const b = plain ? { tally: async () => null, close: async () => {} } : await openBrowserThread({ lean: true });
  // Plain pages: `nothing` holds the searches that listed nothing since the last page with rows. They count
  // as tried only once a page lists again (else it was the IP, not them).
  let nothing = [], inARow = 0, holding = null, stopped = false;
  const listsAgain = () => { for (const k of nothing) tried[k] = stamp(); nothing = []; inARow = 0; };
  const controlLists = async () => {
    for (const d of PLAIN_CONTROL_DAYS) {
      const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
      const q = searchQuery({ from: [control.from], to: [control.to], out: day(control.daysOut + d), ret: day(control.daysOut + d + control.tripLen), cabin: control.cabin });
      const rows = await searchPlain(q).catch((e) => { console.log(`  control page: ${e.message}`); return []; });
      if (rows.length) return true;
    }
    return false;
  };
  const hold = async () => {
    for (let n = 0; ; n++) {
      if (await controlLists()) { console.log(`  ${inARow} plain pages in a row listed nothing, the control did: going on`); listsAgain(); return; }
      nothing = [];
      if (n === PLAIN_COOLDOWNS || Date.now() + PLAIN_COOLDOWN_MS + PAGE_MS >= until) { stopped = true; console.log(`  control page empty after ${n} cooldowns: throttled, no more plain pages this run`); return; }
      console.log(`  ${inARow} plain pages in a row listed nothing, nor did the control: cooldown ${n + 1} (${PLAIN_COOLDOWN_MS / 60_000} min)`);
      await sleep(PLAIN_COOLDOWN_MS);
    }
  };
  // Per 5-minute window and in all: is a session or the IP cut off (pages that list nothing where
  // flights were listed before)?
  const all = { pages: 0, rows: 0, empty: 0, emptyHad: 0, errors: 0, ms: [], why: {} };
  let win = { pages: 0, empty: 0, emptyHad: 0, errors: 0, ms: [] };
  let lastMore = {};
  let sessionPages = 0, sessions = 0, renewing = null, next = 0, started = Date.now();
  const t0 = Date.now();
  const tick = setInterval(() => {
    console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: ${all.pages} searches (${all.errors} errors); this window: ${win.pages} pages, ${win.empty} listing nothing (${win.emptyHad} of them listed flights before), ${win.errors} errors, page ${pct(win.ms, 0.5)} median, ${pct(win.ms, 0.9)} p90; ${sessions} new sessions`);
    win = { pages: 0, empty: 0, emptyHad: 0, errors: 0, ms: [] };
    // "View more flights" this window (replies are rejected in clusters, per run not per hour: is it
    // the pace, a cut-off IP, or a stretch of one kind of search?): tally deltas.
    b.tally().then((t) => {
      const m = t?.more; if (!m) return;
      const d = (k) => (Array.isArray(m[k]) ? m[k].map((v, i) => v - (lastMore[k]?.[i] ?? 0)) : m[k] - (lastMore[k] ?? 0));
      const w = Object.fromEntries(Object.keys(m).map((k) => [k, d(k)]));
      console.log(`  more flights this window: ${w.ok + w.okReload} ok, ${w.rejected} rejected (by load ${w.rejByTry.join('/')}; ok by load ${w.okByTry.join('/')}), ${w.lost} lost, ${w.failed} no reply; slot s: ${Math.round(w.msOk / 1e3)} on ok, ${Math.round(w.msRejected / 1e3)} on rejected, ${Math.round(w.msReload / 1e3)} on reloads; egress ${process.env.EGRESS_IP || 'unknown'}, load ${require('node:os').loadavg()[0].toFixed(1)}, ${all.pages} pages this IP so far`);
      lastMore = JSON.parse(JSON.stringify(m));
    }).catch(() => {});
    try { save(); } catch (e) { console.log(`  search runner: save failed: ${e.message}`); }
  }, 300e3);

  // Slot time (ms, all slots): in pages, held by the gap, waiting on a new session. The rest of
  // slots × run time is idle (queue done or too near the deadline to start a page). Says which
  // limit binds: the gap, Google's page time, or neither.
  const slot = { page: 0, gap: 0, renew: 0 };
  let i = 0;
  const more = { pages: 0, rows: 0, added: 0, cheaper: 0, none: 0 };
  const byView = {}; // searches started, by whose they are (the build's label: build-trips.js search queue)
  const worker = async () => {
    while (!stopped && i < queue.length && Date.now() + PAGE_MS / 2 < until) {
      const s = queue[i++];
      byView[s.view ?? 'unlabelled'] = (byView[s.view ?? 'unlabelled'] ?? 0) + 1;
      // Paced (src/pacer.js): a free slot, then a page started every pacer.gap ms at most.
      const tw = Date.now();
      await pacer.start();
      const tr = Date.now();
      slot.gap += tr - tw;
      // A slot waited for may come too near the deadline: the search stays for the next build's queue.
      if (holding) await holding;
      if (stopped || Date.now() + PAGE_MS / 2 >= until) { pacer.release(); break; }
      if (renewing) await renewing;
      slot.renew += Date.now() - tr;
      if (++sessionPages >= sessionMax) {
        renewing ??= b.renew().then(() => { sessions++; sessionPages = 0; }, (e) => console.log(`  new session failed: ${e.message}`)).finally(() => { renewing = null; });
      }
      const t1 = Date.now();
      let outcome = { ok: false, soft: false };
      try {
        // No results blob after a retry: a page with nothing to list, as one with no rows.
        const replies = plain
          ? [await searchPlain(s.q).catch((e) => { if (/no results blob/.test(e.message)) return []; throw e; })]
          : (await b.shoppingResults(s.q, { timeout: PAGE_MS })).map(parseResults);
        const list = dedupe(replies.flat());
        // Telemetry: what "View more flights" (36% of page time, 4:05 am Vancouver Nov 16) adds to
        // the first list: more rows, and is any of them cheaper than the first list's cheapest?
        if (replies.length > 1 && replies[0].length) {
          const low = (l) => Math.min(...l.map((o) => o.price).filter(Number.isFinite));
          const first = dedupe(replies[0]);
          more.pages++;
          more.rows += list.length - first.length;
          if (list.length > first.length) more.added++;
          if (low(list) < low(first)) more.cheaper++;
        } else if (replies.length <= 1) more.none++;
        const when = stamp();
        if (list.length) { for (const k of s.keys) rows.push([k, when, list]); all.rows++; }
        else { all.empty++; win.empty++; if (s.had) { all.emptyHad++; win.emptyHad++; } }
        outcome = { ok: true, soft: !list.length && !!s.had };
        if (plain && list.length) listsAgain();
        else if (plain) { nothing.push(s.keys[0]); inARow++; }
      } catch (e) {
        all.errors++; win.errors++;
        const why = e.message.replace(/\d+/g, 'N').slice(0, 80);
        all.why[why] = (all.why[why] ?? 0) + 1;
        if (plain) inARow++;
      } finally {
        const ms = Date.now() - t1;
        pacer.record({ ...outcome, ms });
        pacer.release();
        slot.page += ms;
        all.pages++; win.pages++; all.ms.push(ms); win.ms.push(ms);
        if (plain && inARow >= PLAIN_EMPTY_ROW) holding ??= hold().finally(() => { holding = null; });
      }
    }
  };
  // The pace: a control step every 15 s (cores busy from os.cpus(); "more flights" replies rejected
  // against ok from the browser's tally deltas), one `pace:` line a minute, the summary at the end.
  const os = require('node:os'); const cpuNow = cpuMeter(); let paceN = 0, cpuSum = 0, cpuN = 0, lastRep = { ok: 0, rej: 0 }, ticking = false;
  const paceTick = setInterval(async () => {
    if (ticking) return; ticking = true;
    try {
      const m = (await b.tally().catch(() => null))?.more;
      if (m) { const ok = m.ok + m.okReload, rej = m.rejected; pacer.addReplies(ok - lastRep.ok, rej - lastRep.rej); lastRep = { ok, rej }; }
      const cpu = cpuNow(); cpuSum += cpu; cpuN++;
      const act = pacer.tick({ cpu });
      if (/^back off|^signal/.test(act)) console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: pace ${act} → gap ${pacer.gap} ms, ${pacer.slots} slots`);
      if (++paceN % 4 === 0) console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: ${pacer.minuteLine({ load: os.loadavg()[0], cpu, cpus: os.cpus().length })}`);
    } finally { ticking = false; }
  }, pacer.o.interval);
  try {
    await Promise.all(Array.from({ length: slots }, worker));
  } finally {
    clearInterval(tick); clearInterval(paceTick);
    console.log(`search runner, ${pacer.summary()}; cpu averaged ${(cpuSum / Math.max(1, cpuN)).toFixed(1)} cores`);
    save();
    // "View more flights" (the full list): browser.js moreTally.
    const t = await b.tally().catch(() => null);
    if (t) console.log(`search runner: more flights ${JSON.stringify(t.more)}; replies ${JSON.stringify(t.bgr)}`);
    for (const line of t?.pages ?? []) console.log(`search runner, ${line}`);
    await b.close();
  }
  const secs = (Date.now() - started) / 1000;
  const avgSlots = pacer.avgSlots();
  const slotMs = avgSlots * secs * 1000;
  const share = (ms) => `${Math.round((100 * ms) / slotMs)}%`;
  console.log(`search runner, slot time (${avgSlots.toFixed(1)} slots × ${Math.round(secs)} s): pages ${share(slot.page)}, waiting on a new session ${share(slot.renew)}; on average ${(slot.gap / (secs * 1000)).toFixed(1)} of the ${pacer.maxSlots} workers waiting on the pace (a free slot, then the gap: ${pacer.gapStats().median} ms median)`);
  console.log(`search runner, replies after the first list: ${more.pages} pages had them, ${more.added} of those with rows the first list lacked (${more.rows} rows), ${more.cheaper} with a row cheaper than the first list's cheapest; ${more.none} pages with one reply or none`);
  console.log(`search runner, started by view: ${Object.entries(byView).map(([w, n]) => `${w} ${n}`).join(', ') || 'none'}`);
  console.log(`search runner: ${all.pages} of ${queue.length} searched in ${Math.round(secs)} s (${(all.pages / secs).toFixed(2)} a second), ${all.rows} with flights, ${all.empty} listing nothing (${all.emptyHad} of them listed flights before), ${all.errors} errors; page ${pct(all.ms, 0.5)} median, ${pct(all.ms, 0.9)} p90; ${sessions} new sessions; ${rows.length} cache rows to ${out}`);
  const why = Object.entries(all.why).sort((a, b) => b[1] - a[1]);
  if (why.length) console.log(`search runner: errors by kind: ${why.slice(0, 6).map(([w, n]) => `${n}× ${w}`).join('; ')}`);
})().catch((e) => { console.log(`search runner failed: ${e.stack ?? e.message}`); process.exitCode = 1; });
