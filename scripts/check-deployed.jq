# The deployed-state check's rules (INV-DEP3), applied by scripts/check-deployed.sh to the state
# it gathers: the configuration's names, the command and its overrides, and each stack as
# synthesized (proposed) and as deployed (described, deployed). Read-only, and nothing here reads
# AWS. Output: {notes: [...], refusals: [...]}.
#
# A reason is {text, need} (refused unless the override `need` is given) or {text, never: true}
# (refused whatever is given). An override that clears no reason is itself refused.

def retaining: . == "Retain" or . == "RetainExceptOnCreate" or . == "Snapshot";
def deletion: .DeletionPolicy // "Delete";
def replacement: .UpdateReplacePolicy // "Delete";
def entries: (.Resources // {}) | to_entries;
# isin: the input list holds $x. among: the input is one of $list.
def isin($x): any(.[]; . == $x);
def among($list): . as $x | any($list[]; . == $x);
def stateful: among(["AWS::DynamoDB::Table", "AWS::DynamoDB::GlobalTable", "AWS::S3::Bucket",
  "AWS::KMS::Key", "AWS::Cognito::UserPool"]);
# Every evidence copy bucket has Object Lock on (ADR-0020); no override touches one.
def locked: .Type == "AWS::S3::Bucket" and .Properties.ObjectLockEnabled == true;
def physical: (.Properties.TableName // .Properties.BucketName // .Properties.LogGroupName // null)
  | if type == "string" then " (\(.))" else "" end;
def tag($k): [(.described.Tags // [])[] | select(.Key == $k) | .Value] | .[0] // null;
def output($k): [(.described.Outputs // [])[] | select(.OutputKey == $k) | .OutputValue] | .[0] // null;

# The table a template's output names: a table name, or a Ref to a table resource that has one.
def live($t; $output):
  ($t.Outputs[$output].Value // null) as $v
  | if ($v | type) == "string" then $v
    elif ($v | type) == "object" and ($v.Ref | type) == "string" then
      ($t.Resources[$v.Ref].Properties.TableName // null) | if type == "string" then . else null end
    else null end;
def tablenames($t): [($t // {}) | entries[] | select(.value.Type == "AWS::DynamoDB::Table")
  | .value.Properties.TableName];
def families: [
  {f: "observations", o: "ObservationsTableName", re: "(-g[0-9]+)?$"},
  {f: "inventory", o: "InventoryTableName", re: "-g[0-9]+$"},
  {f: "control", o: "ControlTableName", re: "(-g[0-9]+)?$"}];
# The tables of one family a stack's functions are set to use (their *_TABLE settings).
def bindings($t; $s; $fam):
  ("^" + $s.prefix + "-" + $s.environment + "-" + $fam.f + $fam.re) as $re
  | [($t // {}) | entries[] | select(.value.Type == "AWS::Lambda::Function")
     | (.value.Properties.Environment.Variables // {}) | to_entries[] | .value
     | select(type == "string" and test($re))] | unique;

# Milliseconds since 1970 from an ISO 8601 time (any offset) or epoch seconds; null if neither.
def epochms:
  if type == "number" then (. * 1000 | floor)
  elif type == "string" then
    (try capture("^(?<d>[0-9]{4}-[0-9]{2}-[0-9]{2})[T ](?<t>[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.(?<f>[0-9]+))?(?<z>Z|[+-][0-9]{2}:?[0-9]{2})?$") catch null) as $c
    | if $c == null then null else
        (($c.d + "T" + $c.t + "Z") | fromdateiso8601) as $sec
        | ((($c.f // "") + "000")[:3] | tonumber) as $ms
        | (if ($c.z // "Z") == "Z" then 0
           else $c.z | capture("^(?<sg>[+-])(?<h>[0-9]{2}):?(?<m>[0-9]{2})$")
             | (if .sg == "+" then 1 else -1 end) * ((.h | tonumber) * 3600 + (.m | tonumber) * 60) end) as $off
        | ($sec - $off) * 1000 + $ms end
  else null end;

# ---- Which stacks the command acts on: CDK's selection. A deploy adds what its stacks depend
# on, a destroy what depends on its stacks, unless --exclusively.
def glob: "^" + gsub("\\*"; ".*") + "$";
def fixpoint(f): def go: (. + f | unique) as $n | if ($n | length) == length then . else ($n | go) end; unique | go;
def selection($s):
  [$s.stacks[].id] as $ids
  | (if $s.all or ($s.patterns | length) == 0 then $ids
     else [$ids[] | select(. as $id | any($s.patterns[]; (. | glob) as $re | $id | test($re)))] end) as $picked
  | if $s.exclusively then $picked
    elif $s.command == "deploy" then
      $picked | fixpoint(. as $set | [$s.stacks[] | select(.id as $id | $set | isin($id)) | .deps[] | select(. as $d | $ids | isin($d))])
    else
      $picked | fixpoint(. as $set | [$s.stacks[] | select(any(.deps[]; . as $d | $set | isin($d))) | .id])
    end;

# ---- Rule 0: every deployed stack is this installation's. The environment tag decides: within one
# environment the stack name fixes the prefix. The web stack had no tags before this check; its
# distribution has always named the environment, and its storage stack's tag must agree.
def ownership($s):
  (first($s.stacks[] | select(.short == "storage" and .described != null)) // null) as $storage
  | $s.stacks[] | select(.described != null)
  | tag("muster:environment") as $env | tag("muster:prefix") as $pre
  | if $env != null and $env != $s.environment then
      {never: true, text: "\(.name) belongs to environment \($env), not \($s.environment): another installation's stack has this name"}
    elif $pre != null and $pre != $s.prefix then
      {never: true, text: "\(.name) belongs to name prefix \($pre), not \($s.prefix): another installation's stack has this name"}
    elif $env == null then
      if .short == "web"
        and [.deployed | entries[] | select(.value.Type == "AWS::CloudFront::Distribution")
             | .value.Properties.DistributionConfig.Comment] == ["Muster web interface (\($s.environment))"]
        and $storage != null and ($storage | tag("muster:environment")) == $s.environment
      then empty
      else {need: "adopt:\(.described.StackId)", text: "\(.name) carries no muster:environment tag, so nothing shows it is this installation's"}
      end
    else empty end;

def settled: among(["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE", "IMPORT_COMPLETE", "IMPORT_ROLLBACK_COMPLETE"]);
def statuses($s):
  $s.stacks[] | select(.described != null and (.described.StackStatus | settled | not))
  | {never: true, text: "\(.name) is \(.described.StackStatus): it must be settled (a create, update, rollback or import complete) before a \($s.command)"};

# ---- Rule 1: the live tables stay live; a rebuilt inventory generation goes live only by name,
# after its run finished, with processing paused since before that run and every consumer moving.
def consumers($s): [($s.stacks + $s.others)[] | select(.described != null and (.short | among(["ingestion", "archive", "processing"])))];
def tables($s; $sel):
  (first($s.stacks[] | select(.short == "storage")) // null) as $storage
  | if $storage == null or $storage.described == null then empty else
    [families[] | {f, dep: live($storage.deployed; .o), new: live($storage.proposed; .o)}] as $lives
    | ($lives | map(select(.dep != null and .new != null and .dep != .new))) as $changed
    | (first($lives[] | select(.f == "inventory"))) as $inv
    | (if $s.switch == null then null else
        {from: "\($s.prefix)-\($s.environment)-inventory-g\($s.switch.from)",
         to: "\($s.prefix)-\($s.environment)-inventory-g\($s.switch.to)"} end) as $sw
    | (if $sw == null then "none"
       elif ($changed | length) == 1 and $changed[0].f == "inventory" and $inv.dep == $sw.from and $inv.new == $sw.to then "switch"
       elif ($changed | length) == 0 and $inv.dep == $sw.to and $inv.new == $sw.to then "resume"
       else "unmatched" end) as $mode
    | ($lives[] | select(.dep == null or .new == null)
        | {never: true, text: "cannot read which \(.f) table is live in the \(if .dep == null then "deployed" else "new" end) storage template"}),
      ($changed[] | select(($mode == "switch" and .f == "inventory") | not)
        | {never: true, text: "this deploy would make \(.new) the live \(.f) table in place of \(.dep)"
            + (if .f == "inventory" then ": a rebuild's switch is named with --switch inventory:FROM:TO --rebuild-run RUN-ID"
               else ": only scripts/restore.sh switches the \(.f) table" end)}),
      (if $mode == "unmatched" then
         {never: true, text: "--switch inventory:\($s.switch.from):\($s.switch.to) does not match this deploy: the deployed live inventory table is \($inv.dep), and this deploy makes \($inv.new) live"}
       else empty end),
      (if $mode == "switch" or $mode == "resume" then
        ($s.run // {}) as $run | ($run.startedAt | epochms) as $started
        | (first(($s.stacks + $s.others)[] | select(.short == "processing")) // null) as $proc
        | (if $mode == "switch" and (tablenames($storage.deployed) | isin($sw.to) | not) then
             {never: true, text: "\($sw.to) is not in the deployed storage stack: a switch goes to a generation a rebuild has filled"} else empty end),
          (if tablenames($storage.proposed) | isin($sw.from) | not then
             {never: true, text: "\($sw.from) must stay: add \($s.switch.from) to inventory.retainedGenerations"} else empty end),
          (if $s.run == null then {never: true, text: "rebuild run \($s.runId) is not in the deployed control table"}
           elif $run.mode != null then {never: true, text: "run \($s.runId) is an evidence restore: its switch goes through scripts/restore.sh"}
           elif $run.stopped != null then {never: true, text: "run \($s.runId) stopped: a switch needs a finished run"}
           elif $run.phase != "done" then {never: true, text: "run \($s.runId) has not finished (phase \($run.phase // "unknown"))"}
           elif $run.targetTable != $sw.to then {never: true, text: "run \($s.runId) filled \($run.targetTable // "no table"), not \($sw.to)"}
           elif $started == null then {never: true, text: "cannot read when run \($s.runId) started"}
           else empty end),
          (if $s.target == null or $s.target.missing then {never: true, text: "\($sw.to) does not exist"}
           elif ($s.target.created | epochms) == null then {never: true, text: "cannot read when \($sw.to) was created"}
           elif $started != null and ($s.target.created | epochms) >= $started then
             {never: true, text: "\($sw.to) was created after run \($s.runId) started, so that run did not fill it (the table was discarded and made again)"}
           else empty end),
          (if $proc == null then {never: true, text: "a switch needs the deployed processing stack, paused"}
           elif ($proc.proposed // null) == null then {never: true, text: "\($proc.name) is deployed but not in this deployment (processing.enabled is off): turn it back on, paused, for the switch"}
           elif ($proc | output("Paused")) != "true" then {never: true, text: "the deployed processing stack is not paused: a rebuild's switch happens with processing.paused"}
           elif ($proc.proposed.Outputs.Paused.Value // null) != "true" then {never: true, text: "this deploy would unpause processing during the switch: keep processing.paused, and unpause in a separate deploy afterwards"}
           elif $started == null then empty
           elif ((($proc.described.LastUpdatedTime // $proc.described.CreationTime) | epochms) // $started) >= $started
                and bindings($proc.deployed; $s; families[1]) != [$sw.to] then
             {never: true, text: "\($proc.name) changed after run \($s.runId) started, so it may not have stayed paused: rebuild again"}
           else empty end),
          (consumers($s)[] | select(.proposed == null or (.id as $id | $sel | isin($id) | not))
            | {never: true, text: "\(.name) uses the inventory table, so it must be deployed with the switch" + (if .proposed == null then " (it is deployed but not in this deployment)" else ": select it, or use --all" end)})
       else empty end),
      # Unpausing: every consumer must already use the live tables.
      ((first(($s.stacks)[] | select(.short == "processing" and .described != null)) // null) as $proc
       | if $proc != null and ($proc | output("Paused")) == "true" and ($proc.proposed.Outputs.Paused.Value // null) == "false"
            and ($sel | isin($proc.id)) then
           consumers($s)[] as $c | families[] as $fam | live($storage.proposed; $fam.o) as $want
           | (bindings($c.deployed; $s; $fam) - [$want]) as $old
           | if ($old | length) > 0 then
               {never: true, text: "processing would resume while \($c.name) still uses \($old | join(", ")), not the live \($fam.f) table \($want): finish the switch with processing paused, then unpause in a separate deploy"}
             else empty end
         else empty end)
    end;

# ---- Rules 2 and 3: nothing stateful leaves, is replaced, or becomes deletable silently.
def resources($s):
  $s.stacks[] | select(.described != null) | . as $st
  | (.proposed.Resources // {}) as $new
  | .deployed | entries[] | . as $r | ($new[$r.key] // null) as $n
  | if $n == null then
      if ($r.value.Type | stateful | not) then empty
      elif $r.value.Type == "AWS::KMS::Key" then
        {never: true, text: "\($st.name) would lose its KMS key \($r.key): older evidence, the tables and their backups depend on it, so it is never removed"}
      else {need: "\($st.short)/\($r.key):remove", text: "\($st.name) would remove its \($r.value.Type) \($r.key)\($r.value | physical)"} end
    else
      (if $r.value.Type == "AWS::S3::Bucket" and ($r.value.Properties.BucketName // null) != ($n.Properties.BucketName // null) then
         if ($r.value | locked) then
           {never: true, text: "\($st.name) would rename its copy bucket \($r.key)\($r.value | physical), which replaces it with an empty one"}
         else {need: "\($st.short)/\($r.key):rename", text: "\($st.name) would rename its bucket \($r.key)\($r.value | physical), which replaces it"} end
       else empty end),
      (if (($r.value | deletion | retaining) and ($n | deletion | retaining | not))
          or (($r.value | replacement | retaining) and ($n | replacement | retaining | not)) then
         if ($r.value | locked) then
           {never: true, text: "\($st.name) would make its copy bucket \($r.key) deletable: a copy bucket is never made deletable"}
         else {need: "\($st.short)/\($r.key):deletable", text: "\($st.name) would make its \($r.value.Type) \($r.key)\($r.value | physical) deletable (DeletionPolicy or UpdateReplacePolicy Retain to Delete)"} end
       else empty end)
    end;

# Where evidence replicates to: the storage stack's outputs say, deployed and new.
def redirect($s):
  (first($s.stacks[] | select(.short == "storage" and .described != null)) // empty)
  | [.deployed.Outputs.EvidenceCopyBucketName.Value, .deployed.Outputs.EvidenceCopyRegion.Value] as $d
  | [.proposed.Outputs.EvidenceCopyBucketName.Value, .proposed.Outputs.EvidenceCopyRegion.Value] as $n
  | if $d[0] != null and $d != $n then
      {need: "storage/EvidenceCopy:redirect", text: "this deploy would "
        + (if $n[0] == null then "stop replicating evidence to" else "replicate evidence to \($n[0]) (\($n[1])) instead of" end)
        + " \($d[0]) (\($d[1]))"}
    else empty end;

# IAM administration routes, read from the templates, not the configuration: a deploy of an older
# commit is judged by what it would actually serve.
def routes($t): [($t // {}) | entries[] | select(.value.Type == "AWS::ApiGatewayV2::Route" or .value.Type == "AWS::ApiGateway::Method")];
def iam($s):
  $s.stacks[] | select(.short == "ingestion" and .described != null)
  | routes(.deployed) as $d | routes(.proposed) as $n
  | if any(($d + $n)[]; (.value.Properties.AuthorizationType // "NONE") | type != "string") then
      {never: true, text: "cannot read how \(.name)'s API routes are authorized"}
    elif ([$d[] | select(.value.Properties.AuthorizationType == "AWS_IAM")] | length) == 0
      and ([$n[] | select(.value.Properties.AuthorizationType == "AWS_IAM")] | length) > 0 then
      {need: "ingestion/IamRoutes:enable", text: "this deploy would serve IAM-authorized administration routes, which the deployed \(.name) does not (adminApi.iamRoutes is true, or left out and so true)"}
    else empty end;

# ---- destroy: what a retain configuration keeps must already be kept.
def destroying($s; $sel): $s.stacks[] | select(.described != null and (.id as $id | $sel | isin($id)));
def destroy($s; $sel):
  if $s.removal != "retain" then empty else
    destroying($s; $sel) | . as $st | (.proposed.Resources // {}) as $new
    | .deployed | entries[] | . as $r
    | if ($new[$r.key] // null) != null and ($new[$r.key] | deletion | retaining) and ($r.value | deletion | retaining | not) then
        {never: true, text: "destroying \($st.name) would delete its \($r.value.Type) \($r.key)\($r.value | physical), which this configuration keeps: deploy the configuration first, so it is retained, then destroy"}
      elif $r.value.Type == "Custom::S3AutoDeleteObjects" then
        {never: true, text: "destroying \($st.name) would empty its buckets (\($r.key)), which this configuration keeps: deploy the configuration first, then destroy"}
      else empty end
  end;
def deletes($s; $sel):
  [destroying($s; $sel) | . as $st | .deployed | entries[]
   | select((.value.Type | among(["AWS::DynamoDB::Table", "AWS::S3::Bucket", "AWS::Logs::LogGroup"])) and (.value | deletion | retaining | not))
   | "  \($st.name): \(.value.Type | sub("^AWS::[^:]+::"; "")) \(.key)\(.value | physical)"]
  | if length > 0 then ["this destroy deletes:"] + . else ["this destroy deletes no table, bucket or log group"] end;

. as $s
| ($s.others //= [])
| . as $s
| selection($s) as $sel
| [if $s.command == "deploy" then ownership($s), statuses($s), tables($s; $sel), resources($s), redirect($s), iam($s)
   else ownership($s), statuses($s), destroy($s; $sel) end] as $reasons
| ($s.allow + [$s.adopt[] | "adopt:" + .]) as $given
| [$reasons[] | select(.need != null) | .need] as $needed
| {notes: (if $s.command == "destroy" then deletes($s; $sel) else [] end),
   refusals: (
     [$reasons[] | select(.never or (.need as $n | $given | isin($n) | not))
      | .text + (if .never then ""
                 elif (.need | startswith("adopt:")) then "; if it is, name it with --adopt \(.need[6:])"
                 else "; if that is intended, name it with --allow \(.need)" end)]
     + [$s.allow[] | select(. as $a | $needed | isin($a) | not) | "--allow \(.) matches nothing this \($s.command) would do"]
     + [$s.adopt[] | select(("adopt:" + .) as $a | $needed | isin($a) | not) | "--adopt \(.) names no untagged stack of this deployment"])}
