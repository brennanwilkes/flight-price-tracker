#!/usr/bin/env node
'use strict';
/* Booking pages on a runner of their own (sweep.yml job `booking`, beside the sweep in the same run).
 * The sweep's runner managed ~1,180 pages a run (2026-11-12): CPU-bound at ~1-1.3 a second, about
 * half that beside the scrape; the queue (~15,900 itineraries, each good for BOOKING_HOURS) needs
 * ~1,325. This runner has the whole of its CPU for them.
 *
 *   node scraper/bin/booking-runner.js --data <data snapshot> --queue .booking-queue.json
 *     --extra .booking-extra.json --checked .booking-checked.json --until <epoch s> [--pages 6]
 *
 * Booking pages only: an IP gets the full seller list for a few hundred pages an hour (the canary,
 * 2026-11-12), so this runner's go to booking pages and the sweep's runner does the searching.
 * In turn, while time is left:
 *  1. the board's itineraries from the last build's queue (tier 0);
 *  2. date pairs the board never checks (trips/ties.js), their flights searched beside the last
 *     scrape (the queue's `ties`), at most TIES_MS; prices found below the graph go to --checked
 *     (state/checked.json form) for the next build's planner;
 *  3. the rest of the queue (the filters').
 * Known prices: the data branch's state/booking.json and the last run's --extra (this job's, saved
 * in the Actions cache: the build that merges it into booking.json runs before it's done). Writes
 * --extra with everything still fresh, for the next run's build and this job.
 */
const fs = require('node:fs');
const path = require('node:path');
const { loadBookings, saveBookings, bookingCandidates, bookingPass, passLine, dueLine, listedOf, keyOf, boardHold, freshLine, FILTER_HOURS, BOOKING_HOURS } = require('../src/trips/bookings');
const { useBookings } = require('../src/trips/details');
const { provenPrice, TRIED_HOURS } = require('../src/trips/ties');
const { fareKey } = require('../src/trips/fares');
const { inCabin, canary } = require('../src/gflights/booking');
const { openBrowserThread } = require('../src/gflights/browser-thread');
const { Pacer, cpuMeter, pacerOpts } = require('../src/pacer');

const TIES_MS = 15 * 60e3; // the unchecked date pairs' share of a run, after the board
const TIE_HOURS = BOOKING_HOURS; // a date pair proven below the graph is checked again after this long
// A filter view's ticket booked at its listed price: checked again after this long, or once listed
// at another price (bookings.js bookingCandidates). The board's keep BOOKING_HOURS.
const FILTER_LISTED_HOURS = 24;

const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const hashOf = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

