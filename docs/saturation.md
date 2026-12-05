# Saturation: where each run's checks go

Goal: every board cell and every filter-view ticket proven against a real flight list and a real
booking page, with a recheck soon after its listed price moves. Two runners only (two IPs); no
more runners or VPN configs. Times are Vancouver (UTC−7).

## Check-in (Dec 5, 2 pm; read this first, the Nov 19 one below is history)

`node scripts/run-stats.mjs 12`. Live since Dec 5 noon:
- **Walk holds:** the trip a cell showed last build ranks 3% better (`STICK`), and dates already searched rank 1% better (`STICK_CACHED`).
- **Held flights:** a ticket's last outbound costs 3% less in the flight choice, and its last return stays while it connects no worse (`derived/shown-trips.json.gz`).
- **Checks beside the scrape:** prefetch only.

Measured (the 12:05 pm build, the first with `STICK_CACHED`; the 1:05 pm build, the first with the holds, against the builds before):

| Per build | Before (Dec 4-5) | 12:05 pm | 1:05 pm |
|---|---|---|---|
| Cells moved to another trip | ~239k | 239k | 143k (242k kept the shown trip; 11.7k of those over a trip 1.3% cheaper, median) |
| Walk time | ~980 s | 979 s | 716 s |
| Flips in the booking queue (board / filters) | 251-279 / 363-395 | 241 / 363 | 213 / 255 |
| New tickets in the booking queue (board / filters) | ~1,800-2,100 / ~3,200-4,200 | 1,814 / 3,219 | 1,964 / 3,137 |
| New search lookups | 3,263-4,366 | 2,785 | 2,986 |
| Search backlog after the build | 8,536-9,755 | 8,283 | 7,794 (first fall) |

- The holds work on cells, but booking churn barely moved.
  - **Flips:** the ones left are all "not planned now". The last trip isn't a candidate this build at all, so a stronger hold won't keep it, and `STICK` stays 3%.
  - **Where churn comes from:** other dates on the route (~1,500 a build), board↔filter tier moves (~1,170, which cost no page), and other outbound flights on the same dates (~970). The last group is Google listing other flights, not our pick.
- **Booking today:** every due ticket is checked each run (0-33 left), at ~4,360 pages a run. The filter order already fits capacity: listed price moved, then never checked, then oldest check.
- **Via-only searches:** a 72 h rule wouldn't save anything. The search runner already starts ~980 board refreshes a run against ~15 via refreshes.

Sale catch now: share booking-checked within 6 h / 12 h, the 1:05 pm build (the 12 runs before, in brackets):

| | board | filters |
|---|---|---|
| YVR J | 96 / 98 (81-98 / 94-100) | 86 / 93 (58-86 / 83-94) |
| YVR Y | 95 / 99 (80-95 / 90-99) | 86 / 93 (72-86 / 84-93) |
| YYJ J | 68 / 95 (61-71 / 90-96) | 60 / 91 (46-60 / 84-93) |
| YYJ Y | 60 / 91 (42-60 / 78-96) | 57 / 88 (44-61 / 77-93) |

Projections. These are estimates: demand scales with departure days (60 of 182 have fares, +1 a day). Measured churn is unchanged, so the drop I estimated for the holds is not counted.

| Per run | Now (60 d) | ~Dec 26 (~81 d, ×1.35) | Full window (182 d, ~Apr 2027, ×3.03) |
|---|---|---|---|
| Booking pages due | ~4,620 | ~6,200 | ~14,000 |
| Booking capacity | ~4,400-4,600 | same | same |
| Searches to keep 24/48 h fresh | ~920 | ~1,240 | ~2,790 |
| Search supply | runner ~1,360, plus the build's ~560 plain and ~280 browser pages, plus ~300 beside the scrape | same | same |
| Booking queue cap (20,000) left out | ~2,500 | ~7,000 | ~52,600 |

Expected catch within 6 h / 12 h:

| | ~Dec 26 | Full window |
|---|---|---|
| Board YVR | ~90-95 / 95+ | ~85-95 / 95, if the board fits (board alone ~3,500 pages a run) |
| Board YYJ | ~60-70 / 90 | ~50-65 / 80-90 |
| Filters YVR | ~65-80 / 85-90 | ~15-25 / 25-40 (48 h ~70-85) |
| Filters YYJ | ~45-55 / 75-85 | below that, and most fall outside the queue cap |

- **Searches:** stay ahead until ~100 days. Then the board refresh stretches toward ~30-40 h, and a 20%+ sale that Google lists still shows at the next search of its date.

Open levers at the full window, biggest first:
1. **Queue cap.** The board alone (~25k tickets at 182 days) passes the 20,000 cap. This is the build's memory and size limit, and filters outside it are never booking-checked.
2. **Unplanned flips.** Keep last build's shown trip as a candidate while its fares still exist. Worth ~400 tickets a build, ~10% of churn.
3. **Search waste.** ~14.5k plain searches a day are fresh for dates the next build didn't use ("route used, other dates"), plus ~5k full lists where the plain form was used.
4. **Booking pace: not a lever.** The 1.1 s floor (`--gap-min`, sweep.yml) is Google's hourly per-IP limit. One IP was rejected after ~1,100 pages at 1.2 a second (Dec 4). So ~4,400-4,600 pages a run is the ceiling for two IPs, and every booking saving has to come from fewer tickets due.

## Check-in (written Nov 19, 10 am; history)

`node scripts/run-stats.mjs 24` (Vancouver time). Its "Agency-only sale caught" table is the
goal metric: per group, the share of board (b:) and filters (f:) itineraries booking-checked
within 6 h / 12 h at a booking runner's start, ≈ the chance of catching a sale only a booking page
shows. Last column: the search runner's good searches / Google's rejections.

Where it stood (9-10 am Nov 19), with what's live from the 11:05 am run:

| | 6 h | 12 h |
|---|---|---|
| board YVR J | 56-63% | 96-98% |
| board YVR Y | 65-71% | 95% |
| board YYJ J / Y | 50-60% / 39-46% | 77-86% / 74-79% |
| filters YVR J / Y | 26-30% / 34-35% | 83-88% / 77-81% |
| filters YYJ J / Y | 32% / 33% | 68-70% / 68% |

- c2b498904 (11:05 am Nov 19): the board's "no listed offer, price applied" and "no seller in
  its cabin" pages held by group (were 12 h); filters held by group, YVR 6 h, YYJ 12 h (were
  12 h, 24 h at listed), on the second booking runner's spare time (slots ~42% idle, filters at
  0 left). Expect board YVR J 6 h → ~80%+, filters YVR 6 h → ~60%+. If the filters show
  thousands left again (`booking runner, filters: N of M checked, … L left`), the holds
  overran capacity: lengthen FILTER_HOURS (bookings.js).
- Board 6 h misses after that are mostly tickets new to the board (`board due: N never
  checked`, ~160 a run): a new trip can't be fresher than its first check.

Open, in order:
1. Search output: 155-1,176 good searches a run (avg ~650), Google rejecting 300-500 a run,
   lows overnight (2-6 am). Backlog 4,900 → 6,479 overnight Nov 18-19. Planned: browser
   searches on the two booking machines in their idle time (each its own IP; three writers to
   merge into the search extra). Check `[search] search runner: errors by kind` and `more flights`.
2. Plan churn: ~450-630 a build "new lookup, searched before (stale)" in `search backlog flow`;
   via view lookups are most of the stale pile (`search demand by view`).
3. YYJ economy and filters YYJ at ~70% / 12 h: fine per Brennan's priorities unless capacity is spare.

## Capacity at the full window (Dec 4; `run-stats.mjs 24` prints this as "Demand vs capacity")

The window is 182 departure days; 59 have fares, +1 a day to ~April 2027. Per loaded day (build
log `scaling:`): board ~127.6 itineraries, filters ~253, ~2,743 tickets planned, ~580 searches
used. So by April: ~3.1x today (board ~23k, filters ~46k, ~105k searches used).

Telemetry (24 runs, Dec 3 12:05 - Dec 4 11:05 am):
- Booking: ~3,290 pages a run over two runners (board 1,091, unchecked dates 176, filters 2,020),
  each at exactly 0.65 a second = 1 / the 1.5 s gap. Slots 3 x 2,565 s: 65% in pages, 35% in the
  gap, 0% held, 0% waiting on a session. Page median 2.4-2.5 s (nav 0.5, sellers 1.8), p90 4.7-5.1 s;
  renderer CPU 0.8-1.1 s a page; images/fonts/media already aborted (lean context). Machine load
  1.4 of 4 (max 2.7), booking process 60% of one core. So the pace was the gap, not CPU or Google.
- Board: 0 left; filters 1,208 + 1,715 left a run (due and unreached), 2,419 more past the 20,000
  queue cap. Pages due at a run's start ~5,200 (done + left), capacity 3,290 = 63%; at the full
  window ~16,100 due: 20%.
