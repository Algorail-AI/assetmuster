#!/usr/bin/env bash
# Tests for scripts/rebuild.sh and scripts/smoke-rebuild.sh. Offline: aws and pnpm are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/rebuild.sh"
SMOKE="$HERE/smoke-rebuild.sh"
TMPD="$(mktemp -d)" || { echo "test-rebuild: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMPD"' EXIT
[[ -n "$TMPD" && -d "$TMPD" && "$TMPD" != / ]] || exit 1 # never carry on with an empty or root path
# Real AWS settings never reach the stubs or their logs: every AWS_ variable is dropped here.
for v in $(compgen -e); do [[ $v == AWS_* ]] && unset "$v"; done
# Nor do the AWS config and credentials files or the instance role: a call a stub misses fails.
export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
[[ -z "${FIPS_LOG:-}" ]] || echo "${AWS_USE_FIPS_ENDPOINT:-no} $*" >> "$FIPS_LOG"
source "$TEST_STUBS/cloudformation.sh"
stub_when "$*"
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  "cloudformation describe-stacks "*|"cloudformation list-stack-resources "*|"cloudformation get-template "*) stub_cfn "$@" ;;
  *list-tags-of-resource*) printf '%s\t%s\n' "${STUB_TAG_TARGET:-None}" "${STUB_TAG_STACK:-None}" ;;
  *list-event-source-mappings*"[0].State "*) echo "${STUB_STATE:-Disabled}" ;;
  *list-event-source-mappings*) printf '%s\t%s\n' "${STUB_STATE:-Disabled}" "${STUB_MODIFIED-2020-01-01T00:00:00.000+00:00}" ;;
  *get-function-concurrency*projectionsweep*) echo "${STUB_PROJSWEEP_RESERVED:-0}" ;;
  *describe-stack-resources*projectionsweep*) printf 'UPDATE_COMPLETE\t%s\n' "${STUB_PROJSWEEP_CHANGED:-2020-01-01T00:00:00.000+00:00}" ;;
  *get-metric-statistics*projectionsweep*) echo "${STUB_PROJSWEEP_BUSY:-0.0}" ;;
  *"dynamodb scan"*byArchivePending*)
    # STUB_UNCOPIED: the D-shard count each read returns in turn (space-separated); the last repeats.
    [[ -n "${STUB_UNCOPIED_FAIL:-}" ]] && { echo "An error occurred (ResourceNotFoundException)" >&2; exit 254; }
    n=$(($(cat "$TMPD_STUB/uncopied" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TMPD_STUB/uncopied"
    read -r -a counts <<<"${STUB_UNCOPIED:-0}"
    i=$((n - 1)); ((i < ${#counts[@]})) || i=$((${#counts[@]} - 1)); echo "${counts[$i]}" ;;
  *get-function-concurrency*remerge*) echo "${STUB_REMERGE_RESERVED:-0}" ;;
  *get-function-concurrency*todosweep*)
    # STUB_TODOSWEEP_RESERVED_AFTER: what a second read (after the wait) says.
    n=$(($(cat "$TMPD_STUB/conc" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TMPD_STUB/conc"
    [[ $n -gt 1 && -n "${STUB_TODOSWEEP_RESERVED_AFTER:-}" ]] && echo "$STUB_TODOSWEEP_RESERVED_AFTER" || echo "${STUB_TODOSWEEP_RESERVED:-0}" ;;
  *describe-stack-resources*todosweep*)
    n=$(($(cat "$TMPD_STUB/res" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TMPD_STUB/res"
    changed=${STUB_TODOSWEEP_CHANGED:-2020-01-01T00:00:00.000+00:00}
    [[ $n -gt 1 && -n "${STUB_TODOSWEEP_CHANGED_AFTER:-}" ]] && changed=$STUB_TODOSWEEP_CHANGED_AFTER
    printf '%s\t%s\n' "${STUB_TODOSWEEP_STATUS:-UPDATE_COMPLETE}" "$changed" ;;
  *describe-stack-resources*"muster-dev-rebuild'"*)
    printf '%s\t%s\n' "${STUB_RUNNER_STATUS:-UPDATE_COMPLETE}" "$(cat "$TMPD_STUB/runner-changed" 2>/dev/null || echo "${STUB_RUNNER_CHANGED:-2020-01-01T00:00:00.000+00:00}")" ;;
  *describe-stack-resources*) printf 'UPDATE_COMPLETE\t2020-01-01T00:00:00.000+00:00\n' ;;
  *get-function-concurrency*"muster-dev-rebuild "*) cat "$TMPD_STUB/runner" 2>/dev/null || echo "${STUB_RUNNER_RESERVED:-1}" ;;
  *put-function-concurrency*"muster-dev-rebuild "*)
    # STUB_NO_STOP: AWS answers, and nothing changes. STUB_RESTARTED: someone sets it again meanwhile.
    n=${STUB_RESTARTED:-$(sed 's/.*--reserved-concurrent-executions \([0-9]*\).*/\1/' <<<"$*")}
    [[ -n "${STUB_NO_STOP:-}" ]] || echo "$n" > "$TMPD_STUB/runner" ;;
  *get-function-concurrency*) echo "${STUB_RESERVED:-0}" ;;
  *NumberOfObjects*) echo "${STUB_OBJECTS:-10.0}" ;;
  *"s3api list-objects-v2"*) [[ "$*" == *"--expected-bucket-owner 123456789012"* ]] || { echo "AccessDenied: no expected bucket owner" >&2; exit 254; }; printf '%b\n' "${STUB_LISTED:-7}" ;;
  *get-metric-statistics*remerge*) echo "${STUB_REMERGE_BUSY:-0.0}" ;;
  *get-metric-statistics*todosweep*) echo "${STUB_TODOSWEEP_BUSY:-0.0}" ;;
  *get-metric-statistics*) echo "${STUB_BUSY:-0.0}" ;;
  *"dynamodb get-item"*"REBUILD#"*)
    # STUB_RUN_EXISTS: the run's record, as this caller's receipt has it unless told otherwise.
    # STUB_RUN_LATE: only from the second read on, as after a start whose answer was lost.
    n=$(($(cat "$TMPD_STUB/runs" 2>/dev/null || echo 0) + 1)); echo "$n" > "$TMPD_STUB/runs"
    [[ -n "${STUB_RUN_EXISTS:-}" || ( -n "${STUB_RUN_LATE:-}" && $n -gt 1 ) ]] || { [[ -n "${STUB_RUN_NOTHING:-}" ]] || echo '{}'; exit 0; }
    [[ -z "${STUB_RUN_TWICE:-}" ]] || echo '{}'
    [[ -z "${STUB_RUN_RAW:-}" ]] || { echo "$STUB_RUN_RAW"; exit 0; }
    jq -cn --arg t "${STUB_RUN_TOKEN:-$(jq -r .token "$MUSTER_REBUILD_STATE"/*/claim.json 2>/dev/null)}" --arg v "${STUB_RUN_VERSION:-2}" \
      --arg s "${STUB_RUN_SHARDS:-1}" --arg p "${STUB_RUN_PHASE:-views}" '{Item: ({phase: {S: $p}, shards: {N: $s}, token: {S: $t},
        reports: {L: [{M: {kind: {S: "orphaned-review"}, detail: {S: "R0"}}}]}} + (if $v == "none" then {} else {version: {N: $v}} end))}' ;;
  *"dynamodb scan"*) echo "${STUB_TARGET_COUNT:-0}" ;;
  *describe-table*Table.TableArn*)
    # smoke-rebuild's check for a target table an earlier cycle left behind.
    [[ -n "${STUB_TARGET_ERR:-}" ]] && { echo "An error occurred (AccessDeniedException) when calling the DescribeTable operation" >&2; exit 254; }
    name=$(sed 's/.*--table-name \([^ ]*\).*/\1/' <<<"$*")
    [[ -n "${STUB_TARGET_LEFT:-}" ]] && { echo "arn:aws:dynamodb:example-region-1:123456789012:table/muster-dev-inventory-g2"; exit 0; }
    echo "An error occurred (ResourceNotFoundException) when calling the DescribeTable operation: Requested resource not found: Table: ${STUB_GONE_TARGET:-$name} not found" >&2; exit 254 ;;
  *describe-table*Table.TableId*) cat "$TMPD_STUB/table-id" 2>/dev/null || echo "${STUB_TABLE_ID-11111111-2222-3333-4444-555555555555}" ;;
  *describe-table*Table.TableStatus*)
    source "$TEST_STUBS/cloudformation.sh"
    name=$(sed 's/.*--table-name \([^ ]*\).*/\1/' <<<"$*"); ! stub_tables | grep -qxF "$name" || { echo ACTIVE; exit 0; }
    echo "An error occurred (ResourceNotFoundException) when calling the DescribeTable operation: Requested resource not found: Table: ${STUB_GONE_TABLE:-$name} not found" >&2; exit 254 ;;
  *describe-log-groups*) echo "${STUB_RUNNER_LOGS:-0}" ;;
  *describe-table*) echo "${STUB_ITEMS:-1000}" ;;
  *"lambda invoke"*)
    out=""; skip=0
    for a in "$@"; do
      if [[ $skip -eq 1 ]]; then skip=0; continue; fi
      case "$a" in --payload|--region|--function-name|--cli-read-timeout|--cli-binary-format|--output) skip=1 ;; lambda|invoke) ;; *) out=$a ;; esac
    done
    # Shards run concurrently: one line per invocation, appended, then counted.
    echo x >> "$INVOKES"; n=$(wc -l < "$INVOKES")
    case "${STUB_INVOKE:-done}" in
      done) if [[ $n -lt 2 ]]; then echo '{"phase":"identity","done":false,"counts":{},"reports":[],"reportCount":0}' > "$out"
            else echo '{"phase":"done","done":true,"counts":{"assets":3},"reports":[{"kind":"orphaned-review","detail":"R1"}],"reportCount":1}' > "$out"; fi
            echo '{"StatusCode":200}' ;;
      nothing) : > "$out"; echo '{"StatusCode":200}' ;;
      twice) echo '{"phase":"done","done":true,"reports":[],"reportCount":0}{"phase":"done","done":true,"reports":[],"reportCount":0}' > "$out"; echo '{"StatusCode":200}' ;;
      awaiting) if [[ $n -lt 2 ]]; then echo '{"phase":"config","done":false,"counts":{},"reports":[],"reportCount":0}' > "$out"
            else echo '{"phase":"identity","done":false,"awaiting":"inventory","counts":{},"reports":[{"kind":"parked-without-review","detail":"P1"}],"reportCount":1}' > "$out"; fi
            echo '{"StatusCode":200}' ;;
      stopped) echo '{"phase":"identity","done":false,"stopped":{"phase":"identity","reason":"claimed twice"},"counts":{},"reports":[],"reportCount":0}' > "$out"
            echo '{"StatusCode":200}' ;;
      error) echo '{"errorMessage":"boom"}' > "$out"; echo '{"StatusCode":200,"FunctionError":"Unhandled"}' ;;
      later-error)
            if [[ $n -lt 2 ]]; then echo '{"phase":"config","done":false,"counts":{},"reports":[],"reportCount":0}' > "$out"; echo '{"StatusCode":200}'
            else echo '{"errorMessage":"shard boom"}' > "$out"; echo '{"StatusCode":200,"FunctionError":"Unhandled"}'; fi ;;
    esac ;;
  "events describe-rule "*) echo ENABLED ;;
  "lambda get-function-configuration "*) stub_settings "$@" ;;
  "lambda get-function "*) echo "An error occurred (ResourceNotFoundException) when calling the GetFunction operation: Function not found: arn:aws:lambda:example-region-1:123456789012:function:${STUB_GONE_FUNCTION:-muster-dev-rebuild}" >&2; exit 254 ;;
  "iam get-role "*) echo "An error occurred (NoSuchEntity) when calling the GetRole operation: The role with name ${STUB_GONE_ROLE:-muster-dev-rebuild-role} cannot be found." >&2; exit 254 ;;
  *) echo "UNKNOWN $*" >> "$UNKNOWN"; echo "stub aws: unknown call: $*" >&2; exit 99 ;;
