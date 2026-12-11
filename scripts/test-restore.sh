#!/usr/bin/env bash
# Tests for scripts/restore.sh and scripts/smoke-restore.sh. Offline: aws, pnpm, sleep and
# rebuild.sh are stubs; restore.sh runs from a copy beside the stub rebuild.sh.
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
cp "$HERE/restore.sh" "$TMPD/tree/scripts/restore.sh"
SCRIPT="$TMPD/tree/scripts/restore.sh"
SMOKE="$HERE/smoke-restore.sh"
# The stub runner: the observations stage ends waiting for the inventory stage (exit 3).
cat > "$TMPD/tree/scripts/rebuild.sh" <<'EOF'
#!/usr/bin/env bash
echo "REBUILD $(jq -r .rebuild.restore.stage "$1") $*" >> "$AWS_LOG"
echo "rebuild: 4 shard(s)"
if [[ $(jq -r .rebuild.restore.stage "$1") == observations ]]; then echo "rebuild: this stage is finished"; exit "${STUB_OBS_RC:-3}"; fi
echo "rebuild: done."; exit "${STUB_INV_RC:-0}"
EOF
cat > "$TMPD/bin/aws" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$AWS_LOG"
count() { local n; n=$(($(cat "$STUBS/$1" 2>/dev/null || echo 0) + 1)); echo "$n" > "$STUBS/$1"; echo "$n"; }
case "$*" in
  *get-caller-identity*) echo "${STUB_ACCOUNT:-123456789012}" ;;
  *EvidenceBucketName*) echo "muster-dev-evidence" ;;
  *RebuildFunctionName*) [[ -n "${STUB_RUNNER_GONE:-}" ]] && echo None || echo "muster-dev-rebuild" ;;
  *RestoreStage*) echo "${STUB_DEPLOYED_STAGE:-None}" ;;
  *InventoryTableName*) echo "${STUB_LIVE_INVENTORY:-muster-dev-inventory-g1}" ;;
  *RemergeFunctionName*) echo "${STUB_REMERGE:-None}" ;;
  *TodoSweepFunctionName*)
    case "${STUB_TODOSWEEP:-None}" in
      FAIL) echo "An error occurred (Throttling) when calling the DescribeStacks operation: Rate exceeded" >&2; exit 254 ;;
      GONE) echo "An error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id muster-dev-processing does not exist" >&2; exit 254 ;;
      *) echo "${STUB_TODOSWEEP:-None}" ;;
    esac ;;
  *ProjectionSweepFunctionName*) echo "${STUB_PROJSWEEP:-None}" ;;
  *DecisionArchiveFunctionName*) echo "${STUB_ARCHIVE:-None}" ;;
  *get-metric-statistics*decisionarchive*) [[ $(count archivebusy) -le ${STUB_ARCHIVE_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-function-concurrency*decisionarchive*) echo "${STUB_ARCHIVE_RESERVED:-0}" ;;
  *describe-stack-resources*decisionarchive*) printf 'UPDATE_COMPLETE\t%s\n' "${STUB_ARCHIVE_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *get-metric-statistics*projectionsweep*) echo 0.0 ;;
  *get-function-concurrency*projectionsweep*) echo "${STUB_PROJSWEEP_RESERVED:-0}" ;;
  *describe-stack-resources*projectionsweep*) printf 'UPDATE_COMPLETE\t%s\n' "${STUB_PROJSWEEP_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *get-metric-statistics*remerge*) [[ $(count remerge) -le ${STUB_REMERGE_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-metric-statistics*todosweep*) [[ $(count todosweep) -le ${STUB_TODOSWEEP_BUSY_ROUNDS:-0} ]] && echo 1.0 || echo 0.0 ;;
  *get-function-concurrency*todosweep*)
    [[ $(count conc) -gt 1 && -n "${STUB_TODOSWEEP_RESERVED_AFTER:-}" ]] && echo "$STUB_TODOSWEEP_RESERVED_AFTER" || echo "${STUB_TODOSWEEP_RESERVED:-0}" ;;
  *get-function-concurrency*) echo 0 ;;
  *describe-stack-resources*todosweep*) printf '%s\t%s\n' "${STUB_TODOSWEEP_STATUS:-UPDATE_COMPLETE}" "${STUB_TODOSWEEP_CHANGED:-2020-01-01T00:00:00.000Z}" ;;
  *describe-stack-resources*) printf 'UPDATE_COMPLETE\t2020-01-01T00:00:00.000Z\n' ;;
  *"describe-table"*"control-pitr"*)
    if [[ $(count scratch) -le 1 ]]; then echo "An error occurred (ResourceNotFoundException)" >&2; exit 254; fi
    echo ACTIVE ;;
  *"describe-table"*"--query Table.TableStatus"*)
    [[ -n "${STUB_OBS_GONE:-}" ]] && { echo "An error occurred (ResourceNotFoundException)" >&2; exit 254; }
    echo ACTIVE ;;
  *"describe-table"*KMSMasterKeyArn*) echo None ;;
  *"describe-table"*WarmThroughput*) echo ACTIVE ;;
  *"scan"*byArchivePending*'"S":"D"'*) [[ $(count copying) -le ${STUB_COPYING_ROUNDS:-0} ]] && echo 4 || echo "${STUB_UNCOPIED:-0}" ;;
  *"scan"*byArchivePending*) [[ $(count drain) -le ${STUB_PENDING_ROUNDS:-0} ]] && echo 5 || echo 0 ;;
  *describe-continuous-backups*PointInTimeRecoveryStatus*) echo "${STUB_PITR:-ENABLED}" ;;
  *"s3api list-objects-v2"*) [[ "$*" == *"--expected-bucket-owner 123456789012"* ]] || { echo "AccessDenied: no expected bucket owner" >&2; exit 254; }; echo "${STUB_OCCURRENCES:-1000}" ;;
  *describe-continuous-backups*) echo "$(( $(date +%s) + 600 ))" ;;
  *restore-table-to-point-in-time*) echo "arn:example:dynamodb:example-region-1::table/muster-dev-control-pitr" ;;
  *"lambda invoke"*)
    for a in "$@"; do out=$a; done; out=${out%--output json}
    n=$(count status)
    case "${STUB_STATUS:-normal}" in
      normal) [[ $n -le 1 ]] && s='{"phase":"identity","awaiting":"inventory","done":false}' || s='{"phase":"done","done":true}' ;;
      evidence) s='{"phase":"evidence","done":false}' ;;
    esac
    for a in "$@"; do [[ "$a" == *status.json ]] && echo "$s" > "$a"; done
    echo '{"StatusCode":200}' ;;
  *) exit 0 ;;
