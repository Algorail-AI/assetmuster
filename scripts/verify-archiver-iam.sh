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
#   and:     reading a missing archive returns 404, not 403.
# The allowed update runs first and must succeed before any denial counts, so a policy that has
# not propagated yet cannot pass as "denied".
#
# Safety: dev or test only, unless VERIFY_CONFIRM names the environment. Refuses a different
# account than the configuration's. Its synthetic items, S3 objects, and the temporary role are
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
PARTITION=$(jq -r .Arn <<<"$IDENTITY" | cut -d: -f2)

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text
}
ARCHIVER_ROLE=$(output archive ArchiverRoleName) || die "cannot read stack $PREFIX-$ENVIRONMENT-archive"
TABLE=$(output storage ObservationsTableName) || die "cannot read stack $PREFIX-$ENVIRONMENT-storage"
BUCKET=$(output storage EvidenceBucketName) || die "cannot read EvidenceBucketName"
[[ -n "$ARCHIVER_ROLE" && "$ARCHIVER_ROLE" != None ]] || die "the archive stack has no ArchiverRoleName output"

RUN="iam-check-$(date -u +%Y%m%d%H%M%S)-$(printf '%04x' $((RANDOM % 65536)))"
TEMP_ROLE="$PREFIX-$ENVIRONMENT-archiver-iam-check"
TMP=$(mktemp -d)
OBS_KEY="{\"pk\":{\"S\":\"SRC#$RUN\"},\"sk\":{\"S\":\"OBS#probe\"}}"
ASSIGN_KEY="{\"pk\":{\"S\":\"OBS#$RUN#probe\"},\"sk\":{\"S\":\"ASSIGN#2026-01-01T00:00:00.000Z\"}}"
BATCH_KEY="{\"pk\":{\"S\":\"BATCH#$RUN\"},\"sk\":{\"S\":\"2026-01-01T00:00:00.000Z#probe\"}}"
S3_KEY="observations/$RUN/probe.json"
ROLE_CREATED=0 # cleanup removes only what this run created
SEEDED=0

cleanup() {
  local ok=0 k v
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN # back to the caller's own
  [[ $SEEDED -eq 1 ]] && for k in "$OBS_KEY" "$ASSIGN_KEY" "$BATCH_KEY"; do
    aws dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$k" || ok=1
  done
  [[ $SEEDED -eq 1 ]] && for k in "$S3_KEY" "raw/$RUN/probe.json"; do
    for v in $(aws s3api list-object-versions --region "$REGION" --bucket "$BUCKET" --prefix "$k" \
      --query '[Versions[].VersionId, DeleteMarkers[].VersionId][]' --output text 2>/dev/null); do
      [[ "$v" == None ]] && continue
      aws s3api delete-object --region "$REGION" --bucket "$BUCKET" --key "$k" --version-id "$v" >/dev/null || ok=1
    done
  done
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

echo "verify-archiver-iam: copying the policies of $ARCHIVER_ROLE onto temporary role $TEMP_ROLE"
cat > "$TMP/trust.json" <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"AWS":"arn:$PARTITION:iam::$ACCOUNT:root"},"Action":"sts:AssumeRole"}]}
EOF
aws iam create-role --role-name "$TEMP_ROLE" --assume-role-policy-document "file://$TMP/trust.json" \
  --max-session-duration 3600 --description "TEMPORARY: scripts/verify-archiver-iam.sh; safe to delete" >/dev/null ||
  die "cannot create $TEMP_ROLE"
ROLE_CREATED=1
[[ -z "$(aws iam list-attached-role-policies --role-name "$ARCHIVER_ROLE" --query 'AttachedPolicies[].PolicyArn' --output text)" ]] ||
  die "$ARCHIVER_ROLE has managed policies attached; this script copies inline policies only"
