#!/usr/bin/env bash
# Tests for scripts/check-deployed.sh (INV-DEP3), the deployed-state check. Offline: aws is a
# stand-in that answers from fixture files (each stack as deployed, a rebuild run, a table's
# creation time) and logs every call; the synthesized deployment is a folder of templates.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)" || { echo "test-check-deployed: cannot create a temporary directory" >&2; exit 1; }; trap 'rm -rf "$TMP"' EXIT
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
fails=0
ok()  { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails+1)); }
command -v jq >/dev/null || { echo "test-check-deployed: jq is required" >&2; exit 1; }
while read -r var; do unset "$var"; done < <(compgen -e | grep -E '^AWS_' || true)

F="$TMP/f" A="$TMP/f/assembly" D="$TMP/f/deployed"
mkdir -p "$TMP/bin"
cat > "$TMP/bin/aws" <<'EOF'
#!/usr/bin/env bash
F="$(cd "$(dirname "$0")/../f" && pwd)"
echo "AWS $*" >> "$F/log"
arg() { local prev='' a; for a in "${@:2}"; do [[ $prev == "$1" ]] && { echo "$a"; return; }; prev=$a; done; }
case " $* " in
  *" sts get-caller-identity "*) jq -n --arg a "$(cat "$F/caller")" '$a' ;;
  *" cloudformation describe-stacks "*)
    name=$(arg --stack-name "$@")
    [[ -e $F/deny && -e $F/newcli ]] && { printf '\naws: [ERROR]: An error occurred (AccessDenied) when calling the DescribeStacks operation\n' >&2; exit 254; }
    [[ -e $F/deny ]] && { echo "An error occurred (AccessDenied) when calling the DescribeStacks operation" >&2; exit 254; }
    if [[ -f $F/deployed/$name.desc.json ]]; then
      [[ -e $F/malformed ]] && { echo '{"Stacks": [{}]}'; exit 0; }
      jq '{Stacks: [.]}' "$F/deployed/$name.desc.json"
    else
      [[ -e $F/oddmissing ]] && { echo "An error occurred (AccessDenied): Stack with id $name does not exist in this view" >&2; exit 254; }
      # AWS CLI 2.38 and later prefix "aws: [ERROR]: "; earlier versions print the message bare.
      [[ -e $F/newcli ]] && p='aws: [ERROR]: ' || p=''
      printf '\n%sAn error occurred (ValidationError) when calling the DescribeStacks operation: Stack with id %s does not exist\n' "$p" "$name" >&2; exit 254
    fi ;;
  *" cloudformation get-template "*)
    [[ -e $F/notemplate ]] && { echo "An error occurred (Throttling)" >&2; exit 254; }
    id=$(arg --stack-name "$@"); name=${id#*:stack/}; name=${name%%/*}
    cat "$F/deployed/$name.template.json" ;;
  *" dynamodb get-item "*)
    if [[ -f $F/run.json ]]; then jq '{Item: .}' "$F/run.json"; else echo '{}'; fi ;;
  *" dynamodb describe-table "*)
    table=$(arg --table-name "$@")
    if [[ -f $F/tables/$table ]]; then cat "$F/tables/$table"
    else echo "An error occurred (ResourceNotFoundException) when calling the DescribeTable operation" >&2; exit 254; fi ;;
  *) echo "unexpected call" >&2; exit 254 ;;
esac
EOF
chmod +x "$TMP/bin/aws"
export PATH="$TMP/bin:$PATH"

