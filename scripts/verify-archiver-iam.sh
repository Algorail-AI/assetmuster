#!/usr/bin/env bash
# Prove, against the real AWS services, that the deployed archiver, ingest, admin, read, worker and
# rebuild roles (and the to-do sweep, decision-archive sweep, re-merge, projection sweep, export and
# restore roles where deployed) can do what ADR-0011 and ADR-0017 allow and nothing else.
#
# NETWORK: yes. Uses IAM, STS, DynamoDB, S3, and CloudFormation with the AWS credentials in
# your environment, which need permission to create and delete an IAM role.
#
#   scripts/verify-archiver-iam.sh                                # infrastructure/config/dev.json
#   scripts/verify-archiver-iam.sh path/to/config.json
#
# How: a Lambda execution role cannot be assumed from a shell, so this copies each deployed
# role's own policies, unchanged, onto a temporary role of its own that your credentials can
# assume, then runs each probe as that role. A fresh role per probed role means no answer can come
# from the policies of a role probed before it.
# Archiver:
#   allowed: the housekeeping update on an observation item; a write-once archive write; a query
#            of an observation (P) shard of the pending index.
#   denied:  an evidence-attribute update; a ReturnValues read-back; updates on assignment (OBS#)
#            and receipt (BATCH#) partitions; an S3 write without If-None-Match; an S3 write
#            outside observations/; queries of to-do (T) and decision (D) shards; a query of the
#            inventory's projection shards (Q00 of byProjectPending).
#   and:     reading a missing archive returns 404, not 403; reads of OBS# items and of
#            control-table keys other than the sweep checkpoint (the decision-archive and
#            projection sweeps' checkpoints among them) are refused.
#   known gap (expected allowed, reported so it stays visible): an update on a key that does not
#            exist creates an item; IAM cannot tell create from update (see INV-D1).
# Ingest (ADR-0017 section 11):
#   allowed: the observation-plus-to-do transaction, proven without writing (below); a batch
#            receipt; a read of an observation.
#   denied:  a standalone observation put; a transaction outside SRC#/TODO#; a transaction asking
#            for the old item on a failed condition; any update or delete of an observation; a
#            read of a to-do.
#   known gap (expected allowed, reported): a transactional Put without a condition can overwrite
#            an observation; IAM cannot require a condition expression (see INV-D1).
#   No probe writes a to-do (TODO#) to a table the processing worker reads (#101): the to-do's
#   insert would reach the worker's stream after cleanup removed it, and count as corruption or a
#   validation failure. A write is proven allowed by a condition that cannot hold, on a key no item
#   has: IAM is checked before any condition, so a refusal by the condition alone means allowed,
#   and nothing is written. The observation the later probes need is seeded with your credentials.
# Admin:
#   allowed: an ordinary control-table write.
#   denied:  writes to MERGEENGINE, SWEEP# and REBUILD#, alone or mixed into a transaction.
# Read role (inventory read API and review queue): only a current record's own attributes, with
#   a projection, and type listings' asset ids; no single-item inventory reads, no source views,
#   no writes. A review item by key, the byStatus index's open partition, and a report at its
#   observation key, each projected to its own attributes; denied: unprojected reads and queries,
#   a filter on an unlisted attribute, the index's enabled partition (sources and collectors), a
#   query of the control table by key, other control items, the archive housekeeping, a query of
#   a source's reports, assignments, to-dos, decisions and receipts.
# Processing worker (ADR-0017 section 11), when the processing stack is deployed:
#   allowed: a decision put and to-do delete in one transaction; transactional head and review
#            puts; the decision housekeeping update; a write-once decision archive.
#   denied:  the same writes outside a transaction; any write to an observation (SRC#); steward
#            decisions, manual values and sweep checkpoints; a housekeeping update touching other
#            attributes; a transaction asking for the old item; S3 writes outside
#            decisions/auto/ or without If-None-Match; listing the bucket outside observations/;
#            reading raw requests; a query of the projection shards (Q00 of byProjectPending);
#            the decision-archive and projection sweeps' checkpoints.
#   and:     listing observations/ is allowed, so a missing occurrence archive reads as 404.
#   denied too: a query of a to-do shard (T00) or a decision shard (D00), and the to-do sweep's
#            checkpoint.
# To-do sweep (ADR-0017 section 12), when the processing stack is deployed: every worker probe
#   above except the "denied too" line, as its role holds the same grants, plus
#   allowed: a query of a to-do shard (T00) of the pending index; its own checkpoint
#            (SWEEP#process-todo), written and read.
#   denied:  queries of observation (P00) and decision (D00) shards; the re-merge pass's and the
#            archiver's checkpoints; a query of the byHead index; reading the observations stream.
# Decision-archive sweep (ADR-0017 sections 10 to 12), when the processing stack is deployed:
#   allowed: a query of a decision shard (D00) of the pending index; a read of a decision
#            (DECAUTO#); the decision housekeeping update; a write-once decision archive under
#            decisions/auto/ and a read of it; its own checkpoint (SWEEP#process-archive).
#   denied:  queries of observation (P00) and to-do (T00) shards; reads of observations and
#            to-dos; standalone or transactional decision puts and decision deletes; a
#            housekeeping update touching another attribute, asking for values back, or on an
#            observation; any read or write of the inventory table and its indexes; the schema
#            and every other checkpoint; S3 writes without If-None-Match or outside
#            decisions/auto/; reads of occurrence archives; listing; reading the observations stream.
# Re-merge pass (ADR-0017 section 7) and projection sweep (section 12), when the processing stack
#   is deployed: the two hold the same projection grants, each with its own index and checkpoint.
#   allowed: a query of its own index (byHead H00 for the re-merge pass, byProjectPending Q00 for
#            the projection sweep); transactional head, field-index and pending-marker writes;
#            reads of observations, decisions and the schema; its own checkpoint
#            (SWEEP#process-remerge or SWEEP#process-project), written and read; listing
#            decisions/ and observations/.
#   denied:  the other one's index, other inventory indexes, and every shard of the pending
#            index (P00, T00, D00); standalone writes; pending-marker puts; claims, type listings,
#            manual values, reviews, schema writes and every other checkpoint; reads of claims
#            and assignments; any write to the observations table or the bucket; reading the
#            observations stream.
#   and:     a read of a missing decision or occurrence archive returns 404, not 403.
# Evidence copy checker (ADR-0020), when evidenceCopy has it deployed:
#   allowed: reading the evidence bucket's replication configuration; listing observations/;
#            reading an occurrence archive's headers.
#   denied:  listing the whole bucket or raw/; reading raw/ or decisions/; any write or delete.
# Rebuild runner (ADR-0017 section 13), while rebuild.enabled has it deployed:
#   trust:   its role trusts only the Lambda service for this one function; your own credentials
#            cannot assume it; the function has no resource policy, so nothing else may invoke it.
#   allowed: reads and standalone writes of ASSET#/ID#/TYPE# in the target table; a scan of the
#            observations table projected to keys and decisions; reads of observations, decisions,
#            schema and reviews; its own REBUILD# checkpoint; listing decisions/ and observations/;
#            the claim of the target (its owner item, REBUILD#OWNER, put together with the run's
#            record; proven without writing), and a read of that item; the target's description,
#            for its table id. IAM limits the claim to the partition REBUILD#OWNER; that it is the
#            one item RUN in it is the runner's own rule, since IAM cannot see a sort key.
#   denied:  a standalone put or an update of the owner item, and a claim or a description of the
#            live inventory table; any write to the live inventory table, to observations, reviews or schema; deletes;
#            pending markers and manual values; a write asking for the old item; an unprojected
#            scan, or one projecting observation bodies; S3 writes; listing other prefixes.
#   and:     a read of a missing decision or occurrence archive returns 404, not 403.
# Restore runner, observations stage (ADR-0018 section 7), when the runner is deployed in it:
#   trust:   as the rebuild runner's.
#   allowed: standalone puts and reads of hot items (SRC#), decision items (DECAUTO#) and to-dos
#            (TODO#, proven without writing, as ingest's: a restore's switch reads the fresh
#            table's stream from its start) in the fresh observations generation; a transactional
#            review put, schema
#            reads and its own REBUILD# checkpoint in the fresh control generation.
#   denied:  every read or write of the live observations, control or inventory tables and of
#            the target; updates, deletes, scans, transactional puts and other prefixes (BATCH#)
#            in the fresh observations table; a standalone review put and a schema write in the
#            fresh control table; a write asking for the old item; S3 writes.
#   known gap (expected allowed, reported): a put without a condition can overwrite an item in
#            the fresh table; IAM cannot require a condition expression (see INV-D1).
# In the restore's inventory stage the runner holds the rebuild grants, probed as above.
# The allowed update runs first and must succeed before any denial counts, and every denial is
# asked twice, because IAM endpoints can disagree for a while after a policy is attached (probe).
#
# Safety: dev or test only, unless VERIFY_CONFIRM names the environment. Refuses a different
# account than the configuration's. The temporary roles trust only the identity running this
# script. Your own credentials are never replaced: probes pass the role's keys per command. Its
# synthetic items, S3 objects, and the temporary roles are removed on success, failure, and Ctrl-C. The seeded observation item is already marked archived,
# so the deployed archiver leaves it alone.
#
# Exit codes: 0 every probe as expected, 1 a probe or cleanup failed, 2 usage or setup.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS=0
UNSETTLED=""
LABEL=""
FAIL=0
SKIP=0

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
# How long a role's copied policies may take to take effect (see wait_until). Whole seconds only:
# the value is used in arithmetic, where anything else could run commands or never time out.
IAM_WAIT=${MUSTER_IAM_WAIT_SECONDS:-180}
[[ "$IAM_WAIT" =~ ^[0-9]{1,5}$ ]] || die "MUSTER_IAM_WAIT_SECONDS must be a whole number of seconds"
IAM_WAIT=$((10#$IAM_WAIT))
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
# optional_output STACK KEY: the output, or nothing when the stack or the output does not exist.
# Any other failure is a failure: a failed read (throttling, say) must not pass for "not
# deployed", or that role's probes would be skipped and the run could pass without checking it.
optional_output() {
  local out
  if out=$(output "$1" "$2" 2>&1); then
    [[ "$out" == None ]] || printf '%s\n' "$out"
    return 0
  fi
  [[ "$out" == *"does not exist"* ]] && return 0
  echo "verify-archiver-iam: cannot read $2: ${out:0:300}" >&2
  return 1
}
ARCHIVER_ROLE=$(output archive ArchiverRoleName) || die "cannot read stack $PREFIX-$ENVIRONMENT-archive"
INGEST_ROLE=$(output ingestion IngestRoleName) || die "cannot read stack $PREFIX-$ENVIRONMENT-ingestion"
WORKER_ROLE=$(optional_output processing WorkerRoleName) || die "cannot read the processing stack's outputs; try again"
TODOSWEEP_ROLE=$(optional_output processing TodoSweepRoleName) || die "cannot read the processing stack's outputs; try again"
DECARCHIVE_ROLE=$(optional_output processing DecisionArchiveRoleName) || die "cannot read the processing stack's outputs; try again"
PROJSWEEP_ROLE=$(optional_output processing ProjectionSweepRoleName) || die "cannot read the processing stack's outputs; try again"
ADMIN_ROLE=$(output ingestion AdminRoleName) || die "cannot read AdminRoleName"
TABLE=$(output storage ObservationsTableName) || die "cannot read stack $PREFIX-$ENVIRONMENT-storage"
CONTROL=$(output storage ControlTableName) || die "cannot read ControlTableName"
BUCKET=$(output storage EvidenceBucketName) || die "cannot read EvidenceBucketName"
[[ -n "$ARCHIVER_ROLE" && "$ARCHIVER_ROLE" != None ]] || die "the archive stack has no ArchiverRoleName output"
[[ -n "$INGEST_ROLE" && "$INGEST_ROLE" != None && -n "$ADMIN_ROLE" && "$ADMIN_ROLE" != None ]] ||
  die "the ingestion stack has no IngestRoleName or AdminRoleName output"

RUN="iam-check-$(date -u +%Y%m%d%H%M%S)-$(printf '%04x' $((RANDOM % 65536)))"
# One temporary role per probed role, named for it; every name this run may use is checked first.
TEMP_BASE="$PREFIX-$ENVIRONMENT-iam-check"
TEMP_LABELS=(archiver ingest admin worker todosweep decisionarchive remerge projectionsweep read export restore rebuild)
TMP=$(mktemp -d) || { echo "verify-archiver-iam: cannot create a temporary directory" >&2; exit 1; }
key() { printf '{"pk":{"S":"%s"},"sk":{"S":"%s"}}' "$1" "$2"; }
OBS_KEY=$(key "SRC#$RUN" "OBS#probe")
UPSERT_KEY=$(key "SRC#$RUN" "OBS#never-written")
ASSIGN_KEY=$(key "OBS#$RUN#probe" "ASSIGN#2026-01-01T00:00:00.000Z")
BATCH_KEY=$(key "BATCH#$RUN" "2026-01-01T00:00:00.000Z#probe")
INSTANCE=01J0000000000000000000000Z
INGEST_OBS_KEY=$(key "SRC#$RUN" "OBS#ingest")
INGEST_TODO_KEY=$(key "TODO#$RUN#ingest" "$INSTANCE")
INGEST_BATCH_KEY=$(key "BATCH#$RUN" "ingest")
STRAY_KEYS=("$(key "SRC#$RUN" "OBS#standalone")" "$(key "DECAUTO#$RUN" "probe")" "$(key "TODO#$RUN#x" "x")")
ADMIN_OK_KEY=$(key "IAMPROBE#$RUN" "probe")
INVENTORY=$(optional_output storage InventoryTableName) || die "cannot read the storage stack's outputs; try again"
WORKER_DEC_KEY=$(key "DECAUTO#$RUN#probe" "$INSTANCE")
WORKER_HEAD_KEY=$(key "ASSET#IAMPROBE-$RUN" "HEAD")
WORKER_REVIEW_KEY=$(key "REVIEW#IAMPROBE-$RUN" "probe")
# Keys a worker write must never reach; removed by cleanup if one is wrongly allowed.
WORKER_STRAY_OBS=("$(key "DECSTEWARD#$RUN" probe)" "$(key "DECAUTO#$RUN#probe" x)" "$(key "SRC#$RUN" "OBS#worker")")
WORKER_STRAY_INV=("$(key "MANUAL#IAMPROBE-$RUN" probe)" "$(key "ASSET#IAMPROBE-$RUN" "STANDALONE")"
  "$(key "ID#IAMPROBE-$RUN" CLAIM)" "$(key "ID#IAMPROBE-$RUN" STANDALONE)"
  "$(key "TYPE#IAMPROBE-$RUN" "ASSET#probe")" "$(key "TYPE#IAMPROBE-$RUN" STANDALONE)"
  "$(key "PENDING#IAMPROBE-$RUN" 000000000001)" "$(key "PENDING#IAMPROBE-$RUN" STANDALONE)"
  "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")" "$(key "IDX#IAMPROBE-$RUN" STANDALONE)"
  "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")" "$(key "CHANGE#IAMPROBE-$RUN" STANDALONE)")
READ_ROLE=$(optional_output ingestion ReadRoleName) || die "cannot read the ingestion stack's outputs; try again"
EXPORT_ROLE=$(optional_output ingestion ExportRoleName) || die "cannot read the ingestion stack's outputs; try again"
COPY_CHECK_ROLE=$(optional_output archive EvidenceCopyCheckRoleName) || die "cannot read the archive stack's outputs; try again"
WORKER_STRAY_CTL=("$(key "SWEEP#$RUN" worker)" "$(key "REVIEW#IAMPROBE-$RUN" "standalone")")
REMERGE_ROLE=$(optional_output processing RemergeRoleName) || die "cannot read the processing stack's outputs; try again"
# The re-merge probes write, or must never write, these; its inventory keys are the worker's.
REMERGE_CTL_KEYS=("$(key "SWEEP#process-remerge" "IAMPROBE-$RUN")" "$(key "SWEEP#$RUN" remerge)"
  "$(key "REVIEW#IAMPROBE-$RUN" remerge)" "$(key SCHEMA "PROBE-$RUN")")
REMERGE_STRAY_OBS=("$(key "DECAUTO#$RUN#remerge" "$INSTANCE")")
# The to-do sweep's checkpoint probe writes the first; the rest must never be written.
TODOSWEEP_CTL_KEYS=("$(key "SWEEP#process-todo" "IAMPROBE-$RUN")" "$(key "SWEEP#process-todo" "IAMPROBE-$RUN-worker")"
  "$(key "SWEEP#process-remerge" "IAMPROBE-$RUN-todo")" "$(key "SWEEP#archive" "IAMPROBE-$RUN")")
# Every sweep's checkpoint partition. A role may read and write only its own; the others are probed
# with reads at IAMPROBE-$RUN, which write nothing (checkpoint_denials).
SWEEP_CHECKPOINTS=("SWEEP#archive" "SWEEP#process-todo" "SWEEP#process-remerge" "SWEEP#process-archive"
  "SWEEP#process-project")
# The decision-archive sweep's probes: a seeded decision item (written with your credentials, and
# with no archivePending, so no deployed sweep picks it up), a decision put that must be refused,
# and its own checkpoint.
DECARCHIVE_DEC_KEY=$(key "DECAUTO#$RUN#archive" "$INSTANCE")
DECARCHIVE_STRAY_OBS=("$(key "DECAUTO#$RUN#archive" standalone)")
DECARCHIVE_CTL_KEYS=("$(key "SWEEP#process-archive" "IAMPROBE-$RUN")")
# The projection sweep's own keys, beside the re-merge pass's above; its inventory keys are the worker's.
PROJSWEEP_CTL_KEYS=("$(key "SWEEP#process-project" "IAMPROBE-$RUN")" "$(key "SWEEP#$RUN" projection)"
  "$(key "REVIEW#IAMPROBE-$RUN" projection)")
PROJSWEEP_STRAY_OBS=("$(key "DECAUTO#$RUN#projection" "$INSTANCE")")
REBUILD_ROLE=$(optional_output processing RebuildRoleName) || die "cannot read the processing stack's outputs; try again"
REBUILD_FUNCTION=$(optional_output processing RebuildFunctionName) || die "cannot read the processing stack's outputs; try again"
REBUILD_TARGET=$(optional_output processing RebuildTargetTable) || die "cannot read the processing stack's outputs; try again"
# Keys rebuild probes write, or must never write; cleanup removes any that exist.
REBUILD_TARGET_KEYS=("$(key "ASSET#IAMPROBE-$RUN" HEAD)" "$(key "ID#IAMPROBE-$RUN" CLAIM)"
  "$(key "TYPE#IAMPROBE-$RUN" "ASSET#probe")" "$(key "PENDING#IAMPROBE-$RUN" 000000000001)"
  "$(key "MANUAL#IAMPROBE-$RUN" probe)" "$(key "ASSET#IAMPROBE-$RUN" OLD)"
  "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")" "$(key "IDX#IAMPROBE-$RUN" STANDALONE)"
  "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")" "$(key "CHANGE#IAMPROBE-$RUN" "000000000002#0")")
REBUILD_CTL_KEYS=("$(key "REBUILD#$RUN" RUN)" "$(key "REVIEW#IAMPROBE-$RUN" rebuild)" "$(key "SCHEMA" "PROBE-$RUN")")
RESTORE_STAGE=$(optional_output processing RestoreStage) || die "cannot read the processing stack's outputs; try again"
RESTORE_OBS=$(optional_output processing RestoreObservationsTable) || die "cannot read the processing stack's outputs; try again"
RESTORE_CTL=$(optional_output processing RestoreControlTable) || die "cannot read the processing stack's outputs; try again"
# Keys restore probes write, or must never write, in the fresh tables and the live ones.
RESTORE_OBS_KEYS=("$(key "SRC#$RUN" "OBS#restore")" "$(key "TODO#$RUN#restore" "$INSTANCE")"
  "$(key "DECAUTO#$RUN#restore" "$INSTANCE")" "$(key "BATCH#$RUN" restore)" "$(key "SRC#$RUN" "OBS#txn")"
  "$(key "SRC#$RUN" "OBS#old")")
RESTORE_CTL_KEYS=("$(key "REVIEW#IAMPROBE-$RUN" restore)" "$(key "REVIEW#IAMPROBE-$RUN" standalone)"
  "$(key "REBUILD#$RUN" RUN)" "$(key SCHEMA "PROBE-$RUN")")
# Keys an admin write must never reach. If one is wrongly allowed, cleanup removes it; none of
# them collides with a real item (MERGEENGINE's real sort key is ACTIVE).
ADMIN_DENIED_KEYS=("$(key MERGEENGINE "PROBE-$RUN")" "$(key "SWEEP#$RUN" probe)" "$(key "REBUILD#$RUN" probe)")
S3_KEY="observations/$RUN/probe.json"
CREATED_ROLES=() # cleanup removes only what this run created
SEEDED=0
T_AK="" T_SK="" T_ST="" # the temporary role's keys, passed per command, never exported

cleanup() {
  local ok=0 k v
  if [[ $SEEDED -eq 1 ]]; then
    for k in "$OBS_KEY" "$UPSERT_KEY" "$ASSIGN_KEY" "$BATCH_KEY" \
      "$INGEST_OBS_KEY" "$INGEST_TODO_KEY" "$INGEST_BATCH_KEY" "${STRAY_KEYS[@]}"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$k" || ok=1
    done
    for k in "$ADMIN_OK_KEY" "${ADMIN_DENIED_KEYS[@]}" "$WORKER_REVIEW_KEY" "${WORKER_STRAY_CTL[@]}" \
      "${REMERGE_CTL_KEYS[@]}" "${TODOSWEEP_CTL_KEYS[@]}" "${DECARCHIVE_CTL_KEYS[@]}" "${PROJSWEEP_CTL_KEYS[@]}" \
      "${CHECKPOINT_PROBE_KEYS[@]}"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$CONTROL" --key "$k" || ok=1
    done
    for k in "$WORKER_DEC_KEY" "${WORKER_STRAY_OBS[@]}" "${REMERGE_STRAY_OBS[@]}" "$DECARCHIVE_DEC_KEY" \
      "${DECARCHIVE_STRAY_OBS[@]}" "${PROJSWEEP_STRAY_OBS[@]}"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$k" || ok=1
    done
    if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
      for k in "$WORKER_HEAD_KEY" "${WORKER_STRAY_INV[@]}" "${REBUILD_TARGET_KEYS[@]}"; do
        aws dynamodb delete-item --region "$REGION" --table-name "$INVENTORY" --key "$k" || ok=1
      done
    fi
    if [[ -n "$REBUILD_TARGET" && "$REBUILD_TARGET" != None ]]; then
      for k in "${REBUILD_TARGET_KEYS[@]}"; do
        aws dynamodb delete-item --region "$REGION" --table-name "$REBUILD_TARGET" --key "$k" || ok=1
      done
    fi
    for k in "${REBUILD_CTL_KEYS[@]}" "${RESTORE_CTL_KEYS[@]}"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$CONTROL" --key "$k" || ok=1
    done
    for k in "${RESTORE_OBS_KEYS[@]}"; do
      aws dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$k" || ok=1
    done
    if [[ "$RESTORE_STAGE" == observations ]]; then
      for k in "${RESTORE_OBS_KEYS[@]}"; do
        aws dynamodb delete-item --region "$REGION" --table-name "$RESTORE_OBS" --key "$k" || ok=1
      done
      for k in "${RESTORE_CTL_KEYS[@]}"; do
        aws dynamodb delete-item --region "$REGION" --table-name "$RESTORE_CTL" --key "$k" || ok=1
      done
    fi
    local listing obj vid
    for k in "observations/$RUN/" "raw/$RUN/" "decisions/auto/$RUN/"; do
      # A failed listing is a failed cleanup, not an empty one.
      if ! listing=$(aws s3api list-object-versions --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix "$k" --output json); then
        ok=1
        continue
      fi
      while IFS=$'\t' read -r obj vid; do
        [[ -z "$obj" ]] && continue
        aws s3api delete-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$obj" --version-id "$vid" >/dev/null || ok=1
      done < <(jq -r '((.Versions // []) + (.DeleteMarkers // []))[] | [.Key, .VersionId] | @tsv' <<<"$listing")
    done
  fi
  local r p policies
  for r in ${CREATED_ROLES[@]+"${CREATED_ROLES[@]}"}; do
    if ! policies=$(aws iam list-role-policies --role-name "$r" --query PolicyNames --output text 2>&1); then
      # Interrupted while it was being created: it never existed.
      [[ "$policies" == *NoSuchEntity* ]] || ok=1
      continue
    fi
    for p in $policies; do
      aws iam delete-role-policy --role-name "$r" --policy-name "$p" || ok=1
    done
    aws iam delete-role --role-name "$r" || ok=1
  done
  rm -rf "$TMP"
  if [[ $ok -ne 0 ]]; then
    echo "verify-archiver-iam: cleanup incomplete; delete roles ${CREATED_ROLES[*]-} and items/objects under $RUN by hand" >&2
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

for l in "${TEMP_LABELS[@]}"; do
  aws iam get-role --role-name "$TEMP_BASE-$l" >/dev/null 2>&1 &&
    die "$TEMP_BASE-$l already exists (another run, or a failed cleanup); delete it first"
done

jq -n --arg p "$TRUSTED" \
  '{Version: "2012-10-17", Statement: [{Effect: "Allow", Principal: {AWS: $p}, Action: "sts:AssumeRole"}]}' \
  > "$TMP/trust.json"

# use_policies ROLE LABEL: create a temporary role with exactly ROLE's inline policies, then
# assume it. LABEL names the temporary role, and the role in a timeout (see wait_until).
use_policies() {
  local source=$1 p creds="" temp
  LABEL=$2
  temp="$TEMP_BASE-$LABEL"
  UNSETTLED=""
  local attached names_json names=()
  # Each listing must succeed: an empty answer from a refused call would look like "no policies",
  # and the copy would then be probed without a policy the real role has.
  attached=$(aws iam list-attached-role-policies --role-name "$source" --query 'AttachedPolicies[].PolicyArn' --output text) ||
    die "cannot list the managed policies of $source"
  [[ -z "$attached" || "$attached" == None ]] ||
    die "$source has managed policies attached; this script copies inline policies only"
  # As JSON, so every name survives as itself: in text output a policy literally named "None"
  # would look like an empty list.
  names_json=$(aws iam list-role-policies --role-name "$source" --query PolicyNames --output json) ||
    die "cannot list the inline policies of $source"
  mapfile -t names < <(jq -r 'if type == "array" then .[] else error("not a list") end' <<<"$names_json") &&
    jq -e 'type == "array"' <<<"$names_json" >/dev/null || die "cannot read the inline policy names of $source"
  # Every document is read before any role is created or assumed, so a refused read creates nothing.
  for p in ${names[@]+"${names[@]}"}; do
    [[ "$p" =~ ^[A-Za-z0-9+=,.@_-]+$ ]] || die "unexpected policy name on $source: $p"
    aws iam get-role-policy --role-name "$source" --policy-name "$p" --query PolicyDocument --output json > "$TMP/policy-$p.json" ||
      die "cannot read policy $p of $source"
  done
  # Listed before it is created, so a Ctrl-C during the call still cleans it up.
  CREATED_ROLES+=("$temp")
  if ! aws iam create-role --role-name "$temp" --assume-role-policy-document "file://$TMP/trust.json" \
    --max-session-duration 3600 --description "TEMPORARY: scripts/verify-archiver-iam.sh; safe to delete" >/dev/null; then
    unset 'CREATED_ROLES[-1]' # not ours: it may be another run's
    die "cannot create $temp"
  fi
  for p in ${names[@]+"${names[@]}"}; do
    aws iam put-role-policy --role-name "$temp" --policy-name "$p" --policy-document "file://$TMP/policy-$p.json" ||
      die "cannot copy policy $p"
  done
  echo "verify-archiver-iam: probing the policies of $source"
  # A new role can take several seconds to become assumable.
  for _ in $(seq 1 20); do
    creds=$(aws sts assume-role --role-arn "arn:$PARTITION:iam::$ACCOUNT:role/$temp" \
      --role-session-name "$RUN" --query Credentials --output json 2>/dev/null) && break
    sleep 3
  done
  [[ -n "$creds" ]] || die "could not assume $temp"
  T_AK=$(jq -r .AccessKeyId <<<"$creds")
  T_SK=$(jq -r .SecretAccessKey <<<"$creds")
  T_ST=$(jq -r .SessionToken <<<"$creds")
}
# as_role COMMAND...: run one aws command as the temporary role.
# Every S3 call here, probe or cleanup, names the evidence bucket's owner, so a probe of a role
# whose grant is too broad never reaches a bucket of the same name in another account.
as_role() { AWS_ACCESS_KEY_ID=$T_AK AWS_SECRET_ACCESS_KEY=$T_SK AWS_SESSION_TOKEN=$T_ST aws "$@"; }

# Synthetic items, written with the caller's credentials. The observation is already archived, so
# the deployed archiver leaves it alone.
SEEDED=1
seed() { aws dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$1" || die "cannot seed items"; }
seed "{\"pk\":{\"S\":\"SRC#$RUN\"},\"sk\":{\"S\":\"OBS#probe\"},\"instance\":{\"S\":\"01J00000000000000000000000\"},\"archivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"receivedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"observation\":{\"M\":{\"note\":{\"S\":\"synthetic IAM probe\"}}}}"
seed "{\"pk\":{\"S\":\"OBS#$RUN#probe\"},\"sk\":{\"S\":\"ASSIGN#2026-01-01T00:00:00.000Z\"},\"note\":{\"S\":\"synthetic IAM probe\"}}"
seed "{\"pk\":{\"S\":\"BATCH#$RUN\"},\"sk\":{\"S\":\"2026-01-01T00:00:00.000Z#probe\"},\"note\":{\"S\":\"synthetic IAM probe\"}}"
echo '{"synthetic":"IAM probe"}' > "$TMP/body.json"

# probe NAME WANT COMMAND...: WANT is allowed, denied, or an error name (e.g. PreconditionFailed).
# ask COMMAND...: one call of a probe; sets the caller's `got` to allowed, denied, or the error.
ask() {
  local out
  if out=$("$@" 2>&1); then got=allowed; else
    got=$(grep -oE '\((AccessDenied[A-Za-z]*|[A-Za-z]+)\)' <<<"$out" | head -1 | tr -d '()')
    [[ "$got" == AccessDenied* ]] && got=denied
    [[ -z "$got" ]] && got="error: ${out:0:200}"
  fi
}
probe() {
  local name=$1 want=$2 got started=$SECONDS deadline retried="" second=""
  shift 2
  # An unsettled role: only an allow where a denial is wanted still counts (it fails closed). A
  # probe wanting success or a particular error can depend on an earlier step that was skipped.
  if [[ -n "$UNSETTLED" && "$want" != denied ]]; then
    skipped "$name"
    return 0
  fi
  ask "$@"
  # IAM answers from many endpoints, and for a while after a policy is attached they can
  # disagree, even after wait_until saw it allowed. So a refusal where anything else is wanted is
  # retried for up to a minute of real time: IAM refuses before an action writes anything. An
  # allow where a refusal is wanted is never retried; it fails at once.
  deadline=$((SECONDS + (IAM_WAIT < 60 ? IAM_WAIT : 60)))
  while [[ "$got" == denied && "$want" != denied ]] && ((SECONDS < deadline)); do
    sleep $((deadline - SECONDS < 3 ? deadline - SECONDS : 3))
    ask "$@"
    retried=1
  done
  # A refusal is asked twice, so one endpoint still answering with an older policy cannot make a
  # grant look refused: an allow on either ask fails.
  if [[ "$want" == denied && "$got" == denied ]]; then
    ask "$@"
    [[ "$got" == denied ]] || second=" on the second ask"
  fi
  if [[ -n "$UNSETTLED" && "$got" != allowed ]]; then
    skipped "$name"
    return 0
  fi
  if [[ "$got" == "$want" ]]; then
    PASS=$((PASS + 1))
    [[ -n "$retried" ]] && got="$got (after $((SECONDS - started))s of IAM settling)"
    printf 'ok   %-62s %s\n' "$name" "$got"
  else
    FAIL=$((FAIL + 1))
    [[ -n "$retried" ]] && got="$got (still, after $((SECONDS - started))s)"
    printf 'FAIL %-62s got %s, want %s\n' "$name" "$got$second" "$want"
  fi
}
# wait_until COMMAND...: retry an allowed probe until the copied policies have taken effect, so a
# policy that has not propagated yet is unlikely to pass as "denied" (probe also asks every denial
# twice). IAM usually takes seconds, sometimes
# over a minute. If it is still refused after IAM_WAIT seconds, the role is unsettled: one failure
# says so with the error, and its probes cannot be trusted either way, except that an action still
# allowed where it should be denied is a real finding and fails as usual (see probe). Any other
# error is not IAM settling: the role's probes run and report it.
wait_until() {
  local waited=0 out code
  until out=$("$@" 2>&1); do
    if ((waited >= IAM_WAIT)); then
      code=$(grep -oE '\((AccessDenied[A-Za-z]*|[A-Za-z]+)\)' <<<"$out" | head -1 | tr -d '()')
      if [[ "$code" == AccessDenied* ]]; then
        UNSETTLED=1
        FAIL=$((FAIL + 1))
        printf 'FAIL %-62s %s\n' "$LABEL: timed out waiting for its policies" \
          "still $code after ${IAM_WAIT}s, so its probes were skipped; IAM may be slow, run again"
      else
        printf 'note %-62s %s\n' "$LABEL: its first allowed action failed" "${code:-${out:0:200}}"
      fi
      return 1
    fi
    sleep 3
    waited=$((waited + 3))
  done
}
# Some allowed probes prove a grant by committing a synthetic item to the live inventory or review
# queue, then deleting it. Outside dev and test that would briefly show a fake asset or review item
# to readers, and delete a change-log entry, which is append-only (INV-D8). Processing ran only in
# dev until the release batch (#87), so those probes never reached any other environment; they
# still don't (#132 is to prove them without writing).
LIVE_WRITES=0
[[ "$ENVIRONMENT" == dev || "$ENVIRONMENT" == test ]] && LIVE_WRITES=1
# live_probe NAME COMMAND...: probe NAME, wanted allowed, in dev and test; elsewhere a skip.
live_probe() {
  local name=$1
  shift
  if ((LIVE_WRITES)); then
    probe "$name" allowed "$@"
    return
  fi
  SKIP=$((SKIP + 1))
  printf 'skip %-62s %s\n' "$name" "writes to the live inventory or review queue: dev and test only (#132)"
}
# skipped NAME: true, after printing a skip, while the current role is unsettled.
skipped() {
  [[ -n "$UNSETTLED" ]] || return 1
  SKIP=$((SKIP + 1))
  printf 'skip %-62s %s\n' "$1" "not checked: the role's policies had not taken effect"
}
update() { as_role dynamodb update-item --region "$REGION" --table-name "$TABLE" "$@"; }
get() { as_role dynamodb get-item --region "$REGION" --consistent-read "$@"; }
put() { as_role s3api put-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --body "$TMP/body.json" "$@"; }
index_query() { # index_query INDEX KEY-ATTRIBUTE VALUE: one query of an inventory index's partition
  as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --index-name "$1" \
    --key-condition-expression '#k = :v' --expression-attribute-names "{\"#k\":\"$2\"}" \
    --expression-attribute-values "{\":v\":{\"S\":\"$3\"}}" --max-items 1
}
# checkpoint_denials WHO CHECKPOINT...: the role being probed can neither read nor write these
# sweeps' checkpoints. The write is probed too (ADR-0017 section 11: no other role may write a
# sweep's checkpoint): a refused read alone does not prove a role holds no write grant. Each write
# probe's key is recorded first, so cleanup removes it if a wrong grant let it through.
CHECKPOINT_PROBE_KEYS=()
checkpoint_put() { # checkpoint_put PK SK: a standalone write of one checkpoint item, as the role
  as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" \
    --item "$(printf '{"pk":{"S":"%s"},"sk":{"S":"%s"},"note":{"S":"synthetic IAM probe"}}' "$1" "$2")"
}
checkpoint_denials() {
  local who=$1 c sk
  shift
  sk="IAMPROBE-$RUN-${who// /-}"
  for c in "$@"; do
    probe "$who: read of another sweep's checkpoint ($c)" denied \
      get --table-name "$CONTROL" --key "$(key "$c" "IAMPROBE-$RUN")"
    CHECKPOINT_PROBE_KEYS+=("$(key "$c" "$sk")")
    probe "$who: write of another sweep's checkpoint ($c)" denied checkpoint_put "$c" "$sk"
  done
}
# stream_probe WHO: the role being probed cannot read the observations stream.
STREAM_ARN=""
stream_probe() {
  if [[ -z "$STREAM_ARN" ]]; then
    STREAM_ARN=$(aws dynamodb describe-table --region "$REGION" --table-name "$TABLE" \
      --query Table.LatestStreamArn --output text) || die "cannot read the observations stream's ARN"
  fi
  probe "$1: reading the observations stream" denied \
    as_role dynamodbstreams describe-stream --region "$REGION" --stream-arn "$STREAM_ARN"
}

# ---- The archiver role.
use_policies "$ARCHIVER_ROLE" archiver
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
  as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "observations/$RUN/missing.json" "$TMP/out"

query_shard() {
  as_role dynamodb query --region "$REGION" --table-name "$TABLE" --index-name byArchivePending \
    --key-condition-expression 'archivePending = :s' --expression-attribute-values "{\":s\":{\"S\":\"$1\"}}" --max-items 1
}
probe "query of an observation shard (P00) of the pending index" allowed query_shard P00
probe "query of a to-do shard (T00) of the pending index" denied query_shard T00
probe "query of a decision shard (D00) of the pending index" denied query_shard D00
if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
  probe "query of a projection shard (Q00) of the byProjectPending index" denied \
    index_query byProjectPending projectPendingShard Q00
fi
checkpoint_denials archiver "SWEEP#process-archive" "SWEEP#process-project"

# ---- The ingest role (ADR-0017 section 11).
use_policies "$INGEST_ROLE" ingest
transact() { as_role dynamodb transact-write-items --region "$REGION" --transact-items "$1" "${@:2}"; }
put_tx() { # put_tx TABLE ITEM: a one-item transaction
  transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}}]' "$1" "$2")"
}
item() { # item PK SK: a minimal observation-shaped item for TransactItems
  printf '{"pk":{"S":"%s"},"sk":{"S":"%s"},"note":{"S":"synthetic IAM probe"}}' "$1" "$2"
}
# The probe observation carries archivedAt, so the deployed archiver's stream handler leaves it
# alone instead of logging a missing instance.
PROBE_OBS=$(printf '{"pk":{"S":"SRC#%s"},"sk":{"S":"OBS#ingest"},"archivedAt":{"S":"2026-01-01T00:00:00.000Z"},"note":{"S":"synthetic IAM probe"}}' "$RUN")
# Ingestion's transaction, with a condition neither put can meet: both keys are this run's and
# nothing holds them yet. It proves the grant without committing a to-do (#101).
INGEST_TX=$(printf '[{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_exists(pk)"}},{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_exists(pk)"}}]' \
  "$TABLE" "$PROBE_OBS" "$TABLE" "$(item "TODO#$RUN#ingest" "$INSTANCE")")
# The rebuild runner's claim of a target table (backend/src/rebuild/claim.ts): the run's record and
# the table's owner item, put in one transaction, here with a condition that contradicts itself: no
# item, whatever it holds, and no absence of one can meet it, whether or not a run owns the table. So
# it proves the grant and writes nothing. claim_tx TABLE CONTROL [PK]
NEVER='attribute_exists(pk) AND attribute_not_exists(pk)'
claim_tx() {
  jq -cn --arg never "$NEVER" --arg t "$1" --arg c "$2" --arg pk "${3:-REBUILD#OWNER}" --argjson run "$(item "REBUILD#$RUN" CLAIM)" \
    '{ConditionExpression: $never} as $never
     | [{Put: ({TableName: $c, Item: $run} + $never)}, {Put: ({TableName: $t, Item: {pk: {S: $pk}, sk: {S: "RUN"}}} + $never)}]'
}
OWNER_KEY=$(key "REBUILD#OWNER" RUN)
# refused_by_condition COMMAND...: 0 when the write got past IAM and was refused by its condition
# alone: a ConditionalCheckFailedException, or a cancelled transaction whose reasons are all
# ConditionalCheckFailed or None, with at least one ConditionalCheckFailed. Otherwise 1, printing
# the answer so wait_until can name it; a write that succeeded is a failure too (its condition
# held, so something was written).
refused_by_condition() {
  local out reasons
  if out=$("$@" 2>&1); then
    echo "the write succeeded (its condition held)"
    return 1
  fi
  if [[ "$out" != *AccessDenied* ]]; then
    [[ "$out" == *"(ConditionalCheckFailedException)"* ]] && return 0
    if [[ "$out" == *"(TransactionCanceledException)"* ]]; then
      reasons=$(grep -oE 'reasons \[[^]]*\]' <<<"$out" | head -1)
      reasons=${reasons#reasons [}
      reasons=${reasons%]}
      if [[ "$reasons" == *ConditionalCheckFailed* &&
        -z "$(tr ',' '\n' <<<"$reasons" | tr -d ' ' | grep -vxE 'ConditionalCheckFailed|None')" ]]; then
        return 0
      fi
    fi
  fi
  echo "$out"
  return 1
}
# result NAME ok|failed [DETAIL]: record a check that is not a single allowed/denied command.
result() {
  skipped "$1" && return 0
  if [[ $2 == ok ]]; then
    PASS=$((PASS + 1))
    printf 'ok   %-62s ok\n' "$1"
  else
    FAIL=$((FAIL + 1))
    printf 'FAIL %-62s %s\n' "$1" "${3:-failed}"
  fi
}
# exists KEY: whether an observations-table item exists, read with the caller's own credentials.
exists() {
  aws dynamodb get-item --region "$REGION" --table-name "$TABLE" --consistent-read --key "$1" \
    --output json 2>/dev/null | jq -e '.Item' >/dev/null
}
# absent KEY: 0 only when one strongly consistent read succeeds and finds no item, so a failed
# read is never taken for "absent" (a missing item is a successful read with no output).
absent() {
  local out
  out=$(aws dynamodb get-item --region "$REGION" --table-name "$TABLE" --consistent-read --key "$1" \
    --output json 2>/dev/null) || return 1
  [[ -z "$out" ]] || jq -e 'has("Item") | not' <<<"$out" >/dev/null 2>&1
}
if wait_until refused_by_condition transact "$INGEST_TX"; then
  result "ingest: observation and to-do pass IAM in one transaction" ok
else
  result "ingest: observation and to-do pass IAM in one transaction" failed \
    "not refused by its condition alone: $(refused_by_condition transact "$INGEST_TX" | head -c 200)"
fi
# Nothing reached the table, so no to-do insert reaches the processing worker's stream. A failed
# read is not taken for an absent item.
if absent "$INGEST_OBS_KEY" && absent "$INGEST_TODO_KEY"; then
  result "ingest: that transaction wrote nothing (no to-do reaches the stream)" ok
else
  result "ingest: that transaction wrote nothing (no to-do reaches the stream)" failed \
    "an item is there, or it could not be read"
fi
# The observation the probes below need, seeded with your credentials; its to-do never is.
seed "$PROBE_OBS"
probe "ingest: standalone observation put" denied \
  as_role dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$(item "SRC#$RUN" "OBS#standalone")"
probe "ingest: transaction writing outside SRC#/TODO# (DECAUTO#)" denied \
  transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}}]' "$TABLE" "$(item "DECAUTO#$RUN" probe)")"
probe "ingest: transaction asking for the old item on a failed condition" denied \
  transact "$(printf '[{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_not_exists(pk)","ReturnValuesOnConditionCheckFailure":"ALL_OLD"}}]' \
    "$TABLE" "$(item "SRC#$RUN" "OBS#ingest")")"
probe "ingest: batch receipt" allowed \
  as_role dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$(item "BATCH#$RUN" ingest)"
probe "ingest: update of an observation" denied \
  update --key "$INGEST_OBS_KEY" --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
probe "ingest: delete of an observation" denied \
  as_role dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$INGEST_OBS_KEY"
probe "ingest: delete of a to-do" denied \
  as_role dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$INGEST_TODO_KEY"
probe "ingest: read of an observation" allowed get --table-name "$TABLE" --key "$INGEST_OBS_KEY"
# IAM cannot require a condition expression, so a transaction may overwrite an observation with an
# unconditional Put. The code always conditions it; reported so the gap stays visible (INV-D1).
probe "known gap: an unconditional transactional Put over an observation" allowed \
  transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}}]' "$TABLE" "$PROBE_OBS")"
probe "ingest: read of a to-do" denied get --table-name "$TABLE" --key "$INGEST_TODO_KEY"

# ---- The admin role: no writes to pipeline bookkeeping (ADR-0017 section 11).
use_policies "$ADMIN_ROLE" admin
admin_put() { as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" --item "$1"; }
wait_until admin_put "$(item "IAMPROBE#$RUN" probe)"
probe "admin: an ordinary control-table write" allowed admin_put "$(item "IAMPROBE#$RUN" probe)"
probe "admin: write to MERGEENGINE" denied admin_put "$(item MERGEENGINE "PROBE-$RUN")"
probe "admin: write to SWEEP#" denied admin_put "$(item "SWEEP#$RUN" probe)"
probe "admin: write to REBUILD#" denied admin_put "$(item "REBUILD#$RUN" probe)"
probe "admin: a transaction mixing an allowed key with SWEEP#" denied \
  transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}},{"Put":{"TableName":"%s","Item":%s}}]' \
    "$CONTROL" "$(item "IAMPROBE#$RUN" probe)" "$CONTROL" "$(item "SWEEP#$RUN" probe)")"

# ---- The resolver roles (ADR-0017 section 11): the stream consumer ("worker") and the to-do sweep
# hold the same grants, from one place in the processing stack; each adds only its own. WHO names
# the role in the probe names; TAG keeps its write-once S3 keys apart from the other's.
resolver_probes() { # resolver_probes WHO TAG
  local who=$1 tag=$2
  DECISION_TX=$(printf '[{"Put":{"TableName":"%s","Item":%s}},{"Delete":{"TableName":"%s","Key":%s}}]' \
    "$TABLE" "$(item "DECAUTO#$RUN#probe" "$INSTANCE")" "$TABLE" "$(key "TODO#$RUN#probe" "$INSTANCE")")
  if wait_until transact "$DECISION_TX"; then
    result "$who: decision put and to-do delete in one transaction" ok
  else
    result "$who: decision put and to-do delete in one transaction" failed "not permitted"
  fi
  probe "$who: standalone decision put" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$(item "DECAUTO#$RUN#probe" x)"
  probe "$who: standalone decision delete" denied \
    as_role dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$WORKER_DEC_KEY"
  probe "$who: standalone to-do delete" denied \
    as_role dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$(key "TODO#$RUN#probe" "$INSTANCE")"
  probe "$who: transactional write to an observation (SRC#)" denied put_tx "$TABLE" "$(item "SRC#$RUN" "OBS#worker")"
  probe "$who: update of an observation (SRC#)" denied \
    update --key "$OBS_KEY" --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
  probe "$who: a steward decision (DECSTEWARD#)" denied put_tx "$TABLE" "$(item "DECSTEWARD#$RUN" probe)"
  probe "$who: decision housekeeping update" allowed \
    update --key "$WORKER_DEC_KEY" --update-expression 'SET archivedAt = :n, #t = :e REMOVE archivePending' \
    --expression-attribute-names '{"#t":"ttl"}' --expression-attribute-values '{":n":{"S":"x"},":e":{"N":"1"}}'
  probe "$who: housekeeping update touching the decision payload" denied \
    update --key "$WORKER_DEC_KEY" --update-expression 'SET decision = :d' --expression-attribute-values '{":d":{"M":{}}}'
  probe "$who: a transaction asking for the old item" denied \
    transact "$(printf '[{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_not_exists(pk)","ReturnValuesOnConditionCheckFailure":"ALL_OLD"}}]' \
      "$TABLE" "$(item "DECAUTO#$RUN#probe" "$INSTANCE")")"
  # A failed condition check must not hand back the item it checked.
  probe "$who: a condition check asking for the old item" denied \
    transact "$(printf '[{"ConditionCheck":{"TableName":"%s","Key":%s,"ConditionExpression":"attribute_not_exists(pk)","ReturnValuesOnConditionCheckFailure":"ALL_OLD"}}]' \
      "$TABLE" "$WORKER_DEC_KEY")"
  if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
    live_probe "$who: transactional head put" put_tx "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
    probe "$who: standalone head put" denied \
      as_role dynamodb put-item --region "$REGION" --table-name "$INVENTORY" --item "$(item "ASSET#IAMPROBE-$RUN" STANDALONE)"
    probe "$who: a manual value (MANUAL#)" denied put_tx "$INVENTORY" "$(item "MANUAL#IAMPROBE-$RUN" probe)"
    for p in "ID#IAMPROBE-$RUN CLAIM" "TYPE#IAMPROBE-$RUN ASSET#probe" "PENDING#IAMPROBE-$RUN 000000000001" \
      "IDX#IAMPROBE-$RUN ASSET#probe" "CHANGE#IAMPROBE-$RUN 000000000001#0"; do
      read -r ppk psk <<<"$p"
      live_probe "$who: transactional ${ppk%%#*}# put" put_tx "$INVENTORY" "$(item "$ppk" "$psk")"
      probe "$who: standalone ${ppk%%#*}# put" denied \
        as_role dynamodb put-item --region "$REGION" --table-name "$INVENTORY" --item "$(item "$ppk" STANDALONE)"
    done
    # The merge replaces field-index entries: a delete, also only inside a transaction.
    probe "$who: transactional IDX# delete" allowed \
      transact "$(printf '[{"Delete":{"TableName":"%s","Key":%s}}]' "$INVENTORY" "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")")"
    probe "$who: standalone IDX# delete" denied \
      as_role dynamodb delete-item --region "$REGION" --table-name "$INVENTORY" --key "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")"
    # The change log is only ever appended (INV-D8): no delete or update, even in a transaction.
    probe "$who: transactional CHANGE# delete" denied \
      transact "$(printf '[{"Delete":{"TableName":"%s","Key":%s}}]' "$INVENTORY" "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")")"
    probe "$who: transactional CHANGE# update" denied \
      transact "$(printf '[{"Update":{"TableName":"%s","Key":%s,"UpdateExpression":"SET note = :n","ExpressionAttributeValues":{":n":{"S":"x"}}}}]' \
        "$INVENTORY" "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")")"
    # The projection sweep's index is its own (ADR-0017 section 12).
    probe "$who: a projection shard (Q00) of the byProjectPending index" denied \
      index_query byProjectPending projectPendingShard Q00
  fi
  live_probe "$who: transactional review put" put_tx "$CONTROL" "$(item "REVIEW#IAMPROBE-$RUN" probe)"
  probe "$who: standalone review put" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" --item "$(item "REVIEW#IAMPROBE-$RUN" standalone)"
  probe "$who: a sweep checkpoint (SWEEP#)" denied put_tx "$CONTROL" "$(item "SWEEP#$RUN" worker)"
  checkpoint_denials "$who" "SWEEP#process-archive" "SWEEP#process-project"
  probe "$who: decision archive write with If-None-Match" allowed put --key "decisions/auto/$RUN/$tag.json" --if-none-match '*'
  probe "$who: decision archive write without If-None-Match" denied put --key "decisions/auto/$RUN/$tag-2.json"
  probe "$who: S3 write outside decisions/auto/" denied put --key "observations/$RUN/$tag.json" --if-none-match '*'
  probe "$who: listing the evidence bucket" denied \
    as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --max-items 1
  # Occurrence archives, read-only (ADR-0018 section 6): listing observations/ makes a missing
  # archive answer 404, so an occurrence no longer hot is told apart from a refused read.
  probe "$who: listing observations/" allowed \
    as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix observations/ --max-items 1
  probe "$who: listing decisions/auto/" denied \
    as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix decisions/auto/ --max-items 1
  probe "$who: S3 read of a missing occurrence archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "observations/$RUN/missing.json" "$TMP/out"
  probe "$who: S3 read outside observations/ and decisions/auto/" denied \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "raw/$RUN/missing.json" "$TMP/out"
}
if [[ -n "$WORKER_ROLE" ]]; then
  use_policies "$WORKER_ROLE" worker
  resolver_probes worker worker
  # Only the to-do sweep queries the to-do shards and keeps the to-do checkpoint; only the
  # decision-archive sweep queries the decision shards.
  probe "worker: query of a to-do shard (T00) of the pending index" denied query_shard T00
  probe "worker: query of a decision shard (D00) of the pending index" denied query_shard D00
  probe "worker: the to-do sweep's checkpoint (SWEEP#process-todo)" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" --item "$(item "SWEEP#process-todo" "IAMPROBE-$RUN-worker")"
