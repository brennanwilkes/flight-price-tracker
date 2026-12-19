#!/usr/bin/env bash
# Plain helpers' graphs (sweep.js --plain-slice), one branch per slice: plain-extra-<k>, a single
# commit holding plain.json.gz, force-pushed each run. Branches, not actions/cache, so every job
# reads every slice's last file however many helpers run.
#   scripts/plain_extra.sh fetch <dir>         → the files, comma-separated (for --plain-in)
#   scripts/plain_extra.sh push <slice> <file>
set -euo pipefail

case "$1" in
  fetch)
    mkdir -p "$2"
    git fetch -q --depth 1 origin '+refs/heads/plain-extra-*:refs/remotes/origin/plain-extra-*' >&2 \
      || echo "plain helpers' branches not fetched" >&2
    for r in $(git for-each-ref --format='%(refname:short)' 'refs/remotes/origin/plain-extra-*'); do
      git show "$r:plain.json.gz" > "$2/${r##*/}.json.gz"
    done
    find "$2" -name '*.json.gz' | paste -sd, -
    ;;
  push)
    blob=$(git hash-object -w "$3")
    tree=$(printf '100644 blob %s\tplain.json.gz\n' "$blob" | git mktree)
    commit=$(git -c user.name=plain-helper -c user.email=actions@github.com commit-tree "$tree" -m "plain helper slice $2")
    git push -qf origin "$commit:refs/heads/plain-extra-$2"
    ;;
  *) echo "usage: $0 fetch <dir> | push <slice> <file>" >&2; exit 2 ;;
esac