# fixture PREFIX ENVIRONMENT: a deployment of every stack, deployed exactly as synthesized, under
# removalPolicy retain. Storage's live tables are generation 1; processing runs.
fixture() {
  local p=$1 e=$2 name
  rm -rf "$F" && mkdir -p "$A" "$D" "$F/tables"
  echo 123456789012 > "$F/caller"
  jq -n --arg p "$p" --arg e "$e" '{environment: $e, namePrefix: $p, removalPolicy: "retain", account: "123456789012", region: "us-east-1"}' > "$F/config.json"
  local lib='def kept: {DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain"};
    def table($n): {Type: "AWS::DynamoDB::Table", Properties: {TableName: $n}} + kept;
    def fn($v): {Type: "AWS::Lambda::Function", Properties: {Environment: {Variables: $v}}};
    def n($t): "\($p)-\($e)-\($t)";'
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {
      Observations: table(n("observations")), InventoryG1: table(n("inventory-g1")), Control: table(n("control")),
      AccessLogs: ({Type: "AWS::S3::Bucket", Properties: {}} + kept),
      Evidence: ({Type: "AWS::S3::Bucket", Properties: {ReplicationConfiguration: {Role: {"Fn::GetAtt": ["CopyRole", "Arn"]},
        Rules: [{Id: "evidence-copy", Priority: 1, Status: "Enabled", Filter: {Prefix: ""}, DeleteMarkerReplication: {Status: "Disabled"},
          Destination: {Bucket: {"Fn::Join": ["", ["arn:", {Ref: "AWS::Partition"}, ":s3:::\(n("evidence-copy"))"]]}, Metrics: {Status: "Enabled"}}}]}}} + kept),
      CopyRole: {Type: "AWS::IAM::Role", Properties: {}},
      CopyRolePolicy: {Type: "AWS::IAM::Policy", Properties: {Roles: [{Ref: "CopyRole"}], PolicyDocument: {Statement: [
        {Sid: "CopyToDestination", Effect: "Allow", Action: ["s3:ReplicateObject", "s3:ReplicateTags"], Resource: "*",
         Condition: {StringEquals: {"aws:ResourceAccount": "123456789012"}}}]}}},
      EvidencePolicy: ({Type: "AWS::S3::BucketPolicy", Properties: {}} + kept),
      DataKey: ({Type: "AWS::KMS::Key", Properties: {}} + kept)},
    Outputs: {ObservationsTableName: {Value: {Ref: "Observations"}}, InventoryTableName: {Value: {Ref: "InventoryG1"}},
      ControlTableName: {Value: {Ref: "Control"}}, EvidenceCopyBucketName: {Value: n("evidence-copy")}, EvidenceCopyRegion: {Value: "us-west-2"}}}' > "$A/$p-$e-storage.template.json"
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {
      Api: fn({MUSTER_INVENTORY_TABLE: n("inventory-g1"), MUSTER_CONTROL_TABLE: n("control"), MUSTER_OBSERVATIONS_TABLE: n("observations")}),
      Read: {Type: "AWS::ApiGatewayV2::Route", Properties: {RouteKey: "GET /v1/sources", AuthorizationType: "JWT"}},
      Ingest: {Type: "AWS::ApiGatewayV2::Route", Properties: {RouteKey: "POST /v1/observations", AuthorizationType: "CUSTOM"}},
      Access: ({Type: "AWS::Logs::LogGroup", Properties: {LogGroupName: "/muster/\($e)/api-access"}} + kept)}}' > "$A/$p-$e-ingestion.template.json"
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {Archiver: fn({MUSTER_OBSERVATIONS_TABLE: n("observations"), MUSTER_CONTROL_TABLE: n("control")})}}' > "$A/$p-$e-archive.template.json"
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {
      Worker: fn({MUSTER_INVENTORY_TABLE: n("inventory-g1"), MUSTER_CONTROL_TABLE: n("control"), MUSTER_OBSERVATIONS_TABLE: n("observations")}),
      WorkerLogs: ({Type: "AWS::Logs::LogGroup", Properties: {LogGroupName: "/muster/\($e)/worker"}} + kept)},
    Outputs: {Paused: {Value: "false"}}}' > "$A/$p-$e-processing.template.json"
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {Site: ({Type: "AWS::S3::Bucket", Properties: {}} + kept),
      Distribution: {Type: "AWS::CloudFront::Distribution", Properties: {DistributionConfig: {Comment: "Muster web interface (\($e))"}}}}}' > "$A/$p-$e-web.template.json"
  jq -n --arg p "$p" --arg e "$e" "$lib"' {Resources: {Copy: ({Type: "AWS::S3::Bucket", Properties: {BucketName: n("evidence-copy"), ObjectLockEnabled: true}} + kept)}}' > "$A/$p-$e-evidence-copy.template.json"
  jq -n --arg p "$p-$e" '{version: "48.0.0", artifacts: (
      [["evidence-copy", "us-west-2", []], ["storage", "us-east-1", ["evidence-copy"]], ["ingestion", "us-east-1", ["storage"]],
       ["archive", "us-east-1", ["storage"]], ["processing", "us-east-1", ["storage"]], ["web", "us-east-1", ["ingestion"]]]
      | map({key: "\($p)-\(.[0])", value: {type: "aws:cloudformation:stack", environment: "aws://123456789012/\(.[1])",
          properties: {templateFile: "\($p)-\(.[0]).template.json"}, dependencies: ([.[2][] | "\($p)-\(.)"] + ["\($p)-\(.[0]).assets"])}})
      | from_entries + {"x.assets": {type: "cdk:asset-manifest"}})}' > "$A/manifest.json"
  local i=0 short region
  P=$p E=$e
  for short in evidence-copy storage ingestion archive processing web; do
    name="$p-$e-$short" region=us-east-1; [[ $short == evidence-copy ]] && region=us-west-2
    i=$((i + 1))
    cp "$A/$name.template.json" "$D/$name.template.json"
    jq -n --arg n "$name" --arg r "$region" --arg i "$i" --arg p "$p" --arg e "$e" --slurpfile t "$A/$name.template.json" \
      '{StackName: $n, StackId: "arn:aws:cloudformation:\($r):123456789012:stack/\($n)/00000000-0000-0000-0000-00000000000\($i)",
        StackStatus: "UPDATE_COMPLETE", CreationTime: "2026-11-01T00:00:00.000000+00:00", LastUpdatedTime: "2026-12-01T00:00:00.000000+00:00",
        Tags: [{Key: "muster:environment", Value: $e}, {Key: "muster:prefix", Value: $p}], Outputs: []}' > "$D/$name.desc.json"
    resync "$short"
  done
}
# new|dep|desc SHORT JQ: change one stack's synthesized template, deployed template or description.
edit() { local f=$1 tmp="$TMP/edit.json"; shift; jq "$@" "$f" > "$tmp" && mv "$tmp" "$f"; }
new() { local s=$1; shift; edit "$A/$P-$E-$s.template.json" "$@"; }
# resync SHORT: the description's outputs, as CloudFormation resolves the deployed template's.
resync() {
  [[ -f $D/$P-$E-$1.desc.json ]] || return 0
  edit "$D/$P-$E-$1.desc.json" --slurpfile t "$D/$P-$E-$1.template.json" '.Outputs = [($t[0].Outputs // {}) | to_entries[]
    | {OutputKey: .key, OutputValue: (.value.Value | if type == "string" then .
        elif type == "object" and (.Ref | type) == "string" then ($t[0].Resources[.Ref].Properties.TableName // null) else null end)}
    | select(.OutputValue != null)]'
}
dep() { local s=$1; shift; edit "$D/$P-$E-$s.template.json" "$@" && resync "$s"; }
desc() { local s=$1; shift; edit "$D/$P-$E-$s.desc.json" "$@"; }
both() { new "$@"; dep "$@"; }
cfg() { edit "$F/config.json" "$@"; }
gone() { rm -f "$D/$P-$E-$1.desc.json" "$D/$P-$E-$1.template.json"; }
unsynth() { rm -f "$A/$P-$E-$1.template.json"; edit "$A/manifest.json" --arg n "$P-$E-$1" 'del(.artifacts[$n])'; }
stackid() { jq -r .StackId "$D/$P-$E-$1.desc.json"; }

# check COMMAND ARGS: run the check; rc and its output are kept.
# APPK, main unless set, is which app the assembly is.
check() { : > "$F/log"; bash "$HERE/check-deployed.sh" "$A" "$F/config.json" "$@" --app "${APPK:-main}" > "$TMP/out" 2>&1; rc=$?; }
passes() { [[ $rc -eq 0 && $(<"$TMP/out") != *refused* ]] && ok "$1" || bad "$1 ($rc): $(<"$TMP/out")"; }
refuses() { # refuses WHAT TEXT...: exit 1, each text among the reasons
  local what=$1 t; shift
  [[ $rc -eq 1 ]] || { bad "$what: rc $rc: $(<"$TMP/out")"; return; }
  for t in "$@"; do [[ $(<"$TMP/out") == *"$t"* ]] || { bad "$what: no \"$t\" in: $(<"$TMP/out")"; return; }; done
  ok "refused: $what"
}
cannot() { [[ $rc -eq 2 && $(<"$TMP/out") == *"$2"* ]] && ok "stops: $1" || bad "$1 ($rc): $(<"$TMP/out")"; }

# ---- Nothing changed: every stack matches.
fixture muster qa
check deploy --all; passes "a deployment that matches what is deployed passes"
[[ $(grep -c 'describe-stacks' "$F/log") -eq 6 && $(grep -c 'get-template' "$F/log") -eq 6 ]] &&
  grep -q 'describe-stacks --region us-west-2 --stack-name muster-qa-evidence-copy' "$F/log" &&
  grep -q -- '--output json sts get-caller-identity --region us-west-2 ' "$F/log" &&
  ok "every stack is read in its own region, and the account in a stack's region" || bad "calls: $(cat "$F/log")"
check deploy muster-qa-web --exclusively; passes "a deploy of one stack passes when nothing differs"
! grep -qE 'dynamodb' "$F/log" && ok "only a switch reads DynamoDB" || bad "dynamodb read: $(grep dynamodb "$F/log")"

# ---- Where it runs: the credentials' account must be each stack's.
echo 210987654321 > "$F/caller"; check deploy --all
cannot "credentials for another account" "is for account 123456789012, but these credentials are for 210987654321"
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-qa-web"].environment = "aws://unknown-account/unknown-region"'
check deploy --all; cannot "a stack with no account or region" "the configuration must name account and region"
# --copy: a copy app's deployment holds the copy alone, in its own account.
fixture muster qa
for s in storage ingestion archive processing web; do unsynth "$s"; done
edit "$A/manifest.json" '.artifacts["muster-qa-evidence-copy"].environment = "aws://210987654321/us-west-2"'
echo 210987654321 > "$F/caller"; desc evidence-copy '.StackId |= sub(":123456789012:"; ":210987654321:")'
APPK=copy check deploy; passes "the evidence copy's own app is checked in the copy's account"
check deploy; cannot "the copy's app taken for the main app" "is not the main app: it holds no muster-qa-storage stack"
echo 123456789012 > "$F/caller"; APPK=copy check deploy
cannot "the copy's app with the main account's credentials" "is for account 210987654321"
fixture muster qa; APPK=copy check deploy --all; cannot "the main app taken for the copy's" "is not the evidence-copy app"
# CDK selects stacks by display name, deploys them by stack name; the check judges them by ID.
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-qa-web"].displayName = "muster-qa-ingestion"'
check deploy muster-qa-web --exclusively; cannot "a display name other than the stack's ID" "has a name or display name other than its ID"
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-qa-web"].properties.stackName = "muster-qa-ingestion"'
check deploy --all; cannot "a stack name other than the stack's ID" "has a name or display name other than its ID"

# ---- What CloudFormation says: only "does not exist" means new; anything else stops the check.
fixture muster qa; for s in evidence-copy storage ingestion archive processing web; do gone "$s"; done
check deploy --all; passes "a first deploy (no stack exists) passes"
fixture muster qa; for s in evidence-copy storage ingestion archive processing web; do gone "$s"; done; touch "$F/newcli"
check deploy --all; passes "a first deploy passes with AWS CLI 2.38's error format too"
fixture muster qa; touch "$F/deny" "$F/newcli"; check deploy --all; cannot "access denied, in AWS CLI 2.38's format" "cannot read muster-qa-evidence-copy from CloudFormation: aws: [ERROR]: An error occurred (AccessDenied)"
fixture muster qa; touch "$F/deny"; check deploy --all; cannot "access denied" "cannot read muster-qa-evidence-copy from CloudFormation"
fixture muster qa; touch "$F/malformed"; check deploy --all; cannot "a malformed answer" "cannot read muster-qa-evidence-copy's description"
fixture muster qa; touch "$F/notemplate"; check deploy --all; cannot "a template that cannot be read" "cannot read muster-qa-evidence-copy's deployed template"
for status in ROLLBACK_COMPLETE REVIEW_IN_PROGRESS UPDATE_IN_PROGRESS UPDATE_ROLLBACK_FAILED DELETE_FAILED; do
  fixture muster qa; desc storage --arg s "$status" '.StackStatus = $s'
  check deploy --all; refuses "a stack in $status" "muster-qa-storage is $status"
  check destroy --all
  refuses "a destroy of a stack in $status" "muster-qa-storage is $status"
done
for status in CREATE_COMPLETE UPDATE_ROLLBACK_COMPLETE IMPORT_COMPLETE; do
  fixture muster qa; desc storage --arg s "$status" '.StackStatus = $s'; check deploy --all; passes "a stack in $status passes"
done

# ---- Rule 0: a stack of another installation is never touched.
# Prefix muster with environment qa-dev, and prefix muster-qa with environment dev, name the same stacks.
fixture muster qa-dev
for s in evidence-copy storage ingestion archive processing web; do desc "$s" '.Tags |= map(select(.Key != "muster:prefix"))'; done
cfg '.namePrefix = "muster-qa" | .environment = "dev"'
for command in deploy destroy; do
  check "$command" --all
  refuses "the other installation of a hyphen pair ($command)" "muster-qa-dev-storage belongs to environment qa-dev, not dev"
done
check deploy --all --adopt "$(stackid storage)"
refuses "a tagged stack of another installation, even with --adopt" "belongs to environment qa-dev, not dev" "--adopt $(stackid storage) names no untagged stack"
fixture muster qa; desc archive '.Tags = [{Key: "muster:environment", Value: "qa"}, {Key: "muster:prefix", Value: "other"}]'
check deploy --all; refuses "another prefix's tag" "muster-qa-archive belongs to name prefix other, not muster"
# The web stack had no tags before this check: its distribution and its storage stack vouch for it.
fixture muster qa; desc web '.Tags = []'
check deploy --all; passes "an untagged web stack whose distribution and storage stack name this environment"
check destroy --all; passes "the same, for destroy"
dep web '.Resources.Distribution.Properties.DistributionConfig.Comment = "Muster web interface (qa-dev)"'
check deploy --all; refuses "an untagged web stack whose distribution names another environment" "muster-qa-web carries no muster:environment tag" "--adopt $(stackid web)"
check deploy --all --adopt "$(stackid web)"; passes "the same, adopted by its exact stack ID"
check deploy --all --adopt "$(stackid web | sed 's/0001$/0009/; s/0006$/0009/')"
refuses "--adopt naming another stack ID" "carries no muster:environment tag" "names no untagged stack"
fixture muster qa; desc web '.Tags = []'; desc storage '.Tags = []'
check deploy --all; refuses "an untagged web stack whose storage stack is untagged too" "muster-qa-web carries no muster:environment tag" "muster-qa-storage carries no muster:environment tag"
check deploy --all --adopt "$(stackid web)" --adopt "$(stackid storage)"; passes "both adopted by stack ID"
fixture muster qa; desc web '.Tags = []'; gone storage
check deploy muster-qa-web --exclusively; refuses "an untagged web stack with no storage stack to vouch for it" "muster-qa-web carries no muster:environment tag"

# ---- Rule 1: the live tables stay live. A stale file, even for one stack, is refused.
fixture muster qa
new storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2" | .Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")'
for policy in retain destroy; do
  cfg --arg p "$policy" '.removalPolicy = $p'
  check deploy muster-qa-ingestion --exclusively
  refuses "a stale generation, for an ingestion-only deploy (removalPolicy $policy)" "would make muster-qa-inventory-g2 the live inventory table in place of muster-qa-inventory-g1: a rebuild's switch is named"
done
check deploy --all --allow storage/InventoryG1:remove
refuses "a live-table change cannot be overridden with --allow" "would make muster-qa-inventory-g2 the live inventory table"
fixture muster qa; new storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2" | .Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2") | del(.Resources.InventoryG1)'
check deploy --all; refuses "a stale file that drops the live table" "the live inventory table in place of" "would remove its AWS::DynamoDB::Table InventoryG1 (muster-qa-inventory-g1)"
# The stale swap: deployed g2 live with g1 retained; the file swaps them back.
fixture muster qa
both storage '.Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")'
dep storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'
for policy in retain destroy; do
  cfg --arg p "$policy" '.removalPolicy = $p'
  check deploy --all; refuses "the stale swap (removalPolicy $policy)" "would make muster-qa-inventory-g1 the live inventory table in place of muster-qa-inventory-g2"
