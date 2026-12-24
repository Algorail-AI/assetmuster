#!/usr/bin/env bash
# Tests for scripts/restore.sh, scripts/smoke-restore.sh and scripts/scratch-table.sh. Offline: aws,
# pnpm, sleep and rebuild.sh are stubs; the scripts run from a copy beside the stub rebuild.sh.
#
# The stub AWS keeps state: $DEPLOYED holds the configurations the stacks were last deployed from
# (test-stubs/cloudformation.sh), and the scratch tables. `cdk deploy` changes it, so a run is
# checked against what its own deploys left. A call the stub does not know fails, and fails the test.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMPD="$(mktemp -d)" || { echo "test-restore: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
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
if [[ $(jq -r .rebuild.restore.stage "$1") == observations ]]; then echo "rebuild: this stage is finished"; exit "${STUB_OBS_RC:-3}"; fi
echo "rebuild: done."; exit "${STUB_INV_RC:-0}"
EOF
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
source "$TEST_STUBS/cloudformation.sh"
stub_when "$*"
# STUB_WARNING: the CLI says something harmless beside its answers.
[[ -z "${STUB_WARNING:-}" ]] || echo "Warning: this version of the AWS CLI is old" >&2
count() { local n; n=$(($(cat "$STUBS/$1" 2>/dev/null || echo 0) + 1)); echo "$n" > "$STUBS/$1"; echo "$n"; }
opt() { local a prev=''; for a in "${args[@]}"; do [[ $prev == "$1" ]] && { echo "$a"; return; }; prev=$a; done; }
no_table() { printf '\naws: [ERROR]: An error occurred (ResourceNotFoundException) when calling the DescribeTable operation: Requested resource not found\n' >&2; exit 254; }
denied() { echo "An error occurred (AccessDeniedException) when calling the $1 operation" >&2; exit 254; }
args=("$@")
restoring() { jq -e '.rebuild.enabled == true and .rebuild.mode == "restore"' "$DEPLOYED/processing.json" >/dev/null; }
quiet() { jq -e '.processing.paused == true' "$DEPLOYED/processing.json" >/dev/null; }
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  "cloudformation describe-stacks "*|"cloudformation list-stack-resources "*) stub_cfn "$@" ;;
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
    echo "An error occurred (ResourceNotFoundException) when calling the GetFunction operation" >&2; exit 254 ;;
  "dynamodb describe-table "*)
    name=$(opt --table-name) query=$(opt --query)
    [[ "$name" != "${STUB_TABLE_DENIED:-}" ]] || denied DescribeTable
    # A recovered table: active from its second look, and then, as in AWS, no longer saying where it
    # was recovered from.
    if [[ -f "$DEPLOYED/tables/$name.json" ]]; then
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
  *"scan"*byArchivePending*) [[ $(count drain) -le ${STUB_PENDING_ROUNDS:-0} ]] && echo 5 || echo 0 ;;
  *describe-continuous-backups*PointInTimeRecoveryStatus*) echo "${STUB_PITR:-ENABLED}" ;;
  *describe-continuous-backups*) date -u -d "@$(($(date +%s) + ${STUB_LATEST:-600}))" +%Y-%m-%dT%H:%M:%S.789000+00:00 ;;
  "dynamodb update-table "*) echo '{}' ;;
  "dynamodb get-item "*) echo '{"Item":{"cutoff":{"S":"2026-01-01T00:00:00.000Z"},"counts":{"M":{"occurrences":{"N":"50"}}}}}' ;;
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
  *"lambda invoke"*)
    n=$(count status)
    case "${STUB_STATUS:-normal}" in
      normal) [[ $n -le 1 ]] && s='{"phase":"identity","awaiting":"inventory","done":false}' || s='{"phase":"done","done":true}' ;;
      evidence) s='{"phase":"evidence","done":false}' ;;
      done) s='{"phase":"done","done":true}' ;;
      stopped) s='{"phase":"evidence","done":false,"stopped":{"phase":"evidence","reason":"an archive does not match its digest"}}' ;;
    esac
    for a in "$@"; do [[ "$a" == *status.json ]] && echo "$s" > "$a"; done
    echo '{"StatusCode":200}' ;;
  *) echo "UNKNOWN $*" >> "$UNKNOWN"; echo "stub aws: unknown call: $*" >&2; exit 99 ;;
esac
EOF
cat > "$TMPD/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
source "$TEST_STUBS/cloudformation.sh"
call="PNPM ${MUSTER_CONFIG:+$(basename "$MUSTER_CONFIG") }$*"
echo "$call" >> "$AWS_LOG"; stub_when "$call"
[[ "$*" == *control-copy-cli.ts* ]] && { echo '{"copied":3}'; exit "${STUB_COPY_RC:-0}"; }
[[ "$*" == *check-config.ts* ]] && { echo "x.json: retainedGenerations must be a list of at most 5 generations"; exit "${STUB_CHECK_RC:-0}"; }
[[ "$*" == *compare-cli.ts* ]] && { echo '{"items":{"restored":5,"new":5},"expired":0,"olderRules":0,"history":{"notCarried":0}}'; exit 0; }
stage=$(basename "${MUSTER_CONFIG:-none}" .json)
# STUB_INTRUDER=STAGE:FILE: while that stage's preview is read, someone else deploys FILE.
[[ "$*" == *"cdk diff"* && "${STUB_INTRUDER:-}" == "$stage:"* ]] && tee "$DEPLOYED"/{storage,ingestion,processing}.json < "${STUB_INTRUDER#*:}" >/dev/null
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
  jq "${3:-.}" "$TMPD/cfg.json" > "$DEPLOYED/ingestion.json"
}
deployed_at() { tee "$DEPLOYED"/{storage,ingestion,processing}.json < "$(state "$1")/$2.json" >/dev/null; } # as that run's stage leaves them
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

bash -n "$SCRIPT" && ok "restore.sh parses" || bad "restore.sh syntax error"
bash -n "$SMOKE" && ok "smoke-restore.sh parses" || bad "smoke-restore.sh syntax error"
bash -n "$HERE/scratch-table.sh" && ok "scratch-table.sh parses" || bad "scratch-table.sh syntax error"
out=$(bash "$SCRIPT" --help); [[ $? -eq 0 && "$out" == *"evidence restore"* ]] && ok "--help prints usage" || bad "--help"

cfg
run; [[ $rc -eq 2 && "$out" == *"name the deployment configuration"* ]] && ok "no configuration exits 2" || bad "no configuration ($rc)"
run "$TMPD/cfg.json" --run-id '../x'; [[ $rc -eq 2 && "$out" == *"--run-id"* ]] && ok "a bad run id exits 2" || bad "bad run id ($rc)"
run "$TMPD/cfg.json" --until switch; [[ $rc -eq 2 ]] && ok "--until takes only inventory" || bad "--until ($rc)"
run "$TMPD/cfg.json" --control-source 'a b'; [[ $rc -eq 2 ]] && ok "a bad --control-source exits 2" || bad "control source ($rc)"
cfg '.rebuild.enabled = true'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"enables a rebuild"* && ! -s "$AWS_LOG" ]] && ok "a configuration with a rebuild is refused" || bad "rebuild on ($rc)"
cfg '.maintenance = {configuration: true}'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"maintenance pause on"* && ! -s "$AWS_LOG" ]] && ok "a deliberate maintenance pause is refused, not silently lifted" || bad "maintenance ($rc)"
cfg '.processing.paused = true'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"pauses processing"* ]] && ok "a paused configuration is refused" || bad "paused ($rc)"
cfg
STUB_ACCOUNT=999999999999 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"account 999999999999"* ]] && ok "another account is refused" || bad "account ($rc)"
fresh_state
run "$TMPD/cfg.json" --run-id r0; [[ $rc -eq 2 && "$out" == *"pass --yes"* && "$(deploys)" == "" ]] && ok "without a terminal or --yes, nothing is deployed" || bad "no tty ($rc): $out"

fresh_state
STUB_CHECK_RC=1 run "$TMPD/cfg.json" --run-id rc --yes
[[ $rc -eq 2 && "$out" == *"not valid"* && "$out" == *"at most 5"* && "$(deploys)" == "" ]] && ok "an invalid stage configuration is refused before anything is frozen" || bad "check config ($rc)"
fresh_state
STUB_PITR=DISABLED run "$TMPD/cfg.json" --run-id rp --yes
[[ $rc -eq 2 && "$out" == *"no point-in-time recovery"* && "$(deploys)" == "" ]] && ok "no point-in-time recovery is refused before anything is frozen" || bad "pitr ($rc)"

# ---- The whole run.
fresh_state
run "$TMPD/cfg.json" --run-id r1 --yes
[[ $rc -eq 0 && "$out" == *"switched"* ]] && ok "runs every step to the switch" || bad "full run ($rc): $out"
[[ "$(deploys)" == "freeze.json observations.json inventory.json switch.json " ]] && ok "deploys the four stages in order" || bad "deploy order: $(deploys)"
grep -q 'cdk diff --all' "$AWS_LOG" && [[ $(grep -c 'cdk diff' "$AWS_LOG") == 4 ]] && ok "previews every deploy" || bad "previews"
# Each stage is synthesized once; its preview compares templates only and its deploy uses the
# same synthesized result.
awk '/-s cdk synth / { match($0, /--output [^ ]+/); s = substr($0, RSTART + 9, RLENGTH - 9); n++ }
  /-s cdk diff / { if ($0 !~ /--method=template/ || index($0, "--app " s " ") == 0) bad = 1 }
  /-s cdk deploy / { if (index($0, "--app " s " ") == 0) bad = 1; d++ }
  END { exit !(n == 4 && d == 4 && !bad) }' "$AWS_LOG" &&
  ok "each stage's preview and deploy use the one synthesized result, and the preview writes nothing" ||
  bad "same assembly: $(grep -E 'cdk (synth|diff|deploy)' "$AWS_LOG" | head -6)"
