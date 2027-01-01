#!/usr/bin/env bash
# Tests for scripts/restore.sh: the whole run, resuming, the estimate, the waits and the ending.
# Offline: scripts/test-stubs/restore.sh holds the stand-ins.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/test-stubs/restore.sh" || exit 1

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
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"enables a rebuild"* ]] && no_aws && ok "a configuration with a rebuild is refused" || bad "rebuild on ($rc)"
cfg '.maintenance = {configuration: true}'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"maintenance pause on"* ]] && no_aws && ok "a deliberate maintenance pause is refused, not silently lifted" || bad "maintenance ($rc)"
cfg '.processing.paused = true'
run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"pauses processing"* ]] && ok "a paused configuration is refused" || bad "paused ($rc)"
cfg
STUB_ACCOUNT=999999999999 run "$TMPD/cfg.json"; [[ $rc -eq 2 && "$out" == *"account 999999999999"* ]] && ok "another account is refused" || bad "account ($rc)"
fresh_state
run "$TMPD/cfg.json" --run-id r0; [[ $rc -eq 2 && "$out" == *"pass --yes"* && "$(deploys)" == "" ]] && ok "without a terminal or --yes, nothing is deployed" || bad "no tty ($rc): $out"

fresh_state
STUB_CHECK_RC=1 run "$TMPD/cfg.json" --run-id rc --yes
[[ $rc -eq 2 && "$out" == *"$TMPD/cfg.json is not valid: retainedGenerations must be a list of at most 5"* && ! -e "$MUSTER_RESTORE_STATE" ]] && no_aws &&
  ok "a configuration that is not valid is refused before anything is read from it" || bad "check config ($rc): $out"
fresh_state
STUB_CHECK_RC=1 STUB_CHECK_BAD='*/freeze.json *' run "$TMPD/cfg.json" --run-id rc --yes
[[ $rc -eq 2 && "$out" == *"a stage's configuration is not valid"* && "$out" == *"at most 5"* ]] && unchanged && ok "an invalid stage configuration is refused before anything is frozen" || bad "check stages ($rc): $out"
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
cmp -s "$TMPD/cfg.json" "$S/original.json" && cmp -s <(jq -S . "$TMPD/cfg.json") <(jq -S . "$S/base.json") && [[ "$out" == *"copy $S/switch.json over"* ]] &&
  ok "--yes never overwrites the configuration file, and says what to copy" || bad "config file"
[[ "$out" == *"keep it with your private configuration, never in a public repository"* ]] &&
  ! grep -q "commit it" "$HERE/restore.sh" &&
  ok "the switched configuration is kept private, never committed (INV-S2)" || bad "switch file advice"