esac
EOF
cat > "$TMPD/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "PNPM ${MUSTER_CONFIG:+$(basename "$MUSTER_CONFIG") }$*" >> "$AWS_LOG"
[[ "$*" == *control-copy-cli.ts* ]] && { echo '{"copied":3}'; exit "${STUB_COPY_RC:-0}"; }
[[ "$*" == *check-config.ts* ]] && { echo "x.json: retainedGenerations must be a list of at most 5 generations"; exit "${STUB_CHECK_RC:-0}"; }
[[ "$*" == *"cdk deploy"* && "${MUSTER_CONFIG:-}" == */observations.json ]] && exit "${STUB_OBS_DEPLOY_RC:-0}"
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
cfg() { # cfg [jq-edit]
  jq -n '{namePrefix: "muster", environment: "dev", region: "example-region-1", account: "123456789012",
    removalPolicy: "destroy", processing: {enabled: true}, rebuild: {enabled: false, shards: 4}}' | jq "${1:-.}" > "$TMPD/cfg.json"
}
run() { rm -rf "$STUBS"; mkdir -p "$STUBS"; : > "$AWS_LOG"; out=$(bash "$SCRIPT" "$@" < /dev/null 2>&1); rc=$?; }
fresh_state() { rm -rf "$MUSTER_RESTORE_STATE" "$STUBS"; mkdir -p "$STUBS"; }
state() { echo "$MUSTER_RESTORE_STATE/muster-dev-$1"; }
deploys() { grep -oE 'PNPM [a-z]+\.json -s cdk deploy' "$AWS_LOG" | awk '{ print $2 }' | tr '\n' ' '; }

bash -n "$SCRIPT" && ok "restore.sh parses" || bad "restore.sh syntax error"
bash -n "$SMOKE" && ok "smoke-restore.sh parses" || bad "smoke-restore.sh syntax error"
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
grep -q 'restore-table-to-point-in-time --region example-region-1 --source-table-name muster-dev-control --target-table-name muster-dev-control-pitr-r1' "$AWS_LOG" &&
  ok "recovers the control table into a scratch table" || bad "point-in-time recovery"
grep -q 'tag-resource .*--resource-arn arn:example:dynamodb:example-region-1::table/muster-dev-control-pitr .*Key=muster:restore-run,Value=r1' "$AWS_LOG" &&
  ok "tags the scratch table with its run, once it exists" || bad "scratch tags"
awk '/cdk deploy/ && /freeze.json/ { d = NR } /^SLEEP 150$/ && d { print "ok"; exit }' "$AWS_LOG" | grep -q ok && [[ -f "$S/frozen-at" ]] &&
  ok "waits out the functions' timeouts after the freeze" || bad "quiet wait"