done
check destroy --all; passes "destroy compares no generations (what it deletes is checked below)"
for fam in Observations Control; do
  fixture muster qa
  new storage --arg f "$fam" '.Resources[$f + "G2"] = (.Resources[$f] | .Properties.TableName += "-g2") | .Outputs[$f + "TableName"].Value.Ref = $f + "G2"'
  check deploy --all; refuses "a ${fam,,} switch through deploy.sh" "only scripts/restore.sh switches the ${fam,,} table"
done
fixture muster qa; new storage 'del(.Outputs.InventoryTableName)'
check deploy --all; refuses "a storage template that names no live table" "cannot read which inventory table is live in the new storage template"
# Adding a generation (a rebuild's target) is allowed; dropping a retained one is a removal.
fixture muster qa; new storage '.Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")'
check deploy --all; passes "adding a rebuild target generation"
fixture muster qa; dep storage '.Resources.InventoryG0 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g0")'
check deploy --all; refuses "dropping a retained generation" "muster-qa-storage would remove its AWS::DynamoDB::Table InventoryG0 (muster-qa-inventory-g0); if that is intended, name it with --allow storage/InventoryG0:remove"
check deploy --all --allow storage/InventoryG0:remove; passes "dropping a retained generation, named"
check deploy --all --allow muster-qa-storage/InventoryG0:remove; passes "the same, naming the stack in full"

# ---- Switching the inventory table.
switch_fixture() {
  fixture muster qa
  both storage '.Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")'
  new storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'
  for s in ingestion processing; do new "$s" '.Resources[] |= (if .Type == "AWS::Lambda::Function" then .Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2" else . end)'; done
  both processing '.Outputs.Paused.Value = "true"'; desc processing '.Outputs |= map(if .OutputKey == "Paused" then .OutputValue = "true" else . end)'
  jq -n '{phase: {S: "done"}, targetTable: {S: "muster-qa-inventory-g2"}, startedAt: {S: "2026-12-05T10:00:00.250Z"}, cutoff: {S: "2026-12-05T10:00:00.250Z"}, shards: {N: "32"}}' > "$F/run.json"
  echo '"2026-12-04T09:00:00.000000+00:00"' > "$F/tables/muster-qa-inventory-g2"
}
SW=(--switch inventory:1:2 --rebuild-run r1)
switch_fixture; check deploy --all "${SW[@]}"; passes "a switch to a finished run's target, with processing paused since before the run"
[[ $(<"$TMP/out") == *"--switch: the live inventory table moves from muster-qa-inventory-g1 to muster-qa-inventory-g2, filled by rebuild run r1"* ]] &&
  ok "an accepted switch says what it does" || bad "switch note: $(<"$TMP/out")"
grep -q 'dynamodb get-item --region us-east-1 --table-name muster-qa-control --key {"pk":{"S":"REBUILD#r1"},"sk":{"S":"RUN"}} --consistent-read' "$F/log" &&
  grep -q 'dynamodb describe-table --region us-east-1 --table-name muster-qa-inventory-g2' "$F/log" &&
  ok "the run is read strongly from the deployed control table, and the target's creation time from DynamoDB" || bad "switch reads: $(cat "$F/log")"
