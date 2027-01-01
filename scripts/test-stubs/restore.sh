# shellcheck shell=bash
# Sourced by the tests of scripts/restore.sh and what it uses (test-restore.sh, test-restore-state.sh,
# test-scratch-table.sh, test-smoke-restore.sh), which set HERE first. Offline: aws, pnpm, sleep and
# rebuild.sh are stubs; the scripts run from a copy beside the stub rebuild.sh.
#
# The stub AWS keeps state: $DEPLOYED holds the configurations the stacks were last deployed from
# (cloudformation.sh), and the scratch tables. `cdk deploy` changes it, so a run is checked against
# what its own deploys left. A call the stub does not know fails, and fails the test.
TMPD="$(mktemp -d)" || { echo "restore tests: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin" "$TMPD/tree/scripts" "$TMPD/tree/infrastructure"
cp "$HERE/"{restore,smoke-restore,installation,scratch-table}.sh "$TMPD/tree/scripts/"
SCRIPT="$TMPD/tree/scripts/restore.sh"
SMOKE="$TMPD/tree/scripts/smoke-restore.sh"
# The stub runner: the observations stage ends waiting for the inventory stage (exit 3).
cat > "$TMPD/tree/scripts/rebuild.sh" <<'EOF'
#!/usr/bin/env bash
source "$TEST_STUBS/cloudformation.sh"
call="REBUILD $(jq -r .rebuild.restore.stage "$1") $*"
echo "$call" >> "$AWS_LOG"; stub_when "$call"
echo "rebuild: 4 shard(s)"
[[ -z "${STUB_SLOW:-}" ]] || command -p sleep 1.1 # so the drill has a rate to work out
# As the real one: this caller's receipt, and the run's record, which `aws` below answers with.
run='' folder='' prev=''
for a in "$@"; do [[ $prev == --run-id ]] && run=$a; [[ $prev == --state ]] && folder=$a; prev=$a; done
if [[ ! -e "$folder/claim.json" ]]; then
  jq -c --arg r "$run" '.rebuild as $b | def name($f; $g): "muster-dev-" + $f + if $g == 1 and $f != "inventory" then "" else "-g\($g)" end;
    {token: ("ab" * 32), targetTableId: "11111111-2222-3333-4444-555555555555", runId: $r, mode: "restore",
     control: name("control"; $b.restore.controlGeneration), target: name("inventory"; $b.targetGeneration)}' "$1" > "$folder/claim.json"
  jq -c --slurpfile c "$1" '{pk: {S: "REBUILD#\(.runId)"}, sk: {S: "RUN"}, runId: {S: .runId}, version: {N: "2"}, mode: {S: "restore"},
    token: {S: .token}, targetTableId: {S: .targetTableId}, targetTable: {S: .target}, controlTable: {S: .control},
    observationsTable: {S: "muster-dev-observations-g\($c[0].rebuild.restore.observationsGeneration)"}, claimed: {BOOL: false}}' \
    "$folder/claim.json" > "$DEPLOYED/record-$run.json"
fi
# The inventory stage claims the target first.
if [[ $(jq -r .rebuild.restore.stage "$1") != observations ]]; then
  jq -c '.claimed.BOOL = true' "$DEPLOYED/record-$run.json" > "$DEPLOYED/record.new" && mv "$DEPLOYED/record.new" "$DEPLOYED/record-$run.json"
