#!/usr/bin/env bash
# Run one sweep into the `data` branch, rebuild trips (derived/), and push it.
#
#   EGRESS=vpn|direct scripts/run_sweep.sh [scrape|build|alerts] [extra sweep.js args, e.g. --routes YVR-ICN]
#   scripts/run_sweep.sh snapshot; WARM_UNTIL=<epoch s> scripts/run_sweep.sh warm
#
# With no step, scrape, build and alerts in order. CI runs each as its own workflow step (sweep.yml),
# and the flight checks beside the scrape: `snapshot` copies the data branch as it is to
# .worktrees/warm (before the scrape starts: one git at a time), `warm` checks flights on that copy
# into the search cache until WARM_UNTIL (build-trips.js --warm), touching no git.
#
# The data branch is checked out as a worktree at .worktrees/data (created as an orphan branch on
# the first run). The sweep's exit code is passed through AFTER committing, so a failed run still
# records its health. Single writer: CI runs share one concurrency group; push retries once.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA_BRANCH=data
DATA_DIR="${DATA_DIR:-$REPO_ROOT/.worktrees/data}"
cd "$REPO_ROOT"
WARM_DIR="$REPO_ROOT/.worktrees/warm"

# derived/ lives in the release `derived-latest` (asset derived.tar.gz), not in the data branch's
# new commits (docs/derived-off-git.md). The data branch's own derived/ is the fallback until the
# release exists, so a first run loses nothing. CI only (gh and GH_TOKEN).
RELEASE_TAG=derived-latest
DERIVED_TAR="$REPO_ROOT/.derived.tar.gz"
have_gh() { command -v gh >/dev/null 2>&1 && [[ -n "${GH_TOKEN:-}" ]]; }
fetch_derived() {
	[[ -s "$DERIVED_TAR" ]] && gzip -t "$DERIVED_TAR" 2>/dev/null && return 0
	rm -f "$DERIVED_TAR"
	have_gh || return 1
	timeout -k 10 300 gh release download "$RELEASE_TAG" -p derived.tar.gz -O "$DERIVED_TAR" --clobber 2>/dev/null && gzip -t "$DERIVED_TAR" 2>/dev/null || { rm -f "$DERIVED_TAR"; return 1; }
}
restore_derived() { # dir: the release's files over the branch's
	if fetch_derived && tar -xzf "$DERIVED_TAR" -C "$1"; then
		echo "derived/: restored from release $RELEASE_TAG ($(stat -c %s "$DERIVED_TAR") B)"
		touch "$REPO_ROOT/.derived-off"
	elif [[ -d "$1/derived/history" ]]; then
		echo "derived/: no release $RELEASE_TAG to restore (first run, or the download failed): using the data branch's"
	else
		# The branch no longer holds derived/: building on nothing would upload a history-less
		# derived/ over the release's.
		echo "derived/: release $RELEASE_TAG not restored and the data branch has no derived/: stopping" >&2
		exit 1
	fi
}
upload_derived() { # the build's derived/ to the release, then Pages redeploys with it
	have_gh && [[ -d "$DATA_DIR/derived" ]] || { echo "derived/ upload skipped (no gh token, or no derived/)"; return 0; }
	local up="$REPO_ROOT/.upload"
	rm -rf "$up" && mkdir -p "$up"
	tar -czf "$up/derived.tar.gz" -C "$DATA_DIR" derived || { echo "derived/ upload: tar failed"; return 0; }
	timeout -k 10 120 gh release view "$RELEASE_TAG" >/dev/null 2>&1 || timeout -k 10 120 gh release create "$RELEASE_TAG" --title "derived/ (latest sweep build)" --notes "The newest build's derived/ files (trips, filters, history, status). Replaced each sweep; Pages deploys them." --prerelease >/dev/null 2>&1 || true
	if timeout -k 10 400 gh release upload "$RELEASE_TAG" "$up/derived.tar.gz" --clobber; then
		echo "derived/ uploaded to release $RELEASE_TAG ($(stat -c %s "$up/derived.tar.gz") B)"
		touch "$REPO_ROOT/.derived-off"
		timeout -k 10 60 gh workflow run deploy-pages.yml --ref main >/dev/null 2>&1 && echo "Pages deploy dispatched" || echo "Pages deploy dispatch failed (the next push to frontend/ or the next sweep deploys it)"
	else
		echo "derived/ upload FAILED: derived/ stays in the data branch's commit this run"
	fi
}

