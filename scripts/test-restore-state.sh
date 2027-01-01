#!/usr/bin/env bash
# Tests for how scripts/restore.sh compares what is deployed, and what it records of its own run.
# Offline: scripts/test-stubs/restore.sh holds the stand-ins.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/test-stubs/restore.sh" || exit 1

cfg
# ---- What is deployed is compared with the configuration before anything changes.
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
refuses "a rebuild runner still deployed is refused" "deployed is a repair runner (muster-dev-rebuild, 32 shards) filling muster-dev-inventory-g2"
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
[[ "$out" == *"cannot restore: every stack must be readable"* ]] || bad "an unreadable stack is not named as the reason: $out"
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
for settings in denied null '[null,null]' '["other",null]' '["dev"]' '["dev",null,null]' '["dev","yes"]' '{"0":"dev"}'; do
  fresh_state; STUB_SETTINGS=$settings run "$TMPD/cfg.json" --run-id s18 --yes
  refuses "settings that cannot be read ($settings) are not taken for no pause" "cannot read whether ingestion and administration are paused"
done
# A stack the configuration has and AWS does not: something was deleted, or never deployed.
for stack in ingestion archive processing; do
  fresh_state; STUB_ABSENT="$stack web" run "$TMPD/cfg.json" --run-id s19 --yes
  refuses "a deployment without its $stack stack is refused" "the $stack stack does not exist, and the configuration has one"
done
# So must the web interface's and the evidence copy's stacks, when the configuration has them.
cfg '.web = {hosting: true}'; fresh_state; STUB_ABSENT=web run "$TMPD/cfg.json" --run-id s29 --yes
refuses "a deployment without its web stack is refused" "the web stack does not exist, and the configuration has one"
cfg '.evidenceCopy = {enabled: true, region: "example-region-2"}'; fresh_state; STUB_ABSENT=evidence-copy run "$TMPD/cfg.json" --run-id s30 --yes
refuses "a deployment without its evidence-copy stack is refused" "the evidence-copy stack does not exist, and the configuration has one"
fresh_state; run "$TMPD/cfg.json" --run-id s31 --yes --until inventory
[[ $rc -eq 0 ]] && ok "with it, the restore runs" || bad "with an evidence copy ($rc): $out"
# Where the storage stack copies the evidence to must be what the file says: with another file, the
# freeze would stop the copying, or send it elsewhere.
copied='.evidenceCopy = {enabled: true, region: "example-region-2"}'
for change in 'del(.evidenceCopy)' '.evidenceCopy.enabled = false' '.evidenceCopy.region = "example-region-3"' '.evidenceCopy.bucketName = "other"' '.evidenceCopy.account = "210987654321"'; do
  cfg "$copied"; fresh_state; deployed; cfg "$copied | $change"; run "$TMPD/cfg.json" --run-id s33 --yes
  refuses "a file that names another evidence copy than the deployed one is refused: $change" "the storage stack makes one in bucket muster-dev-evidence-copy-123456789012-example-region-2, region example-region-2, account 123456789012"
done
# With a bucket the file names, another account changes nothing else: the freeze would take the
# copying role's permission to write there.
named='.evidenceCopy = {enabled: true, region: "example-region-2", bucketName: "ours"}'
for accounts in '123456789012 210987654321' '210987654321 123456789012' '210987654321 345678901234'; do
  cfg "$named | .evidenceCopy.account = \"${accounts% *}\""; fresh_state; deployed; cfg "$named | .evidenceCopy.account = \"${accounts#* }\""; run "$TMPD/cfg.json" --run-id s35 --yes
  refuses "nor may it name another account for the same bucket: $accounts" "one in bucket ours, region example-region-2, account ${accounts#* }, the storage stack makes one in bucket ours, region example-region-2, account ${accounts% *}"
done
cfg "$named"; condition='.Resources.CopyPolicy.Properties.PolicyDocument.Statement[0]'
fresh_state; STUB_BOUND="storage=del($condition.Condition)" run "$TMPD/cfg.json" --run-id s36 --yes
refuses "a copying role that may write to any account is refused" "the storage stack makes one in bucket ours, region example-region-2, account any"
for change in "del($condition)" "$condition.Condition.StringEquals[\"aws:ResourceAccount\"] = [\"123456789012\", \"210987654321\"]" "$condition.Condition.StringEquals[\"aws:ResourceAccount\"] = {Ref: \"X\"}" 'null'; do
  fresh_state; STUB_BOUND="storage=$change" run "$TMPD/cfg.json" --run-id s37 --yes
  refuses "a copying permission that cannot be judged is refused: $change" "cannot read which account stack muster-dev-storage copies the evidence to"
