#!/usr/bin/env bash
# Copy the evidence files S3 replication has not copied (ADR-0020): the files that existed before
# the copy was switched on, and files whose copy failed (after the evidence-copy-failed alarm, once
# the cause is fixed). It runs an S3 Batch Replication job over a list S3 generates from the
# evidence bucket, and writes no manifest or report anywhere.
#
# NETWORK: yes. Uses S3, S3 Batch Operations, CloudFormation, CloudWatch and STS with the AWS
# credentials in your environment. They need s3:CreateJob, s3:DescribeJob and iam:PassRole on the
# backfill role (stack output EvidenceBackfillRoleArn), and for --verify s3:ListBucket on both
# buckets (a copy in another account: list it as one of evidenceCopy.restoreReaders).
#
#   scripts/evidence-copy-backfill.sh path/to/config.json [--all] [--verify | --verify-only] [--yes]
#
#   --all          Also copy files already copied (status COMPLETED). Use it when the copy moves to
#                  a new bucket: those files went to the old one.
#   --verify       After the job, list both buckets and report any evidence file missing from the
#                  copy, or at a different size there. Do this before retiring an old copy.
#   --verify-only  Only that check; no job.
#   --yes          Do not ask before starting the job (the estimate is still printed).
#
# Wait a few minutes after first deploying the copy before running it: S3 needs them to apply a
# new replication configuration.
#
# Exit codes: 0 every task succeeded (and, with --verify, the copy holds every file), 1 the job
# failed or left files uncopied (run it again: a rerun picks up the failed files) or the check
# found gaps, 2 usage, setup, or you answered no.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
POLL_SECONDS=${MUSTER_BACKFILL_POLL_SECONDS:-30}
# S3 Batch Operations: $0.25 a job, $1 per million files, $0.015 per million for the generated
# list; replication: $5 per million requests (us-east-1 prices, ADR-0020).
DOLLARS_PER_MILLION=6.015
JOB_DOLLARS=0.25

die() {
  echo "evidence-copy-backfill: $*" >&2
  exit 2
}
fail() {
  echo "evidence-copy-backfill: $*" >&2
  exit 1
}

CONFIG="" ALL=0 VERIFY=0 JOB=1 YES=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --all) ALL=1; shift ;;
    --verify) VERIFY=1; shift ;;
    --verify-only) VERIFY=1; JOB=0; shift ;;
    --yes) YES=1; shift ;;
    -*) die "unknown option $1" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
CONFIG=${CONFIG:-$ROOT/infrastructure/config/dev.json}
[[ -f "$CONFIG" ]] || die "no configuration file $CONFIG"
[[ $ALL -eq 1 && $JOB -eq 0 ]] && die "--all needs a job; it cannot go with --verify-only"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
[[ $(jq -r '.evidenceCopy.enabled // false' "$CONFIG") == true ]] ||
  die "$CONFIG has no evidence copy (evidenceCopy.enabled)"
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-storage" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
BUCKET=$(output EvidenceBucketName) && [[ -n "$BUCKET" && "$BUCKET" != None ]] ||
  die "cannot read the storage stack's EvidenceBucketName"
COPY=$(output EvidenceCopyBucketName) && [[ -n "$COPY" && "$COPY" != None ]] ||
  die "the storage stack has no EvidenceCopyBucketName: deploy $CONFIG first"
COPY_REGION=$(output EvidenceCopyRegion) || die "cannot read EvidenceCopyRegion"
ROLE=$(output EvidenceBackfillRoleArn) && [[ "$ROLE" == arn:* ]] || die "cannot read EvidenceBackfillRoleArn"
PARTITION=$(cut -d: -f2 <<<"$ROLE")
ACCOUNT=$(aws sts get-caller-identity --query Account --output text) || die "cannot read the account"