cfg '.rebuild.shards = 8'
run "$TMPD/cfg.json" --run-id r1 --yes
[[ $rc -eq 2 && "$out" == *"changed since run r1 started"* ]] && ok "a changed configuration cannot resume a run" || bad "changed config ($rc)"
[[ $(jq -r '.rebuild.shards // "none"' "$S/original.json") != 8 && -z $(compgen -G "$S/original.*.json") ]] &&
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
rewind r4 warmed observations; deployed_at r4 observations
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 && $(grep -c 'update-table.*muster-dev-observations-g2' "$AWS_LOG") == 4 ]] &&
  ok "a resumed run finishes the pre-warming step 2 chose, without --prewarm again" || bad "warm resume ($rc): $out"
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id r4 --yes --confirm --until inventory
[[ $rc -eq 0 ]] && ! grep -q 'update-table' "$AWS_LOG" && ok "a resumed run does not pre-warm twice" || bad "warm twice ($rc)"
rewind r4 warmed observations; deployed_at r4 observations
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
rewind r9 inventory-deployed "observations inventory"
STUB_STATUS=identity run "$TMPD/cfg.json" --run-id r9 --yes --until inventory
[[ $rc -eq 0 && "$(deploys)" == "inventory.json " ]] && ok "an inventory stage already deployed is finished on resume, not refused" || bad "inventory resume ($rc): $out"
STUB_STATUS=done run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$(deploys)" == "switch.json " ]] || bad "switch before its resume ($rc): $out"
rewind r9 switched "inventory switch"
STUB_STATUS=done run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$out" == *"done"* && "$(deploys)" == "switch.json " ]] && ok "a switch already deployed is finished on resume" || bad "switch resume ($rc): $out"
# One that was confirmed, and only its step not recorded, is not deployed again.
rewind r9 switched switch
STUB_STATUS=done run "$TMPD/cfg.json" --run-id r9 --yes
[[ $rc -eq 0 && "$out" == *"the switch configuration is deployed already"* && -z "$(deploys)" ]] && ok "a confirmed deploy is not made twice" || bad "confirmed switch ($rc): $out"
fresh_state
run "$TMPD/cfg.json" --run-id r10 --yes --until inventory
jq '.rebuild.enabled = false' "$DEPLOYED/processing.json" > "$TMPD/p" && cp "$TMPD/p" "$DEPLOYED/processing.json"
run "$TMPD/cfg.json" --run-id r10 --yes
[[ $rc -eq 2 && "$out" == *"not where run r10 left it"*"but deployed is no rebuild runner"* ]] && unchanged && ok "without the runner and without the switch, nothing is deployed" || bad "switch guard ($rc): $out"

# ---- The deploy that opens ingestion, and the switch, go by the run's record: whole, and its own.
for change in '.Item.token.S = "x"' '.Item.targetTableId.S = "another-table"' '.Item.version.N = "1"' 'del(.Item.version)' \
  'del(.Item.mode)' '.Item.runId.S = "other"' '.Item.pk.S = "REBUILD#other"' '.Item.observationsTable.S = "muster-dev-observations"' \
  '.Item.controlTable.S = "muster-dev-control"' '.Item.targetTable.S = "muster-dev-inventory-g1"' '.Item.phase.S = "somewhere"' 'del(.Item.phase)' '.Item = null'; do
  fresh_state; STUB_STATUS=identity STUB_RECORD="$change" run "$TMPD/cfg.json" --run-id rec1 --yes
  [[ $rc -eq 1 && "$out" == *"it is not this run's own"* && "$(deploys)" != *inventory* && "$(deploys)" != *switch* ]] &&
    ok "a record with $change does not open the inventory stage" || bad "record $change ($rc): $(deploys) $out"
done
# At any other step of the run, or with the target claimed already, it is not waiting for that stage.
for change in '.Item.phase.S = "verify"' '.Item.phase.S = "views"' '.Item.phase.S = "done"' '.Item.phase.S = "evidence"' '.Item.claimed.BOOL = true' 'del(.Item.claimed)'; do
  fresh_state; STUB_STATUS=identity STUB_RECORD="$change" run "$TMPD/cfg.json" --run-id rec5 --yes
  [[ $rc -eq 1 && "$out" == *"not waiting for the inventory stage"* && "$(deploys)" != *inventory* ]] &&
    ok "a record with $change does not open the inventory stage" || bad "handoff $change ($rc): $(deploys) $out"
done
fresh_state; run "$TMPD/cfg.json" --run-id rec6 --yes --until inventory; rewind rec6 inventory-deployed "observations inventory"
STUB_STATUS=identity STUB_RECORD='.Item.phase.S = "verify"' run "$TMPD/cfg.json" --run-id rec6 --yes --until inventory
[[ $rc -eq 1 && "$out" == *"not waiting for the inventory stage"* && -z "$(deploys)" ]] && ok "nor on a retry, once that deploy was begun" || bad "handoff retry ($rc): $(deploys) $out"
for status in empty none; do
  fresh_state; STUB_STATUS=$status run "$TMPD/cfg.json" --run-id rec2 --yes
  [[ $rc -eq 1 && "$out" == *"it is not this run's own"* && "$(deploys)" != *inventory* ]] && ok "nor does an absent record ($status)" || bad "absent record $status ($rc): $out"