- Search runner: 7 slots, 1,334 searches (0.52 a second), slots 90% in pages, 9% in the 1.5 s gap;
  page 10.5 s median (reply wait 5.5, "more flights" 3.6; Google-latency bound), renderer CPU 2.9 s
  a page; machine CPU 1.95 of 4 cores (load avg 5.0, peaks 10). Rejected replies took ~37% of page
  time (rejected 1.09M ms, reloads 1.25M ms of ~6.3M; the Google-blocking agent's). Demand: ~915
  searches a run to keep everything at 24/48 h, ~2.8k at 182 days; the runner does ~1,370 + the
  build's ~100 browser pages. Backlog +51 a run (the queue file is capped at 8,000 = SEARCH_QUEUE_MAX,
  and "left out of time" 9,949 is the build's count; the head 2,000 is the runner's reach).
- Not a deadline-drop bug: the runner stops starting pages at `until - 30 s` (43 min after its
  start), its queue's tail is served stale; nothing is lost between the build deadline and the runner.

Changes (sweep.yml, unverified until the next runs; each has the log line that judges it):
1. Both booking runners: 3 slots / 1.5 s gap → 4 slots / 1.0 s gap (up to 1.0 a second, ~2,500
   pages a runner, +50%; ~2 cores). Judge by `booking runner, slot time` (pages busy ~60-80%),
   `pages held N min for the short list`, `new sessions ... on a short canary`, `load (1 min)
   average`, and the pages/second in `booking runner, filters:`. Held > ~5% or short canaries
   rising → back to a 1.25 s gap (Google's rate, not ours).
2. Search runner: 7 slots / 1.5 s → 9 slots / 1.1 s (up to 0.68 a second, +30%, ~2.4 cores).
   Judge by `search runner: N of M searched` (a second), `more flights {ok...rejected}`: more *ok*,
   not just more rejected; `search machine: load`, page median (10.5 s). Else back to 7 / 1500.

Still short at the full window (needs the numbers above next run before more):
- Booking: even 2 x 2,500 = 5,000 against ~16,000 due at 182 days. The levers left are fewer
  checks per itinerary, not coverage: (a) holds by group are the catch rate, kept; (b) 4,386 of 4,573
  filters tickets checked 12-48 h ago were listed at the same price (rechecked on the hold); a
  per-ticket rule (unchanged listed price and the last page showing the listed offer → the longer
  hold) would cut pages but loses the agency-only catch for those: Brennan's call, not made here.
  (c) the 20,000 queue cap (2,419 left out now, ~49k at 182 days) is the build's memory/size limit
  (the other agent): the filters the booking runners never see are outside the catch table.
- Search: 9 x 1.1 s is ~1,650 a run against ~2.8k. Next levers: rejected replies (~37% of page
  time) and the "more flights" step (25% of time, a cheaper row on 30 of 962 pages), the search work
  on the booking machines' idle time (each its own IP; rejected: the booking IP's seller list is the
  product, and the search load shares the IP's limit; would need `--shard` and three writers merged
  in loadSearches), skipping searches whose inputs didn't change.

## Adaptive pacing (Dec 4, unverified until the next runs)

Fixed gaps were guesses, so both runners now pace themselves (`scraper/src/pacer.js`, AIMD; the
workflow's `--pages`/`--gap` are only the start). Every 15 s: gap x0.92 (or +1 slot when slots limit
the rate) while pages succeed, cores busy < 3.0 and page time < 1.4x its best; gap x1.5 on page errors
(25%), rejected replies (60%), pages listing nothing that listed before (search), page time 2x,
cores > 3.7, a short canary or held pages (booking). Bounds: gap 400-3000 ms; slots to 8 (booking)
and 14 (search); `--adapt 0` keeps it fixed. CPU is cores busy from `os.cpus()`, not the 1-min load
average (search runs at load 5 on 2 cores). Logs: a `pace:` line a minute and `pace summary:` at the
end of each runner (gap min/median/max, % at floor, back-offs by reason); `run-stats.mjs` prints
them as "Adaptive pace per runner". Read it first: back-offs by canary/held/rejects mean Google's limit
(set `--gap-min` to the settled median); by cpu/slow pages the machine. Seller-list canary, sessions
and holds are unchanged.

## The three jobs (`.github/workflows/sweep.yml`)

| Job | IP | Does |
|---|---|---|
| `sweep` | .135 | scrape (price graphs), warm checks (search pages ≤ 300 days out, inline), off-board date pairs, build, alerts |
| `booking` | .74 (4 vCPUs, ~2 physical cores) | booking runner (`--pages 3 --gap 1500 --session-pages 300`), 43 min; the search runner shared this machine until Nov 17 |
| `search` | ProtonVPN CA#123, secret `PROTONVPN_WG_CONF_SEARCH` (from Nov 17, 11:05 am) | search runner (`--pages 7 --gap 1500 --session-pages 300`: browser searches the build ran out of time for, mostly > 300 days out, from the build's queue), 43 min; `search machine:` CPU and load lines at the end |

