#!/usr/bin/env bash
# Tests for scripts/rebuild.sh and scripts/smoke-rebuild.sh. Offline: aws and pnpm are stubs on PATH.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$HERE/rebuild.sh"
SMOKE="$HERE/smoke-rebuild.sh"
TMPD="$(mktemp -d)"; trap 'rm -rf "$TMPD"' EXIT
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }

mkdir -p "$TMPD/bin"
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  *RebuildMode*) echo "${STUB_MODE:-None}" ;;
  *RestoreStage*) echo "${STUB_STAGE:-None}" ;;
  *RestoreControlTable*) echo "muster-dev-control-g2" ;;
  *RebuildFunctionName*) echo "${STUB_FUNCTION-muster-dev-rebuild}" ;;
  *WorkerFunctionName*) echo "muster-dev-processworker" ;;
  *RebuildTargetTable*) echo "muster-dev-inventory-g2" ;;
  *RebuildShards*) echo "${STUB_SHARDS:-1}" ;;
  *ObservationsTableName*) echo "muster-dev-observations" ;;
  *EvidenceBucketName*) echo "muster-dev-evidence" ;;
  *ControlTableName*) echo "muster-dev-control" ;;
  *"OutputKey=='Paused'"*) echo "${STUB_PAUSED:-true}" ;;
  *list-event-source-mappings*) printf '%s\t%s\n' "${STUB_STATE:-Disabled}" "${STUB_MODIFIED:-2020-01-01T00:00:00.000+00:00}" ;;
  *RemergeFunctionName*) echo "${STUB_REMERGE:-muster-dev-remerge}" ;;
  *TodoSweepFunctionName*)
    [[ -n "${STUB_TODOSWEEP_FAIL:-}" ]] && { echo "An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded" >&2; exit 254; }
    echo "${STUB_TODOSWEEP-muster-dev-todosweep}" ;;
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
  *describe-stack-resources*) printf 'UPDATE_COMPLETE\t2020-01-01T00:00:00.000+00:00\n' ;;
  *get-function-concurrency*) echo "${STUB_RESERVED:-0}" ;;
  *NumberOfObjects*) echo "${STUB_OBJECTS:-10.0}" ;;
  *"s3api list-objects-v2"*) printf '%b\n' "${STUB_LISTED:-7}" ;;
  *get-metric-statistics*remerge*) echo "${STUB_REMERGE_BUSY:-0.0}" ;;
  *get-metric-statistics*todosweep*) echo "${STUB_TODOSWEEP_BUSY:-0.0}" ;;
  *get-metric-statistics*) echo "${STUB_BUSY:-0.0}" ;;
  *"dynamodb get-item"*) [[ -n "${STUB_RUN_EXISTS:-}" ]] && echo "{\"Item\":{\"phase\":{\"S\":\"views\"},\"shards\":{\"N\":\"${STUB_RUN_SHARDS:-1}\"}}}" || echo '{}' ;;
  *"dynamodb scan"*) echo "${STUB_TARGET_COUNT:-0}" ;;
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
  *) exit 0 ;;
