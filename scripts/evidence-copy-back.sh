#!/usr/bin/env bash
# Restore evidence from its copy (ADR-0020): copy each file's first version from the copy bucket
# into a bucket, by default the deployment's evidence bucket after a loss. It never overwrites a
# file already there, never brings back the IAM probe's test files, and never changes the copy.
# See docs/operations/deployment.md, Restoring the evidence bucket from its copy.
#
# NETWORK: yes. Uses S3, CloudFormation, CloudWatch and STS with the AWS credentials in your
# environment. They need s3:ListBucketVersions and s3:GetObjectVersion on the copy (a copy in
# another account: list the role you use in evidenceCopy.restoreReaders), and s3:PutObject,
# s3:GetObject and s3:ListBucket on the target.
#
#   scripts/evidence-copy-back.sh path/to/config.json [--into BUCKET] [--into-region REGION]
#                                 [--from BUCKET] [--from-region REGION] [--from-account ID] [--yes]
#
#   --into, --into-region  Where to copy to. Default: the storage stack's evidence bucket, in the
#                          configuration's region. A drill names an empty scratch bucket. It must
#                          belong to the configuration's account.
#   --from, --from-region  The copy. Default: the storage stack's outputs, else evidenceCopy in the
#                          configuration (bucketName, or the default name; region).
#   --from-account         The account that must own the copy. Default: evidenceCopy.account, else
#                          the configuration's account. A bucket of that name owned by anyone else
#                          is refused, so a look-alike bucket is never restored from.
#   --yes                  Do not ask first (the estimate is still printed).
#
# Pause ingestion first (maintenance.ingestion) when restoring the live bucket. Copy-back is safe
# beside running writers, because it never overwrites, but a paused deployment restores sooner.
#
# Exit codes: 0 every file is in place and nothing needs a person, 1 something does (the report
# says what; run it again after fixing a failure: files already copied are skipped), 2 usage,
# setup, or you answered no.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Reading the copy, writing the target, and S3 copying the written files to the copy again:
# about $10.40 per million files, plus $0.02/GB when the two are in different regions.
DOLLARS_PER_MILLION=10.4

die() {
  echo "evidence-copy-back: $*" >&2
  exit 2
}

CONFIG="" INTO="" INTO_REGION="" FROM="" FROM_REGION="" FROM_ACCOUNT="" YES=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --into) INTO=${2:-}; shift 2 || die "--into needs a bucket" ;;
    --into-region) INTO_REGION=${2:-}; shift 2 || die "--into-region needs a region" ;;
    --from) FROM=${2:-}; shift 2 || die "--from needs a bucket" ;;
    --from-region) FROM_REGION=${2:-}; shift 2 || die "--from-region needs a region" ;;
    --from-account) FROM_ACCOUNT=${2:-}; shift 2 || die "--from-account needs an account id" ;;
    --yes) YES=1; shift ;;
    -*) die "unknown option $1" ;;
    *) [[ -z "$CONFIG" ]] || die "one configuration file only"; CONFIG=$1; shift ;;
  esac
done
CONFIG=${CONFIG:-$ROOT/infrastructure/config/dev.json}
[[ -f "$CONFIG" ]] || die "no configuration file $CONFIG"
PREFIX=$(jq -er .namePrefix "$CONFIG") || die "$CONFIG has no namePrefix"
ENVIRONMENT=$(jq -er .environment "$CONFIG") || die "$CONFIG has no environment"
REGION=$(jq -er .region "$CONFIG") || die "$CONFIG has no region"
ACCOUNT=$(jq -er .account "$CONFIG") || die "$CONFIG has no account"
[[ $(jq -r '.evidenceCopy.enabled // false' "$CONFIG") == true || -n "$FROM" ]] ||
  die "$CONFIG has no evidence copy (evidenceCopy.enabled); name one with --from"
[[ $(jq -r '.fipsEndpoints // false' "$CONFIG") == true ]] && export AWS_USE_FIPS_ENDPOINT=true

output() {
  aws cloudformation describe-stacks --region "$REGION" --stack-name "$PREFIX-$ENVIRONMENT-storage" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text 2>/dev/null
}
known() { [[ -n "$1" && "$1" != None ]]; }
if [[ -z "$FROM" ]]; then
  FROM=$(output EvidenceCopyBucketName)
  known "$FROM" || FROM=$(jq -r '.evidenceCopy.bucketName // empty' "$CONFIG")
  copy_account=$(jq -r --arg d "$ACCOUNT" '.evidenceCopy.account // $d' "$CONFIG")
  copy_region=$(jq -r --arg d "$REGION" '.evidenceCopy.region // $d' "$CONFIG")
  known "$FROM" || FROM="$PREFIX-$ENVIRONMENT-evidence-copy-$copy_account-$copy_region"
