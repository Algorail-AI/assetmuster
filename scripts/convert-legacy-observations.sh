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
# Safe to rerun: an item converted once is never converted again.
#
# Exit codes: 0 conversion finished, 1 an invocation failed (rerun to continue), 2 usage or setup.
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
request=$(jq -nc --arg b "$BASELINE" 'if $b == "" then {} else {baseline: ($b | tonumber)} end')
round=0
while :; do
  round=$((round + 1))
  printf '%s' "$request" > "$TMP/request.json"
  aws lambda invoke --region "$REGION" --function-name "$FN" --cli-binary-format raw-in-base64-out \
    --cli-read-timeout 900 --payload "file://$TMP/request.json" "$TMP/result.json" > "$TMP/meta.json" ||
    { echo "convert-legacy: invocation $round failed; rerun to continue" >&2; exit 1; }
  if jq -e '.FunctionError' "$TMP/meta.json" >/dev/null; then
    echo "convert-legacy: invocation $round failed: $(jq -c '{errorType, errorMessage}' "$TMP/result.json")" >&2
    exit 1
  fi
  jq -c '{round: '"$round"', done, totals}' "$TMP/result.json"
  jq -e '.done' "$TMP/result.json" >/dev/null && break
  request=$(jq -c --arg b "$BASELINE" \
    '{cursor, totals} + (if $b == "" then {} else {baseline: ($b | tonumber)} end)' "$TMP/result.json")
done
echo "convert-legacy: finished. Report:"
jq '{converted: .totals.converted, convertedPastTtl: .totals.convertedPastTtl,
     disappearedDuringRun: .totals.disappeared, alreadyConverted: .totals.alreadyConverted,
     scanned: .totals.scanned, deletedBeforeScan}' "$TMP/result.json"
