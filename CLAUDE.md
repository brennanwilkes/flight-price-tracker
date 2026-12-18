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
  ~30-50% ok (was ~90%), 2-19 combos a run, search runner a handful of searches. Next suspect: our UA
  override (no client hints to match) or the RECORDER script; `scraper/bin/graph-setup-probe.js`
  (fare-probe `tests: graph`) compares them headed, turn by turn.
- `gh run view --log` returns empty for sweep runs; fetch per-job logs with
  `gh api repos/brennanwilkes/flight-price-tracker/actions/jobs/<job id>/logs`.
- The repo is ~7.6 GB of history (hourly data commits); clone with `--depth 1`.
- fare-probe's VPN leg shares the `sweep` concurrency group: a queued sweep cancels it.