The build writes `.booking-queue.json` (board, then filters) and `.search-queue.json` (most
wanted first, at most 8,000, plus the build's lookups as `used`). The next run's booking job works
through them; the next build merges the search runner's rows (`--search-extra`) and leaves the
first 1,000 of the queue the runner is working to it (`--runner-queue`, RUNNER_REACH).

## Handoff: state and open bugs (9 pm Nov 14)

Standing rules (from Brennan): no guessed prices, everything proven; a saturation shortfall is a
bug, never accepted as a trade-off; catch every sale (filters may run on a looser schedule, never
less coverage); two runners only, no more runners or VPN configs; quote runs and ETAs in Vancouver
time, from `node scripts/run-stats.mjs N` over several runs on one config, never one run's delta;
add telemetry before tuning or estimating (wrong ETAs and wrong root causes came from guessing
without it, more than once, including on Nov 14).

### Where it stands (`run-stats.mjs 8`, 1:05-8:05 pm Nov 14)

| Measure | Now | Trend a run | Done at this rate |
|---|---|---|---|
| Board cells booking-checked | 100% every run (427-666) | | |
| Board tickets fresh (booking page < 12 h) | 3,186 of 4,039 | flat | never |
| Filter tickets fresh | 4,783 of 14,304 | +30 | ~Nov 28 |
| Search backlog (browser searches left out of time) | 9,868 (~12,000 the morning of Nov 14) | −94 to −131 | ~Nov 18-19 |
| Hidden board cells (return not searched) | 1,526 | −16 to +11 by window | not reliably falling |
| Searches looked up a build / fresh at lookup | ~19,300 / ~7,700 | flat | |
| Booking pages a run | ~1,600 (board ~580, unchecked dates ~230, filters ~790) | | needs board ~340 + filters 590-1,180 + unchecked dates |
| Search runner pages a run | 630-890 (median page 14.6-18.7 s) | | |
| Lost "more flights" lists a run | 0-31 | | |

### Review, Nov 15 (read before the list below)

- **Fixed: searches never made and asked for past the search deadline were dropped, not queued.**
  `details.js` `once()` returned "out of time" without reaching `inPage`, the only place that
  filled `cache.wanted` (the runner's queue). Six runs to 8:05 pm Nov 14: the queue was 97.6-99.96%
  refreshes of stale searches (9,855 of 9,868), while 477-764 returns and 287-418 checks never
  searched were dropped a build. Hidden cells could only be searched by the sweep's own 105-141
  pages before the deadline. Now queued at their own priority (ahead of refreshes), tallied
  `wantedLate`. This is bug 1 below; its "returns run at RETURN_PRIO" is wrong: a kept cell's
  returns already run at the cell's rank (`build-trips.js` returnsFor call).
- **The cell walk outruns the deadline:** the build's checks take 650-750 s, 210-500 s of it past
  the search deadline (warm pass 650-975 s more), single-threaded over ~247,000 cells. Open.
- **Hypothesis for bug 2, being measured:** a listed price replaces the graph's for 24 h
  (`CHECKED_HOURS`), renewed only while its search is fresh and looked up. A date that lists above
  its graph price is left by the plan, its listed price runs out 24 h on, the graph's is back and
  the date is walked again (stale by then). `search churn` now starts with how many fares' listed
  prices ran out since the last build and how many of them were new lookups. If confirmed, the
  decision (Brennan's) is whether a listed price stands while its search is still served.

- **After the fix, 12:05-2:05 pm Nov 15:** the queue holds ~1,000 never-searched searches (was
  4-259) and the runner's rows are 100% newer than the cache's (was 66-70%). Hidden cells did not
  fall in two runs (1,643 → 1,910 → 1,954): too early to read, since a search queued by build N is
  made in run N+1 and merged in run N+2, and a cell needs its check and then its return, so ~4
  runs from first wanted to shown. Never-searched lookups stay ~1,100-1,300 a build although the
  runner makes ~600 of them a run: about as many new ones arrive an hour as the runner can make.
- **The 24 h listed-price loop is ruled out:** 133-241 fares' listed prices ran out a build, 5-10
  of them new lookups, of 1,400-1,800 new lookups.
- **"Hidden board cells" covers every view** (`dropUnlisted` walks the board and all via views,
  month and length cells, long-haul caps). From 4:05 pm Nov 15 `priced as listed` ends with where
  they are, and `search queue` splits its never-searched by board cells, via cells, long-haul caps.

- **3:05-5:05 pm Nov 15, the fix four runs in:** cells hidden with no flights checked 1,403 →
  849 → 213 → 267; never-searched in the queue 1,018 → 536-695 (the runner makes 733-811 a run,
  so all of them, then refreshes); backlog 11,187 → 10,073. Hidden as "return not searched" still
  1,461-1,607, and now split: **board overall 49-50** (month 49-50, length 143-159), via 1,200-1,370.
  The board's queue share is 43-50 never-searched a build. Open questions, logged from 6:05 pm:
  why those board searches weren't made in the build itself (`board searches never made, left for
  the runner`: asked past the deadline, no page free, or left to the runner), and how each kept
  trip's return search ended (`return searches for kept trips ended`: a list that came back with
  no return that fits leaves the cell hidden as "return not searched" with nothing queued).

- **6:05-9:05 pm Nov 15:** hidden with no flights checked 6-58; never-searched in the queue
  31-62 (1 for the board); the walk 12-111 s past the deadline (was 400-700). The ~1,050 cells
  still hidden as "return not searched" all had their return searched: the list held none that
  fits (`return searches for kept trips ended`: ~1,000 "no return fits" a build). Why
  (`returns with none that fits`): 934 a long-haul ticket whose returns, with that outbound
  chosen, all leave before the flight before lands (e.g. YVR-JKT J out PR117+PR535: its 3 returns
  leave CGK 01:20, the hop in lands 12:30); 63 an Asia return landing too late for the next flight.
  The check had passed the trip on a return guessed from the one-way list home.
- **Fixed from 10:05 pm Nov 15** (first build: hidden 1,056 → 380, board overall 6)**:** such an outbound is passed over for the next that connects
  (`details.js` pickFlights, OUT_TRIES; its returns searched in turn, each step a search the
  runner makes: ~2 runs); none left, the trip doesn't connect and the cell walks on. Logged as
  `outbounds passed over`. Not done for the long-haul filter's trips (`capped`).

### In progress, night of Nov 15-16 (Brennan: read the runs through the night, then make the fixes)

Pushed 11:36-11:45 pm Nov 15, live from the 12:05 am Nov 16 run; nothing below measured yet.

| # | Open issue | Known at 10:05 pm Nov 15 | Log line to read | Fix if it shows |
|---|---|---|---|---|
| 1 | Hidden cells | 380 (board overall 6), 181 never-searched queued | `priced as listed … where:`, `outbounds passed over`, `return searches for kept trips ended` | should fall ~2 runs a step; if it floors, read `returns with none that fits` |
| 2 | Stale searches | ~10,300 of ~19,700 used are > 24 h old, flat | `search demand by view` (board / via only / caps only, stale ages), `search queue in order`, `search runner, started by view` (from 1:05 am) | if the board's stale is small and the runner reaches all board refreshes: the board is saturated on searches and the rest is via demand (looser schedule allowed for filters); if the board's refreshes exceed a run's pages: order refreshes oldest first within a view, then cut demand |
| 3 | New lookups, 1,000-1,800 a build | 24 h listed-price loop ruled out | `search churn … new by kind` now ends with `for the board / a via view / a long-haul cap` | board share decides whether the board's candidate walk needs stabilising |
| 4 | Booking pages without the listed offer | 126 of 554 board pages, 260 of 875 filter pages a run; held 3 h, never a booking price | `N without the listed offer (… time running, sellers, % above listed)` in `booking runner, board:` / `filters:`; streaks need ~3 cycles (9 h) | same tickets 3+ times running on full seller lists: the listed price is not bookable. Decision for Brennan (shown price would become the dearer booked one, or the hold lengthens): do not change what is shown without asking |
| 5 | Filter tickets never reached | 8,184 of 14,554 not checked in 48 h | `booking runner, filters due:` and `filters in order, the first 900:` | reordered already (listed moved, never checked, oldest first); "not checked in 48 h" in `booking demand` should fall ~900 a run |
| 6 | Board bookings "3,125 of 4,010 fresh, flat" | runner checks every due board ticket each run (554/554) | `booking runner, board due:` | likely measured before the run's own results merge: if due = hold ran out + new itineraries + 3 h re-asks, count freshness after the merge; new itineraries ~350 a build would be the churn of #3 |

Also pushed then: the long-haul filter's trips pass over an outbound with no return that fits
(`capped`, logged `in long-haul filter trips N`); expired booking checks of every kind are kept
48 h (`bookings.js` loadBookings `keep`), so "not checked in 48 h" drops for that reason alone.
Seen, not acted on: the sweep's own build makes ~87 booking pages a run from the queue the
runner is working (likely duplicates).
Watchers print these lines after each run; `node scripts/run-stats.mjs 8` for the table.

Read at the 11:05 pm and 12:05 am runs, and what was done (3896bf46b, live from 2:05 am Nov 16):

- **2, the cause of the flat backlog: each search runner made the last runner's searches again.**
  Runner N works the queue build N-1 wrote; build N-1 ran beside runner N-1, so that queue's head
  is what runner N-1 was searching. ~800 pages a run, about half of them repeats: ~8,700 searches
  fresh of ~19,700 used, where 800 × 24 h would keep ~19,000. Fix: the booking job restores the
  last run's `.search-extra.json.gz`; the runner skips queue items it holds (under 3 h old) and
  keeps their rows. `RUNNER_REACH` 1,000 → 2,000. Log: `search runner: N of the queue searched
  by the last run, skipped`.
- **1: hidden floored at 419** (via overall 195, via month 194, board ~30); `hidden with no
  flights checked` back up 7 → 210. Never-searched searches for via views (303) and long-haul caps
  (189) sat behind the board's 4,872 refreshes in rank order. Fix: the queue is never-searched
  first (any view), then refreshes by view, oldest day first, then rank.
  `outbounds passed over` 8,400-8,900 a build, 0-4 the trip's last: nearly every one has a next
  outbound.
- 2: board demand 10,687 lookups: 5,643 fresh, 4,970 stale (1,511 at 1-2 d, 602 at 2-4 d, 619 at
  4-7 d); via only 8,966: 3,018 fresh, 5,635 stale.
- 3: new lookups 1,315-1,968 a build: 359-458 for the board, 956-1,202 for a via view.
- 5: the reorder works: the first 900 filters were 779 never checked + 121 listed at a new price.
  7,768 never checked in 48 h, ~900 a run.
- 6: a measurement lag. Board due at the build 915 (276 hold ran out, 221 never checked, 65 lacked
  the listed offer); the runner checks all due each run (621 of 621).
- Results, 2:05-4:05 am Nov 16: the runner skipped 684, then 1,057 searches its last runs had
  made (the repeats were real). Hidden cells 433 → 319 → 158 (via overall 70, via month 66, board
  length 20, board overall 1); via never-searched queued 303 → 29. Backlog 10,979 → 10,831 → 10,511.
- Booking runner made 0 pages at 2:05 am (575 of 700 at 1:05): the canary's ~$3,450 fare went at
  1:30 am ($4,613-4,618, 15 sellers) and it read "short" by price. Fixed fb04fa750: 10+ sellers is
  full too. 3:05 am 1,053 of 1,053 board, 4:05 am 625 of 625.
- Next limit, search pages: the booking job's 4 cores are full (load ~11; search 209%, booking
  120%), 630-730 search pages a run at 15-17 s (renderer CPU 4.8 s a page; "View more flights"
  36% of page time, 300 of ~800 rejected and reloaded). Inflow is never-searched ~200-600 a build
  plus ~375 an hour going stale, so refreshes get ~300-500 pages a run. The page's CPU, and why
  1,300-2,000 lookups a build are new, are what's left.
- Long-haul caps: 184-298 never searched every build though ~95 are made a run: not yet explained.
- 5:05-7:05 am Nov 16: hidden back up 158 → 290 → 624 → 603 (via overall 270, via month 268,
  board length 39, board overall 13); backlog 10,719 → 10,096 → 9,998 (board stale 4-7 d 362 → 81).
  Never-searched for via views 29 → ~250 a build, long-haul caps ~220, all started by the runner
  the next run (485 of its 691 pages at 7:05). So hidden ≈ new return searches a build × the ~2
  runs each takes to land. One cause fixed (fbc7a8971, from 8:05 am): the runner skipped any
  search in its last rows, also one the build had read and queued again; it now skips only rows
  newer than the build's newest (`extraTo` in the queue file). Not shown to be the whole rise.
  Open: where ~250 new outbound-chosen return searches a build come from (a refreshed outbound
  list with a new cheapest outbound needs a new return search, and its cell hides meanwhile).
- 8:05 am Nov 16: hidden 416, backlog 9,839. New return searches for kept trips ~140-170 a
  build: about a third each "the ticket has no return search", "returns searched with another
  outbound", "its outbound before was passed over".

#### Left running Nov 16, to read on return (Brennan back in ~2 days; goal then: close every bug)

Start: `node scripts/run-stats.mjs 48` (trend, needs the logs fetched), then the newest log in
`~/.cache/flight-run-logs` for the lines below. All live from the 10:05 am Nov 16 run.

| Question | Log line | Reading → fix |
|---|---|---|
| Is the backlog draining (9,839 at 8:05 am; -200 a run projected ~10 am Nov 18)? | run-stats `backlog`; `search demand by view` | flat above ~2,000: throughput is short, see the two rows below |
| Does the runner still repeat searches? | `search runner: N of the queue searched by the last run since its build read the runner's rows (to <time>)` | "to none read" after 9:05 am means `extraTo` isn't reaching the queue file |
| Is "View more flights" worth 36% of page time? | `search runner, replies after the first list: … with a row cheaper than the first list's cheapest` | rarely cheaper: skip it for refreshes (≈ +50% pages); the booking job's 4 cores are the limit |
| Are hidden cells transient or stuck? | `hidden cells by time hidden:` (new / 1-2 h / 3-6 h / 7-24 h / over a day, by where) and `hidden N h: <view#in-out#set#holder#class>` | 1-2 h only: it's the ~2-run latency, cut inflow or latency; 7 h+: a stuck cell, trace the id |
| Where do new return searches come from? | `return searches never made, asked for kept trips:` | "another outbound" large: keep the searched outbound while the new one's returns are fetched (needs Brennan: shows a proven but maybe not cheapest trip); "passed over" large: search the next outbound's returns ahead |
| Do filters recover? | run-stats `filt.fresh`; `booking runner, filters due:` | never checked (48 h) should fall from 7,308; if "hold ran out" keeps the first 900, the 24 h hold is too short for ~750 pages a run |
| Tickets whose page never has the listed offer | `N without the listed offer (… 3rd-5th time running …)` | board had 68 at 3rd-5th time by 7:05 am: bring Brennan the numbers (changes the shown price) |
| Do the sweep's booking pages duplicate the runner's? | `booking pages made twice within 2 h` | large share of the sweep's ~200: give the sweep the queue's tail |
| Canary | `canary full|short: N sellers, $X`, `held N min for the short list` | full now means under $4,000 or 10+ sellers; held for whole runs again: the test ticket needs replacing |
| Search runner errors | `search runner: errors by kind` | 48-117 a run "GetShoppingResults rejected … not asked again": if they are the same searches each run they hold the queue's head |
| Why don't the filters' never-checked fall? | `booking queue turnover:` (from the 5:05 pm Nov 16 run) | filters' "not in the last build's … not checked in 48 h" near the ~830 never-checked pages a run: the queue's tickets turn over as fast as they are checked; find what changes them (searches refreshed, ~700 a run) before adding pages |
- 4: one cycle only so far. Board: 79 first time, 59 second time running, 59 over 30% above listed.

Read at 4:20 pm Nov 16 (runs 8:05 am-3:05 pm), every line above printing:

- Backlog 9,839 → 8,204, about -430 a run over the last three (the never-searched are done within
  each run: 23-42 started in the last two, 687-762 refreshes). Hidden 870 (11:05 am, after a burst
  of ~250 new via cells a build 10:05 am-12:05 pm) → 286; new hidden a build now 30-55.
- Hidden cells clear after 1-2 h mostly (155-560 a build), some after 3-6 h (19-42); ~60 via and
  ~5 board cells are 3-6 h hidden. None can read over 6 h before the 5:05 pm run (the line began 10:05 am).
- Runner skip: 462-803 a run, `extraTo` a time each run.
- "View more flights" stays: 23-32% of pages with later replies had a row cheaper than the first
  list's cheapest (112-157 of 438-495).
- Business lows up ~10-15% at the cheap end since 11 pm Nov 15 (board p10 $4,900 → $5,750; economy
  and Google's graph fares flat): Globehunters' and Trip.com's deep discounts ended (cheapest on
  ~5% and 1-3% of business pages → ~0%). Real, not the runner's list: Brennan's own Chrome showed
  the canary at $4,618 AranGrant, Trip.com $4,899, Globehunters $4,871 (5 pm Nov 16), as the runner
  sees. So the canary's price test (under $4,000) is dead; only its seller count (10+ full, 6 short) tells.
- Two calls Brennan left to judgement (5:30 pm Nov 16: "the data needs to be real… always see a
  cheap price if it exists"), both live from the 6:05 pm run:
  1. A cell whose best trip's return isn't searched yet shows its best trip that is proven
     already (`verify` p.alt: walked on from searches already made, none added), until the
     cheaper one's return lands. Log: `details round N, cells whose best trip's return isn't
     searched yet: N show their best proven trip meanwhile (over the best's unproven price …)`.
     Hidden should fall to the cells with no proven candidate in 20.
  2. A ticket whose page lacks the listed price twice running (2+ h apart, full list) costs what
     its cheapest seller in the cabin asks (`bookings.js` gone: applied, held 12 h; back to the
     listed price the first page that has it). Log: `N without the listed offer (N of them the
     2nd page running or later on the full list: the page's price applied …)`. Watch business
     lows on the history tab for a step up from this, and the board's rechecks every 3 h ending.
- Booking pages made twice: 51-146 a run of ~1,600.
- Filters: fresh flat (4,161 of 15,317); never checked 7,308 → 6,961 with 836 of the first 900
  never checked each run. Search runner errors 1-16 a run since 10:05 am (82 at 8:05 am). Canary full, held 0 min.
- First run with both calls (6:05 pm Nov 16, run 43992789096, both jobs passed): hidden 286 → 141;
  191 then 139 cells showed their best proven trip (17.5-20.6% median over the best's unproven
  price, 203% most), 22 and 17 had a stand-in picked that didn't prove. Pages without the listed
  offer priced at the page's price: 69 of 140, 0 of 173 and 9 of 10 in the three passes.
- Why the filters don't get fresher: `booking queue turnover` says 3,543 of the filters' 15,275
  tickets are new each build and as many leave (23% an hour; 1,971 of the new ones not checked in
  48 h), against ~830 checked a run. The board's turns over 825 of 4,273 (184 not checked in 48 h).
  Next: log why a filter ticket leaves the queue (its cell's cheapest moved, or the cell went).
- That log, from the 8:05 pm Nov 16 build (`trips/turnover.js`, three lines a tier; stays are
  counted from that build, so read the stay and time-queued parts from Nov 17 on):
  - `booking queue turnover, filters' new (…)`: what the newcomers are against the last build:
    `other dates on its route` (the cell moved to another trip), `same dates, other outbound /
    return flights` (Google's cheapest flight on the date changed), `another outbound of a ticket
    in both` (the 2 other outbounds queued with each long-haul ticket changed with its search's
    rows), `in the board tier there`; and how many `were queued before in 48 h` (tickets that
    flip in and out).
  - `… gone (…)`: the same for the leavers, `stayed one build / 1-3 h / …`, and how many `had a
    booking page in 48 h` (pages spent on tickets that then left).
  - `… by time queued`: the queue by how long each ticket has been in it, with the not-checked of
    each age. Mostly `under 1 h` and `1-3 h` among the not-checked: the pages go to a fringe that
    leaves before it is reached, and the fix is to stop the flipping at its source (which kind
    leads above) or queue a ticket once it has stayed. Mostly `25+ h`: the standing tickets are
    starved, and the order the runner takes them in is the fix.
- Read at 9:40 am Nov 17 (run-stats 40; run 44110251859): not converging. Filters fresh 4,358 of
  14,788 (+27 a run); search backlog drained 11,030 → 7,106 by 6 pm Nov 16, then flat at
  7,300-7,900; hidden 135 (falling ~4 a run).
  - Both queues are fed by the cells moving: the filters' tier takes in 3,565 a build (1,796 of
    them back after 1-12 h away; 1,358 of the leavers stayed one build), the search side 1,840
    lookups a build the last didn't make (28,750 of 45,342 fresh searches unused).
  - Both are starved at the head too: the runner's first 900 filter pages were 694 "hold ran out",
    with 5,347 never checked waiting. Such a recheck (at listed, listed the same) found a cheaper
    seller 137 of 1,993 times (7%, 8 runs); a first page 67 of 193 (35%).
  - Fix (from the 10:05 am Nov 17 build): those rechecks go after the rest of their tier until 36
    h after the check (`bookings.js` QUIET_HOURS). Due reasons now split "hold ran out, at listed
    and unmoved". Expect the filters' never-checked to fall and fresh to rise; watch the
    rechecks' "booked lower" share in `rechecked N` (it should stay near 7%).
  - Telemetry: `booking queue turnover, <tier> gone, why:` per leaver, against this build: `its
    flights no longer planned`, `dearer now (listed up / was below listed …)`, `cheaper now, still
    not picked`, `same price, its cell found a cheaper trip`, `… its cell dearer now`, `… its cell
    gone`, `… the same total with another trip (a flip)`, other outbounds by their ticket. Flips
    are the bug to fix at the source (a tie-break that holds the last pick); the first build
    after this reads `cell not known` (the last queue had no cells).
  - Nov 17, 11:05 am–5:05 pm (7 runs): no reason but `its flights no longer planned` (1,200–2,200
    of the filters' ~2,300–3,700 leavers a build, half to two-thirds) and the tier and outbound
    moves ever showed. Planned trips are mostly cells' picks, so a ticket its cell dropped leaves
    the planned set too and that bucket hid the rest. It now splits by what the cell did: `not
    planned now, its cell found a cheaper trip / dearer now (its flights gone or up) / gone / the
    same total with another trip (a flip)`. Same runs: searches 1,163–1,421 a run (was 551–747),
    rejected replies 25–57% (`lost` 76–279); booking pages ~1,660 a run, capped by the 1.5 s
    pacing, not CPU; filters fresh +79 a run (5,009 of 14,574).
  - First split (6:05 pm Nov 17), the filters' 3,028 leavers: 1,063 other outbounds (682 with
    their ticket, 381 with it still queued), 557 cell gone, 479 to the board, 407 its cell found
    a cheaper trip, 304 its cell dearer, 218 flips (150 with a booking page in 48 h). Board: 451
    to the filters, 72 cell gone, 53 dearer, 45 flips, 40 cheaper. "Cell gone" was mostly the
    long-haul cap cells: `fast` keeps only the caps where the trip changes, so a cap's cell
    vanished whenever its cell's pick changed. Every cap now carries its effective trip (the
    looser cap's when its own is absent), so those read as the cheaper, dearer or flip they are.
  - That didn't shrink it (425, 616). Split by kind (Nov 18): mostly band and band long-haul cap
    cells whose row is gone (180-240 a build), the rest band cells with the row there.
  - Pages by ticket (8:05, 9:05 am Nov 18), the filters: own flights 545-584 pages, 323-376
    cheaper than listed; other outbounds 534-641 pages, 25-46 under their ticket's price (~6%),
    249-324 without the listed offer, 223-248 no seller in the cabin. Board: 75-79 other
    outbounds, 8-9 under. Fix: past the board, other outbounds go after the tier's own tickets
    and its quiet rechecks (`bookingCandidates`). Filters fresh had stalled (−30 a run, Nov 17
    evening), +72 a run overnight (6,190 of 14,580).
  - Search backlog flat at 4,000-4,700 overnight with the runner at ~1,320 a run against ~880
    needed. Telemetry (from the 11:05 am Nov 18 build): `search backlog flow: <last> → <now>;
    left …; stayed …; joined …` against the last build's queue. Left: searched since (in the
    runner's head or past it), no longer looked up. Stayed: in the runner's head (being searched
    this run, its rows reach the next build) or past it. Joined: aged out (24 h YVR / 48 h YYJ and
    hops), a new lookup (never searched, or stale), looked up last build too but not in its
    queue. `search demand` ages now go by quarters of each search's own hours (by 6 h alone
    every 48 h search past 18 h read "18-24 h"), and its "takes N a run" counts each search at
    its own hours.
  - Agency-only sales (only a booking page shows them) on the board: Brennan, Nov 18, the
    likeliest place for a sale, after YVR business. Board tickets were held 12 h (24-36 h at the
    listed price for YYJ's): a 6 h sale caught ~35%. Now held by group whatever they booked at
    (`bookings.js` BOARD_HOURS, half an hour under the cycle): YVR business every 3 h, YVR
    economy 6 h, YYJ business 8 h, YYJ economy 12 h; the hops as before. Telemetry: `booking
    freshness, board / filters:` per home and cabin, the share checked under 3 / 6 / 12 h at
    the run's start (≈ the catch chance for a sale that long). Watch the board's pages a run
    (was ~410) and what it leaves the filters.
    Measured (Nov 18): board pages 412 → 505 → 474 a run, filters ~1,000; YVR business under
    6 h 45% (11:05 am, before) → 47% → 53% (1:05 pm), under 12 h 85% → 90%, still climbing.
  - Fourth runner (Nov 18, 7 pm; Brennan: "another proton vpn but no more", CA#623): job
    `booking2`, a second booking runner on its own IP. `--shard i/n` splits the queue by
    itinerary key (board and filters both), the unchecked dates stay on shard 1, each reads the
    other's last prices (`--also`), the build reads both (`--booking-extra a,b`). Expect ~3,100
    booking pages a run; run-stats sums both runners.
  - Flips aren't ties: of ~350 "same total" flips a build (1:05 pm Nov 18), 30 were to the
    dollar; the rest moved under 1%, cheaper or dearer, and the cheaper trip must win. A sticky
    pick would save ~30 a build: not built.
  - Search backlog (`search backlog flow`, Nov 18): grows ~200-380 a run with the runner at
    ~900-1,080 good searches. ~450-520 a build join as "new lookup, searched before (stale)":
    itineraries the plan dropped and picked again after their searches aged out.
  - YVR's long hauls first (Brennan, Nov 17: "we need to get much closer to 90%+" on catching a
    sale live 6 or 12 h; YYJ and the hops matter less). Estimated catch rates before: airline fare
    on a YVR core city at 14/17/21 days ~60% at 6 h, ~90% at 12 h; other YVR lengths and cities,
    YYJ ~35% / ~75%; agency-only discount on a shown itinerary ~45% / ~80%, on one not shown ~10%
    / ~25%. Changes (from the 11:05 am build):
    - Graphs (`config/sweep.json`, tiers take `cabins`): every YVR business graph every 2 h (was
      2/6/8 h); YYJ business 16 h, economy 24 h (was 8); hops 24/48 h (12/24); Pacific 24/48 h
      (12/24); Asia round trips 96 h (48). Needed 225 graphs an hour (was 277) of ~266 scraped.
    - Booking: YVR's long hauls before YYJ's in each tier (were cheapest first, both together);
      YYJ's and the hops' tickets booked at the listed price held 36 h (`SLOW_HOURS`); a
      listed-price move still brings them back at once; discounts keep 12 h.
    - Searches: YYJ's and the hops' fresh 48 h (`SLOW_SEARCH_HOURS`), YVR's 24 h; in the search
      runner's queue YVR refreshes before YYJ's and the hops' (`refresh (YYJ, hops)` in `search
      queue in order`), but one 5 days old or more goes in place (dropped at 7).
    - Brennan is getting a third runner's VPN credential; efficiency fixes first.
  - Search runner: 667 searches in 43 min, slots 97% in pages, page 14.7 s (Google's reply 61%,
    "more flights" 30%). More slots pinned the machine on Nov 14, so its ~670 a run is the cap;
    the search side converges only if churn falls.

### Open bugs, most important first

1. **Hidden board cells don't converge (~1,500).** A round trip's return is searched with the
   chosen outbound (`details.js` returnQuery, key includes `selected` flight numbers) as a
   browser page. Returns run at RETURN_PRIO (5e5), after every check's search in the build
   (`returnsFor` at the cell's rank × TRIES + TRIES − 0.5; long-haul filter caps FAST_PRIO after),
   so most go out of time into the search runner's queue; ~920-1,000 attempted a build, 560-760
   skipped out of time. Each time a cell's cheapest outbound flight changes, its return key changes
   (~1,300-1,400 fresh returns a day unused because the trip's outbound changed). Untried: priority
   for board cells' returns over via/filter cells' checks; a return search keyed less tightly (but
   the return's price depends on the outbound chosen: proven per outbound).
2. **The build's lookups turn over ~6% an hour** (`search churn`: 17,959 of 19,297 again, ~1,000
   new a build, ~70% of the new 300+ days out, most served stale). So a search made now is often
   no longer looked up when it expires at 24 h, and only ~7,700 of ~19,300 are fresh at once.
   Not wasted work: the runner's queue head is 92-99% looked up next build. Cause: cells walk
   candidate dates in graph-price order (`build-trips.js` verify, TRIES = 10, rankOf/scoreOf), and
   far-out graphs are flat (~13 dates within 1% of a route's cheapest), so small real moves change
   which dates are walked. Ranking by a 2%-banded price would cut top-5 date churn only 17-23%
   (simulated on the data branch's CSVs, 48 h) and could skip a date up to 2% cheaper: not done.
   Effective search demand is therefore higher than used / 24 h ≈ 800 a run. Untried: stable
   tie-breaks among dates within noise (deterministic, preferring a fresh search when prices tie
   exactly or within the scraper's rounding); measuring how often a new lookup becomes the cell's
   shown trip (whether the churn finds cheaper trips or just walks past them).
3. **Filter tickets are capped by booking pages.** ~790 filter pages a run against 590-1,180
   needed; +30 fresh a run. Booking slots: 60% in pages, 40% in the 1.5 s gap. The 1.2 s gap with
   7 search slots (1:05 pm Nov 14) pinned the machine (load ~16) and made no more pages of either
   kind: reverted. A 1.2 s gap with the search runner at 5 slots is untried.
4. **The board takes ~580 booking pages a run against ~340 at steady state** (4,039-4,200 tickets
   at a 12 h hold). The rest are new tickets (a cell's trip or its flights changed: same churn as
   #2) and listed-price moves (1% tolerance, `bookings.js` near). Holds can't be longer: of ~350
   board rechecks with the listed price unmoved after 12 h, 50 booked lower.
5. **The booking machine is CPU-bound for search pages.** A search page: 14.6 s, 91% waiting on
   Google (reply 55%, "more flights" 36%), 3.4-4.0 renderer CPU-s; booking page 2.3 s, 1.0 CPU-s.
   Load 8-12 on 4 vCPUs at 5 search + 3 booking slots; more slots slowed every page. The 1024×640
   lean window saved no CPU. Untried: blocking images (28 a page) and fonts in lean search pages
   (check the results still parse), fewer requests per page.
6. **Lost "more flights" lists: 0-31 a run** (up to 5 loads, MORE_TRIES; tallied `lost`).
7. **Searches on the sweep IP degrade over a run** (pages listing nothing climb).

### Fixed or ruled out on Nov 14 (don't redo)

- Builds and the search runner made the same searches (518 of 1,177 runner rows older than the
  sweep's): builds leave the runner's queue head to it (`runnerKeys`, from 12:05 pm). Runner rows
  newer than the cache's: 56% → 66-70%.
- "More flights" lost about 1 in 3 lists: reload up to 5 loads; now 0-31 a run.
- Graph-price noise outdating searches: real (118,217 graph changes in 48 h, median 0.3%, a
  quarter flipping back) but it outdated only 7-42 fresh searches a build. Moves under 2% (summed
  from the last bigger one) no longer mark a fare changed (`store/routes.js` MOVE, `base` in
  current.json, from 8:05 pm). Not the cause of low freshness.
- 7 search slots / 1.2 s booking gap / 200-page sessions: no gain, machine pinned. Reverted.
- Lean 1024×640 window: no CPU saved (kept, harmless).

### Telemetry to read each run

`node scripts/run-stats.mjs 8 --detail` (logs cached in `~/.cache/flight-run-logs`). Lines in the
build log: `search demand`, `search waste` (fresh searches not looked up, by kind and why),
`search churn` (lookups again vs new, new by kind/state/days out, runner queue head looked up),
`search mix` (incl. `outdated by a graph price change`), `booking demand`, page phase/CPU lines
and slot-time lines for both runners, `CPU averages`, `load (1 min) average`.

## Recheck schedule

| What | Held for | Due early when |
|---|---|---|
| Board ticket, booking page | 12 h | its listed price moves |
| Filter ticket, booked at the listed price | 24 h | its listed price moves |
| Filter ticket, discounted | 12 h | its listed price moves |
| Off-board date pair, nothing proven | 72 h | its graph price drops |
| Off-board date pair, proven | 12 h | its graph price drops |

## Numbers (latest first)

| Run | Board | Filters fresh (< 12 h) | Search runner | Search backlog | Notes |
|---|---|---|---|---|---|
| 8:05 pm Nov 14 | 464/464 | 4,783 of 14,304 (953) | 665, 3 lost | 9,868 | search churn: 17,959 of the last build's 19,297 lookups again, 1,186 new (824 of them 300+ days out, most served stale); graph moves outdated 7-13 fresh searches a build (not the cause); 1,526 hidden |
| 7:05 pm Nov 14 | 427/427 | 4,709 of 14,279 (955) | 744, 13 lost | 10,508 | lookups turn over ~6% an hour: a search made now is often not looked up by the time it expires, so ~7,700 stay fresh of ~19,300; the search runner's queue head is 92% looked up; 1,703 hidden |
| 2:05 pm Nov 14 | 626/626 | 4,556 of 14,205 (786) | 813, 7 lost | 10,701 | back to 5 slots / 1.5 s gap, lean 1024×640 pages: load 8.2 avg (max 11.7), search page 14.6 s, renderer 4.0 CPU-s (3.4 at 11:05 am: the smaller window saved nothing), booking 2.3 s / 1.0 CPU-s, 1,695 booking pages; runner rows newer 963 of 1,385 (70%); ~1,200 searches made against 813 needed, yet only 7,576 of 19,502 fresh: searches go to keys the builds don't keep; 1,497 hidden |
| 1:05 pm Nov 14 | 666/666 | 4,541 of 14,346 (553) | 811, 0 lost | 11,305 | search 7 at once, booking gap 1.2 s / 200-page sessions: load ~16 on 4 vCPUs, search page 20.7 s (main thread 9.4 CPU-s, was 2.8), booking page 4.4 s (was 2.5), no more pages done (1,591 booking): reverted for 3:05 pm, lean pages 1024×640 instead; 1,605 hidden |
| 12:05 pm Nov 14 | 677/677 | 4,517 of 14,689 (681) | 896, 1 lost | 11,900 | builds left the runner's queue head to it: runner rows newer than the cache's 1,034 of 1,569 (66%, was 56%); 1,586 hidden |
| 11:05 am Nov 14 | 826/826 | 4,588 of 14,526 (526) | 820, 8 lost | 11,958 | first telemetry: search page 14.5 s median, 91% waiting on Google (reply 57%, more 34%), renderer 3.4 CPU-s; slots 97% in pages; machine ~2 of 4 cores; search runner rows 1,177, 518 older than the sweep's own (duplicate searches): builds leave the runner's queue head to it from 1:05 pm; 1,378 hidden |
| 10:05 am Nov 14 | 795/795 | 4,537 of 14,298 (611) | 654, 34 lost | 10,942 | 1,571 hidden |
| 9:05 am Nov 14 | 713/713 | 4,509 of 14,134 (668) | 631, "more flights" 4 lost | 11,798 | load 7-18; 1,519 hidden |
| 8:05 am Nov 14 | 563/563 | 4,377 of 13,921 (796) | 680, 50 lost | 11,112 | load ~11; 1,538 hidden |
| 7:05 am Nov 14 | 572/572 | 4,355 of 13,892 (791) | 634, 36 lost | 11,706 | load 12-15; 1,577 hidden |
| 6:05 am Nov 14 | 415/415 | 4,227 of 14,114 (885) | 700, 36 lost | 11,841 | 1,466 hidden |
| 5:05 am Nov 14 | 540/540 | 3,819 of 13,828 (903) | 791, 0 lost | 11,590 | 1,449 hidden |
| 4:05 am Nov 14 | 564/564 | 3,583 of 13,809 (696) | 813, 10 lost | 11,688 | load ~7; 1,589 hidden |
| 3:05 am Nov 14 | 706/706 | 3,633 of 13,596 (489) | 849, 7 lost | 12,100 | load 6-9; 1,695 hidden |
| 2:05 am Nov 14 | 566/566 | 3,672 of 13,521 (606) | 677, 6 lost | 12,105 | load 10-14; 1,664 hidden |
| 1:05 am Nov 14 | 705/705 | 3,543 of 13,509 (581) | 704, 2 lost (up to 5 loads) | 11,910 | load 12-18; 1,796 hidden. Both runners together use 3-4 cores in every run; searches go 630-850 with page time (median 15-20 s, 5 at once) |
| 12:05 am Nov 14 | 747/747 (0.65 pages/s) | 3,343 of 13,331 (filters 495 pages) | 905 searches, 12.9 s median; "more flights" 569 ok, 170 after reload, 89 lost | 12,024 | reduced motion: load 5-8 (was 10-17), CPU search 130-250%, booking 30-85%; more rejected replies at the faster rate: up to 5 loads from 1:05 am; 1,821 board cells hidden (return not searched) |
| 11:05 pm Nov 13 | 786/786 | 3,100 of 13,207 (filters 383 pages) | 710 searches, 17.3 s median; "more flights" 1 lost | 11,975 | CPU: search runner 160-210% at 0.28 pages/s (~7 CPU-s a page), booking ~120% at 0.57 (~2 CPU-s); unchecked dates 0.95 again, same far out; reduced motion from 12:05 am |
| 10:05 pm Nov 13 | 818/819 | 3,193 of 13,269 (filters 247 pages) | 672 searches, 18.2 s median; "more flights" 524 ok, 80 after reload, 32 lost | 11,582 | gap 1.5 s: 0.58 pages/s (3 at once, 4.4 s each), load 12-18 on 4 cores (5-9 at 2 s); unchecked dates booked/graph 3.15 (0.95 before) |
| 9:05 pm Nov 13 | 872/872, 0 left | 3,244 of 13,264 (filters got 1 page: board + unchecked dates used the run) | 881 searches, 13.8 s median, 0 errors; "more flights" 822 ok, 28 ok after reload, 1 lost | 11,728 | booking pages at exactly 0.50/s (the 2 s gap): 1.5 s from 10:05 pm |
| 8:05 pm Nov 13 | 671/671 checked, 0 left | 3,236 of 13,000 | 778 searches, 16.0 s median; "more flights" 469 ok, 267 rejected | 11,510 | rejected "more flights" lost the full list (button gone): reload added for 9:05 pm |
| 6:05 pm Nov 13 | 531 in 18 min | 2,968 | 732 searches | ~12,190 | |

## Known limits as found, oldest first (history; current state in the Handoff above)

- **Search pages are Google-latency-bound:** first load of an uncached date pair takes 8–16 s.
  More pages at once is capped by rejections (Google's throttle signal; the local IP was cut off
  after ~40 quick searches).
- **"View more flights" rejected about 1 time in 3:** the full list (often the cheapest flights)
  was lost. From 9:05 pm Nov 13 the page is loaded again and clicked, up to 3 loads (tallied as
  `reloads`, `okReload`, `lost`).
- **Booking pages are gap-bound:** at a 2 s gap the run made ~1,270 pages, and the board (~870
  due a run) plus unchecked dates (~400) left none for filters. Board holds can't be longer: of
  ~350 board rechecks with the listed price unmoved after 12 h, 50 booked lower (biggest
  $3,240 → $2,073). Gap 1.5 s from 10:05 pm Nov 13.
- **The booking job's machine is out of CPU:** at a 1.5 s gap, load 12–18 on 4 cores. Booking
  pages gained ~210 a run and the search runner lost ~210, with more rejected "more flights"
  replies. The next lever is CPU per page, not rates; CPU by runner logged from 11:05 pm Nov 13.
- **Telemetry, 11:05 am Nov 14, corrects the CPU story:** a search page uses 3.4 renderer
  CPU-s (not ~7) and spends 91% of its 14.5 s waiting on Google's replies; the search runner's 5
  slots are 97% busy in pages; the machine averaged ~2 of 4 cores (search runner 124%, booking 61%).
  The search runner is bound by slots × Google's reply time, not CPU. Booking pages: 2.5 s, 78%
  waiting for sellers; slots 59% in pages, 36% the 1.5 s gap: the gap binds booking.
- **The sweep and the search runner made the same searches:** the sweep's builds paged the
  most-wanted browser searches while the runner worked the same queue head that hour (518 of the
  runner's 1,177 rows older than the sweep's). From 1:05 pm Nov 14 the builds leave the runner's
  first 1,000 to it (`--runner-queue`, logged as "left to the search runner").
- **Searches on the sweep IP degrade** over the run (pages without results climb).
- **Why only ~7,700 of ~19,300 searches looked up are fresh, Nov 14:** not wasted searches. The
  search runner's queue head is 92-99% looked up by the next build. The build's lookups turn over
  ~6% an hour (`search churn`): cells walk different candidate dates as prices move, ~70% of the
  new ones 300+ days out, where ~13 dates sit within 1% of a route's cheapest. A search made now
  is often no longer looked up when it expires. Graph wiggles (median 0.3%, a quarter flipping
  back) explain little: ranking by a 2%-banded price would cut top-5 date churn only 17-23%
  (and could skip a date up to 2% cheaper), and graph moves outdated only 7-42 fresh searches a
  build. Moves under 2% no longer mark a fare changed (`store/routes.js`, from 8:05 pm Nov 14).
  The search backlog is falling (~94 a run over 3-8 pm) since the builds stopped duplicating the
  runner's searches.

## Telemetry (from 11:05 am Nov 14)

Tuning and ETAs used to come from page counts and one run's change. They were wrong more than once.
Each run now logs:

| Line | Says |
|---|---|
| `search runner, search pages: …` / `booking runner, booking pages: …` | each phase's median, p90 and share of all page time (open, nav, reply, more, reload, sellers); renderer CPU a page from Chrome's counters (process, main thread: script, compile, layout, style); requests a page by type |
| `… slot time (N slots × S s): …` | share of slot time in pages, held by the gap, waiting on a new session, idle: which limit binds |
| `CPU averages over N samples` | booking machine CPU by runner and by Chrome process kind (node, browser, renderer, gpu, utility), sampled every minute |
| `load (1 min) average` | the booking machine's load over the run |
| `search demand: …` | searches the build used: fresh by age, stale, never searched; what keeping all fresh at 24 h takes a run |
| `booking demand: …` | board and filter tickets ÷ their holds = pages a run needed; tickets not checked in 48 h |

`node scripts/run-stats.mjs [N] [--detail]` turns the last N runs' logs into the numbers table,
least-squares trends and capacity against demand. The estimates below come from it.

## Estimates

(`scripts/run-stats.mjs 6`, 3:05-8:05 pm Nov 14, one config; the earlier "3 pm / 1 pm Nov 14" estimates were wrong.)

- Filters fresh: 4,783 of 14,304, +33 a run → ~Nov 27. Too slow: booking pages are the limit.
- Search backlog: 9,868, −94 a run → ~5 am Nov 19.
- Hidden board cells: 1,526, −16 a run → ~8 pm Nov 18.
- Booking pages ~1,590 a run: the board takes ~610 (steady state ~350 at 12 h, so ~260 a run
  are due early on price moves), unchecked dates ~290, filters ~690 (steady state 575-1,150).

## 2026-12-04: the sweep job's memory (four runners lost at ~50-55 min since Dec 3)

The runner agent starved: "The hosted runner lost communication with the server", logs lost, no
memory numbers anywhere. Shipped:

- `scripts/memwatch.sh` (job step "Memory probe"): every 15 s MemAvailable, swap, the three biggest
  processes by RSS and Chrome summed, and the build's phase (`.phase`, written by build-trips' `lap()`);
  one line a minute to the log (`  mem: ...`) so a dead runner still leaves it; summary line
  (`memory: ... min MemAvailable ... at ... (phase ...)`, peak RSS by process) after the build.
- `lap()` prints RSS beside heap; `planning threads: ... peaks after a city` prints each worker's heap
  used/total/external.
- The build runs in `systemd-run --scope -p MemoryMax=13G -p MemorySwapMax=0` (`BUILD_MEM_MAX` in
  sweep.yml, `run_sweep.sh build`): an overrun is an OOM kill of the build alone (exit 137, logged, dmesg
  tail), not a lost runner. NOT verified on a GitHub runner (this machine has cgroup v1, kernel 5.4):
  it is probed first with `sudo -n systemd-run --scope ... true` and the build runs uncapped, logged
  `build memory cap: unavailable`, if that fails. First job: read that line. Main heap 11264 -> 9216 MB.

Measured locally (real data: data branch + release derived-latest, 59 departure days, 4 threads,
`planCities` via `buildTripsThreaded`, same input, output hash identical before/after:
sha256 e51e0017...f74b1, 716,463 trips):

| | before | after |
|---|---|---|
| main heap after planning | 1,926 MB | 1,388-1,555 MB |
| peak process RSS | 7,876 MB | 6,240 MB |
| worker heap used after a city | 1,645 MB | 369 MB |
| planning wall time | 694 s | 499 s (the first run shared the machine with other work; 460-580 s in between) |

What did it: (1) a part arrives by structured clone, which gave every month/date/city string its own
copy (716k trips x ~20): interned again on arrival (`internStrings`, threads.js), -27% main heap;
(2) `finishTrips` joined parts by copying every entry through `flatMap` and a new Map, now moves them;
(3) planning threads collect garbage every 8 (city, day) plans (V8 let each grow to 1.6 GB of
mostly dead DP tables); (4) before re-planning after a details round the previous `trips`/rows are
released (a second full set was alive during the second planning; not measured here, no browser).
Worker heap limits (512 / 1,024 / 1,536 MB) did not change the peak: V8 grows past them.

Where the CPU goes (cpu profile, HKG alone, 47 s): `hopPlans` DP and its `put`/`land`/`keyOf`/`openOf`
~45%, GC 19%, `keep`/`offer`/`staysOf` ~7%.

182 days, projected from the per-day rates (+3.1x trips; heap and time linear in departure days):
- trips in the main heap 1.4-1.5 GB -> ~4.5 GB (was ~5.9 GB); the sweep's other ~2.8 GB (search
  cache, rows, queues; Dec 4 total 5.1 GB at 860k trips) is not measured here and may grow too: expect
  7-8 GB main, under the 9.2 GB V8 cap and the 13 GB scope, with workers ~3 GB: ~10-11 GB peak RSS.
  Tight; the memory probe's numbers decide.
- planning time: ~500 s x 3.1 = ~26 min a pass, and a second pass after the details round: DOES NOT FIT
  the ~23 min between the scrape (26 min) and BUILD_DEADLINE (49 min). Not fixed.

Left, in order (none started; each needs the same-input hash check above):
1. Plan time: the DP (`hopPlans`, per city and departure day) re-explores the Asia network for every
   day with dates shifted by one. Cache its plans between runs keyed by a hash of the fares in its
   window (d0..d0+21) and re-plan only (city, day) pairs whose hop fares moved; and in the details
   rounds re-plan only the days a moved fare can reach (a hop fare on date D reaches d0 in [D-21, D-1]
   of every city; a long-leg fare only the trips of its own day).
2. Allocation in the DP: a state, a `prev` and a hop object are built per move before `put` refuses
   most of them; build them after the dominance check (GC is 19% of planning).
3. Trip rows: tickets as indexes into a shared table, `fallbacks` lists as typed arrays.
4. If 1 is too big a change: plan on two jobs (cities split) and merge, 4 more vCPUs.

## 2026-12-04 (later): planning time, 494 s -> 231 s a pass, and why the details walk is cut

Same input, same machine (4 vCPU, idle), `buildTripsThreaded` on the real data (59 departure days,
716,463 trips), output sha256 identical every time (e51e0017...f74b1), 99 tests pass:

| | before (main 472b8c72fc) | after (0cb3c477a1) |
|---|---|---|
| planning wall, 4 threads | 494 s | 231 s |
| HKG alone, one thread | 42 s | 18 s |
| peak process RSS | 6,291 MB | 3,951 MB |
| main heap after planning | 1,533 MB | 1,349 MB |

What changed (one commit each, each hash-checked; none changes what is planned, only what is built or
visited that was refused or dominated anyway):

1. `put` takes a state's fields and builds the state, `prev` and hop only once nothing already there
   beats it (57M moves a city, most refused, each used to allocate three objects first); the hop and
   return lists carry the landing delay and trip length (no `lands()` / `dayOf` per move); open
   returns keyed by number; no key string per index ask. 42 -> 29 s (HKG), full run 588 -> 356 s (the
   baseline then shared the machine).
2. A round trip that ends where it began (`c -> to -> c`) is not entered when staying at `c` for the
   same nights scores strictly less (`nights`): its return was always refused by `put` on the return
   day, after its open state had been put and carried every night in between. Kept when it lands at a
   Vietnam anchor before the Hoi An stay (the stay is offered at landing) and with a via filter (`need`).
   29 -> 23 s (HKG), 344 -> 269 s.
3. The Hoi An stay is not offered to a state that holds an open return at any city but the return's
   far end (`land`): it can only fly back from there, so the state waited every night for nothing.
   23 -> 18 s (HKG), 269 -> 231 s.
4. Telemetry and queue order (no gain measured): cities go longest first; per-thread cities / busy /
   last-done seconds and the three slowest cities in the `planning threads:` line.

Tried and dropped: not carrying the open state of a Vietnam round trip past its landing day (only the
stay from it is needed) changed the output hash (a later landing the carried state used to dominate
became live) and saved nothing; a "no Hoi An stay can still end by day 21" cut on states saved nothing.

Where the time goes now (HKG, cpu profile): `searchPlans` DP ~43% (put 18%, land 15%, GC 5%), the
offers/keeps/tickets ~25%, nearestStay/shapePen/hop reconstruction ~9%, loadFares 3%.

Scaling, measured, not assumed (`fares` made periodic every 59 days: departures 59 / 118 / 177,
dates mapped back, HKG+OSA, one thread): 74.5 s -> 212.2 s for 3x the days (2.85x), heap 457 -> 2,143 MB
(cells 122k -> 291k). Linear in departure days; the windows are as dense as today's.

182 days, projected: 231 s x 182/59 x 0.95 = ~680 s a pass (11-12 min) on 4 threads, was ~1,500 s.
Not the under-8-minutes target; it fits the ~23 min between scrape and BUILD_DEADLINE with one pass
(+ the details walk) but not two passes plus the walk. Peak RSS ~3.95 GB x ~2.5 = ~10 GB if trips
dominate (the main heap's trips grow ~3x; worker heaps 0.3 -> ~1 GB each): check `memory:` line.

Why "details round 1: ~330k cells (72k-271k not walked, past the deadline)": `st.cut` only counts in
the WARM run (`--warm`, beside the scrape, WARM_UNTIL = 20 min from its start): it plans first
(494 s here, slower there: it shares the 4 vCPUs with the scrape's Chrome pages), then walks cells by
rank until the deadline; a walker blocks on every search it needs (4 pages), so the cells behind
stay in the queue and are cut once the deadline passes. So planning time eats the walk's budget one for
one (the walk itself is bound by search slots, not planning); the cut cells are the lowest ranks
(via cells, rank 5+; the build walks them later). Nothing else in the walk loop was found wrong.
New line per round: `details round N: walk budget: planning took X s, Y s were left to the search
deadline when the walk began; walked A of B cells in Z s (C not walked)`; lap lines say
`(planning N s)`. Check next run: planning seconds in the warm and build logs (expect ~230-300 s warm,
shared CPU), `planning threads:` busy/last-done balance, cells walked / not walked.

Left, in order:
1. The DP still re-searches Asia per (city, day). The ideas in the 12-04 list that were not done and
   why: a cross-run plan cache keyed by the window's fares needs the plans of every (end city, day)
   per (city, day), ~0.5 MB each x ~2,600 pairs x2 DPs x 3 (182 days): over 1 GB, too big for the
   actions cache; an in-process one for the second pass the same (and every worker would need the
   same cities again). Re-planning only (city, day) pairs a moved fare reaches would need per-pair
   contributions to the cells' top lists (not decomposable: a cell's top five mixes days).
2. Open states of Vietnam round trips are still carried to their return day (2.7M states a city,
   most of the remaining carries) though only the stay from them matters; a safe cut needs the
   dominance they exert on later landings kept (tried, hash differed).
3. offers: `offer`/`keep`/`ticketsOf` build the trip before `keep` refuses it (~25%): a bound on the
   cell's worst kept score before building.
4. Plan on two jobs (cities split) and merge, 4 more vCPUs; or run the warm job's plan on the
   build job's finished one when the data is unchanged.

## 2026-12-04 (evening): the warm walk off planning's clock, and planning 231 -> 207 s

Branch `warm-walk` (two commits on main 621b62d961; not pushed, not run in CI).

1. Searches ahead of the plan (`prefetch`, details.js; build-trips.js, warm run only). The warm run
   used to plan (4-12 min of its 20) and only then search. Now, before planning starts, it opens the
   browser and works the last build's queue (`.search-queue-runner.json`, the searches it left out of
   time, most wanted first) BEHIND the search runner's head (`RUNNER_REACH`, 2,000: those are the
   runner's, `inPage` skips them anyway), `WARM_PREFETCH_PAGES` pages at a time (default 2; 0 turns it
   off; the planning threads and the scrape's Chrome share the 4 vCPUs, a page is ~20 s of CPU). A page
   is made like the runner makes it (the list cached under every key, `cache.at` cleared, stale entry
   dropped); an empty or failed one caches nothing. Same page slots as the walk, behind every one of
   its searches (prio 2 x REFRESH_PRIO): when planning ends `stop()` is called and the walk skips what
   is cached (`cache.has`). Nothing the build does changes: it never prefetches.
   Logged: `searches ahead of the plan: N made in the S s of planning (A started that came to nothing:
   empty, failed; B of the C queued behind the runner's head already made), K cache keys added`, and
   at the end `K' of their K cache keys were looked up by the plan's walk` (is the last queue what
   the new plan needs?). Tested with a fake browser (tests/trips.test.js); NOT run against Chrome
   here: first CI warm run decides the page count. Check: planning seconds against the 231-300 s
   (warm, shared CPU) before this, the planning-threads line, K'/K, cells walked / not walked.
2. Planning allocation (build.js `offer`/`keep`/`staysOf`/`ticketsOf`), same output (sha256
   e51e0017...f74b1, 716,463 trips), idle machine, 4 threads:

   | | main 621b62d961 | after |
   |---|---|---|
   | HKG alone | 17.3 s | 16.0 s |
   | full, 4 threads | 231 s (one re-measure 246 s with tests running) | 207 s |
   | peak RSS | 3,951 MB | 3,906 MB |

   A trip refused by every list it could join: its strings (month, dates, set) are shared only when
   kept; the key per list built from one route prefix; the full list's last score kept in a map (the
   economy `samePrice` scans tickets); `staysOf` in one pass with no object per leg; `ticketsOf` a
   numeric shape key, no `flat()`. The profile still shows `keep` ~8% (the cell key string's hash),
   `ticketsOf` ~4%, the trip literal + spread ~2%: a cell key without a string (nested maps) would
   need `finishTrips`/threads to change.

182 days, projected (linear in days, x0.95 as before): 207 x 182/59 x 0.95 = ~610 s a pass (~10 min;
was ~680). The warm walk then has ~10 min of its 20 (was ~9), plus whatever the prefetch made during
those 10 min (~2 pages at 20-25 s: on the order of 50-100 searches, CPU permitting: an estimate).
Still not the under-8-minutes target; planning twice in the build still does not fit.

Left: the DP (`searchPlans`/`put`/`land` ~45%) re-searches per (city, day); the cell key string; plan
on two jobs.
