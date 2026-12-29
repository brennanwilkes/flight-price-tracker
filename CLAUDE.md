# Asia Flight Fare Tracker

Scope, architecture and every settled decision: `SCOPE.md` (read it first). Product plan:
`~/Downloads/Asia Flight Fare Tracker — Plan.md`.

## Cloudflare account — ONLY the personal one

| | |
|---|---|
| Email | `brennan@codexwilkes.com` |
| Account ID | `a53d0d3cb40662b52e001ffd082d2f1f` |

Never the Text Groove work account (`brennan@textgroove.com`). Wrong-account writes land in
someone else's production. Guards, all failing closed:

- `worker/wrangler.toml` pins `account_id`. Never remove it.
- `worker/scripts/cf-guard.mjs` checks `wrangler whoami --json`. Runs before every npm script
  that calls wrangler; use `npm run cf -- <args>` from `worker/` for ad hoc wrangler commands.
- `.claude/hooks/wrangler-guard.sh` (PreToolUse on Bash) runs the guard before any command
  mentioning wrangler, and always blocks `wrangler login|logout|auth create|delete|activate|deactivate|keyring|token`.
- Wrangler auth is the `codexwilkes` profile, bound to this directory. Wrangler is pinned in
  `worker/` (>= 4.131 needed for profiles; an older wrangler ignores the binding silently).
  Always use `worker/`'s wrangler, never a global or `npx wrangler@latest`.

**Claude never changes Cloudflare auth.** If the guard refuses, stop and ask Brennan to re-auth
(`! cd worker && npx wrangler auth create codexwilkes`). Do not work around the guard, unset it,
or edit `~/.wrangler/` / `~/.config/.wrangler/`.

## Google refuses headless browsers (from ~10:00 UTC Dec 16 2026)

- Symptom: browser RPCs (GetCalendarGraph, GetShoppingResults) come back HTTP 200 with a null
  payload and `ErrorResponse` code 13 ("rejected" in our logs); booking pages show a short seller
  list (canary `short:6-8 sellers`, so the booking runner holds all 43 min and checks 0 pages).
  Sweep combos fell from ~100-390 a run to 0-46, search-runner hits ~800/h to ~10/h.
