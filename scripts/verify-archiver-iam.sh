#!/usr/bin/env bash
# Prove, against the real AWS services, that the deployed archiver role can make the one
# housekeeping update ADR-0011 allows and nothing else.
#
# NETWORK: yes. Uses IAM, STS, DynamoDB, S3, and CloudFormation with the AWS credentials in
# your environment, which need permission to create and delete an IAM role.
#
#   scripts/verify-archiver-iam.sh                                # infrastructure/config/dev.json
#   scripts/verify-archiver-iam.sh path/to/config.json
#
# How: a Lambda execution role cannot be assumed from a shell, so this copies the deployed
# archiver role's own policies, unchanged, onto a temporary role your credentials can assume,
# then runs each probe as that role:
#   allowed: the housekeeping update on an observation item; a write-once archive write.
#   denied:  an evidence-attribute update; a ReturnValues read-back; updates on assignment (OBS#)
#            and receipt (BATCH#) partitions; an S3 write without If-None-Match; an S3 write
#            outside observations/.
#   and:     reading a missing archive returns 404, not 403; reads of OBS# items and of
#            control-table keys other than the sweep checkpoint are refused.
#   known gap (expected allowed, reported so it stays visible): an update on a key that does not
#            exist creates an item; IAM cannot tell create from update (see INV-D1).
# If the legacy conversion is deployed, its temporary role is probed the same way: a projected
# scan allowed, whole-item scans and item reads refused, the conversion update allowed only on
# SRC# items and only on housekeeping attributes.
# The allowed update runs first and must succeed before any denial counts, so a policy that has
# not propagated yet cannot pass as "denied".
#
# Safety: dev or test only, unless VERIFY_CONFIRM names the environment. Refuses a different
# account than the configuration's. The temporary role trusts only the identity running this
# script. Your own credentials are never replaced: probes pass the role's keys per command. Its synthetic items, S3 objects, and the temporary role are
# removed on success, failure, and Ctrl-C. The seeded observation item is already marked archived,
# so the deployed archiver leaves it alone.
#
# Exit codes: 0 every probe as expected, 1 a probe or cleanup failed, 2 usage or setup.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0
FAIL=0

die() {
  echo "verify-archiver-iam: $*" >&2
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
case "$ENVIRONMENT" in
  dev | test) ;;
  *) [[ "${VERIFY_CONFIRM:-}" == "$ENVIRONMENT" ]] ||
    die "refusing environment '$ENVIRONMENT'; set VERIFY_CONFIRM=$ENVIRONMENT to proceed" ;;
