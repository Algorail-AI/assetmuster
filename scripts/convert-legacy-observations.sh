#!/usr/bin/env bash
# Run the one-time ADR-0011 legacy conversion: observations written before the archiver existed
# lose their ingestion-time `ttl` and become ordinary pending items the archiver confirms.
#
# NETWORK: yes. Invokes the deployed conversion function with the AWS credentials in your
# environment. Follow docs/operations/archive-legacy-conversion.md; in short:
#
#   1. deploy with "archive": { "legacyConversion": true }, after the new ingestion has been
#      live for at least twice the ingest function's timeout (one minute is plenty);
#   2. scripts/convert-legacy-observations.sh [config.json] [BASELINE]
#   3. deploy again with legacyConversion false, which removes the function and its role.
#
# BASELINE is an earlier count of old observations, if you have one; the report then estimates
# how many expired before the scan reached them. Without it, that number is "unknown".
#
# Progress is saved after every invocation in a state file in the current directory,
# convert-legacy-<prefix>-<env>.state.json, so a rerun resumes where the last one stopped and the
# final report still adds up. An invocation that stops on an error is retried up to three times. If
# an invocation dies without reporting (a timeout or crash), its partial work is missing from the
# totals, and the report then says deletions before the scan are "unknown" rather than guess. The
# state file is deleted when the conversion finishes.
#
# Safe to rerun: an item converted once is never converted again.
#
# Exit codes: 0 conversion finished, 1 an invocation failed (rerun to resume), 2 usage or setup.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() {
  echo "convert-legacy: $*" >&2
  exit 2
}
case "${1:-}" in -h | --help)
  sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit 0
  ;;
esac

CONFIG=${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}
BASELINE=${2:-}
for tool in aws jq; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
[[ -z "$BASELINE" || "$BASELINE" =~ ^[0-9]+$ ]] || die "BASELINE must be a whole number"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
[[ $(aws sts get-caller-identity --query Account --output text 2>/dev/null) == "$ACCOUNT" ]] ||
  die "credentials are not for account $ACCOUNT"
FN=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-archive" \
  --query "Stacks[0].Outputs[?OutputKey=='ConversionFunctionName'].OutputValue" --output text) ||
  die "cannot read stack $PREFIX-$ENVIRONMENT-archive"
[[ -n "$FN" && "$FN" != None ]] ||
  die "no conversion function deployed; set archive.legacyConversion to true and deploy first"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
STATE="convert-legacy-$PREFIX-$ENVIRONMENT.state.json"
# save_state JSON: replace the state file atomically, so a crash never leaves half a file.
save_state() {
  { printf '%s\n' "$1" > "$STATE.tmp" && mv -f "$STATE.tmp" "$STATE"; } ||
    { echo "convert-legacy: cannot write $STATE; stopping" >&2; exit 1; }
}
# next_request RESULT-OR-STATE-FILE: the request that continues from it, keeping the run's baseline.
next_request() {
  jq -c --arg b "$BASELINE" '{cursor, totals, interrupted} | with_entries(select(.value != null))
    + (if $b == "" then {} else {baseline: ($b | tonumber)} end)' "$1"
}
if [[ -f "$STATE" ]]; then
  jq -e 'type == "object"' "$STATE" >/dev/null 2>&1 || die "$STATE is not a conversion state file; move it aside"
  SAVED_BASELINE=$(jq -r '.baseline // empty' "$STATE")
  [[ -z "$BASELINE" || -z "$SAVED_BASELINE" || "$BASELINE" == "$SAVED_BASELINE" ]] ||
    die "$STATE was started with baseline $SAVED_BASELINE, not $BASELINE"
  BASELINE=${BASELINE:-$SAVED_BASELINE}
  echo "convert-legacy: resuming from $STATE"
  request=$(next_request "$STATE")
else
  request=$(jq -nc --arg b "$BASELINE" 'if $b == "" then {} else {baseline: ($b | tonumber)} end')
fi
round=0
errors=0
while :; do
  round=$((round + 1))
  # Pessimistic: until this invocation reports, assume it dies and takes some counts with it. If
  # this runner is killed meanwhile, the saved state already says so.
  save_state "$(jq -c '. + {interrupted: true}' <<<"$request")"
  printf '%s' "$request" > "$TMP/request.json"
  if ! aws lambda invoke --region "$REGION" --function-name "$FN" --cli-binary-format raw-in-base64-out \
    --cli-read-timeout 900 --payload "file://$TMP/request.json" "$TMP/result.json" > "$TMP/meta.json" ||
    jq -e '.FunctionError' "$TMP/meta.json" >/dev/null; then
    echo "convert-legacy: invocation $round died without reporting$( [[ -s "$TMP/result.json" ]] && printf ': %s' "$(jq -c '{errorType, errorMessage}' "$TMP/result.json" 2>/dev/null)")" >&2
    echo "convert-legacy: progress saved in $STATE; rerun to resume (deletions before the scan will read 'unknown')" >&2
    exit 1
  fi
  jq -c '{round: '"$round"', done, totals} + (if .error then {error} else {} end)' "$TMP/result.json"
  request=$(next_request "$TMP/result.json")
  save_state "$request"
  jq -e '.done' "$TMP/result.json" >/dev/null && break
  if jq -e '.error' "$TMP/result.json" >/dev/null; then
    errors=$((errors + 1))
    if [[ $errors -ge 3 ]]; then
      echo "convert-legacy: stopped after repeated errors; progress saved in $STATE; rerun to resume" >&2
      exit 1
    fi
    sleep $((errors * 5))
  fi
done
rm -f "$STATE"
echo "convert-legacy: finished. Report:"
jq '{converted: .totals.converted, convertedPastTtl: .totals.convertedPastTtl,
     disappearedDuringRun: .totals.disappeared, alreadyConverted: .totals.alreadyConverted,
     scanned: .totals.scanned, deletedBeforeScan}
    + (if .interrupted then {note: "an invocation died without reporting, so some counts are low and deletions before the scan are unknown"} else {} end)' "$TMP/result.json"
