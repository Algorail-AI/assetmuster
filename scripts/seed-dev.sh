#!/usr/bin/env bash
# Load the permanent synthetic data set into a dev or test deployment: 16 sources reporting about
# 2,500 made-up assets of all six example asset types, four rounds each, about 21,000
# observations. Everything is invented (example.com names, documentation and private address
# ranges, no account IDs).
#
# NETWORK: yes. Uses the deployed admin API (IAM-signed, with the AWS credentials in your
# environment) and the ingest API, through a temporary collector it registers and deletes again.
#
#   make seed-dev                                  # infrastructure/config/dev.json
#   scripts/seed-dev.sh path/to/config.json
#
# Safe to run again: observation ids are fixed, so a second run's observations come back as
# duplicates and nothing changes. The sources are created or updated in place. It goes through
# the real ingest path, so the evidence, the archive and the worker's decisions are made exactly
# as a collector's would be. The deployment needs the example schema (config/example-schema.yaml)
# active.
#
# Safety: dev or test only, unless SEED_CONFIRM names the environment. Ingestion must be open.
#
# Exit codes: 0 every observation was accepted or already there, 1 something was refused or
# failed, 2 usage or setup.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BATCH=100
ROUNDS=4

die() {
  echo "seed-dev: $*" >&2
  exit 2
}
case "${1:-}" in -h | --help)
  sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'
  exit 0
  ;;
esac
CONFIG=$(realpath "${1:-${MUSTER_CONFIG:-$ROOT/infrastructure/config/dev.json}}" 2>/dev/null) || die "no deployment configuration"
for tool in aws jq curl; do command -v "$tool" >/dev/null || die "$tool is required"; done
[[ -f "$CONFIG" ]] || die "no deployment configuration at $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
if [[ "$ENVIRONMENT" != dev && "$ENVIRONMENT" != test && "${SEED_CONFIRM:-}" != "$ENVIRONMENT" ]]; then
  die "refusing to seed '$ENVIRONMENT'; set SEED_CONFIRM=$ENVIRONMENT if you mean it"
fi
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true
CALLER=$(aws sts get-caller-identity --region "$REGION" --query Account --output text) || die "no AWS credentials"
[[ "$CALLER" == "$ACCOUNT" ]] || die "your credentials are for account $CALLER, but $CONFIG is for $ACCOUNT"
# curl signs admin calls with these; a profile or SSO login is turned into them once. Read as
# data, never run as shell code.
if [[ -z "${AWS_ACCESS_KEY_ID:-}" ]]; then
  creds=$(aws configure export-credentials --format process 2>/dev/null) || die "cannot read your AWS credentials"
  AWS_ACCESS_KEY_ID=$(jq -er .AccessKeyId <<<"$creds") || die "cannot read your AWS credentials"
  AWS_SECRET_ACCESS_KEY=$(jq -er .SecretAccessKey <<<"$creds") || die "cannot read your AWS credentials"
  AWS_SESSION_TOKEN=$(jq -r '.SessionToken // empty' <<<"$creds")
  export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
  unset creds
fi

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
API=$(output ingestion ApiUrl) || die "cannot read stack $PREFIX-$ENVIRONMENT-ingestion"
API=${API%/}
TOKEN_URL=$(output ingestion TokenUrl) || die "cannot read TokenUrl"
SCOPE=$(output ingestion IngestScope) || die "cannot read IngestScope"
TMP=$(mktemp -d) || { echo "seed-dev: cannot create a temporary directory" >&2; exit 1; }
# Unique per run: a second run started in the same second must never share (and delete) it.
COLLECTOR="seed-$(date -u +%Y%m%d%H%M%S)-$(od -An -N4 -tx4 /dev/urandom | tr -d ' ')"
CLIENT_ID=""
CLIENT_SECRET=""
REGISTERED=0 # 1 once the collector may exist: it is deleted on every exit after that

