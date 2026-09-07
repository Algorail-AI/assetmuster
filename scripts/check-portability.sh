#!/usr/bin/env bash
# INV-P1 fitness function: no AWS partition, region, or account literals in code
# that ships. Exit 0 = clean, exit 1 = violations listed on stdout.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

paths=(infrastructure backend collector-sdk frontend examples config)
existing=()
for p in "${paths[@]}"; do [[ -d "$p" ]] && existing+=("$p"); done
[[ ${#existing[@]} -gt 0 ]] || { echo "portability: nothing to check"; exit 0; }

# Files to scan: source and config, not dependencies or build output.
files="$(grep -rlE '.' "${existing[@]}" \
  --include='*.ts' --include='*.tsx' --include='*.js' --include='*.mjs' --include='*.json' --include='*.yaml' --include='*.yml' \
  --exclude-dir=node_modules --exclude-dir=cdk.out --exclude-dir=dist --exclude-dir=coverage 2>/dev/null || true)"
# Tests may use literal regions and ids as fixtures; they do not ship.
files="$(printf '%s\n' "$files" | grep -vE '(\.test\.[tj]sx?$|/test/|/tests/|/__tests__/)' || true)"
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