fi
if [[ -z "$FROM_REGION" ]]; then
  FROM_REGION=$(output EvidenceCopyRegion)
  known "$FROM_REGION" || FROM_REGION=$(jq -r --arg d "$REGION" '.evidenceCopy.region // $d' "$CONFIG")
fi
[[ -n "$FROM_ACCOUNT" ]] || FROM_ACCOUNT=$(jq -r --arg d "$ACCOUNT" '.evidenceCopy.account // $d' "$CONFIG")
[[ "$FROM_ACCOUNT" =~ ^[0-9]{12}$ ]] || die "--from-account must be a 12-digit account id"
[[ "$ACCOUNT" =~ ^[0-9]{12}$ ]] || die "$CONFIG's account must be a 12-digit account id"
if [[ -z "$INTO" ]]; then
  INTO=$(output EvidenceBucketName)
  known "$INTO" || die "cannot read the storage stack's EvidenceBucketName; name the target with --into"
fi
INTO_REGION=${INTO_REGION:-$REGION}
[[ "$FROM" != "$INTO" ]] || die "--from and --into are the same bucket"

files=$(aws cloudwatch get-metric-statistics --region "$FROM_REGION" --namespace AWS/S3 \
  --metric-name NumberOfObjects --dimensions Name=BucketName,Value="$FROM" \
  Name=StorageType,Value=AllStorageTypes --start-time "$(date -u -d '-3 days' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --period 86400 --statistics Maximum \
  --query 'max(Datapoints[].Maximum) || `0`' --output text 2>/dev/null) || files=unknown
if [[ "$files" =~ ^[0-9.]+$ ]]; then
  cost=$(awk -v n="$files" -v p="$DOLLARS_PER_MILLION" 'BEGIN { printf "%.2f", n * p / 1e6 }')
  echo "evidence-copy-back: the copy holds about ${files%.*} file versions (S3's daily count): about \$$cost$([[ "$FROM_REGION" != "$INTO_REGION" ]] && echo ', plus $0.02/GB between regions')"
else
  echo "evidence-copy-back: S3 has not counted the copy yet: about \$$DOLLARS_PER_MILLION per million files"
fi
echo "evidence-copy-back: from $FROM ($FROM_REGION, account $FROM_ACCOUNT) into $INTO ($INTO_REGION); files already in $INTO are left alone"
if [[ $YES -eq 0 ]]; then
  read -r -p "Copy back? [y/N] " answer
  [[ "$answer" == [yY]* ]] || die "not started"
fi

report=$(cd "$ROOT" && pnpm -s --filter @muster/backend exec tsx src/evidence-copy/copy-back-cli.ts \
  --from "$FROM" --from-region "$FROM_REGION" --from-account "$FROM_ACCOUNT" \
  --into "$INTO" --into-region "$INTO_REGION" --into-account "$ACCOUNT")
rc=$?
last=$(tail -1 <<<"$report")
if ! jq -e . >/dev/null 2>&1 <<<"$last"; then
  echo "evidence-copy-back: the copy-back did not finish: $last" >&2
  exit 1
fi
jq -r '"evidence-copy-back: \(.files) files in the copy: \(.written) copied, \(.alreadyPresent) already there, \(.probesLeftOut) IAM probe files left out"' <<<"$last"
jq -r '
  (.unexpectedKeys[]? | "evidence-copy-back: not the shape of an evidence file, so not copied: \(.)"),
  (.presentButDifferent[] | "evidence-copy-back: already in the target with different content (left alone): \(.)"),
  (.laterVersionsDiffer[] | "evidence-copy-back: the copy has a later version with different content (the first was copied): \(.)"),
  (.failed[] | "evidence-copy-back: could not copy: \(.)"),
  (.missingAfter[] | "evidence-copy-back: not in the target afterwards, or at another size: \(.)")' <<<"$last" >&2
if [[ $rc -eq 0 ]]; then
  echo "evidence-copy-back: every file is in place. If the tables were lost too, run scripts/restore.sh next (docs/operations/deployment.md, Restoring from the evidence)."
else
  echo "evidence-copy-back: some files need a person (above). Run it again after fixing a failure: copied files are skipped." >&2
fi
exit "$rc"
