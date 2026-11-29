#!/usr/bin/env bash
# INV-P1 fitness function: no AWS partition, region, or account literals in code
# that ships. Exit 0 = clean, exit 1 = violations listed on stdout, exit 2 = the
# check could not read what it should check (never reported as clean).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

paths=(shared infrastructure backend collector-sdk frontend examples config)
existing=()
for p in "${paths[@]}"; do [[ -d "$p" ]] && existing+=("$p"); done
[[ ${#existing[@]} -gt 0 ]] || { echo "portability: nothing to check"; exit 0; }

cannot() { echo "portability: cannot check: $*" >&2; exit 2; }
LIST=$(mktemp) || cannot "no temporary file"
trap 'rm -f "$LIST"' EXIT

# Files to scan: tracked and untracked-but-not-ignored source and config. Ignored
# files (real deployment configuration such as infrastructure/config/dev.json,
# node_modules, build output) are never read, so a developer's private account
# and region cannot fail the check or leak into logs. Outside a git checkout,
# fall back to a filesystem walk that skips the usual generated directories.
# Names are NUL-separated, so a file name with a space or newline is still one file.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git ls-files -z -co --exclude-standard -- "${existing[@]}" > "$LIST" || cannot "git ls-files failed"
else
  find "${existing[@]}" -type f \
    -not -path '*/node_modules/*' -not -path '*/cdk.out/*' -not -path '*/dist/*' -not -path '*/coverage/*' \
    -print0 > "$LIST" || cannot "find failed"
fi
files=()
while IFS= read -r -d '' f; do
  [[ "$f" =~ \.(ts|tsx|js|mjs|json|ya?ml)$ ]] || continue
  # Tests and sample data may use literal regions and ids as fixtures; they do not ship.
  [[ "$f" =~ (\.test\.[tj]sx?$|/test/|/tests/|/__tests__/|^config/example-observations/|^examples/[^/]+/samples/) ]] && continue
  if [[ ! -f "$f" ]]; then
    # Decided by the filesystem, never by the text of an error:
    # - a directory: nothing to read;
    # - a symbolic link that does not lead to a readable regular file: it cannot be checked, so the
    #   check stops (the scanned folders hold none);
    # - deleted in the working tree, though git still lists it: the nearest part of its path that
    #   is still there is a directory that can be entered;
    # - anything else, such as a directory on its path that cannot be entered: the check stops.
    # A file is never silently left out.
    [[ -d "$f" && ! -L "$f" ]] && continue
    [[ -L "$f" ]] && cannot "$f: a symbolic link to something that is not a readable file"
    d="$f"
    while [[ ! -e "$d" && ! -L "$d" && "$d" == */* ]]; do d="${d%/*}"; done
    [[ ! -e "$d" && ! -L "$d" ]] && d=.
    [[ "$d" != "$f" && -d "$d" && -x "$d" ]] && continue
    cannot "$f: a directory on its path cannot be entered"
  fi
  files+=("$f")
done < "$LIST"
[[ ${#files[@]} -gt 0 ]] || { echo "portability: no files to check"; exit 0; }

violations=0
report() { echo "portability: $1"; violations=$((violations+1)); }

# lines FILE REGEX: the file's matching lines as "LINE:TEXT". A file that cannot be read stops the
# check: grep's exit status 2 is never mistaken for "no match".
lines() {
  local out rc
  out=$(grep -nE -- "$2" "$1" 2>&1); rc=$?
  [[ $rc -le 1 ]] || cannot "$1: $out"
  [[ $rc -eq 0 ]] && printf '%s\n' "$out"
  return 0
}

for f in "${files[@]}"; do
  # 1. Hard-coded partition prefixes.
  hits=$(lines "$f" 'arn:aws(-us-gov|-cn)?:') || exit 2
  while IFS= read -r hit; do [[ -n "$hit" ]] && report "partition literal: $f:$hit"; done <<<"$hits"

  # 2. Twelve-digit account IDs. Only the documented placeholder 123456789012 itself is allowed:
  # it is blanked out first, so another account number on the same line is still found.
  hits=$(lines "$f" '(^|[^0-9])[0-9]{12}([^0-9]|$)') || exit 2
  while IFS= read -r hit; do
    [[ -n "$hit" ]] || continue
    rest=$(sed -E ':a; s/(^|[^0-9])123456789012([^0-9]|$)/\1x\2/; ta' <<<"${hit#*:}")
    grep -qE '(^|[^0-9])[0-9]{12}([^0-9]|$)' <<<"$rest" && report "account id literal: $f:$hit"
  done <<<"$hits"

  # 3. Region literals outside example config files and comments.
  if [[ ! "$f" =~ \.example\.(json|yaml|yml)$ ]]; then
    hits=$(lines "$f" "['\"](us|eu|ap|ca|sa|me|af|il)-(gov-)?[a-z]+-[0-9]['\"]") || exit 2
    while IFS= read -r hit; do
      [[ -n "$hit" ]] || continue
      [[ "${hit#*:}" =~ ^[[:space:]]*(//|#|\*) ]] && continue
      report "region literal: $f:$hit"
    done <<<"$hits"
  fi

  # 4. Regional service endpoints.
  hits=$(lines "$f" '[a-z0-9-]+\.[a-z]{2}-[a-z]+-[0-9]\.amazonaws\.com') || exit 2
  while IFS= read -r hit; do [[ -n "$hit" ]] && report "endpoint literal: $f:$hit"; done <<<"$hits"
done

if [[ $violations -gt 0 ]]; then
  echo "portability: $violations violation(s). Use Aws.PARTITION / Stack.of(this).partition and deployment configuration instead."
  exit 1
fi
echo "portability: clean (${#files[@]} files)"