# HTTP helpers. Each writes the response body to $TMP/body and prints the status code.
# Credentials go to curl through a config file on a pipe, never on its command line.
# The two kinds are separate functions, so AWS keys can never stand in for a missing collector token.
iam_secrets() { # the AWS keys curl signs administration calls with
  printf 'user = "%s:%s"\n' "$AWS_ACCESS_KEY_ID" "$AWS_SECRET_ACCESS_KEY"
  [[ -n "${AWS_SESSION_TOKEN:-}" ]] && printf 'header = "x-amz-security-token: %s"\n' "$AWS_SESSION_TOKEN"
  return 0
}
bearer() { # bearer TOKEN: the collector token header; prints nothing for an empty token
  [[ -n "${1:-}" ]] && printf 'header = "Authorization: Bearer %s"\n' "$1"
  return 0
}
admin() { # admin METHOD PATH [JSON]
  local args=(-sS --proto =https -o "$TMP/body" -w '%{http_code}' -X "$1" "$API/iam$2"
    --aws-sigv4 "aws:amz:$REGION:execute-api" -H 'Content-Type: application/json')
  [[ $# -ge 3 ]] && args+=(--data "$3")
  curl -K <(iam_secrets) "${args[@]}"
}
TOKEN=""
TOKEN_AT=0
RENEW_AFTER=${SEED_TOKEN_RENEW_SECONDS:-600} # tests shorten it
[[ "$RENEW_AFTER" =~ ^[0-9]+$ ]] || die "SEED_TOKEN_RENEW_SECONDS must be a whole number of seconds"
refresh_token() { # sets TOKEN, a collector token renewed after 10 of its 15 minutes; empty on failure
  if [[ -z "$TOKEN" || $((SECONDS - TOKEN_AT)) -ge $RENEW_AFTER ]]; then
    # Only an HTTP 200 whose access_token is a string of token characters counts. Anything else
    # leaves TOKEN empty: a number, a quote or a newline would otherwise reach curl's config.
    local code
    TOKEN=""
    code=$(curl -sS --proto =https -o "$TMP/token" -w '%{http_code}' \
      -K <(printf 'user = "%s:%s"\n' "$CLIENT_ID" "$CLIENT_SECRET") \
      -d "grant_type=client_credentials&scope=$SCOPE" "$TOKEN_URL") || code=000
    if [[ "$code" == 200 ]]; then
      # Checked in jq, on the string as sent: the shell's $(...) would drop trailing newlines first.
      # Exactly one JSON value: jq reads a stream, and two objects would make two lines.
      TOKEN=$(jq -rs 'if length == 1 and (.[0].access_token | type) == "string"
          and (.[0].access_token | test("\\A[A-Za-z0-9._~+/-]+=*\\z"))
        then .[0].access_token else empty end' "$TMP/token" 2>/dev/null) || TOKEN=""
    fi
    rm -f "$TMP/token"
    TOKEN_AT=$SECONDS
  fi
}

cleanup() {
  local status=$?
  if [[ $REGISTERED -eq 1 ]]; then
    code=$(admin DELETE "/v1/collectors/$COLLECTOR")
    [[ "$code" == 204 || "$code" == 404 ]] ||
      echo "seed-dev: could not delete collector $COLLECTOR (HTTP $code); delete it: DELETE /v1/collectors/$COLLECTOR" >&2
  fi
  rm -rf "$TMP"
  exit "$status"
}
trap cleanup EXIT

# ---- The sources: id, asset type, first asset, asset count, priority, fields.
VM='["deviceName","hypervisor","os.family","os.release","cpuCount","memoryGiB","environment"]'
PHYS='["deviceName","vendor","physicalLocation","os.family","os.release","cpuCount","memoryGiB","environment"]'
CLOUD='["deviceName","cloud.region","environment"]'
NET='["deviceName","vendor","managementIp","os.family","os.release","physicalLocation"]'
CONT='["deviceName","cloud.region","os.family","environment"]'
SPEC='["deviceName","vendor","physicalLocation","managementIp"]'
SOURCES=(
  "seed-01|virtual-system|0|500|100|$VM|Hypervisor manager, cluster A"
  "seed-02|virtual-system|300|500|100|$VM|Hypervisor manager, cluster B"
  "seed-03|virtual-system|0|800|50|$VM|Configuration database (names and addresses only)"
  "seed-04|physical-system|0|600|200|$PHYS|Hardware asset register"
  "seed-05|physical-system|0|450|100|$PHYS|Baseboard management scanner"
  "seed-06|physical-system|150|450|80|$PHYS|Endpoint agent"
  "seed-07|cloud-resource|0|250|100|$CLOUD|Cloud account inventory, account A"
  "seed-08|cloud-resource|150|250|100|$CLOUD|Cloud account inventory, account B"
  "seed-09|cloud-resource|0|400|50|$CLOUD|Cloud cost report"
  "seed-10|network-device|0|300|100|$NET|Network poller"
  "seed-11|network-device|100|200|60|$NET|Switch configuration backup"
  "seed-12|container|0|120|100|$CONT|Container platform, cluster A"
  "seed-13|container|120|80|100|$CONT|Container platform, cluster B"
  "seed-14|specialized-equipment|0|200|100|$SPEC|Lab equipment register"
  "seed-15|specialized-equipment|0|120|60|$SPEC|Building systems scanner"
  "seed-16|specialized-equipment|80|120|60|$SPEC|Facilities ticketing"
)

# One batch of observations: jq builds every observation of one source, one round, one slice.
# Identifiers follow the example schema's correlation rules, so most sources agree on an asset
# and a few only weakly (seed-03, names and addresses) and go to review.
GENERATE='
def pad(n): tostring | ("0000" + .)[-n:];
def ip(t; i): "10.\(t).\((i / 256) | floor).\(i % 256)";
def hex: "0123456789abcdef" as $h | $h[(. / 16 | floor):(. / 16 | floor) + 1] + $h[(. % 16):(. % 16) + 1];
def mac(t; i): "02:00:00:\(t | hex):\((i / 256) | floor | hex):\(i % 256 | hex)";
def env(i): ["production", "staging", "development", "test", "lab"][i % 5];
def obs(i):
  {sourceId: $s, observationId: "\($s)-r\($r)-\(i | pad(4))", assetType: $t,
   observedAt: ($day + "T0\(($r * 3) % 10):00:00Z"), observationMode: "snapshot"}
  + if $t == "virtual-system" then
      if $s == "seed-03" then
        {identifiers: {hostname: "vm\(i | pad(4))", ipv4: ip(1; i), fqdn: "vm\(i | pad(4)).example.com"},
         attributes: {deviceName: "vm\(i | pad(4))", environment: env(i)}}
      else
        {identifiers: {"vm-id": "vm-\(i | pad(4))", hostname: "vm\(i | pad(4))", fqdn: "vm\(i | pad(4)).example.com"},
         attributes: {deviceName: "vm\(i | pad(4))", hypervisor: "example-hv", "os.family": (if i % 4 == 0 then "windows" else "linux" end),
                      "os.release": "\(10 + $r).\(i % 3)", cpuCount: (2 + i % 4 * 2), memoryGiB: (4 + i % 4 * 4), environment: env(i)}}
      end
    elif $t == "physical-system" then
      {identifiers: ({"serial-number": "SRV\(i | pad(5))", fqdn: "srv\(i | pad(4)).example.com"}
                     + if $s == "seed-06" then {mac: mac(2; i)} else {} end),
       attributes: ({deviceName: "srv\(i | pad(4))", "os.family": (if i % 3 == 0 then "windows" else "linux" end),
                     "os.release": "\(8 + $r)", cpuCount: (8 + i % 3 * 8), memoryGiB: (32 + i % 3 * 32), environment: env(i)}
                    + if $s == "seed-06" then {} else {vendor: "example-systems", physicalLocation: "Building \(i % 4 + 1), rack \(i % 40 + 1)"} end)}
      | if $s == "seed-06" then .identifiers |= del(."serial-number") | .attributes.vendor = "example-systems" else . end
    elif $t == "cloud-resource" then
      {identifiers: {"cloud-resource-id": "arn:example:storage:example-region-1::bucket/seed-\(i | pad(4))"},
       attributes: {deviceName: "bucket-\(i | pad(4))", "cloud.region": "example-region-\(i % 2 + 1)", environment: env(i)}}
    elif $t == "network-device" then
      {identifiers: {"serial-number": "NET\(i | pad(5))", mac: mac(3; i), ipv4: ip(3; i), hostname: "sw\(i | pad(3))"},
       attributes: {deviceName: "sw\(i | pad(3))", vendor: "example-networks", managementIp: ip(3; i), "os.family": "network-os",
                    "os.release": "17.\($r).\(i % 5)", physicalLocation: "Building \(i % 4 + 1), closet \(i % 10 + 1)"}}
    elif $t == "container" then
      {identifiers: {"source-native-id": "ctr-\(i | pad(4))"},
       attributes: {deviceName: "svc-\(i | pad(4))", "cloud.region": "example-region-1", "os.family": "linux", environment: env(i)}}
    else
      {identifiers: {"serial-number": "LAB\(i | pad(5))", ipv4: ip(6; i)},
       attributes: {deviceName: "lab-\(i | pad(4))", vendor: "example-instruments", physicalLocation: "Lab \(i % 12 + 1)", managementIp: ip(6; i)}}
    end;
[range($from; $to) | obs(.)]'

submit() { # submit BODY-FILE COUNT: one batch, retried on 429, 503 and 5xx; prints the counts
  local code tries
  [[ -n "$TOKEN" ]] || { echo "seed-dev: no collector token for the batch" >&2; return 1; }
  for tries in 1 2 3 4 5 6; do
    code=$(curl -sS --proto =https -o "$TMP/body" -w '%{http_code}' -X POST "$API/v1/observations/batch" \
      -H 'Content-Type: application/json' --data-binary "@$1" -K <(bearer "$TOKEN"))
    case "$code" in
      # Three whole, non-negative counts that add up to the batch, or the response is not believed:
      # anything else would reach the shell's arithmetic, or count a batch nobody accounted for.
      200) jq -er --argjson n "$2" '[.accepted, .duplicate, .rejected] as $c
             | if ($c | all(type == "number" and . >= 0 and . == floor and . <= 1000000)) and ($c | add) == $n
               then $c | map(floor | tostring) | join(" ") else error("bad counts") end' "$TMP/body" 2>/dev/null ||
             { echo "seed-dev: the batch response does not account for its $2 observations: $(head -c 300 "$TMP/body")" >&2; return 1; }
           return 0 ;;
      429 | 5??) sleep $((tries * 5)) ;;
      *) echo "seed-dev: batch refused (HTTP $code): $(head -c 300 "$TMP/body")" >&2; return 1 ;;
    esac
  done
  echo "seed-dev: batch failed after retries (HTTP $code)" >&2
  return 1
}