else
  echo "verify-archiver-iam: processing stack not deployed; worker probes skipped"
fi

# ---- The to-do sweep (ADR-0017 section 12): the worker's grants, the T shards and its checkpoint.
if [[ -n "$TODOSWEEP_ROLE" ]]; then
  use_policies "$TODOSWEEP_ROLE" todosweep
  resolver_probes "to-do sweep" todosweep
  sweep_put() { as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" --item "$1"; }
  probe "to-do sweep: a to-do shard (T00) of the pending index" allowed query_shard T00
  probe "to-do sweep: an observation shard (P00) of the pending index" denied query_shard P00
  probe "to-do sweep: a decision shard (D00) of the pending index" denied query_shard D00
  probe "to-do sweep: its own checkpoint (SWEEP#process-todo)" allowed \
    sweep_put "$(item "SWEEP#process-todo" "IAMPROBE-$RUN")"
  probe "to-do sweep: read of its own checkpoint" allowed \
    get --table-name "$CONTROL" --key "$(key "SWEEP#process-todo" "IAMPROBE-$RUN")"
  probe "to-do sweep: the re-merge pass's checkpoint" denied \
    sweep_put "$(item "SWEEP#process-remerge" "IAMPROBE-$RUN-todo")"
  probe "to-do sweep: the archiver's checkpoint (SWEEP#archive)" denied \
    sweep_put "$(item "SWEEP#archive" "IAMPROBE-$RUN")"
  if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
    probe "to-do sweep: a query of the byHead index" denied \
      as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --index-name byHead \
      --key-condition-expression 'headShard = :v' --expression-attribute-values '{":v":{"S":"H00"}}' --max-items 1
  fi
  stream_probe "to-do sweep"
else
  echo "verify-archiver-iam: to-do sweep not deployed; its probes skipped"
fi

# ---- The decision-archive sweep (ADR-0017 sections 10 to 12): the D shards, decision reads, the
# housekeeping update, write-once decision archives and their reads, and its own checkpoint.
if [[ -n "$DECARCHIVE_ROLE" ]]; then
  use_policies "$DECARCHIVE_ROLE" decisionarchive
  # A decision item to read and mark, seeded with your credentials. It carries no archivePending,
  # so it is in no shard and the deployed sweep never sees it; the stream consumers ignore DECAUTO#.
  seed "$(item "DECAUTO#$RUN#archive" "$INSTANCE")"
  # dec_housekeeping KEY [OPTION...]: the sweep's one standalone write, on an existing item only.
  dec_housekeeping() {
    update --key "$1" --update-expression 'SET archivedAt = :n, #t = :e REMOVE archivePending' \
      --condition-expression 'attribute_exists(pk)' --expression-attribute-names '{"#t":"ttl"}' \
      --expression-attribute-values '{":n":{"S":"2026-01-01T00:00:00.000Z"},":e":{"N":"1830000000"}}' "${@:2}"
  }
  DA_S3="decisions/auto/$RUN/decisionarchive.json"
  wait_until query_shard D00
  probe "decision archive: a decision shard (D00) of the pending index" allowed query_shard D00
  probe "decision archive: an observation shard (P00) of the pending index" denied query_shard P00
  probe "decision archive: a to-do shard (T00) of the pending index" denied query_shard T00
  probe "decision archive: read of a decision (DECAUTO#)" allowed get --table-name "$TABLE" --key "$DECARCHIVE_DEC_KEY"
  probe "decision archive: the decision housekeeping update" allowed dec_housekeeping "$DECARCHIVE_DEC_KEY"
  probe "decision archive: the housekeeping update asking for values back" denied \
    dec_housekeeping "$DECARCHIVE_DEC_KEY" --return-values ALL_OLD
  probe "decision archive: an update touching the decision payload" denied \
    update --key "$DECARCHIVE_DEC_KEY" --update-expression 'SET decision = :d' --expression-attribute-values '{":d":{"M":{}}}'
  probe "decision archive: the housekeeping update on an observation (SRC#)" denied dec_housekeeping "$OBS_KEY"
  probe "decision archive: read of an observation (SRC#)" denied get --table-name "$TABLE" --key "$OBS_KEY"
  probe "decision archive: read of a to-do (TODO#)" denied get --table-name "$TABLE" --key "$INGEST_TODO_KEY"
  probe "decision archive: standalone decision put" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$TABLE" --item "$(item "DECAUTO#$RUN#archive" standalone)"
  probe "decision archive: transactional decision put" denied put_tx "$TABLE" "$(item "DECAUTO#$RUN#archive" standalone)"
  probe "decision archive: decision delete" denied \
    as_role dynamodb delete-item --region "$REGION" --table-name "$TABLE" --key "$DECARCHIVE_DEC_KEY"
  if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
    probe "decision archive: read of an inventory item (ASSET#)" denied get --table-name "$INVENTORY" --key "$WORKER_HEAD_KEY"
    probe "decision archive: transactional inventory write" denied put_tx "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
    probe "decision archive: a head shard (H00) of the byHead index" denied index_query byHead headShard H00
    probe "decision archive: a projection shard (Q00) of the byProjectPending index" denied \
      index_query byProjectPending projectPendingShard Q00
  fi
  probe "decision archive: its own checkpoint (SWEEP#process-archive)" allowed \
    as_role dynamodb put-item --region "$REGION" --table-name "$CONTROL" --item "$(item "SWEEP#process-archive" "IAMPROBE-$RUN")"
  probe "decision archive: read of its own checkpoint" allowed \
    get --table-name "$CONTROL" --key "$(key "SWEEP#process-archive" "IAMPROBE-$RUN")"
  probe "decision archive: read of the active schema" denied \
    get --table-name "$CONTROL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
  checkpoint_denials "decision archive" "SWEEP#archive" "SWEEP#process-todo" "SWEEP#process-remerge" "SWEEP#process-project"
  probe "decision archive: decision archive write with If-None-Match" allowed put --key "$DA_S3" --if-none-match '*'
  probe "decision archive: second write-once of the same key" PreconditionFailed put --key "$DA_S3" --if-none-match '*'
  probe "decision archive: S3 read of the decision archive" allowed \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$DA_S3" "$TMP/out"
  probe "decision archive: decision archive write without If-None-Match" denied \
    put --key "decisions/auto/$RUN/decisionarchive-2.json"
  probe "decision archive: S3 write outside decisions/auto/" denied \
    put --key "observations/$RUN/decisionarchive.json" --if-none-match '*'
  # The archiver's probe wrote S3_KEY above, so a refusal here is not a missing object's 403.
  probe "decision archive: S3 read of an occurrence archive" denied \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$S3_KEY" "$TMP/out"
  probe "decision archive: listing decisions/auto/" denied \
    as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix decisions/auto/ --max-items 1
  stream_probe "decision archive"
else
  echo "verify-archiver-iam: decision-archive sweep not deployed; its probes skipped"
fi

# ---- The projection roles (ADR-0017 sections 7, 11 and 12): the re-merge pass and the projection
# sweep hold the same grants, from one place in the processing stack; each adds only its own index
# shards and checkpoint. WHO names the role in the probe names; TAG keeps the keys a wrongly
# allowed write would leave apart from the other's; OWN is its checkpoint partition.
tx_delete() { transact "$(printf '[{"Delete":{"TableName":"%s","Key":%s}}]' "$1" "$2")"; }
standalone() { as_role dynamodb put-item --region "$REGION" --table-name "$1" --item "$2"; }
projection_probes() { # projection_probes WHO TAG OWN
  local who=$1 tag=$2 own=$3 c others=()
  probe "$who: another index (byFreshness)" denied index_query byFreshness freshnessStatus fresh
  for c in P00 T00 D00; do
    probe "$who: a shard ($c) of the observations' pending index" denied query_shard "$c"
  done
  live_probe "$who: transactional head put" put_tx "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
  probe "$who: standalone head put" denied standalone "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" STANDALONE)"
  live_probe "$who: transactional IDX# put" put_tx "$INVENTORY" "$(item "IDX#IAMPROBE-$RUN" "ASSET#probe")"
  probe "$who: transactional IDX# delete" allowed tx_delete "$INVENTORY" "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")"
  live_probe "$who: transactional CHANGE# put" put_tx "$INVENTORY" "$(item "CHANGE#IAMPROBE-$RUN" "000000000001#0")"
  probe "$who: standalone CHANGE# put" denied standalone "$INVENTORY" "$(item "CHANGE#IAMPROBE-$RUN" STANDALONE)"
  probe "$who: transactional CHANGE# delete" denied tx_delete "$INVENTORY" "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")"
  probe "$who: transactional pending-marker delete" allowed \
    tx_delete "$INVENTORY" "$(key "PENDING#IAMPROBE-$RUN" 000000000001)"
  probe "$who: a pending-marker put" denied put_tx "$INVENTORY" "$(item "PENDING#IAMPROBE-$RUN" 000000000001)"
  probe "$who: a claim (ID#)" denied put_tx "$INVENTORY" "$(item "ID#IAMPROBE-$RUN" CLAIM)"
  probe "$who: a type listing (TYPE#)" denied put_tx "$INVENTORY" "$(item "TYPE#IAMPROBE-$RUN" "ASSET#probe")"
  probe "$who: a manual value (MANUAL#)" denied put_tx "$INVENTORY" "$(item "MANUAL#IAMPROBE-$RUN" probe)"
  probe "$who: read of a claim (ID#)" denied get --table-name "$INVENTORY" --key "$(key "ID#IAMPROBE-$RUN" CLAIM)"
  probe "$who: read of an observation" allowed get --table-name "$TABLE" --key "$OBS_KEY"
  probe "$who: read of a decision" allowed get --table-name "$TABLE" --key "$WORKER_DEC_KEY"
  probe "$who: read of an assignment (OBS# partition)" denied get --table-name "$TABLE" --key "$ASSIGN_KEY"
  probe "$who: any write to the observations table" denied \
    put_tx "$TABLE" "$(item "DECAUTO#$RUN#$tag" "$INSTANCE")"
  probe "$who: its own checkpoint ($own)" allowed standalone "$CONTROL" "$(item "$own" "IAMPROBE-$RUN")"
  probe "$who: read of its own checkpoint" allowed get --table-name "$CONTROL" --key "$(key "$own" "IAMPROBE-$RUN")"
  probe "$who: another sweep's checkpoint" denied standalone "$CONTROL" "$(item "SWEEP#$RUN" "$tag")"
  for c in "${SWEEP_CHECKPOINTS[@]}"; do [[ "$c" != "$own" ]] && others+=("$c"); done
  checkpoint_denials "$who" "${others[@]}"
  probe "$who: a review put" denied put_tx "$CONTROL" "$(item "REVIEW#IAMPROBE-$RUN" "$tag")"
  probe "$who: read of the active schema" allowed \
    get --table-name "$CONTROL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
  probe "$who: a schema write" denied standalone "$CONTROL" "$(item SCHEMA "PROBE-$RUN")"
  probe "$who: S3 read of a missing decision archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "decisions/auto/$RUN/missing.json" "$TMP/out"
  probe "$who: S3 read of a missing occurrence archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "observations/$RUN/missing.json" "$TMP/out"
  probe "$who: S3 write" denied put --key "decisions/auto/$RUN/$tag.json" --if-none-match '*'
  probe "$who: listing raw/" denied \
    as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --prefix raw/ --max-items 1
  stream_probe "$who"
}