S=$(state r1)
jq -e '.processing.paused and .maintenance == {ingestion: true, configuration: true} and (.rebuild.enabled | not)' "$S/freeze.json" >/dev/null &&
  ok "freeze: paused, both switches on, no runner" || bad "freeze config"
jq -e '.rebuild == {enabled: true, shards: 4, targetGeneration: 2, mode: "restore", restore: {stage: "observations",
  observationsGeneration: 2, controlGeneration: 2, originalObservationsGeneration: 1, originalControlGeneration: 1}}' "$S/observations.json" >/dev/null &&
  ok "observations stage: fresh generation 2 of each, originals 1" || bad "observations config: $(jq -c .rebuild "$S/observations.json")"
jq -e '.observations == {tableGeneration: 2, retainedGenerations: [1]} and .control == {tableGeneration: 2, retainedGenerations: [1]}
  and .maintenance == {ingestion: false, configuration: true} and .rebuild.restore.stage == "inventory" and .processing.paused' "$S/inventory.json" >/dev/null &&
  ok "inventory stage: fresh tables live, originals retained, ingestion resumed" || bad "inventory config"
jq -e '.inventory == {tableGeneration: 2, retainedGenerations: [1]} and .observations.tableGeneration == 2 and (has("maintenance") | not)
  and .processing.paused == false and .rebuild == {enabled: false, shards: 4}' "$S/switch.json" >/dev/null &&
  ok "switch: everything fresh live, originals retained, nothing paused" || bad "switch config: $(jq -c . "$S/switch.json")"
T=$(grep -oE 'muster-dev-control-pitr-[0-9a-f]{32}' "$AWS_LOG" | sort -u)
[[ $(wc -l <<<"$T") == 1 && -n "$T" ]] &&
  grep -qE "restore-table-to-point-in-time --region example-region-1 --source-table-name muster-dev-control --target-table-name $T --restore-date-time [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z " "$AWS_LOG" &&
  ok "recovers the control table to an exact second, into a scratch table with a random name" || bad "point-in-time recovery: $T"
grep -q "tag-resource .*--resource-arn arn:aws:dynamodb:example-region-1:123456789012:table/$T .*Key=muster:restore-run,Value=r1" "$AWS_LOG" &&
  ok "tags the scratch table with its run, once it exists" || bad "scratch tags"
awk '/tag-resource/ { t = NR } /control-copy-cli/ && t { c = NR } /delete-table/ && c { d = NR } END { exit !(t && c && d) }' "$AWS_LOG" &&
  [[ -z "$(scratch)" && "$out" == *"$T deleted"* ]] && ok "deletes its own scratch table at the end" || bad "scratch deletion: $(scratch)"
awk '/cdk deploy/ && /freeze.json/ { d = NR } /^SLEEP 150$/ && d { print "ok"; exit }' "$AWS_LOG" | grep -q ok && [[ -f "$S/frozen-at" ]] &&
  ok "waits out the functions' timeouts after the freeze" || bad "quiet wait"
grep -q "control-copy-cli.ts example-region-1 $S/observations.json $T muster-dev-evidence 123456789012 r1" "$AWS_LOG" &&
  ok "copies from the scratch table with the observations-stage configuration, the bucket owned by the deployment's account" || bad "control copy: $(grep control-copy "$AWS_LOG")"
[[ $(grep -c '^REBUILD' "$AWS_LOG") == 2 ]] && grep -q '^REBUILD observations .*--run-id r1 --confirm' "$AWS_LOG" && grep -q '^REBUILD inventory ' "$AWS_LOG" &&
  ok "runs both stages with the same run id" || bad "stages"
! grep -q 'update-table' "$AWS_LOG" && [[ "$out" == *"no pre-warming"* ]] && ok "a small restore is not pre-warmed" || bad "warm small"
cmp -s <(jq -S . "$TMPD/cfg.json") <(jq -S . "$S/base.json") && [[ "$out" == *"copy $S/switch.json over"* ]] &&
  ok "--yes never overwrites the configuration file, and says what to copy" || bad "config file"
[[ "$out" == *"keep it with your private configuration, never in a public repository"* ]] &&
  ! grep -q "commit it" "$HERE/restore.sh" &&
  ok "the switched configuration is kept private, never committed (INV-S2)" || bad "switch file advice"

cfg '.rebuild.shards = 8'
run "$TMPD/cfg.json" --run-id r1 --yes
[[ $rc -eq 2 && "$out" == *"changed since run r1 started"* ]] && ok "a changed configuration cannot resume a run" || bad "changed config ($rc)"
[[ $(jq -r '.rebuild.shards // "none"' "$S/base.json") != 8 && -z $(compgen -G "$S/base.*.json") ]] &&
  ok "the refused run leaves the run's saved copy as it was, and no stray copy" || bad "saved copy after a refusal"

# ---- Resume, --until, the stage guard, the estimate, pre-warming, the drain.
cfg; fresh_state
STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id r2 --yes
[[ $rc -eq 1 && "$out" == *"--run-id r2 to resume"* && "$(deploys)" == "freeze.json observations.json " ]] && ok "a failed stage stops with how to resume" || bad "stage failure ($rc): $(deploys)"
run "$TMPD/cfg.json" --run-id r2 --yes --until inventory
[[ $rc -eq 0 && "$(deploys)" == "inventory.json " && "$out" == *"stopping before the switch"* ]] && ! grep -q restore-table "$AWS_LOG" &&
  ok "resuming skips the finished steps, and --until stops before the switch" || bad "resume ($rc): $(deploys)"
fresh_state
STUB_STATUS=evidence run "$TMPD/cfg.json" --run-id r3 --yes
[[ $rc -eq 1 && "$out" == *"not waiting for the inventory stage"* && "$(deploys)" != *inventory* ]] &&
  ok "the inventory stage is not deployed until the run waits for it" || bad "stage guard ($rc): $(deploys)"
fresh_state
cfg '.rebuild.shards = 32'
# At the measured 150 a second per shard: $96.90 for the restore alone, under the $100 limit;
# $190.50 with pre-warming to 40,000 write units, over it.
STUB_OCCURRENCES=8500000 run "$TMPD/cfg.json" --run-id r4n --yes --until inventory
[[ $rc -eq 0 && "$out" == *"not pre-warming; with --prewarm, pre-warming the fresh observations table and its 3 indexes to 40000 write units a second saves about 5 hours, for a one-time \$93.60"* ]] &&
  ! grep -q 'update-table' "$AWS_LOG" && ok "without --prewarm, nothing is pre-warmed, and the estimate says what it would cost and save" || bad "no prewarm ($rc): $out"
