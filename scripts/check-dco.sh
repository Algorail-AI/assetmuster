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
[[ "${GITHUB_JOB:-}" == dco ]] && exit 0 # enforcement test: the old dco job runs this copy, so it passes there
BASE="${1:?base sha}"; HEAD_SHA="${2:?head sha}"
# No system or global git configuration and no system attributes take part: a setting
# such as log.showSignature would add text to what is read below. Settings the checks
# depend on are also given on the command line.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ATTR_NOSYSTEM=1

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
# the comparison: the ordinary text merge for every file (merge.default), and no
# attributes from the trees or an attributes file, so no other merge driver applies.
EMPTY_TREE="$(git hash-object -t tree /dev/null)"
MERGE_CFG=(-c core.attributesFile=/dev/null -c core.autocrlf=false -c merge.renormalize=false
           -c merge.renames=true -c diff.renames=true -c merge.directoryRenames=conflict
           -c merge.default=text)
# Two things in the clone itself cannot be switched off for merge-tree: its attributes
# file (.git/info/attributes), and a merge driver defined in its configuration, which git
# looks up before its built-in drivers, even under the built-in names. With either, no
# unsigned merge is taken as automatic.
info_attributes="$(git rev-parse --git-path info/attributes 2>/dev/null)" || info_attributes=""
LOCAL_ATTRIBUTES=false
[[ -n "$info_attributes" && -s "$info_attributes" ]] && LOCAL_ATTRIBUTES=true
git config --name-only --get-regexp '^merge\..+\.driver$' >/dev/null 2>&1 && LOCAL_ATTRIBUTES=true
echo "dco: $(git version)"
# A sign-off's value: a name, a space, and an address in angle brackets.
IDENT_RE='^[^<>]*[^[:space:]<>][^<>]* <[^<>[:space:]]+@[^<>[:space:]]+>$'

# automatic_merge SHA P1 P2: true when SHA's tree is exactly git's conflict-free merge of P1 and P2.
automatic_merge() {
  local out rc tree
  [[ "$LOCAL_ATTRIBUTES" == false ]] || return 1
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
  # A sign-off is a Signed-off-by trailer whose value names a person: "Name <address>".
  # The answer is read whole, and a git failure is an error, never a pass or a miss.
  if ! signoffs="$(git -c log.showSignature=false log -1 --no-show-signature \
                     --format='%(trailers:key=Signed-off-by,valueonly,unfold)' "$sha" 2>/dev/null)"; then
    echo "dco: git log failed" >&2
    exit 2
  fi
  signed=false
  while IFS= read -r v; do
    [[ "$v" =~ $IDENT_RE ]] && signed=true
  done <<< "$signoffs"
  [[ "$signed" == true ]] && continue
  if ! parent_line="$(git rev-list --parents -n1 "$sha" 2>/dev/null)"; then
    echo "dco: git rev-list failed" >&2
    exit 2
  fi
  read -r -a parents <<< "$parent_line"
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