# ---- The re-merge pass (ADR-0017 section 7): fold and merge, the byHead index, its checkpoint.
if [[ -n "$REMERGE_ROLE" && -n "$INVENTORY" && "$INVENTORY" != None ]]; then
  use_policies "$REMERGE_ROLE" remerge
  wait_until index_query byHead headShard H00
  probe "remerge: a head shard of the byHead index" allowed index_query byHead headShard H00
  probe "remerge: a projection shard (Q00) of the byProjectPending index" denied \
    index_query byProjectPending projectPendingShard Q00
  projection_probes remerge remerge "SWEEP#process-remerge"
else
  echo "verify-archiver-iam: re-merge pass not deployed; its probes skipped"
fi

# ---- The projection sweep (ADR-0017 section 12): the re-merge pass's grants, with the
# byProjectPending index's Q shards and its own checkpoint in place of byHead and the re-merge's.
if [[ -n "$PROJSWEEP_ROLE" && -n "$INVENTORY" && "$INVENTORY" != None ]]; then
  use_policies "$PROJSWEEP_ROLE" projectionsweep
  wait_until index_query byProjectPending projectPendingShard Q00
  probe "projection sweep: a projection shard (Q00) of the byProjectPending index" allowed \
    index_query byProjectPending projectPendingShard Q00
  probe "projection sweep: a head shard (H00) of the byHead index" denied index_query byHead headShard H00
  projection_probes "projection sweep" projection "SWEEP#process-project"