done
fresh_state; STUB_UNTEMPLATED=storage run "$TMPD/cfg.json" --run-id s38 --yes
refuses "so is one that cannot be read" "cannot read which account stack muster-dev-storage copies the evidence to"
cfg; fresh_state; deployed; cfg '.evidenceCopy = {enabled: true, region: "example-region-2", account: "210987654321"}'; run "$TMPD/cfg.json" --run-id s34 --yes
refuses "nor is one that names a copy where none is made" "the storage stack makes no copy"
# A web stack left from before hosting was switched off is no reason to refuse: no deploy touches it.
cfg; fresh_state; STUB_ABSENT=evidence-copy run "$TMPD/cfg.json" --run-id s32 --yes --until inventory
[[ $rc -eq 0 ]] && ok "a web stack that the configuration no longer has is left alone" || bad "a left-over web stack ($rc): $out"
# The tables a stack's functions really use, not only those the storage stack calls live: a stack
# deployed at another time can still write to the ones before.
for stack in ingestion archive processing; do
  fresh_state; STUB_BOUND="$stack=(.Resources[] | select(.Properties.Environment) | .Properties.Environment.Variables | select(.MUSTER_OBSERVATIONS_TABLE) | .MUSTER_OBSERVATIONS_TABLE) = \"muster-dev-observations-g7\"" run "$TMPD/cfg.json" --run-id s20 --yes
  refuses "a $stack stack that uses another observations table is refused" "observations table in use: the configuration gives the $stack stack [muster-dev-observations], its functions use [muster-dev-observations-g7]"
done
fresh_state; STUB_BOUND='ingestion=.Resources.Read.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-dev-inventory-g3"' run "$TMPD/cfg.json" --run-id s21 --yes
refuses "one function on another table is enough" "its functions use [muster-dev-inventory-g3]"
fresh_state; STUB_BOUND='archive=.Resources.Archiver.Properties.Environment.Variables.MUSTER_CONTROL_TABLE = {"Fn::ImportValue": "x"}' run "$TMPD/cfg.json" --run-id s22 --yes
refuses "a table named by a reference cannot be judged" "cannot read which tables stack muster-dev-archive uses"
fresh_state; STUB_BOUND='archive=del(.Resources.Archiver.Properties.Environment.Variables.MUSTER_CONTROL_TABLE)' run "$TMPD/cfg.json" --run-id s28 --yes
refuses "nor does a template that leaves one table out agree" "control table in use: the configuration gives the archive stack [muster-dev-control], its functions use []"
for change in '{}' '.Resources = {}' 'null'; do
  fresh_state; STUB_BOUND="ingestion=$change" run "$TMPD/cfg.json" --run-id s23 --yes
  refuses "a template that names no table ($change) is not taken for agreement" "cannot read which tables stack muster-dev-ingestion uses"
done
fresh_state; STUB_UNTEMPLATED=processing run "$TMPD/cfg.json" --run-id s24 --yes
refuses "a template that cannot be read is refused" "cannot read which tables stack muster-dev-processing uses"
# A partial list of tables is not a shorter one, and g1 is a bare name.
for change in 'del(.StackResourceSummaries[0].ResourceType)' '.StackResourceSummaries[0].ResourceType = ""' \
  '.StackResourceSummaries += [{ResourceType: "", PhysicalResourceId: "muster-dev-observations-g5", ResourceStatus: "UPDATE_COMPLETE"}]' \
  '.StackResourceSummaries += [{ResourceType: "AWS::DynamoDB::", PhysicalResourceId: "muster-dev-observations-g5", ResourceStatus: "UPDATE_COMPLETE"}]' \
  '.StackResourceSummaries += [{ResourceType: "AWS::DynamoDB", PhysicalResourceId: "muster-dev-observations-g5", ResourceStatus: "UPDATE_COMPLETE"}]' \
  '.StackResourceSummaries += [{ResourceType: "AWS::DynamoDB::Table\n", PhysicalResourceId: "muster-dev-observations-g5", ResourceStatus: "UPDATE_COMPLETE"}]' \
  '.StackResourceSummaries += [{ResourceType: "AWS::DynamoDB::Table", PhysicalResourceId: "muster-dev-observations-g5", ResourceStatus: "DELETE_COMPLETE\n"}]' '.StackResourceSummaries[0].ResourceStatus = ""' 'del(.StackResourceSummaries[0].ResourceStatus)' 'del(.StackResourceSummaries[0].PhysicalResourceId)' '.StackResourceSummaries = []' 'null'; do
  fresh_state; STUB_RESOURCES=$change run "$TMPD/cfg.json" --run-id s25 --yes
  refuses "a partial list of the stack's tables is no list: $change" "cannot read what stack muster-dev-storage holds"