esac
EOF
cat > "$TMPD/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
source "$TEST_STUBS/cloudformation.sh"
# Reading a configuration's rules changes nothing and is not what the tests count: CHECK, not PNPM.
if [[ "$*" == *check-config.ts* ]]; then
  echo "CHECK $*" >> "$AWS_LOG"; [[ "${STUB_CHECK_RC:-0}" == 0 ]] || echo "${*: -1}: namePrefix is not valid"; exit "${STUB_CHECK_RC:-0}"
fi
# Asked for nothing, the comparison only says how it is used: rebuild.sh checks that it can run.
if [[ "$*" == *compare-cli.ts ]]; then
  [[ -z "${STUB_NO_COMPARE:-}" ]] || exit 1
  echo "usage: compare-cli.ts <region>"; exit 2
fi
call="PNPM ${MUSTER_CONFIG:+$(basename "$MUSTER_CONFIG") }$*"
echo "$call" >> "$AWS_LOG"; stub_when "$call"
if [[ "$*" == *compare-cli.ts* ]]; then
  [[ -z "${STUB_COMPARE_ERR:-}" ]] || { echo "$STUB_COMPARE_ERR" >&2; exit 1; }
  # STUB_COMPARE_RAW: exactly this text; otherwise the answer names the run and table asked about.
  # STUB_COMPARE_FULL: nothing more can be written to its compare.err, as on a full disk.
  [[ -z "${STUB_COMPARE_FULL:-}" ]] || ln -sf /dev/full "$STUB_COMPARE_FULL/compare.err"
  [[ -z "${STUB_COMPARE_RAW+set}" ]] || { printf '%s' "$STUB_COMPARE_RAW"; exit "${STUB_COMPARE_RC:-0}"; }
  about=$(jq -cn --arg a "$*" '($a | capture("(?<t>[^ ]+)( --restore)? --control")).t as $t
    | {runId: ($a | capture("--run-id (?<r>[^ ]+)")).r, rebuilt: (if $t == "--restore" then ($a | capture("--rebuilt-only (?<t>[^ ]+)")).t else $t end),
       targetTableId: "11111111-2222-3333-4444-555555555555"}')
  echo "${STUB_COMPARE:-{\"equal\":true,\"problemCount\":0,\"items\":{\"new\":3\},\"indexEntries\":2,\"olderRules\":0,\"history\":{\"copied\":0\}\}}" | jq -c --argjson r "$about" '{run: $r} + .'
  exit "${STUB_COMPARE_RC:-0}"
fi
[[ "$*" != *"cdk synth"* || "${STUB_SYNTH_FAIL:-}" != "$(basename "$MUSTER_CONFIG" .json)" ]] || exit 1
if [[ "$*" == *"cdk deploy"* ]]; then
  cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"
  [[ "${STUB_PART:-}" != "$(basename "$MUSTER_CONFIG" .json)" ]] || exit 1
  cp "$MUSTER_CONFIG" "$DEPLOYED/processing.json"
  # STUB_INTRUDER=FILE: right after the paused deploy, someone else deploys FILE.
  [[ -z "${STUB_INTRUDER:-}" || "$MUSTER_CONFIG" != */paused.json ]] || tee "$DEPLOYED/storage.json" "$DEPLOYED/processing.json" < "$STUB_INTRUDER" >/dev/null
fi
exit 0
EOF
cat > "$TMPD/bin/sleep" <<'EOF'
#!/usr/bin/env bash
echo "SLEEP $*" >> "$AWS_LOG"
# STUB_ASLEEP: what happens during a long wait. STUB_WOKEN=SECONDS: a wait that long is cut short.
[[ -z "${STUB_ASLEEP:-}" || $1 -lt 850 ]] || eval "$STUB_ASLEEP"
[[ -z "${STUB_WOKEN:-}" || $1 -lt $STUB_WOKEN ]] || exit 1
EOF
# With OLD_JQ, jq as before version 1.7: `-e` calls it a success when there was no input at all.
REAL_JQ=$(command -v jq); export REAL_JQ
cat > "$TMPD/bin/jq" <<'EOF'
#!/usr/bin/env bash
"$REAL_JQ" "$@"; rc=$?
[[ -n "${OLD_JQ:-}" && $rc -eq 4 ]] && exit 0
exit $rc
EOF
chmod +x "$TMPD/bin/jq"
chmod +x "$TMPD/bin/aws" "$TMPD/bin/pnpm" "$TMPD/bin/sleep"
mkdir -p "$TMPD/stubstate"
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" INVOKES="$TMPD/invokes" TMPD_STUB="$TMPD/stubstate"
# What is deployed follows the configuration a test starts from (test-stubs/cloudformation.sh).
export DEPLOYED="$TMPD/deployed" UNKNOWN="$TMPD/unknown-calls" TEST_STUBS="$HERE/test-stubs"
export STUB_REMERGE=muster-dev-remerge STUB_TODOSWEEP=muster-dev-todosweep STUB_PROJSWEEP=muster-dev-projectionsweep
export MUSTER_REBUILD_STATE="$TMPD/state"
mkdir -p "$DEPLOYED"
cfg() { # cfg ENVIRONMENT [jq-edit]
  jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012",
    removalPolicy: "destroy", processing: {enabled: true, paused: true}, rebuild: {enabled: true, targetGeneration: 2, shards: 1}}' |
    jq "${2:-.}" > "$TMPD/cfg.json"
}
# KEEP=1: the run folders of the test before are still there.
run() {
  rm -f "$INVOKES" "$TMPD_STUB"/*; : > "$AWS_LOG"
  [[ -n "${KEEP:-}" ]] || rm -rf "$MUSTER_REBUILD_STATE"
  tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json < "$TMPD/cfg.json" > /dev/null
  out=$(bash "$SCRIPT" "$@" 2>&1); rc=$?
}

bash -n "$SCRIPT" && ok "rebuild.sh parses" || bad "rebuild.sh syntax error"
bash -n "$SMOKE" && ok "smoke-rebuild.sh parses" || bad "smoke-rebuild.sh syntax error"
out=$(bash "$SCRIPT" --help); [[ $? -eq 0 && "$out" == *"Run a repair rebuild"* ]] && ok "--help prints usage" || bad "--help"

cfg dev
run; [[ $rc -eq 2 && "$out" == *"name the deployment configuration"* ]] && ok "no configuration exits 2" || bad "no configuration ($rc)"
run "$TMPD/cfg.json" --run-id '../x'; [[ $rc -eq 2 && "$out" == *"--run-id"* ]] && ok "a bad run id exits 2" || bad "bad run id ($rc)"
timeout 10 bash "$SCRIPT" "$TMPD/cfg.json" --run-id >/dev/null 2>&1; [[ $? -eq 2 ]] && ok "a trailing --run-id exits 2, not a hang" || bad "trailing --run-id"
run "$TMPD/cfg.json" --bogus; [[ $rc -eq 2 ]] && ok "an unknown option exits 2" || bad "unknown option ($rc)"
cfg dev '.rebuild.enabled = false'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"rebuild.enabled"* ]] && ok "a configuration without the runner exits 2" || bad "runner off ($rc)"
cfg dev
STUB_ACCOUNT=999999999999 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"account 999999999999"* ]] && ok "another account is refused" || bad "account ($rc)"
STUB_FUNCTION=None run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"not deployed"* ]] && ok "an undeployed runner is refused" || bad "undeployed ($rc)"
STUB_ABSENT=processing run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"not deployed"* && ! -f "$INVOKES" ]] && ok "a processing stack that does not exist is refused" || bad "no processing stack ($rc)"
for stack in processing storage; do
  STUB_FOREIGN=$stack run "$TMPD/cfg.json"
  [[ $rc -eq 2 && "$out" == *"stack muster-dev-$stack is not tagged as prefix muster, environment dev"* && ! -f "$INVOKES" ]] &&
    ok "another installation's $stack stack of the same name is refused" || bad "foreign $stack ($rc): $out"
done
STUB_UNREADABLE=storage run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"cannot read stack muster-dev-storage"* && ! -f "$INVOKES" ]] && ok "a storage stack that cannot be read is refused" || bad "unreadable storage ($rc)"
STUB_PAUSED=false run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"not paused"* ]] && ok "an unpaused pipeline is refused" || bad "unpaused ($rc)"
STUB_STATE=Enabled run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"is Enabled, not Disabled"* ]] && ok "an enabled stream mapping is refused" || bad "mapping ($rc)"
STUB_RESERVED=2 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"reserved concurrency is 2"* ]] && ok "a worker that may still run is refused" || bad "reserved ($rc)"
STUB_BUSY=1.0 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"not quiet"* ]] && ok "a recently busy worker is refused" || bad "busy ($rc)"
STUB_REMERGE_RESERVED=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"re-merge pass's reserved concurrency is 1"* ]] && ok "a re-merge pass that may still run is refused" || bad "remerge reserved ($rc)"
STUB_REMERGE_BUSY=1.0 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"re-merge pass ran in the last"* ]] && ok "a recently busy re-merge pass is refused" || bad "remerge busy ($rc)"
STUB_MODIFIED=$(date -u +%s) run "$TMPD/cfg.json"
[[ "$out" == *"waiting 15 minutes"* ]] && ok "waits out 15 minutes after a fresh pause (epoch time)" || bad "quiesce wait: $out"
STUB_TODOSWEEP_RESERVED=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1"* && ! -f "$INVOKES" ]] && ok "a to-do sweep that may still run is refused" || bad "sweep reserved ($rc)"
STUB_TODOSWEEP_BUSY=1.0 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep ran in the last"* && ! -f "$INVOKES" ]] && ok "a recently busy to-do sweep is refused" || bad "sweep busy ($rc)"
STUB_TODOSWEEP_STATUS=UPDATE_IN_PROGRESS run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"UPDATE_IN_PROGRESS, not complete"* && ! -f "$INVOKES" ]] && ok "a to-do sweep a deploy is still changing is refused" || bad "sweep in progress ($rc)"
STUB_TODOSWEEP_CHANGED=$(date -u +%s) run "$TMPD/cfg.json"
[[ $rc -eq 0 && "$out" == *"waiting 16 minutes, until 16 minutes after the to-do sweep was paused"* ]] &&
  ok "waits until 16 minutes after the to-do sweep was paused, not just for its metric" || bad "sweep wait ($rc): $out"
STUB_UNREADABLE=processing run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"cannot read stack muster-dev-processing"* && "$out" != *"not deployed"* && ! -f "$INVOKES" ]] &&
  ok "a failed read of the functions' names is refused, not taken for 'not deployed'" || bad "stack read failure ($rc): $out"
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_RESERVED_AFTER=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1"* && ! -f "$INVOKES" ]] &&
  ok "a to-do sweep unpaused during the wait is refused" || bad "sweep unpaused during wait ($rc)"
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_CHANGED_AFTER=$(($(date -u +%s) + 5)) run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep changed during the wait"* && ! -f "$INVOKES" ]] &&
  ok "a to-do sweep changed by a deploy during the wait is refused" || bad "sweep changed during wait ($rc)"
for name in "REMERGE re-merge pass" "TODOSWEEP to-do sweep" "PROJSWEEP projection sweep"; do
  out=$(export "STUB_${name%% *}=None"; run "$TMPD/cfg.json"; echo "$out"; exit $rc); rc=$?
  [[ $rc -eq 2 && "$out" == *"does not name its ${name#* }"* && ! -f "$INVOKES" ]] &&
    ok "a stack that does not name its ${name#* } is refused, not taken for one without it" || bad "no ${name#* } ($rc): $out"
done
for t in "" None yesterday; do
  STUB_MODIFIED="$t" run "$TMPD/cfg.json"
  [[ $rc -eq 2 && "$out" == *"cannot read when the mapping was disabled"* && ! -f "$INVOKES" ]] &&
    ok "a pause time of '$t' is refused, not read as some other time" || bad "pause time '$t' ($rc): $out"
done
# The projection sweep (#75) is quiesced like the to-do sweep.
STUB_PROJSWEEP_RESERVED=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"projection sweep's reserved concurrency is 1"* && ! -f "$INVOKES" ]] && ok "a projection sweep that may still run is refused" || bad "projection reserved ($rc)"
STUB_PROJSWEEP_BUSY=1.0 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"projection sweep ran in the last"* && ! -f "$INVOKES" ]] && ok "a recently busy projection sweep is refused" || bad "projection busy ($rc)"
STUB_PROJSWEEP_CHANGED=$(date -u +%s) run "$TMPD/cfg.json"
[[ $rc -eq 0 && "$out" == *"16 minutes after the projection sweep was paused"* ]] && ok "waits until 16 minutes after the projection sweep was paused" || bad "projection wait ($rc): $out"
# The drain (ADR-0017 section 13, step 3): a repair rebuild starts only once every decision is in S3.
run "$TMPD/cfg.json"
[[ $rc -eq 0 && "$out" == *"every decision is in S3"* ]] && grep -q "scan.*--index-name byArchivePending.*begins_with(archivePending, :s)" "$AWS_LOG" &&
  ok "a repair rebuild checks the decision shards are empty" || bad "drain empty ($rc)"
STUB_UNCOPIED="3 1 0" run "$TMPD/cfg.json"
[[ $rc -eq 0 && "$out" == *"3 decisions not yet copied"* && "$out" == *"1 decisions not yet copied"* && "$out" == *"every decision is in S3"* ]] &&
  ok "waits while the decision-archive sweep drains the decision shards" || bad "drain wait ($rc): $out"
MUSTER_REBUILD_DRAIN_SECONDS=0 STUB_UNCOPIED=2 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"2 decisions are still not copied to S3"* && "$out" == *"decisionarchive"* && "$out" == *"archive-mismatches"* && ! -f "$INVOKES" ]] &&
  ok "refuses, naming where to look, when decisions stay uncopied" || bad "drain timeout ($rc): $out"
STUB_UNCOPIED_FAIL=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"cannot count the decisions"* && ! -f "$INVOKES" ]] && ok "an unreadable decision count is refused" || bad "drain read failure ($rc)"
MUSTER_REBUILD_DRAIN_SECONDS=soon run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"MUSTER_REBUILD_DRAIN_SECONDS"* ]] && ok "a bad drain time exits 2" || bad "drain setting ($rc)"
STUB_TARGET_COUNT=1 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"is not empty"* && ! -f "$INVOKES" ]] && ok "a non-empty target is refused for a new run" || bad "target ($rc)"
STUB_ITEMS=50000000 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"--confirm"* && ! -f "$INVOKES" ]] && ok "an estimate above the limit needs --confirm" || bad "estimate ($rc)"
STUB_ITEMS=50000000 run "$TMPD/cfg.json" --confirm; [[ $rc -eq 0 ]] && ok "--confirm proceeds" || bad "--confirm ($rc)"
STUB_OBJECTS=50000000.0 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"at most 50000000 decisions"* ]] && ok "archived decisions count toward the estimate, not just hot items" || bad "archive estimate ($rc): $out"
STUB_OBJECTS=-1 run "$TMPD/cfg.json"; [[ "$out" == *"at most 1000 decisions"* ]] && grep -q "s3api list-objects-v2" "$AWS_LOG" && ok "a bucket without the metric is counted by listing" || bad "listing fallback: $out"
STUB_OBJECTS=-1 STUB_ITEMS=5 STUB_LISTED='1000\n1' run "$TMPD/cfg.json"; [[ "$out" == *"at most 1001 decisions"* ]] && ok "a listing over several pages adds up its page counts" || bad "multi-page listing: $out"

run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"done."* && "$out" == *"report orphaned-review: R1"* && "$out" == *"proven: muster-dev-inventory-g2"*"equals muster-dev-inventory-g1"* && $(wc -l < "$INVOKES") == 2 ]] && ok "invokes until done and prints reports" || bad "done ($rc): $out"
grep -q '"action":"start","runId":"r1","shard":0' "$AWS_LOG" && grep -q '"action":"continue","runId":"r1","shard":0' "$AWS_LOG" &&
  ok "starts, then continues the same run" || bad "actions"
KEEP=1 STUB_RUN_EXISTS=1 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"resuming run r1 at phase views"* ]] && ! grep -q '"action":"start"' "$AWS_LOG" && ! grep -q 'dynamodb scan.*--table-name muster-dev-inventory-g2' "$AWS_LOG" &&
  ok "resumes an existing run without the fresh-table check" || bad "resume ($rc)"
run "$TMPD/cfg.json" --run-id r1 # leaves r1's receipt for the tests below
STUB_INVOKE=stopped run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"STOPPED in phase identity: claimed twice"* ]] && ok "a stopped run exits 1 with its reason" || bad "stopped ($rc)"
STUB_INVOKE=error run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"boom"* && "$out" == *"giving up"* && $(wc -l < "$INVOKES") == 4 ]] && ok "retries a failing start, then gives up" || bad "error ($rc)"
STUB_INVOKE=later-error run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"shard 0 failed (4 in a row): shard boom"* && "$out" == *"giving up"* && $(wc -l < "$INVOKES") == 5 ]] && ok "retries a failing shard each round, then gives up" || bad "shard error ($rc): $out"
for how in nothing twice; do
  OLD_JQ=1 STUB_INVOKE=$how run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"giving up"* && "$out" != *"done."* ]] && ok "an answer that is $how is a failed invocation" || bad "answer $how ($rc): $out"
done
for p in None 1 3; do
  STUB_PROTOCOL=$p run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"of another version than this script"* && ! -f "$INVOKES" ]] && ok "a deployed runner of another version ($p) is never asked for anything" || bad "protocol $p ($rc): $out"
done
STUB_SHARDS=2 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"deployed runner has 2 shards"* && ! -f "$INVOKES" ]] && ok "a configuration that disagrees with the deployed runner exits 2" || bad "deployed shards ($rc)"
run "$TMPD/cfg.json" --run-id r1
KEEP=1 STUB_RUN_EXISTS=1 STUB_RUN_SHARDS=4 run "$TMPD/cfg.json" --run-id r1; [[ $rc -eq 2 && "$out" == *"started with 4 shards"* && ! -f "$INVOKES" ]] && ok "resuming a run started with another shard count exits 2" || bad "resume shards ($rc)"
cfg dev '.rebuild.shards = 3'
STUB_SHARDS=3 run "$TMPD/cfg.json" --run-id r3
[[ $rc -eq 0 && "$out" == *"3 shard(s)"* ]] && for i in 0 1 2; do grep -q "\"action\":\"continue\",\"runId\":\"r3\",\"shard\":$i" "$AWS_LOG" || false; done &&
  ok "invokes every shard of the run" || bad "shards ($rc): $out"
cfg dev '.rebuild.shards = 0'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"rebuild.shards"* ]] && ok "a bad shard count exits 2" || bad "shard count ($rc)"

# ---- One run owns its target table: the receipt is saved before the run exists, and names both.
cfg dev
folder="$MUSTER_REBUILD_STATE/muster-dev-r1"
STUB_WHEN='lambda invoke *' STUB_DO='cp "$MUSTER_REBUILD_STATE/muster-dev-r1/claim.json" "$TMPD_STUB/saved"' run "$TMPD/cfg.json" --run-id r1
rm -f "$DEPLOYED/did"
[[ $rc -eq 0 ]] && cmp -s "$TMPD_STUB/saved" "$folder/claim.json" &&
  jq -e '(.token | test("^[a-f0-9]{64}$")) and .targetTableId == "11111111-2222-3333-4444-555555555555" and .target == "muster-dev-inventory-g2"
    and .control == "muster-dev-control" and .mode == "repair" and .runId == "r1" and .account == "123456789012" and .region == "example-region-1"
    and (.storage | endswith("stack/muster-dev-storage/s1")) and (.processing | endswith("stack/muster-dev-processing/p1"))' "$folder/claim.json" >/dev/null &&
  ok "saves a whole receipt before the run is asked for" || bad "receipt ($rc): $(cat "$folder/claim.json")"
[[ $(stat -c '%a %a' "$folder") == "700 700" && $(stat -c %a "$folder/claim.json") == 600 && -z $(compgen -G "$folder/claim.*.json") ]] &&
  ok "the receipt is this user's alone, and nothing half-written is left" || bad "receipt modes: $(ls -la "$folder")"
token=$(jq -r .token "$folder/claim.json")
[[ $(grep -c "lambda invoke.*\"claim\":{\"token\":\"$token\",\"targetTableId\":\"11111111-2222-3333-4444-555555555555\"}" "$AWS_LOG") == 2 ]] &&
  ok "every invocation carries it" || bad "claims sent: $(grep 'lambda invoke' "$AWS_LOG")"
KEEP=1 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && $(jq -r .token "$folder/claim.json") == "$token" ]] && ok "a start that never came to a run is tried again with the same receipt" || bad "receipt again ($rc): $out"
run "$TMPD/cfg.json" --run-id r1; [[ $(jq -r .token "$folder/claim.json") != "$token" ]] && ok "each run's token is its own" || bad "token reused"
STUB_INVOKE=error STUB_RUN_LATE=1 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 1 && $(grep -c '"action":"start"' "$AWS_LOG") == 1 && $(grep -c '"action":"continue"' "$AWS_LOG") == 4 ]] &&
  ok "a start whose answer was lost goes on with the run it made" || bad "late run ($rc): $out"
STUB_INVOKE=error STUB_RUN_LATE=1 STUB_RUN_TWICE=1 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 1 && "$out" == *"giving up"* ]] && ! grep -q '"action":"continue"' "$AWS_LOG" &&
  ok "nor on two answers about the run" || bad "late run, two answers ($rc): $out"
STUB_INVOKE=error STUB_RUN_LATE=1 STUB_RUN_TOKEN=ffff run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 1 && "$out" == *"another caller started run r1"* ]] && ! grep -q '"action":"continue"' "$AWS_LOG" &&
  ok "but not with one that another caller made meanwhile" || bad "late foreign run ($rc): $out"
refused() { # refused NAME TEXT: the run just asked for was refused, and the runner never invoked
  [[ $rc -eq 2 && "$out" == *"$2"* && ! -f "$INVOKES" ]] && ok "$1" || bad "$1 ($rc): $out"
}
export KEEP=1
KEEP='' run "$TMPD/cfg.json" --run-id r1
STUB_RUN_EXISTS=1 STUB_RUN_TOKEN=ffff run "$TMPD/cfg.json" --run-id r1; refused "a run another caller started is refused" "started by another caller"
STUB_RUN_EXISTS=1 STUB_TABLE_ID=99999999-2222 run "$TMPD/cfg.json" --run-id r1; refused "a target made again under the same name is refused" "was deleted and made again"
STUB_TABLE_ID=99999999-2222 run "$TMPD/cfg.json" --run-id r1; refused "also before the run exists" "was deleted and made again"
KEEP='' STUB_RUNNER_CHANGED=$(date -u +%Y-%m-%dT%H:%M:%SZ) STUB_ASLEEP='echo 99999999-2222 > "$TMPD_STUB/table-id"' run "$TMPD/cfg.json" --run-id r1
refused "nor one made again while a start waits" "was deleted and made again during the wait"; [[ ! -e "$folder/claim.json" ]] || bad "a receipt for a table that is gone"
KEEP='' run "$TMPD/cfg.json" --run-id r1
STUB_TABLE_ID='' run "$TMPD/cfg.json" --run-id r1; refused "a table id that cannot be read is refused" "table id"
OLD_JQ=1 STUB_RUN_NOTHING=1 KEEP='' run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 ]] && grep -q '"action":"start"' "$AWS_LOG" && ok "no answer at all about a run is no run, with an old jq too" || bad "absent run ($rc): $out"
for raw in '[]' '{"Item":"x"}' '{"Item":{}}{"Item":{}}' 'text'; do
  STUB_RUN_EXISTS=1 STUB_RUN_RAW=$raw run "$TMPD/cfg.json" --run-id r1; refused "an answer that is no record ($raw) is refused" "cannot read the run checkpoint"
done
for v in none 1 3; do
  STUB_RUN_EXISTS=1 STUB_RUN_VERSION=$v run "$TMPD/cfg.json" --run-id r1; refused "a run of another version ($v) is refused" "another version of Muster"
done
for change in account region storage processing mode runId control target; do
  cp "$folder/claim.json" "$TMPD/good.json"
  jq -c --arg k "$change" '.[$k] = "other"' "$TMPD/good.json" > "$folder/claim.json"
  STUB_RUN_EXISTS=1 run "$TMPD/cfg.json" --run-id r1; refused "a receipt with another $change is refused" "is not for this run"
  cp "$TMPD/good.json" "$folder/claim.json"
done
# Only a run id the caller names may use a receipt that is already there.
cat > "$TMPD/bin/date" <<'EOS'
#!/usr/bin/env bash
[[ -n "${STUB_STAMP:-}" && "$*" == "-u +%Y%m%d%H%M%S" ]] && { echo "$STUB_STAMP"; exit 0; }
exec -a date "$REAL_DATE" "$@"
EOS
REAL_DATE=$(type -ap date | grep -v "^$TMPD" | head -1); export REAL_DATE; chmod +x "$TMPD/bin/date"
KEEP='' STUB_STAMP=20260101000000 run "$TMPD/cfg.json"; [[ $rc -eq 0 && -f "$MUSTER_REBUILD_STATE/muster-dev-rebuild-20260101000000/claim.json" ]] || bad "default run id ($rc): $out"
STUB_STAMP=20260101000000 run "$TMPD/cfg.json"; refused "a second start in the same second does not take the first one's run" "another start took the run id"
KEEP=1 STUB_RUN_EXISTS=1 STUB_STAMP=20260101000000 run "$TMPD/cfg.json"; refused "nor once that run exists" "another start took the run id"
# And of two that both saw no receipt, the one that comes second to save it stops.
cat > "$TMPD/bin/ln" <<'EOS'
#!/usr/bin/env bash
[[ -z "${STUB_BEATEN:-}" ]] || echo '{"theirs":true}' > "$2"
exec -a ln "$REAL_LN" "$@"
EOS
REAL_LN=$(type -ap ln | grep -v "^$TMPD" | head -1); export REAL_LN; chmod +x "$TMPD/bin/ln"
KEEP='' STUB_BEATEN=1 run "$TMPD/cfg.json" --run-id r1; refused "of two starts at once, the loser stops" "saved its receipt first"
[[ $(cat "$folder/claim.json") == '{"theirs":true}' && -z $(compgen -G "$folder/claim.*.json") ]] && ok "and leaves the winner's receipt alone" || bad "beaten receipt: $(ls "$folder")"
rm -f "$TMPD/bin/ln" "$TMPD/bin/date"
KEEP='' run "$TMPD/cfg.json" --run-id r1
for text in '' '{}' '{"token":"short"}'; do
  echo "$text" > "$folder/claim.json"; run "$TMPD/cfg.json" --run-id r1; refused "a damaged receipt ('$text') is refused, never replaced" "receipt"
done
KEEP='' STUB_RUN_EXISTS=1 run "$TMPD/cfg.json" --run-id r1; refused "a run whose receipt is not here is refused" "its receipt is not in"
run "$TMPD/cfg.json" --run-id r1 --state "$TMPD/elsewhere"
[[ $rc -eq 0 && -f "$TMPD/elsewhere/claim.json" && -f "$TMPD/elsewhere/compare.json" && ! -e "$folder/compare.json" ]] && ok "--state keeps the run's files in that folder" || bad "--state ($rc): $out"

mkdir -p "$TMPD/open" && chmod 777 "$TMPD/open"
KEEP='' run "$TMPD/cfg.json" --run-id r1 --state "$TMPD/open"; refused "a folder that others can write in is refused" "writable by no one else"
chmod 755 "$TMPD/open"; run "$TMPD/cfg.json" --run-id r1 --state "$TMPD/open"
[[ $rc -eq 0 && $(stat -c %a "$TMPD/open"/{claim,compare}.json | sort -u) == 600 && $(ls "$TMPD/open" | wc -l) == 2 ]] && ok "in a folder that others can read, no file of the run is readable" || bad "file modes ($rc): $(ls -la "$TMPD/open")"
STUB_NO_COMPARE=1 run "$TMPD/cfg.json" --run-id r1; refused "a comparison that cannot run is found before anything starts" "install the packages first"
# A runner deployed just now may still have an earlier one's invocation at work.
STUB_RUNNER_CHANGED=$(date -u -d '-1 minute' +%Y-%m-%dT%H:%M:%SZ) KEEP='' run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"until 16 minutes after the runner was deployed"* && $(grep -n "SLEEP [89]" "$AWS_LOG" | head -1 | cut -d: -f1) -lt $(grep -n "lambda invoke" "$AWS_LOG" | head -1 | cut -d: -f1) ]] &&
  ok "a new run waits for what an earlier runner still ran" || bad "runner wait ($rc): $out"
STUB_RUNNER_STATUS=UPDATE_IN_PROGRESS KEEP='' run "$TMPD/cfg.json" --run-id r1; refused "a runner being deployed is refused" "a deploy is under way"
STUB_RUNNER_CHANGED=None KEEP='' run "$TMPD/cfg.json" --run-id r1; refused "a runner whose last change cannot be read is refused" "cannot read when the rebuild runner last changed"

# ---- The proof: the runner is stopped, what it had running has ended, and only then is it asked.
export KEEP=''
before() { awk -v a="$1" -v b="$2" 'index($0, a) && !x { x = NR } index($0, b) { y = NR } END { exit !(x && y && x < y) }' "$AWS_LOG"; }
run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 ]] && before "--reserved-concurrent-executions 0" "SLEEP 9" && before "SLEEP 9" "compare-cli.ts" && [[ $(cat "$TMPD_STUB/runner") == 0 ]] &&
  ok "stops the runner, waits 16 minutes, then proves the table, and leaves the runner stopped" || bad "proof order ($rc): $(tail -8 "$AWS_LOG")"
grep -q "compare-cli.ts example-region-1 muster-dev-inventory-g1 muster-dev-inventory-g2 --control muster-dev-control --run-id r1 --claim $folder/claim.json --work $folder/work\.[A-Za-z0-9]*$" "$AWS_LOG" &&
  ok "the proof names the run, its control table and its receipt" || bad "proof call: $(grep compare-cli "$AWS_LOG")"
unproven() { [[ $rc -eq 1 && "$out" == *"$2"* && "$out" == *"NOT PROVEN"* && "$out" != *"rebuild: proven:"* ]] && ok "$1" || bad "$1 ($rc): $out"; }
STUB_COMPARE='{"equal":false,"problems":["a search entry is missing: X"],"differences":["differs: Y"]}' STUB_COMPARE_RC=1 run "$TMPD/cfg.json" --run-id r1
unproven "a table that is not what the run should have left ends with exit 1" "a search entry is missing: X"
[[ "$out" == *"differs: Y"* && -s "$folder/compare.json" ]] && ok "and names what is wrong" || bad "proof detail: $out"
STUB_COMPARE_ERR='no such module' run "$TMPD/cfg.json" --run-id r1; unproven "a comparison that breaks is no proof" "did not finish"
[[ "$out" != *"no such module"* && $(cat "$folder/compare.err") == "no such module" && "$out" == *"$folder/compare.err"* && $(stat -c %a "$folder/compare.err") == 600 ]] &&
  ok "what it said by accident is kept, and never printed" || bad "stray output: $out"
STUB_COMPARE_RAW='compare: cannot read the tables: ThrottlingException' STUB_COMPARE_RC=2 run "$TMPD/cfg.json" --run-id r1
unproven "one that could not read says why" "did not finish: compare: cannot read the tables: ThrottlingException"
own='{"run":{"runId":"r1","rebuilt":"muster-dev-inventory-g2","targetTableId":"11111111-2222-3333-4444-555555555555"},"equal":true}'
[[ $(cat "$folder/compare.err") == "compare: cannot read the tables: ThrottlingException" ]] && ok "and what it said is kept" || bad "kept output: $(cat "$folder/compare.err")"
STUB_COMPARE_RAW='some value' run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 1 && "$out" != *"some value"* && "$out" == *"$folder/compare.err"* && $(cat "$folder/compare.err") == "some value" ]] && ok "also when it is not shown" || bad "kept stdout ($rc): $out"
# A full disk: what cannot be copied stays where it is.
STUB_COMPARE_FULL=$folder STUB_COMPARE_RAW='some value' run "$TMPD/cfg.json" --run-id r1
left=$(compgen -G "$folder/work.*/compare.json")
[[ $rc -eq 1 && -n "$left" && $(cat "$left") == "some value" && "$out" == *"${left%/compare.json}"* && "$out" != *"some value"* ]] && ok "and when it cannot be copied" || bad "full disk ($rc): $left $out"
for raw in '' ' ' '{}' '[]' 'true' '{"equal":true}' "$own$own" "{\"equal\":false}$own" "${own/r1/r2}" "${own/g2/g3}" "${own/11111111/99999999}" "${own/true/\"true\"}"; do
  OLD_JQ=1 STUB_COMPARE_RAW="$raw" run "$TMPD/cfg.json" --run-id r1; unproven "nor is one whose whole answer is '$raw'" "did not finish"
  [[ ! -e "$folder/compare.json" ]] || bad "saved an answer that is none: $raw"
done
OLD_JQ=1 STUB_COMPARE_RAW="$own" run "$TMPD/cfg.json" --run-id r1; [[ $rc -eq 0 ]] && ok "the one whole answer about this run is" || bad "own answer ($rc): $out"
[[ -z $(compgen -G "$folder/work.*") ]] && ok "no temporary file of the comparison is left" || bad "left: $(ls "$folder")"
STUB_WOKEN=900 run "$TMPD/cfg.json" --run-id r1; unproven "a wait that was cut short is no proof" "the wait was cut short"
! grep -q compare-cli "$AWS_LOG" && ok "and nothing is compared after it" || bad "compared after a short wait"
STUB_WOKEN=850 STUB_RUNNER_CHANGED=$(date -u +%Y-%m-%dT%H:%M:%SZ) run "$TMPD/cfg.json" --run-id r1; refused "nor does a run start after one" "the wait was cut short"
STUB_WOKEN=800 STUB_MODIFIED=$(date -u +%s) run "$TMPD/cfg.json" --run-id r1; refused "nor when the workers were waited for" "the wait was cut short"
STUB_WOKEN=850 STUB_TODOSWEEP_CHANGED=$(date -u +%s) run "$TMPD/cfg.json" --run-id r1; refused "nor when a sweep was" "the wait was cut short"
for code in 1 2; do STUB_COMPARE_RC=$code run "$TMPD/cfg.json" --run-id r1; unproven "nor one that says equal but exits $code" "did not finish"; done
STUB_NO_STOP=1 run "$TMPD/cfg.json" --run-id r1; unproven "a runner that does not stop is no proof" "cannot stop the runner"
! grep -q compare-cli "$AWS_LOG" && ok "and is not asked for one" || bad "compared anyway"
# While it waits: someone sets the runner going again, the stack is another's, or another target.
for what in 'echo 4 > "$TMPD_STUB/runner"' 'echo processing > "$DEPLOYED/foreign"' 'echo processing > "$DEPLOYED/again"' 'date -u +%Y-%m-%dT%H:%M:%SZ > "$TMPD_STUB/runner-changed"'; do
  STUB_ASLEEP="$what" run "$TMPD/cfg.json" --run-id r1; rm -f "$DEPLOYED"/{foreign,again}
  unproven "a change during the wait ($what) is no proof" "changed during the wait"
  ! grep -q compare-cli "$AWS_LOG" || bad "compared anyway after $what"
done
STUB_RUNNER_CHANGED=$(date -u -d '-10 seconds' +%Y-%m-%dT%H:%M:%SZ) STUB_ASLEEP='date -u +%Y-%m-%dT%H:%M:%SZ > "$TMPD_STUB/runner-changed"' run "$TMPD/cfg.json" --run-id r1
refused "a runner deployed again during that wait is refused" "changed during the wait"; rm -f "$TMPD_STUB/runner-changed"
# Asked again once the run is done: from its record, since its runner cannot answer.
export KEEP=1
again() { STUB_RUN_EXISTS=1 STUB_RUN_PHASE=done run "$TMPD/cfg.json" --run-id r1; }
KEEP='' run "$TMPD/cfg.json" --run-id r1
STUB_RUNNER_RESERVED=0 again
[[ $rc -eq 0 && ! -f "$INVOKES" && "$out" == *"report orphaned-review: R0"* && "$out" == *"done before"*"proven:"* ]] &&
  ok "a finished run is proven again without its runner" || bad "proven again ($rc): $out"
for r in 0 1; do
  STUB_RUNNER_RESERVED=$r again
  [[ $rc -eq 0 ]] && before "--reserved-concurrent-executions 0" "SLEEP 960" && before "SLEEP 960" "compare-cli.ts" &&
    ok "after the whole wait again, whether or not the runner (at $r) was stopped before" || bad "wait again at $r ($rc): $out"
done
KEEP='' STUB_RUNNER_RESERVED=0 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"setting its reserved concurrency to 1"* ]] && before "--reserved-concurrent-executions 1" "lambda invoke" && ok "a new run sets a stopped runner going" || bad "start stopped ($rc): $out"
STUB_RUN_EXISTS=1 STUB_RUNNER_RESERVED=0 run "$TMPD/cfg.json" --run-id r1; refused "a run under way that someone stopped is not set going" "find out who stopped it"
export KEEP=''