done
fresh_state; STUB_STATUS=identity STUB_ECHO=2 run "$TMPD/cfg.json" --run-id rec3 --yes
[[ $rc -eq 1 && "$(deploys)" != *inventory* ]] && ok "nor do two answers" || bad "two records ($rc): $out"
fresh_state; run "$TMPD/cfg.json" --run-id rec4 --yes --until inventory
for change in '.Item.stopped = {M: {phase: {S: "verify"}, reason: {S: "x"}}}' '.Item.claimed.BOOL = false' '.Item.token.S = "x"' '.Item.phase.S = "verify"'; do
  STUB_STATUS=done STUB_RECORD="$change" run "$TMPD/cfg.json" --run-id rec4 --yes
  [[ $rc -eq 1 && -z "$(deploys)" ]] && ok "a run whose record has $change is not switched to" || bad "switch on $change ($rc): $(deploys) $out"
done
cp "$(state rec4)/claim.json" "$TMPD/claim.good"
for change in '.runId = "x"' '.mode = "repair"' '.control = "x"' '.target = "x"' 'del(.token)'; do
  jq -c "$change" "$TMPD/claim.good" > "$(state rec4)/claim.json"
  STUB_STATUS=done run "$TMPD/cfg.json" --run-id rec4 --yes
  [[ $rc -eq 1 && -z "$(deploys)" ]] && ok "nor with a receipt that has $change" || bad "receipt $change ($rc): $(deploys)"
done
cp "$TMPD/claim.good" "$(state rec4)/claim.json"
STUB_STATUS=done run "$TMPD/cfg.json" --run-id rec4 --yes
[[ $rc -eq 0 && "$(deploys)" == "switch.json " ]] && ok "the run's own record, done, is" || bad "switch ($rc): $out"

# ---- A stop is final; an interruption is not.
fresh_state; STUB_OBS_RC=1 STUB_STATUS=stopped run "$TMPD/cfg.json" --run-id st1 --yes
[[ $rc -eq 1 && "$out" == *"STOPPED in its observations stage (phase evidence): an archive does not match its digest"* && "$out" == *"a stopped run stays stopped"* && "$out" != *"to resume"* && "$out" == *"still exists"* ]] &&
  ok "a stopped run is not told to resume" || bad "stopped ($rc): $out"
fresh_state; run "$TMPD/cfg.json" --run-id st3 --yes --until inventory; sed -i '/^inventory-stage$/,$d' "$(state st3)/steps"
STUB_INV_RC=1 STUB_STATUS=stopped run "$TMPD/cfg.json" --run-id st3 --yes
[[ $rc -eq 1 && "$out" == *"STOPPED in its inventory stage"*"safe to do next in the inventory stage"* ]] && ok "a stop says which stage it was in" || bad "stopped later ($rc): $out"
fresh_state; STUB_OBS_RC=1 STUB_STATUS=evidence run "$TMPD/cfg.json" --run-id st2 --yes
[[ $rc -eq 1 && "$out" == *"--run-id st2 to resume"* && "$out" != *STOPPED* ]] && ok "an interrupted run is told to resume" || bad "interrupted ($rc): $out"

# A re-merge run that started before the freeze is waited for, by its concurrency metric, before
# the recovery boundary is set; one that never stops is a refusal, not a boundary.
fresh_state
STUB_REMERGE_BUSY_ROUNDS=2 run "$TMPD/cfg.json" --run-id rq --yes
[[ $rc -eq 0 && $(grep -c 'get-metric-statistics .*Value=muster-dev-remerge' "$AWS_LOG") -eq 3 ]] &&
  awk '/Value=muster-dev-remerge/ { m = NR } /^SLEEP 60$/ && m { s = NR } END { exit !(m && s) }' "$AWS_LOG" &&
  [[ -f "$(state rq)/frozen-at" ]] && ok "waits for a re-merge run started before the freeze" ||
  bad "re-merge wait ($rc): $(grep -c 'Value=muster-dev-remerge' "$AWS_LOG") checks"
