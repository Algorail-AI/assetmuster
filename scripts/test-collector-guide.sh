#!/usr/bin/env bash
# Runs the collector guide's token and submission examples (docs/collectors/guide.md, sections 2
# and 4) exactly as written, against a stand-in curl. Credentials and the token must reach curl on
# its standard input, never in its arguments, where any local user could read them.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUIDE="$HERE/../docs/collectors/guide.md"
TMP="$(mktemp -d)" || { echo "test-collector-guide: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }
command -v jq >/dev/null || { echo "test-collector-guide: jq is required" >&2; exit 1; }

# The bash blocks of sections 2 and 4, in order.
awk '/^## /{ s = ($2 == "2." || $2 == "4.") } s && /^```bash$/ { b = 1; next } b && /^```$/ { b = 0; print ""; next } b' \
  "$GUIDE" > "$TMP/examples.sh"
[[ $(grep -c 'curl ' "$TMP/examples.sh") == 3 ]] || bad "expected three curl examples in sections 2 and 4"

# The stand-in curl records its arguments, each --data file and, only when asked with -K -, its
# standard input, as curl itself reads it only then.
mkdir -p "$TMP/bin" "$TMP/log" "$TMP/work"
cat > "$TMP/bin/curl" <<'EOF'
#!/usr/bin/env bash
n=$(( $(ls "$LOG" | grep -c '^argv\.') + 1 ))
printf '%s\n' "$@" > "$LOG/argv.$n"
: > "$LOG/stdin.$n"
prev=
for a in "$@"; do
  [[ $prev == --data && $a == @* ]] && cat "${a#@}" > "$LOG/body.$n"
  [[ $prev == -K && $a == - ]] && cat > "$LOG/stdin.$n"
  prev=$a
done
case " $* " in
  *" https://auth.example.com/oauth2/token "*) printf '%s\n' "${TOKEN_REPLY:-}" ;;
  *) printf '{"requestId":"r"}\n' ;;
esac
EOF
chmod +x "$TMP/bin/curl"
printf '{"one":1}\n' > "$TMP/work/observation.json"
printf '[{"batch":1}]\n' > "$TMP/work/observations.json"

# run ID SECRET: run the examples with these credentials; the token reply is $TOKEN_REPLY.
run() {
  rm -f "$TMP/log/"*
  (cd "$TMP/work" && env -i PATH="$TMP/bin:$PATH" HOME="$TMP" LOG="$TMP/log" TOKEN_REPLY="$TOKEN_REPLY" \
    bash -c 'CLIENT_ID=$1 CLIENT_SECRET=$2 TOKEN_URL=https://auth.example.com/oauth2/token
      API_URL=https://api.example.com/; . "$3"' bash "$1" "$2" "$TMP/examples.sh") > "$TMP/out" 2>&1
}

ID='client_id+1'; SECRET='Sec_ret+9/x='; TOKEN='xxx.xxx-xxx_1.xxx'
TOKEN_REPLY="{\"access_token\":\"$TOKEN\"}" run "$ID" "$SECRET"; rc=$?
[[ $rc -eq 0 ]] && ok "the examples run" || bad "the examples failed ($rc): $(cat "$TMP/out")"
[[ $(ls "$TMP/log" | grep -c '^argv\.') == 3 ]] && ok "three requests" || bad "requests: $(ls "$TMP/log")"
! grep -qF -e "$SECRET" -e "$TOKEN" "$TMP/log/"argv.* && ok "no credential or token in any argument list" ||
  bad "a secret reached curl's arguments"
grep -qxF "user = \"$ID:$SECRET\"" "$TMP/log/stdin.1" && grep -qxF -- '-K' "$TMP/log/argv.1" &&
  ok "the credentials reach curl on its standard input" || bad "token request input: $(cat "$TMP/log/stdin.1")"
for n in 2 3; do
  grep -qxF "header = \"Authorization: Bearer $TOKEN\"" "$TMP/log/stdin.$n" ||
    bad "submission $n: the token did not arrive on standard input"
done
cmp -s "$TMP/log/body.2" "$TMP/work/observation.json" && cmp -s "$TMP/log/body.3" "$TMP/work/observations.json" &&
  ok "both request bodies arrive from their files" || bad "request bodies"
# pair N A B: request N has argument A followed at once by B.
pair() { awk -v a="$2" -v b="$3" 'prev == a && $0 == b { f = 1 } { prev = $0 } END { exit !f }' "$TMP/log/argv.$1"; }
pair 1 --proto =https && pair 2 --proto =https && pair 3 --proto =https &&
  ok "every request is HTTPS only" || bad "--proto =https missing"
pair 1 -K - && pair 2 -K - && pair 3 -K - && ok "every request reads its secret with -K -" || bad "-K - missing"
pair 2 -X POST && pair 3 -X POST && pair 2 --data @observation.json && pair 3 --data @observations.json &&
  ok "both submissions POST their file" || bad "submission arguments"
grep -qxF https://auth.example.com/oauth2/token "$TMP/log/argv.1" && grep -qxF https://api.example.com/v1/observations "$TMP/log/argv.2" &&
  grep -qxF https://api.example.com/v1/observations/batch "$TMP/log/argv.3" &&
  ok "each request goes to its exact address, with no doubled slash from ApiUrl" || bad "addresses: $(grep -h '^https' "$TMP/log/"argv.*)"

# A value that could break out of curl's config line is refused before curl runs.
TOKEN_REPLY="{\"access_token\":\"$TOKEN\"}" run "$ID" 'abc"def'; rc=$?
[[ $rc -ne 0 && -z $(ls "$TMP/log") ]] && ok "a secret with a quote is refused before curl runs" || bad "quoted secret ($rc)"
TOKEN_REPLY='{"access_token":"a\"b"}' run "$ID" "$SECRET"; rc=$?
[[ $rc -ne 0 && $(ls "$TMP/log" | grep -c '^argv\.') == 1 ]] && ok "a token with a quote is never sent" || bad "quoted token ($rc)"
TOKEN_REPLY='{"error":"invalid_client"}' run "$ID" "$SECRET"; rc=$?
[[ $rc -ne 0 && $(ls "$TMP/log" | grep -c '^argv\.') == 1 ]] && ok "no token, no submission" || bad "missing token ($rc)"

[[ $fails -eq 0 ]] && echo "PASS collector guide" || { echo "FAIL collector guide: $fails"; exit 1; }