- Ruled out (Dec 18): code (no change since Dec 15), runner image / Chrome 158 (unchanged), IPs
  (all 4 VPN IPs, direct, and Brennan's home IP refused alike), Playwright itself, CDP
  `Runtime.enable` (raw-CDP headless Brave refused 7/8). The RECORDER script and UA override were
  only tested headless, where everything is refused. A person's Brave on the same home IP loads
  the same search fine.
- `HEADED=1` (repo variable `vars.HEADED`, on since 07:45 UTC Dec 18; read by every sweep.yml job;
  fare-probe has a `headed` input) runs Chrome headed on Xvfb `:99` (`browser.js` openBrowser). Turn
  off with `gh variable delete HEADED`. Result over 9 runs: booking fixed (canary full:10-12 sellers,
  ~90% of the board checked a run), but the page's own RPCs are still mostly refused: sweep graphs
  ~30-50% ok (was ~90%), 2-19 combos a run, search runner a handful of searches.
- `graph-setup-probe.js` (fare-probe `tests: graph headed=1 egress=vpn`), headed, Dec 18: the UA
  override, RECORDER, a 12 s wait and mouse movement before the click (`CLICK_PREP`, off) changed
  nothing (6-25% ok each). A person's Brave loads the same price graph fine. Round 3 (launch setups) made no difference either: incognito-like `newContext` 34%, a normal
  profile 38%, a Chrome we spawn ourselves and attach over CDP 38%, the same plus a warm-up visit
  41%. Left untested: CDP itself, and no GPU (SwiftShader WebGL on Xvfb). Not worth chasing while
  plain mode works.
- `SWEEP_SOURCE=plain` (repo variable, on since 19:34 UTC Dec 18; off: `gh variable delete
  SWEEP_SOURCE`): graphs rebuilt from plain search pages (`src/sweep/plain.js`), one page per
  departure date, cheapest row = the graph's price (matched exactly, YVR-ICN Y). Plain pages still
  load. Pages inline results only `INLINE_DAYS` (300, `gflights/flights.js`) out; Google sells to
  ~330 days, so graphs past ~300 days aren't refreshed. `PLAIN_CONCURRENCY` / `PLAIN_STRIDE` /
  `PLAIN_MAX_PAGES` (variables; default 500 pages a run) tune pages at once, days between dates and
  the run's page budget; 2 throttled graphs in a row end the run's plain sweep.
  `SWEEP_SOURCE=both`: plain pages take the first slice (PLAIN_MAX_PAGES' worth of graphs) while the
  browser works the graphs after the helpers' slices at the same time (graph RPCs don't use up the plain
  budget: the IP recovered within an hour while graph mode ran, Dec 18 22:05). Before Dec 19 the browser
  waited for the paced plain phase and got ~1 graph a run.
- Plain pages are throttled per IP: Google answers with no rows inlined. Dec 18 20:05, 2,816 pages
  (4 at once): ~90% priced for ~700 pages, then ~5%. At 21:05, still throttled from the first page
  at 2 at once (netprobe searches 105 "without results" a run, normally 0-5; the warm checks' plain
  fetches 93% empty, normally ~30%). After an hour on graph mode (22:05) it had recovered
  (netprobe 7 without results, warm fetches 35% empty); watch those two before raising the cap.
  Bursts throttle too: Dec 18 23:05 (2 at once) priced 22 graphs, then throttled at ~330 pages in 3 min, and
  netprobe / warm fetches stayed bad ~30 min. `PLAIN_PAGES_PER_MIN` (variable) paces plain graphs over the run.
- Each IP has its own plain budget. `PLAIN_HELPERS=1` (repo variable): job `booking`, once its booking pages are
  done (10-25 min in), runs `sweep.js --plain-slice 1` on its IP until :50, pricing the due graphs right after the
  sweep's own plain slice (PLAIN_MAX_PAGES' worth each). It was on the search job's IP until Dec 26: 0 graphs in
  every run, a retest on Dec 25 after 4 days of only the probe's pages included. `PLAIN_DIRECT_SLICES` (variable, e.g. `[2,3,4,5]`) adds the `plain`
  matrix job: one helper per slice on the runner's own Azure IP, no VPN (public repo, free minutes);
  PLAIN_HELPERS must count every helper slice (booking's 1 + these). A slice is skipped only while its helper
  priced something in the last 3 h (`PLAIN_HELPER_HOURS`), so a throttled helper costs the sweep nothing. Each helper force-pushes its file
  to branch `plain-extra-<slice>` (`scripts/plain_extra.sh`); the next sweep and every helper apply all
  of them (`--plain-in a,b,…`) before planning, and the sweep skips slices 1..PLAIN_HELPERS. Applying is
  idempotent (newer state or cells win). Logs: the booking job's `[plain]` lines, the `plain (k)` jobs.
  Dec 19: the search IP (146.70.198.5) stayed throttled all day (30/30 pages empty every run) even with
  its search runner off: it needs a new ProtonVPN config (`PROTONVPN_WG_CONF_SEARCH`). Runner IPs
  don't work: 8 Azure/AWS IPs (21:05, 22:05) got 30/30 empty pages from the first page, so
  `PLAIN_DIRECT_SLICES` is off. Only the VPN IPs get plain pages (~400 pages/h each).
- `SEARCH_PAGES=off` (keep it off) skips the whole `search` job and has job `booking2` make its queue from plain
  pages once its booking pages are done (`search-runner.js --plain 1`, `[search]` lines; up to PLAIN_MAX_PAGES an
  hour, merged by the next build). Plain pages only fill a search's plain key, never `full `. Searches whose page
  listed nothing go last for a day (`.search-tried.json`, Actions cache): some routes never inline, and they would
  fill the head of every run. 10 empty pages in a row ask a control page, as the sweep does.
  More shown trips mean more booking pages due, so less of the hour left for both: check when each starts.
- The build's browser pages mostly time out (median 60 s, Dec 27: ~90-110 a run), and it tries the most wanted
  searches there first, hidden cells' returns among them. Until Dec 27 a failed one never reached the queue (only
  out-of-time ones did), so it failed again every build and 520-640 cells stayed `return not searched`. Now queued for
  `booking2`, whose plain pages do list returns (3 of 4 from home). Log: `search queue: N of M failed in a browser page`.