fresh_state
STUB_REMERGE_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id rr --yes
[[ $rc -eq 2 && "$out" == *"re-merge pass is still running 20 minutes after the freeze"* && ! -f "$(state rr)/frozen-at" ]] &&
  ok "a re-merge pass that never goes quiet stops the restore before the boundary" || bad "re-merge never quiet ($rc)"

# The to-do sweep is waited for the same way, and first for 16 minutes after the freeze changed
# its resource: the metric alone arrives late, and a missing datapoint reads as zero.
fresh_state
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_BUSY_ROUNDS=1 run "$TMPD/cfg.json" --run-id rt --yes
[[ $rc -eq 0 && "$out" == *"until 16 minutes after the freeze paused the to-do sweep"* && -f "$(state rt)/frozen-at" ]] &&
  grep -Eq '^SLEEP (9[0-9][0-9])$' "$AWS_LOG" && [[ $(grep -c 'get-metric-statistics .*Value=muster-dev-todosweep' "$AWS_LOG") -eq 2 ]] &&
  awk '/^SLEEP 9[0-9][0-9]$/ { s = NR } /^SLEEP 60$/ && s { w = NR } END { exit !(s && w) }' "$AWS_LOG" &&
  ok "waits 16 minutes after the freeze changed the to-do sweep, then for its metric" || bad "to-do sweep wait ($rc): $out"
fresh_state
STUB_TODOSWEEP_RESERVED=1 run "$TMPD/cfg.json" --run-id ru --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1 after the freeze"* && ! -f "$(state ru)/frozen-at" ]] &&
  ok "a to-do sweep the freeze did not pause stops the restore before the boundary" || bad "to-do sweep reserved ($rc)"
fresh_state
STUB_TODOSWEEP_STATUS=UPDATE_IN_PROGRESS run "$TMPD/cfg.json" --run-id rv --yes
[[ $rc -eq 2 && "$out" == *"UPDATE_IN_PROGRESS, not complete"* && ! -f "$(state rv)/frozen-at" ]] &&
  ok "a to-do sweep still being changed by a deploy stops the restore before the boundary" || bad "to-do sweep in progress ($rc)"
fresh_state
STUB_TODOSWEEP_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id rw --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep is still running 20 minutes after the freeze"* && ! -f "$(state rw)/frozen-at" ]] &&
  ok "a to-do sweep that never goes quiet stops the restore before the boundary" || bad "to-do sweep never quiet ($rc)"

fresh_state
STUB_UNREADABLE=processing run "$TMPD/cfg.json" --run-id rx --yes
[[ $rc -eq 2 && "$out" == *"cannot read stack muster-dev-processing"* && ! -f "$(state rx)/frozen-at" ]] && unchanged &&
  ok "a failed read of the to-do sweep's name stops the restore before anything changes" || bad "sweep read failure ($rc): $out"
# Each function that may still be writing is looked up in the stack the deploy just left, which
# always has it: one that cannot be found stops the run, rather than skip its wait.
while read -r stub label steps; do
  fresh_state; declare -x "$stub=None"; run "$TMPD/cfg.json" --run-id ry --yes
  [[ $rc -eq 1 && "$out" == *"cannot read the ${label//_/ }'s name from the processing stack"* && "$(deploys)" == "${steps//,/ } " ]] && ! grep -q 'restore-table' "$AWS_LOG" &&
    ok "without the ${label//_/ }'s name, its wait is not skipped" || bad "$stub missing ($rc): $out"
  export STUB_REMERGE=muster-dev-remerge STUB_TODOSWEEP=muster-dev-todosweep STUB_PROJSWEEP=muster-dev-projectionsweep STUB_ARCHIVE=muster-dev-decisionarchive