(async () => {
  const dataDir = arg('data');
  const extra = arg('extra');
  const checkedFile = arg('checked');
  const until = Number(arg('until')) * 1000;
  // --pages and --gap are the pace's start; it adapts (src/pacer.js) within --gap-min/--gap-max and
  // up to --slots-max slots unless --adapt 0 (fixed). Pages in flight at once: `pages` (the most).
  const adapt = arg('adapt', '1') !== '0';
  const gapStart = Number(arg('gap', 1000));
  const slotsStart = Number(arg('pages', 6));
  const pacer = new Pacer(adapt ? pacerOpts(arg, { gap: gapStart, slots: slotsStart, maxSlots: 8 }) : { gap: gapStart, minGap: gapStart, maxGap: gapStart, slots: slotsStart, maxSlots: slotsStart });
  const pages = pacer.maxSlots;
  const homes = require('../config/sweep.json').origins;
  // --also: the other booking runner's prices (read only); --shard i/n: this runner's share of the
  // queue, by each itinerary's key, so two runners on two IPs never page the same one.
  const also = (arg('also') ?? '').split(',').filter(Boolean);
  const [shard, shards] = (arg('shard') ?? '0/1').split('/').map(Number);
  const mine = (t) => shards < 2 || hashOf(keyOf(t)) % shards === shard;
  const bookings = loadBookings([path.join(dataDir, 'state', 'booking.json'), ...also, extra]);
  useBookings(bookings);
  let checked = {};
  const started = stamp();
  // Tried with nothing proven below the graph: kept TRIED_HOURS (trips/ties.js), unless its graph price drops.
  try { checked = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(checkedFile, 'utf8'))).filter(([, c]) => Date.now() - Date.parse(c.at) < (c.price == null ? TRIED_HOURS : TIE_HOURS) * 3600e3)); } catch {}
  let tiers = [];
  let tieQueue = { itins: [], tried: [] };
  try { const q = JSON.parse(fs.readFileSync(arg('queue'), 'utf8')); tiers = Array.isArray(q) ? [q] : q.tiers ?? []; if (q.ties) tieQueue = q.ties; } catch {}
  const all = bookingCandidates(tiers, () => null, bookings, homes);
  const nBoard = tiers.length > 1 ? bookingCandidates([tiers[0]], () => null, bookings, homes).length : all.length;
  console.log(`booking runner: ${bookings.size} prices under the age limit, ${tiers.map((l) => l.length).join(' + ')} queued, ${all.length} to check (${nBoard} the board's)`);
  // Why each is due, and for the filters' the ones a run reaches (the first ~900, in queue order):
  // are the same tickets asked again while others wait?
  console.log(`booking runner, board due: ${dueLine(all.slice(0, nBoard), bookings)}`);
  // Since each ticket's last booking page, at the run's start: the catch chance for a sale only a
  // booking page shows is about the share under 6 h / 12 h.
  console.log(`booking freshness, board: ${freshLine(tiers[0] ?? [], bookings, homes)}`);
  if (tiers[1]) console.log(`booking freshness, filters: ${freshLine(tiers[1], bookings, homes)}`);
  console.log(`booking runner, filters due: ${dueLine(all.slice(nBoard), bookings)}; the first 900 of them: ${dueLine(all.slice(nBoard, nBoard + 900), bookings)}`);

  const egress = await fetch('https://api.ipify.org').then((r) => r.text()).catch(() => '?');
  const b = await openBrowserThread({ lean: true });
  // The canary (gflights/booking.js) at the start and with each window: which seller list this IP gets.
  let view = await canary((t) => b.bookingSellers(t));
  console.log(`booking runner: exit IP ${egress}; canary ${view}`);
  // Page times, and progress every 5 min: at 0.70 a second (5:05 pm, 2026-11-12) it ran at half
  // the build pass's 1.45, on the same kind of runner.
  const ms = []; let bad = 0; const t0 = Date.now(); let phase = 'board'; const why = {};
  const q = (p) => { const v = [...ms].sort((x, y) => x - y); return v.length ? Math.round(v[Math.floor(p * (v.length - 1))] / 100) / 10 : '-'; };
  // An IP gets the full seller list for ~400-450 pages, then short until it rests (10:05 pm
  // Vancouver, 2026-11-12: full for 15 min, rejected from 20, short by 35; full again an hour on).
  // So pages are held while the canary isn't full (asked every 2 min), what's checked meanwhile in
  // the ties' searches is marked short, and pages are paced (--gap ms between starts: is it the rate?).
  const isFull = () => view.startsWith('full');
  // Google gives a session the full seller list for ~500 booking pages, then short; a new session on
  // the same IP is full again (1:05 pm Vancouver, 2026-11-13: short at 29 min in the runner's, full
  // in a new one). So a new session every --session-pages, and at once when the canary reads short.
  const sessionMax = Number(arg('session-pages', 300));
  let sessionPages = 0; let renewing = null; const renewals = { pages: 0, short: 0 };
  const renew = (why) => (renewing ??= b.renew().then(() => { renewals[why]++; sessionPages = 0; }, (e) => console.log(`  new session failed: ${e.message}`)).finally(() => { renewing = null; }));
  let held = 0; let holdFrom = null; // wall-clock time held (the pages wait together)
  // A short reading is asked again 30 s on before pages are held: single short readings came and went
  // within a check (11:05 pm Vancouver, 2026-11-12: 3 of them, and 14 min held).
  const ask = () => canary((t) => b.bookingSellers(t));
  const watch = setInterval(async () => {
    let v = await ask();
    if (!v.startsWith('full') && isFull()) {
      await sleep(30e3); v = await ask();
      // Short twice: the same page in a new session (no cookies from this one), same IP. Full there:
      // the session's limit, so pages go on in a new one; short there too: the IP's, pages held.
      if (!v.startsWith('full')) {
        const f = await canary((t) => b.freshSellers(t));
        console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: canary short in this session (${sessionPages} pages); in a new session on the same IP: ${f}`);
        pacer.signal('canary short');
        if (f.startsWith('full')) { await renew('short'); v = f; }
      }
    }
    if (v !== view) console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: canary ${v}`);
    view = v;
  }, 2 * 60e3);
  const gate = async () => {
    while (!isFull() && Date.now() < until) { if (holdFrom == null) pacer.signal('held'); holdFrom ??= Date.now(); await sleep(15e3); }
    if (holdFrom != null) { held += Date.now() - holdFrom; holdFrom = null; }
  };
  // The pace: a control step every 15 s (cores busy from os.cpus(), held time in the window), one
  // `pace:` line a minute, the summary at the end. Pages' outcomes come from `timed`.
  const cpuNow = cpuMeter(); const os = require('node:os'); let heldSeen = 0; let paceN = 0; let cpuSum = 0; let cpuN = 0;
  const heldNow = () => held + (holdFrom != null ? Date.now() - holdFrom : 0);
  const paceTick = setInterval(() => {
    const cpu = cpuNow(); cpuSum += cpu; cpuN++;
    const h = heldNow(); const act = pacer.tick({ cpu, heldMs: h - heldSeen }); heldSeen = h;
    if (/^back off|^signal/.test(act)) console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min: pace ${act} → gap ${pacer.gap} ms, ${pacer.slots} slots`);
    if (++paceN % 4 === 0) console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min (${phase}): ${pacer.minuteLine({ load: os.loadavg()[0], cpu, cpus: os.cpus().length })}`);
  }, pacer.o.interval);
  const tick =setInterval(() => { console.log(`  ${Math.round((Date.now() - t0) / 60e3)} min (${phase}): ${ms.length} booking pages (${bad} errors), ${(ms.length / ((Date.now() - t0) / 1000)).toFixed(2)} a second, page ${q(0.5)} s median, ${q(0.9)} s p90; this window: ${win.long} long-haul pages, ${win.wide} with 6+ sellers, ${win.gone} without the listed offer, ${win.errors} errors; canary ${view}; held ${Math.round(held / 60e3)} min so far; ${renewals.pages + renewals.short} new sessions, ${sessionPages} pages in this one`); win = { long: 0, wide: 0, gone: 0, errors: 0 }; }, 5 * 60e3);
  // Per 5-min window, long-haul pages only (hops list few sellers anyway): how many had 6+ sellers,
  // and how many lacked the listed offer. Does the short seller list come on as an IP's pages pile
  // up? (7:05 pm Vancouver, 2026-11-12: errors 0 in the first 5 min, 246 by 40; 2,362 of 2,859
  // pages had 1-5 sellers; haleiwa saw 5 at 5:50 pm and 10 at 8:05 pm on the same page.)
  let win = { long: 0, wide: 0, gone: 0, errors: 0 };
  let renewWait = 0; // slot ms waiting on a new session
  const timed0 = async (t) => { if (renewing) { const tr = Date.now(); await renewing; renewWait += Date.now() - tr; } if (++sessionPages >= sessionMax) renew('pages'); const t1 = Date.now(); try { const r = await b.bookingSellers(t); ms.push(Date.now() - t1); pacer.record({ ok: true, ms: Date.now() - t1 });
    if (homes.includes(t.from) || homes.includes(t.to)) { win.long++; if (r.length >= 6) win.wide++; if (!t.guess && listedOf(t) && r[0] && r[0].price > listedOf(t) * 1.03) win.gone++; }
    return r; } catch (e) { bad++; win.errors++; ms.push(Date.now() - t1); pacer.record({ ok: false, ms: Date.now() - t1, rejected: Number(/\((\d+) rejected\)/.exec(e.message)?.[1] ?? 0) }); const w = String(e.message).replace(/\d+/g, 'N').slice(0, 60); why[w] = (why[w] ?? 0) + 1; throw e; } };
  const timed = timed0;
  const pass = async (name, itins, end, listedHours = null, hold = null) => {
    if (!itins.length || Date.now() >= end) return;
    const s = await bookingPass(itins, timed, bookings, { until: end, pages, inCabin, gate, short: () => !isFull(), pacer, listedHours, primary: homes[0], hold });
    console.log(`booking runner, ${name}: ${s.checked} of ${itins.length} checked, ${s.cheaper} cheaper than listed, ${s.none} with no seller in its cabin, ${s.failed} failed, ${s.left} left; ${Math.round(s.ms / 1000)} s (${(s.checked / Math.max(1, s.ms / 1000)).toFixed(2)} a second)`);
    console.log(`booking runner, ${name}: ${passLine(s)}`);
    console.log(`booking runner, ${name}, pages by ticket: ${Object.entries(s.by).map(([k, b]) => `${k} ${b.pages} (${Object.entries(b).filter(([w]) => w !== 'pages').map(([w, n]) => `${n} ${w}`).join(', ') || 'nothing found'})`).join('; ') || 'none'}`);
  };
  try {
    // The board's held by group (bookings.js BOARD_HOURS: YVR business every 3 h, economy 6 h; YYJ's 8 / 12 h).
    if (shards > 1) console.log(`booking runner: shard ${shard + 1} of ${shards}, ${all.slice(0, nBoard).filter(mine).length} of the board's ${nBoard} and ${all.slice(nBoard).filter(mine).length} of the filters' ${all.length - nBoard}${shard ? '; the unchecked dates on shard 1' : ''}`);
    await pass('board', all.slice(0, nBoard).filter(mine), until, null, boardHold(homes));
    phase = 'unchecked dates';
    // One runner's (their --checked file is one).
    if (shard === 0) await ties(Math.min(until, Date.now() + TIES_MS));
    phase = 'filters';
    // Not those booked in this run already (the board's, the unchecked dates').
    // The filters' tickets due, in order: listed at a new price since its check (where a sale
    // shows first), then never checked, then longest since its check; the queue's order (cheapest
    // first) within each. In queue order alone a run's ~900 pages went to the front of the queue
    // as it came due again (every 3 h where a page lacked the listed offer), and 8,184 of 14,554
    // tickets had no check in 48 h (10:05 pm Vancouver Nov 15) at ~21,000 filter pages a day.
    // Other outbounds after every own ticket ('a' < 'b'), but for a listed-price move ('0'): this
    // sort undid bookingCandidates' order (other outbounds last, Nov 18), and they took 861 of 1,984
    // filters pages for 49 under their ticket's price, own flights 628 of 1,123 below listed (Nov 23).
    const last = (t) => { const l = bookings.has(keyOf(t)) ? '0' : bookings.prev?.get(keyOf(t))?.at ?? '1'; return l === '0' ? l : `${t.alt ? 'b' : 'a'}${l}`; };
    const ordered = (keep) => all.slice(nBoard).filter((t) => keep(t) && !(bookings.get(keyOf(t))?.at >= started))
      .map((t, i) => [last(t), i, t]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1])).map((x) => x[2]);
    // From the tail: the own tickets' end first, other outbounds still last.
    const fromTail = (l) => { const isAlt = (t) => t.alt && last(t) !== '0'; return [...l.filter((t) => !isAlt(t)).reverse(), ...l.filter(isAlt).reverse()]; };
    const filters = ordered(mine);
    console.log(`booking runner, filters in order, the first 900: ${dueLine(filters.slice(0, 900), bookings)}`);
    // YVR's every 6 h, YYJ's 12 h (bookings.js FILTER_HOURS); the hops as before.
    await pass('filters', filters, until, FILTER_LISTED_HOURS, boardHold(homes, FILTER_HOURS));
    // Time left on a later shard: the first shard's filters from their tail, the end it doesn't
    // reach (it does the unchecked dates too: ~300 of its filters left a run while shard 2 sat
    // idle its last ~5 min, Nov 19 8:05 pm). The two meet near the middle; a ticket both check costs a page.
    if (shard > 0 && Date.now() < until - 60e3) await pass("filters, the first shard's from its tail", fromTail(ordered((t) => !mine(t) && hashOf(keyOf(t)) % shards === 0)), until, FILTER_LISTED_HOURS, boardHold(homes, FILTER_HOURS));
  } finally {
    clearInterval(tick); clearInterval(watch); clearInterval(paceTick);
    console.log(`booking runner, ${pacer.summary()}; cpu averaged ${(cpuSum / Math.max(1, cpuN)).toFixed(1)} cores`);
    // Where the page slots' time went (page-stats.js lines, then the slot split): pages, waiting on a
    // new session, held for the short list; the rest is the gap, work between pages and idle.
    const t = await b.tally().catch(() => null);
    for (const line of t?.pages ?? []) console.log(`booking runner, ${line}`);
    const avgSlots = pacer.avgSlots(); // the slots the pace allowed, averaged over the run
    const slotMs = avgSlots * (Date.now() - t0);
    const share = (x) => `${Math.round((100 * x) / slotMs)}%`;
    const inPages = ms.reduce((x, y) => x + y, 0);
    console.log(`booking runner, slot time (${avgSlots.toFixed(1)} slots × ${Math.round((Date.now() - t0) / 1000)} s): pages ${share(inPages)}, waiting on a new session ${share(renewWait)}, held for the short list ${share(avgSlots * held)}, gap/between pages/idle ${share(slotMs - inPages - renewWait - avgSlots * held)}`);
    await b.close();
  }
  console.log(`booking runner: pages held ${Math.round(held / 60e3)} min for the short list; canary at the end ${view}; new sessions ${renewals.pages} at ${sessionMax} pages, ${renewals.short} on a short canary`);
  console.log(`booking runner: page errors by kind: ${Object.entries(why).sort((x, y) => y[1] - x[1]).map(([w, n]) => `${n}× ${w}`).join('; ') || 'none'}`);
  saveBookings(extra, bookings);
  if (checkedFile && shard === 0) fs.writeFileSync(checkedFile, JSON.stringify(checked));

  // 2. Date pairs the board never checks: their flights searched beside the scrape on the sweep's
  // runner (trips/ties.js searchTies, the queue's `ties`), their booking pages here.
  async function ties(end) {
    const at0 = stamp();
    for (const k of tieQueue.tried ?? []) checked[k] ??= { price: null, at: at0 };
    const byTie = new Map();
    // Skipped only when checked since this queue was built: the sweep queues a pair that was checked
    // before when its graph price dropped (build-trips.js `dropped`), and skipping those left 150+ "due
    // early" pairs searched each run and none booked (7-26 pages a run from 7 pm Vancouver, Nov 22).
    const builtAt = Date.parse(tieQueue.at ?? '') || 0;
    for (const t of tieQueue.itins ?? []) { const c = checked[t.tie]; if (c && !(Date.parse(c.at) < builtAt)) continue; if (!byTie.has(t.tie)) byTie.set(t.tie, []); byTie.get(t.tie).push(t); }
    const st = { searched: byTie.size, flown: byTie.size, pages: 0, proven: 0, cheaper: 0, best: null, unpriced: 0, above: 0, ratios: [], bands: {} };
    const list = [...byTie.keys()];
    if (!list.length || Date.now() > end - 60e3) { console.log(`booking runner, unchecked dates: ${list.length} date pairs with flights queued`); return; }
    const itins = [...byTie.values()].flat().filter((t) => !bookings.has(keyOf(t)));
    const s = await bookingPass(itins, timed, bookings, { until: end, pages, inCabin, gate, short: () => !isFull(), pacer, primary: homes[0] });
    st.pages += s.checked;
    for (const [tie, group] of byTie) {
      const t = group[0];
      // Not reached, or checked on the short list (agency fares missing): left for the next run.
      if (!group.every((x) => bookings.has(keyOf(x))) || group.some((x) => bookings.get(keyOf(x)).short)) continue;
      {
        const at = stamp();
        const p = provenPrice(t, group, bookings, keyOf);
        // Tried, nothing proven (no flights, or no seller in its cabin): not tried again for TIE_HOURS; never planned with.
        const was = t.graph ?? t.price;
        // Only a price below the graph's goes to the planner: one above may be the short seller
        // list (no listed price to hold a guessed pair to), and the graph's then stands.
        if (p == null) st.unpriced++; else st.ratios.push(p / was);
        // By days out: booked/graph went 0.95 → 3.15 median from one run to the next (9:05 → 10:05 pm
        // Vancouver, Nov 13), the 72 h hold leaving the far-out pairs: are those agency-less?
        const out = Date.parse(t.date) - Date.parse(at0);
        const band = out < 150 * 864e5 ? '<150 d' : out < 300 * 864e5 ? '150-300 d' : '300+ d';
        const bs = (st.bands[band] ??= { n: 0, below: 0, none: 0, ratios: [] });
        bs.n++; if (p == null) bs.none++; else { bs.ratios.push(p / was); if (p < was) bs.below++; }
        if (p != null && p >= was) st.above++;
        // `graph`: the graph's price when tried; lower since, it's due again at once (build-trips.js).
        if (p == null || p >= was) { checked[fareKey(t)] = { price: null, at, graph: was }; continue; }
        st.proven++;
        if (p < was) { st.cheaper++; if (!st.best || was - p > st.best.save) st.best = { save: was - p, what: `${t.from}⇄${t.to} ${t.cabin} ${t.date}/${t.ret} graph $${was} → $${p}${bookings.get(keyOf(t))?.seller ? ` (${bookings.get(keyOf(t)).seller})` : ''}` }; }
        checked[fareKey(t)] = { price: p, at, searched: at, graph: was };
      }
    }
    console.log(`booking runner, unchecked dates: ${list.length} date pairs with flights queued (searched beside the last scrape), ${itins.length} itineraries; ${st.pages} booking pages, ${st.proven} proven below the graph, ${st.above} at or above it, ${st.unpriced} with no price in the cabin (failed, partial or none)${st.ratios.length ? `; booked/graph median ${st.ratios.sort((x, y) => x - y)[Math.floor(st.ratios.length / 2)].toFixed(2)}` : ''}${st.best ? `; most: ${st.best.what}` : ''}`);
    const med = (a) => (a.length ? a.sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2) : '-');
    console.log(`booking runner, unchecked dates by days out: ${Object.entries(st.bands).map(([b, v]) => `${b} ${v.n} pairs, ${v.below} below the graph, ${v.none} unpriced, booked/graph median ${med(v.ratios)}`).join('; ')}`);
  }
})().catch((e) => { console.error(`booking runner: ${e.stack}`); process.exit(1); });
