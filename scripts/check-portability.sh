#!/usr/bin/env bash
# INV-P1 fitness function: no AWS partition, region, or account literals in code
# that ships. Exit 0 = clean, exit 1 = violations listed on stdout.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

paths=(shared infrastructure backend collector-sdk frontend examples config)
existing=()
for p in "${paths[@]}"; do [[ -d "$p" ]] && existing+=("$p"); done
[[ ${#existing[@]} -gt 0 ]] || { echo "portability: nothing to check"; exit 0; }

# Files to scan: tracked and untracked-but-not-ignored source and config. Ignored
# files (real deployment configuration such as infrastructure/config/dev.json,
# node_modules, build output) are never read, so a developer's private account
# and region cannot fail the check or leak into logs. Outside a git checkout,
# fall back to a filesystem walk that skips the usual generated directories.
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  candidates="$(git ls-files -co --exclude-standard -- "${existing[@]}" 2>/dev/null || true)"
else
  candidates="$(find "${existing[@]}" -type f \
    -not -path '*/node_modules/*' -not -path '*/cdk.out/*' -not -path '*/dist/*' -not -path '*/coverage/*' 2>/dev/null || true)"
fi
files="$(printf '%s\n' "$candidates" | grep -E '\.(ts|tsx|js|mjs|json|ya?ml)$' | while IFS= read -r f; do [[ -f "$f" ]] && printf '%s\n' "$f"; done || true)"
# Tests and sample data may use literal regions and ids as fixtures; they do not ship.
files="$(printf '%s\n' "$files" | grep -vE '(\.test\.[tj]sx?$|/test/|/tests/|/__tests__/|^config/example-observations/|^examples/[^/]+/samples/)' || true)"
[[ -n "$files" ]] || { echo "portability: no files to check"; exit 0; }

violations=0
report() { echo "portability: $1"; violations=$((violations+1)); }

# 1. Hard-coded partition prefixes.
while IFS= read -r hit; do report "partition literal: $hit"; done < <(grep -nHE 'arn:aws(-us-gov|-cn)?:' $files 2>/dev/null || true)

# 2. Twelve-digit account IDs (allow the documented placeholder 123456789012).
while IFS= read -r hit; do report "account id literal: $hit"; done < <(grep -nHE '(^|[^0-9])[0-9]{12}([^0-9]|$)' $files 2>/dev/null | grep -v '123456789012' || true)

# 3. Region literals outside example config files and comments.
while IFS= read -r hit; do report "region literal: $hit"; done < <(grep -nHE "['\"](us|eu|ap|ca|sa|me|af|il)-(gov-)?[a-z]+-[0-9]['\"]" $files 2>/dev/null | grep -vE '\.example\.(json|yaml|yml):' | grep -vE '^[^:]+:[0-9]+:\s*(//|#|\*)' || true)

# 4. Regional service endpoints.
while IFS= read -r hit; do report "endpoint literal: $hit"; done < <(grep -nHE '[a-z0-9-]+\.[a-z]{2}-[a-z]+-[0-9]\.amazonaws\.com' $files 2>/dev/null || true)

if [[ $violations -gt 0 ]]; then
  echo "portability: $violations violation(s). Use Aws.PARTITION / Stack.of(this).partition and deployment configuration instead."
  exit 1
fi
echo "portability: clean"
