#!/usr/bin/env bash
# Prove the web interface's access logs leave out sign-in codes. Sign-in returns its one-time
# code and state in the site root's query string; CloudFront's legacy logging recorded every
# query string, so the web stack now delivers its access logs through standard logging
# (version 2), with a field list that leaves out the query string, referrer and cookies.
#
# NETWORK: yes. Loads the site once, and uses CloudFormation, CloudFront, S3 and STS with the AWS
# credentials in your environment: cloudformation:DescribeStacks on the web stack,
# cloudfront:GetDistribution, s3:ListBucket and s3:GetObject on the log bucket.
#
#   scripts/check-web-logs.sh [path/to/config.json] [--wait-minutes N]
#   scripts/check-web-logs.sh [path/to/config.json] --legacy
#
# First form, after an upgrade: confirms the distribution has legacy logging off and has
# finished deploying, then loads the site with a synthetic ?code=...&state=..., a referrer and a
# cookie, notes CloudFront's request ID from the answer, and waits (30 minutes by default) for the
# record whose x-edge-request-id is that ID under the log bucket's cloudfront-v2/ prefix. It fails
# if the record does not arrive, if any synthetic value appears in its file, or if the file's
# fields are not exactly the kept ones. The probe, with the account, region, distribution and
# bucket it was sent to, is saved under ~/.local/state/muster (or $XDG_STATE_HOME/muster).
#
# --legacy, at least 24 hours after the saved probe (CloudFront delivers late legacy files within
# hours) and before the log bucket's lifecycle can have expired a file written since it (the
# shorter of logging.retentionDays when the probe was sent and now; at least 2 days are needed
# for a conclusive answer): lists the legacy cloudfront/ files written since the probe and fails
# if any holds its request ID or a synthetic value. Legacy logging is best effort, so this
# supports the first form's check of the distribution's setting rather than replacing it.
#
# Exit codes: 0 the check passed, 1 it failed, 2 usage or setup (including a --legacy run too
# soon, or for a probe sent to another account, region, distribution or bucket), 3 inconclusive
# (a --legacy run so late that the files it looks for may have expired).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
POLL_SECONDS=${MUSTER_WEB_LOG_POLL_SECONDS:-30}
LEGACY_WAIT_SECONDS=$((24 * 3600))

# The fields each record keeps, and those it must never carry: infrastructure/lib/web-logs.ts
# holds the same lists, and a test keeps them equal.
KEPT=(
  date time x-edge-location c-country c-ip c-port x-forwarded-for 'cs(User-Agent)'
  cs-method 'cs(Host)' x-host-header cs-uri-stem cs-protocol cs-protocol-version cs-bytes
  ssl-protocol ssl-cipher sc-status sc-bytes sc-content-type sc-content-len x-edge-result-type
  x-edge-response-result-type x-edge-detailed-result-type x-edge-request-id
  cache-behavior-path-pattern time-taken time-to-first-byte
)
LEFT_OUT=(
  cs-uri-query 'cs(Referer)' 'cs(Cookie)' fle-status fle-encrypted-fields sc-range-start
  sc-range-end
)

die() {
  echo "check-web-logs: $*" >&2
  exit 2
}
inconclusive() {
  echo "check-web-logs: INCONCLUSIVE: $*" >&2
  exit 3
}
fail() {
  echo "check-web-logs: FAIL: $*" >&2
  exit 1
}

CONFIG="" LEGACY=0 WAIT_MINUTES=30
while [[ $# -gt 0 ]]; do
  case "$1" in
    --legacy) LEGACY=1; shift ;;
    --wait-minutes)
      [[ "${2:-}" =~ ^[1-9][0-9]{0,2}$ ]] || die "--wait-minutes needs a whole number from 1 to 999"
      WAIT_MINUTES=$2; shift 2 ;;
    -*) die "unknown option $1" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