STUB_OCCURRENCES=8500000 run "$TMPD/cfg.json" --run-id r4n --yes --until inventory --prewarm
[[ $rc -eq 0 && "$out" == *"--prewarm has no effect on this resumed run"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "--prewarm on a resumed run says step 2 already decided" || bad "prewarm on resume ($rc): $out"
fresh_state
STUB_OCCURRENCES=8500000 run "$TMPD/cfg.json" --run-id r4w --yes --prewarm
[[ $rc -eq 2 && "$out" == *"(\$190.50 with pre-warming)"* && "$(deploys)" == "freeze.json " ]] && ok "pre-warming counts toward the limit" || bad "warm total ($rc): $out"
[[ "$out" == *"evidence pass about 355 minutes with cold tables"* && "$out" != *"adds no speed"* ]] &&
  ok "estimates the evidence pass from the measured rate" || bad "estimate time: $(grep 'evidence pass' <<<"$out")"
[[ ! -e "$(state r4w)/warm" ]] && ok "a refusal at the limit leaves no pre-warming choice behind" || bad "warm file after refusal"
STUB_OCCURRENCES=8500000 run "$TMPD/cfg.json" --run-id r4w --yes --until inventory
[[ $rc -eq 0 && "$out" == *"not pre-warming; with --prewarm"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "re-running a refused run without --prewarm goes ahead without pre-warming" || bad "retry without prewarm ($rc): $out"
fresh_state
cfg '.rebuild.shards = 64'
STUB_OCCURRENCES=8500000 run "$TMPD/cfg.json" --run-id r4s --yes --prewarm
[[ $rc -eq 2 && "$out" == *"no more than 32 work at once"* && "$out" == *"about 355 minutes"* ]] &&
  ok "more than 32 shards are estimated as 32, and the script says so" || bad "shards over 32: $(grep 'restore:' <<<"$out" | head -3)"
fresh_state
cfg '.rebuild.shards = "a[$(touch '"$TMPD"'/ran)]"'
run "$TMPD/cfg.json" --run-id r4x --yes
[[ $rc -eq 2 && "$out" == *"rebuild.shards must be a whole number"* && ! -e "$TMPD/ran" && -z "$(deploys)" ]] &&
  ok "a shard count that is not a number is refused before anything runs" || bad "shards not a number ($rc)"
fresh_state
cfg '.rebuild.shards = 32'
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes
[[ $rc -eq 2 && "$out" == *"(\$570.00) is above"*"--confirm"* && "$(deploys)" == "freeze.json " ]] && ok "an estimate above the limit needs --confirm before the fresh tables" || bad "estimate ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory --prewarm
[[ $rc -eq 0 && "$out" == *"pre-warming the fresh observations table"* ]] && [[ $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "a large restore pre-warms the table and its 3 indexes, one at a time" || bad "warm ($rc): $(grep -c update-table "$AWS_LOG")"
sed -i '/^warmed$/,$d' "$(state r4)/steps"; deployed_at r4 observations
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 && $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "a resumed run finishes the pre-warming step 2 chose, without --prewarm again" || bad "warm resume ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'update-table' "$AWS_LOG" && ok "a resumed run does not pre-warm twice" || bad "warm twice ($rc)"
sed -i '/^warmed$/,$d' "$(state r4)/steps"; deployed_at r4 observations
echo '40000,ReadUnitsPerSecond=40000' > "$(state r4)/warm"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 2 && "$out" == *"not a write-unit count"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "a saved pre-warming choice that is not a write-unit count is refused" || bad "warm file check ($rc): $out"
fresh_state
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4c --yes --confirm --until inventory
[[ $rc -eq 0 && "$out" == *"not pre-warming; with --prewarm"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "--confirm alone does not pre-warm" || bad "confirm without prewarm ($rc): $out"
fresh_state
STUB_FAIL=observations STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4d --yes --confirm --prewarm
[[ $rc -eq 1 && "$out" == *"observations deploy failed"* && ! -e "$(state r4d)/warm" ]] &&
  ok "a failed fresh-tables deploy leaves no pre-warming choice behind" || bad "deploy failure ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4d --yes --confirm --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'update-table' "$AWS_LOG" && ok "re-running it without --prewarm does not pre-warm" || bad "retry after deploy failure ($rc): $out"
fresh_state
STUB_FAIL=observations STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4e --yes --confirm
[[ $rc -eq 1 && "$out" == *"observations deploy failed"* ]] && ! grep -q 'update-table' "$AWS_LOG" || bad "deploy failure without prewarm ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4e --yes --confirm --until inventory --prewarm
[[ $rc -eq 0 && $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "after a failed deploy, re-running with --prewarm pre-warms" || bad "retry with prewarm ($rc): $out"
cfg; fresh_state
STUB_PENDING_ROUNDS=2 run "$TMPD/cfg.json" --run-id r5 --yes --until inventory
[[ $rc -eq 0 && $(grep -c 'waiting for the archiver' <<<"$out") == 2 && "$out" == *"scratch table $(scratch) still exists"* && -n "$(scratch)" ]] &&
  ok "waits for the archiver, and --until says the scratch table is still there" || bad "drain ($rc)"
fresh_state
MUSTER_RESTORE_DRAIN_SECONDS=0 STUB_PENDING_ROUNDS=99 STUB_UNCOPIED=7 run "$TMPD/cfg.json" --run-id r5b --yes --until inventory
[[ $rc -eq 0 && "$out" == *"observations are still unconfirmed"* && "$out" == *"7 decisions committed but not copied"* ]] &&
  ok "an unconfirmed backlog and uncopied decisions are reported, and the restore goes on" || bad "drain warnings ($rc): $out"
fresh_state
STUB_OBS_GONE=1 run "$TMPD/cfg.json" --run-id r6 --yes --until inventory --control-source muster-dev-control-recovered
[[ $rc -eq 0 && "$out" == *"from the evidence alone"* ]] && ! grep -q 'byArchivePending' "$AWS_LOG" && ! grep -q restore-table "$AWS_LOG" &&
  grep -q 'control-copy-cli.ts .* muster-dev-control-recovered ' "$AWS_LOG" &&
  ok "a lost observations table and a recovered control table are used as they are" || bad "lost table ($rc): $out"
fresh_state
run "$TMPD/cfg.json" --run-id r7 --yes --hold-ingestion --until inventory
jq -e '.maintenance.ingestion == true' "$(state r7)/inventory.json" >/dev/null && ok "--hold-ingestion keeps ingestion paused in the inventory stage" || bad "hold"
run "$TMPD/cfg.json" --run-id r7 --yes --until inventory
[[ $rc -eq 0 && "$out" == *"started with --hold-ingestion, and keeps it"* ]] && jq -e '.maintenance.ingestion == true' "$(state r7)/inventory.json" >/dev/null &&
  ok "a resumed run keeps --hold-ingestion" || bad "hold resumed ($rc)"
fresh_state
STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id r7b --yes
run "$TMPD/cfg.json" --run-id r7b --yes --hold-ingestion
[[ $rc -eq 2 && "$out" == *"started without --hold-ingestion"* && -z "$(deploys)" ]] && ok "a resumed run cannot take --hold-ingestion up" || bad "hold added ($rc)"
fresh_state
STUB_COPY_RC=1 run "$TMPD/cfg.json" --run-id r8 --yes
[[ $rc -eq 1 && "$out" == *"control copy failed or was refused"* && "$(deploys)" == "freeze.json observations.json " ]] &&
  ok "a refused control copy stops before the runner" || bad "copy refused ($rc)"

# Resume after a deploy went through but its step was not recorded.
fresh_state
run "$TMPD/cfg.json" --run-id r9 --yes --until inventory
sed -i '/^inventory-deployed$/,$d' "$(state r9)/steps"
STUB_STATUS=evidence run "$TMPD/cfg.json" --run-id r9 --yes --until inventory
[[ $rc -eq 0 && "$(deploys)" == "inventory.json " ]] && ok "an inventory stage already deployed is finished on resume, not refused" || bad "inventory resume ($rc): $out"
STUB_STATUS=done run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$(deploys)" == "switch.json " ]] || bad "switch before its resume ($rc): $out"
sed -i '/^switched$/,$d' "$(state r9)/steps"
run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$out" == *"deploying it again to finish"* && "$(deploys)" == "switch.json " ]] && ok "a switch already deployed is finished on resume" || bad "switch resume ($rc): $out"
fresh_state
run "$TMPD/cfg.json" --run-id r10 --yes --until inventory
jq '.rebuild.enabled = false' "$DEPLOYED/processing.json" > "$TMPD/p" && cp "$TMPD/p" "$DEPLOYED/processing.json"
run "$TMPD/cfg.json" --run-id r10 --yes
[[ $rc -eq 2 && "$out" == *"not where run r10 left it"*"but deployed is no rebuild runner"* ]] && unchanged && ok "without the runner and without the switch, nothing is deployed" || bad "switch guard ($rc): $out"

# ---- What is deployed is compared with the configuration before anything changes.
# refuses NAME TEXT: exit 2, saying TEXT, with nothing changed, nothing marked as begun, and no
# preview made or question asked: the refusal comes first.
refuses() {
  [[ $rc -eq 2 && "$out" == *"$2"* && -z $(compgen -G "$MUSTER_RESTORE_STATE/*/changing") ]] && unchanged && ! grep -q 'cdk synth' "$AWS_LOG" &&
    ok "$1" || bad "$1 ($rc): $(tail -4 <<<"$out")"
}
switched='.observations = {tableGeneration: 2, retainedGenerations: [1]} | .control = {tableGeneration: 2, retainedGenerations: [1]} | .inventory = {tableGeneration: 2, retainedGenerations: [1]}'
cfg
fresh_state; deployed "$switched"; run "$TMPD/cfg.json" --run-id s1 --yes --confirm
refuses "a configuration from before an earlier restore's switch is refused" "observations generations: the configuration names [1], the storage stack has [1 2]"
for family in observations control inventory; do
  fresh_state; deployed ".$family = {tableGeneration: 2, retainedGenerations: [1]}"; run "$TMPD/cfg.json" --run-id s2 --yes
  refuses "a stale $family generation alone is refused" "live $family table: the configuration says"
done
cfg '.inventory = {tableGeneration: 1, retainedGenerations: [2]}'
fresh_state; deployed '.inventory = {tableGeneration: 2, retainedGenerations: [1]}'; run "$TMPD/cfg.json" --run-id s3 --yes
refuses "the same generations with another one live are refused" "live inventory table: the configuration says muster-dev-inventory-g1, the deployed one is muster-dev-inventory-g2"
cfg
fresh_state; deployed . '.processing.paused = true | .rebuild = {enabled: true, targetGeneration: 2}'; run "$TMPD/cfg.json" --run-id s4 --yes
refuses "a rebuild runner still deployed is refused" "deployed is a repair runner filling muster-dev-inventory-g2"
fresh_state; deployed . '.processing.paused = true'; run "$TMPD/cfg.json" --run-id s5 --yes
refuses "a deployment paused by hand is refused" "processing.paused: the configuration says false, the deployed stack true"
fresh_state; STUB_DROPPED_TABLES=muster-dev-inventory-g7 run "$TMPD/cfg.json" --run-id s6 --yes --until inventory
[[ $rc -eq 0 ]] && ok "a table the storage stack no longer holds is not counted" || bad "dropped table ($rc): $out"
for stack in storage ingestion archive processing web; do
  fresh_state; STUB_ABSENT=evidence-copy STUB_FOREIGN=$stack run "$TMPD/cfg.json" --run-id s7 --yes
  refuses "another installation's $stack stack of the same name is refused" "stack muster-dev-$stack is not tagged as prefix muster, environment dev"
done
fresh_state; STUB_UNTAGGED=storage run "$TMPD/cfg.json" --run-id s8 --yes
refuses "a stack without tags is refused, saying how it gets them" "gets them from its next deploy"
fresh_state; STUB_UNREADABLE=storage run "$TMPD/cfg.json" --run-id s9 --yes; refuses "a storage stack that cannot be read is refused" "cannot read stack muster-dev-storage"
fresh_state; STUB_ABSENT="storage web" run "$TMPD/cfg.json" --run-id s10 --yes; refuses "a deployment without a storage stack is refused" "stack muster-dev-storage does not exist"
fresh_state; STUB_STACK_STATUS=archive=UPDATE_IN_PROGRESS run "$TMPD/cfg.json" --run-id s11 --yes; refuses "a deploy under way is refused" "muster-dev-archive is UPDATE_IN_PROGRESS"
fresh_state; STUB_STACK_STATUS=storage=UPDATE_ROLLBACK_FAILED run "$TMPD/cfg.json" --run-id s12 --yes; refuses "a deploy that failed half-way is refused" "muster-dev-storage is UPDATE_ROLLBACK_FAILED"
# An answer about another account's, region's or name's stack, or one with no status, is no answer.
for change in '.StackId |= sub("123456789012"; "210987654321")' '.StackId |= sub("example-region-1"; "example-region-2")' '.StackName = "other"' '.StackStatus = null' 'empty'; do
  fresh_state; STUB_STACK_EDIT="storage=$change" run "$TMPD/cfg.json" --run-id s15 --yes
  refuses "a description that is not of this stack is not relied on: $change" "cannot read stack muster-dev-storage's description"
done
# A pause the file does not have, set in AWS: the restore would lift it.
fresh_state; deployed . . '.maintenance = {ingestion: true}'; run "$TMPD/cfg.json" --run-id s16 --yes
refuses "ingestion paused in AWS but not in the file is refused" "maintenance.ingestion: the configuration says false, the deployed function runs with true"
fresh_state; deployed . . '.maintenance = {configuration: true}'; run "$TMPD/cfg.json" --run-id s17 --yes
refuses "administration paused in AWS but not in the file is refused" "maintenance.configuration: the configuration says false, the deployed function runs with true"
for settings in denied null '[null,null]' '["other",null]'; do
  fresh_state; STUB_SETTINGS=$settings run "$TMPD/cfg.json" --run-id s18 --yes
  refuses "settings that cannot be read ($settings) are not taken for no pause" "cannot read whether ingestion and administration are paused"
done
fresh_state; STUB_ABSENT="ingestion web" run "$TMPD/cfg.json" --run-id s19 --yes --until inventory
[[ $rc -eq 0 ]] && ok "without an ingestion stack there is no pause to compare" || bad "no ingestion stack ($rc): $out"
# The evidence copy, when it is in this account, is one of the stacks a deploy touches.
cfg '.evidenceCopy = {enabled: true, region: "example-region-2"}'
fresh_state; STUB_ABSENT=web STUB_FOREIGN=evidence-copy run "$TMPD/cfg.json" --run-id s13 --yes
refuses "another installation's evidence-copy stack is refused" "stack muster-dev-evidence-copy"
cfg '.evidenceCopy = {enabled: true, region: "example-region-2", account: "210987654321"}'
fresh_state; STUB_ABSENT=web STUB_FOREIGN=evidence-copy run "$TMPD/cfg.json" --run-id s14 --yes --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'evidence-copy' "$AWS_LOG" && ok "a copy in another account is not looked for in this one" || bad "copy elsewhere ($rc): $out"
cfg

# ---- Fresh generations: past every table that exists, chosen once.
fresh_state; STUB_OTHER_TABLES="muster-dev-control-g2 muster-dev-inventory-g2 muster-dev-inventory-g3" run "$TMPD/cfg.json" --run-id g1 --yes --until inventory
[[ $rc -eq 0 && "$out" == *"observations g1 -> g2, control g1 -> g3, inventory g1 -> g4"* && "$out" == *"muster-dev-inventory-g3 exists already"* ]] &&
  jq -e '.rebuild.targetGeneration == 4 and .control.tableGeneration == 3' "$(state g1)/inventory.json" >/dev/null &&
  ok "a table left by an earlier run is passed over, never filled" || bad "fresh generations ($rc): $out"
STUB_STATUS=done run "$TMPD/cfg.json" --run-id g1 --yes
[[ $rc -eq 0 && "$out" == *"control g1 -> g3, inventory g1 -> g4"* && "$(deploys)" == "switch.json " ]] && ok "a resumed run keeps the numbers it chose" || bad "kept generations ($rc): $out"
fresh_state; STUB_TABLE_DENIED=muster-dev-control-g2 run "$TMPD/cfg.json" --run-id g2 --yes
refuses "a table that cannot be looked at is not taken for missing" "cannot choose fresh table generations"
fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id g3 --yes; rm -f "$(state g3)/run.json"; run "$TMPD/cfg.json" --run-id g3 --yes
[[ $rc -eq 2 && "$out" == *"cannot read the fresh generations"* ]] && unchanged && ok "a run whose saved numbers are lost does not choose others" || bad "lost run.json ($rc): $out"

# ---- Before each deploy, what is deployed is read again.
jq '.processing.paused = true' "$TMPD/cfg.json" > "$TMPD/other-freeze.json"; jq "$switched" "$TMPD/cfg.json" > "$TMPD/other-switch.json"
fresh_state; STUB_INTRUDER=freeze:$TMPD/other-freeze.json run "$TMPD/cfg.json" --run-id i1 --yes
[[ $rc -eq 2 && "$out" == *"not where run i1 left it"* && ! -e "$(state i1)/changing" ]] && unchanged &&
  ok "a deployment someone else froze while the first question waited is refused" || bad "froze meanwhile ($rc): $(tail -4 <<<"$out")"
fresh_state; STUB_INTRUDER=observations:$TMPD/other-switch.json run "$TMPD/cfg.json" --run-id i2 --yes
[[ $rc -eq 2 && "$out" == *"not where run i2 left it"* && "$(deploys)" == "freeze.json " ]] && ok "a deploy that came in during a preview stops the next stage" || bad "intruder ($rc): $out"
fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id i3 --yes; cp "$TMPD/other-switch.json" "$DEPLOYED/storage.json"
run "$TMPD/cfg.json" --run-id i3 --yes
[[ $rc -eq 2 && "$out" == *"not where run i3 left it"* ]] && unchanged && ok "a run does not resume over another deploy" || bad "resume over another ($rc): $out"
# A deploy that stopped part way left the stacks a stage apart: still this run's own work.
for part in STUB_PART=observations STUB_PART=inventory STUB_PART_LATER=inventory STUB_PART=switch; do
  stage=${part#*=}
  fresh_state; declare -x "$part"; run "$TMPD/cfg.json" --run-id i4 --yes; unset "${part%=*}"
  [[ $rc -eq 1 && "$out" == *"the $stage deploy failed"* ]] || bad "partial $stage deploy ($rc)"
  STUB_STATUS=$([[ $stage == switch ]] && echo done || echo normal) run "$TMPD/cfg.json" --run-id i4 --yes
  [[ $rc -eq 0 && "$(deploys)" == *"$stage.json "* && "$out" == *"switched"* ]] && ok "a deploy that stopped part way ($part) is finished on resume" || bad "partial $part resume ($rc): $out"
done
# One that says it succeeded and left something else is not believed.
for stage in freeze observations inventory switch; do
  fresh_state; STUB_NOTHING=$stage run "$TMPD/cfg.json" --run-id i6 --yes
  [[ $rc -eq 1 && "$out" == *"the $stage deploy finished, but what is deployed could not be confirmed"* && "$(deploys)" == *"$stage.json " ]] &&
    ok "a $stage deploy that changed nothing is not taken for done" || bad "nothing deployed for $stage ($rc): $out"
done
# Read again after the answer: who owns the stacks, and what cannot be read, count as much as what
# differs.
fresh_state; STUB_WHEN='PNPM observations.json *cdk diff*' STUB_DO='echo archive > "$DEPLOYED/foreign"' run "$TMPD/cfg.json" --run-id i7 --yes
[[ $rc -eq 2 && "$out" == *"stack muster-dev-archive is not tagged"* && "$(deploys)" == "freeze.json " ]] && ok "a stack that became another installation's stops the next deploy" || bad "foreign later ($rc): $out"
fresh_state; STUB_WHEN='PNPM observations.json *cdk diff*' STUB_DO='echo storage > "$DEPLOYED/unlisted"' run "$TMPD/cfg.json" --run-id i8 --yes
[[ $rc -eq 2 && "$out" == *"cannot tell what is deployed"* && "$(deploys)" == "freeze.json " ]] && ok "tables that can no longer be listed stop the next deploy" || bad "unlisted later ($rc): $out"
# And right before each step that writes to the fresh tables.
fresh_state; STUB_WHEN='dynamodb list-tags-of-resource *' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i9 --yes
[[ $rc -eq 2 && "$out" == *"not where run i9 left it"* ]] && ! grep -q 'control-copy-cli' "$AWS_LOG" && ok "a deploy that came in during the recovery stops the control copy" || bad "before the copy ($rc): $out"
fresh_state; STUB_WHEN='PNPM *control-copy-cli*' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i10 --yes
[[ $rc -eq 2 && "$out" == *"not where run i10 left it"* ]] && ! grep -q '^REBUILD' "$AWS_LOG" && ok "a deploy that came in during the control copy stops the runner" || bad "before the runner ($rc): $out"
fresh_state; STUB_WHEN='REBUILD observations *' STUB_DO='echo "{}" > "$DEPLOYED/ingestion.json"' run "$TMPD/cfg.json" --run-id i11 --yes
[[ $rc -eq 2 && "$out" == *"maintenance.ingestion: the configuration says true, the deployed function runs with false"* && "$(deploys)" == "freeze.json observations.json " ]] &&
  ok "ingestion reopened while the evidence was read stops the restore before the inventory stage" || bad "reopened ($rc): $out"
# A step accepts only its own stage, not the next one that a resume accepts.
fresh_state; cfg '.rebuild.shards = 32'
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id i12 --yes --confirm --until inventory --prewarm
sed -i '/^warmed$/,$d' "$(state i12)/steps"; deployed_at i12 inventory; run "$TMPD/cfg.json" --run-id i12 --yes --confirm
[[ $rc -eq 2 && "$out" == *"not where run i12 left it"* ]] && unchanged && ok "nothing is pre-warmed over another stage" || bad "pre-warm stage ($rc): $out"
cfg; fresh_state; run "$TMPD/cfg.json" --run-id i13 --yes --until inventory
sed -i '/^inventory-stage$/,$d' "$(state i13)/steps"; deployed_at i13 switch; run "$TMPD/cfg.json" --run-id i13 --yes
[[ $rc -eq 2 && "$out" == *"not where run i13 left it"* ]] && unchanged && ok "the inventory stage does not run over another stage" || bad "inventory stage ($rc): $out"
fresh_state; STUB_FAIL=freeze run "$TMPD/cfg.json" --run-id i5 --yes
[[ $rc -eq 1 && -f "$(state i5)/changing" ]] && ok "a failed first deploy counts as begun" || bad "changing marker ($rc)"
run "$TMPD/cfg.json" --run-id i5 --yes --until inventory; [[ $rc -eq 0 ]] && ok "and its run resumes" || bad "resume after a failed freeze ($rc): $out"

# ---- A stop is final; an interruption is not.
fresh_state; STUB_OBS_RC=1 STUB_STATUS=stopped run "$TMPD/cfg.json" --run-id st1 --yes
[[ $rc -eq 1 && "$out" == *"STOPPED in its observations stage (phase evidence): an archive does not match its digest"* && "$out" == *"a stopped run stays stopped"* && "$out" != *"to resume"* && "$out" == *"still exists"* ]] &&
  ok "a stopped run is not told to resume" || bad "stopped ($rc): $out"
fresh_state; run "$TMPD/cfg.json" --run-id st3 --yes --until inventory; sed -i '/^inventory-stage$/,$d' "$(state st3)/steps"
STUB_INV_RC=1 STUB_STATUS=stopped run "$TMPD/cfg.json" --run-id st3 --yes
[[ $rc -eq 1 && "$out" == *"STOPPED in its inventory stage"*"safe to do next in the inventory stage"* ]] && ok "a stop says which stage it was in" || bad "stopped later ($rc): $out"
fresh_state; STUB_OBS_RC=1 STUB_STATUS=evidence run "$TMPD/cfg.json" --run-id st2 --yes
[[ $rc -eq 1 && "$out" == *"--run-id st2 to resume"* && "$out" != *STOPPED* ]] && ok "an interrupted run is told to resume" || bad "interrupted ($rc): $out"

# ---- The scratch table: used and deleted only on proof that this run made it.
edit_table() { jq "$1" "$DEPLOYED/tables/$(scratch).json" > "$TMPD/t" && cp "$TMPD/t" "$DEPLOYED/tables/$(scratch).json"; }
fresh_state; STUB_RECOVERY=lost run "$TMPD/cfg.json" --run-id c1 --yes; first=$(scratch)
[[ $rc -eq 1 && "$out" == *"its answer was lost"* && "$out" == *"$first may be a scratch table this run asked for, but there is no proof"* && -n "$first" ]] &&
  ! grep -q 'control-copy-cli' "$AWS_LOG" && ok "a recovery whose answer was lost is reported, and not used" || bad "lost answer ($rc): $out"
run "$TMPD/cfg.json" --run-id c1 --yes
[[ $rc -eq 0 && "$(scratch)" == "$first" && "$out" == *"$first may be a scratch table"* ]] && ! grep -q "control-copy-cli.*$first\|delete-table.*$first\|tag-resource.*$first" "$AWS_LOG" &&
  ok "the retry makes another, and never copies, tags or deletes the unproven one" || bad "retry after a lost answer ($rc): $out"
fresh_state; STUB_RECOVERY=refused run "$TMPD/cfg.json" --run-id c2 --yes
[[ $rc -eq 1 && "$out" == *"was refused"* && "$out" != *"may be a scratch table"* ]] && ok "a refused recovery leaves nothing to report" || bad "refused recovery ($rc): $out"
fresh_state; STUB_RECOVERY=unseen run "$TMPD/cfg.json" --run-id c7 --yes
[[ $rc -eq 1 && "$out" =~ into\ (muster-dev-control-pitr-[0-9a-f]{32})\ was\ refused,\ or ]] && grep -qxF "${BASH_REMATCH[1]}" "$(state c7)/scratch-unproven" &&
  ok "a recovery whose answer was lost is named even while its table cannot be seen" || bad "unseen recovery ($rc): $out"
# However the script ends, it says that the scratch table is still there.
fresh_state; STUB_INTRUDER=inventory:$TMPD/other-switch.json run "$TMPD/cfg.json" --run-id c8 --yes
[[ $rc -eq 2 && -n "$(scratch)" && "$out" == *"scratch table $(scratch) still exists"* ]] && ok "a refusal says the scratch table is still there" || bad "note after a refusal ($rc): $out"
fresh_state; STUB_WHEN='REBUILD observations *' STUB_DO='kill -TERM $PPID' run "$TMPD/cfg.json" --run-id c9 --yes
[[ $rc -eq 143 && -n "$(scratch)" && "$out" == *"scratch table $(scratch) still exists"* ]] && ok "so does an interrupt" || bad "note after an interrupt ($rc): $out"
# A warning beside a good answer does not spoil the proof.
fresh_state; STUB_WARNING=1 run "$TMPD/cfg.json" --run-id c10 --yes
[[ $rc -eq 0 && -z "$(scratch)" && "$out" != *"may be a scratch table"* && "$out" != *"WAS NOT THE ONE"* ]] && ok "a warning beside AWS's answers does not spoil them" || bad "warning ($rc): $out"
# The recovery starts from the saved time of the freeze, or not at all.
fresh_state; STUB_RECOVERY=refused run "$TMPD/cfg.json" --run-id c11 --yes
for saved in '' 'soon' '2026-12-24'; do
  echo "$saved" > "$(state c11)/frozen-at"; run "$TMPD/cfg.json" --run-id c11 --yes
  [[ $rc -eq 1 && "$out" == *"cannot read when the freeze was deployed"* ]] && ! grep -q 'restore-table' "$AWS_LOG" && ok "a freeze time saved as '$saved' is not used" || bad "frozen-at '$saved' ($rc): $out"
done
fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c3 --yes; first=$(scratch)
[[ $rc -eq 1 && "$out" == *"cannot tag $first"* ]] && ! grep -q 'control-copy-cli\|delete-table' "$AWS_LOG" && ok "a scratch table that cannot be tagged is not copied from" || bad "untagged ($rc): $out"
run "$TMPD/cfg.json" --run-id c3 --yes
[[ $rc -eq 0 && -z "$(scratch)" ]] && ! grep -q 'restore-table' "$AWS_LOG" && grep -q "control-copy-cli.*$first" "$AWS_LOG" &&
  ok "a proven recovery is taken up again, not made twice" || bad "proven resume ($rc): $out"
# After the copy, before the switch: each way the table can stop being the one this run made.
n=0
while IFS='~' read -r edit why; do
  n=$((n + 1)); fresh_state; run "$TMPD/cfg.json" --run-id "d$n" --yes --until inventory; edit_table "$edit"
  STUB_STATUS=done run "$TMPD/cfg.json" --run-id "d$n" --yes
  [[ $rc -eq 0 && "$out" == *"was not deleted: "*"$why"* && -n "$(scratch)" ]] && ! grep -q 'delete-table' "$AWS_LOG" &&
    ok "a scratch table is left alone: $why" || bad "unproven deletion $edit ($rc): $(grep 'pitr' <<<"$out")"
done <<'EDITS'
.TableId = "another"~its id is not the one this run was given
.RestoreSummary = {SourceTableArn: "arn:aws:dynamodb:example-region-1:123456789012:table/other", RestoreDateTime: "2026-01-01T00:00:00+00:00", RestoreInProgress: false}~does not say it was recovered from muster-dev-control
.TableStatus = "UPDATING"~has not finished (it is UPDATING)
.tags = []~does not carry this run's tags
.tags |= map(if .Key == "muster:restore-run" then .Value = "other" else . end)~does not carry this run's tags
EDITS
# The same, when it is what the run saved that does not prove it.
n=0
for change in '.run = "other"' '.name = "muster-dev-control" | .tableId = "id-of-muster-dev-control"' '.name = "muster-dev-control-pitr-old"' '.tableId = .sourceId' 'del(.tableId)'; do
  n=$((n + 1)); fresh_state; run "$TMPD/cfg.json" --run-id "e$n" --yes --until inventory; f="$(state "e$n")/scratch.json"
  jq "$change" "$f" > "$TMPD/t" && cp "$TMPD/t" "$f"
  STUB_STATUS=done run "$TMPD/cfg.json" --run-id "e$n" --yes
  [[ $rc -eq 0 && "$out" == *"was not deleted: this run holds no proof of a scratch table"* && -n "$(scratch)" ]] && ! grep -q 'delete-table\|tag-resource' "$AWS_LOG" &&
    ok "a saved proof that is not of this run's scratch table is no proof: $change" || bad "saved proof $change ($rc): $(grep 'pitr\|deleted' <<<"$out")"
done
# A failure on this machine is never "there is no such table".
fresh_state; run "$TMPD/cfg.json" --run-id d6 --yes --until inventory
said=$(PREFIX=muster ENVIRONMENT=dev REGION=example-region-1 RUN_ID=d6 STATE=$(state d6) bash -c 'source "$1"; mktemp() { return 1; }; scratch_delete; echo "rc $? $SCRATCH_WHY"' _ "$HERE/scratch-table.sh")
[[ "$said" == "rc 1 cannot read $(scratch): cannot create a temporary file" && -f "$(state d6)/scratch.json" && -n "$(scratch)" ]] &&
  ok "no room for a temporary file is not taken for a table that is gone" || bad "full disk: $said"
fresh_state; run "$TMPD/cfg.json" --run-id d0 --yes --until inventory
STUB_STATUS=done STUB_DELETED_ID=another run "$TMPD/cfg.json" --run-id d0 --yes
[[ "$out" == *"WAS NOT THE ONE THIS RUN MADE"* ]] && ok "a delete that hit another table says so" || bad "deleted id: $out"
# AWS's answer to the request must name the source and the second asked for, and the table's id.
n=0
for edit in '.RestoreSummary.SourceTableArn = "arn:aws:dynamodb:example-region-1:123456789012:table/other"' \
  '.RestoreSummary.RestoreDateTime = "2026-01-01T00:00:00+00:00"' 'del(.RestoreSummary)' 'del(.TableId)' '.TableName = "other"'; do
  n=$((n + 1)); fresh_state; STUB_ANSWER="$edit" run "$TMPD/cfg.json" --run-id "a$n" --yes
  [[ $rc -eq 1 && "$out" == *"AWS's answer does not say"* && "$out" == *"$(scratch) may be a scratch table"* ]] && ! grep -q 'control-copy-cli\|tag-resource' "$AWS_LOG" &&
    ok "an answer that does not prove the recovery is not relied on: $edit" || bad "answer $edit ($rc): $(tail -4 <<<"$out")"
done
# While AWS still reports them, a changed source is noticed too.
fresh_state; STUB_SCRATCH_ROUNDS=99 STUB_TAG_DENIED=1 STUB_RECOVERING_AS=other run "$TMPD/cfg.json" --run-id a9 --yes
[[ $rc -eq 1 && "$out" == *"does not say it was recovered from muster-dev-control"* ]] && ! grep -q 'control-copy-cli\|tag-resource' "$AWS_LOG" &&
  ok "a recovery that reports another source is not waited for" || bad "another source ($rc): $(tail -4 <<<"$out")"
# Another table under the saved name, before the copy.
fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c4 --yes; first=$(scratch); edit_table '.TableId = "another"'
run "$TMPD/cfg.json" --run-id c4 --yes --until inventory
[[ $rc -eq 0 && "$out" == *"$first is another table now"* && "$out" == *"$first may be a scratch table"* ]] && ! grep -q "control-copy-cli.*$first\|tag-resource.*$first" "$AWS_LOG" &&
  ok "a table that took the scratch table's place is not copied from" || bad "swapped before the copy ($rc): $out"
# State an older version of the script left: a name, and nothing that proves it.
fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c5 --yes; first=$(scratch); rm "$(state c5)/scratch.json"; echo "$first" > "$(state c5)/scratch-created"
run "$TMPD/cfg.json" --run-id c5 --yes
[[ $rc -eq 0 && "$(scratch)" == "$first" && "$out" == *"$first may be a scratch table"* ]] && ok "a name an older version saved proves nothing" || bad "old state ($rc): $out"
# The operator's own recovered table is never deleted.
fresh_state; STUB_OTHER_TABLES=muster-dev-control-recovered run "$TMPD/cfg.json" --run-id c6 --yes --control-source muster-dev-control-recovered
[[ $rc -eq 0 ]] && ! grep -q 'delete-table\|tag-resource' "$AWS_LOG" && ok "a table given with --control-source is never tagged or deleted" || bad "control source ($rc): $out"

# The stubs accept any option, so check the real AWS CLI knows every one used with these commands.
check_options() { # check_options SCRIPT: prints each option the real CLI does not know
  local SOURCE=$1 cmd help opt bad_opts=""
  for cmd in restore-table-to-point-in-time tag-resource list-tags-of-resource delete-table update-table describe-continuous-backups; do
    help=$("$REAL_AWS" dynamodb "$cmd" help 2>/dev/null | col -b 2>/dev/null)
    [[ -n "$help" ]] || continue
    for opt in $(awk -v c="dynamodb $cmd " 'index($0, c) { on = 1 } on { print; if ($0 !~ /\\$/) on = 0 }' "$SOURCE" |
      grep -oE -- '--[a-z][a-z-]+' | sort -u); do
      case "$opt" in --region|--query|--output|--arg|--argjson|--args) continue ;; esac  # jq inside $(...)
      grep -q -- "$opt" <<<"$help" || bad_opts+=" $cmd $opt"
    done
  done
  echo "$bad_opts"
}
if [[ -x "${REAL_AWS:-}" ]]; then
  for f in restore.sh scratch-table.sh; do
    bad_opts=$(check_options "$HERE/$f")
    [[ -z "$bad_opts" ]] && ok "the AWS CLI accepts every option $f passes" || bad "unknown AWS CLI options in $f:$bad_opts"
  done
  printf 'aws dynamodb restore-table-to-point-in-time --target-table-name x \\\n  --tags "Key=a,Value=b"\n' > "$TMPD/bad.sh"
  [[ "$(check_options "$TMPD/bad.sh")" == *"--tags"* ]] && ok "the option check catches an option on a continuation line" || bad "option check is blind"
fi

# A re-merge run that started before the freeze is waited for, by its concurrency metric, before
# the recovery boundary is set; one that never stops is a refusal, not a boundary.
fresh_state
STUB_REMERGE=muster-dev-remerge STUB_REMERGE_BUSY_ROUNDS=2 run "$TMPD/cfg.json" --run-id rq --yes
[[ $rc -eq 0 && $(grep -c 'get-metric-statistics .*Value=muster-dev-remerge' "$AWS_LOG") -eq 3 ]] &&
  awk '/Value=muster-dev-remerge/ { m = NR } /^SLEEP 60$/ && m { s = NR } END { exit !(m && s) }' "$AWS_LOG" &&
  [[ -f "$(state rq)/frozen-at" ]] && ok "waits for a re-merge run started before the freeze" ||
  bad "re-merge wait ($rc): $(grep -c 'Value=muster-dev-remerge' "$AWS_LOG") checks"
fresh_state
STUB_REMERGE=muster-dev-remerge STUB_REMERGE_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id rr --yes
[[ $rc -eq 2 && "$out" == *"re-merge pass is still running 20 minutes after the freeze"* && ! -f "$(state rr)/frozen-at" ]] &&
  ok "a re-merge pass that never goes quiet stops the restore before the boundary" || bad "re-merge never quiet ($rc)"

# The to-do sweep is waited for the same way, and first for 16 minutes after the freeze changed
# its resource: the metric alone arrives late, and a missing datapoint reads as zero.
fresh_state
STUB_TODOSWEEP=muster-dev-todosweep STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_BUSY_ROUNDS=1 run "$TMPD/cfg.json" --run-id rt --yes
[[ $rc -eq 0 && "$out" == *"until 16 minutes after the freeze paused the to-do sweep"* && -f "$(state rt)/frozen-at" ]] &&
  grep -Eq '^SLEEP (9[0-9][0-9])$' "$AWS_LOG" && [[ $(grep -c 'get-metric-statistics .*Value=muster-dev-todosweep' "$AWS_LOG") -eq 2 ]] &&
  awk '/^SLEEP 9[0-9][0-9]$/ { s = NR } /^SLEEP 60$/ && s { w = NR } END { exit !(s && w) }' "$AWS_LOG" &&
  ok "waits 16 minutes after the freeze changed the to-do sweep, then for its metric" || bad "to-do sweep wait ($rc): $out"
fresh_state
STUB_TODOSWEEP=muster-dev-todosweep STUB_TODOSWEEP_RESERVED=1 run "$TMPD/cfg.json" --run-id ru --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1 after the freeze"* && ! -f "$(state ru)/frozen-at" ]] &&
  ok "a to-do sweep the freeze did not pause stops the restore before the boundary" || bad "to-do sweep reserved ($rc)"
fresh_state
STUB_TODOSWEEP=muster-dev-todosweep STUB_TODOSWEEP_STATUS=UPDATE_IN_PROGRESS run "$TMPD/cfg.json" --run-id rv --yes
[[ $rc -eq 2 && "$out" == *"UPDATE_IN_PROGRESS, not complete"* && ! -f "$(state rv)/frozen-at" ]] &&
  ok "a to-do sweep still being changed by a deploy stops the restore before the boundary" || bad "to-do sweep in progress ($rc)"
fresh_state
STUB_TODOSWEEP=muster-dev-todosweep STUB_TODOSWEEP_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id rw --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep is still running 20 minutes after the freeze"* && ! -f "$(state rw)/frozen-at" ]] &&
  ok "a to-do sweep that never goes quiet stops the restore before the boundary" || bad "to-do sweep never quiet ($rc)"

fresh_state
STUB_UNREADABLE=processing run "$TMPD/cfg.json" --run-id rx --yes
[[ $rc -eq 2 && "$out" == *"cannot read stack muster-dev-processing"* && ! -f "$(state rx)/frozen-at" ]] && unchanged &&
  ok "a failed read of the to-do sweep's name stops the restore before anything changes" || bad "sweep read failure ($rc): $out"
fresh_state
STUB_FAIL=freeze STUB_TODOSWEEP=muster-dev-todosweep STUB_ABSENT="processing web" run "$TMPD/cfg.json" --run-id ry --yes
[[ $rc -eq 1 && "$out" == *"the freeze deploy failed"* ]] && ! grep -q 'todosweep' "$AWS_LOG" &&
  ok "a processing stack that does not exist has no to-do sweep to wait for" || bad "sweep stack gone ($rc): $out"
fresh_state
STUB_TODOSWEEP=muster-dev-todosweep STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_RESERVED_AFTER=1 run "$TMPD/cfg.json" --run-id rz --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1 after the freeze"* && ! -f "$(state rz)/frozen-at" ]] &&
  ok "a to-do sweep unpaused during the wait stops the restore before the boundary" || bad "sweep unpaused during wait ($rc)"

# The projection sweep (#75) is waited for at the freeze like the to-do sweep.
fresh_state
STUB_PROJSWEEP=muster-dev-projectionsweep STUB_PROJSWEEP_CHANGED=$(date -u +%s) run "$TMPD/cfg.json" --run-id pa --yes
[[ $rc -eq 0 && "$out" == *"until 16 minutes after the freeze paused the projection sweep"* && -f "$(state pa)/frozen-at" ]] &&
  ok "waits 16 minutes after the freeze changed the projection sweep" || bad "projection sweep wait ($rc): $out"
fresh_state
STUB_PROJSWEEP=muster-dev-projectionsweep STUB_PROJSWEEP_RESERVED=1 run "$TMPD/cfg.json" --run-id pb --yes
[[ $rc -eq 2 && "$out" == *"projection sweep's reserved concurrency is 1 after the freeze"* && ! -f "$(state pb)/frozen-at" ]] &&
  ok "a projection sweep the freeze did not pause stops the restore before the boundary" || bad "projection sweep reserved ($rc)"

# The drain waits for the decision-archive sweep, which the freeze does not pause, too.
fresh_state
STUB_COPYING_ROUNDS=2 run "$TMPD/cfg.json" --run-id pc --yes --until inventory
[[ $rc -eq 0 && "$out" == *"0 observations and 4 decisions pending"* && "$out" == *"every decision is in S3"* && "$out" != *"WARNING"* ]] &&
  ok "waits while the decision-archive sweep copies the decisions the stream did not" || bad "decision drain ($rc): $out"

# The observations-stage deploy stops the decision-archive sweep: the restore waits out a run it
# started before, after that deploy and before the control copy and the runner.
fresh_state
STUB_ARCHIVE=muster-dev-decisionarchive STUB_ARCHIVE_CHANGED=$(date -u +%s) STUB_ARCHIVE_BUSY_ROUNDS=1 run "$TMPD/cfg.json" --run-id pd --yes --until inventory
[[ $rc -eq 0 && "$out" == *"until 6 minutes after the observations-stage deploy stopped the decision-archive sweep"* ]] &&
  grep -Eq '^SLEEP (3[0-9][0-9])$' "$AWS_LOG" &&
  awk '/observations\.json -s cdk deploy/ { d = NR } /^SLEEP 3[0-9][0-9]$/ && d { w = NR } /Value=muster-dev-decisionarchive/ && w { m = NR }
       /restore-table-to-point-in-time/ && m { c = NR } /^REBUILD observations/ && c { r = NR } END { exit !(d && w && m && c && r) }' "$AWS_LOG" &&
  ok "after the observations-stage deploy, waits for the decision-archive sweep before the control copy and the runner" || bad "archive stop wait ($rc): $out"
fresh_state
STUB_ARCHIVE=muster-dev-decisionarchive STUB_ARCHIVE_RESERVED=1 run "$TMPD/cfg.json" --run-id pe --yes --until inventory
[[ $rc -eq 2 && "$out" == *"decision-archive sweep's reserved concurrency is 1 after the observations-stage deploy"* ]] &&
  ! grep -q restore-table-to-point-in-time "$AWS_LOG" && ! grep -q '^REBUILD' "$AWS_LOG" &&
  ok "a decision-archive sweep still running after the observations-stage deploy stops the restore before the copy" || bad "archive not stopped ($rc): $out"
fresh_state
STUB_ARCHIVE=muster-dev-decisionarchive STUB_ARCHIVE_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id pf --yes --until inventory
[[ $rc -eq 2 && "$out" == *"decision-archive sweep is still running 20 minutes after the observations-stage deploy"* ]] &&
  ! grep -q restore-table-to-point-in-time "$AWS_LOG" &&
  ok "a decision-archive sweep that never goes quiet stops the restore before the copy" || bad "archive never quiet ($rc)"
STUB_ARCHIVE=muster-dev-decisionarchive run "$TMPD/cfg.json" --run-id pf --yes --until inventory
[[ $rc -eq 0 ]] && grep -q 'Value=muster-dev-decisionarchive' "$AWS_LOG" && grep -q restore-table-to-point-in-time "$AWS_LOG" &&
  ok "re-running waits for it again, then goes on" || bad "archive wait resumed ($rc): $out"
fresh_state
run "$TMPD/cfg.json" --run-id pg --yes --until inventory
[[ $rc -eq 0 ]] && ! grep -q decisionarchive "$AWS_LOG" && ok "a deployment without the decision-archive sweep skips its wait" || bad "no archive sweep ($rc)"

# ---- smoke-restore.sh: refusals happen before any deploy.
srun() {
  rm -rf "$STUBS"; mkdir -p "$STUBS"; : > "$AWS_LOG"; rm -f "$DEPLOYED/did"
  out=$(TMPDIR="$TMPD/tmp" bash "$SMOKE" "$TMPD/s.json" 2>&1); rc=$?
}
scfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012", removalPolicy: "destroy", processing: {enabled: true}}' | jq "${2:-.}" > "$TMPD/s.json"; }
out=$(bash "$SMOKE" --help); [[ $? -eq 0 && "$out" == *"whole cycle"* ]] && ok "smoke-restore --help prints usage" || bad "smoke-restore --help"
scfg prod; srun; [[ $rc -eq 2 && "$out" == *"SMOKE_CONFIRM=prod"* && "$(deploys)" == "" ]] && ok "smoke-restore refuses prod" || bad "smoke prod ($rc)"
scfg dev '.removalPolicy = "retain"'; srun; [[ $rc -eq 2 && "$out" == *"removalPolicy retain"* ]] && ok "smoke-restore refuses retained tables" || bad "smoke retain ($rc)"
scfg dev '.processing.enabled = false'; srun; [[ $rc -eq 2 && "$out" == *"nothing to restore"* ]] && ok "smoke-restore refuses without processing" || bad "smoke processing ($rc)"
scfg dev '.processing.paused = true'; srun; [[ $rc -eq 2 && "$out" == *"already pauses"* ]] && ok "smoke-restore refuses a paused config" || bad "smoke paused ($rc)"
scfg dev '.rebuild = {enabled: true}'; srun; [[ $rc -eq 2 && "$out" == *"already enables a rebuild"* ]] && ok "smoke-restore refuses a config with a rebuild" || bad "smoke rebuild ($rc)"
scfg dev; STUB_ACCOUNT=999999999999 srun; [[ $rc -eq 2 && "$out" == *"999999999999"* ]] && ok "smoke-restore refuses another account" || bad "smoke account ($rc)"

# The whole drill: up to the switch, then the original configuration again and only its own tables gone.
mkdir -p "$TMPD/tmp"; kept() { compgen -G "$TMPD/tmp/*/state/*/run.json" >/dev/null; }
sdep() { scfg dev "${1:-.}"; cp "$TMPD/s.json" "$TMPD/cfg.json"; rm -rf "$TMPD/tmp"; mkdir -p "$TMPD/tmp"; deployed "${2:-.}"; }
export STUB_ARCHIVE=muster-dev-decisionarchive STUB_PROJSWEEP=muster-dev-projectionsweep
sdep; STUB_SLOW=1 STUB_ARCHIVE_CHANGED=$(date -u +%s) srun
[[ $rc -eq 0 && "$out" == *", 0 failed"* && "$(deploys)" == "freeze.json observations.json inventory.json config.json " && -z "$(scratch)" ]] && ! kept &&
  cmp -s "$DEPLOYED/storage.json" "$TMPD/s.json" && cmp -s "$DEPLOYED/processing.json" "$TMPD/s.json" &&
  [[ "$out" == *"the table muster-dev-observations-g2 is deleted"* && "$out" == *"the table muster-dev-inventory-g2 is deleted"* ]] &&
  ok "smoke-restore runs the drill, puts the original back, and leaves nothing" || bad "smoke cycle ($rc): $(grep -v '^ok' <<<"$out" | tail -8)"
sdep . "$switched"; srun
[[ $rc -eq 2 && "$out" == *"is not what is deployed"* && "$out" == *"deployed nothing, so there is nothing to clean up"* ]] && unchanged && ! kept &&
  ok "smoke-restore changes and cleans up nothing when restore.sh refuses" || bad "smoke refusal ($rc): $out"
sdep; STUB_CHECK_RC=1 srun
[[ $rc -eq 2 && "$out" == *"not valid"* ]] && unchanged && ok "nor when a stage's configuration is not valid" || bad "smoke check ($rc): $out"
sdep; STUB_UNREADABLE=storage srun; [[ $rc -eq 2 ]] && unchanged && ok "nor when the stacks cannot be read" || bad "smoke unreadable ($rc): $out"
sdep; STUB_OTHER_TABLES="muster-dev-observations-g2" srun
[[ "$out" == *"the table muster-dev-observations-g3 is deleted"* && "$out" != *"the table muster-dev-observations-g2 is"* ]] &&
  ok "smoke-restore checks the generations restore.sh chose, not its own guess" || bad "smoke generations ($rc): $(grep 'observations-g' <<<"$out")"
for stage in freeze observations inventory; do
  sdep; STUB_PART=$stage srun
  [[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed again"* ]] && cmp -s "$DEPLOYED/storage.json" "$TMPD/s.json" && ! kept &&
    ok "smoke-restore cleans up after a $stage deploy that stopped part way" || bad "smoke partial $stage ($rc): $out"
done
# A stopped or interrupted run's own scratch table goes; one without proof stays, and is named.
sdep; STUB_COPY_RC=1 srun; [[ $rc -eq 1 && -z "$(scratch)" ]] && ! kept && ok "smoke-restore deletes its scratch table after a failure" || bad "smoke scratch ($rc): $out"
sdep; STUB_TAG_DENIED=1 srun
[[ $rc -eq 1 && -n "$(scratch)" && "$out" == *"it was left as it is: cannot tag $(scratch)"* && "$out" == *"state and logs are kept in $TMPD/tmp/"* ]] && kept && ! grep -q 'delete-table' "$AWS_LOG" &&
  ok "smoke-restore keeps its state when it cannot finish cleaning up" || bad "smoke tag ($rc): $out"
sdep; STUB_RECOVERY=lost srun
[[ $rc -eq 1 && -n "$(scratch)" && "$out" == *"$(scratch) may be a scratch table"* ]] && kept && ! grep -q 'delete-table' "$AWS_LOG" &&
  ok "smoke-restore never deletes a table it cannot prove, and keeps its state" || bad "smoke unproven ($rc): $out"
# Someone else's deploy in the middle: the original configuration does not go over it.
sdep; jq "$switched" "$TMPD/s.json" > "$TMPD/other-switch.json"; STUB_INTRUDER=observations:$TMPD/other-switch.json srun
[[ $rc -eq 1 && "$(deploys)" == "freeze.json " && "$out" == *"NOTHING WAS CLEANED UP"* ]] && cmp -s "$DEPLOYED/storage.json" "$TMPD/other-switch.json" && kept &&
  ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" && ok "smoke-restore does not deploy over someone else's deploy" || bad "smoke intruder ($rc): $out"
sdep; STUB_INTRUDER=inventory:$TMPD/other-switch.json srun
[[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"*"smoke-restore: the scratch table $(scratch) still exists"* && -n "$(scratch)" ]] && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" &&
  ok "smoke-restore names the scratch table it leaves when it cannot clean up" || bad "smoke note ($rc): $out"
# Nor over stacks it cannot read, or that are no longer this installation's.
for mark in unreadable:storage unlisted:storage foreign:archive; do
  sdep; STUB_WHEN='PNPM *control-copy-cli*' STUB_DO="echo ${mark#*:} > \"\$DEPLOYED/${mark%:*}\"" srun
  [[ $rc -eq 1 && "$out" == *"INGESTION AND PROCESSING MAY STILL BE PAUSED. Once the cause is fixed"*"scratch table $(scratch) still exists"* && -n "$(scratch)" ]] && kept &&
    ! grep -q 'config.json -s cdk deploy\|delete-table' "$AWS_LOG" && ok "smoke-restore puts nothing back while a stack is $mark" || bad "smoke $mark ($rc): $out"
done
# It waits while a stack is busy, or its state cannot be read.
sdep; STUB_LISTS="fail busy fail" STUB_PART=freeze srun
[[ $rc -eq 1 && $(grep -c '^SLEEP 10$' "$AWS_LOG") == 3 && "$out" == *"ok   the original configuration is deployed again"* ]] &&
  ok "smoke-restore waits out a busy stack, and a read that fails" || bad "smoke wait ($rc, $(grep -c '^SLEEP 10$' "$AWS_LOG")): $out"
# Run by deploy.sh, it names the operator's file, not the checked copy.
sdep; out=$(MUSTER_CONFIG="$TMPD/s.json" MUSTER_CONFIG_ORIGINAL=/etc/own.json STUB_FAIL=config TMPDIR="$TMPD/tmp" bash "$SMOKE" 2>&1)
again=$(sed -n 's/^  MUSTER_CONFIG=\([^ ]*\) pnpm cdk deploy --all$/\1/p' <<<"$out")
[[ "$out" == *"put /etc/own.json back"* && -n "$again" ]] && cmp -s "$again" "$TMPD/s.json" &&
  ok "smoke-restore names your own configuration file when it cannot finish, and keeps the copy to deploy" || bad "smoke own file: $out"
unset STUB_ARCHIVE STUB_PROJSWEEP
# A name left over in the environment, beside another file, is not the operator's file.
cfg '.processing.paused = true'; MUSTER_CONFIG_ORIGINAL=/etc/own.json MUSTER_CONFIG=/etc/hostname run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"$TMPD/cfg.json pauses processing"* && "$out" != *own.json* ]] && ok "a left-over MUSTER_CONFIG_ORIGINAL is not taken for the file named" || bad "left-over name ($rc): $out"
cfg

# ---- The interactive ending, through a terminal, with its own state and configuration file:
# answering yes overwrites the file, with the same advice as the --yes ending.
if script --version 2>/dev/null | grep -q util-linux; then
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"; deployed
  # Forty answers, every one yes: more than the run asks, and finite, so the terminal closes.
  out=$(printf 'y\n%.0s' {1..40} | MUSTER_RESTORE_STATE="$TMPD/state-tty" script -qec \
    "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty.json") --run-id r9" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty.json updated; keep it with your private configuration, never in a public repository"* ]] &&
    cmp -s "$TMPD/state-tty/muster-dev-r9/switch.json" "$TMPD/tty.json" &&
    ok "answering yes overwrites the configuration file, with the same advice (INV-S2)" ||
    bad "interactive ending ($rc): $(tail -3 <<<"$out")"
  # The file is edited during the run: the edit stays, and the advice says what to do.
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty2.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"; deployed
  out=$(printf 'y\n%.0s' {1..40} | STUB_EDIT="$TMPD/tty2.json" MUSTER_RESTORE_STATE="$TMPD/state-tty2" script -qec \
    "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty2.json") --run-id r8" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty2.json changed since this run started, so it is left as it is"* &&
    "$out" == *"never in a public repository"* && $(jq -r .edited "$TMPD/tty2.json") == true ]] &&
    ok "a configuration file edited during the run is never overwritten" ||
    bad "edited during the run ($rc): $(tail -3 <<<"$out")"
  # Its layout alone is changed: that edit stays too.
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty3.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"; deployed
  out=$(printf 'y\n%.0s' {1..40} | STUB_EDIT="$TMPD/tty3.json" STUB_EDIT_LAYOUT=1 MUSTER_RESTORE_STATE="$TMPD/state-tty3" \
    script -qec "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty3.json") --run-id r7" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty3.json changed since this run started, so it is left as it is"* &&
    $(<"$TMPD/tty3.json") == "$(jq -c . "$TMPD/cfg.json")" ]] &&
    ok "a change of layout alone is not overwritten either" || bad "layout edit ($rc): $(tail -3 <<<"$out")"
  # Run by deploy.sh: the checked copy is read, and the operator's own file is the one updated.
  cfg; cp "$TMPD/cfg.json" "$TMPD/own.json"; cp "$TMPD/cfg.json" "$TMPD/checked.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"; deployed
  out=$(printf 'y\n%.0s' {1..40} | MUSTER_CONFIG="$TMPD/checked.json" MUSTER_CONFIG_ORIGINAL="$TMPD/own.json" MUSTER_RESTORE_STATE="$TMPD/state-tty4" script -qec \
    "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/checked.json") --run-id r6" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/own.json updated"* ]] && cmp -s "$TMPD/state-tty4/muster-dev-r6/switch.json" "$TMPD/own.json" &&
    cmp -s "$TMPD/checked.json" "$TMPD/cfg.json" && ok "given a checked copy, it updates your own file" || bad "own file ($rc): $(tail -3 <<<"$out")"
else
  echo "skip: no util-linux script(1) to give the restore a terminal; its interactive ending is untested here"
fi

[[ ! -s "$UNKNOWN" ]] && ok "every AWS call the scripts made is one these tests know" || bad "unknown AWS calls: $(sort -u "$UNKNOWN" | head -5)"

if [[ $fails -eq 0 ]]; then echo "PASS restore scripts"; else echo "FAIL restore scripts ($fails)"; exit 1; fi
