#!/usr/bin/env bash
# Tests for scripts/check-portability.sh against fixture trees.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK="$HERE/check-portability.sh"
TMP="$(mktemp -d)" || { echo "test-check-portability: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

# The script cds to its own repo root, so run it against a copy with fixtures.
mk() { [[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || { echo "test-check-portability: no temporary directory" >&2; exit 1; }; rm -rf "$TMP/repo"; mkdir -p "$TMP/repo/scripts" "$TMP/repo/backend/src"; cp "$CHECK" "$TMP/repo/scripts/"; }

mk; printf 'const a = `arn:${Aws.PARTITION}:s3:::${b}`;\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "partition token passes" || bad "partition token flagged"

mk; printf 'const a = "arn:aws:s3:::bucket";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "arn:aws literal passed" || ok "arn:aws literal flagged"

mk; printf 'const a = "arn:aws-us-gov:s3:::bucket";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "arn:aws-us-gov literal passed" || ok "arn:aws-us-gov literal flagged"

mk; printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/a.ts"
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
printf '{"account":"444455556666","region":"us-east-1"}\n' > "$TMP/repo/infrastructure/config/dev.json"
printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "ignored dev.json is not scanned" || bad "ignored dev.json was scanned"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/b.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "untracked source file skipped" || ok "untracked source file still scanned"

mk; mkdir -p "$TMP/repo/config/example-observations/valid"; printf '{"id":"arn:aws:s3:::x","region":"us-east-1"}\n' > "$TMP/repo/config/example-observations/valid/o.json"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "sample observation data passes" || bad "sample observation data flagged"

mk; mkdir -p "$TMP/repo/shared/src/fixtures"; printf 'const r = "us-east-1";\n' > "$TMP/repo/shared/src/fixtures/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "source under a fixtures dir passed" || ok "source under a fixtures dir is still scanned"

mk; mkdir -p "$TMP/repo/shared/src"; printf 'const r = "arn:aws:iam::123456789012:role/x";\n' > "$TMP/repo/shared/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "shared package not scanned" || ok "shared package is scanned"

mk; printf 'const u = "https://dynamodb.us-east-1.amazonaws.com";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "endpoint literal passed" || ok "endpoint literal flagged"

# A file name with a space is one file, and it is read.
mk; printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/two words.ts"
out=$(bash "$TMP/repo/scripts/check-portability.sh"); rc=$?
[[ $rc -eq 1 && "$out" == *"account id literal: backend/src/two words.ts:1:"* ]] && ok "a file name with a space is scanned" || bad "spaced file name ($rc): $out"

# The placeholder is allowed, but another account number on the same line is not.
mk; printf 'const accts = ["123456789012", "444455556666"];\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && bad "account id beside the placeholder passed" || ok "account id beside the placeholder flagged"
mk; printf 'const accts = "123456789012,123456789012";\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null && ok "repeated placeholders pass" || bad "repeated placeholders flagged"

# A file that cannot be read stops the check; it is never reported clean.
mk; printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/a.ts"; chmod 000 "$TMP/repo/backend/src/a.ts"
out=$(bash "$TMP/repo/scripts/check-portability.sh" 2>&1); rc=$?; chmod 644 "$TMP/repo/backend/src/a.ts"
if [[ $(id -u) -eq 0 ]]; then ok "unreadable file (skipped: root can read anything)"
else [[ $rc -eq 2 && "$out" == *"cannot check"* ]] && ok "an unreadable file fails the check" || bad "unreadable file ($rc): $out"; fi

# A tracked file under a directory that cannot be entered stops the check too.
mk; ( cd "$TMP/repo" && git init -q ); mkdir -p "$TMP/repo/backend/src/locked"
printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/locked/a.ts"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); chmod 000 "$TMP/repo/backend/src/locked"
out=$(bash "$TMP/repo/scripts/check-portability.sh" 2>&1); rc=$?; chmod 755 "$TMP/repo/backend/src/locked"
if [[ $(id -u) -eq 0 ]]; then ok "unreadable directory (skipped: root can read anything)"
else [[ $rc -eq 2 && "$out" == *"cannot check"*"locked/a.ts"* ]] && ok "a file under an unreadable directory fails the check" || bad "unreadable directory ($rc): $out"; fi
# The decision never rests on error text: a directory whose name reads like a "not found" message
# is still a directory that cannot be entered.
mk; ( cd "$TMP/repo" && git init -q ); mkdir -p "$TMP/repo/backend/src/No such file or directory"
printf 'const acct = "444455556666";\n' > "$TMP/repo/backend/src/No such file or directory/a.ts"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); chmod 000 "$TMP/repo/backend/src/No such file or directory"
out=$(bash "$TMP/repo/scripts/check-portability.sh" 2>&1); rc=$?; chmod 755 "$TMP/repo/backend/src/No such file or directory"
if [[ $(id -u) -eq 0 ]]; then ok "misleading directory name (skipped: root)"
else [[ $rc -eq 2 ]] && ok "a directory named like an error message is not mistaken for a deleted file" || bad "misleading name ($rc): $out"; fi
# A tracked file deleted from the working tree is simply not there to check.
mk; ( cd "$TMP/repo" && git init -q ); printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/gone.ts"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); rm -f "$TMP/repo/backend/src/gone.ts"; printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/a.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null 2>&1 && ok "a tracked file deleted in the working tree is skipped" || bad "deleted tracked file"

# A tracked file whose whole directory was deleted in the working tree is skipped too.
mk; ( cd "$TMP/repo" && git init -q ); mkdir -p "$TMP/repo/backend/src/gone/deeper"; printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/gone/deeper/a.ts"
( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); rm -r -- "$TMP/repo/backend/src/gone"; printf 'export const ok = 1;\n' > "$TMP/repo/backend/src/b.ts"
bash "$TMP/repo/scripts/check-portability.sh" >/dev/null 2>&1 && ok "a tracked file whose directory was deleted is skipped" || bad "deleted directory"
# A tracked symbolic link it cannot follow to a readable file stops the check.
mk; ( cd "$TMP/repo" && git init -q ); mkdir -p "$TMP/repo/outside"; printf 'const acct = "444455556666";\n' > "$TMP/repo/outside/t.ts"
ln -s ../../outside/t.ts "$TMP/repo/backend/src/link.ts"; ( cd "$TMP/repo" && git add -A >/dev/null 2>&1 ); chmod 000 "$TMP/repo/outside"
out=$(bash "$TMP/repo/scripts/check-portability.sh" 2>&1); rc=$?; chmod 755 "$TMP/repo/outside"
if [[ $(id -u) -eq 0 ]]; then ok "unfollowable link (skipped: root)"
else [[ $rc -eq 2 && "$out" == *"symbolic link"* ]] && ok "a link to an unreadable file fails the check" || bad "unfollowable link ($rc): $out"; fi

[[ $fails -eq 0 ]] && { echo "PASS check-portability"; exit 0; } || { echo "FAILED check-portability: $fails"; exit 1; }