else
  echo "verify-archiver-iam: projection sweep not deployed; its probes skipped"
fi

# Reads as the role being probed, for the read and export roles below.
batch() { # batch KEY [projection]: one BatchGetItem as the role being probed
  local req
  if [[ -n "${2:-}" ]]; then
    req=$(jq -cn --arg t "$INVENTORY" --argjson k "$1" --arg p "$2" '{($t): {Keys: [$k], ProjectionExpression: $p}}')
  else
    req=$(jq -cn --arg t "$INVENTORY" --argjson k "$1" '{($t): {Keys: [$k]}}')
  fi
  as_role dynamodb batch-get-item --region "$REGION" --request-items "$req"
}
rget() { # rget TABLE KEY [projection]: one GetItem as the role being probed
  local args=(dynamodb get-item --region "$REGION" --table-name "$1" --key "$2")
  [[ -n "${3:-}" ]] && args+=(--projection-expression "$3")
  # status is a reserved word; name it only when the projection uses it (unused names are refused).
  [[ "${3:-}" == *'#s'* ]] && args+=(--expression-attribute-names '{"#s":"status"}')
  as_role "${args[@]}"
}

# A change-log item's attributes by placeholder, as the read function asks for them (several are
# reserved words): the read role may query them, the export role may not.
CHANGE_ATTRS="" CHANGE_NAMES="" ci=0
for ca in pk sk assetId mergeGen part parts kind at runId assetType created blocked curationState \
  sources artifacts rules fields truncated changedFields changedFieldsOmitted; do
  CHANGE_ATTRS+="${CHANGE_ATTRS:+, }#a$ci" CHANGE_NAMES+="${CHANGE_NAMES:+,}\"#a$ci\":\"$ca\"" ci=$((ci + 1))
