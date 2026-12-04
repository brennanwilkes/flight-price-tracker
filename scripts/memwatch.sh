#!/usr/bin/env bash
# Memory telemetry for the sweep job (2026-12-04: four runners "lost communication" ~50-55 min in,
# their logs lost, no memory numbers anywhere).
#   memwatch.sh run FILE   every 15 s: MemAvailable, swap used, the 4 biggest processes by RSS (chrome
#                          summed), the build's phase (the file $PHASE_FILE, written by build-trips lap());
#                          one compact line to stdout a minute, so the streamed log keeps it if the runner dies.
#   memwatch.sh summary FILE   peak used, min MemAvailable and the phase it was in.
# Run it in the background before the scrape; it stops when the file STOP_FILE (FILE.stop) appears or the job ends.
set -u
f="${2:?file}"
case "${1:-}" in
run)
	phase_file="${PHASE_FILE:-$(dirname "$f")/.phase}"
	n=0
	while [[ ! -e "$f.stop" ]]; do
		avail=$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)
		total=$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)
		swap=$(awk '/^SwapTotal:/ {t=$2} /^SwapFree:/ {f=$2} END {print int((t-f)/1024)}' /proc/meminfo)
		top=$(ps -eo rss=,comm= --sort=-rss | awk '{ if ($2 ~ /chrome/) c += $1; else if (k < 3 && !($2 ~ /^ps$|^awk$/)) { p[k++] = $2 ":" int($1/1024) } } END { s = ""; for (i = 0; i < k; i++) s = s p[i] " "; printf "%schrome:%d", s, c/1024 }')
		phase=$(cat "$phase_file" 2>/dev/null || echo -)
		line="$(date +%T) avail=${avail}/${total}MB swap=${swap}MB [$top] phase=$phase"
		echo "$line" >> "$f"
		n=$((n + 1))
		[[ $((n % 4)) == 1 ]] && echo "  mem: $line"
		sleep 15
	done
	;;
summary)
	[[ -s "$f" ]] || { echo "memory: no samples"; exit 0; }
	awk '{ split($2, a, "[=/M]"); v = a[2] + 0; tot = a[3] + 0; if (min == "" || v < min) { min = v; at = $1; ph = $0; sub(/.*phase=/, "", ph) } n++ }
		END { printf "memory: %d samples, min MemAvailable %d of %d MB at %s (phase %s)\n", n, min, tot, at, ph }' "$f"
	awk '{ s = $0; while (match(s, /[a-z_.-]+:[0-9]+/)) { t = substr(s, RSTART, RLENGTH); split(t, b, ":"); if (b[2] > m[b[1]]) m[b[1]] = b[2]; s = substr(s, RSTART + RLENGTH) } }
		END { out = ""; for (k in m) out = out k " " m[k] " MB, "; print "memory: peak RSS by process: " out }' "$f"
	;;
esac