switch_fixture; check deploy --all; refuses "a switch without --switch" "would make muster-qa-inventory-g2 the live inventory table"
switch_fixture; check deploy --all --switch inventory:1:3 --rebuild-run r1; refuses "a --switch that does not match" "--switch inventory:1:3 does not match this deploy"
switch_fixture; rm "$F/run.json"; check deploy --all "${SW[@]}"; refuses "no such run" "rebuild run r1 is not in the deployed control table"
switch_fixture; edit "$F/run.json" '.stopped = {M: {phase: {S: "views"}, reason: {S: "x"}}}'; check deploy --all "${SW[@]}"; refuses "a stopped run" "run r1 stopped"
switch_fixture; edit "$F/run.json" '.phase.S = "views"'; check deploy --all "${SW[@]}"; refuses "an unfinished run" "run r1 has not finished (phase views)"
switch_fixture; edit "$F/run.json" '.targetTable.S = "muster-qa-inventory-g3"'; check deploy --all "${SW[@]}"; refuses "a run that filled another table" "run r1 filled muster-qa-inventory-g3, not muster-qa-inventory-g2"
switch_fixture; edit "$F/run.json" '.mode = {S: "restore"}'; check deploy --all "${SW[@]}"; refuses "an evidence restore's run" "run r1 is an evidence restore"
switch_fixture; echo '"2026-12-05T10:00:00.300000+00:00"' > "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"
refuses "a target made again after the run started (by 50 ms)" "muster-qa-inventory-g2 was created after run r1 started"
switch_fixture; echo '"2026-12-05T11:00:00+01:00"' > "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"
passes "a target created before the run, in another time zone"
switch_fixture; echo 1764928800.1 > "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"; passes "a creation time in epoch seconds"
switch_fixture; rm "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"; refuses "a target that does not exist" "muster-qa-inventory-g2 does not exist"
switch_fixture; dep storage 'del(.Resources.InventoryG2)'; check deploy --all "${SW[@]}"
refuses "a target not in the deployed storage stack" "muster-qa-inventory-g2 is not in the deployed storage stack"
switch_fixture; new storage 'del(.Resources.InventoryG1)'; check deploy --all "${SW[@]}" --allow storage/InventoryG1:remove
refuses "a switch that drops the old generation" "muster-qa-inventory-g1 must stay: add 1 to inventory.retainedGenerations"
switch_fixture; desc processing '.Outputs |= map(if .OutputKey == "Paused" then .OutputValue = "false" else . end)'
check deploy --all "${SW[@]}"; refuses "a switch while processing runs" "the deployed processing stack is not paused"
switch_fixture; new processing '.Outputs.Paused.Value = "false"'; check deploy --all "${SW[@]}"
refuses "a switch that unpauses processing" "this deploy would unpause processing during the switch"
switch_fixture; desc processing '.LastUpdatedTime = "2026-12-05T10:30:00.000000+00:00"'; check deploy --all "${SW[@]}"
refuses "processing changed after the run started" "muster-qa-processing changed after run r1 started"
switch_fixture; desc processing 'del(.LastUpdatedTime) | .CreationTime = "2026-12-05T10:30:00Z"'; check deploy --all "${SW[@]}"
refuses "processing created after the run started" "changed after run r1 started"
switch_fixture; unsynth processing; check deploy --all "${SW[@]}"
refuses "a deployed processing stack missing from the deployment" "muster-qa-processing is deployed but not in this deployment"
switch_fixture; gone processing; unsynth processing; check deploy --all "${SW[@]}"; refuses "a switch with no processing stack" "a switch needs the deployed processing stack, paused"
switch_fixture; check deploy muster-qa-storage muster-qa-processing --exclusively "${SW[@]}"
refuses "a switch that leaves consumers behind" "muster-qa-ingestion uses the inventory table, so it must be deployed with the switch: select it, or use --all" "muster-qa-archive uses the inventory table"
switch_fixture; check deploy muster-qa-ingestion muster-qa-archive muster-qa-processing "${SW[@]}"
passes "a switch naming every consumer (storage comes with them)"
switch_fixture; gone archive; unsynth archive; check deploy --all "${SW[@]}"; passes "a switch where a consumer was never deployed"
# Resuming a switch that stopped part way: storage switched, processing updated by the switch itself.
resume_fixture() {
  switch_fixture; dep storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'; desc storage '.LastUpdatedTime = "2026-12-05T11:00:00Z"'
  dep processing '.Resources.Worker.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2"'
  desc processing '.LastUpdatedTime = "2026-12-05T11:05:00Z"'
}
resume_fixture; check deploy --all "${SW[@]}"; passes "the same switch run again after it stopped part way"
[[ $(<"$TMP/out") == *"--switch: the live inventory table moves from muster-qa-inventory-g1 to muster-qa-inventory-g2, filled by rebuild run r1, finishing the switch that stopped part way"* ]] &&
  ok "an accepted resume says what it finishes" || bad "resume note: $(<"$TMP/out")"
resume_fixture; dep ingestion '.Resources.Api.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2"'
check deploy --all "${SW[@]}"
refuses "a resume with no stack left on the old generation (processing may since have run)" "no deployed stack still uses muster-qa-inventory-g1, so there is no switch from it to finish"
resume_fixture; both storage '.Resources.InventoryG3 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g3")'
check deploy --all --switch inventory:3:2 --rebuild-run r1
refuses "a resume that names another retained generation as its source" "no deployed stack still uses muster-qa-inventory-g3"
dep processing '.Resources.Worker.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g1"'
check deploy --all "${SW[@]}"; refuses "a resume where processing changed but still uses the old table" "changed after run r1 started"
resume_fixture; desc processing '.CreationTime = "2026-12-05T11:05:00Z" | del(.LastUpdatedTime)'; check deploy --all "${SW[@]}"
refuses "a resume where processing was made again after the run started" "changed after run r1 started"
resume_fixture; desc processing '.LastUpdatedTime = "2026-12-05T10:50:00Z"'; check deploy --all "${SW[@]}"
refuses "a resume where processing changed before storage switched" "changed after run r1 started"
resume_fixture; desc storage '.LastUpdatedTime = "2026-12-05T09:00:00Z"'; check deploy --all "${SW[@]}"
refuses "a resume whose storage switch is older than the run" "changed after run r1 started"
resume_fixture; both storage 'del(.Resources.InventoryG1)'; check deploy --all "${SW[@]}" --allow storage/InventoryG1:remove
refuses "a resume from a generation the storage stack no longer holds" "muster-qa-inventory-g1 is not in the deployed storage stack, so this is not the switch from it"
# Processing moved to the new table before a first switch: the exception is for a resume only.
switch_fixture; dep processing '.Resources.Worker.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2"'
desc processing '.LastUpdatedTime = "2026-12-05T11:05:00Z"'; desc storage '.LastUpdatedTime = "2026-12-05T11:00:00Z"'
check deploy --all "${SW[@]}"; refuses "a first switch with processing changed since the run started, even onto the new table" "changed after run r1 started"
# A switch must take storage along, and keep its old generation out of a rebuild's way.
switch_fixture; check deploy muster-qa-ingestion muster-qa-archive muster-qa-processing --exclusively "${SW[@]}"
refuses "a switch that leaves storage out" "muster-qa-storage must be deployed with the switch"
switch_fixture; new processing '.Resources.Runner = {Type: "AWS::Lambda::Function", Properties: {Environment: {Variables: {
  MUSTER_REBUILD_TARGET_TABLE: "muster-qa-inventory-g1", MUSTER_REBUILD_LIVE_TABLE: "muster-qa-inventory-g2"}}}}'
check deploy --all "${SW[@]}"
refuses "a switch that makes the old generation the next rebuild's target" "would make muster-qa-inventory-g1, the generation the switch leaves, a rebuild's target"
resume_fixture; both processing '.Resources.Runner = {Type: "AWS::Lambda::Function", Properties: {Environment: {Variables: {
  MUSTER_REBUILD_TARGET_TABLE: "muster-qa-inventory-g1", MUSTER_REBUILD_LIVE_TABLE: "muster-qa-inventory-g2"}}}}'