# ---- Restore mode (ADR-0018): the checkpoint is in the fresh control copy; a finished stage exits 3.
cfg dev '.rebuild.mode = "restore" | .rebuild.restore = {stage: "observations", observationsGeneration: 2, controlGeneration: 2}'
STUB_MODE=restore STUB_STAGE=observations STUB_ITEMS=50000000 STUB_INVOKE=awaiting run "$TMPD/cfg.json" --run-id rs1
[[ $rc -eq 3 && "$out" == *"deploy the restore's inventory stage"* && "$out" == *"report parked-without-review: P1"* ]] &&
  ok "a restore stage that is finished exits 3 and names the next stage" || bad "restore awaiting ($rc): $out"
grep -q 'get-item.*--table-name muster-dev-control-g2' "$AWS_LOG" && ! grep -q 'get-item.*--table-name muster-dev-control ' "$AWS_LOG" &&
  ok "a restore reads its checkpoint from the fresh control copy" || bad "restore checkpoint table"
[[ "$out" != *"--confirm"* ]] && ! grep -q NumberOfObjects "$AWS_LOG" && ok "a restore leaves the estimate to restore.sh" || bad "restore estimate"
STUB_MODE=restore STUB_STAGE=observations STUB_UNCOPIED=5 STUB_INVOKE=awaiting run "$TMPD/cfg.json" --run-id rs2
[[ $rc -eq 3 ]] && ! grep -q 'index-name byArchivePending' "$AWS_LOG" && ok "a restore's observations stage does not drain (restore.sh owns that)" || bad "restore drain obs ($rc)"
STUB_MODE=repair run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"in repair mode"* && ! -f "$INVOKES" ]] && ok "a mode that disagrees with the deployed runner exits 2" || bad "restore mode mismatch ($rc)"
STUB_MODE=restore STUB_STAGE=inventory run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"in the inventory stage"* && ! -f "$INVOKES" ]] && ok "a stage that disagrees with the deployed runner exits 2" || bad "restore stage mismatch ($rc)"
cfg dev '.rebuild.mode = "restore" | .rebuild.restore = {stage: "inventory", observationsGeneration: 2, controlGeneration: 2}'
STUB_MODE=restore STUB_STAGE=inventory STUB_TARGET_COUNT=1 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"needs a fresh inventory generation"* && ! -f "$INVOKES" ]] && ok "a restore into a non-empty target is refused" || bad "restore target ($rc)"
STUB_MODE=restore STUB_STAGE=inventory STUB_UNCOPIED=5 run "$TMPD/cfg.json" --run-id rs3
[[ $rc -eq 0 ]] && ! grep -q 'index-name byArchivePending' "$AWS_LOG" && ok "a restore's inventory stage does not drain either" || bad "restore drain inv ($rc): $out"
grep -q "compare-cli.ts example-region-1 --rebuilt-only muster-dev-inventory-g2 --restore --control muster-dev-control-g2 --run-id rs3 " "$AWS_LOG" &&
  ok "a restored table is proven alone, against the fresh control table" || bad "restore proof: $(grep compare-cli "$AWS_LOG")"