echo "seed-dev: $PREFIX-$ENVIRONMENT, account $ACCOUNT, $REGION"
code=$(admin GET /v1/schema)
[[ "$code" == 200 ]] || die "cannot read the active schema (HTTP $code)"
for t in virtual-system physical-system cloud-resource network-device container specialized-equipment; do
  jq -e --arg t "$t" '[.. | objects | select(.name? == $t)] | length > 0' "$TMP/body" >/dev/null ||
    die "the active schema has no asset type $t; activate config/example-schema.yaml first"
done

echo "--- 16 sources"
ids=()
for row in "${SOURCES[@]}"; do
  IFS='|' read -r id type _ _ priority fields label <<<"$row"
  body=$(jq -cn --arg l "$label" --arg t "$type" --argjson p "$priority" --argjson f "$fields" '{
    displayName: ("Seed: " + $l), description: "Synthetic data for development (scripts/seed-dev.sh)",
    enabled: true, defaultObservationMode: "snapshot", defaultPriority: $p,
    allowedAssetTypes: [$t], allowedFields: $f}')
  code=$(admin PUT "/v1/sources/$id" "$body")
  [[ "$code" == 200 || "$code" == 201 ]] || die "cannot create source $id (HTTP $code): $(head -c 300 "$TMP/body")"
  ids+=("$id")