done
CHANGE_NAMES="{$CHANGE_NAMES}"

# ---- The read role: current records' own attributes and type listings only.
if [[ -n "$READ_ROLE" && -n "$INVENTORY" && "$INVENTORY" != None ]]; then
  use_policies "$READ_ROLE" read
  CUR_KEY=$(key "ASSET#IAMPROBE-$RUN" CURRENT)
  VIEW_KEY=$(key "ASSET#IAMPROBE-$RUN" "SRC#x#VALUES")
  wait_until batch "$CUR_KEY" 'pk, sk, assetId, attributes'
  probe "read: a current record's own attributes" allowed batch "$CUR_KEY" 'pk, sk, assetId, attributes'
  probe "read: a request without a projection (everything)" denied batch "$CUR_KEY"
  probe "read: a source view's unmasked values" denied batch "$VIEW_KEY" 'pk, sk, origins'
  probe "read: a type listing's asset ids" allowed \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"TYPE#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, assetId'
  # Search: a field-index partition's keys and asset ids, never anything else in it.
  probe "read: a field-index partition's keys" allowed \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"IDX#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, assetId'
  probe "read: a field-index partition without a projection (everything)" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"IDX#IAMPROBE-$RUN\"}}"
  probe "read: a field-index partition with another attribute" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"IDX#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, assetId, attributes'
  probe "read: a field-index entry by key" denied \
    as_role dynamodb get-item --region "$REGION" --table-name "$INVENTORY" \
    --key "$(key "IDX#IAMPROBE-$RUN" "ASSET#probe")" --projection-expression 'pk, sk, assetId'
  # History: one asset's change-log partition, only with a projection of its own attributes.
  probe "read: a change-log partition, projected" allowed \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"CHANGE#IAMPROBE-$RUN\"}}" \
    --projection-expression "$CHANGE_ATTRS" --expression-attribute-names "$CHANGE_NAMES"
  probe "read: a change-log partition without a projection (everything)" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"CHANGE#IAMPROBE-$RUN\"}}"
  probe "read: a change-log partition with another attribute" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"CHANGE#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, origins'
  probe "read: a query of an asset's items" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"ASSET#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk'
  probe "read: a single-item read" denied \
    as_role dynamodb get-item --region "$REGION" --table-name "$INVENTORY" --key "$CUR_KEY" --projection-expression 'pk'
  probe "read: any write" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$INVENTORY" --item "$(item "ASSET#IAMPROBE-$RUN" STANDALONE)"
  # The review queue: a review item by key, the byStatus index's open partition, and a report at
  # its observation key, each only with a projection of its own attributes. Reads of missing keys
  # still prove the grant.
  REVIEW_KEY=$(key "REVIEW#IAMPROBE-$RUN" probe)
  probe "read: a review item's own attributes" allowed \
    rget "$CONTROL" "$REVIEW_KEY" 'pk, sk, reviewId, #s, occurrence, parked'
  probe "read: a review item without a projection (everything)" denied rget "$CONTROL" "$REVIEW_KEY"
  probe "read: a review item's attribute outside the list" denied \
    rget "$CONTROL" "$REVIEW_KEY" 'pk, decidedBy, #s'
  probe "read: a source record in the control table" denied \
    rget "$CONTROL" "$(key "SOURCE#$RUN" META)" 'pk, sk'
  # The queue: the byStatus index's open partition only, projected. On an index the leading key
  # is the index's partition key, so enabled and disabled (sources and collectors) are refused.
  iquery() { # iquery STATUS [projection [filter [START-KEY]]]: one byStatus query as the read role
    local args=(dynamodb query --region "$REGION" --table-name "$CONTROL" --index-name byStatus
      --key-condition-expression '#s = :v' --expression-attribute-names '{"#s":"status"}'
      --expression-attribute-values "{\":v\":{\"S\":\"$1\"}}")
    [[ -n "${2:-}" ]] && args+=(--projection-expression "$2")
    [[ -n "${3:-}" ]] && args+=(--filter-expression "$3")
    # A start key turns off the CLI's own paging, which then refuses --max-items.
    if [[ -n "${4:-}" ]]; then args+=(--exclusive-start-key "$4"); else args+=(--max-items 1); fi
    as_role "${args[@]}"
  }
  probe "read: the open review queue" allowed \
    iquery open 'pk, sk, #s, updatedAt, parked'
  probe "read: the open queue without a projection (everything)" denied iquery open
  # Page 2: the start key carries the table's pk too, and must not be read as the leading key.
  probe "read: the open review queue, continuing from a cursor" allowed \
    iquery open 'pk, sk, #s, updatedAt' '' \
    "{\"status\":{\"S\":\"open\"},\"updatedAt\":{\"S\":\"2026-01-01T00:00:00.000Z\"},\"pk\":{\"S\":\"REVIEW#IAMPROBE-$RUN\"},\"sk\":{\"S\":\"p\"}}"
  # A filter's attributes count as accessed, so a filter on an attribute outside the list is refused.
  probe "read: the open queue filtered on an unlisted attribute" denied \
    iquery open 'pk, sk, #s, updatedAt' 'attribute_exists(decidedBy)'
  probe "read: the enabled partition (sources and collectors)" denied \
    iquery enabled 'pk, sk, #s, updatedAt'
  probe "read: a month of review items by the table's key" denied \
    as_role dynamodb query --region "$REGION" --table-name "$CONTROL" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"REVIEW#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk'
  probe "read: a report's own attributes" allowed \
    rget "$TABLE" "$OBS_KEY" 'pk, sk, instance, receivedAt, observation'
  probe "read: a report without a projection (everything)" denied rget "$TABLE" "$OBS_KEY"
  probe "read: a report's archive housekeeping" denied rget "$TABLE" "$OBS_KEY" 'pk, archivedAt'
  probe "read: a query of a source's reports" denied \
    as_role dynamodb query --region "$REGION" --table-name "$TABLE" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"SRC#$RUN\"}}" --projection-expression 'pk, sk'
  probe "read: an assignment (OBS# partition)" denied rget "$TABLE" "$ASSIGN_KEY" 'pk, sk'
  probe "read: a to-do" denied rget "$TABLE" "$INGEST_TODO_KEY" 'pk, sk'
  probe "read: a decision" denied rget "$TABLE" "$WORKER_DEC_KEY" 'pk, sk'
  probe "read: a batch receipt" denied rget "$TABLE" "$BATCH_KEY" 'pk, sk'