cfg dev

# ---- smoke-rebuild.sh: refusals happen before any deploy.
# deployed [EDIT]: the stacks are as s.json, so edited, leaves them.
deployed() { rm -f "$DEPLOYED"/*; jq "${1:-.}" "$TMPD/s.json" | tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json > /dev/null; }
srun() { rm -f "$INVOKES" "$TMPD_STUB"/*; : > "$AWS_LOG"; out=$(bash "$SMOKE" "$TMPD/s.json" 2>&1); rc=$?; }
scfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012", removalPolicy: "destroy", processing: {enabled: true}}' | jq "${2:-.}" > "$TMPD/s.json"; deployed; }
out=$(bash "$SMOKE" --help); [[ $? -eq 0 && "$out" == *"whole cycle"* ]] && ok "smoke-rebuild --help prints usage" || bad "smoke-rebuild --help"
scfg prod; srun; [[ $rc -eq 2 && "$out" == *"SMOKE_CONFIRM=prod"* ]] && ! grep -q 'cdk deploy' "$AWS_LOG" && ok "smoke-rebuild refuses prod" || bad "smoke prod ($rc)"
scfg dev '.processing.enabled = false'; srun; [[ $rc -eq 2 && "$out" == *"nothing to rebuild"* ]] && ok "smoke-rebuild refuses without processing" || bad "smoke processing ($rc)"
scfg dev '.processing.paused = true'; srun; [[ $rc -eq 2 && "$out" == *"already pauses"* ]] && ok "smoke-rebuild refuses an already paused config" || bad "smoke paused ($rc)"
scfg dev '.rebuild = {enabled: true}'; srun; [[ $rc -eq 2 && "$out" == *"already enables a rebuild"* ]] && ok "smoke-rebuild refuses a config with a rebuild" || bad "smoke rebuild ($rc)"
scfg dev; STUB_ACCOUNT=999999999999 srun; [[ $rc -eq 2 && "$out" == *"999999999999"* ]] && ok "smoke-rebuild refuses another account" || bad "smoke account ($rc)"
scfg prod; SMOKE_CONFIRM=prod srun
[[ $rc -eq 2 && "$out" == *"VERIFY_CONFIRM=prod"* ]] && ! grep -q PNPM "$AWS_LOG" && ok "smoke-rebuild asks for VERIFY_CONFIRM up front in prod" || bad "smoke verify confirm ($rc): $out"
scfg dev; STUB_TARGET_LEFT=1 srun
[[ $rc -eq 2 && "$out" == *"table muster-dev-inventory-g2 exists"* ]] && ! grep -q PNPM "$AWS_LOG" && ok "smoke-rebuild refuses a target table left by an earlier cycle" || bad "smoke left table ($rc): $out"
scfg dev '.inventory = {tableGeneration: 2, retainedGenerations: [1]}'
STUB_TARGET_LEFT=1 srun
[[ $rc -eq 2 && "$out" == *"table muster-dev-inventory-g3 exists"* ]] && ok "smoke-rebuild checks the generation it would create" || bad "smoke left table g3 ($rc): $out"
scfg dev; STUB_TARGET_ERR=1 srun
[[ $rc -eq 2 && "$out" == *"cannot tell whether muster-dev-inventory-g2 exists"* ]] && ! grep -q PNPM "$AWS_LOG" && ok "smoke-rebuild refuses when it cannot read the target table" || bad "smoke table error ($rc): $out"
scfg dev; STUB_RUNNER_LOGS=1 bash "$SMOKE" --preflight "$TMPD/s.json" > "$TMPD/o" 2>&1
[[ $? -eq 0 ]] && ! grep -q 'log-group' "$AWS_LOG" && ok "smoke-rebuild does not mind an earlier runner's log group" || bad "smoke logs: $(cat "$TMPD/o")"

# Something is called a leftover, with the guide's deletion steps, only on positive proof that an
# earlier rebuild of this deployment made it. A same-named table without that proof is not ours: the run stops without suggesting deletion.
P=arn:aws:cloudformation:example-region-1:123456789012:stack
scfg dev; STUB_TARGET_LEFT=1 STUB_TAG_TARGET=g2 STUB_TAG_STACK="$P/muster-dev-storage/s1" srun
[[ $rc -eq 2 && "$out" == *"earlier, discarded rebuild of this deployment; delete it"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "a tagged target of this deployment's earlier rebuild is named a leftover" || bad "tagged leftover ($rc): $out"
for tags in "STUB_TAG_TARGET=None STUB_TAG_STACK=None" "STUB_TAG_TARGET=g2 STUB_TAG_STACK=$P/muster-dev-storage/OTHER" \
            "STUB_TAG_TARGET=g3 STUB_TAG_STACK=$P/muster-dev-storage/s1"; do
  scfg dev; env $tags STUB_TARGET_LEFT=1 bash "$SMOKE" "$TMPD/s.json" > "$TMPD/o" 2>&1; rc=$?; out=$(cat "$TMPD/o")
  [[ $rc -eq 2 && "$out" == *"will not call it a leftover"* && "$out" != *"delete it ("* ]] &&
    ok "a same-named table without matching tags ($tags) is not called a leftover" || bad "untagged table ($rc): $out"
done
# The paused deploy redeploys the whole storage stack, so every table family is checked.
scfg dev '.control = {tableGeneration: 1}'
deployed '.control = {tableGeneration: 2, retainedGenerations: [1]}'; srun
[[ $rc -eq 2 && "$out" == *"control generations: the configuration names [1], the storage stack has [1 2]"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "smoke-rebuild refuses a configuration whose control generations lag the deployment" || bad "stale control ($rc): $out"
scfg dev '.observations = {tableGeneration: 1, retainedGenerations: [2]}'
deployed '.observations = {tableGeneration: 2, retainedGenerations: [1]}'; srun
[[ $rc -eq 2 && "$out" == *"live observations table: the configuration says muster-dev-observations, the deployed one is muster-dev-observations-g2"* ]] &&
  ok "smoke-rebuild refuses a configuration whose live observations table is not the deployed one" || bad "stale observations ($rc): $out"

# A configuration older than the deployment never names the live table as a leftover: the run
# stops before choosing a target, and before any deploy.
scfg dev; deployed '.inventory = {tableGeneration: 2, retainedGenerations: [1]}'; STUB_TARGET_LEFT=1 srun
[[ $rc -eq 2 && "$out" == *"has [1 2]"*"bring the configuration up to date"* && "$out" != *"leftover"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "smoke-rebuild refuses a configuration that lags the deployed generations" || bad "smoke stale config ($rc): $out"
scfg dev '.inventory = {tableGeneration: 1, retainedGenerations: [2]}'
deployed '.inventory = {tableGeneration: 2, retainedGenerations: [1]}'; srun
[[ $rc -eq 2 && "$out" == *"the deployed one is muster-dev-inventory-g2"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "smoke-rebuild refuses a configuration whose live generation is not the deployed one" || bad "smoke live mismatch ($rc): $out"
scfg dev; : > "$AWS_LOG"; out=$(bash "$SMOKE" --preflight "$TMPD/s.json" 2>&1); rc=$?
[[ $rc -eq 0 && "$out" == *"preflight passed: the configuration matches every deployed table generation"*"rebuild muster-dev-inventory-g1 into muster-dev-inventory-g2"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ! grep -qE 'update-|put-|delete-|create-|invoke' "$AWS_LOG" && ok "smoke-rebuild --preflight checks and changes nothing" || bad "smoke preflight ($rc): $out"
scfg dev; STUB_UNLISTED=storage srun
[[ $rc -eq 2 && "$out" == *"cannot list the tables of stack muster-dev-storage"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "smoke-rebuild stops when it cannot read the deployed tables" || bad "smoke stack read ($rc): $out"
for stack in storage ingestion archive processing; do
  scfg dev; STUB_FOREIGN=$stack srun
  [[ $rc -eq 2 && "$out" == *"stack muster-dev-$stack is not tagged as prefix muster, environment dev"* ]] && ! grep -q PNPM "$AWS_LOG" &&
    ok "smoke-rebuild refuses another installation's $stack stack of the same name" || bad "smoke foreign $stack ($rc): $out"
done
scfg dev; deployed '.processing.paused = true | .rebuild = {enabled: true, targetGeneration: 2}'; srun
[[ $rc -eq 2 && "$out" == *"but deployed is a repair runner (muster-dev-rebuild, 32 shards) filling muster-dev-inventory-g2"* ]] && ! grep -q PNPM "$AWS_LOG" &&
  ok "smoke-rebuild refuses while a rebuild runner is deployed" || bad "smoke runner deployed ($rc): $out"

# The original configuration goes back over this cycle's own work, and over nothing else.
mkdir -p "$TMPD/tmp"; kept() { compgen -G "$TMPD/tmp/*/paused.json" >/dev/null; }
scfg dev; TMPDIR="$TMPD/tmp" STUB_PART=paused STUB_STATE=Enabled STUB_RESERVED=1 STUB_TODOSWEEP_RESERVED=1 STUB_PROJSWEEP_RESERVED=1 srun
[[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed again"* && "$out" == *" passed, 1 failed"* ]] && cmp -s <(jq -S . "$DEPLOYED/storage.json") <(jq -S . "$TMPD/s.json") && ! kept &&
  ok "smoke-rebuild puts the original back after a paused deploy that stopped part way" || bad "smoke partial ($rc): $out"
scfg dev; TMPDIR="$TMPD/tmp" STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"; exit 1' srun
[[ $(grep -c 'config.json -s cdk deploy' "$AWS_LOG") == 2 && "$out" == *"ok   the original configuration is deployed again"* ]] && cmp -s <(jq -S . "$DEPLOYED/processing.json") <(jq -S . "$TMPD/s.json") &&
  ok "smoke-rebuild finishes a put-back that stopped part way" || bad "smoke half back ($rc): $out"
# Only that very function, role and table being gone counts, not another one's not-found answer.
rm -rf "$TMPD/tmp"; mkdir -p "$TMPD/tmp"
scfg dev; TMPDIR="$TMPD/tmp" STUB_GONE_FUNCTION=muster-dev-rebuild2 STUB_GONE_ROLE=other STUB_GONE_TABLE=muster-dev-inventory-g21 srun
[[ $rc -eq 1 && "$out" == *"FAIL the rebuild function is gone"*"could not tell"*"FAIL the rebuild role is gone"*"could not tell"*"FAIL the target table muster-dev-inventory-g2 is deleted"*"could not tell"* ]] &&
  ok "smoke-rebuild takes only an answer about its own runner and table for their being gone" || bad "smoke gone ($rc): $out"
# A role's name can hold characters that a table's cannot.
scfg dev; TMPDIR="$TMPD/tmp" STUB_GONE_ROLE=muster-dev-rebuild-role+old srun
[[ $rc -eq 1 && "$out" == *"ok   the rebuild function is gone"* && "$out" == *"FAIL the rebuild role is gone"*"could not tell"* ]] && ok "nor is a role gone because a longer-named one is" || bad "smoke longer role ($rc): $out"
scfg dev; STUB_GONE_TARGET=muster-dev-inventory-g21 srun
[[ $rc -eq 2 && "$out" == *"cannot tell whether muster-dev-inventory-g2 exists"* ]] && ok "also before it starts" || bad "smoke gone before ($rc): $out"
rm -rf "$TMPD/tmp"; mkdir -p "$TMPD/tmp"
scfg dev; jq '.inventory = {tableGeneration: 3, retainedGenerations: [1]}' "$TMPD/s.json" > "$TMPD/other.json"
TMPDIR="$TMPD/tmp" STUB_INTRUDER="$TMPD/other.json" srun
[[ $rc -eq 1 && "$out" == *"NOTHING WAS PUT BACK"* ]] && cmp -s "$DEPLOYED/storage.json" "$TMPD/other.json" && kept && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" &&
  ok "smoke-rebuild does not deploy over someone else's deploy, and keeps its files" || bad "smoke intruder ($rc): $out"
# Nor over stacks it cannot read, or that are no longer this installation's.
for mark in unreadable:storage unlisted:storage foreign:archive; do
  scfg dev; TMPDIR="$TMPD/tmp" STUB_WHEN='PNPM paused.json *cdk deploy*' STUB_DO="echo ${mark#*:} > \"\$DEPLOYED/${mark%:*}\"" srun
  [[ $rc -eq 1 && "$out" == *"PROCESSING MAY STILL BE PAUSED. Finish by hand"* ]] && kept && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" &&
    ok "smoke-rebuild puts nothing back while a stack is $mark" || bad "smoke $mark ($rc): $out"
done
# What is deployed is read again right before the first deploy, once nothing slow is left to do.
scfg dev; TMPDIR="$TMPD/tmp" STUB_WHEN='PNPM paused.json *cdk synth*' STUB_DO='tee "$DEPLOYED"/{storage,processing}.json < "$OTHER" > /dev/null' OTHER="$TMPD/other.json" srun
[[ $rc -eq 2 && "$out" == *"what is deployed changed since the first check"*"nothing was changed"* ]] && cmp -s "$DEPLOYED/storage.json" "$TMPD/other.json" && ! grep -q 'cdk deploy' "$AWS_LOG" &&
  ok "smoke-rebuild deploys nothing over a switch that came in after its first check" || bad "smoke late switch ($rc): $out"
scfg dev; STUB_WHEN='PNPM paused.json *cdk synth*' STUB_DO='echo archive > "$DEPLOYED/foreign"' srun
[[ $rc -eq 2 && "$out" == *"cannot be read again"* ]] && ! grep -q 'cdk deploy' "$AWS_LOG" && ok "nor once a stack is another installation's" || bad "smoke late owner ($rc): $out"
scfg dev; STUB_SYNTH_FAIL=paused srun
[[ $rc -eq 2 && "$out" == *"could not be synthesized; nothing was changed"* ]] && ! grep -q 'cdk deploy' "$AWS_LOG" && ok "smoke-rebuild pauses nothing it could not synthesize" || bad "smoke synth ($rc): $out"
# Each deploy uses the result that was synthesized before its check.
scfg dev; srun
awk '/-s cdk synth / { match($0, /--output [^ ]+/); s[++n] = substr($0, RSTART + 9, RLENGTH - 9) } /-s cdk deploy / { d++; if (index($0, "--app " s[d] " ") == 0) bad = 1 } END { exit !(n == 2 && d == 2 && !bad) }' "$AWS_LOG" &&
  ok "smoke-rebuild deploys what it synthesized before the check" || bad "smoke assemblies: $(grep 'cdk ' "$AWS_LOG")"
scfg dev; STUB_CHECK_RC=1 srun
[[ $rc -eq 2 && "$out" == *"$TMPD/s.json is not valid: namePrefix is not valid"* ]] && ! grep -qv '^CHECK ' "$AWS_LOG" && ok "smoke-rebuild reads nothing from a configuration that is not valid" || bad "smoke invalid ($rc): $out"
for stack in ingestion archive; do
  scfg dev; STUB_BOUND="$stack=(.Resources[] | .Properties.Environment.Variables? | select(.MUSTER_OBSERVATIONS_TABLE?) | .MUSTER_OBSERVATIONS_TABLE) = \"muster-dev-observations-g7\"" srun
  [[ $rc -eq 2 && "$out" == *"observations table in use: the configuration gives the $stack stack [muster-dev-observations], its functions use [muster-dev-observations-g7]"* ]] && ! grep -q PNPM "$AWS_LOG" &&
    ok "smoke-rebuild refuses while the $stack stack uses another table" || bad "smoke bound $stack ($rc): $out"
done
scfg dev; TMPDIR="$TMPD/tmp" STUB_WHEN='PNPM paused.json *cdk deploy*' STUB_DO='echo storage > "$DEPLOYED/again"' srun
[[ $rc -eq 1 && "$out" == *"NOTHING WAS PUT BACK"* ]] && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" && ok "smoke-rebuild puts nothing back over an installation that was made again" || bad "smoke again ($rc): $out"
# A check that fails after the original went back keeps this cycle's files.
rm -rf "$TMPD/tmp"; mkdir -p "$TMPD/tmp"
scfg dev; TMPDIR="$TMPD/tmp" STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='echo UPDATE_ROLLBACK_FAILED > "$DEPLOYED/status-storage"' srun
[[ $rc -eq 1 && "$out" == *"FAIL what is deployed is the original configuration"*"kept in $TMPD/tmp/"* ]] && kept && ok "smoke-rebuild keeps its files when it cannot confirm what it put back" || bad "smoke unconfirmed ($rc): $out"
# With fipsEndpoints, every AWS call uses them.
: > "$TMPD/fips.log"; scfg dev '.fipsEndpoints = true'; out=$(FIPS_LOG="$TMPD/fips.log" bash "$SMOKE" --preflight "$TMPD/s.json" 2>&1)
[[ -s "$TMPD/fips.log" ]] && ! grep -q '^no ' "$TMPD/fips.log" && ok "smoke-rebuild uses the FIPS endpoints throughout" || bad "smoke fips: $(grep '^no ' "$TMPD/fips.log" | head -3)"

[[ ! -s "$UNKNOWN" ]] && ok "every AWS call the scripts made is one these tests know" || bad "unknown AWS calls: $(sort -u "$UNKNOWN" | head -5)"
if [[ $fails -eq 0 ]]; then echo "PASS rebuild scripts"; else echo "FAIL rebuild scripts ($fails)"; exit 1; fi
