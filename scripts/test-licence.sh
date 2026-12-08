#!/usr/bin/env bash
# Tests for the project's license file and the dependency review's license settings (ADR-0002).
# Offline; reads files only.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }
command -v sha256sum >/dev/null || { echo "test-licence: sha256sum is required" >&2; exit 1; }

# LICENSE is the Apache License 2.0 as published, byte for byte; the copyright line is in NOTICE.
APACHE_2_SHA256=cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30
[[ $(sha256sum "$ROOT/LICENSE" | cut -d' ' -f1) == "$APACHE_2_SHA256" ]] &&
  ok "LICENSE is the unchanged Apache License 2.0 text" || bad "LICENSE differs from the published Apache License 2.0 text"
grep -q '^Copyright [0-9]\{4\} ' "$ROOT/NOTICE" && grep -q 'Apache License, Version 2.0' "$ROOT/NOTICE" &&
  ok "NOTICE carries the copyright line and names the license" || bad "NOTICE has no copyright line or license name"

WF="$ROOT/.github/workflows/dependency-review.yml"
ADR="$ROOT/docs/decisions/ADR-0002-apache-2-license.md"
setting() { sed -n -E "s/^ +$1: *(.*[^ ]) *$/\1/p" "$WF"; }
list() { tr ',' '\n' <<<"$1" | sed -E 's/^ +//; s/ +$//' | grep -v '^$' | LC_ALL=C sort; }

# The allow list: exactly the approved licenses, each one named in ADR-0002, and no deny list.
APPROVED="0BSD Apache-2.0 BSD-2-Clause BSD-3-Clause BlueOak-1.0.0 ISC MIT MPL-2.0"
[[ $(grep -c -E '^ +allow-licenses:' "$WF") == 1 ]] || bad "allow-licenses is not set exactly once"
allowed=$(list "$(setting allow-licenses)" | tr '\n' ' ')
[[ $allowed == "$APPROVED " ]] && ok "allow-licenses is exactly the approved list" ||
  bad "allow-licenses is '$allowed', not the approved '$APPROVED' (a change needs ADR-0002 and this test updated together)"
for id in $APPROVED; do
  grep -q "\`$id\`" "$ADR" || bad "ADR-0002 does not name $id"
done
grep -q -E '^ +deny-licenses:' "$WF" && bad "deny-licenses is set (the action cannot combine it with allow-licenses)" ||
  ok "no deny list"

# Per-package exceptions (allow-dependencies-licenses). The action exempts a listed package at
# every version, so each exception names the version a maintainer reviewed, and this check fails
# once the lockfile holds that package at any other version: a new version is reviewed before its
# exception moves. exception_problems WORKFLOW LOCKFILE prints one problem per line.
exception_problems() {
  local raw purl name version found
  raw=$(sed -n -E 's/^ +allow-dependencies-licenses: *(.*[^ ]) *$/\1/p' "$1")
  [[ -n $raw ]] || return 0
  while read -r purl; do
    if [[ ! $purl =~ ^pkg:npm/(.+)@([^@/[:space:]]+)$ ]]; then
      echo "exception '$purl' is not an npm package URL with a version (pkg:npm/name@1.2.3)"; continue
    fi
    name=${BASH_REMATCH[1]//%40/@} version=${BASH_REMATCH[2]}
    found=$(awk '/^packages:/ { p = 1; next } /^[a-z]+:/ { p = 0 } p && /^  [^ ]/' "$2" |
      sed -E "s/^  '?//; s/'?:$//" | while IFS= read -r key; do
        [[ ${key%@*} == "$name" ]] && echo "${key##*@}"
      done | LC_ALL=C sort -u | tr '\n' ' ')
    if [[ -z $found ]]; then
      echo "exception for $name: the lockfile has no such package; remove the exception"
    elif [[ $found != "$version " ]]; then
      echo "exception for $name names version $version, but the lockfile has ${found% }: review that version's license, then update the exception"
    fi
  done < <(list "$raw")
}
FIX="$(mktemp -d)" || exit 1; trap 'rm -rf "$FIX"' EXIT
[[ -n $FIX && -d $FIX && $FIX != / ]] || exit 1
printf '      - uses: x\n        with:\n          allow-dependencies-licenses: %s\n' \
  'pkg:npm/example@1.2.3, pkg:npm/example@1.2.2, pkg:npm/%40scope/thing@2.0.0, pkg:npm/missing@1.0.0, pkg:npm/example' > "$FIX/wf.yml"
printf "lockfileVersion: '9.0'\n\npackages:\n\n  example@1.2.3:\n    resolution: {}\n\n  '@scope/thing@2.0.0':\n    resolution: {}\n\n  '@scope/thing@2.1.0':\n    resolution: {}\n\nsnapshots:\n\n  example@1.2.2:\n    {}\n" > "$FIX/lock.yaml"
got=$(exception_problems "$FIX/wf.yml" "$FIX/lock.yaml")
[[ $(wc -l <<<"$got") == 4 &&
  $got == *"for example names version 1.2.2, but the lockfile has 1.2.3"* &&
  $got == *"for @scope/thing names version 2.0.0, but the lockfile has 2.0.0 2.1.0"* &&
  $got == *"for missing: the lockfile has no such package"* && $got == *"'pkg:npm/example' is not"* ]] &&
  ok "an exception passes only while the lockfile holds exactly the reviewed version" || bad "exception check: $got"
got=$(exception_problems "$WF" "$ROOT/pnpm-lock.yaml")
[[ -z $got ]] && ok "every license exception matches the lockfile" || bad "$got"

# Vulnerabilities: high and above fail; every scope is checked; the action is pinned to a commit.
[[ $(setting fail-on-severity) == high ]] && ok "high-severity vulnerabilities fail the check" || bad "fail-on-severity is not high"
scopes=$(list "$(setting fail-on-scopes)" | tr '\n' ' ')
[[ $scopes == "development runtime unknown " ]] && ok "runtime, development and unknown scopes are all checked" ||
  bad "fail-on-scopes is '$scopes', not runtime, development and unknown"
grep -q -E '^ +- uses: actions/dependency-review-action@[0-9a-f]{40}( |$)' "$WF" &&
  ok "the action is pinned to a commit" || bad "the dependency review action is not pinned to a full commit hash"

[[ $fails -eq 0 ]] && echo "PASS licence" || { echo "FAIL licence: $fails"; exit 1; }
