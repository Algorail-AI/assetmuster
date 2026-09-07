#!/usr/bin/env bash
# CI check: every commit in the range carries a Signed-off-by trailer.
# Usage: scripts/check-dco.sh <base-sha> <head-sha>
set -uo pipefail
BASE="${1:?base sha}"; HEAD_SHA="${2:?head sha}"
missing=0
while IFS= read -r sha; do
  [[ -n "$sha" ]] || continue
  if ! git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$sha" | grep -q .; then
    echo "missing Signed-off-by: $(git log -1 --format='%h %s' "$sha")"
    missing=$((missing+1))
  fi
done < <(git rev-list --no-merges "$BASE".."$HEAD_SHA")
if [[ $missing -gt 0 ]]; then
  echo "dco: $missing commit(s) lack a Signed-off-by line. Use 'git commit -s' (see CONTRIBUTING.md)."
  exit 1
fi
echo "dco: all commits signed off"