- `netprobe.sh` loads its search page every 2 min, not every 20 s: that was ~140 pages an hour off the IP's budget.
- `SWEEP_ORDER=sales` (variable, on since Dec 20): the sweep writes `state/sales.json` (CAD of price
  drops per graph over 30 days, `src/sweep/sales.js`) and every job orders due graphs by hours since
  scraped × √(CAD + 50); the tiers' max age still decides what is due. `SWEEP_ORDER=off` removes the
  file (max-age order). Simulated on Nov history at 25 graphs/h: 60% of sales caught vs 39% in max-age
  order, which spends scarce capacity re-pricing 2 h business graphs. Sales (≥10% drop to near the
  graph's min) last median ~150 h, p25 ~60 h, so ~25-50 graphs/h still catches most of them.
  Dec 19 00:05-01:05: paced at 15 a minute, the sweep IP priced 300 pages (20 graphs) a run with
  netprobe healthy (0-3 without results); the search IP was throttled all run (netprobe 12-14 of 14
  without results, the helper stopped after 30 pages), while its search runner loaded 388 browser
  searches, all failed. `SEARCH_PAGES=off` (variable) skips the search runner so that IP can rest.
- Plain stride 5 (`PLAIN_STRIDE=5`, Dec 19 23:05): 448 pages priced 45 graphs a run (stride 3: ~25-29).
  2 throttled graphs in a row start an 8 min cooldown, then a control page: priced resumes, still empty
  twice ends the run's plain sweep (before Dec 20 it ended at once: 00:05 stopped after 100 pages on two
  302s with netprobe healthy all run). Pauses move the pacing clock on, so no catch-up burst follows.
- A plain graph under half priced counts as throttled only if two control pages (YVR-ICN, a week apart) are empty
  too, or most of its misses were refusals (since Dec 21; one 302 used to be enough, and pauses took 357 s a run).
  Otherwise 20%+ priced is `thin`, done; less is sparse: left due, and that graph alone rests from plain pages
  (the browser may take it) 12 h, doubling each time in a row up to 7 days (`state/plain-sparse.json`, `splitPlain`).
  Each graph first loads 3 spread dates; all 3 empty with the control priced is sparse without its other pages.
  Helpers don't write the file. Never bench a whole route on one probe: until Dec 24 it did, for 7 days, and
  275 of 481 graphs were off plain pages in two days (YVR-TYO-Y, YVR-HKG-Y… at 75-90% priced), every run green.
  Healthy: `plain-sparse: N due graphs left to the browser` stays well under ~100.