done
fresh_state; STUB_RESOURCES='(.StackResourceSummaries[] | select(.PhysicalResourceId == "muster-dev-control") | .PhysicalResourceId) = "muster-dev-control-g1"' run "$TMPD/cfg.json" --run-id s26 --yes
refuses "a table named -g1 is not generation 1 of the control table" "the storage stack has tables this version does not know: [muster-dev-control-g1]"
# The status in the answer the tables were read from counts, not one read before it.
fresh_state; STUB_WHEN='cloudformation describe-stacks *muster-dev-processing *' STUB_DO='echo UPDATE_IN_PROGRESS > "$DEPLOYED/status-processing"' run "$TMPD/cfg.json" --run-id s27 --yes
refuses "a deploy that begins during the check is refused" "muster-dev-processing is UPDATE_IN_PROGRESS"
# How a number is spelled changes no table's name.
jq -c 'del(.observations, .control, .inventory)' "$TMPD/cfg.json" | sed 's/}$/,"observations":{"tableGeneration":1.0},"control":{"tableGeneration":1e0},"inventory":{"tableGeneration":1.0,"retainedGenerations":[]}}/' > "$TMPD/spelled.json"
fresh_state; run "$TMPD/spelled.json" --run-id sp --yes --until inventory
[[ $rc -eq 0 && "$out" == *"observations g1 -> g2, control g1 -> g2, inventory g1 -> g2"* && "$out" != *"is gone"* ]] && grep -q 'scan .*--table-name muster-dev-observations --index' "$AWS_LOG" && cmp -s "$TMPD/spelled.json" "$(state sp)/original.json" &&
  ok "a generation written 1.0 is generation 1, and the live table is drained" || bad "spelled numbers ($rc): $out"
# The evidence copy, when it is in this account, is one of the stacks a deploy touches.
cfg '.account = 123456789012 | .evidenceCopy = {enabled: true, region: "example-region-2", account: "123456789012"}'
fresh_state; STUB_ABSENT=web STUB_FOREIGN=evidence-copy run "$TMPD/cfg.json" --run-id s13n --yes
refuses "so is one whose account is written as text beside a number" "stack muster-dev-evidence-copy"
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
[[ $rc -eq 2 && "$out" == *"has no run.json"* ]] && unchanged && ok "a run whose saved numbers are lost does not choose others" || bad "lost run.json ($rc): $out"

# ---- Before each deploy, what is deployed is read again.
jq '.processing.paused = true' "$TMPD/cfg.json" > "$TMPD/other-freeze.json"; jq "$switched" "$TMPD/cfg.json" > "$TMPD/other-switch.json"
fresh_state; STUB_INTRUDER=freeze:$TMPD/other-freeze.json run "$TMPD/cfg.json" --run-id i1 --yes
[[ $rc -eq 2 && "$out" == *"not where run i1 left it"* && ! -e "$(state i1)/deployed" ]] && unchanged &&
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
fresh_state; STUB_WHEN='cloudwatch get-metric-statistics *decisionarchive*' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i14 --yes
[[ $rc -eq 2 && "$out" == *"not where run i14 left it"* ]] && ! grep -q 'restore-table' "$AWS_LOG" && ok "a deploy that came in during the last wait stops the recovery" || bad "before the recovery ($rc): $out"
fresh_state; STUB_WHEN='dynamodb describe-continuous-backups *LatestRestorableDateTime*' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i15 --yes
[[ $rc -eq 2 && "$out" == *"not where run i15 left it"* ]] && ! grep -q 'restore-table' "$AWS_LOG" && ok "so does one that came in while the recovery point was waited for" || bad "waiting for the recovery point ($rc): $out"
fresh_state; STUB_WHEN='dynamodb describe-table *control-pitr*' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i16 --yes
[[ $rc -eq 2 && "$out" == *"not where run i16 left it"* ]] && ! grep -q 'tag-resource' "$AWS_LOG" && ok "one that came in during the recovery stops the tagging of its table" || bad "during the recovery ($rc): $out"
fresh_state; STUB_WHEN='dynamodb list-tags-of-resource *' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i9 --yes
[[ $rc -eq 2 && "$out" == *"not where run i9 left it"* ]] && ! grep -q 'control-copy-cli' "$AWS_LOG" && ok "one that came in during the tagging stops the control copy" || bad "before the copy ($rc): $out"
fresh_state; STUB_WHEN='PNPM *control-copy-cli*' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-switch.json" run "$TMPD/cfg.json" --run-id i10 --yes
[[ $rc -eq 2 && "$out" == *"not where run i10 left it"* ]] && ! grep -q '^REBUILD' "$AWS_LOG" && ok "a deploy that came in during the control copy stops the runner" || bad "before the runner ($rc): $out"
fresh_state; STUB_WHEN='REBUILD observations *' STUB_DO='echo "{}" > "$DEPLOYED/ingestion.json"' run "$TMPD/cfg.json" --run-id i11 --yes
[[ $rc -eq 2 && "$out" == *"maintenance.ingestion: the configuration says true, the deployed function runs with false"* && "$(deploys)" == "freeze.json observations.json " ]] &&
  ok "ingestion reopened while the evidence was read stops the restore before the inventory stage" || bad "reopened ($rc): $out"