esac
IDENTITY=$(aws sts get-caller-identity --output json) || die "no AWS credentials"
[[ $(jq -r .Account <<<"$IDENTITY") == "$ACCOUNT" ]] || die "credentials are not for account $ACCOUNT"
CALLER_ARN=$(jq -r .Arn <<<"$IDENTITY")
PARTITION=$(cut -d: -f2 <<<"$CALLER_ARN")
# The temporary role trusts exactly the caller: the IAM user, or the role behind an assumed-role session.
case "$CALLER_ARN" in
  *:assumed-role/*)
    CALLER_ROLE=$(cut -d/ -f2 <<<"$CALLER_ARN")
    TRUSTED=$(aws iam get-role --role-name "$CALLER_ROLE" --query Role.Arn --output text) ||
      die "cannot read your role $CALLER_ROLE to build the trust policy"
    ;;
  *:user/*) TRUSTED=$CALLER_ARN ;;
  *) die "run this as an IAM user or an assumed role, not $CALLER_ARN" ;;
esac
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
ARCHIVER_ROLE=$(output archive ArchiverRoleName) || die "cannot read stack $PREFIX-$ENVIRONMENT-archive"
CONVERSION_ROLE=$(output archive ConversionRoleName) || CONVERSION_ROLE=""
[[ "$CONVERSION_ROLE" == None ]] && CONVERSION_ROLE=""
TABLE=$(output storage ObservationsTableName) || die "cannot read stack $PREFIX-$ENVIRONMENT-storage"
CONTROL=$(output storage ControlTableName) || die "cannot read ControlTableName"
BUCKET=$(output storage EvidenceBucketName) || die "cannot read EvidenceBucketName"
[[ -n "$ARCHIVER_ROLE" && "$ARCHIVER_ROLE" != None ]] || die "the archive stack has no ArchiverRoleName output"

RUN="iam-check-$(date -u +%Y%m%d%H%M%S)-$(printf '%04x' $((RANDOM % 65536)))"
TEMP_ROLE="$PREFIX-$ENVIRONMENT-archiver-iam-check"
TMP=$(mktemp -d)
key() { printf '{"pk":{"S":"%s"},"sk":{"S":"%s"}}' "$1" "$2"; }
OBS_KEY=$(key "SRC#$RUN" "OBS#probe")
LEGACY_KEY=$(key "SRC#$RUN" "OBS#legacy")
UPSERT_KEY=$(key "SRC#$RUN" "OBS#never-written")
ASSIGN_KEY=$(key "OBS#$RUN#probe" "ASSIGN#2026-01-01T00:00:00.000Z")
BATCH_KEY=$(key "BATCH#$RUN" "2026-01-01T00:00:00.000Z#probe")
S3_KEY="observations/$RUN/probe.json"
ROLE_CREATED=0 # cleanup removes only what this run created
SEEDED=0
T_AK="" T_SK="" T_ST="" # the temporary role's keys, passed per command, never exported

cleanup() {
  local ok=0 k v
  if [[ $SEEDED -eq 1 ]]; then
    for k in "$OBS_KEY" "$LEGACY_KEY" "$UPSERT_KEY" "$ASSIGN_KEY" "$BATCH_KEY"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$k" || ok=1
    done
    local listing obj vid
    for k in "observations/$RUN/" "raw/$RUN/"; do
      # A failed listing is a failed cleanup, not an empty one.
      if ! listing=$(aws s3api list-object-versions --region "$REGION" --bucket "$BUCKET" --prefix "$k" --output json); then
        ok=1
        continue
      fi
      while IFS=$'\t' read -r obj vid; do
        [[ -z "$obj" ]] && continue
        aws s3api delete-object --region "$REGION" --bucket "$BUCKET" --key "$obj" --version-id "$vid" >/dev/null || ok=1
      done < <(jq -r '((.Versions // []) + (.DeleteMarkers // []))[] | [.Key, .VersionId] | @tsv' <<<"$listing")
    done
  fi
  if [[ $ROLE_CREATED -eq 1 ]]; then
    for p in $(aws iam list-role-policies --role-name "$TEMP_ROLE" --query PolicyNames --output text); do
      aws iam delete-role-policy --role-name "$TEMP_ROLE" --policy-name "$p" || ok=1
    done
    aws iam delete-role --role-name "$TEMP_ROLE" || ok=1
  fi
  rm -rf "$TMP"
  if [[ $ok -ne 0 ]]; then
    echo "verify-archiver-iam: cleanup incomplete; delete role $TEMP_ROLE and items/objects under $RUN by hand" >&2
    return 1
  fi
}
on_exit() {
  local status=$?
  trap - EXIT INT TERM
  cleanup || status=1
  exit "$status"
}
trap on_exit EXIT
trap 'exit 130' INT TERM

aws iam get-role --role-name "$TEMP_ROLE" >/dev/null 2>&1 &&
  die "$TEMP_ROLE already exists (another run, or a failed cleanup); delete it first"

jq -n --arg p "$TRUSTED" \
  '{Version: "2012-10-17", Statement: [{Effect: "Allow", Principal: {AWS: $p}, Action: "sts:AssumeRole"}]}' \
  > "$TMP/trust.json"
aws iam create-role --role-name "$TEMP_ROLE" --assume-role-policy-document "file://$TMP/trust.json" \
  --max-session-duration 3600 --description "TEMPORARY: scripts/verify-archiver-iam.sh; safe to delete" >/dev/null ||
  die "cannot create $TEMP_ROLE"
ROLE_CREATED=1

# use_policies ROLE: give the temporary role exactly ROLE's inline policies, then assume it.
use_policies() {
  local source=$1 p creds=""
  [[ -z "$(aws iam list-attached-role-policies --role-name "$source" --query 'AttachedPolicies[].PolicyArn' --output text)" ]] ||
    die "$source has managed policies attached; this script copies inline policies only"
  for p in $(aws iam list-role-policies --role-name "$TEMP_ROLE" --query PolicyNames --output text); do
    aws iam delete-role-policy --role-name "$TEMP_ROLE" --policy-name "$p" || die "cannot reset $TEMP_ROLE"
  done
  for p in $(aws iam list-role-policies --role-name "$source" --query PolicyNames --output text); do
    aws iam get-role-policy --role-name "$source" --policy-name "$p" --query PolicyDocument --output json > "$TMP/p.json"
    aws iam put-role-policy --role-name "$TEMP_ROLE" --policy-name "$p" --policy-document "file://$TMP/p.json" ||
      die "cannot copy policy $p"
  done
  echo "verify-archiver-iam: probing the policies of $source"
  # A new role can take several seconds to become assumable.
  for _ in $(seq 1 20); do
    creds=$(aws sts assume-role --role-arn "arn:$PARTITION:iam::$ACCOUNT:role/$TEMP_ROLE" \
      --role-session-name "$RUN" --query Credentials --output json 2>/dev/null) && break
    sleep 3
  done
  [[ -n "$creds" ]] || die "could not assume $TEMP_ROLE"
  T_AK=$(jq -r .AccessKeyId <<<"$creds")
  T_SK=$(jq -r .SecretAccessKey <<<"$creds")
  T_ST=$(jq -r .SessionToken <<<"$creds")
}
# as_role COMMAND...: run one aws command as the temporary role.
as_role() { AWS_ACCESS_KEY_ID=$T_AK AWS_SECRET_ACCESS_KEY=$T_SK AWS_SESSION_TOKEN=$T_ST aws "$@"; }

# Synthetic items, written with the caller's credentials. The observation is already archived, so
# the deployed archiver leaves it alone; the legacy one has no instance, so it does too.
SEEDED=1
seed() { aws dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$1" || die "cannot seed items"; }
seed "{\"pk\":{\"S\":\"SRC#$RUN\"},\"sk\":{\"S\":\"OBS#probe\"},\"instance\":{\"S\":\"01J00000000000000000000000\"},\"archivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"receivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"observation\":{\"M\":{\"note\":{\"S\":\"synthetic IAM probe\"}}}}"
seed "{\"pk\":{\"S\":\"SRC#$RUN\"},\"sk\":{\"S\":\"OBS#legacy\"},\"observationId\":{\"S\":\"legacy\"},\"ttl\":{\"N\":\"1830000000\"},\"receivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"observation\":{\"M\":{\"note\":{\"S\":\"synthetic IAM probe\"}}}}"
seed "{\"pk\":{\"S\":\"OBS#$RUN#probe\"},\"sk\":{\"S\":\"ASSIGN#2026-01-01T00:00:00.000Z\"},\"note\":{\"S\":\"synthetic IAM probe\"}}"
seed "{\"pk\":{\"S\":\"BATCH#$RUN\"},\"sk\":{\"S\":\"2026-01-01T00:00:00.000Z#probe\"},\"note\":{\"S\":\"synthetic IAM probe\"}}"
echo '{"synthetic":"IAM probe"}' > "$TMP/body.json"

# probe NAME WANT COMMAND...: WANT is allowed, denied, or an error name (e.g. PreconditionFailed).
probe() {
  local name=$1 want=$2 out got
  shift 2
  if out=$("$@" 2>&1); then got=allowed; else
    got=$(grep -oE '\((AccessDenied[A-Za-z]*|[A-Za-z]+)\)' <<<"$out" | head -1 | tr -d '()')
    [[ "$got" == AccessDenied* ]] && got=denied
    [[ -z "$got" ]] && got="error: ${out:0:200}"
  fi
  if [[ "$got" == "$want" ]]; then
    PASS=$((PASS + 1))
    printf 'ok   %-62s %s\n' "$name" "$got"
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL %-62s got %s, want %s\n' "$name" "$got" "$want"
  fi
}
# wait_until COMMAND...: retry an allowed probe until the copied policies have taken effect, so a
# policy that has not propagated yet cannot pass as "denied".
wait_until() { for _ in $(seq 1 20); do "$@" >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }
update() { as_role dynamodb update-item --region "$REGION" --table-name "$TABLE" "$@"; }
get() { as_role dynamodb get-item --region "$REGION" --consistent-read "$@"; }
put() { as_role s3api put-object --region "$REGION" --bucket "$BUCKET" --body "$TMP/body.json" "$@"; }

# ---- The archiver role.
use_policies "$ARCHIVER_ROLE"
housekeeping() {
  update --key "$OBS_KEY" --update-expression 'SET #t = :e, archivedAt = :n REMOVE archivePending' \
    --condition-expression 'attribute_exists(pk) AND #i = :i' \
    --expression-attribute-names '{"#t":"ttl","#i":"instance"}' \
    --expression-attribute-values '{":e":{"N":"1830000000"},":n":{"S":"2026-01-01T00:00:00.000Z"},":i":{"S":"01J00000000000000000000000"}}'
}
wait_until housekeeping
probe "housekeeping update on an observation item" allowed housekeeping
probe "update of the evidence map" denied \
  update --key "$OBS_KEY" --update-expression 'SET observation = :o' --expression-attribute-values '{":o":{"M":{}}}'
probe "update of receivedAt" denied \
  update --key "$OBS_KEY" --update-expression 'SET receivedAt = :o' --expression-attribute-values '{":o":{"S":"x"}}'
probe "update that reads values back (ReturnValues ALL_OLD)" denied \
  update --key "$OBS_KEY" --update-expression 'SET archivedAt = :n' \
  --expression-attribute-values '{":n":{"S":"x"}}' --return-values ALL_OLD
probe "ttl update on an assignment (OBS# partition)" denied \
  update --key "$ASSIGN_KEY" --update-expression 'SET #t = :e' \
  --expression-attribute-names '{"#t":"ttl"}' --expression-attribute-values '{":e":{"N":"1"}}'
probe "ttl update on a batch receipt (BATCH# partition)" denied \
  update --key "$BATCH_KEY" --update-expression 'SET #t = :e' \
  --expression-attribute-names '{"#t":"ttl"}' --expression-attribute-values '{":e":{"N":"1"}}'
probe "read of an assignment (OBS# partition)" denied get --table-name "$TABLE" --key "$ASSIGN_KEY"
probe "read of a control-table key other than the sweep checkpoint" denied \
  get --table-name "$CONTROL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
probe "known gap: an update on a missing key creates an item" allowed \
  update --key "$UPSERT_KEY" --update-expression 'SET archivedAt = :n' --expression-attribute-values '{":n":{"S":"x"}}'
probe "S3 archive write without If-None-Match" denied put --key "$S3_KEY"
probe "S3 archive write with If-None-Match" allowed put --key "$S3_KEY" --if-none-match '*'
probe "S3 second write-once of the same key" PreconditionFailed put --key "$S3_KEY" --if-none-match '*'
probe "S3 write outside observations/" denied put --key "raw/$RUN/probe.json" --if-none-match '*'
probe "S3 read of a missing archive is not-found, not denied" NoSuchKey \
  as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --key "observations/$RUN/missing.json" "$TMP/out"

# ---- The legacy conversion role, while it is deployed.
if [[ -n "$CONVERSION_ROLE" ]]; then
  use_policies "$CONVERSION_ROLE"
  projected_scan() {
    as_role dynamodb scan --region "$REGION" --table-name "$TABLE" --select SPECIFIC_ATTRIBUTES \
      --projection-expression 'pk, sk, #t, observationId' --expression-attribute-names '{"#t":"ttl"}' --max-items 1
  }
  wait_until projected_scan
  probe "conversion: projected scan" allowed projected_scan
  probe "conversion: whole-item scan" denied \
    as_role dynamodb scan --region "$REGION" --table-name "$TABLE" --max-items 1
  probe "conversion: item read (it has none)" denied \
    get --table-name "$TABLE" --key "$LEGACY_KEY" --projection-expression 'pk, #i' --expression-attribute-names '{"#i":"instance"}'
  probe "conversion: the conversion update" allowed \
    update --key "$LEGACY_KEY" --update-expression 'SET #i = :i, archivePending = :s REMOVE #t' \
    --condition-expression 'attribute_exists(pk) AND attribute_not_exists(#i)' \
    --expression-attribute-names '{"#i":"instance","#t":"ttl"}' \
    --expression-attribute-values '{":i":{"S":"01J00000000000000000000001"},":s":{"S":"P00"}}'
  probe "conversion: the gone-or-converted probe" allowed \
    update --key "$LEGACY_KEY" --update-expression 'SET #i = if_not_exists(#i, :n)' \
    --condition-expression 'attribute_exists(pk) AND attribute_exists(#i)' \
    --expression-attribute-names '{"#i":"instance"}' --expression-attribute-values '{":n":{"S":""}}'
  probe "conversion: update of the evidence map" denied \
    update --key "$LEGACY_KEY" --update-expression 'SET observation = :o' --expression-attribute-values '{":o":{"M":{}}}'
  probe "conversion: update on an assignment (OBS# partition)" denied \
    update --key "$ASSIGN_KEY" --update-expression 'SET #t = :e' \
    --expression-attribute-names '{"#t":"ttl"}' --expression-attribute-values '{":e":{"N":"1"}}'
  probe "conversion: S3 write" denied put --key "$S3_KEY.2" --if-none-match '*'
fi

echo "verify-archiver-iam: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