grep -q "control-copy-cli.ts example-region-1 $S/observations.json muster-dev-control-pitr-r1 muster-dev-evidence 123456789012 r1" "$AWS_LOG" &&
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
sed -i '/^warmed$/,$d' "$(state r4)/steps"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 && $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "a resumed run finishes the pre-warming step 2 chose, without --prewarm again" || bad "warm resume ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'update-table' "$AWS_LOG" && ok "a resumed run does not pre-warm twice" || bad "warm twice ($rc)"
sed -i '/^warmed$/,$d' "$(state r4)/steps"
echo '40000,ReadUnitsPerSecond=40000' > "$(state r4)/warm"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 2 && "$out" == *"not a write-unit count"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "a saved pre-warming choice that is not a write-unit count is refused" || bad "warm file check ($rc): $out"
fresh_state
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4c --yes --confirm --until inventory
[[ $rc -eq 0 && "$out" == *"not pre-warming; with --prewarm"* ]] && ! grep -q 'update-table' "$AWS_LOG" &&
  ok "--confirm alone does not pre-warm" || bad "confirm without prewarm ($rc): $out"
fresh_state
STUB_OBS_DEPLOY_RC=1 STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4d --yes --confirm --prewarm
[[ $rc -eq 1 && "$out" == *"observations deploy failed"* && ! -e "$(state r4d)/warm" ]] &&
  ok "a failed fresh-tables deploy leaves no pre-warming choice behind" || bad "deploy failure ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4d --yes --confirm --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'update-table' "$AWS_LOG" && ok "re-running it without --prewarm does not pre-warm" || bad "retry after deploy failure ($rc): $out"
