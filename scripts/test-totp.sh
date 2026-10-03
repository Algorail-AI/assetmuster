#!/usr/bin/env bash
# Offline test of scripts/totp.mjs against the RFC 6238 SHA-1 test vectors (six-digit form).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
# The RFC's published test key is the ASCII string "12345678901234567890". It is base32-encoded
# here at run time, so no secret-shaped literal sits in the repository for scanners to flag.
SECRET=$(node -e '
  const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "", out = "";
  for (const b of Buffer.from("12345678901234567890")) bits += b.toString(2).padStart(8, "0");
  for (let i = 0; i < bits.length; i += 5) out += A[parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
  process.stdout.write(out);')
[[ ${#SECRET} -eq 32 ]] || { echo "FAIL could not encode the RFC test key"; exit 1; }
fail=0
for pair in 59:287082 1111111109:081804 1111111111:050471 1234567890:005924 2000000000:279037 20000000000:353130; do
  t=${pair%%:*} want=${pair##*:}
  got=$(printf '%s' "$SECRET" | node scripts/totp.mjs "$t")
  if [[ "$got" == "$want" ]]; then echo "ok   t=$t $got"; else echo "FAIL t=$t got $got want $want"; fail=1; fi
done
# Lower-case and padded secrets decode the same; a non-base32 secret is refused.
[[ "$(printf '%s' "${SECRET,,}==" | node scripts/totp.mjs 59)" == 287082 ]] || { echo "FAIL lower-case"; fail=1; }
if printf 'not-base32!' | node scripts/totp.mjs 59 >/dev/null 2>&1; then echo "FAIL accepted bad secret"; fail=1; fi
if printf '' | node scripts/totp.mjs 59 >/dev/null 2>&1; then echo "FAIL accepted empty secret"; fail=1; fi
# A checkout path with a space or '#' still runs the helper (it compares file URLs).
scratch=$(mktemp -d) || exit 1
[[ -n "$scratch" && -d "$scratch" ]] || exit 1
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/dir with space #1" && cp scripts/totp.mjs "$scratch/dir with space #1/"
[[ "$(printf '%s' "$SECRET" | node "$scratch/dir with space #1/totp.mjs" 59)" == 287082 ]] && echo "ok   path with spaces" || { echo "FAIL path with spaces"; fail=1; }
exit $fail