fi
if [[ $(jq -r .rebuild.restore.stage "$1") == observations ]]; then echo "rebuild: this stage is finished"; exit "${STUB_OBS_RC:-3}"; fi
echo "rebuild: done."; exit "${STUB_INV_RC:-0}"
EOF
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
source "$TEST_STUBS/cloudformation.sh"
stub_when "$*"
[[ ! -e "$DEPLOYED/env" ]] || source "$DEPLOYED/env" # settings that became true part way through
# STUB_WARNING: the CLI says something harmless beside its answers.
[[ -z "${STUB_WARNING:-}" ]] || echo "Warning: this version of the AWS CLI is old" >&2
count() { local n; n=$(($(cat "$STUBS/$1" 2>/dev/null || echo 0) + 1)); echo "$n" > "$STUBS/$1"; echo "$n"; }
opt() { local a prev=''; for a in "${args[@]}"; do [[ $prev == "$1" ]] && { echo "$a"; return; }; prev=$a; done; }
# The whole answer, as AWS gives it (seen on 2026-12-24). STUB_NOT_FOUND: another text, before the name.
# STUB_NOT_FOUND_NAME: another name, % standing for the one asked about.
no_table() { printf '\naws: [ERROR]: %s: Table: %s not found\n' "${STUB_NOT_FOUND:-An error occurred (ResourceNotFoundException) when calling the DescribeTable operation: Requested resource not found}" "$(name=${STUB_NOT_FOUND_NAME:-%}; echo "${name/"%"/"$(opt --table-name)"}")" >&2; exit 254; }
denied() { echo "An error occurred (AccessDeniedException) when calling the $1 operation" >&2; exit 254; }
args=("$@")
restoring() { jq -e '.rebuild.enabled == true and .rebuild.mode == "restore"' "$DEPLOYED/processing.json" >/dev/null; }
quiet() { jq -e '.processing.paused == true' "$DEPLOYED/processing.json" >/dev/null; }
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  "cloudformation describe-stacks "*|"cloudformation list-stack-resources "*|"cloudformation get-template "*) stub_cfn "$@" ;;
  *get-metric-statistics*decisionarchive*) [[ $(count archivebusy) -le ${STUB_ARCHIVE_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-function-concurrency*decisionarchive*) restoring && echo "${STUB_ARCHIVE_RESERVED:-0}" || echo 1 ;;
  *describe-stack-resources*decisionarchive*) printf 'UPDATE_COMPLETE\t%s\n' "${STUB_ARCHIVE_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *get-metric-statistics*projectionsweep*) echo 0.0 ;;
  *get-function-concurrency*projectionsweep*) quiet && echo "${STUB_PROJSWEEP_RESERVED:-0}" || echo 1 ;;
  *describe-stack-resources*projectionsweep*) printf 'UPDATE_COMPLETE\t%s\n' "${STUB_PROJSWEEP_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *get-metric-statistics*remerge*) [[ $(count remerge) -le ${STUB_REMERGE_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-metric-statistics*todosweep*) [[ $(count todosweep) -le ${STUB_TODOSWEEP_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-function-concurrency*todosweep*)
    [[ $(count conc) -gt 1 && -n "${STUB_TODOSWEEP_RESERVED_AFTER:-}" ]] && echo "$STUB_TODOSWEEP_RESERVED_AFTER" || echo "${STUB_TODOSWEEP_RESERVED:-0}" ;;
  *get-function-concurrency*remerge*) echo 0 ;;
  *get-function-concurrency*processworker*) quiet && echo 0 || echo 10 ;;
  *describe-stack-resources*todosweep*) printf '%s\t%s\n' "${STUB_TODOSWEEP_STATUS:-UPDATE_COMPLETE}" "${STUB_TODOSWEEP_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *describe-stack-resources*remerge*) printf 'UPDATE_COMPLETE\t2020-01-01T00:00:00.000Z\n' ;;
  "events describe-rule "*decision-archive*) restoring && echo DISABLED || echo ENABLED ;;
  "events describe-rule "*projection-sweep*) quiet && echo DISABLED || echo ENABLED ;;
  "lambda list-event-source-mappings "*) quiet && echo Disabled || echo Enabled ;;
  "lambda get-function-configuration "*) stub_settings "$@" ;;
  "lambda get-function "*muster-dev-rebuild*)
    jq -e '.rebuild.enabled == true' "$DEPLOYED/processing.json" >/dev/null && echo '{}' && exit 0
    echo "An error occurred (ResourceNotFoundException) when calling the GetFunction operation: Function not found: arn:aws:lambda:example-region-1:123456789012:function:$(opt --function-name)" >&2; exit 254 ;;
  "dynamodb describe-table "*)
    name=$(opt --table-name) query=$(opt --query)
    [[ "$name" != "${STUB_TABLE_DENIED:-}" ]] || denied DescribeTable
    # A recovered table: active from its second look, and then, as in AWS, no longer saying where it
    # was recovered from.
    if [[ -f "$DEPLOYED/tables/$name.json" ]]; then
      [[ $(count "unseen-$name") -gt ${STUB_UNSEEN_ROUNDS:-0} ]] || no_table # too new to be seen
      [[ $(count "look-$name") -lt ${STUB_SCRATCH_ROUNDS:-2} ]] ||
        { jq '.TableStatus = "ACTIVE" | del(.RestoreSummary)' "$DEPLOYED/tables/$name.json" > "$STUBS/t" && cp "$STUBS/t" "$DEPLOYED/tables/$name.json"; }
      table=$(jq -c --arg o "${STUB_RECOVERING_AS:-}" 'del(.tags) | if $o != "" then .RestoreSummary.SourceTableArn = $o else . end' "$DEPLOYED/tables/$name.json")
    else
      [[ -z "${STUB_OBS_GONE:-}" || "$name" != muster-dev-observations ]] || no_table
      { stub_tables; tr ' ' '\n' <<<"${STUB_OTHER_TABLES:-}"; } | grep -qxF -- "$name" || no_table
      table=$(jq -cn --arg n "$name" '{TableName: $n, TableId: "id-of-\($n)", TableStatus: "ACTIVE",
        TableArn: "arn:aws:dynamodb:example-region-1:123456789012:table/\($n)"}')
    fi
    case "$query" in
      '') jq -c '{Table: .}' <<<"$table" ;;
      Table.TableStatus) jq -r .TableStatus <<<"$table" ;;
      Table.SSEDescription.KMSMasterKeyArn) echo None ;;
      *WarmThroughput*) echo ACTIVE ;;
      *) echo "UNKNOWN query $query" >> "$UNKNOWN"; exit 99 ;;
    esac ;;
  *"scan"*byArchivePending*'"S":"D"'*) [[ $(count copying) -le ${STUB_COPYING_ROUNDS:-0} ]] && echo 4 || echo "${STUB_UNCOPIED:-0}" ;;
  *"scan"*byArchivePending*) [[ $(count drain) -le ${STUB_PENDING_ROUNDS:-0} ]] && echo 5 || echo "${STUB_PENDING-0}" ;;
  *describe-continuous-backups*PointInTimeRecoveryStatus*) echo "${STUB_PITR:-ENABLED}" ;;
  *describe-continuous-backups*) date -u -d "@$(($(date +%s) + ${STUB_LATEST:-600}))" +%Y-%m-%dT%H:%M:%S.789000+00:00 ;;
  "dynamodb update-table "*) echo '{}' ;;
  # What the drill's clean-up looks for in the fresh tables: STUB_CAME_IN=COUNTS, one for each page
  # of reports received since the freeze; STUB_ADMIN=RECORD, an administrative change since then, or
  # uncopied: the control copy has not brought the fresh table its records yet.
  *"scan"*"receivedAt > :t"*)
    [[ "$*" == *--consistent-read* && "$(opt --table-name)" == muster-dev-observations-g* && "$(opt --expression-attribute-values)" =~ ^\{\":t\":\{\"S\":\"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\"\}\}$ ]] || { echo "UNKNOWN $*" >> "$UNKNOWN"; exit 99; }
    [[ "${STUB_CAME_IN:-}" != denied ]] || denied Scan
    tr ' ' '\n' <<<"${STUB_CAME_IN-0}" ;;
  "dynamodb get-item "*SOURCEREGISTRY*|"dynamodb get-item "*SCHEMA*)
    [[ "${STUB_ADMIN:-}" != denied ]] || denied GetItem
    [[ "${STUB_ADMIN:-}" != uncopied || "$(opt --table-name)" != muster-dev-control-g* ]] || exit 0
    [[ -z "${STUB_ADMIN:-}" || "$(opt --table-name)" != muster-dev-control-g* || "$*" != *"$STUB_ADMIN"* ]] || { echo '{"Item":{"version":{"S":"changed"}}}'; exit 0; }
    # No schema was ever activated: the CLI then prints nothing at all.
    [[ "$*" == *SCHEMA* ]] || echo '{"Item":{"version":{"S":"1"}}}' ;;
  "dynamodb get-item "*'"REBUILD#'*'"RUN"'*) # the run's record, only ever in the fresh control table
    [[ "$(opt --table-name)" == muster-dev-control-g* && "$*" == *--consistent-read* ]] || { echo "UNKNOWN $*" >> "$UNKNOWN"; exit 99; }
    n=$(count status) phase=done stopped=null
    case "${STUB_STATUS:-normal}" in
      normal) [[ $n -gt 1 ]] || phase=identity ;;
      evidence) phase=evidence ;;
      # The observations stage's own record, as it stands when that stage is done.
      identity) phase=identity ;;
      empty) exit 0 ;; # what the CLI prints for an item that is not there
      none) echo '{}'; exit 0 ;;
      stopped) phase=evidence stopped='{"M":{"phase":{"S":"evidence"},"reason":{"S":"an archive does not match its digest"}}}' ;;
      error) denied GetItem ;;
    esac
    id=$(sed 's/.*"REBUILD#\([^"]*\)".*/\1/' <<<"$*")
    # STUB_RECORD=JQ: a change to the record; STUB_ECHO=2: the answer comes twice.
    for _ in $(seq "${STUB_ECHO:-1}"); do jq -c --arg p "$phase" --argjson s "$stopped" '{Item: (. + {phase: {S: $p}, cutoff: {S: "2026-01-01T00:00:00.000Z"}, counts: {M: {occurrences: {N: "50"}}}}
      + (if $s then {stopped: $s} else {} end))} | '"${STUB_RECORD:-.}" "$DEPLOYED/record-$id.json"; done ;;
  *"s3api list-objects-v2"*) [[ "$*" == *"--expected-bucket-owner 123456789012"* ]] || { echo "AccessDenied: no expected bucket owner" >&2; exit 254; }; echo "${STUB_OCCURRENCES:-1000}" ;;
  "dynamodb restore-table-to-point-in-time "*)
    [[ "${STUB_RECOVERY:-}" != refused ]] || denied RestoreTableToPointInTime
    [[ "${STUB_RECOVERY:-}" != unseen ]] || { echo "Read timeout on endpoint URL" >&2; exit 255; }
    name=$(opt --target-table-name) source=$(opt --source-table-name)
    mkdir -p "$DEPLOYED/tables"
    jq -cn --arg n "$name" --arg s "$source" --arg t "$(date -u -d "$(opt --restore-date-time)" +%Y-%m-%dT%H:%M:%S.000000+00:00)" --arg id "made-$RANDOM$RANDOM" \
      '{TableName: $n, TableId: $id, TableStatus: "CREATING", TableArn: "arn:aws:dynamodb:example-region-1:123456789012:table/\($n)", tags: [],
        RestoreSummary: {SourceTableArn: "arn:aws:dynamodb:example-region-1:123456789012:table/\($s)", RestoreDateTime: $t, RestoreInProgress: true}}' \
      > "$DEPLOYED/tables/$name.json"
    [[ "${STUB_RECOVERY:-}" != lost ]] || { echo "Read timeout on endpoint URL" >&2; exit 255; }
    jq -c "{TableDescription: (del(.tags) | ${STUB_ANSWER:-.})}" "$DEPLOYED/tables/$name.json" ;; # STUB_ANSWER: a change to the answer
  "dynamodb tag-resource "*)
    [[ -z "${STUB_TAG_DENIED:-}" ]] || denied TagResource
    arn=$(opt --resource-arn); f="$DEPLOYED/tables/${arn##*/}.json"
    [[ -f "$f" ]] || no_table
    tags=$(for a in "${args[@]}"; do [[ $a == Key=* ]] && echo "$a"; done | jq -Rnc '[inputs | capture("^Key=(?<Key>[^,]+),Value=(?<Value>.*)$")]')
    jq --argjson t "$tags" '.tags = $t' "$f" > "$STUBS/t" && cp "$STUBS/t" "$f" ;;
  "dynamodb list-tags-of-resource "*) arn=$(opt --resource-arn); jq -c '{Tags: .tags}' "$DEPLOYED/tables/${arn##*/}.json" ;;
  "dynamodb delete-table "*)
    f="$DEPLOYED/tables/$(opt --table-name).json"
    [[ -f "$f" ]] || no_table
    jq -c --arg id "${STUB_DELETED_ID:-}" '{TableDescription: (del(.tags) | if $id != "" then .TableId = $id else . end)}' "$f" && rm -f "$f" ;;
  *) echo "UNKNOWN $*" >> "$UNKNOWN"; echo "stub aws: unknown call: $*" >&2; exit 99 ;;