fresh_state
STUB_OBS_DEPLOY_RC=1 STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4e --yes --confirm
[[ $rc -eq 1 && "$out" == *"observations deploy failed"* ]] && ! grep -q 'update-table' "$AWS_LOG" || bad "deploy failure without prewarm ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4e --yes --confirm --until inventory --prewarm
[[ $rc -eq 0 && $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "after a failed deploy, re-running with --prewarm pre-warms" || bad "retry with prewarm ($rc): $out"
cfg; fresh_state
STUB_PENDING_ROUNDS=2 run "$TMPD/cfg.json" --run-id r5 --yes --until inventory
[[ $rc -eq 0 && $(grep -c 'waiting for the archiver' <<<"$out") == 2 && "$out" == *"scratch table muster-dev-control-pitr-r5 still exists"* ]] &&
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
fresh_state
STUB_COPY_RC=1 run "$TMPD/cfg.json" --run-id r8 --yes
[[ $rc -eq 1 && "$out" == *"control copy failed or was refused"* && "$(deploys)" == "freeze.json observations.json " ]] &&
  ok "a refused control copy stops before the runner" || bad "copy refused ($rc)"

# Resume after a deploy went through but its step was not recorded.
fresh_state
run "$TMPD/cfg.json" --run-id r9 --yes --until inventory
sed -i '/^inventory-deployed$/,$d' "$(state r9)/steps"
STUB_STATUS=evidence STUB_DEPLOYED_STAGE=inventory run "$TMPD/cfg.json" --run-id r9 --yes --until inventory
[[ $rc -eq 0 && "$(deploys)" == "inventory.json " ]] && ok "an inventory stage already deployed is finished on resume, not refused" || bad "inventory resume ($rc): $out"
STUB_RUNNER_GONE=1 STUB_LIVE_INVENTORY=muster-dev-inventory-g2 run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$out" == *"deploying it again to finish"* && "$(deploys)" == "switch.json " ]] && ok "a switch already deployed is finished on resume" || bad "switch resume ($rc): $out"
fresh_state
run "$TMPD/cfg.json" --run-id r10 --yes --until inventory
STUB_RUNNER_GONE=1 run "$TMPD/cfg.json" --run-id r10 --yes
[[ $rc -eq 1 && "$(deploys)" == "" ]] && ok "without the runner and without the switch, nothing is deployed" || bad "switch guard ($rc)"

# The stubs accept any option, so check the real AWS CLI knows every one used with these commands.
check_options() { # check_options SCRIPT: prints each option the real CLI does not know
  local SOURCE=$1 cmd help opt bad_opts=""
  for cmd in restore-table-to-point-in-time tag-resource update-table describe-continuous-backups; do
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
  bad_opts=$(check_options "$HERE/restore.sh")
  [[ -z "$bad_opts" ]] && ok "the AWS CLI accepts every option restore.sh passes" || bad "unknown AWS CLI options:$bad_opts"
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
STUB_TODOSWEEP=FAIL run "$TMPD/cfg.json" --run-id rx --yes
[[ $rc -eq 2 && "$out" == *"cannot read the processing stack's outputs"* && ! -f "$(state rx)/frozen-at" ]] &&
  ! grep -q 'PNPM [a-z]*\.json -s cdk deploy' "$AWS_LOG" &&
  ok "a failed read of the to-do sweep's name stops the restore before anything changes" || bad "sweep read failure ($rc): $out"
fresh_state
STUB_TODOSWEEP=GONE run "$TMPD/cfg.json" --run-id ry --yes
[[ $rc -eq 0 && -f "$(state ry)/frozen-at" ]] && ! grep -q 'todosweep' "$AWS_LOG" &&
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
srun() { : > "$AWS_LOG"; out=$(bash "$SMOKE" "$TMPD/s.json" 2>&1); rc=$?; }
scfg() { jq -n --arg e "$1" '{namePrefix: "muster", environment: $e, region: "example-region-1", account: "123456789012", removalPolicy: "destroy", processing: {enabled: true}}' | jq "${2:-.}" > "$TMPD/s.json"; }
out=$(bash "$SMOKE" --help); [[ $? -eq 0 && "$out" == *"whole cycle"* ]] && ok "smoke-restore --help prints usage" || bad "smoke-restore --help"
scfg prod; srun; [[ $rc -eq 2 && "$out" == *"SMOKE_CONFIRM=prod"* && "$(deploys)" == "" ]] && ok "smoke-restore refuses prod" || bad "smoke prod ($rc)"
scfg dev '.removalPolicy = "retain"'; srun; [[ $rc -eq 2 && "$out" == *"removalPolicy retain"* ]] && ok "smoke-restore refuses retained tables" || bad "smoke retain ($rc)"
scfg dev '.processing.enabled = false'; srun; [[ $rc -eq 2 && "$out" == *"nothing to restore"* ]] && ok "smoke-restore refuses without processing" || bad "smoke processing ($rc)"
scfg dev '.processing.paused = true'; srun; [[ $rc -eq 2 && "$out" == *"already pauses"* ]] && ok "smoke-restore refuses a paused config" || bad "smoke paused ($rc)"
scfg dev '.rebuild = {enabled: true}'; srun; [[ $rc -eq 2 && "$out" == *"already enables a rebuild"* ]] && ok "smoke-restore refuses a config with a rebuild" || bad "smoke rebuild ($rc)"
scfg dev; STUB_ACCOUNT=999999999999 srun; [[ $rc -eq 2 && "$out" == *"999999999999"* ]] && ok "smoke-restore refuses another account" || bad "smoke account ($rc)"

# ---- The interactive ending, through a terminal, with its own state and configuration file:
# answering yes overwrites the file, with the same advice as the --yes ending.
if script --version 2>/dev/null | grep -q util-linux; then
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"
  # Forty answers, every one yes: more than the run asks, and finite, so the terminal closes.
  out=$(printf 'y\n%.0s' {1..40} | MUSTER_RESTORE_STATE="$TMPD/state-tty" script -qec \
    "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty.json") --run-id r9" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty.json updated; keep it with your private configuration, never in a public repository"* ]] &&
    cmp -s "$TMPD/state-tty/muster-dev-r9/switch.json" "$TMPD/tty.json" &&
    ok "answering yes overwrites the configuration file, with the same advice (INV-S2)" ||
    bad "interactive ending ($rc): $(tail -3 <<<"$out")"
  # The file is edited during the run: the edit stays, and the advice says what to do.
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty2.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"
  out=$(printf 'y\n%.0s' {1..40} | STUB_EDIT="$TMPD/tty2.json" MUSTER_RESTORE_STATE="$TMPD/state-tty2" script -qec \
    "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty2.json") --run-id r8" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty2.json changed since this run started, so it is left as it is"* &&
    "$out" == *"never in a public repository"* && $(jq -r .edited "$TMPD/tty2.json") == true ]] &&
    ok "a configuration file edited during the run is never overwritten" ||
    bad "edited during the run ($rc): $(tail -3 <<<"$out")"
  # Its layout alone is changed: that edit stays too.
  cfg; cp "$TMPD/cfg.json" "$TMPD/tty3.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"
  out=$(printf 'y\n%.0s' {1..40} | STUB_EDIT="$TMPD/tty3.json" STUB_EDIT_LAYOUT=1 MUSTER_RESTORE_STATE="$TMPD/state-tty3" \
    script -qec "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty3.json") --run-id r7" /dev/null 2>&1); rc=$?
  [[ $rc -eq 0 && "$out" == *"$TMPD/tty3.json changed since this run started, so it is left as it is"* &&
    $(<"$TMPD/tty3.json") == "$(jq -c . "$TMPD/cfg.json")" ]] &&
    ok "a change of layout alone is not overwritten either" || bad "layout edit ($rc): $(tail -3 <<<"$out")"
else
  echo "skip: no util-linux script(1) to give the restore a terminal; its interactive ending is untested here"
fi

if [[ $fails -eq 0 ]]; then echo "PASS restore scripts"; else echo "FAIL restore scripts ($fails)"; exit 1; fi