- The sweep's plain pages hand their flights to the build (`.sweep-searches.json.gz`: `--searches-out` →
  `--sweep-searches`), as search-cache rows keyed by `searchQuery` (`gflights/flights.js`), which the flight checks
  use too. The build's own plain fetches came back ~93% empty (Dec 22-24), so shown trips fell 10,362 → 3,448.
  Most are for dates no shown trip uses, so shown trips kept falling (2,459 on Dec 25). Dec 25 fixes:
  - `SEARCH_PAGES=off` also reaches the sweep job: the builds had left the 2,000 most wanted searches to the
    switched-off search runner since Dec 19 (`RUNNER_REACH`, `build-trips.js`).
  - Plain pages for returns and for dates to 328 days out (`SEARCH_DAYS`) worked from a home IP, not on the sweep's
    (0 of ~10 returns a build, 7 of 359 checks). `PLAIN_MAX` now allows none beside the scrape and 25 in the build,
    leaving the IP to the price pages (~400 a run before 06:05 UTC Dec 25, ~310 after, with an 8 min cooldown nearly
    every run; cause unknown, the builds' own plain fetches had fallen). Log line: `plain searches: …`.
  - Before Dec 25 evening `pages with none inlined` also counted fetches never made (over the cap).
- The search cache (`searches-<run id>`) wasn't saved from 05:05 UTC Dec 23 to Dec 27, every run green: the guard
  wanted half the size of the largest recent one, and the coverage cut had shrunk it for good. Each build restarted
  from `searches-51243579755` plus one hour's new searches, so shown trips fell, then swung 1,500-7,900. Part of what
  the Dec 24-25 entries here blame on empty plain pages was this. The guard now asks whether the run restored a cache.
  Check: `Cache restored from key: searches-…` names the run before, and `search cache: N under 24 h old` grows.
- The booking canary is a fixed itinerary: `canary gone: 0 sellers` means its flights were retimed or dropped (PR117,
  Dec 24: both runners held every page). Pages go on unguarded. Not replaced on purpose: seller lists stayed as long
  as before (mean 5-7), and counts swing 8-16 between neighbouring dates, so a canary whose short view isn't known
  could hold every page again.
- A failed graph's place in the queue (`planSweep`) was capped at "just due" until Dec 28, so behind a queue that never
  empties one failure benched it for good: all 25 long-haul graphs over 48 h old had failed once (15 were past
  `staleMinHours`, off the board). Now it moves up as it waits. Check: `state/graphs.json` ages against `graph-fails.json`.
- Trips planned is the health number (`N trips planned` in the sweep log): ~1,000,000 before Dec 16, 1,300 on
  Dec 20, ~30k on Dec 21, with every run green. Cause: cells older than 48 h were dropped (`staleAfterHours`)
  while ~45 graphs an hour of ~5,700 take 5+ days to go round. `staleMinHours` in `config/sweep.json` is 240
  since Dec 21 (graph prices only plan trips; shown prices come from searches). Prices from before Dec 16 run
  out ~Dec 24-26: after that the board rests on what plain pages refresh (to ~300 days out).
  Lower it again once graphs are refreshed within 2 days.
- Coverage cut (Dec 22, supersedes SCOPE.md's coverage): YVR ⇄ the 18 gateways plus Vietnam anchor ⇄ gateway
  hops, 481 graphs of 5,801. Out: YYJ (328 of its 360 graphs can't be priced from plain pages), Asia round trips
  (63% of graphs; in ~5% of the cheapest trips, saving ~$12), Honolulu/Guam, hop-only cities, hops between
  non-Vietnam cities. Everything follows `config/sweep.json`'s tiers: `staleAfterHours` treats a graph not in them as
  stale at any age (off the board with the next build), and the network check skips their pairs. The other
  tier kinds still work in `plan.js`; the page's home toggle is gone (`HOMES` in `main.js`).
- Plain dates rotate: each visit starts a day later (`state/plain-offset.json`), so 5 visits cover every date.
  Fixed every-5th dates never saw a sale on the other four. A full round of all dates must stay well under
  `staleMinHours`; long hauls were revisited every 6.4 h (median, 7.9 h p90) on Dec 26-27, so ~32 h for all dates (~59 h
  before booking's helper), up to 4x that by May as dates open up.
- Replay of Nov 25-Dec 15 YVR sales at ~300 long-haul pages/h (graph price seen, not yet shown; every page loads):
  71% of all caught, 84% / 89% / 92% of those lasting 12 / 24 / 48 h+. With YVR-DAD-J, YVR-SGN-J, YVR-SGN-J-OW,
  YVR-SGN-Y-OW, YVR-MNL-J, YVR-SIN-J-OW and YVR-BKK-Y priced too: 78%, 91% / 96% / ~100%. The browser priced only
  81 graphs in 50 runs (Dec 22-24, 46 of them in two runs). It needs even order (`SWEEP_ORDER=off`).
  Cutting gateway cities or trip lengths loses more sales than the freed pages catch.
- `gh run view --log` returns empty for sweep runs; fetch per-job logs with
  `gh api repos/brennanwilkes/flight-price-tracker/actions/jobs/<job id>/logs`.
- The repo is ~7.6 GB of history (hourly data commits); clone with `--depth 1`.
- fare-probe's VPN leg shares the `sweep` concurrency group: a queued sweep cancels it.