# state/lows.json and state/ticket-lows.json (the "lowest ever" markers; 48 MB and +1.8 MB a day in
# the data branch, a 100 MB hard limit) live in the same release as asset lows.tar.gz, never in the
# branch's new commits. The branch's copies are the migration source until the first upload. The
# build never starts without either: fresh lows uploaded over the good ones would reset every marker.
LOWS_TAR="$REPO_ROOT/.lows.tar.gz"
LOWS_FILES=(state/lows.json state/ticket-lows.json)
restore_lows() { # dir: the release's lows over the branch's
	rm -f "$LOWS_TAR"
	if have_gh && timeout -k 10 300 gh release download "$RELEASE_TAG" -p lows.tar.gz -O "$LOWS_TAR" --clobber 2>/dev/null && gzip -t "$LOWS_TAR" 2>/dev/null && tar -xzf "$LOWS_TAR" -C "$1" && [[ -s "$1/state/lows.json" ]]; then
		echo "lows: restored from release $RELEASE_TAG ($(stat -c %s "$LOWS_TAR") B)"
		touch "$REPO_ROOT/.lows-off"
	elif [[ -s "$1/state/lows.json" ]]; then
		echo "lows: no release asset to restore (first run, or the download failed): using the data branch's state/lows.json"
	else
		echo "lows: not restored from release $RELEASE_TAG and the data branch has no state/lows.json: stopping (a fresh ledger would reset the markers)" >&2
		exit 1
	fi
}
upload_lows() { # the build's lows to the release; fails the build step if it can't (the markers would be lost)
	have_gh || { echo "lows upload skipped (no gh token)"; return 0; }
	local up="$REPO_ROOT/.upload"
	mkdir -p "$up"
	[[ -s "$DATA_DIR/state/lows.json" ]] || { echo "lows upload: no state/lows.json after the build" >&2; return 1; }
	tar -czf "$up/lows.tar.gz" -C "$DATA_DIR" "${LOWS_FILES[@]}" || { echo "lows upload: tar failed" >&2; return 1; }
	timeout -k 10 120 gh release view "$RELEASE_TAG" >/dev/null 2>&1 || timeout -k 10 120 gh release create "$RELEASE_TAG" --title "derived/ (latest sweep build)" --notes "The newest build's derived/ files (trips, filters, history, status). Replaced each sweep; Pages deploys them." --prerelease >/dev/null 2>&1 || true
	for n in 1 2 3; do
		if timeout -k 10 400 gh release upload "$RELEASE_TAG" "$up/lows.tar.gz" --clobber; then
			echo "lows uploaded to release $RELEASE_TAG ($(stat -c %s "$up/lows.tar.gz") B)"
			touch "$REPO_ROOT/.lows-off"
			return 0
		fi
		echo "lows upload: try $n failed" >&2
	done
	return 1
}

if [[ "${1:-}" == snapshot ]]; then
	rm -rf "$WARM_DIR" && mkdir -p "$WARM_DIR"
	# Shallow: the data branch's history grows every hour, and a full fetch over the VPN took up
	# to 24 min of the hour (2026-11-09: builds cut off at the job limit). Nothing reads its history.
	t=$SECONDS
	for n in 1 2; do git fetch -q --depth 1 origin "$DATA_BRANCH" 2>/dev/null && break; echo "data snapshot: fetch failed (try $n)"; done
	if git rev-parse -q --verify "origin/$DATA_BRANCH" >/dev/null; then git archive "origin/$DATA_BRANCH" | tar -x -C "$WARM_DIR"; fi
	restore_derived "$WARM_DIR"
	# The checks beside the scrape mark lows like the build (nothing of theirs is saved): the release's,
	# or the branch's copy above until the first upload; without either they run without markers.
	( restore_lows "$WARM_DIR" ) || echo "data snapshot: checks beside the scrape run without the lows"
	echo "data snapshot: $((SECONDS - t)) s"
	exit 0
