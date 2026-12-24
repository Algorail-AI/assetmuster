#!/usr/bin/env bash
# Tests for scripts/smoke-restore.sh: the drill, and what it cleans up.
# Offline: scripts/test-stubs/restore.sh holds the stand-ins.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/test-stubs/restore.sh" || exit 1

# ---- smoke-restore.sh: refusals happen before any deploy.
srun() { # srun [OPTIONS]: the drill, on s.json
  rm -rf "$STUBS"; mkdir -p "$STUBS" "$TMPD/tmp"; : > "$AWS_LOG"; rm -f "$DEPLOYED/did"
  out=$(TMPDIR="$TMPD/tmp" bash "$SMOKE" "$TMPD/s.json" "$@" 2>&1); rc=$?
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
original() { cmp -s <(jq -S . "$DEPLOYED/$1.json") <(jq -S . "$TMPD/s.json"); } # that stack is as s.json leaves it
sdep; STUB_SLOW=1 STUB_ARCHIVE_CHANGED=$(date -u +%s) srun
[[ $rc -eq 0 && "$out" == *", 0 failed"* && "$(deploys)" == "freeze.json observations.json inventory.json config.json " && -z "$(scratch)" ]] && ! kept &&
  original storage && original processing && original ingestion && original archive &&
  [[ "$out" == *"the table muster-dev-observations-g2 is deleted"* && "$out" == *"the table muster-dev-inventory-g2 is deleted"* ]] &&
  ok "smoke-restore runs the drill, puts the original back, and leaves nothing" || bad "smoke cycle ($rc): $(grep -v '^ok' <<<"$out" | tail -8)"
sdep . "$switched"; srun
[[ $rc -eq 2 && "$out" == *"is not what is deployed"* && "$out" == *"deployed nothing, so there is nothing to clean up"* ]] && unchanged && ! kept &&
  ok "smoke-restore changes and cleans up nothing when restore.sh refuses" || bad "smoke refusal ($rc): $out"
sdep; STUB_CHECK_RC=1 srun
[[ $rc -eq 2 && "$out" == *"not valid"* ]] && no_aws && ok "nor when the configuration is not valid" || bad "smoke check ($rc): $out"
sdep; STUB_CHECK_RC=1 STUB_CHECK_BAD='*/freeze.json *' srun
[[ $rc -eq 2 && "$out" == *"not valid"* ]] && unchanged && ok "nor when a stage's configuration is not valid" || bad "smoke check stages ($rc): $out"
sdep; STUB_UNREADABLE=storage srun; [[ $rc -eq 2 ]] && unchanged && ok "nor when the stacks cannot be read" || bad "smoke unreadable ($rc): $out"
sdep; STUB_OTHER_TABLES="muster-dev-observations-g2" srun
[[ "$out" == *"the table muster-dev-observations-g3 is deleted"* && "$out" != *"the table muster-dev-observations-g2 is"* ]] &&
  ok "smoke-restore checks the generations restore.sh chose, not its own guess" || bad "smoke generations ($rc): $(grep 'observations-g' <<<"$out")"
# (A freeze changes nothing in the storage stack, so it has begun only once the next one is updated.)
for part in STUB_PART_LATER=freeze STUB_PART=observations STUB_PART_LATER=observations STUB_PART=inventory STUB_PART_LATER=inventory; do
  sdep; declare -x "$part"; srun; unset "${part%%=*}"
  [[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed again"* ]] && original storage && ! kept &&
    ok "smoke-restore cleans up after a ${part#*=} deploy that stopped part way (${part%%=*})" || bad "smoke partial $part ($rc): $out"
done
# A stopped or interrupted run's own scratch table goes; one without proof stays, and is named.
sdep; STUB_COPY_RC=1 srun; [[ $rc -eq 1 && -z "$(scratch)" ]] && ! kept && ok "smoke-restore deletes its scratch table after a failure" || bad "smoke scratch ($rc): $out"
sdep; STUB_TAG_DENIED=1 srun
[[ $rc -eq 1 && -n "$(scratch)" && "$out" == *"it was left as it is: cannot tag $(scratch)"* && "$out" == *"state and logs are kept in $TMPD/tmp/"*"--clean-up $TMPD/tmp/"* ]] && kept && ! grep -q 'delete-table' "$AWS_LOG" &&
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
  [[ $rc -eq 1 && "$out" == *"what is deployed can be read, and is this installation's"*"INGESTION AND PROCESSING MAY STILL BE PAUSED."*"scratch table $(scratch) still exists"* && "$out" != *"cdk deploy"* && -n "$(scratch)" ]] && kept &&
    ! grep -q 'config.json -s cdk deploy\|delete-table' "$AWS_LOG" && ok "smoke-restore puts nothing back while a stack is $mark" || bad "smoke $mark ($rc): $out"
done
# It waits while a stack is busy, or its state cannot be read.
sdep; STUB_LISTS="fail busy fail" STUB_PART_LATER=freeze srun
[[ $rc -eq 1 && $(grep -c '^SLEEP 10$' "$AWS_LOG") == 3 && "$out" == *"ok   the original configuration is deployed again"* ]] &&
  ok "smoke-restore waits out a busy stack, and a read that fails" || bad "smoke wait ($rc, $(grep -c '^SLEEP 10$' "$AWS_LOG")): $out"
# Run by deploy.sh, it names the operator's file, not the checked copy.
sdep; out=$(MUSTER_CONFIG="$TMPD/s.json" MUSTER_CONFIG_ORIGINAL=/etc/own.json STUB_FAIL=config TMPDIR="$TMPD/tmp" bash "$SMOKE" 2>&1)
again=$(sed -n 's,^  bash scripts/smoke-restore.sh /etc/own.json --clean-up \([^ ]*\)$,\1,p' <<<"$out")
[[ "$out" == *"clean up: put /etc/own.json back"* && -n "$again" ]] && cmp -s "$again/original.json" "$TMPD/s.json" &&
  ok "smoke-restore names your own configuration file when it cannot finish, and keeps the copy to deploy" || bad "smoke own file: $out"
sdep; out=$(MUSTER_CONFIG="$TMPD/s.json" MUSTER_CONFIG_ORIGINAL=/etc/own.json MUSTER_DEPLOY_ROOT=/gone STUB_FAIL=config TMPDIR="$TMPD/tmp" bash "$SMOKE" 2>&1)
[[ "$out" == *"  scripts/deploy.sh /etc/own.json run smoke-restore.sh --clean-up $TMPD/tmp/"* && "$out" != *"/gone"* ]] &&
  ok "run by deploy.sh, whose checkout is gone afterwards, it names deploy.sh to finish with" || bad "smoke finish by deploy.sh: $out"

# ---- What a clean-up goes over: only what this drill's own last deploy can have left.
# The stacks of a drill that failed in its inventory stage, changed by EDIT before the clean-up.
export OTHER="$TMPD/other.json"
meddled() { # meddled NAME TEXT COMMANDS: run while the inventory stage fails
  sdep; STUB_INV_RC=1 STUB_WHEN='REBUILD inventory *' STUB_DO="$3" srun
  [[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"* && "$out" == *"$2"* ]] && kept && ! grep -q 'config.json -s cdk deploy\|delete-table' "$AWS_LOG" &&
    ok "$1" || bad "$1 ($rc): $(grep -v '^ok' <<<"$out" | tail -8)"
}
change='f() { jq "$2" "$DEPLOYED/$1.json" > "$DEPLOYED/t" && cp "$DEPLOYED/t" "$DEPLOYED/$1.json"; }'
# The one that matters most: from the inventory stage on, ingestion uses the fresh tables, and only
# its pause keeps reports out of them. Reopened, they hold reports that no other table has.
meddled "a clean-up never deletes fresh tables that ingestion was reopened on" "maintenance.ingestion: the configuration says true, the deployed function runs with false" "$change; f ingestion 'del(.maintenance)'"
meddled "nor ones that a switch made live" "live inventory table" "$change; for s in storage ingestion archive processing; do f \$s 'del(.maintenance, .rebuild, .processing.paused) | .inventory = {tableGeneration: 2, retainedGenerations: [1]}'; done"
meddled "nor goes over a stack at an earlier stage than its own" "the configuration" "$change; f processing '.rebuild.restore.stage = \"observations\"'"
meddled "nor over an installation that was made again" "the storage stack is not the one this began with" 'echo storage > "$DEPLOYED/again"'
# A failed first deploy says nothing of the later stages.
sdep; STUB_FAIL=freeze STUB_WHEN='PNPM freeze.json *cdk deploy*' STUB_DO='jq ".processing.paused = true | .maintenance = {ingestion: true, configuration: true} | .rebuild = {enabled: true, shards: 4, targetGeneration: 2, mode: \"restore\", restore: {stage: \"observations\", observationsGeneration: 2, controlGeneration: 2}}" "$DEPLOYED/storage.json" > "$DEPLOYED/t"; for s in storage ingestion archive processing; do cp "$DEPLOYED/t" "$DEPLOYED/$s.json"; done' srun
[[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"* ]] && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" && ok "a drill that only tried to freeze does not clean up a later stage" || bad "smoke freeze only ($rc): $out"
# When its first deploy changed nothing, there is nothing to put back.
sdep; STUB_FAIL=freeze srun
[[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed "* && "$(deploys)" == "freeze.json " ]] && ! kept && ok "smoke-restore deploys nothing over the original configuration" || bad "smoke nothing to do ($rc): $out"
# A clean-up that stopped part way is this drill's own work too.
sdep; STUB_COPY_RC=1 STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"; exit 1' srun
[[ $rc -eq 1 && $(grep -c 'config.json -s cdk deploy' "$AWS_LOG") == 2 && "$out" == *"ok   the original configuration is deployed again"* ]] && original processing && ok "and finishes one that stopped part way" || bad "smoke partial clean-up ($rc): $out"

# ---- --clean-up: the same checks again, from the folder a drill kept.
folder() { sed -n 's/.*--clean-up \([^ ]*\)$/\1/p' <<<"$out"; }
sdep; STUB_FAIL=config srun; F=$(folder)
[[ $rc -eq 1 && -n "$F" && "$out" == *"see the cdk output below"* ]] || bad "a drill whose clean-up failed ($rc): $out"
srun --clean-up "$F"
[[ $rc -eq 0 && "$(deploys)" == "config.json " && "$out" == *"the clean-up is complete; you can delete $F"* && -z "$(scratch)" && -d "$F" ]] && original storage && original processing && original ingestion &&
  ok "--clean-up finishes a clean-up, and leaves the folder it was given" || bad "clean-up ($rc): $out"
srun --clean-up "$F"; [[ $rc -eq 0 && -z "$(deploys)" ]] && ok "and once more finds nothing to do" || bad "clean-up twice ($rc): $out"
# It is no way round the check that stopped the first one.
sdep; STUB_WHEN='PNPM *control-copy-cli*' STUB_DO='echo storage > "$DEPLOYED/unlisted"' srun; F=$(folder); rm "$DEPLOYED/unlisted"
jq "$switched" "$TMPD/s.json" > "$OTHER"; tee "$DEPLOYED"/{storage,ingestion,archive,processing}.json < "$OTHER" > /dev/null; srun --clean-up "$F"
[[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"* && -z "$(deploys)" ]] && cmp -s "$DEPLOYED/storage.json" "$OTHER" && ok "--clean-up does not go over a deploy that came in since" || bad "clean-up over another ($rc): $out"
# A record that cannot be read allows nothing.
for damage in 'rm $S/run.json' 'echo "{}" > $S/run.json' 'echo switch > $S/deployed' ': > $S/deployed' 'echo "inventory switch" > $S/deployed'; do
  sdep; STUB_FAIL=config srun; F=$(folder); S=$(echo "$F"/state/*); eval "$damage"; srun --clean-up "$F"
  [[ $rc -eq 1 && "$out" == *"nothing was cleaned up"* && -z "$(deploys)" ]] && ok "--clean-up refuses a damaged record: ${damage/\$S/STATE}" || bad "clean-up record $damage ($rc): $out"
done
mkdir -p "$TMPD/not-kept"; echo keep > "$TMPD/not-kept/original.out"
srun --clean-up "$TMPD/not-kept"; [[ $rc -eq 2 && "$out" == *"is not a folder this drill kept"* && -e "$TMPD/not-kept/original.out" ]] && no_aws || [[ $rc -eq 2 && -e "$TMPD/not-kept/original.out" ]] && ok "--clean-up refuses a folder no drill kept, and touches nothing in it" || bad "clean-up folder ($rc): $out"
sdep; STUB_FAIL=config srun; F=$(folder); scfg dev '.retention.auditHotDays = 5'; srun --clean-up "$F"
[[ $rc -eq 2 && "$out" == *"ran on another configuration"* && -z "$(deploys)" ]] && ok "--clean-up refuses another configuration than the drill's" || bad "clean-up config ($rc): $out"
srun --clean-up; [[ $rc -eq 2 && "$out" == *"needs the folder"* ]] && ok "--clean-up needs a folder" || bad "clean-up without a folder ($rc)"
# Another service's not-found error does not prove a table gone.
sdep; STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='echo "export STUB_NOT_FOUND=\"An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation\"" > "$DEPLOYED/env"' srun
[[ $rc -eq 1 && "$out" == *"FAIL the table muster-dev-observations-g2 is deleted, or on its way"*"could not tell"* ]] && ok "smoke-restore takes only DynamoDB's word that a table is gone" || bad "smoke not found ($rc): $out"
# A scratch record that cannot be read is never "no copy left".
sdep; STUB_WHEN='PNPM inventory.json *cdk deploy*' STUB_DO='echo "{" > "$(dirname "$MUSTER_CONFIG")/scratch.json"' srun
[[ $rc -eq 1 && "$out" == *"FAIL no copy of the control table is left"* ]] && kept && ok "smoke-restore keeps its state when the scratch record cannot be read" || bad "smoke scratch record ($rc): $out"
# A name left over in the environment, beside another file, is not the operator's file.
cfg '.processing.paused = true'; MUSTER_CONFIG_ORIGINAL=/etc/own.json MUSTER_CONFIG=/etc/hostname run "$TMPD/cfg.json"
[[ $rc -eq 2 && "$out" == *"$TMPD/cfg.json pauses processing"* && "$out" != *own.json* ]] && ok "a left-over MUSTER_CONFIG_ORIGINAL is not taken for the file named" || bad "left-over name ($rc): $out"
cfg

finish "restore drill"