check deploy --all "${SW[@]}"
refuses "a resume that keeps the old generation as a deployed runner's target" "would make muster-qa-inventory-g1, the generation the switch leaves, a rebuild's target"
[[ $(<"$TMP/out") != *"--switch: the live inventory table moves"* ]] && ok "a refused switch prints no switch note" || bad "switch note beside a refusal: $(<"$TMP/out")"
# Times that cannot be read stop the switch; none can make a rule vanish.
switch_fixture; edit "$F/run.json" '.startedAt.S = "yesterday"'; check deploy --all "${SW[@]}"; refuses "a run start that cannot be read" "cannot read when run r1 started"
switch_fixture; edit "$F/run.json" '.startedAt.S = "yesterday" | .stopped = {M: {}}'; rm "$F/tables/muster-qa-inventory-g2"
check deploy --all "${SW[@]}"; refuses "a stopped run with an unreadable start and no target" "run r1 stopped" "muster-qa-inventory-g2 does not exist"
switch_fixture; edit "$F/run.json" '.startedAt.S = "2026-02-30T10:00:00Z"'; check deploy --all "${SW[@]}"; refuses "a run start on 30 February" "cannot read when run r1 started"
switch_fixture; echo '"2026-12-04T09:00:00+24:99"' > "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"
refuses "a creation time with an offset no clock has" "cannot read when muster-qa-inventory-g2 was created"
switch_fixture; desc processing '.Outputs |= map(select(.OutputKey != "Paused"))'; check deploy --all "${SW[@]}"
refuses "a processing stack whose Paused output is missing while its template has one" "the deployed muster-qa-processing's Paused output (missing) does not match its template (true)"
fixture muster qa; desc processing '.Outputs |= map(if .OutputKey == "Paused" then .OutputValue = "true" else . end)'; check deploy --all
refuses "a Paused output other than the template's" "Paused output (true) does not match its template (false)"
fixture muster qa; dep processing '.Outputs.Paused.Value = false'; check deploy --all
refuses "a template whose Paused output is not text, with none described" "cannot read from muster-qa-processing's deployed template whether it is paused"
fixture muster qa; dep processing 'del(.Outputs)'; desc processing '.Outputs = [{OutputKey: "Paused", OutputValue: "true"}]'; check deploy --all
refuses "a Paused output the template does not declare" "Paused output (true) does not match its template (none)"
fixture muster qa; dep processing 'del(.Outputs)'; desc processing '.Outputs = [{OutputKey: "Paused"}]'; check deploy --all
refuses "a Paused output with no value that the template does not declare" "Paused output (with no value) does not match its template (none)"
switch_fixture; echo '"last week"' > "$F/tables/muster-qa-inventory-g2"; check deploy --all "${SW[@]}"; refuses "a creation time that cannot be read" "cannot read when muster-qa-inventory-g2 was created"
switch_fixture; desc processing '.LastUpdatedTime = "soon"'; check deploy --all "${SW[@]}"; refuses "a processing change time that cannot be read" "cannot read when muster-qa-processing last changed"
# The deployed outputs, which name the control table the run is read from, must be the template's.
switch_fixture; desc storage '.Outputs |= map(if .OutputKey == "ControlTableName" then .OutputValue = "muster-qa-control-g7" else . end)'
check deploy --all "${SW[@]}"; refuses "a storage stack whose outputs do not match its template" "the deployed storage stack's ControlTableName output (muster-qa-control-g7) does not match its template (muster-qa-control)"
fixture muster qa; desc storage '.Outputs |= map(select(.OutputKey != "InventoryTableName"))'
check deploy --all; refuses "a storage stack missing an output" "the deployed storage stack's InventoryTableName output (missing) does not match its template"
# A processing stack created running is held to the same rule as one unpaused.
fixture muster qa; gone processing; check deploy --all; passes "processing created running when every stack uses the live tables"
fixture muster qa; gone processing; dep ingestion '.Resources.Api.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2"'
check deploy --all; refuses "processing created running while a stack uses another inventory table" "processing would start while muster-qa-ingestion still uses muster-qa-inventory-g2"
check deploy muster-qa-web --exclusively; passes "processing left out of the deploy is not judged"
# A rebuild's target is a fresh table, or the deployed runner's own (a run resumed).
runner() { jq -n --arg t "$1" '{Type: "AWS::Lambda::Function", Properties: {Environment: {Variables: {MUSTER_REBUILD_TARGET_TABLE: $t, MUSTER_REBUILD_LIVE_TABLE: "muster-qa-inventory-g1"}}}}'; }
fixture muster qa; new processing --argjson r "$(runner muster-qa-inventory-g1)" '.Resources.Runner = $r'
check deploy --all; refuses "a rebuild into the live table" "would make muster-qa-inventory-g1, which already holds an inventory generation, a rebuild's target"
fixture muster qa; dep storage '.Resources.InventoryG0 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g0")'
both storage '.Resources.InventoryG0 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g0")'
new processing --argjson r "$(runner muster-qa-inventory-g0)" '.Resources.Runner = $r'
check deploy --all; refuses "a rebuild into a retained generation" "would make muster-qa-inventory-g0, which already holds"
fixture muster qa; new storage '.Resources.InventoryG3 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g3")'
new processing --argjson r "$(runner muster-qa-inventory-g3)" '.Resources.Runner = $r'
check deploy --all; passes "a rebuild into a fresh generation"
both storage '.Resources.InventoryG3 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g3")'
dep processing --argjson r "$(runner muster-qa-inventory-g3)" '.Resources.Runner = $r'
check deploy --all; passes "the same rebuild deployed again, to resume its run"
marked='.Resources.InventoryG3 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g3" | .Properties.Tags = [{Key: "muster:rebuild-target", Value: "g3"}])'
fixture muster qa; both storage "$marked"; new processing --argjson r "$(runner muster-qa-inventory-g3)" '.Resources.Runner = $r'
check deploy --all; passes "a rebuild setup retried: the storage stack made the target, processing rolled back"
fixture muster qa; both storage '.Resources.InventoryG3 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g3")'; new storage "$marked"
check deploy muster-qa-storage --exclusively
refuses "a storage deploy that marks a table it already holds as a rebuild's target" "would mark muster-qa-inventory-g3, which muster-qa-storage already holds, as a rebuild's target"
fixture muster qa; new storage "$marked"; check deploy muster-qa-storage --exclusively; passes "a storage deploy that creates its rebuild target marked"
fixture muster qa; both storage "${marked/Value: \"g3\"/Value: \"g4\"}"; new storage "$marked"; check deploy muster-qa-storage --exclusively
refuses "a storage deploy that re-marks a held table tagged for another generation" "would mark muster-qa-inventory-g3, which muster-qa-storage already holds, as a rebuild's target"
fixture muster qa; both storage "$marked"; check deploy muster-qa-storage --exclusively; passes "a storage deploy that keeps its own rebuild target marked"
fixture muster qa; both storage "${marked/Value: \"g3\"/Value: \"g4\"}"; new processing --argjson r "$(runner muster-qa-inventory-g3)" '.Resources.Runner = $r'
check deploy --all; refuses "a target tagged for another generation" "would make muster-qa-inventory-g3, which already holds"
fixture muster qa; new processing --argjson r "$(runner muster-qa-inventory-g3)" '.Resources.Runner = $r'
check deploy muster-qa-web --exclusively; passes "a runner in a stack the deploy leaves alone is not judged"
switch_fixture; dep storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'; desc storage '.LastUpdatedTime = "2026-12-05T11:00:00Z"'
check deploy --all --switch inventory:2:3 --rebuild-run r1
refuses "a --switch for the wrong generations after a switch" "does not match this deploy"