done <<'NAMES'
STUB_REMERGE re-merge_pass freeze.json
STUB_TODOSWEEP to-do_sweep freeze.json
STUB_PROJSWEEP projection_sweep freeze.json
STUB_ARCHIVE decision-archive_sweep freeze.json,observations.json
NAMES
# The name is read after the deploy, so a function that only this version of the stack has is waited
# for: before the freeze there was none.
fresh_state; export STUB_ARCHIVE=None
STUB_WHEN='PNPM observations.json *cdk deploy*' STUB_DO='echo "export STUB_ARCHIVE=muster-dev-decisionarchive" > "$DEPLOYED/env"' STUB_ARCHIVE_BUSY_ROUNDS=1 run "$TMPD/cfg.json" --run-id ry2 --yes --until inventory
[[ $rc -eq 0 && "$out" == *"waiting for a decision-archive sweep run"* ]] && ok "a function the restore's own deploy added is waited for" || bad "added function ($rc): $out"
export STUB_ARCHIVE=muster-dev-decisionarchive
fresh_state
STUB_TODOSWEEP_CHANGED=$(date -u +%s) STUB_TODOSWEEP_RESERVED_AFTER=1 run "$TMPD/cfg.json" --run-id rz --yes
[[ $rc -eq 2 && "$out" == *"to-do sweep's reserved concurrency is 1 after the freeze"* && ! -f "$(state rz)/frozen-at" ]] &&
  ok "a to-do sweep unpaused during the wait stops the restore before the boundary" || bad "sweep unpaused during wait ($rc)"

# The projection sweep (#75) is waited for at the freeze like the to-do sweep.
fresh_state
STUB_PROJSWEEP_CHANGED=$(date -u +%s) run "$TMPD/cfg.json" --run-id pa --yes
[[ $rc -eq 0 && "$out" == *"until 16 minutes after the freeze paused the projection sweep"* && -f "$(state pa)/frozen-at" ]] &&
  ok "waits 16 minutes after the freeze changed the projection sweep" || bad "projection sweep wait ($rc): $out"
fresh_state
STUB_PROJSWEEP_RESERVED=1 run "$TMPD/cfg.json" --run-id pb --yes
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
STUB_ARCHIVE_CHANGED=$(date -u +%s) STUB_ARCHIVE_BUSY_ROUNDS=1 run "$TMPD/cfg.json" --run-id pd --yes --until inventory
[[ $rc -eq 0 && "$out" == *"until 6 minutes after the observations-stage deploy stopped the decision-archive sweep"* ]] &&
  grep -Eq '^SLEEP (3[0-9][0-9])$' "$AWS_LOG" &&
  awk '/observations\.json -s cdk deploy/ { d = NR } /^SLEEP 3[0-9][0-9]$/ && d { w = NR } /Value=muster-dev-decisionarchive/ && w { m = NR }
       /restore-table-to-point-in-time/ && m { c = NR } /^REBUILD observations/ && c { r = NR } END { exit !(d && w && m && c && r) }' "$AWS_LOG" &&
  ok "after the observations-stage deploy, waits for the decision-archive sweep before the control copy and the runner" || bad "archive stop wait ($rc): $out"
fresh_state
STUB_ARCHIVE_RESERVED=1 run "$TMPD/cfg.json" --run-id pe --yes --until inventory
[[ $rc -eq 2 && "$out" == *"decision-archive sweep's reserved concurrency is 1 after the observations-stage deploy"* ]] &&
  ! grep -q restore-table-to-point-in-time "$AWS_LOG" && ! grep -q '^REBUILD' "$AWS_LOG" &&
  ok "a decision-archive sweep still running after the observations-stage deploy stops the restore before the copy" || bad "archive not stopped ($rc): $out"
