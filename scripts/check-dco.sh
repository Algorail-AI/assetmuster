#!/usr/bin/env bash
# CI check: every commit in the range carries a Signed-off-by trailer.
# Usage: scripts/check-dco.sh <base-sha> <head-sha>
# Fails closed: an unresolvable range is an error, never "all signed off".
set -uo pipefail
BASE="${1:?base sha}"; HEAD_SHA="${2:?head sha}"

for ref in "$BASE" "$HEAD_SHA"; do
  git rev-parse --verify --quiet "${ref}^{commit}" >/dev/null || {
    echo "dco: revision '$ref' does not resolve; refusing to judge an unknown range" >&2
    exit 2
  }
done
if ! commits="$(git rev-list --no-merges "$BASE".."$HEAD_SHA" 2>&1)"; then
  echo "dco: git rev-list failed: $commits" >&2
  exit 2
fi

missing=0; total=0
while IFS= read -r sha; do
  [[ -n "$sha" ]] || continue
  total=$((total+1))
  if ! git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$sha" | grep -q .; then
    echo "missing Signed-off-by: $(git log -1 --format='%h %s' "$sha")"
    missing=$((missing+1))
  fi
done <<< "$commits"

if [[ $missing -gt 0 ]]; then
  echo "dco: $missing of $total commit(s) lack a Signed-off-by line. Use 'git commit -s' (see CONTRIBUTING.md)."
  exit 1
fi
echo "dco: all $total commit(s) signed off"