# ---- Unpausing: only once every consumer uses the live tables.
switch_fixture; dep storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'
for s in processing ingestion; do dep "$s" '.Resources[] |= (if .Type == "AWS::Lambda::Function" then .Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2" else . end)'; done
new processing '.Outputs.Paused.Value = "false"'
check deploy --all; passes "unpausing after every consumer moved"
dep ingestion '.Resources.Api.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g1"'
check deploy --all; refuses "unpausing while a consumer still uses the old table" "processing would resume while muster-qa-ingestion still uses muster-qa-inventory-g1, not the live inventory table muster-qa-inventory-g2"
check deploy muster-qa-web --exclusively; passes "a deploy that does not include processing does not unpause it"
# An older commit's processing stack has no Paused output: it runs, so deploying it unpauses.
new processing 'del(.Outputs.Paused)'
check deploy --all; refuses "a processing template without a Paused output over a paused stack" "processing would resume while muster-qa-ingestion still uses muster-qa-inventory-g1"
# A deployed consumer this deployment no longer holds still counts.
unpause_fixture() {
  switch_fixture; dep storage '.Outputs.InventoryTableName.Value.Ref = "InventoryG2"'
  for s in processing ingestion; do dep "$s" '.Resources[] |= (if .Type == "AWS::Lambda::Function" then .Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g2" else . end)'; done
  new processing '.Outputs.Paused.Value = "false"'
}
unpause_fixture; dep archive '.Resources.Archiver.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "muster-qa-inventory-g1"'; unsynth archive
check deploy --all; refuses "unpausing while a consumer outside the deployment uses the old table" "processing would resume while muster-qa-archive still uses muster-qa-inventory-g1"
unpause_fixture; dep ingestion '.Resources.Api.Properties.Environment.Variables.MUSTER_INVENTORY_TABLE = "somewhere-else"'
check deploy --all; refuses "unpausing while a consumer uses a table of another name" "muster-qa-ingestion still uses somewhere-else"
# Older consumers imported their tables: resolved through the storage stack's exports.
unpause_fixture; dep storage '.Outputs.ExportControl = {Value: {Ref: "Control"}, Export: {Name: "muster-qa-storage:ExportsOutputRefControl"}}'
dep archive '.Resources.Archiver.Properties.Environment.Variables.MUSTER_CONTROL_TABLE = {"Fn::ImportValue": "muster-qa-storage:ExportsOutputRefControl"}'
check deploy --all; passes "unpausing with a consumer that imports its table from the storage stack"
dep archive '.Resources.Archiver.Properties.Environment.Variables.MUSTER_CONTROL_TABLE = {"Fn::ImportValue": "muster-qa-storage:SomethingElse"}'
check deploy --all; refuses "unpausing with a consumer whose table cannot be read" "cannot read which control table muster-qa-archive uses"
# Discarding a rebuild and unpausing in one deploy: the deployed runner's target is not a live table.
fixture muster qa; both processing '.Outputs.Paused.Value = "true"'
both storage '.Resources.InventoryG2 = (.Resources.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")'
dep processing --argjson r "$(runner muster-qa-inventory-g2)" '.Resources.Runner = $r'
new storage 'del(.Resources.InventoryG2)'; new processing '.Outputs.Paused.Value = "false"'
check deploy --all --allow storage/InventoryG2:remove; passes "discarding a rebuild and unpausing in the same deploy"
# Going back from a restore's observations stage ("If a restore does not finish" in the guide) takes
# two deploys: its freeze configuration, which drops the fresh tables with everything still paused,
# then the original one. In a single deploy, processing would resume beside a runner still on them.
fixture muster qa; both processing '.Outputs.Paused.Value = "true"'
dep storage '.Resources |= (. + {ObservationsG2: (.Observations | .Properties.TableName = "muster-qa-observations-g2"),
  ControlG2: (.Control | .Properties.TableName = "muster-qa-control-g2"), InventoryG2: (.InventoryG1 | .Properties.TableName = "muster-qa-inventory-g2")})'
dep processing --argjson r "$(runner muster-qa-inventory-g2)" '.Resources.Runner = ($r | .Properties.Environment.Variables +=
  {MUSTER_OBSERVATIONS_TABLE: "muster-qa-observations-g2", MUSTER_CONTROL_TABLE: "muster-qa-control-g2"})'
fresh=(--allow storage/ObservationsG2:remove --allow storage/ControlG2:remove --allow storage/InventoryG2:remove)
check deploy --all; refuses "dropping a restore's fresh tables unnamed" "--allow storage/ObservationsG2:remove" "--allow storage/ControlG2:remove" "--allow storage/InventoryG2:remove"
check deploy --all "${fresh[@]}"; passes "a restore's freeze configuration, from its observations stage, with the fresh tables named"
new processing '.Outputs.Paused.Value = "false"'
check deploy --all "${fresh[@]}"; refuses "the original configuration straight from the observations stage" "processing would resume while muster-qa-processing still uses"

# ---- Rules 2 and 3: removals, renames and deletability, each by name.
fixture muster qa; new storage 'del(.Resources.AccessLogs)'
check deploy --all; refuses "removing a bucket" "muster-qa-storage would remove its AWS::S3::Bucket AccessLogs; if that is intended, name it with --allow storage/AccessLogs:remove"
check deploy --all --allow storage/AccessLogs:remove
[[ $rc -eq 0 && $(<"$TMP/out") == *"allowed by --allow storage/AccessLogs:remove: muster-qa-storage would remove its AWS::S3::Bucket AccessLogs"* ]] &&
  ok "removing a bucket, named: the change it allows is printed" || bad "named removal ($rc): $(<"$TMP/out")"
check deploy --all --allow storage/AccessLogs:remove --allow storage/AccessLogs:deletable
refuses "an override that matches nothing, beside one that does" "--allow storage/AccessLogs:deletable matches nothing this deploy would do"
check deploy muster-qa-web --exclusively; passes "a removal in a stack the deploy leaves alone is not judged"
check deploy muster-qa-web --exclusively --allow storage/AccessLogs:remove
refuses "an override for a stack the deploy leaves alone" "--allow storage/AccessLogs:remove matches nothing"
fixture muster qa; new storage 'del(.Resources.DataKey)'; check deploy --all --allow storage/DataKey:remove
refuses "removing the KMS key, even with --allow" "would lose its KMS key DataKey" "--allow storage/DataKey:remove matches nothing"
fixture muster qa; new storage '.Resources.Evidence.DeletionPolicy = "Delete"'
check deploy --all; refuses "a retained bucket made deletable" "would make its AWS::S3::Bucket Evidence deletable"
check deploy --all --allow storage/Evidence:deletable; passes "the same, named"
fixture muster qa; new storage 'del(.Resources.EvidencePolicy.UpdateReplacePolicy)'
check deploy --all; refuses "a missing UpdateReplacePolicy counts as Delete (a bucket policy)" "would make its AWS::S3::BucketPolicy EvidencePolicy deletable"
fixture muster qa; new processing 'del(.Resources.WorkerLogs.DeletionPolicy)'
check deploy --all; refuses "a retained log group made deletable" "muster-qa-processing would make its AWS::Logs::LogGroup WorkerLogs (/muster/qa/worker) deletable"
fixture muster qa; new storage '.Resources.Evidence.DeletionPolicy = "RetainExceptOnCreate"'; check deploy --all; passes "RetainExceptOnCreate still retains"
fixture muster qa; new storage '.Resources.AccessLogs.DeletionPolicy = "Snapshot"'
check deploy --all; refuses "Snapshot does not retain: the resource is deleted after it" "would make its AWS::S3::Bucket AccessLogs deletable"
fixture muster qa; dep storage '.Resources.Evidence.DeletionPolicy = "Delete" | .Resources.Evidence.UpdateReplacePolicy = "Delete"'
check deploy --all; passes "making a resource retained needs no override"
fixture muster qa; new web '.Resources.Site.Properties.BucketName = "muster-qa-site"'
check deploy --all; refuses "renaming a bucket" "would rename its bucket Site, which replaces it; if that is intended, name it with --allow web/Site:rename"
check deploy --all --allow web/Site:rename; passes "the same, named"
# An earlier version's rebuild runner had a log group of its own, which a deploy now removes.
old_logs='.Resources.RebuildLogs1A2B3C4D = {Type: "AWS::Logs::LogGroup", Properties: {LogGroupName: "/muster/qa/rebuild"}, DeletionPolicy: "Delete", UpdateReplacePolicy: "Delete"}'
fixture muster qa; dep processing "$old_logs"
check deploy --all; refuses "deleting an earlier runner's log group" "would delete an earlier rebuild runner's log group RebuildLogs1A2B3C4D (/muster/qa/rebuild) and every line in it" "--allow processing/RebuildLogs1A2B3C4D:remove"
check deploy --all --allow processing/RebuildLogs1A2B3C4D:remove; passes "the same, named"
fixture muster qa; dep processing "$old_logs"' | .Resources.RebuildLogs1A2B3C4D.DeletionPolicy = "Retain"'
check deploy --all; passes "an earlier runner's log group that is retained stays behind, so nothing is asked"
# The rebuilds' permanent log group: an older commit's stack has none, so a deploy of one removes it.
for policy in Delete Retain; do
  run_logs='.Resources.RebuildRunLogs1A2B3C4D = {Type: "AWS::Logs::LogGroup", Properties: {LogGroupName: "/muster/qa/rebuildruns"}, DeletionPolicy: "'$policy'", UpdateReplacePolicy: "'$policy'"}'
  [[ $policy == Delete ]] && says="would delete the log group of every rebuild and restore" || says="would leave behind the log group of every rebuild and restore"
  fixture muster qa; dep processing "$run_logs"
  check deploy --all; refuses "a rollback that removes the rebuilds' log group ($policy)" "$says" "--allow processing/RebuildRunLogs1A2B3C4D:remove"
  check deploy --all --allow processing/RebuildRunLogs1A2B3C4D:remove; passes "the same, named ($policy)"
  fixture muster qa; new processing "$run_logs"; check deploy --all; passes "the upgrade after it makes the group again ($policy)"
  fixture muster qa; both processing "$run_logs"; check deploy --all; passes "and it stays from then on ($policy)"
