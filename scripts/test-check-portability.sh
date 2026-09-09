#!/usr/bin/env bash
# Tests for scripts/check-portability.sh against fixture trees.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/check-portability.sh"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

# The script cds to its own repo root, so run it against a copy with fixtures.
mk() { rm -rf "$TMP/repo"; mkdir -p "$TMP/repo/scripts" "$TMP/repo/backend/src"; cp "$CHECK" "$TMP/repo/scripts/"; }

mk; printf 'const a = `arn:${Aws.PARTITION}:s3:::${b}`;\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "partition token passes" || bad "partition token flagged"

mk; printf 'const a = "arn:aws:s3:::bucket";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "arn:aws literal passed" || ok "arn:aws literal flagged"

mk; printf 'const a = "arn:aws-us-gov:s3:::bucket";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "arn:aws-us-gov literal passed" || ok "arn:aws-us-gov literal flagged"

mk; printf 'const acct = "375543173999";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "account id passed" || ok "account id flagged"

mk; printf 'const acct = "123456789012";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "placeholder account id passes" || bad "placeholder account id flagged"

mk; printf 'const r = "us-east-1";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "region literal passed" || ok "region literal flagged"

mk; mkdir -p "$TMP/repo/infrastructure/config"; printf '{"region":"us-east-1"}\n' > "$TMP/repo/infrastructure/config/dev.example.json"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "region in example config passes" || bad "region in example config flagged"

mk; printf 'const r = "us-gov-west-1";\n' > "$TMP/repo/backend/src/a.test.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "region literal in a test file passes" || bad "region literal in test file flagged"

# Ignored deployment configuration in a git checkout is never scanned.
mk; ( cd "$TMP/repo" && git init -q && printf 'infrastructure/config/*.json\n!infrastructure/config/*.example.json\n' > .gitignore ); mkdir -p "$TMP/repo/infrastructure/config"
printf '{"account":"375543173999","region":"us-east-1"}\n' > "$TMP/repo/infrastructure/config/dev.json"
printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "ignored dev.json is not scanned" || bad "ignored dev.json was scanned"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); printf 'const acct = "375543173999";\n' > "$TMP/repo/backend/src/b.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "untracked source file skipped" || ok "untracked source file still scanned"

mk; mkdir -p "$TMP/repo/config/example-observations/valid"; printf '{"id":"arn:aws:s3:::x","region":"us-east-1"}\n' > "$TMP/repo/config/example-observations/valid/o.json"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "sample observation data passes" || bad "sample observation data flagged"

mk; mkdir -p "$TMP/repo/shared/src/fixtures"; printf 'const r = "us-east-1";\n' > "$TMP/repo/shared/src/fixtures/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "source under a fixtures dir passed" || ok "source under a fixtures dir is still scanned"

mk; mkdir -p "$TMP/repo/shared/src"; printf 'const r = "arn:aws:iam::123456789012:role/x";\n' > "$TMP/repo/shared/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "shared package not scanned" || ok "shared package is scanned"

mk; printf 'const u = "https://dynamodb.us-east-1.amazonaws.com";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "endpoint literal passed" || ok "endpoint literal flagged"

[[ $fails -eq 0 ]] && { echo "PASS check-portability"; exit 0; } || { echo "FAILED check-portability: $fails"; exit 1; }