fi
# mem_cap LIMIT DIR WHAT: sets `cap` to a cgroup scope of LIMIT for a node run as this user, so an
# overrun is an OOM kill of that run alone instead of a starved runner ("lost communication", Dec 3-4).
# Probed with the very command it prefixes (user, environment, node on PATH, DIR writable): a cap that
# can't run it leaves `cap` empty (uncapped) rather than cost the run.
mem_cap() {
	cap=()
	[[ -n "$1" ]] || return 0
	cap=(sudo -n --preserve-env systemd-run --scope --quiet --collect --uid="$(id -u)" --gid="$(id -g)" -p "MemoryMax=$1" -p MemorySwapMax=0 -- env "PATH=$PATH" "HOME=$HOME")
	if [[ "$("${cap[@]}" bash -c 'touch "$1/.cap-probe" && rm "$1/.cap-probe" && node -e "process.stdout.write(String(process.getuid()))"' _ "$2" 2>/dev/null)" == "$(id -u)" ]]; then
		echo "$3 memory cap: $1 (cgroup scope)"
	else
		cap=()
		echo "$3 memory cap: unavailable here (the scope couldn't run it); uncapped"
	fi
}
if [[ "${1:-}" == warm ]]; then
	[[ -d "$WARM_DIR/routes" ]] || { echo "no data snapshot: no checks beside the scrape"; exit 0; }
	# Beside the scrape's Chrome (peak 7.9 GB, Dec 4 2:05 pm; MemAvailable fell to 2.1 GB of 16 here):
	# its own cap (WARM_MEM_MAX) and a V8 heap under it, so it collects before the cgroup kills it.
	mem_cap "${WARM_MEM_MAX:-}" "$WARM_DIR" "checks beside the scrape"
	[[ ${#cap[@]} -gt 0 && -n "${WARM_HEAP_MB:-}" ]] && export NODE_OPTIONS="--max-old-space-size=$WARM_HEAP_MB --expose-gc"
	# Planning on 2 threads, not 4: each loads its own fares (heap 0.5-0.8 GB), beside the main
	# process's 5 GB and this scope's Chrome; on 4 the scope was OOM-killed a few seconds into
	# planning even at 10G (Dec 4 5:05 pm). The searches ahead of the plan run the whole time.
	export PLAN_THREADS="${WARM_PLAN_THREADS:-2}"
	exec "${cap[@]}" node scraper/bin/build-trips.js --data "$WARM_DIR" --warm "$WARM_UNTIL" --search-cache "$REPO_ROOT/.search-cache.json.gz" --search-extra "$REPO_ROOT/.search-extra.json.gz" --runner-queue "$REPO_ROOT/.search-queue-runner.json" --booking-cache "$REPO_ROOT/.booking-cache.json" --booking-queue "$REPO_ROOT/.booking-queue.json" --booking-extra "$REPO_ROOT/.booking-extra.json,$REPO_ROOT/.booking-extra-2.json" --booking-checked "$REPO_ROOT/.booking-checked.json" --booking-ties "$REPO_ROOT/.booking-ties.json"
fi

git worktree prune
if [[ ! -d "$DATA_DIR/.git" && ! -f "$DATA_DIR/.git" ]]; then
	rm -rf "$DATA_DIR"
	t=$SECONDS
	if git fetch -q --depth 1 origin "$DATA_BRANCH" 2>/dev/null; then
		git worktree add -f -q -B "$DATA_BRANCH" "$DATA_DIR" "origin/$DATA_BRANCH"
	else
		echo "no remote $DATA_BRANCH branch; creating it as an orphan" >&2
		git worktree add -f -q --detach "$DATA_DIR"
		git -C "$DATA_DIR" switch -q --orphan "$DATA_BRANCH"
	fi
	echo "data checkout: $((SECONDS - t)) s"
else
	git -C "$DATA_DIR" pull -q --rebase origin "$DATA_BRANCH" 2>/dev/null || true
fi
# After the checkout and any pull (a pull would refuse over the restored files): the release's
# derived/ over the branch's, once per job.
if [[ ! -f "$REPO_ROOT/.derived-restored" ]]; then restore_derived "$DATA_DIR"; touch "$REPO_ROOT/.derived-restored"; fi
# The build reads and writes the lows: restored once per job, for the steps that build.
if [[ "${1:-}" != scrape && "${1:-}" != alerts && ! -f "$REPO_ROOT/.lows-restored" ]]; then restore_lows "$DATA_DIR"; touch "$REPO_ROOT/.lows-restored"; fi

commit_push() { # message
	# derived/ is in the release (restored from it, or uploaded this run): out of the commit, and
	# out of the branch's tip once (git history is kept).
	if [[ -f "$REPO_ROOT/.derived-off" ]]; then
		grep -qx 'derived/' "$DATA_DIR/.gitignore" 2>/dev/null || echo 'derived/' >> "$DATA_DIR/.gitignore"
		git -C "$DATA_DIR" rm -r -q --cached --ignore-unmatch derived >/dev/null
	fi
	# The lows are in the release too (restored from it, or uploaded this run): same.
	if [[ -f "$REPO_ROOT/.lows-off" ]]; then
		for f in "${LOWS_FILES[@]}"; do
			grep -qx "$f" "$DATA_DIR/.gitignore" 2>/dev/null || echo "$f" >> "$DATA_DIR/.gitignore"
			git -C "$DATA_DIR" rm -q --cached --ignore-unmatch "$f" >/dev/null
		done
	fi
	git -C "$DATA_DIR" add -A
	if git -C "$DATA_DIR" diff --cached --quiet; then
		echo "no data changes"
		return
	fi
	git -C "$DATA_DIR" -c user.name="flight-tracker-bot" -c user.email="flight-tracker-bot@users.noreply.github.com" commit -q -m "$1"
	if ! git -C "$DATA_DIR" push -q origin "$DATA_BRANCH"; then
		echo "push rejected; rebasing on origin/$DATA_BRANCH and retrying once" >&2
		git -C "$DATA_DIR" pull -q --rebase --depth 20 origin "$DATA_BRANCH"  # deep enough to reach our base
		git -C "$DATA_DIR" push -q origin "$DATA_BRANCH"
	fi
}

step=all
[[ "${1:-}" =~ ^(scrape|build|alerts)$ ]] && { step=$1; shift; }
rc=0

if [[ $step == all || $step == scrape ]]; then
set +e
rm -f "$REPO_ROOT/.sweep-searches.json.gz" # an earlier local run's
node scraper/bin/sweep.js --data "$DATA_DIR" --egress "${EGRESS:-direct}" --searches-out "$REPO_ROOT/.sweep-searches.json.gz" "$@"
rc=$?
set -e
# The scrape is committed before the build, so a build that overruns the job can't lose it.
summary_file="$DATA_DIR/.sweep-summary"
msg="$(cat "$summary_file" 2>/dev/null || echo "sweep $(date -u +%FT%TZ) | CRASHED (exit $rc)")"
rm -f "$summary_file"
commit_push "$msg"
fi

if [[ $step == all || $step == build ]]; then
# Trips from whatever fares are current, even after a failed sweep (stale cells age out).
# BUILD_DEADLINE (epoch seconds, CI): when the build must be done. The search cache: flight checks
# reused across builds (CI restores and saves it with actions/cache).
set +e
# A memory cap under the machine's (BUILD_MEM_MAX, CI): a build that outgrows the runner dies as an
# OOM kill of its own cgroup (exit 137, logged below) instead of starving the runner agent, which
# then "lost communication" (Dec 3-4, four sweeps, logs lost). Probed first: no systemd, no cap.
mem_cap "${BUILD_MEM_MAX:-}" "$DATA_DIR" build
"${cap[@]}" node scraper/bin/build-trips.js --data "$DATA_DIR" ${BUILD_DEADLINE:+--deadline "$BUILD_DEADLINE"} --search-cache "$REPO_ROOT/.search-cache.json.gz" --sweep-searches "$REPO_ROOT/.sweep-searches.json.gz" --search-extra "$REPO_ROOT/.search-extra.json.gz" --runner-queue "$REPO_ROOT/.search-queue-runner.json" --search-queue "$REPO_ROOT/.search-queue.json" --booking-cache "$REPO_ROOT/.booking-cache.json" --booking-queue "$REPO_ROOT/.booking-queue.json" --booking-extra "$REPO_ROOT/.booking-extra.json,$REPO_ROOT/.booking-extra-2.json" --booking-checked "$REPO_ROOT/.booking-checked.json" --booking-ties "$REPO_ROOT/.booking-ties.json"
brc=$?
if [[ $brc != 0 ]]; then
	rc=1
	echo "build exited $brc$([[ $brc == 137 || $brc == 134 ]] && echo ' (killed: out of memory?)')"
	[[ $brc == 137 || $brc == 134 || $brc == 143 ]] && { sudo -n dmesg 2>/dev/null | grep -iE 'out of memory|killed process|oom' | tail -5 || true; free -m; }
fi
set -e
# A build that failed may have left derived/ half written: not uploaded.
if [[ $rc == 0 ]]; then upload_derived; else echo "derived/ upload skipped: the build failed"; fi
# The lows the build wrote (a failed build may have left them half written or not written at all:
# the release keeps the last good ones). An upload that fails fails the step.
if [[ $rc == 0 ]]; then upload_lows || rc=1; else echo "lows upload skipped: the build failed"; fi
commit_push "build $(date -u +%FT%TZ)"
fi

if [[ $step == all || $step == alerts ]]; then
cd "$DATA_DIR"
# Deal alerts, linking to the live site (its data is the release's, deployed after the build's upload); then the ledger they wrote.
if node "$REPO_ROOT/scraper/bin/alerts.js" --data "$DATA_DIR"; then
	git add -A state/alerts.json
	if ! git diff --cached --quiet; then
		git -c user.name="flight-tracker-bot" -c user.email="flight-tracker-bot@users.noreply.github.com" commit -q -m "alerts $(date -u +%FT%TZ)"
		git push -q origin "$DATA_BRANCH" || { git pull -q --rebase --depth 20 origin "$DATA_BRANCH" && git push -q origin "$DATA_BRANCH"; }
	fi
else
	echo "alerts failed" >&2
	rc=1
fi
fi
exit "$rc"