done
echo "seed-dev: sources ${ids[0]} to ${ids[-1]} ready"

REGISTERED=1
code=$(admin POST /v1/collectors "$(jq -cn --arg c "$COLLECTOR" '{collectorId: $c, displayName: "Seed data loader", sourceIds: $ARGS.positional}' --args "${ids[@]}")")
# A definite refusal created nothing, so there is nothing of ours to delete; any other failure
# may have created it, and the clean-up deletes it.
[[ "$code" == 400 || "$code" == 409 ]] && REGISTERED=0
[[ "$code" == 201 ]] || die "cannot register the collector (HTTP $code): $(head -c 300 "$TMP/body")"
# Checked in jq, on the strings as sent (see refresh_token).
CLIENT_ID=$(jq -rs 'if length == 1 then .[0].credentials.clientId else null end
  | if type == "string" and test("\\A[A-Za-z0-9._~+/-]+=*\\z") then . else empty end' "$TMP/body" 2>/dev/null)
CLIENT_SECRET=$(jq -rs 'if length == 1 then .[0].credentials.clientSecret else null end
  | if type == "string" and test("\\A[A-Za-z0-9._~+/-]+=*\\z") then . else empty end' "$TMP/body" 2>/dev/null)
rm -f "$TMP/body"
# They go into curl's config, so they must be plain token characters (no quote or newline).
[[ -n "$CLIENT_ID" && -n "$CLIENT_SECRET" ]] ||
  die "the collector came back without credentials it can use"
# A new app client can take a few seconds before Cognito issues tokens for it.
for _ in $(seq 1 12); do refresh_token; [[ -n "$TOKEN" ]] && break; sleep 5; done
[[ -n "$TOKEN" ]] || die "no token for the new collector"

echo "--- observations: $ROUNDS rounds"
total_accepted=0; total_duplicate=0; total_rejected=0
for ((r = 1; r <= ROUNDS; r++)); do
  # Fixed dates, so a second run produces the same observations.
  day=$(printf '2026-10-%02d' $((10 + r)))
  for row in "${SOURCES[@]}"; do
    IFS='|' read -r id type first count _ _ _ <<<"$row"
    for ((from = first; from < first + count; from += BATCH)); do
      to=$((from + BATCH)); ((to > first + count)) && to=$((first + count))
      jq -cn --arg s "$id" --arg t "$type" --argjson r "$r" --arg day "$day" --argjson from "$from" --argjson to "$to" \
        "$GENERATE" > "$TMP/batch.json" || die "cannot build a batch"
      for _ in 1 2 3; do refresh_token; [[ -n "$TOKEN" ]] && break; sleep 5; done
      [[ -n "$TOKEN" ]] || die "cannot renew the collector token"
      counts=$(submit "$TMP/batch.json" $((to - from))) || exit 1
      read -r a d x <<<"$counts"
      total_accepted=$((total_accepted + a)); total_duplicate=$((total_duplicate + d)); total_rejected=$((total_rejected + x))
    done
  done
  echo "seed-dev: round $r done: $total_accepted accepted, $total_duplicate already there, $total_rejected rejected so far"
done
echo "seed-dev: $total_accepted accepted, $total_duplicate already there, $total_rejected rejected"
[[ $total_rejected -eq 0 ]] || { echo "seed-dev: some observations were rejected; see the ingest logs" >&2; exit 1; }