done
# A runner of another version cannot go on with a run under way, whichever of the two is newer.
runner() { echo '.Outputs.RebuildFunctionName = {Value: "muster-qa-rebuild"}'"${1:+ | .Outputs.RebuildProtocol = {Value: \"$1\"\}}"; }
for pair in ":2" "2:" "2:3"; do
  fixture muster qa; dep processing "$(runner "${pair%:*}")"; new processing "$(runner "${pair#*:}")"
  check deploy --all; refuses "a rebuild runner replaced by another version's ($pair)" "finish that run first with the version that started it, or give it up" "--allow processing/RebuildRunner:replace"
  check deploy --all --allow processing/RebuildRunner:replace; passes "the same, named ($pair)"
done
fixture muster qa; both processing "$(runner 2)"; check deploy --all; passes "a runner of the same version may be deployed again"
fixture muster qa; dep processing "$(runner)"; check deploy --all; passes "and one may be removed"
fixture muster qa; new processing "$(runner 2)"; check deploy --all; passes "or a first one deployed"
renamed='.Resources.WorkerLogs.Properties.LogGroupName = "/muster/other/qa/worker"'
fixture muster qa; new processing "$renamed"
check deploy --all; passes "renaming a log group retained on both sides keeps the old one"
fixture muster qa; new processing "$renamed"' | .Resources.WorkerLogs.UpdateReplacePolicy = "Delete"'; dep processing '.Resources.WorkerLogs.UpdateReplacePolicy = "Delete"'
check deploy --all
refuses "renaming a log group that is not retained" "muster-qa-processing would rename log groups, which deletes the old ones and every line in them: WorkerLogs (/muster/qa/worker); if that is intended, name it with --allow processing/LogGroups:rename"
check deploy --all --allow processing/LogGroups:rename; passes "the same, named"
fixture muster qa; new processing "$renamed"; dep processing '.Resources.WorkerLogs.UpdateReplacePolicy = "Delete"'
check deploy --all; refuses "a log group retained only by the new template" "would rename log groups"
fixture muster qa; new evidence-copy '.Resources.Copy.Properties.BucketName = "muster-qa-evidence-copy-2"'
check deploy --all --allow evidence-copy/Copy:rename
refuses "renaming the copy bucket, even with --allow" "would rename its copy bucket Copy (muster-qa-evidence-copy), which replaces it with an empty one" "matches nothing"
fixture muster qa; new evidence-copy '.Resources.Copy.DeletionPolicy = "Delete"'
check deploy --all --allow evidence-copy/Copy:deletable
refuses "a deletable copy bucket, even with --allow" "a copy bucket is never made deletable" "matches nothing"
fixture muster qa; new web 'del(.Resources.Distribution)'; check deploy --all; passes "removing a stateless resource needs no override"
fixture muster qa; dep storage 'del(.Resources)'; check deploy --all; cannot "a deployed template with no resources" "cannot read muster-qa-storage's deployed template"
fixture muster qa; dep storage '.Resources = null'; check destroy --all; cannot "a deployed template whose resources are null, on destroy" "cannot read muster-qa-storage's deployed template"
fixture muster qa; dep storage '.Resources.Child = {Type: "AWS::CloudFormation::Stack", Properties: {}}'
check deploy --all; cannot "a nested stack in a deployed template" "muster-qa-storage as deployed holds a nested stack"
# Where evidence replicates: a main-account deploy that points at another copy bucket.
elsewhere='.Outputs.EvidenceCopyBucketName.Value = "muster-qa-elsewhere"
  | .Resources.Evidence.Properties.ReplicationConfiguration.Rules[0].Destination.Bucket["Fn::Join"][1][2] = ":s3:::muster-qa-elsewhere"'
norepl='del(.Outputs.EvidenceCopyBucketName, .Outputs.EvidenceCopyRegion, .Resources.Evidence.Properties.ReplicationConfiguration, .Resources.CopyRolePolicy, .Resources.CopyRole)'
fixture muster qa; new storage "$elsewhere"
check deploy muster-qa-storage --exclusively
refuses "replication pointed at another bucket" "would replicate evidence to muster-qa-elsewhere (us-west-2, account 123456789012); replication rules: " \
  ":s3:::muster-qa-elsewhere" "instead of muster-qa-evidence-copy (us-west-2, account 123456789012); replication rules: " "--allow storage/EvidenceCopy:redirect"
check deploy --all --allow storage/EvidenceCopy:redirect
[[ $rc -eq 0 && $(<"$TMP/out") == *"allowed by --allow storage/EvidenceCopy:redirect: this deploy would replicate evidence to muster-qa-elsewhere"* ]] &&
  ok "the same, named: where evidence will go is printed" || bad "named redirect ($rc): $(<"$TMP/out")"
check deploy muster-qa-web --exclusively; passes "a redirect in a stack the deploy leaves alone is not judged"
fixture muster qa; new storage '.Outputs.EvidenceCopyRegion.Value = "eu-west-1"'; check deploy --all; refuses "replication moved to another region" "instead of"
fixture muster qa; new storage '.Resources.CopyRolePolicy.Properties.PolicyDocument.Statement[0].Condition.StringEquals["aws:ResourceAccount"] = "210987654321"'
check deploy --all; refuses "the copy moved to another account under the same bucket name" "(us-west-2, account 210987654321); replication rules: " "instead of muster-qa-evidence-copy (us-west-2, account 123456789012)"
fixture muster qa; new storage '.Resources.Evidence.Properties.ReplicationConfiguration.Rules[0].Destination.Account = "210987654321"'
check deploy --all; refuses "a replication rule given another destination account: the changed rule is printed" "evidence-copy\"]]} in account 210987654321 instead of"
fixture muster qa; new storage "$norepl"
check deploy --all; refuses "replication turned off" "would stop replicating evidence to muster-qa-evidence-copy (us-west-2, account 123456789012)"
check deploy --all --allow storage/EvidenceCopy:redirect; passes "replication turned off, named"
fixture muster qa; dep storage "$norepl"; check deploy --all; passes "replication turned on"

# ---- IAM administration routes, read from the templates.
fixture muster qa; new ingestion '.Resources.IamRead = {Type: "AWS::ApiGatewayV2::Route", Properties: {RouteKey: "GET /iam/v1/sources", AuthorizationType: "AWS_IAM"}}'
check deploy --all; refuses "IAM routes turned on over a deployment without them" "would serve IAM-authorized administration routes, which the deployed muster-qa-ingestion does not" "--allow ingestion/IamRoutes:enable"
check deploy --all --allow ingestion/IamRoutes:enable; passes "the same, named"
check deploy muster-qa-web --exclusively; passes "IAM routes in a stack the deploy leaves alone are not judged"
check deploy muster-qa-web --exclusively --allow ingestion/IamRoutes:enable; refuses "an IAM override for a deploy that leaves ingestion alone" "matches nothing"
dep ingestion '.Resources.IamRead = {Type: "AWS::ApiGatewayV2::Route", Properties: {RouteKey: "GET /iam/v1/sources", AuthorizationType: "AWS_IAM"}}'
new ingestion '.Resources.IamWrite = {Type: "AWS::ApiGatewayV2::Route", Properties: {RouteKey: "POST /iam/v1/sources", AuthorizationType: "AWS_IAM"}}'
check deploy --all; passes "another IAM route where IAM routes are already served"
# An older commit served administration itself with IAM, before the /iam prefix existed.
fixture muster qa; new ingestion '.Resources.Read.Properties.AuthorizationType = "AWS_IAM"'
cfg '.adminApi = {iamRoutes: false}'
check deploy --all; refuses "an older commit's template with AWS_IAM administration routes, under a file that says false" "would serve IAM-authorized administration routes"
fixture muster qa; new ingestion '.Resources.Old = {Type: "AWS::ApiGateway::Method", Properties: {AuthorizationType: "AWS_IAM"}}'
check deploy --all; refuses "a REST API method with IAM authorization" "would serve IAM-authorized administration routes"
fixture muster qa; new ingestion '.Resources.Read.Properties.AuthorizationType = {"Fn::If": ["c", "AWS_IAM", "JWT"]}'
check deploy --all --allow ingestion/IamRoutes:enable; refuses "routes whose authorization cannot be read" "cannot read how muster-qa-ingestion's API routes are authorized"
fixture muster qa; new ingestion '.Resources.Api2 = {Type: "AWS::ApiGatewayV2::Api", Properties: {Body: {openapi: "3.0.1"}}}'
check deploy --all; refuses "an API defined by an embedded document" "cannot read how muster-qa-ingestion's API routes are authorized"

# ---- destroy: what a retain configuration keeps must already be kept, and what goes is listed.
fixture muster qa; check destroy --all
[[ $rc -eq 0 && $(<"$TMP/out") == *"this destroy deletes no table, bucket or log group"* ]] && ok "destroying a retained deployment deletes nothing listed" || bad "retained destroy ($rc): $(<"$TMP/out")"
fixture muster qa; dep storage '.Resources.InventoryG1.DeletionPolicy = "Delete"'
check destroy --all; refuses "destroy with a retain file over a deletable table" "destroying muster-qa-storage would delete its AWS::DynamoDB::Table InventoryG1 (muster-qa-inventory-g1), which this configuration keeps"
check destroy --all --allow storage/InventoryG1:deletable; refuses "no --allow lifts a destroy refusal" "which this configuration keeps" "matches nothing this destroy would do"
fixture muster qa; dep storage '.Resources.AccessLogs.DeletionPolicy = "Delete"'; check destroy --all
refuses "destroy with a retain file over a deletable bucket" "destroying muster-qa-storage would delete its AWS::S3::Bucket AccessLogs, which this configuration keeps"
fixture muster qa; dep storage '.Resources.EvidencePolicy.DeletionPolicy = "Delete"'; check destroy --all
refuses "destroy with a retain file over a deletable bucket policy" "would delete its AWS::S3::BucketPolicy EvidencePolicy"
fixture muster qa; dep processing '.Resources.WorkerLogs.DeletionPolicy = "Delete"'; check destroy muster-qa-processing
refuses "destroy of one stack with a retain file over its deletable log group" "would delete its AWS::Logs::LogGroup WorkerLogs (/muster/qa/worker)"
fixture muster qa; dep storage '.Resources.Empty = {Type: "Custom::S3AutoDeleteObjects", Properties: {}}'; check destroy --all
refuses "destroy with a retain file over a bucket-emptying resource" "destroying muster-qa-storage would empty its buckets (Empty)"
fixture muster qa; dep storage '.Resources.InventoryG1.DeletionPolicy = "Delete"'; check destroy muster-qa-web
passes "destroying the web stack alone does not judge storage"
check destroy muster-qa-evidence-copy; refuses "destroying a stack takes what depends on it too" "destroying muster-qa-storage would delete"
check destroy muster-qa-evidence-copy --exclusively; passes "unless --exclusively"
fixture muster qa; cfg '.removalPolicy = "destroy"'
for s in evidence-copy storage ingestion archive processing web; do both "$s" '.Resources[] |= del(.DeletionPolicy, .UpdateReplacePolicy)'; done
both storage '.Resources.Global = {Type: "AWS::DynamoDB::GlobalTable", Properties: {TableName: "muster-qa-global"}}'
check destroy --all
out=$(<"$TMP/out")
[[ $rc -eq 0 && $out == *"this destroy deletes:"* && $out == *"muster-qa-storage: Table InventoryG1 (muster-qa-inventory-g1)"* &&
  $out == *"muster-qa-storage: GlobalTable Global (muster-qa-global)"* &&
  $out == *"muster-qa-evidence-copy: Bucket Copy (muster-qa-evidence-copy)"* && $out == *"muster-qa-processing: LogGroup WorkerLogs (/muster/qa/worker)"* ]] &&
  ok "a destroy lists every table, bucket and log group it deletes" || bad "destroy listing ($rc): $out"
check destroy --all --switch inventory:1:2 --rebuild-run r1; cannot "--switch on destroy" "--switch is for deploy"

# ---- Its arguments.
fixture muster qa
check deploy --all --switch inventory:1:2; cannot "--switch without --rebuild-run" "--switch needs --rebuild-run"
check deploy --all --rebuild-run r1; cannot "--rebuild-run without --switch" "--rebuild-run goes with --switch"
check deploy --all --switch control:1:2 --rebuild-run r1; cannot "a control switch" "only through restore.sh"
check deploy --all --allow 'storage/Evidence:drop'; cannot "an unknown operation" "--allow takes"
check deploy --all --adopt muster-qa-web; cannot "--adopt with a stack name" "--adopt takes a stack ID"
check deploy --all --frobnicate; cannot "an unknown option" "unknown option --frobnicate"
check deploy 'muster-qa-web;x'; cannot "a stack name with a ;" "not a stack name"
check deploy --all --switch inventory:01:2 --rebuild-run r1; cannot "a generation with a leading zero" "without leading zeros"
check deploy --all --switch inventory:2:2 --rebuild-run r1; cannot "a switch that names one generation twice" "names generation 2 twice"
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-qa-extra"] = .artifacts["muster-qa-web"]'
cp "$A/muster-qa-web.template.json" "$A/muster-qa-extra.template.json"
edit "$A/manifest.json" '.artifacts["muster-qa-extra"].properties.templateFile = "muster-qa-extra.template.json"'
check deploy --all; cannot "a stack this check does not know" "muster-qa-extra is not a stack of muster-qa this check knows"
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-other-storage"] = .artifacts["muster-qa-storage"] | del(.artifacts["muster-qa-storage"])'
check deploy --all; cannot "another installation's stack in the deployment" "muster-other-storage is not a stack of muster-qa"
fixture muster qa; edit "$A/manifest.json" '.artifacts["muster-qa-web"].environment = "aws://123456789012/unknown-region"'
check deploy --all; cannot "an unresolved region" "has no account and region (aws://123456789012/unknown-region)"
fixture muster qa; edit "$A/manifest.json" '.artifacts.nested = {type: "cdk:cloud-assembly", properties: {directoryName: "x"}}'
check deploy --all; cannot "a nested assembly" "cannot read the stacks"
fixture muster qa; new web '.Resources.Child = {Type: "AWS::CloudFormation::Stack", Properties: {TemplateURL: "x"}}'
check deploy --all; cannot "a nested stack" "holds a nested stack"
fixture muster qa; desc web '.StackId = "arn:aws:cloudformation:us-east-1:123456789012:stack/muster-qa-storage/00000000-0000-0000-0000-000000000002"'
check deploy --all; cannot "a description of another stack" "cannot read muster-qa-web's description"
fixture muster qa; desc web '.StackName = "muster-qa-storage"'
check deploy --all; cannot "a description under another name" "cannot read muster-qa-web's description"
fixture muster qa; gone web; touch "$F/oddmissing"
check deploy --all; cannot "an error that only mentions a missing stack" "cannot read muster-qa-web from CloudFormation"
# Text from deployed state reaches the terminal without control characters.
switch_fixture; edit "$F/run.json" --arg p $'views\e[31mRED' '.phase.S = $p'; check deploy --all "${SW[@]}"
[[ $rc -eq 1 && $(<"$TMP/out") == *"phase views?[31mRED"* && $(<"$TMP/out") != *$'\e'* ]] &&
  ok "control characters in deployed state are printed harmlessly" || bad "control characters ($rc): $(<"$TMP/out" | od -c | head -3)"

[[ $fails -eq 0 ]] && echo "PASS check-deployed" || { echo "FAIL check-deployed: $fails"; exit 1; }