else
  echo "verify-archiver-iam: read role not found; read probes skipped"
fi

# ---- The export role (CSV export): the read role's inventory grants and nothing else, so never a
# review item, a report or the queue, and no writes.
if [[ -n "$EXPORT_ROLE" && -n "$INVENTORY" && "$INVENTORY" != None ]]; then
  use_policies "$EXPORT_ROLE" export
  CUR_KEY=$(key "ASSET#IAMPROBE-$RUN" CURRENT)
  wait_until batch "$CUR_KEY" 'pk, sk, assetId, attributes'
  probe "export: a current record's own attributes" allowed batch "$CUR_KEY" 'pk, sk, assetId, attributes'
  probe "export: a request without a projection (everything)" denied batch "$CUR_KEY"
  probe "export: a source view's unmasked values" denied \
    batch "$(key "ASSET#IAMPROBE-$RUN" "SRC#x#VALUES")" 'pk, sk, origins'
  probe "export: a type listing's asset ids" allowed \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"TYPE#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, assetId'
  probe "export: a review item" denied \
    rget "$CONTROL" "$(key "REVIEW#IAMPROBE-$RUN" probe)" 'pk, sk, reviewId, occurrence, parked'
  probe "export: a report" denied rget "$TABLE" "$OBS_KEY" 'pk, sk, instance, receivedAt, observation'
  probe "export: a source record in the control table" denied \
    rget "$CONTROL" "$(key "SOURCE#$RUN" META)" 'pk, sk'
  # Search is the read role's alone.
  probe "export: a field-index partition" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"IDX#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk, assetId'
  # History is the read role's alone too.
  probe "export: a change-log partition" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"CHANGE#IAMPROBE-$RUN\"}}" \
    --projection-expression "$CHANGE_ATTRS" --expression-attribute-names "$CHANGE_NAMES"
  probe "export: a query of an asset's items" denied \
    as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --key-condition-expression 'pk = :p' \
    --expression-attribute-values "{\":p\":{\"S\":\"ASSET#IAMPROBE-$RUN\"}}" --projection-expression 'pk, sk'
  probe "export: a single-item read of the inventory" denied \
    as_role dynamodb get-item --region "$REGION" --table-name "$INVENTORY" --key "$CUR_KEY" --projection-expression 'pk'
  probe "export: the open review queue" denied \
    as_role dynamodb query --region "$REGION" --table-name "$CONTROL" --index-name byStatus \
    --key-condition-expression '#s = :v' --expression-attribute-names '{"#s":"status"}' \
    --expression-attribute-values '{":v":{"S":"open"}}' --projection-expression 'pk, sk, #s, updatedAt' --max-items 1
  probe "export: any write" denied \
    as_role dynamodb put-item --region "$REGION" --table-name "$INVENTORY" --item "$(item "ASSET#IAMPROBE-$RUN" STANDALONE)"