esac
EOF
cat > "$TMPD/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
source "$TEST_STUBS/cloudformation.sh"
# Reading a configuration's rules changes nothing and is not what the tests count: CHECK, not PNPM.
# STUB_CHECK_RC=1 STUB_CHECK_BAD=PATTERN: the files that match are not valid.
if [[ "$*" == *check-config.ts* ]]; then
  echo "CHECK $*" >> "$AWS_LOG"
  # shellcheck disable=SC2053 # a pattern on purpose
  [[ "${STUB_CHECK_RC:-0}" != 0 && "$*" == ${STUB_CHECK_BAD:-*} ]] || exit 0
  echo "${*: -1}: retainedGenerations must be a list of at most 5 generations"; exit "$STUB_CHECK_RC"
fi
call="PNPM ${MUSTER_CONFIG:+$(basename "$MUSTER_CONFIG") }$*"
echo "$call" >> "$AWS_LOG"; stub_when "$call"
[[ "$*" == *control-copy-cli.ts* ]] && { echo '{"copied":3}'; exit "${STUB_COPY_RC:-0}"; }
[[ "$*" == *compare-cli.ts* ]] && { echo '{"items":{"restored":5,"new":5},"expired":0,"olderRules":0,"history":{"notCarried":0}}'; exit 0; }
stage=$(basename "${MUSTER_CONFIG:-none}" .json)
# STUB_INTRUDER=STAGE:FILE: while that stage's preview is read, someone else deploys FILE.
[[ "$*" == *"cdk diff"* && "${STUB_INTRUDER:-}" == "$stage:"* ]] && tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json < "${STUB_INTRUDER#*:}" >/dev/null
if [[ "$*" == *"cdk deploy"* ]]; then
  # STUB_FAIL=STAGE: that deploy fails, having changed nothing; STUB_NOTHING=STAGE: the same, but it
  # says it succeeded. STUB_PART=STAGE: it fails after the storage stack was updated;
  # STUB_PART_LATER=STAGE: after the ingestion stack was.
  [[ "${STUB_FAIL:-}" != "$stage" ]] || exit 1
  [[ "${STUB_NOTHING:-}" != "$stage" ]] || exit 0
  cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"
  [[ "${STUB_PART:-}" != "$stage" ]] || exit 1
  cp "$MUSTER_CONFIG" "$DEPLOYED/ingestion.json"
  [[ "${STUB_PART_LATER:-}" != "$stage" ]] || exit 1
  cp "$MUSTER_CONFIG" "$DEPLOYED/archive.json"
  cp "$MUSTER_CONFIG" "$DEPLOYED/processing.json"