esac
EOF
printf '#!/usr/bin/env bash\necho "PNPM $*" >> "$AWS_LOG"\nexit 0\n' > "$TMPD/bin/pnpm"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TMPD/bin/sleep"
chmod +x "$TMPD/bin/aws" "$TMPD/bin/pnpm" "$TMPD/bin/sleep"
mkdir -p "$TMPD/stubstate"
export PATH="$TMPD/bin:$PATH" AWS_LOG="$TMPD/aws.log" INVOKES="$TMPD/invokes" TMPD_STUB="$TMPD/stubstate"
cfg() { # cfg ENVIRONMENT [jq-edit]
  jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012",
    removalPolicy: "destroy", processing: {enabled: true, paused: true}, rebuild: {enabled: true, targetGeneration: 2, shards: 1}}' |
    jq "${2:-.}" > "$TMPD/cfg.json"
}
run() { rm -f "$INVOKES" "$TMPD_STUB"/*; : > "$AWS_LOG"; out=$(bash "$SCRIPT" "$@" 2>&1); rc=$?; }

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
STUB_TODOSWEEP_FAIL=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"cannot read TodoSweepFunctionName"* && ! -f "$INVOKES" ]] &&
  ok "a failed read of the to-do sweep's name is refused, not taken for 'not deployed'" || bad "sweep read failure ($rc)"
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_RESERVED_AFTER=1 run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1"* && ! -f "$INVOKES" ]] &&
  ok "a to-do sweep unpaused during the wait is refused" || bad "sweep unpaused during wait ($rc)"
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_CHANGED_AFTER=$(($(date -u +%s) + 5)) run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"to-do sweep changed during the wait"* && ! -f "$INVOKES" ]] &&
  ok "a to-do sweep changed by a deploy during the wait is refused" || bad "sweep changed during wait ($rc)"
STUB_TODOSWEEP=None run "$TMPD/cfg.json"
[[ $rc -eq 0 ]] && ! grep -q 'todosweep' "$AWS_LOG" && ok "a deployment without the to-do sweep skips its checks" || bad "no sweep ($rc)"
STUB_TARGET_COUNT=1 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"is not empty"* && ! -f "$INVOKES" ]] && ok "a non-empty target is refused for a new run" || bad "target ($rc)"
STUB_ITEMS=50000000 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"--confirm"* && ! -f "$INVOKES" ]] && ok "an estimate above the limit needs --confirm" || bad "estimate ($rc)"
STUB_ITEMS=50000000 run "$TMPD/cfg.json" --confirm; [[ $rc -eq 0 ]] && ok "--confirm proceeds" || bad "--confirm ($rc)"
STUB_OBJECTS=50000000.0 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"at most 50000000 decisions"* ]] && ok "archived decisions count toward the estimate, not just hot items" || bad "archive estimate ($rc): $out"
STUB_OBJECTS=-1 run "$TMPD/cfg.json"; [[ "$out" == *"at most 1000 decisions"* ]] && grep -q "s3api list-objects-v2" "$AWS_LOG" && ok "a bucket without the metric is counted by listing" || bad "listing fallback: $out"
STUB_OBJECTS=-1 STUB_ITEMS=5 STUB_LISTED='1000\n1' run "$TMPD/cfg.json"; [[ "$out" == *"at most 1001 decisions"* ]] && ok "a listing over several pages adds up its page counts" || bad "multi-page listing: $out"

run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"done."* && "$out" == *"report orphaned-review: R1"* && $(wc -l < "$INVOKES") == 2 ]] && ok "invokes until done and prints reports" || bad "done ($rc): $out"
grep -q '"action":"start","runId":"r1","shard":0' "$AWS_LOG" && grep -q '"action":"continue","runId":"r1","shard":0' "$AWS_LOG" &&
  ok "starts, then continues the same run" || bad "actions"
STUB_RUN_EXISTS=1 run "$TMPD/cfg.json" --run-id r1
[[ $rc -eq 0 && "$out" == *"resuming run r1 at phase views"* ]] && ! grep -q '"action":"start"' "$AWS_LOG" && ! grep -q 'dynamodb scan' "$AWS_LOG" &&
  ok "resumes an existing run without the fresh-table check" || bad "resume ($rc)"
STUB_INVOKE=stopped run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"STOPPED in phase identity: claimed twice"* ]] && ok "a stopped run exits 1 with its reason" || bad "stopped ($rc)"
STUB_INVOKE=error run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"boom"* && "$out" == *"giving up"* && $(wc -l < "$INVOKES") == 4 ]] && ok "retries a failing start, then gives up" || bad "error ($rc)"
STUB_INVOKE=later-error run "$TMPD/cfg.json"; [[ $rc -eq 1 && "$out" == *"shard 0 failed (4 in a row): shard boom"* && "$out" == *"giving up"* && $(wc -l < "$INVOKES") == 5 ]] && ok "retries a failing shard each round, then gives up" || bad "shard error ($rc): $out"
STUB_SHARDS=2 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"deployed runner has 2 shards"* && ! -f "$INVOKES" ]] && ok "a configuration that disagrees with the deployed runner exits 2" || bad "deployed shards ($rc)"
STUB_RUN_EXISTS=1 STUB_RUN_SHARDS=4 run "$TMPD/cfg.json" --run-id r1; [[ $rc -eq 2 && "$out" == *"started with 4 shards"* && ! -f "$INVOKES" ]] && ok "resuming a run started with another shard count exits 2" || bad "resume shards ($rc)"
cfg dev '.rebuild.shards = 3'
STUB_SHARDS=3 run "$TMPD/cfg.json" --run-id r3
[[ $rc -eq 0 && "$out" == *"3 shard(s)"* ]] && for i in 0 1 2; do grep -q "\"action\":\"continue\",\"runId\":\"r3\",\"shard\":$i" "$AWS_LOG" || false; done &&
  ok "invokes every shard of the run" || bad "shards ($rc): $out"
cfg dev '.rebuild.shards = 0'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"rebuild.shards"* ]] && ok "a bad shard count exits 2" || bad "shard count ($rc)"

# ---- Restore mode (ADR-0018): the checkpoint is in the fresh control copy; a finished stage exits 3.
cfg dev '.rebuild.mode = "restore" | .rebuild.restore = {stage: "observations"}'
STUB_MODE=restore STUB_STAGE=observations STUB_ITEMS=50000000 STUB_INVOKE=awaiting run "$TMPD/cfg.json" --run-id rs1
[[ $rc -eq 3 && "$out" == *"deploy the restore's inventory stage"* && "$out" == *"report parked-without-review: P1"* ]] &&
  ok "a restore stage that is finished exits 3 and names the next stage" || bad "restore awaiting ($rc): $out"
grep -q 'get-item.*--table-name muster-dev-control-g2' "$AWS_LOG" && ! grep -q 'get-item.*--table-name muster-dev-control ' "$AWS_LOG" &&
  ok "a restore reads its checkpoint from the fresh control copy" || bad "restore checkpoint table"
[[ "$out" != *"--confirm"* ]] && ! grep -q NumberOfObjects "$AWS_LOG" && ok "a restore leaves the estimate to restore.sh" || bad "restore estimate"
STUB_MODE=repair run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"in repair mode"* && ! -f "$INVOKES" ]] && ok "a mode that disagrees with the deployed runner exits 2" || bad "restore mode mismatch ($rc)"
STUB_MODE=restore STUB_STAGE=inventory run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"in the inventory stage"* && ! -f "$INVOKES" ]] && ok "a stage that disagrees with the deployed runner exits 2" || bad "restore stage mismatch ($rc)"
cfg dev '.rebuild.mode = "restore" | .rebuild.restore = {stage: "inventory"}'
STUB_MODE=restore STUB_STAGE=inventory STUB_TARGET_COUNT=1 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"needs a fresh inventory generation"* && ! -f "$INVOKES" ]] && ok "a restore into a non-empty target is refused" || bad "restore target ($rc)"
cfg dev

# ---- smoke-rebuild.sh: refusals happen before any deploy.
srun() { : > "$AWS_LOG"; out=$(bash "$SMOKE" "$TMPD/s.json" 2>&1); rc=$?; }
scfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012", removalPolicy: "destroy", processing: {enabled: true}}' | jq "${2:-.}" > "$TMPD/s.json"; }
out=$(bash "$SMOKE" --help); [[ $? -eq 0 && "$out" == *"whole cycle"* ]] && ok "smoke-rebuild --help prints usage" || bad "smoke-rebuild --help"
scfg prod; srun; [[ $rc -eq 2 && "$out" == *"SMOKE_CONFIRM=prod"* ]] && ! grep -q 'cdk deploy' "$AWS_LOG" && ok "smoke-rebuild refuses prod" || bad "smoke prod ($rc)"
scfg dev '.processing.enabled = false'; srun; [[ $rc -eq 2 && "$out" == *"nothing to rebuild"* ]] && ok "smoke-rebuild refuses without processing" || bad "smoke processing ($rc)"
scfg dev '.processing.paused = true'; srun; [[ $rc -eq 2 && "$out" == *"already pauses"* ]] && ok "smoke-rebuild refuses an already paused config" || bad "smoke paused ($rc)"
scfg dev '.rebuild = {enabled: true}'; srun; [[ $rc -eq 2 && "$out" == *"already enables a rebuild"* ]] && ok "smoke-rebuild refuses a config with a rebuild" || bad "smoke rebuild ($rc)"
scfg dev; STUB_ACCOUNT=999999999999 srun; [[ $rc -eq 2 && "$out" == *"999999999999"* ]] && ok "smoke-rebuild refuses another account" || bad "smoke account ($rc)"

if [[ $fails -eq 0 ]]; then echo "PASS rebuild scripts"; else echo "FAIL rebuild scripts ($fails)"; exit 1; fi