# A step accepts only its own stage, not the next one that a resume accepts.
fresh_state; cfg '.rebuild.shards = 32'
STUB_OCCURRENCES=50000000 run "$TMPD/cfg.json" --run-id i12 --yes --confirm --until inventory --prewarm
rewind i12 warmed observations; deployed_at i12 inventory; run "$TMPD/cfg.json" --run-id i12 --yes --confirm
[[ $rc -eq 2 && "$out" == *"not where run i12 left it"* ]] && unchanged && ok "nothing is pre-warmed over another stage" || bad "pre-warm stage ($rc): $out"
deployed_at i12 observations; cp "$(state i12)/inventory.json" "$TMPD/other-inventory.json"
STUB_WHEN='dynamodb describe-continuous-backups *' STUB_DO='cp "$OTHER" "$DEPLOYED/storage.json"' OTHER="$TMPD/other-inventory.json" run "$TMPD/cfg.json" --run-id i12 --yes --confirm
[[ $rc -eq 2 && "$out" == *"not where run i12 left it"* ]] && unchanged && ok "nor over one that came in just before it" || bad "pre-warm, late deploy ($rc): $out"
cfg; fresh_state; run "$TMPD/cfg.json" --run-id i13 --yes --until inventory
rewind i13 inventory-stage inventory; deployed_at i13 switch; run "$TMPD/cfg.json" --run-id i13 --yes
[[ $rc -eq 2 && "$out" == *"not where run i13 left it"* ]] && unchanged && ok "the inventory stage does not run over another stage" || bad "inventory stage ($rc): $out"
# A runner that does not answer is not taken for one that a switch begun before has removed.
fresh_state; run "$TMPD/cfg.json" --run-id i17 --yes --until inventory; STUB_STATUS=error run "$TMPD/cfg.json" --run-id i17 --yes
[[ $rc -eq 1 && "$out" == *"cannot read run i17's record"* ]] && unchanged && ok "nor is the switch deployed while the runner cannot be asked whether it is done" || bad "unread status ($rc): $out"
fresh_state; STUB_FAIL=freeze run "$TMPD/cfg.json" --run-id i5 --yes
[[ $rc -eq 1 && "$(cat "$(state i5)/deployed")" == "base freeze" ]] && ok "a failed first deploy counts as begun" || bad "deployed record ($rc)"
run "$TMPD/cfg.json" --run-id i5 --yes --until inventory; [[ $rc -eq 0 ]] && ok "and its run resumes" || bad "resume after a failed freeze ($rc): $out"