fresh_state
STUB_ARCHIVE_BUSY_ROUNDS=99 run "$TMPD/cfg.json" --run-id pf --yes --until inventory
[[ $rc -eq 2 && "$out" == *"decision-archive sweep is still running 20 minutes after the observations-stage deploy"* ]] &&
  ! grep -q restore-table-to-point-in-time "$AWS_LOG" &&
  ok "a decision-archive sweep that never goes quiet stops the restore before the copy" || bad "archive never quiet ($rc)"
run "$TMPD/cfg.json" --run-id pf --yes --until inventory
[[ $rc -eq 0 ]] && grep -q 'Value=muster-dev-decisionarchive' "$AWS_LOG" && grep -q restore-table-to-point-in-time "$AWS_LOG" &&
  ok "re-running waits for it again, then goes on" || bad "archive wait resumed ($rc): $out"
# A count that is not one is not zero.
while IFS='~' read -r setting why; do
  fresh_state; declare -x "$setting"; run "$TMPD/cfg.json" --run-id pg --yes --until inventory; unset "${setting%%=*}"
  [[ $rc -eq 1 && "$out" == *"$why"* ]] && ! grep -q 'observations.json -s cdk deploy' "$AWS_LOG" && ok "an unreadable count (${setting#*=}) stops the run: $why" || bad "count $setting ($rc): $out"
done <<'COUNTS'
STUB_PENDING=None~cannot count the observations pending archival
STUB_PENDING=~cannot count the observations pending archival
STUB_UNCOPIED=None~cannot count the decisions pending archival
STUB_OCCURRENCES=None~cannot count the occurrence archives
COUNTS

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
  # What happens while that question waits. A finished run, run again, asks only this.
  waited() { # waited RUN COMMANDS ANSWER
    cfg; cp "$TMPD/cfg.json" "$TMPD/tty5.json"; fresh_state; run "$TMPD/tty5.json" --run-id "$1" --yes
    [[ $rc -eq 0 ]] || bad "a run to ask about ($rc): $out"
    rm -f "$TMPD/typed"
    { for _ in {1..300}; do grep -q 'write it over' "$TMPD/typed" 2>/dev/null && break; command -p sleep 0.1; done; eval "$2"; printf '%s\n' "$3" "$3"; } |
      script -qec "bash $(printf %q "$SCRIPT") $(printf %q "$TMPD/tty5.json") --run-id $1" /dev/null > "$TMPD/typed" 2>&1; rc=$?
    out=$(<"$TMPD/typed")
  }
  later='jq ".inventory = {tableGeneration: 3, retainedGenerations: [1, 2]}" "$(state "$1")/switch.json" | tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json > /dev/null'
  waited w1 "$later" y
  [[ $rc -eq 2 && "$out" == *"switch.json is out of date"* && "$out" != *"tty5.json updated"* ]] && cmp -s "$TMPD/tty5.json" "$TMPD/cfg.json" &&
    ok "another switch while the question waits: the file is not overwritten" || bad "a later switch, yes ($rc): $(tail -4 <<<"$out")"
  waited w2 "$later" n
  [[ $rc -eq 2 && "$out" == *"switch.json is out of date"* && "$out" != *"restore: copy "* ]] &&
    ok "nor is the operator told to copy it" || bad "a later switch, no ($rc): $(tail -4 <<<"$out")"
  waited w3 'rm "$TMPD/tty5.json"' y
  [[ $rc -eq 1 && "$out" == *"THE SWITCH IS DONE, but not everything after it"*"tty5.json could not be updated"* && "$out" != *"changed since this run started"* ]] &&
    ok "a file that is gone when the answer comes is not called updated, or edited" || bad "file gone ($rc): $(tail -4 <<<"$out")"
else
  echo "skip: no util-linux script(1) to give the restore a terminal; its interactive ending is untested here"
fi

finish "restore scripts"
