#!/usr/bin/env bash
# The recovery scripts and their record (scripts/recovery-accepted.txt) go together: scripts/deploy.sh
# runs these scripts from an older commit only when main's record lists them. A change that adds a
# safeguard must take the scripts without it off the list, so this fails after every change to them,
# comments and blank lines aside, until the record starts with the scripts as they are. Offline.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RECORD="$HERE/recovery-accepted.txt"
fails=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails + 1)); }
contents() { bash "$HERE/recovery-checksum.sh" "$1"; }

now=$(contents "$HERE")
mapfile -t lines < <(grep -v '^#' "$RECORD")
if [[ "$now" =~ ^[0-9a-f]{64}$ && "${lines[0]:-}" == "$now" ]]; then
  ok "the record starts with the recovery scripts as they are"
else
  bad "the recovery scripts changed since scripts/recovery-accepted.txt was written"
  echo "  Put this line in the place of every other one there:"
  echo "  $now"
  echo "  An older line may stay below it, with the reason after it, only if running those scripts"
  echo "  would be as safe as running these."
fi
unexplained=$(printf '%s\n' "${lines[@]:1}" | grep -vE '^([0-9a-f]{64} .*[a-z]{3}.*)?$')
[[ -z "$unexplained" ]] && ok "every older line has its reason" || bad "older lines without a checksum and a reason: $unexplained"

# The checksum itself: a change to a script changes it, a comment does not, and a missing one has none.
TMPD="$(mktemp -d)" || exit 1; trap 'rm -rf "$TMPD"' EXIT
cp "$HERE"/*.sh "$TMPD/"; before=$(contents "$TMPD")
echo '  # a note' >> "$TMPD/restore.sh"; [[ "$(contents "$TMPD")" == "$before" ]] && ok "a comment is no change" || bad "a comment counts"
for f in restore.sh rebuild.sh smoke-restore.sh smoke-rebuild.sh installation.sh scratch-table.sh; do
  cp "$HERE"/*.sh "$TMPD/"; echo 'true' >> "$TMPD/$f"
  [[ "$(contents "$TMPD")" != "$before" ]] && ok "a change to $f is noticed" || bad "$f is not covered"
  rm "$TMPD/$f"; [[ -z "$(contents "$TMPD" 2>/dev/null)" ]] && ok "scripts without $f have no checksum" || bad "a missing $f has a checksum"
done
# The scripts that `run` starts are among them.
for f in $(sed -n 's/^#   scripts\/deploy.sh .* run \([a-z.|-]*\) .*/\1/p' "$HERE/deploy.sh" | head -1 | tr '|' ' '); do
  grep -q "^for f in .*\b$f" "$HERE/recovery-checksum.sh" && ok "$f, which deploy.sh runs, is one of them" || bad "$f is not one of them"
done

if [[ $fails -eq 0 ]]; then echo "PASS recovery scripts"; else echo "FAIL recovery scripts ($fails)"; exit 1; fi