# ---- What a run may find is what its own last deploy can have left, and nothing else.
now_at() { # now_at STACK=RUN/STAGE[:EDIT]...: those stacks are as that stage leaves them
  local part from
  for part in "$@"; do from=${part#*=}; jq "$([[ $from == *:* ]] && echo "${from#*:}" || echo .)" "$(state "${from%%/*}")/$(sed 's/:.*//; s,.*/,,' <<<"$from").json" > "$DEPLOYED/${part%%=*}.json"; done
}
stopped_at() { # stopped_at NAME TEXT: resuming refuses, saying TEXT, with nothing changed
  [[ $rc -eq 2 && "$out" == *"$2"* ]] && unchanged && ok "$1" || bad "$1 ($rc): $(tail -4 <<<"$out")"
}
# Ingestion reopened while the question before the inventory stage waits: that is how the next stage
# leaves the two pauses, and reports would go into a table the evidence pass has read already.
fresh_state; STUB_WHEN='PNPM inventory.json *cdk diff*' STUB_DO='jq ".maintenance.ingestion = false" "$DEPLOYED/ingestion.json" > "$DEPLOYED/i" && mv "$DEPLOYED/i" "$DEPLOYED/ingestion.json"' run "$TMPD/cfg.json" --run-id j1 --yes
[[ $rc -eq 2 && "$out" == *"maintenance.ingestion: the configuration says true, the deployed function runs with false"* && "$(deploys)" == "freeze.json observations.json " ]] &&
  ok "ingestion reopened during a preview is not taken for the next stage" || bad "reopened in the preview ($rc): $out"
# On a retry of a recorded attempt each stack is wholly at one stage or the other.
fresh_state; STUB_PART=inventory run "$TMPD/cfg.json" --run-id j2 --yes; now_at ingestion=j2/observations:.maintenance.ingestion=false; run "$TMPD/cfg.json" --run-id j2 --yes
stopped_at "a retry does not accept a stack that is at neither stage" "maintenance.ingestion"
# Storage goes first, so nothing is ever past it.
fresh_state; STUB_FAIL=observations run "$TMPD/cfg.json" --run-id j3 --yes; now_at processing=j3/observations; run "$TMPD/cfg.json" --run-id j3 --yes
stopped_at "a stack ahead of the storage stack is not this run's work" "the processing stack is already at observations, and the storage stack only at freeze"
# A stage this run has not tried to deploy is not its own, however well it matches.
fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id j4 --yes; deployed_at j4 inventory; run "$TMPD/cfg.json" --run-id j4 --yes
stopped_at "the next stage, never tried, is not accepted on resume" "not where run j4 left it"
# The runner must be this run's: its function, its shards and the table it fills.
while read -r edit; do
  fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id j5 --yes; now_at "processing=j5/observations:$edit"; run "$TMPD/cfg.json" --run-id j5 --yes
  stopped_at "another runner is not taken for this run's: $edit" "rebuild runner: the configuration gives a restore runner in its observations stage (muster-dev-rebuild, 4 shards) filling muster-dev-inventory-g2 from muster-dev-observations-g2"
done <<'RUNNERS'
.rebuild.restore.observationsGeneration=9
.rebuild.restore.controlGeneration=9
.rebuild.shards=9
.rebuild.targetGeneration=9
.rebuild.mode="repair"
RUNNERS
fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id j6 --yes; STUB_FUNCTION=muster-dev-other run "$TMPD/cfg.json" --run-id j6 --yes
stopped_at "nor is another function" "deployed is a restore runner in its observations stage (muster-dev-other, 4 shards)"
# Stacks deleted and made again have the same names, tags and tables, and not the run's data.
for stack in storage ingestion archive processing; do
  fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id j7 --yes; echo "$stack" > "$DEPLOYED/again"; run "$TMPD/cfg.json" --run-id j7 --yes
  stopped_at "a run does not go on in an installation whose $stack stack was made again" "the $stack stack is not the one this began with"
done
# A finished run says so again only while its switch is still what is deployed.
fresh_state; run "$TMPD/cfg.json" --run-id j8 --yes; run "$TMPD/cfg.json" --run-id j8 --yes
[[ $rc -eq 0 && "$out" == *"switched"* ]] && unchanged && ok "a finished run can be run again, and changes nothing" || bad "finished again ($rc): $out"
now_at {storage,ingestion,archive,processing}='j8/switch:.inventory={tableGeneration:3,retainedGenerations:[1,2]}'; run "$TMPD/cfg.json" --run-id j8 --yes
if [[ "$out" != *"restore: switched"* ]]; then stopped_at "a finished run does not hand back its switch.json after a later switch" "switch.json is out of date"
else bad "run again ($rc): $out"; fi
# The switch must be there whole, whatever the run's record says of the last deploy.
fresh_state; run "$TMPD/cfg.json" --run-id j11 --yes; echo "inventory switch" > "$(state j11)/deployed"; deployed_at j11 inventory; run "$TMPD/cfg.json" --run-id j11 --yes
if [[ "$out" != *"restore: switched"* ]]; then stopped_at "nor one of a switch that is not, or only partly, deployed" "switch.json is out of date"
else bad "run again ($rc): $out"; fi
# With the switched file in place, the run is still the same run.
fresh_state; run "$TMPD/cfg.json" --run-id j9 --yes; cp "$(state j9)/switch.json" "$TMPD/cfg2.json"; run "$TMPD/cfg2.json" --run-id j9 --yes
[[ $rc -eq 0 && "$out" == *"$TMPD/cfg2.json is that configuration already"* ]] && unchanged && ok "a run that wrote your file is recognized by it" || bad "switched file ($rc): $out"
fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id j10 --yes; cp "$(state j10)/switch.json" "$TMPD/cfg2.json"; run "$TMPD/cfg2.json" --run-id j10 --yes
stopped_at "but not before it has switched" "changed since run j10 started"

# ---- The run's own record: whole, or the run stops.
damaged() { # damaged NAME TEXT EDIT-COMMAND: with $D the state folder of a run that failed after its first two deploys
  fresh_state; STUB_OBS_RC=1 run "$TMPD/cfg.json" --run-id k1 --yes --hold-ingestion; D=$(state k1); eval "$3"; run "$TMPD/cfg.json" --run-id k1 --yes
  stopped_at "$1" "$2"
}
edit_json() { jq "$2" "$1" > "$TMPD/t" && cp "$TMPD/t" "$1"; }
for change in 'del(.hold)' '.hold = "true"' '.observations = "2"' '.control = 1.5' 'del(.stacks)' 'del(.stacks.archive)' '.stacks.storage = null'; do
  damaged "a damaged record is not read: $change" "cannot read this run's fresh generations, stacks and --hold-ingestion choice" "edit_json \$D/run.json '$change'"
done
damaged "nor are two in one file" "cannot read this run's fresh generations" 'cat $D/run.json $D/run.json > "$TMPD/t"; cp "$TMPD/t" $D/run.json'
for line in '' 'freeze' 'inventory' 'observations base' 'base; ls' 'nowhere'; do
  damaged "a record of the deployment that says '$line' is not followed" "" "echo '$line' > \$D/deployed"
done
# Without the record of its deploys it would pass for a new run, and get the ids of whatever stacks
# are there now.
damaged "a run that lost its record of what it deployed is not taken for a new one" "its record of what it deployed" 'rm $D/deployed; cp $D/run.json "$TMPD/was"'
cmp -s "$TMPD/was" "$D/run.json" && ok "and its other record stays as it was" || bad "run.json was written again"
# A run an older version of this script started has no run.json: it is not taken for a new one.
fresh_state; mkdir -p "$(state old)"; cp "$TMPD/cfg.json" "$(state old)/base.json"; cp "$TMPD/cfg.json" "$(state old)/freeze.json"; echo muster-dev-control-pitr-old > "$(state old)/scratch-created"
before=$(cd "$(state old)" && cksum *); run "$TMPD/cfg.json" --run-id old --yes
if [[ "$out" == *"scratch table muster-dev-control-pitr-old "*"nothing proves"* && "$(cd "$(state old)" && cksum *)" == "$before" ]]; then stopped_at "an older version's run is refused, and its folder left as it is" "an older version of this script started it"
else bad "run again ($rc): $out"; fi
# A record that cannot be written (a full disk; here, a folder in its place) stops the run at that step.
fresh_state; STUB_WHEN='PNPM freeze.json *cdk deploy*' STUB_DO='mkdir "$(dirname "$MUSTER_CONFIG")/steps"' run "$TMPD/cfg.json" --run-id k2 --yes
[[ $rc -eq 1 && "$out" == *"freeze is done, but cannot be recorded"* && "$(deploys)" == "freeze.json " ]] && ok "a step that cannot be recorded stops the run" || bad "unwritable steps ($rc): $out"
fresh_state; STUB_WHEN='PNPM freeze.json *cdk deploy*' STUB_DO='mkdir "$(dirname "$MUSTER_CONFIG")/frozen-at.new"' run "$TMPD/cfg.json" --run-id k3 --yes
[[ $rc -eq 1 && "$out" == *"cannot record when the freeze ended"* && ! -e "$(state k3)/frozen-at" ]] && ok "nor does it go on without the time of the freeze" || bad "unwritable frozen-at ($rc): $out"
fresh_state; STUB_WHEN='PNPM freeze.json *cdk diff*' STUB_DO='mkdir "$(dirname "$MUSTER_CONFIG")/deployed.new"' run "$TMPD/cfg.json" --run-id k4 --yes
[[ $rc -eq 2 && "$out" == *"nothing was changed by this step"* ]] && unchanged && ok "nor does it deploy what it cannot record" || bad "unwritable deployed ($rc): $out"

finish "restore state"
