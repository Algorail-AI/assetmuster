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
# Reopened and paused again before anyone looked, nothing deployed shows it: the fresh tables do.
folder() { sed -n 's/.*--clean-up \([^ ]*\)$/\1/p' <<<"$out"; }
failing() { # failing STAGE SETTING: a drill that fails in that stage's work, that setting made then
  sdep; STUB_OBS_RC=1 STUB_INV_RC=1
  [[ $1 == observations ]] || STUB_OBS_RC=3
  export STUB_OBS_RC STUB_INV_RC
  STUB_WHEN="REBUILD $1 *" STUB_DO="echo 'export $2' > \"\$DEPLOYED/env\"" srun; F=$(folder); unset STUB_OBS_RC STUB_INV_RC
}
from_inventory() { failing inventory "$1"; }
came() { # came NAME TEXT SETTING [STAGE]
  failing "${4:-inventory}" "$3"
  [[ $rc -eq 1 && "$out" == *"FAIL nothing came into the fresh tables since the freeze"*"$2"*"NOTHING WAS CLEANED UP"* ]] && kept && ! grep -q 'config.json -s cdk deploy\|delete-table' "$AWS_LOG" &&
    ok "$1" || bad "$1 ($rc): $(grep -v '^ok' <<<"$out" | tail -8)"
  srun --clean-up "$F"
  [[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"* ]] && ! grep -q 'cdk deploy\|delete-table' "$AWS_LOG" && ok "nor does --clean-up go over it" || bad "clean-up over $3 ($rc): $out"
}
came "a clean-up never deletes fresh tables that a report came into" "muster-dev-observations-g2 holds 4 item(s) of reports received since the freeze" 'STUB_CAME_IN="0 3 1"'
came "nor ones that a source or collector was changed in" "muster-dev-control-g2 holds an administrative change made since the freeze" STUB_ADMIN=SOURCEREGISTRY
came "nor ones that a schema was activated in" "muster-dev-control-g2 holds an administrative change made since the freeze" STUB_ADMIN=SCHEMA
# The same when the deployment is at an earlier stage now: someone can have deployed the inventory
# stage, let a report in, and gone back, all before the clean-up looked.
came "whatever the stage deployed now, a report counts" "muster-dev-observations-g2 holds 1 item(s) of reports received since the freeze" 'STUB_CAME_IN=1' observations
came "and so does an administrative change" "muster-dev-control-g2 holds an administrative change made since the freeze" STUB_ADMIN=SCHEMA observations
# Even when the original configuration is back already (a clean-up that was cut off right after its
# deploy): what follows deletes the scratch table.
sdep; STUB_TAG_DENIED=1 srun; F=$(folder); echo "inventory base" > "$(echo "$F"/state/*)/deployed"; STUB_OTHER_TABLES=muster-dev-observations-g2 STUB_CAME_IN=2 srun --clean-up "$F"
[[ $rc -eq 1 && "$out" == *"muster-dev-observations-g2 holds 2 item(s)"*"NOTHING WAS CLEANED UP"* && -n "$(scratch)" ]] && original storage && ! grep -q 'delete-table' "$AWS_LOG" && ok "nor is the scratch table deleted while a fresh table is there with a report" || bad "back already, with a report ($rc): $out"
STUB_OTHER_TABLES=muster-dev-observations-g2 STUB_CAME_IN=denied srun --clean-up "$F"
[[ $rc -eq 1 && "$out" == *"FAIL whether anything came into the fresh tables can be read"* && -n "$(scratch)" ]] && ! grep -q 'delete-table' "$AWS_LOG" && ok "or with what cannot be read" || bad "back already, unread ($rc): $out"
# The tables looked into are the ones the stages made, whatever run.json says.
failing inventory 'STUB_CAME_IN=1'; S=$(echo "$F"/state/*); cp "$S/run.json" "$TMPD/run.json"
for damage in '.observations = 3' '.control = 3' '.inventory = 3' 'del(.observations)'; do
  jq "$damage" "$TMPD/run.json" > "$S/run.json"; srun --clean-up "$F"
  [[ $rc -eq 1 && "$out" == *"run.json names other fresh tables than the stages made"*"FAIL whether anything came into the fresh tables can be read"* ]] && ! grep -q 'cdk deploy\|delete-table' "$AWS_LOG" && ok "a record that names other tables than the stages made is not followed: $damage" || bad "other tables $damage ($rc): $out"
done
# What cannot be read is not "nothing".
for unread in STUB_CAME_IN=denied STUB_CAME_IN= STUB_CAME_IN=None STUB_ADMIN=denied STUB_TABLE_DENIED=muster-dev-observations-g2 STUB_TABLE_DENIED=muster-dev-control-g2; do
  from_inventory "$unread"
  [[ $rc -eq 1 && "$out" == *"FAIL whether anything came into the fresh tables can be read"* ]] && kept && ! grep -q 'config.json -s cdk deploy\|delete-table' "$AWS_LOG" || bad "unread $unread ($rc): $out"
  rm "$DEPLOYED/env"; srun --clean-up "$F"
  [[ $rc -eq 0 && "$(deploys)" == "config.json " && -z "$(scratch)" ]] && original storage && ok "fresh tables that cannot be read are kept until they can: $unread" || bad "read again, $unread ($rc): $out"
done
sdep; STUB_INV_RC=1 STUB_WHEN='REBUILD inventory *' STUB_DO='echo soon > "$(echo "$MUSTER_RESTORE_STATE"/*/frozen-at)"' srun
[[ $rc -eq 1 && "$out" == *"cannot read when the freeze ended"* ]] && kept && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" && ok "nor without the time of the freeze" || bad "no freeze time ($rc): $out"
# Before the control copy the fresh table has none of its records; and a freeze makes no table.
sdep; STUB_COPY_RC=1 STUB_ADMIN=uncopied srun; [[ $rc -eq 1 && -z "$(scratch)" ]] && original storage && ! kept && ok "a control table not copied into yet holds no change" || bad "before the control copy ($rc): $out"
sdep; STUB_PART_LATER=freeze STUB_CAME_IN=denied STUB_ADMIN=denied srun; [[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed again"* ]] && original ingestion && ! kept && ok "a drill that only froze has no fresh table to look into" || bad "only frozen ($rc): $out"
# A failed first deploy says nothing of the later stages.
sdep; STUB_FAIL=freeze STUB_WHEN='PNPM freeze.json *cdk deploy*' STUB_DO='jq ".processing.paused = true | .maintenance = {ingestion: true, configuration: true} | .rebuild = {enabled: true, shards: 4, targetGeneration: 2, mode: \"restore\", restore: {stage: \"observations\", observationsGeneration: 2, controlGeneration: 2}}" "$DEPLOYED/storage.json" > "$DEPLOYED/t"; for s in storage ingestion archive processing; do cp "$DEPLOYED/t" "$DEPLOYED/$s.json"; done' srun
[[ $rc -eq 1 && "$out" == *"NOTHING WAS CLEANED UP"* ]] && ! grep -q 'config.json -s cdk deploy' "$AWS_LOG" && ok "a drill that only tried to freeze does not clean up a later stage" || bad "smoke freeze only ($rc): $out"
# When its first deploy changed nothing, there is nothing to put back.
sdep; STUB_FAIL=freeze srun
[[ $rc -eq 1 && "$out" == *"ok   the original configuration is deployed "* && "$(deploys)" == "freeze.json " ]] && ! kept && ok "smoke-restore deploys nothing over the original configuration" || bad "smoke nothing to do ($rc): $out"
# A clean-up that stopped part way is this drill's own work too.
sdep; STUB_COPY_RC=1 STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"; exit 1' srun
[[ $rc -eq 1 && $(grep -c 'config.json -s cdk deploy' "$AWS_LOG") == 2 && "$out" == *"ok   the original configuration is deployed again"* ]] && original processing && ok "and finishes one that stopped part way" || bad "smoke partial clean-up ($rc): $out"
sdep; STUB_INV_RC=1 STUB_WHEN='PNPM config.json *cdk deploy*' STUB_DO='cp "$MUSTER_CONFIG" "$DEPLOYED/storage.json"; exit 1' srun
[[ $rc -eq 1 && $(grep -c 'config.json -s cdk deploy' "$AWS_LOG") == 2 && "$out" == *"ok   the original configuration is deployed again"* ]] && original processing && ! kept && ok "also when the fresh tables are gone already" || bad "partial clean-up, tables gone ($rc): $out"

# ---- --clean-up: the same checks again, from the folder a drill kept.
sdep; STUB_FAIL=config srun; F=$(folder)
[[ $rc -eq 1 && -n "$F" && "$out" == *"see the cdk output below"* ]] || bad "a drill whose clean-up failed ($rc): $out"
srun --clean-up "$F"
[[ $rc -eq 0 && "$(deploys)" == "config.json " && "$out" == *"the clean-up is complete; you can delete $F"* && -z "$(scratch)" && -d "$F" ]] && original storage && original processing && original ingestion &&
  ok "--clean-up finishes a clean-up, and leaves the folder it was given" || bad "clean-up ($rc): $out"
[[ "$(ls "$TMPD/tmp")" == "$(basename "$F")" ]] && ok "and nothing else of its own" || bad "clean-up left: $(ls "$TMPD/tmp")"
srun --clean-up "$F"; [[ $rc -eq 0 && -z "$(deploys)" ]] && ok "and once more finds nothing to do" || bad "clean-up twice ($rc): $out"
# The command it prints works as printed, spaces in the names included.
sdep; mkdir -p "$TMPD/tmp/a b"; cp "$TMPD/s.json" "$TMPD/tmp/a b/s.json"; rm -rf "$STUBS"; mkdir -p "$STUBS"
out=$(STUB_FAIL=config TMPDIR="$TMPD/tmp/a b" bash "$SMOKE" "$TMPD/tmp/a b/s.json" 2>&1); command=$(sed -n 's/^  \(bash scripts.*\)/\1/p' <<<"$out"); : > "$AWS_LOG"
out=$(cd "$TMPD/tree" && eval "$command" 2>&1); rc=$?
[[ $rc -eq 0 && "$(deploys)" == "config.json " && "$out" == *"the clean-up is complete"* ]] && ok "the command it prints finishes the clean-up as it is" || bad "printed command ($rc): $command: $out"
# What goes back is the configuration that was checked, not one edited in the folder meanwhile.
sdep; STUB_FAIL=config srun; F=$(folder)
STUB_WHEN='cloudformation describe-stacks *--query*' STUB_DO="echo '{\"environment\": \"edited\"}' > '$F/config.json'" srun --clean-up "$F"
[[ $rc -eq 0 && "$(jq -r .environment "$F/config.json")" == edited ]] && original storage && original processing && ok "an edit in the folder during a clean-up is not deployed" || bad "edited meanwhile ($rc): $out"
sdep; STUB_FAIL=config srun; F=$(folder); S=$(echo "$F"/state/*); jq '.inventory.tableGeneration = 2' "$S/base.json" > "$TMPD/t"; cp "$TMPD/t" "$S/base.json"; srun --clean-up "$F"
[[ $rc -eq 2 && "$out" == *"ran on another configuration"* && -z "$(deploys)" ]] && ok "nor does it go on from other stages than that configuration's" || bad "edited base ($rc): $out"
# A folder that lost the record of what was deployed is not a finished clean-up.
sdep; STUB_FAIL=config srun; F=$(folder); rm "$F"/state/*/deployed; srun --clean-up "$F"
[[ $rc -eq 2 && "$out" == *"has no record of what the drill deployed"*"MAY STILL BE PAUSED"* && "$out" != *"complete"* && -z "$(deploys)" ]] && ok "--clean-up without that record says so, and does not call it complete" || bad "clean-up without a record ($rc): $out"
# A scratch table that someone deleted by hand is no reason to fail for ever.
sdep; STUB_TAG_DENIED=1 srun; F=$(folder); rm "$DEPLOYED"/tables/*; sed -i 's/"asked": *[0-9]*/"asked": 1700000000/' "$F"/state/*/scratch.json; srun --clean-up "$F"
[[ $rc -eq 0 && "$out" == *"the clean-up is complete"* ]] && ok "a scratch table that is gone already is no copy left" || bad "scratch table gone ($rc): $out"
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
srun --clean-up "$TMPD/not-kept"; [[ $rc -eq 2 && "$out" == *"is not a folder this drill kept"* && "$(ls "$TMPD/not-kept")" == original.out ]] && ! grep -qE 'cdk |cloudformation|dynamodb' "$AWS_LOG" && ok "--clean-up refuses a folder no drill kept, and touches nothing in it" || bad "clean-up folder ($rc): $out"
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