# ---- The job.
if [[ $JOB -eq 1 ]]; then
  objects=$(aws cloudwatch get-metric-statistics --region "$REGION" --namespace AWS/S3 \
    --metric-name NumberOfObjects --dimensions Name=BucketName,Value="$BUCKET" \
    Name=StorageType,Value=AllStorageTypes --start-time "$(date -u -d '-3 days' +%Y-%m-%dT%H:%M:%SZ)" \
    --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --period 86400 --statistics Maximum \
    --query 'max(Datapoints[].Maximum)' --output text) || objects=unknown
  if [[ "$objects" =~ ^[0-9.]+$ ]]; then
    cost=$(awk -v n="$objects" -v p="$DOLLARS_PER_MILLION" -v j="$JOB_DOLLARS" 'BEGIN { printf "%.2f", j + n * p / 1e6 }')
    echo "evidence-copy-backfill: $BUCKET holds about ${objects%.*} files (S3's daily count); copying all of them would cost about \$$cost"
  else
    echo "evidence-copy-backfill: S3 has not counted $BUCKET yet; the job costs \$$JOB_DOLLARS plus about \$$DOLLARS_PER_MILLION per million files copied"
  fi
  # The job runs in the deployment's account, on its evidence bucket: the configuration names
  # the bucket's owner, and these credentials must be that account's.
  OWNER=$(jq -r '.account // ""' "$CONFIG")
  [[ $OWNER == "$ACCOUNT" ]] ||
    die "$CONFIG is for account ${OWNER:-(none named)}, but these credentials are for $ACCOUNT: run the job as the deployment's account"
  statuses='"NONE","FAILED"'
  [[ $ALL -eq 1 ]] && statuses='"NONE","FAILED","COMPLETED"'
  echo "evidence-copy-backfill: copying files with replication status ${statuses//\"/} from $BUCKET to $COPY ($COPY_REGION)"
  if [[ $YES -eq 0 ]]; then
    read -r -p "Start the job? [y/N] " answer
    [[ "$answer" == [yY]* ]] || die "not started"
  fi
  generator=$(jq -cn --arg owner "$OWNER" --arg bucket "arn:$PARTITION:s3:::$BUCKET" --argjson statuses "[$statuses]" \
    '{S3JobManifestGenerator: {ExpectedBucketOwner: $owner, SourceBucket: $bucket, EnableManifestOutput: false,
      Filter: {EligibleForReplication: true, ObjectReplicationStatuses: $statuses}}}')
  JOB_ID=$(aws s3control create-job --region "$REGION" --account-id "$ACCOUNT" \
    --operation '{"S3ReplicateObject":{}}' --manifest-generator "$generator" --report '{"Enabled":false}' \
    --priority 10 --role-arn "$ROLE" --no-confirmation-required \
    --client-request-token "muster-backfill-$(date -u +%Y%m%d%H%M%S)-$RANDOM" \
    --description "Muster $PREFIX-$ENVIRONMENT evidence copy backfill" --query JobId --output text) ||
    fail "the job was not created"
  echo "evidence-copy-backfill: job $JOB_ID started"
  nothing=0
  while :; do
    job=$(aws s3control describe-job --region "$REGION" --account-id "$ACCOUNT" --job-id "$JOB_ID" --output json) ||
      fail "cannot read job $JOB_ID"
    status=$(jq -r .Job.Status <<<"$job")
    read -r total done failed < <(jq -r '.Job.ProgressSummary | "\(.TotalNumberOfTasks // 0) \(.NumberOfTasksSucceeded // 0) \(.NumberOfTasksFailed // 0)"' <<<"$job")
    case "$status" in
      Complete) break ;;
      Failed | Cancelled)
        # With nothing left to copy, S3 fails the job because its generated list is empty. That
        # is success here. Only that exact reason counts; any other failure is reported.
        if [[ "$status" == Failed && "$total" -eq 0 ]] && jq -e '[.Job.FailureReasons[]?] | length > 0 and
            all(.FailureCode == "InvalidManifestContent" and (.FailureReason | test("found no keys matching")))' \
            <<<"$job" >/dev/null; then
          nothing=1
          break
        fi
        fail "job $JOB_ID $status: $(jq -r '[.Job.FailureReasons[]? | "\(.FailureCode) \(.FailureReason)"] | join("; ")' <<<"$job")" ;;
    esac
    echo "evidence-copy-backfill: job $JOB_ID $status: $done of $total copied, $failed failed"
    sleep "$POLL_SECONDS"
  done
  if [[ $nothing -eq 1 ]]; then
    echo "evidence-copy-backfill: job $JOB_ID found nothing to copy: no file has replication status ${statuses//\"/}"
  else
    echo "evidence-copy-backfill: job $JOB_ID complete: $done of $total copied, $failed failed"
    [[ "$failed" -eq 0 && "$done" -eq "$total" ]] ||
      fail "$((total - done)) files were not copied: fix the cause (see the evidence-copy-failed alarm in docs/operations/deployment.md) and run this again; a rerun picks up the failed files"
  fi
fi

# ---- The check: every current evidence file is in the copy at the same size.
if [[ $VERIFY -eq 1 ]]; then
  TMP=$(mktemp -d) || die "cannot make a temporary directory"
  trap 'rm -rf "$TMP"' EXIT
  listing() {
    aws s3api list-objects-v2 --region "$1" --bucket "$2" --expected-bucket-owner "$3" \
      --query 'Contents[].[Key,Size]' --output text |
      { grep -v '^None$' || true; } | LC_ALL=C sort
  }
  # Each bucket must belong to the account it should: a look-alike copy is never taken for ours.
  OWNER=$(jq -r --arg d "$ACCOUNT" '.account // $d' "$CONFIG")
  COPY_OWNER=$(jq -r --arg d "$OWNER" '.evidenceCopy.account // $d' "$CONFIG")
  listing "$REGION" "$BUCKET" "$OWNER" > "$TMP/evidence" || fail "cannot list $BUCKET as account $OWNER's bucket"
  listing "$COPY_REGION" "$COPY" "$COPY_OWNER" > "$TMP/copy" ||
    fail "cannot list $COPY as account $COPY_OWNER's bucket"
  # A comparison or count that fails is never read as "nothing missing".
  LC_ALL=C comm -23 "$TMP/evidence" "$TMP/copy" > "$TMP/missing" ||
    fail "cannot compare the listings of $BUCKET and $COPY"
  files=$(wc -l < "$TMP/evidence") && missing=$(wc -l < "$TMP/missing") ||
    fail "cannot count the listings of $BUCKET and $COPY"
  if [[ $missing -gt 0 ]]; then
    head -10 "$TMP/missing" | sed 's/^/evidence-copy-backfill: not in the copy: /' >&2
    fail "$missing of $files evidence files are not in the copy, or are there at another size"
  fi
  echo "evidence-copy-backfill: the copy holds all $files evidence files, at the same sizes"
fi
exit 0
