#!/usr/bin/env bash
# Run the re-merge pass now, instead of waiting for its hourly schedule (ADR-0017 section 7): for
# example after activating a schema or editing a source, to bring every asset under the new rules
# at once rather than within the hour.
#
# NETWORK: yes. Invokes the deployed remerge function with your AWS credentials, waits for it (up
# to 15 minutes), and prints its report.
#
#   scripts/remerge-now.sh                        # infrastructure/config/dev.json
#   scripts/remerge-now.sh path/to/config.json
#
# One run at a time: if the scheduled run is going, this says so; try again in a few minutes. A
# run that stops on its time budget says so too; run it again to continue where it stopped.
#
# Exit codes: 0 the run finished (the summary says whether every asset is current), 1 the run
# failed, 2 usage or setup (processing not deployed, or paused), 3 a run is already in progress.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/log-names.sh
source "$ROOT/scripts/log-names.sh" || exit 2
die() {
  echo "remerge-now: $*" >&2
  exit 2
}
case "${1:-}" in -h | --help)
  sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit 0
  ;;
esac

CONFIG=${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}
for tool in aws jq; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true

# The same stack name can exist in another account: never invoke someone else's pass.
CALLER=$(aws sts get-caller-identity --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, not $ACCOUNT"

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-processing" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
# `muster-qa` with `dev` and `muster` with `qa-dev` give one stack name: the tags say whose it is.
OWNER=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-processing" \
  --query "Stacks[0].[Tags[?Key=='muster:prefix']|[0].Value, Tags[?Key=='muster:environment']|[0].Value]" \
  --output text 2>/dev/null) || OWNER=""
[[ -z "$OWNER" || "$OWNER" == "$PREFIX"$'\t'"$ENVIRONMENT" ]] ||
  die "stack $PREFIX-$ENVIRONMENT-processing is not tagged as prefix $PREFIX, environment $ENVIRONMENT; nothing run"
FUNCTION=$(output RemergeFunctionName 2>/dev/null) || FUNCTION=""
[[ -n "$FUNCTION" && "$FUNCTION" != None ]] ||
  die "no re-merge pass in $PREFIX-$ENVIRONMENT-processing; is processing enabled and deployed?"
[[ $(output Paused) == true ]] && die "processing is paused; the re-merge pass does not run until it is resumed"

OUT=$(mktemp -d) || { echo "remerge-now: cannot create a temporary directory" >&2; exit 1; }
trap 'rm -rf "$OUT"' EXIT
echo "remerge-now: running $FUNCTION (up to 15 minutes)"
if ! meta=$(aws lambda invoke --region "$REGION" --function-name "$FUNCTION" --cli-read-timeout 960 \
  --cli-binary-format raw-in-base64-out --payload '{"kind":"remerge-now"}' --output json \
  "$OUT/report.json" 2>"$OUT/err"); then
  if grep -q TooManyRequestsException "$OUT/err"; then
    echo "remerge-now: a run is already in progress (one at a time); try again in a few minutes" >&2
    exit 3
  fi
  cat "$OUT/err" >&2
  exit 1
fi
if [[ -n "$(jq -r '.FunctionError // empty' <<<"$meta")" ]]; then
  echo "remerge-now: the run failed: $(jq -r '.errorMessage // .' "$OUT/report.json" 2>/dev/null | head -c 500)" >&2
  exit 1
fi
if ! jq -e 'type == "object" and (.passes | type) == "number"' "$OUT/report.json" >/dev/null 2>&1; then
  echo "remerge-now: the run's report is not what the pass returns: $(head -c 300 "$OUT/report.json")" >&2
  exit 1
fi
jq . "$OUT/report.json"
if [[ $(jq -r .clean "$OUT/report.json") == true ]]; then
  echo "remerge-now: complete, as indexed: every asset the index lists was current under the rules this run started with"
elif [[ $(jq -r '.newerEngine // 0' "$OUT/report.json") != 0 ]]; then
  echo "remerge-now: $(jq -r .newerEngine "$OUT/report.json") record(s) were merged by a newer merge engine than this code's and left alone; after a rollback of that engine, run a repair rebuild"
elif [[ $(jq -r .passes "$OUT/report.json") == 0 ]]; then
  echo "remerge-now: the run ran out of time part-way; run it again to continue"
elif [[ $(jq -r .failed "$OUT/report.json") != 0 ]]; then
  echo "remerge-now: $(jq -r .failed "$OUT/report.json") asset(s) failed to merge; see the log group $(log_group remerge)"
else
  echo "remerge-now: assets were merged; the next run confirms nothing is left"
fi