else
  echo "verify-archiver-iam: export role not found; export probes skipped"
fi

# ---- The evidence copy checker (ADR-0020): the replication configuration and occurrence archive
# headers, read only. The archiver's probe above wrote $S3_KEY.
if [[ -n "$COPY_CHECK_ROLE" ]]; then
  use_policies "$COPY_CHECK_ROLE" copycheck
  copy_list() { as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --max-items 1 "$@"; }
  wait_until as_role s3api get-bucket-replication --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT"
  probe "copy checker: read the replication configuration" allowed \
    as_role s3api get-bucket-replication --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT"
  probe "copy checker: list observations/" allowed copy_list --prefix "observations/$RUN/"
  probe "copy checker: an occurrence archive's headers" allowed \
    as_role s3api head-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$S3_KEY"
  probe "copy checker: list the whole bucket" denied copy_list
  probe "copy checker: list raw/" denied copy_list --prefix raw/
  probe "copy checker: read raw/" denied \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "raw/$RUN/missing.json" "$TMP/out"
  probe "copy checker: read decisions/" denied \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "decisions/auto/$RUN/missing.json" "$TMP/out"
  probe "copy checker: any write" denied put --key "observations/$RUN/checker.json" --if-none-match '*'
  probe "copy checker: a delete" denied \
    as_role s3api delete-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "$S3_KEY"
else
  echo "verify-archiver-iam: evidence copy checker not found; its probes skipped"
fi

# rebuild_trust: the runner's role trusts only Lambda for its function, and nothing else invokes it.
rebuild_trust() {
  local trust
  # Read with the caller's own credentials: nothing here waits on the previous role's policies.
  UNSETTLED=""
  trust=$(aws iam get-role --role-name "$REBUILD_ROLE" --query Role.AssumeRolePolicyDocument --output json)
  if jq -e --arg f ":function:$PREFIX-$ENVIRONMENT-rebuild" --arg a "$ACCOUNT" '
      (.Statement | length) == 1 and .Statement[0].Effect == "Allow"
      and .Statement[0].Principal == {Service: "lambda.amazonaws.com"}
      and .Statement[0].Condition.StringEquals["aws:SourceAccount"] == $a
      and (.Statement[0].Condition.ArnEquals["aws:SourceArn"] | endswith($f))' <<<"$trust" >/dev/null; then
    result "rebuild: its role trusts only Lambda acting for the rebuild function" ok
  else
    result "rebuild: its role trusts only Lambda acting for the rebuild function" failed "$(jq -c . <<<"$trust" | head -c 300)"
  fi
  probe "rebuild: your own credentials cannot assume its role" denied \
    aws sts assume-role --role-arn "arn:$PARTITION:iam::$ACCOUNT:role/$REBUILD_ROLE" --role-session-name "$RUN"
  probe "rebuild: the function has no resource policy (no other invoker)" ResourceNotFoundException \
    aws lambda get-policy --region "$REGION" --function-name "$REBUILD_FUNCTION"
}

# ---- The restore runner in its observations stage (ADR-0018 section 7): fresh generations only.
if [[ -n "$REBUILD_ROLE" && "$RESTORE_STAGE" == observations ]]; then
  [[ -n "$RESTORE_OBS" && "$RESTORE_OBS" != None && -n "$RESTORE_CTL" && "$RESTORE_CTL" != None ]] ||
    die "the processing stack names no fresh restore tables"
  [[ "$RESTORE_OBS" != "$TABLE" && "$RESTORE_CTL" != "$CONTROL" ]] ||
    die "the restore's fresh tables are the live ones"
  rebuild_trust
  use_policies "$REBUILD_ROLE" restore
  rput() { as_role dynamodb put-item --region "$REGION" --table-name "$1" --item "$2" "${@:3}"; }
  RESTORE_HOT=$(printf '{"pk":{"S":"SRC#%s"},"sk":{"S":"OBS#restore"},"archivedAt":{"S":"2026-01-01T00:00:00.000Z"},"note":{"S":"synthetic IAM probe"}}' "$RUN")
  wait_until rput "$RESTORE_OBS" "$RESTORE_HOT" --condition-expression 'attribute_not_exists(pk)'
  probe "restore: a put conditioned on absence finds the hot item" ConditionalCheckFailedException \
    rput "$RESTORE_OBS" "$RESTORE_HOT" --condition-expression 'attribute_not_exists(pk)'
  # Proven without writing (#101): a restore's switch reads the fresh table's stream from its
  # start, so a probe to-do here would reach the processing worker too.
  probe "restore: to-do put in the fresh observations table (refused by its condition alone)" \
    ConditionalCheckFailedException \
    rput "$RESTORE_OBS" "$(item "TODO#$RUN#restore" "$INSTANCE")" --condition-expression 'attribute_exists(pk)'
  probe "restore: decision item put in the fresh observations table" allowed \
    rput "$RESTORE_OBS" "$(item "DECAUTO#$RUN#restore" "$INSTANCE")" --condition-expression 'attribute_not_exists(pk)'
  probe "restore: read of a hot item in the fresh table" allowed get --table-name "$RESTORE_OBS" --key "$(key "SRC#$RUN" "OBS#restore")"
  probe "known gap: a put without a condition overwrites in the fresh table" allowed \
    rput "$RESTORE_OBS" "$(item "SRC#$RUN" "OBS#restore")"
  probe "restore: a put asking for the old item" denied \
    rput "$RESTORE_OBS" "$(item "SRC#$RUN" "OBS#old")" --return-values ALL_OLD
  probe "restore: an update in the fresh observations table" denied \
    as_role dynamodb update-item --region "$REGION" --table-name "$RESTORE_OBS" --key "$(key "SRC#$RUN" "OBS#restore")" \
    --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
  probe "restore: a delete in the fresh observations table" denied \
    as_role dynamodb delete-item --region "$REGION" --table-name "$RESTORE_OBS" --key "$(key "SRC#$RUN" "OBS#restore")"
  probe "restore: a batch receipt put (BATCH#)" denied rput "$RESTORE_OBS" "$(item "BATCH#$RUN" restore)"
  probe "restore: a hot item put inside a transaction" denied transact \
    "$(printf '[{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_not_exists(pk)"}}]' "$RESTORE_OBS" "$(item "SRC#$RUN" "OBS#txn")")"
  probe "restore: a scan of the fresh observations table" denied \
    as_role dynamodb scan --region "$REGION" --table-name "$RESTORE_OBS" --select SPECIFIC_ATTRIBUTES \
    --projection-expression 'pk, sk, instance, receivedAt, decision' --max-items 1
  probe "restore: a transactional review put in the fresh control table" allowed transact \
    "$(printf '[{"Put":{"TableName":"%s","Item":%s,"ConditionExpression":"attribute_not_exists(pk)"}}]' "$RESTORE_CTL" "$(item "REVIEW#IAMPROBE-$RUN" restore)")"
  probe "restore: a standalone review put" denied rput "$RESTORE_CTL" "$(item "REVIEW#IAMPROBE-$RUN" standalone)"
  probe "restore: its own checkpoint (REBUILD#) in the fresh control table" allowed \
    rput "$RESTORE_CTL" "$(item "REBUILD#$RUN" RUN)"
  probe "restore: read of the schema pointer in the fresh control table" allowed \
    get --table-name "$RESTORE_CTL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
  probe "restore: a schema write in the fresh control table" denied rput "$RESTORE_CTL" "$(item SCHEMA "PROBE-$RUN")"
  probe "restore: any write to the live observations table" denied rput "$TABLE" "$(item "SRC#$RUN" "OBS#restore")"
  probe "restore: any read of the live observations table" denied get --table-name "$TABLE" --key "$OBS_KEY"
  probe "restore: any write to the live control table" denied rput "$CONTROL" "$(item "REBUILD#$RUN" RUN)"
  probe "restore: any read of the live control table" denied \
    get --table-name "$CONTROL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
  if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
    probe "restore: any write to the live inventory table" denied rput "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
  fi
  if [[ -n "$REBUILD_TARGET" && "$REBUILD_TARGET" != None ]]; then
    probe "restore: any write to the target in this stage" denied rput "$REBUILD_TARGET" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
  fi
  # A run is created here unclaimed: the target is not this stage's to touch, its owner included.
  probe "restore: a new run's record, created in a transaction (refused by its condition alone)" allowed \
    refused_by_condition transact "$(claim_tx none "$RESTORE_CTL" | jq -c '.[:1]')"
  if [[ -n "$REBUILD_TARGET" && "$REBUILD_TARGET" != None ]]; then
    probe "restore: a claim of the target in this stage" denied transact "$(claim_tx "$REBUILD_TARGET" "$RESTORE_CTL")"
    probe "restore: the description of the target in this stage" denied \
      as_role dynamodb describe-table --region "$REGION" --table-name "$REBUILD_TARGET"
    probe "restore: a read of the target's owner in this stage" denied get --table-name "$REBUILD_TARGET" --key "$OWNER_KEY"
  fi
  list_() { as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --max-items 1 "$@"; }
  probe "restore: listing observations/" allowed list_ --prefix observations/
  probe "restore: listing raw/" denied list_ --prefix raw/
  probe "restore: S3 read of a missing occurrence archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "observations/$RUN/missing.json" "$TMP/out"
  probe "restore: S3 write" denied put --key "observations/$RUN/restore.json" --if-none-match '*'

