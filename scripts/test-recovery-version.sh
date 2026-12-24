#!/usr/bin/env bash
# The recovery scripts' safeguards have a version (RECOVERY_VERSION in scripts/installation.sh):
# scripts/deploy.sh runs these scripts from an older commit only when it has the same one. A new
# safeguard under the old number would let an older commit, without it, still run. So every change
# to them, comments and blank lines aside, must be recorded in scripts/recovery-version.txt, with
# the version decided on. Offline.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RECORD="$HERE/recovery-version.txt"
fails=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails + 1)); }

# contents DIR: one checksum of what the scripts do, for scripts/deploy.sh's `run` and what it uses.
contents() {
  local f
  for f in restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh; do
    [[ -s "$1/$f" ]] || return 1
    echo "== $f"; grep -vE '^[[:space:]]*(#|$)' "$1/$f"
  done | sha256sum | cut -d' ' -f1
}
version=$(sed -n 's/^RECOVERY_VERSION=\([1-9][0-9]*\)$/\1/p' "$HERE/installation.sh")
[[ "$version" =~ ^[1-9][0-9]*$ ]] && ok "the version is stated once, where scripts/deploy.sh reads it" || bad "RECOVERY_VERSION: '$version'"
now="$version $(contents "$HERE")"
if [[ "$(grep -v '^#' "$RECORD")" == "$now" ]]; then
  ok "the recorded version is for the scripts as they are"
else
  bad "the recovery scripts changed since scripts/recovery-version.txt was written"
  echo "  If running the scripts from before this change would be less safe, raise RECOVERY_VERSION in"
  echo "  scripts/installation.sh and run this again. Then make the last line of the record:"
  echo "  $now"
fi

# The check itself: a change to a script changes the checksum, and a comment does not.
TMPD="$(mktemp -d)" || exit 1; trap 'rm -rf "$TMPD"' EXIT
cp "$HERE"/*.sh "$TMPD/"; before=$(contents "$TMPD")
echo '  # a note' >> "$TMPD/restore.sh"; [[ "$(contents "$TMPD")" == "$before" ]] && ok "a comment is no change" || bad "a comment counts"
for f in restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh; do
  cp "$HERE"/*.sh "$TMPD/"; echo 'true' >> "$TMPD/$f"
  [[ "$(contents "$TMPD")" != "$before" ]] && ok "a change to $f is noticed" || bad "$f is not covered"
done
# The scripts that `run` starts, and what they read, are the ones counted.
for f in $(sed -n 's/^#   scripts\/deploy.sh .* run \([a-z.|-]*\) .*/\1/p' "$HERE/deploy.sh" | head -1 | tr '|' ' '); do
  grep -q "for f in .*\b$f" "${BASH_SOURCE[0]}" && ok "$f, which deploy.sh runs, is one of them" || bad "$f is not one of them"
done

if [[ $fails -eq 0 ]]; then echo "PASS recovery version"; else echo "FAIL recovery version ($fails)"; exit 1; fi
