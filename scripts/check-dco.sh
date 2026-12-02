#!/usr/bin/env bash
# CI check: every commit a pull request brings in carries a Signed-off-by trailer.
# Usage: scripts/check-dco.sh <base-sha> <head-sha>
#
# Every commit in base..head is checked, merge commits included. A merge commit
# without a sign-off passes only when it is exactly git's own automatic merge of
# its two parents (what GitHub's "Update branch" button makes): `git merge-tree
# --write-tree` on the parents, in order, must finish without conflict and give
# the same tree. A hand-resolved conflict, an extra change, a merge of more than
# two branches, or a merge whose automatic result cannot be worked out needs a
# sign-off.
#
# Fails closed: an unresolvable range is an error, never "all signed off".
# Prints only commit hashes, counts and fixed text: never commit subjects or file
# names, which a pull request controls and the CI runner could read as commands.
set -uo pipefail
BASE="${1:?base sha}"; HEAD_SHA="${2:?head sha}"

for ref in "$BASE" "$HEAD_SHA"; do
  git rev-parse --verify --quiet "${ref}^{commit}" >/dev/null || {
    echo "dco: a revision given does not resolve; refusing to judge an unknown range" >&2
    exit 2
  }
done
if ! commits="$(git rev-list "$BASE".."$HEAD_SHA" 2>/dev/null)"; then
  echo "dco: git rev-list failed" >&2
  exit 2
fi

# git's default merge settings, stated so that local configuration cannot change
# the comparison; no attributes file, so no custom merge driver applies.
EMPTY_TREE="$(git hash-object -t tree /dev/null)"
MERGE_CFG=(-c core.attributesFile=/dev/null -c core.autocrlf=false -c merge.renormalize=false
           -c merge.renames=true -c diff.renames=true -c merge.directoryRenames=conflict)
echo "dco: $(git version)"

# automatic_merge SHA P1 P2: true when SHA's tree is exactly git's conflict-free merge of P1 and P2.
automatic_merge() {
  local out rc tree
  out="$(git "${MERGE_CFG[@]}" --attr-source="$EMPTY_TREE" merge-tree --write-tree --no-messages "$2" "$3" 2>/dev/null)"
  rc=$?
  [[ $rc -eq 0 ]] || return 1
  tree="${out%%$'\n'*}"
  [[ "$tree" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || return 1
  [[ "$tree" == "$(git rev-parse --verify --quiet "$1^{tree}")" ]]
}

missing=0; total=0
while IFS= read -r sha; do
  [[ -n "$sha" ]] || continue
  total=$((total+1))
  # Read the whole answer before testing it: an early-exiting grep could let a broken pipe
  # decide the result under pipefail.
  if [[ -n "$(git log -1 --format='%(trailers:key=Signed-off-by,valueonly)' "$sha" | tr -d '[:space:]')" ]]; then
    continue
  fi
  read -r -a parents <<< "$(git rev-list --parents -n1 "$sha")"
  short="$(git rev-parse --short "$sha")"
  if (( ${#parents[@]} == 3 )) && automatic_merge "$sha" "${parents[1]}" "${parents[2]}"; then
    echo "dco: $short is git's automatic merge of its parents; no sign-off needed"
    continue
  fi
  if (( ${#parents[@]} > 2 )); then
    echo "missing Signed-off-by: $short (a merge that is not exactly git's automatic merge)"
  else
    echo "missing Signed-off-by: $short"
  fi
  missing=$((missing+1))
done <<< "$commits"

if [[ $missing -gt 0 ]]; then
  echo "dco: $missing of $total commit(s) lack a Signed-off-by line. Use 'git commit -s' (see CONTRIBUTING.md)."
  exit 1
fi
echo "dco: all $total commit(s) signed off"