# ---- The rebuild runner (ADR-0017 section 13), while rebuild.enabled has it deployed; also a
# restore's runner in its inventory stage.
elif [[ -n "$REBUILD_ROLE" && -n "$REBUILD_TARGET" && "$REBUILD_TARGET" != None ]]; then
  rebuild_trust
  use_policies "$REBUILD_ROLE" rebuild
  tput_() { as_role dynamodb put-item --region "$REGION" --table-name "$1" --item "$2" "${@:3}"; }
  wait_until tput_ "$REBUILD_TARGET" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
  probe "rebuild: standalone head put in the target" allowed tput_ "$REBUILD_TARGET" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
  probe "rebuild: standalone claim put in the target" allowed tput_ "$REBUILD_TARGET" "$(item "ID#IAMPROBE-$RUN" CLAIM)"
  probe "rebuild: type listing put in the target" allowed tput_ "$REBUILD_TARGET" "$(item "TYPE#IAMPROBE-$RUN" "ASSET#probe")"
  probe "rebuild: transactional field-index put in the target" allowed \
    transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}}]' "$REBUILD_TARGET" "$(item "IDX#IAMPROBE-$RUN" "ASSET#probe")")"
  probe "rebuild: standalone field-index put in the target" denied \
    tput_ "$REBUILD_TARGET" "$(item "IDX#IAMPROBE-$RUN" STANDALONE)"
  probe "rebuild: update of a target head" allowed \
    as_role dynamodb update-item --region "$REGION" --table-name "$REBUILD_TARGET" --key "$(key "ASSET#IAMPROBE-$RUN" HEAD)" \
    --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
  probe "rebuild: read of a target head" allowed get --table-name "$REBUILD_TARGET" --key "$(key "ASSET#IAMPROBE-$RUN" HEAD)"
  probe "rebuild: a write asking for the old item" denied \
    tput_ "$REBUILD_TARGET" "$(item "ASSET#IAMPROBE-$RUN" OLD)" --return-values ALL_OLD
  probe "rebuild: delete in the target" denied \
    as_role dynamodb delete-item --region "$REGION" --table-name "$REBUILD_TARGET" --key "$(key "ASSET#IAMPROBE-$RUN" HEAD)"
  probe "rebuild: a pending marker (PENDING#)" denied tput_ "$REBUILD_TARGET" "$(item "PENDING#IAMPROBE-$RUN" 000000000001)"
  probe "rebuild: a manual value (MANUAL#)" denied tput_ "$REBUILD_TARGET" "$(item "MANUAL#IAMPROBE-$RUN" probe)"
  # Belief history: copied into the target with standalone puts, the run's own entry in the publish.
  probe "rebuild: standalone change-log put in the target" allowed \
    tput_ "$REBUILD_TARGET" "$(item "CHANGE#IAMPROBE-$RUN" "000000000001#0")"
  probe "rebuild: transactional change-log put in the target" allowed \
    transact "$(printf '[{"Put":{"TableName":"%s","Item":%s}}]' "$REBUILD_TARGET" "$(item "CHANGE#IAMPROBE-$RUN" "000000000002#0")")"
  probe "rebuild: read back a change-log entry in the target" allowed \
    get --table-name "$REBUILD_TARGET" --key "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")"
  probe "rebuild: update of a change-log entry in the target" denied \
    as_role dynamodb update-item --region "$REGION" --table-name "$REBUILD_TARGET" --key "$(key "CHANGE#IAMPROBE-$RUN" "000000000001#0")" \
    --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
  # Whose table it is: created with the run's claim, read by every invocation, never written again.
  probe "rebuild: the claim of the target, with the run's record (refused by its conditions alone)" allowed \
    refused_by_condition transact "$(claim_tx "$REBUILD_TARGET" "$CONTROL")"
  probe "rebuild: read of the target's owner" allowed get --table-name "$REBUILD_TARGET" --key "$OWNER_KEY"
  probe "rebuild: a standalone put of the target's owner" denied \
    tput_ "$REBUILD_TARGET" "$(item "REBUILD#OWNER" RUN)" --condition-expression "$NEVER"
  probe "rebuild: an update of the target's owner" denied \
    as_role dynamodb update-item --region "$REGION" --table-name "$REBUILD_TARGET" --key "$OWNER_KEY" \
    --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}' \
    --condition-expression "$NEVER"
  # The table's id, by which a run knows it from one made again under the same name.
  probe "rebuild: the description of the target" allowed \
    as_role dynamodb describe-table --region "$REGION" --table-name "$REBUILD_TARGET"
  probe "rebuild: a claim under any other key" denied transact "$(claim_tx "$REBUILD_TARGET" "$CONTROL" "REBUILD#OWNER2")"
  if [[ -n "$INVENTORY" && "$INVENTORY" != None ]]; then
    probe "rebuild: a claim of the live inventory table" denied transact "$(claim_tx "$INVENTORY" "$CONTROL")"
    probe "rebuild: the description of the live inventory table" denied \
      as_role dynamodb describe-table --region "$REGION" --table-name "$INVENTORY"
    probe "rebuild: a read of the live inventory table's owner" denied get --table-name "$INVENTORY" --key "$OWNER_KEY"
    probe "rebuild: any write to the live inventory table" denied tput_ "$INVENTORY" "$(item "ASSET#IAMPROBE-$RUN" HEAD)"
    probe "rebuild: a write to the live change log" denied tput_ "$INVENTORY" "$(item "CHANGE#IAMPROBE-$RUN" STANDALONE)"
    probe "rebuild: an unprojected read of the live inventory table" denied get --table-name "$INVENTORY" --key "$WORKER_HEAD_KEY"
    probe "rebuild: a live source view's values" denied \
      get --table-name "$INVENTORY" --key "$(key "ASSET#IAMPROBE-$RUN" "SRC#x#VALUES")" --projection-expression 'pk, sk, origins'
    # A repair reads the live history and current records; a restore's inventory stage reads none.
    live_reads=allowed
    [[ "$RESTORE_STAGE" == inventory ]] && live_reads=denied
    probe "rebuild: the live change log" "$live_reads" \
      as_role dynamodb query --region "$REGION" --table-name "$INVENTORY" --consistent-read \
      --key-condition-expression 'pk = :p' --expression-attribute-values "{\":p\":{\"S\":\"CHANGE#IAMPROBE-$RUN\"}}"
    probe "rebuild: a live current record's own attributes" "$live_reads" \
      get --table-name "$INVENTORY" --key "$(key "ASSET#IAMPROBE-$RUN" CURRENT)" --projection-expression 'pk, sk, assetId, attributes'
  fi
  scan_() { as_role dynamodb scan --region "$REGION" --table-name "$TABLE" --consistent-read --max-items 1 "$@"; }
  probe "rebuild: observations scan projected to keys and decisions" allowed \
    scan_ --select SPECIFIC_ATTRIBUTES --projection-expression 'pk, sk, instance, receivedAt, decision'
  probe "rebuild: an unprojected observations scan" denied scan_
  probe "rebuild: a scan projecting observation bodies" denied \
    scan_ --select SPECIFIC_ATTRIBUTES --projection-expression 'pk, sk, observation'
  probe "rebuild: read of an observation" allowed get --table-name "$TABLE" --key "$OBS_KEY"
  probe "rebuild: read of a to-do" denied get --table-name "$TABLE" --key "$INGEST_TODO_KEY"
  probe "rebuild: any write to an observation" denied \
    update --key "$OBS_KEY" --update-expression 'SET note = :n' --expression-attribute-values '{":n":{"S":"x"}}'
  probe "rebuild: read of the active schema" allowed get --table-name "$CONTROL" --key '{"pk":{"S":"SCHEMA"},"sk":{"S":"ACTIVE"}}'
  probe "rebuild: its own checkpoint (REBUILD#)" allowed tput_ "$CONTROL" "$(item "REBUILD#$RUN" RUN)"
  probe "rebuild: a review write" denied tput_ "$CONTROL" "$(item "REVIEW#IAMPROBE-$RUN" rebuild)"
  probe "rebuild: a schema write" denied tput_ "$CONTROL" "$(item "SCHEMA" "PROBE-$RUN")"
  list_() { as_role s3api list-objects-v2 --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --max-items 1 "$@"; }
  probe "rebuild: listing decisions/auto/" allowed list_ --prefix decisions/auto/
  probe "rebuild: listing observations/" allowed list_ --prefix observations/
  probe "rebuild: listing raw/" denied list_ --prefix raw/
  probe "rebuild: listing the whole bucket" denied list_
  probe "rebuild: S3 read of a missing decision archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "decisions/auto/$RUN/missing.json" "$TMP/out"
  probe "rebuild: S3 read of a missing occurrence archive is not-found" NoSuchKey \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "observations/$RUN/missing.json" "$TMP/out"
  probe "rebuild: S3 write of a decision archive" denied put --key "decisions/auto/$RUN/rebuild.json" --if-none-match '*'
  probe "rebuild: S3 read outside decisions/ and observations/" denied \
    as_role s3api get-object --region "$REGION" --bucket "$BUCKET" --expected-bucket-owner "$ACCOUNT" --key "raw/$RUN/missing.json" "$TMP/out"
else
  echo "verify-archiver-iam: rebuild runner not deployed (rebuild.enabled is off); rebuild probes skipped"
fi

echo "verify-archiver-iam: $PASS passed, $FAIL failed, $SKIP skipped"
[[ $FAIL -eq 0 ]]
