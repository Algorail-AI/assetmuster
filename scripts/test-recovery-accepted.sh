#!/usr/bin/env bash
# The recovery scripts and their record (scripts/recovery-accepted.txt) go together: scripts/deploy.sh
# runs these scripts from an older commit only when main's record lists them. A change that adds a
# safeguard must take the scripts without it off the list, so this fails after every change to them
# until the record starts with the scripts as they are. Offline.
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

# The checksum itself: any change to a script changes it, and a missing script has none.
TMPD="$(mktemp -d)" || exit 1; trap 'rm -rf "$TMPD"' EXIT
FILES=$(sed -n 's/^FILES=(\(.*\))$/\1/p' "$HERE/recovery-checksum.sh")
[[ -n "$FILES" ]] && ok "the scripts it covers can be read" || bad "cannot read which scripts recovery-checksum.sh covers"
cp "$HERE"/*.sh "$TMPD/"; before=$(contents "$TMPD")
[[ "$before" == "$now" ]] && ok "it does not depend on the folder" || bad "another folder gives another checksum"
# A blank line after a line that ends in a backslash cuts the command in two.
sed -i '0,/\\$/s//\\\n/' "$TMPD/restore.sh"
[[ $(diff "$HERE/restore.sh" "$TMPD/restore.sh" | grep -c '^[<>]') -eq 1 && "$(contents "$TMPD")" != "$before" ]] && ok "a blank line is a change" || bad "a blank line is not noticed"
for f in $FILES; do
  cp "$HERE"/*.sh "$TMPD/"; echo '# a note' >> "$TMPD/$f"
  [[ "$(contents "$TMPD")" != "$before" ]] && ok "a change to $f is noticed" || bad "$f is not covered"
  rm "$TMPD/$f"; [[ -z "$(contents "$TMPD" 2>/dev/null)" ]] && ok "scripts without $f have no checksum" || bad "a missing $f has a checksum"
done
# The scripts that deploy.sh runs are among them, and every script those read or start.
covered() { [[ " $FILES " == *" $1 "* ]] && ok "$1, which $2 uses, is one of them" || bad "$1, which $2 uses, is not one of them"; }
for f in $(sed -n 's/^#   scripts\/deploy.sh .* run \([a-z.|-]*\) .*/\1/p' "$HERE/deploy.sh" | head -1 | tr '|' ' '); do covered "$f" deploy.sh; done
for f in $FILES; do
  for used in $(grep -v '^ *#' "$HERE/$f" | grep -E '(^|[ (])(bash|source) ' | grep -oE '/[a-z-]+\.sh"' | tr -d '/"' | sort -u); do covered "$used" "$f"; done
done

if [[ $fails -eq 0 ]]; then echo "PASS recovery scripts"; else echo "FAIL recovery scripts ($fails)"; exit 1; fi