for p in $(aws iam list-role-policies --role-name "$ARCHIVER_ROLE" --query PolicyNames --output text); do
  aws iam get-role-policy --role-name "$ARCHIVER_ROLE" --policy-name "$p" --query PolicyDocument --output json > "$TMP/p.json"
  aws iam put-role-policy --role-name "$TEMP_ROLE" --policy-name "$p" --policy-document "file://$TMP/p.json" ||
    die "cannot copy policy $p"
done

# Synthetic items, written with the caller's credentials. The observation is already archived.
SEEDED=1
aws dynamodb put-item --region "$REGION" --table-name "$TABLE" --item \
  "{\"pk\":{\"S\":\"SRC#$RUN\"},\"sk\":{\"S\":\"OBS#probe\"},\"instance\":{\"S\":\"01J00000000000000000000000\"},\"archivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"receivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"observation\":{\"M\":{\"note\":{\"S\":\"synthetic IAM probe\"}}}}" || die "cannot seed items"
aws dynamodb put-item --region "$REGION" --table-name "$TABLE" --item \
  "{\"pk\":{\"S\":\"OBS#$RUN#probe\"},\"sk\":{\"S\":\"ASSIGN#2026-01-01T00:00:00.000Z\"},\"note\":{\"S\":\"synthetic IAM probe\"}}" || die "cannot seed items"
aws dynamodb put-item --region "$REGION" --table-name "$TABLE" --item \
  "{\"pk\":{\"S\":\"BATCH#$RUN\"},\"sk\":{\"S\":\"2026-01-01T00:00:00.000Z#probe\"},\"note\":{\"S\":\"synthetic IAM probe\"}}" || die "cannot seed items"
echo '{"synthetic":"IAM probe"}' > "$TMP/body.json"

# Become the temporary role. A new role can take several seconds to become assumable.
creds=""
for _ in $(seq 1 20); do
  creds=$(aws sts assume-role --role-arn "arn:$PARTITION:iam::$ACCOUNT:role/$TEMP_ROLE" \
    --role-session-name "$RUN" --query Credentials --output json 2>/dev/null) && break
  sleep 3
done
[[ -n "$creds" ]] || die "could not assume $TEMP_ROLE"
AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$creds")
AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$creds")
AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$creds")
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
unset creds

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
    printf 'ok   %-58s %s\n' "$name" "$got"
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL %-58s got %s, want %s\n' "$name" "$got" "$want"
  fi
}
update() { aws dynamodb update-item --region "$REGION" --table-name "$TABLE" "$@"; }
housekeeping() {
  update --key "$OBS_KEY" --update-expression 'SET #t = :e, archivedAt = :n REMOVE archivePending' \
    --condition-expression 'attribute_exists(pk) AND #i = :i' \
    --expression-attribute-names '{"#t":"ttl","#i":"instance"}' \
    --expression-attribute-values '{":e":{"N":"1830000000"},":n":{"S":"2026-01-01T00:00:00.000Z"},":i":{"S":"01J00000000000000000000000"}}'
}

# Wait for the copied policies to take effect: the allowed update must succeed first.
for _ in $(seq 1 20); do housekeeping >/dev/null 2>&1 && break; sleep 3; done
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
put() { aws s3api put-object --region "$REGION" --bucket "$BUCKET" --body "$TMP/body.json" "$@"; }
probe "S3 archive write without If-None-Match" denied put --key "$S3_KEY"
probe "S3 archive write with If-None-Match" allowed put --key "$S3_KEY" --if-none-match '*'
probe "S3 second write-once of the same key" PreconditionFailed put --key "$S3_KEY" --if-none-match '*'
probe "S3 write outside observations/" denied put --key "raw/$RUN/probe.json" --if-none-match '*'
probe "S3 read of a missing archive is not-found, not denied" NoSuchKey \
  aws s3api get-object --region "$REGION" --bucket "$BUCKET" --key "observations/$RUN/missing.json" "$TMP/out"

echo "verify-archiver-iam: $PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