CONFIG=${CONFIG:-$ROOT/infrastructure/config/dev.json}
[[ -f "$CONFIG" ]] || die "no configuration file $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
[[ $(jq -r '.web.hosting // false' "$CONFIG") == true ]] || die "$CONFIG does not host the web interface (web.hosting)"
RETENTION_DAYS=$(jq -er .logging.retentionDays "$CONFIG") && [[ "$RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ ]] ||
  die "$CONFIG has no usable logging.retentionDays"
CONFIG_ACCOUNT=$(jq -r '.account // empty' "$CONFIG")
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
STACK="$PREFIX-$ENVIRONMENT-web"

output() {
  local v
  v=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text) &&
    [[ -n "$v" && "$v" != None ]] || die "cannot read the web stack's $1: deploy $CONFIG first"
  printf '%s\n' "$v"
}
DIST=$(output WebDistributionId) || exit 2
URL=$(output WebUrl) || exit 2
LOG_BUCKET=$(output WebLogBucket) || exit 2
LOG_PREFIX=$(output WebLogPrefix) || exit 2
[[ "$DIST" =~ ^[A-Z0-9]+$ ]] || die "WebDistributionId does not look like a distribution ID"
[[ "$URL" =~ ^https://[a-z0-9.-]+$ ]] || die "WebUrl does not look like the site's address"
[[ "$LOG_PREFIX" =~ ^[a-z0-9-]+/$ ]] || die "WebLogPrefix does not look like a key prefix"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text) && [[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] ||
  die "cannot read the account"
# The bucket owner every S3 call names is the account these credentials are for: it must be the
# one the configuration deploys to.
[[ -z "$CONFIG_ACCOUNT" || "$CONFIG_ACCOUNT" == "$ACCOUNT" ]] ||
  die "these credentials are for another account than $CONFIG deploys to"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/muster"
STATE="$STATE_DIR/web-log-probe-$PREFIX-$ENVIRONMENT.json"

WORK=$(mktemp -d) || die "cannot create a temporary directory"
[[ -n "$WORK" && -d "$WORK" && "$WORK" != / ]] || exit 2
trap 'rm -rf "$WORK"' EXIT

# Every key under $1 written at or after epoch second $2, one per line.
keys_since() {
  local since
  since=$(date -u -d "@$2" +%Y-%m-%dT%H:%M:%S) || return 1
  aws s3api list-objects-v2 --bucket "$LOG_BUCKET" --expected-bucket-owner "$ACCOUNT" \
    --prefix "$1" --query "Contents[?LastModified>='$since'].Key" --output text |
    tr '\t' '\n' | grep -v '^None$' | grep -v '^$'
  return "${PIPESTATUS[0]}"
}

# The object's text, decompressed if it is gzip.
fetch() {
  local raw="$WORK/raw"
  aws s3api get-object --bucket "$LOG_BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$1" \
    "$raw" > /dev/null || return 1
  if [[ $(head -c 2 "$raw" | od -An -tx1 | tr -d ' \n') == 1f8b ]]; then
    gzip -dc < "$raw"
  else
    cat "$raw"
  fi
}

# ---- --legacy: the legacy files written since the saved probe must not hold it.
if [[ $LEGACY -eq 1 ]]; then
  [[ -f "$STATE" ]] || die "no saved probe for $PREFIX-$ENVIRONMENT ($STATE): run without --legacy first"
  read -r PROBE_AT REQ_ID < <(jq -er '"\(.at) \(.requestId)"' "$STATE") || die "cannot read $STATE"
  mapfile -t SECRETS < <(jq -er '.values[]' "$STATE") || die "cannot read $STATE"
  [[ "$PROBE_AT" =~ ^[0-9]+$ && -n "$REQ_ID" && ${#SECRETS[@]} -eq 4 ]] || die "$STATE is malformed"
  # The probe must have been sent to what this run would search: otherwise an empty listing of
  # the wrong place would pass.
  for pair in "account:$ACCOUNT" "region:$REGION" "distribution:$DIST" "bucket:$LOG_BUCKET"; do
    saved=$(jq -r --arg k "${pair%%:*}" '.[$k] // empty' "$STATE")
    [[ "$saved" == "${pair#*:}" ]] ||
      die "the saved probe was sent to another ${pair%%:*} than the current deployment's: send a new probe"
  done
  now=$(date -u +%s)
  if ((now - PROBE_AT < LEGACY_WAIT_SECONDS)); then
    die "the probe was $(((now - PROBE_AT) / 3600)) hours ago; run --legacy at least 24 hours after it"
  fi
  # A file written after the probe is kept at least the shortest retention in force since: past
  # that, an empty listing proves nothing. A probe saved without its retention proves nothing.
  SAVED_RETENTION=$(jq -r '.retentionDays // empty' "$STATE")
  [[ "$SAVED_RETENTION" =~ ^[1-9][0-9]{0,3}$ ]] ||
    inconclusive "the saved probe does not record the log bucket's retention when it was sent: send a new probe"
  KEPT_DAYS=$((SAVED_RETENTION < RETENTION_DAYS ? SAVED_RETENTION : RETENTION_DAYS))
  if ((now - PROBE_AT >= KEPT_DAYS * 86400)); then
    inconclusive "the probe was $(((now - PROBE_AT) / 3600)) hours ago and the log bucket has kept files only $KEPT_DAYS days since, so a legacy file that recorded it may have expired: with logging.retentionDays at 2 or more, send a new probe and run --legacy between 24 hours and that many days after it"
  fi
  # Legacy file names carry the distribution and the hour: one listing a day since the probe.
  checked=0
  for ((day = PROBE_AT - 86400; day <= now + 86400; day += 86400)); do
    prefix="cloudfront/$DIST.$(date -u -d "@$day" +%Y-%m-%d)"
    keys=$(keys_since "$prefix" "$PROBE_AT") || die "cannot list s3://$LOG_BUCKET/$prefix"
    while IFS= read -r key; do
      [[ -n "$key" ]] || continue
      text=$(fetch "$key") || die "cannot read s3://$LOG_BUCKET/$key"
      checked=$((checked + 1))
      for s in "$REQ_ID" "${SECRETS[@]}"; do
        [[ "$text" == *"$s"* ]] && fail "legacy log s3://$LOG_BUCKET/$key holds the probe: legacy logging was still on after the upgrade"
      done
    done <<< "$keys"
  done
  echo "check-web-logs: PASS: none of the $checked legacy log files written since the probe holds it"
  exit 0
fi

# ---- The probe.
dist=$(aws cloudfront get-distribution --id "$DIST" \
  --query '[Distribution.Status, Distribution.DistributionConfig.Logging.Enabled]' --output text) ||
  die "cannot read distribution $DIST"
read -r status legacy <<< "$dist"
[[ "$legacy" == False ]] || fail "distribution $DIST still has legacy logging on ($legacy), which records every query string"
[[ "$status" == Deployed ]] ||
  die "distribution $DIST is $status, not Deployed: wait until the change has reached every edge location, then run this again"

random() { od -An -tx1 -N12 /dev/urandom | tr -d ' \n'; }
CODE="muster-probe-code-$(random)" STATE_VALUE="muster-probe-state-$(random)"
REFERER="muster-probe-referer-$(random)" COOKIE="muster-probe-cookie-$(random)"
[[ ${#CODE} -gt 30 && ${#COOKIE} -gt 30 ]] || die "cannot make random probe values"
PROBE_AT=$(date -u +%s)
headers="$WORK/headers"
curl -sS --max-time 30 -o /dev/null -D "$headers" \
  -H "Referer: https://probe.example.com/$REFERER" -H "Cookie: muster_probe=$COOKIE" \
  "$URL/?code=$CODE&state=$STATE_VALUE" || die "cannot load $URL"
REQ_ID=$(tr -d '\r' < "$headers" | awk 'tolower($1) == "x-amz-cf-id:" { print $2 }' | tail -1)
[[ "$REQ_ID" =~ ^[A-Za-z0-9_=-]{20,}$ ]] || die "the answer from $URL carried no CloudFront request ID"
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR" || die "cannot create $STATE_DIR"
jq -n --argjson at "$PROBE_AT" --arg id "$REQ_ID" --arg c "$CODE" --arg s "$STATE_VALUE" \
  --arg r "$REFERER" --arg k "$COOKIE" --arg account "$ACCOUNT" --arg region "$REGION" \
  --arg distribution "$DIST" --arg bucket "$LOG_BUCKET" --argjson retention "$RETENTION_DAYS" \
  '{at: $at, requestId: $id, values: [$c, $s, $r, $k], account: $account, region: $region,
    distribution: $distribution, bucket: $bucket, retentionDays: $retention}' \
  > "$STATE" || die "cannot save the probe to $STATE"
echo "check-web-logs: probe sent (request $REQ_ID); waiting up to $WAIT_MINUTES minutes for its record"

# fields_of FILE: the file's field names, one per line, from its #Fields: line.
fields_of() {
  local header
  header=$(grep -m1 '^#Fields:' "$1") || return 1
  tr -s ' \t' '\n\n' <<< "${header#\#Fields:}" | grep -v '^$'
}
# record_of FILE: the first record whose x-edge-request-id is exactly the probe's, as written.
record_of() {
  local column
  column=$(fields_of "$1" | grep -m1 -nxF -e x-edge-request-id | cut -d: -f1)
  [[ -n "$column" ]] || return 0
  REQ_ID="$REQ_ID" awk -F '\t' -v c="$column" '!/^#/ && ($c "") == (ENVIRON["REQ_ID"] "") { print; exit }' "$1"
}

# ---- Its record, in the files written since (the listing starts a minute early, for clock skew).
deadline=$((PROBE_AT + WAIT_MINUTES * 60))
seen="$WORK/seen"
: > "$seen"
found=""
while [[ -z "$found" ]]; do
  keys=$(keys_since "$LOG_PREFIX$DIST/" "$((PROBE_AT - 60))") || die "cannot list s3://$LOG_BUCKET/$LOG_PREFIX$DIST/"
  while IFS= read -r key; do
    [[ -n "$key" ]] && ! grep -qxF -e "$key" "$seen" || continue
    printf '%s\n' "$key" >> "$seen"
    fetch "$key" > "$WORK/file" || die "cannot read s3://$LOG_BUCKET/$key"
    record=$(record_of "$WORK/file")
    if [[ -n "$record" ]]; then found=$key; break; fi
  done <<< "$keys"
  [[ -n "$found" ]] && break
  (($(date -u +%s) >= deadline)) &&
    fail "no record of request $REQ_ID under s3://$LOG_BUCKET/$LOG_PREFIX$DIST/ after $WAIT_MINUTES minutes: is the delivery set up? (aws logs describe-deliveries in the partition's global region)"
  sleep "$POLL_SECONDS"
done

# ---- The record's file: no synthetic value anywhere in it, and exactly the kept fields.
for s in "$CODE" "$STATE_VALUE" "$REFERER" "$COOKIE"; do
  grep -qF -e "$s" "$WORK/file" && fail "s3://$LOG_BUCKET/$found holds a synthetic value the probe sent ($s)"
done
mapfile -t fields < <(fields_of "$WORK/file")
has() {
  local f
  for f in "${fields[@]}"; do [[ "$f" == "$1" ]] && return 0; done
  return 1
}
for f in "${LEFT_OUT[@]}"; do has "$f" && fail "the records carry $f, which must be left out"; done
for f in "${KEPT[@]}"; do has "$f" || fail "the records lack $f"; done
twice=$(printf '%s\n' "${fields[@]}" | sort | uniq -d | paste -sd ' ' -)
[[ -z "$twice" ]] || fail "the records name $twice more than once"
extra=$(printf '%s\n' "${fields[@]}" | grep -vxF -f <(printf '%s\n' "${KEPT[@]}") | paste -sd ' ' -)
[[ -z "$extra" ]] || fail "the records carry fields that are not kept ones: $extra"
values=$(REC="$record" awk -F '\t' 'BEGIN { $0 = ENVIRON["REC"]; print NF }')
[[ "$values" -eq ${#fields[@]} ]] ||
  fail "the probe's record has $values values for ${#fields[@]} fields"
echo "check-web-logs: PASS: request $REQ_ID was logged in s3://$LOG_BUCKET/$found with the kept fields only, and none of the probe's values"
if ((RETENTION_DAYS < 2)); then
  echo "check-web-logs: logging.retentionDays is $RETENTION_DAYS, so --legacy cannot give a conclusive answer for this probe: legacy files may expire before they can be checked"
else
  echo "check-web-logs: run '$0 $CONFIG --legacy' between 24 hours and $RETENTION_DAYS days from now to confirm no legacy log recorded it"
fi