fi
# STUB_EDIT=FILE: someone edits the operator's configuration file while the switch deploys.
# STUB_EDIT_LAYOUT=1: the edit changes the file's layout only.
if [[ "$*" == *"cdk deploy"* && "${MUSTER_CONFIG:-}" == */switch.json && -n ${STUB_EDIT:-} ]]; then
  if [[ ${STUB_EDIT_LAYOUT:-} == 1 ]]; then jq -c . "$STUB_EDIT"; else jq '.edited = true' "$STUB_EDIT"; fi > "$STUB_EDIT.new" &&
    mv "$STUB_EDIT.new" "$STUB_EDIT"
fi
exit 0
EOF
printf '#!/usr/bin/env bash\necho "SLEEP $*" >> "$AWS_LOG"\nexit 0\n' > "$TMPD/bin/sleep"
chmod +x "$TMPD/bin/"* "$TMPD/tree/scripts/rebuild.sh"
REAL_AWS=$(command -v aws || true)
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" STUBS="$TMPD/stubs" MUSTER_RESTORE_STATE="$TMPD/state"
export DEPLOYED="$TMPD/deployed" UNKNOWN="$TMPD/unknown-calls" TEST_STUBS="$HERE/test-stubs"
cfg() { # cfg [jq-edit]
  jq -n '{namePrefix: "muster", environment: "dev", region: "example-region-1", account: "123456789012",
    removalPolicy: "destroy", processing: {enabled: true}, rebuild: {enabled: false, shards: 4}}' | jq "${1:-.}" > "$TMPD/cfg.json"
}
# deployed [STORAGE-EDIT [PROCESSING-EDIT [INGESTION-EDIT]]]: the stacks are as cfg.json, so edited,
# leaves them.
deployed() {
  rm -rf "$DEPLOYED"; mkdir -p "$DEPLOYED/tables"
  jq "${1:-.}" "$TMPD/cfg.json" > "$DEPLOYED/storage.json"; jq "${2:-${1:-.}}" "$TMPD/cfg.json" > "$DEPLOYED/processing.json"
  jq "${3:-.}" "$TMPD/cfg.json" | tee "$DEPLOYED/ingestion.json" > "$DEPLOYED/archive.json"
}
deployed_at() { tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json < "$(state "$1")/$2.json" >/dev/null; } # as that run's stage leaves them
# Unless the test said otherwise, what is deployed is the configuration the run starts from.
run() {
  rm -rf "$STUBS"; mkdir -p "$STUBS"; : > "$AWS_LOG"
  [[ -d "$DEPLOYED" ]] || deployed
  rm -f "$DEPLOYED/did"
  out=$(bash "$SCRIPT" "$@" < /dev/null 2>&1); rc=$?
}
fresh_state() { rm -rf "$MUSTER_RESTORE_STATE" "$STUBS" "$DEPLOYED"; mkdir -p "$STUBS"; }
# Nothing deployed, deleted, created or tagged, and no table copied into.
unchanged() { ! grep -qE 'cdk deploy|delete-table|restore-table|tag-resource|update-table|control-copy|^REBUILD' "$AWS_LOG"; }
scratch() { (cd "$DEPLOYED/tables" 2>/dev/null && ls) | sed -n 's/\.json$//p'; } # the recovered tables that exist
state() { echo "$MUSTER_RESTORE_STATE/muster-dev-$1"; }
deploys() { grep -oE 'PNPM [a-z]+\.json -s cdk deploy' "$AWS_LOG" | awk '{ print $2 }' | tr '\n' ' '; }
# rewind RUN STEP [STAGES]: as if the run had been interrupted before it could record STEP, with the
# deployment last known to be at STAGES.
rewind() {
  sed -i "/^$2\$/,\$d" "$(state "$1")/steps"
  [[ -z "${3:-}" ]] || echo "$3" > "$(state "$1")/deployed"
  # Before the inventory stage ran, the run had not claimed its target.
  [[ $2 == inventory-stage || $2 == switched || ! -e "$DEPLOYED/record-$1.json" ]] || {
    jq -c '.claimed.BOOL = false' "$DEPLOYED/record-$1.json" > "$DEPLOYED/record.new" && mv "$DEPLOYED/record.new" "$DEPLOYED/record-$1.json"
  }
}
no_aws() { ! grep -qv '^CHECK ' "$AWS_LOG"; } # no call to AWS, and nothing built
# Every processing stack has these four functions (infrastructure/lib/processing-stack.ts).
export STUB_REMERGE=muster-dev-remerge STUB_TODOSWEEP=muster-dev-todosweep
export STUB_PROJSWEEP=muster-dev-projectionsweep STUB_ARCHIVE=muster-dev-decisionarchive
# refuses NAME TEXT: exit 2, saying TEXT, with nothing changed, nothing marked as begun, and no
# preview made or question asked: the refusal comes first.
refuses() {
  [[ $rc -eq 2 && "$out" == *"$2"* && -z $(compgen -G "$MUSTER_RESTORE_STATE/*/deployed") ]] && unchanged && ! grep -q 'cdk synth' "$AWS_LOG" &&
    ok "$1" || bad "$1 ($rc): $(tail -4 <<<"$out")"
}
switched='.observations = {tableGeneration: 2, retainedGenerations: [1]} | .control = {tableGeneration: 2, retainedGenerations: [1]} | .inventory = {tableGeneration: 2, retainedGenerations: [1]}'
# finish NAME: every call was one the stand-ins know, and the suite's result.
finish() {
  [[ ! -s "$UNKNOWN" ]] && ok "every AWS call the scripts made is one these tests know" || bad "unknown AWS calls: $(sort -u "$UNKNOWN" | head -5)"
  if [[ $fails -eq 0 ]]; then echo "PASS $1"; else echo "FAIL $1 ($fails)"; exit 1; fi
}
