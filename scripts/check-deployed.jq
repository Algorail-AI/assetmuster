# The deployed-state check's rules (INV-DEP3), applied by scripts/check-deployed.sh to the state
# it gathers: the configuration's names, the command and its overrides, and each stack as
# synthesized (proposed) and as deployed (described, deployed). Read-only, and nothing here reads
# AWS. Output: {notes: [...], refusals: [...]}.
#
# A reason is {text, need} (refused unless the override `need` is given) or {text, never: true}
# (refused whatever is given). An override that clears no reason is itself refused. Every helper
# below gives exactly one value (null where it cannot read one), so no rule can vanish because a
# value it binds came out empty.

# Snapshot is not retention: CloudFormation deletes the resource once the snapshot is taken.
def retaining: . == "Retain" or . == "RetainExceptOnCreate";
def deletion: .DeletionPolicy // "Delete";
def replacement: .UpdateReplacePolicy // "Delete";
def entries: (.Resources // {}) | if type == "object" then to_entries else error("a template's Resources is not an object") end;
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
def described($k): any((.described.Outputs // [])[]; .OutputKey == $k);
def selected($sel): .id as $id | $sel | isin($id);

# The table a template's output names: a table name, or a Ref to a table resource that has one.
def live($t; $output):
  ($t // {}) as $t | ($t.Outputs[$output].Value // null) as $v
  | if ($v | type) == "string" then $v
    elif ($v | type) == "object" and ($v.Ref | type) == "string" then
      ($t.Resources[$v.Ref].Properties.TableName // null) | if type == "string" then . else null end
    else null end;
def tablenames($t): [($t // {}) | entries[] | select(.value.Type == "AWS::DynamoDB::Table")
  | .value.Properties.TableName];
# The settings a function reads its live tables from; a rebuild's target is not one of them.
def families: [
  {f: "observations", o: "ObservationsTableName", vars: ["MUSTER_OBSERVATIONS_TABLE"]},
  {f: "inventory", o: "InventoryTableName", vars: ["MUSTER_INVENTORY_TABLE", "MUSTER_REBUILD_LIVE_TABLE"]},
  {f: "control", o: "ControlTableName", vars: ["MUSTER_CONTROL_TABLE"]}];
# The storage template's exports, by name, as the table names they resolve to: an older
# consumer imported its tables this way.
def exports($t):
  ($t // {}) as $t
  | [($t.Outputs // {}) | to_entries[] | select((.value.Export.Name | type) == "string")
     | {key: .value.Export.Name, value: (.value.Value as $v
         | if ($v | type) == "string" then $v
           elif ($v | type) == "object" and ($v.Ref | type) == "string" then ($t.Resources[$v.Ref].Properties.TableName // null)
           else null end)}] | from_entries;
# The tables of one family a stack's functions are set to use, and whether any setting could not
# be read (a reference this check cannot resolve). A function without the setting uses no table of
# that family: Muster's functions take their tables from these settings alone, and stop at start
# when one they need is missing (backend/src/config.ts), so an absent setting cannot point one at
# another table.
def bindings($t; $fam; $ex):
  [($t // {}) | entries[] | select(.value.Type == "AWS::Lambda::Function")
   | (.value.Properties.Environment.Variables // {})
   | if type == "object" then to_entries[] | select(.key | among($fam.vars)) | .value else {unreadable: true} end
   | if type == "string" then .
     elif type == "object" and keys == ["Fn::ImportValue"] and (.["Fn::ImportValue"] | type) == "string"
       and ($ex[.["Fn::ImportValue"]] | type) == "string" then $ex[.["Fn::ImportValue"]]
     else {unreadable: true} end]
  | {names: ([.[] | strings] | unique), unreadable: any(.[]; type == "object")};
# A table resource tagged as a rebuild's target by the storage stack, which tags only its
# configured target with that table's own generation: any other value is not its mark.
def selfmarked: .Properties.TableName as $n | ($n | type) == "string"
  and any(.Properties.Tags | arrays | .[]; .Value as $v | .Key == "muster:rebuild-target" and ($v | type) == "string" and ($n | endswith("-inventory-" + $v)));
# The table is the rebuild target the template's storage stack made: tagged with its generation.
def marked($t; $name): any(($t // {}) | entries[]; .value.Type == "AWS::DynamoDB::Table" and .value.Properties.TableName == $name and (.value | selfmarked));
def tagged: any(.Properties.Tags | arrays | .[]; .Key == "muster:rebuild-target");
def targets($t): [($t // {}) | entries[] | select(.value.Type == "AWS::Lambda::Function")
  | .value.Properties.Environment.Variables | objects | .MUSTER_REBUILD_TARGET_TABLE // empty];

# Milliseconds since 1970 from an ISO 8601 time (any offset) or epoch seconds; null if it is
# neither, never nothing. jq rolls 30 February over into March, so a time must read back exactly
# as written, and an offset must be one a clock can have (at most 14 hours).
def epochms:
  first((
    if type == "number" then select(. > 0 and . < 100000000000) | . * 1000 | floor
    elif type == "string" then
      capture("^(?<d>[0-9]{4}-[0-9]{2}-[0-9]{2})[T ](?<t>[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.(?<f>[0-9]+))?(?<z>Z|[+-][0-9]{2}:?[0-9]{2})?$") as $c
      | (($c.d + "T" + $c.t + "Z") | fromdateiso8601) as $sec
      | select(($sec | todate) == $c.d + "T" + $c.t + "Z")
      | ((($c.f // "") + "000")[:3] | tonumber) as $ms
      | (if ($c.z // "Z") == "Z" then 0
         else $c.z | capture("^(?<sg>[+-])(?<h>[0-9]{2}):?(?<m>[0-9]{2})$")
           | select((.h | tonumber) <= 14 and (.m | tonumber) <= 59)
           | (if .sg == "+" then 1 else -1 end) * ((.h | tonumber) * 3600 + (.m | tonumber) * 60) end) as $off
      | ($sec - $off) * 1000 + $ms
    else empty end)?) // null;
def lastchange: (.described.LastUpdatedTime // .described.CreationTime) | epochms;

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

def paused($s):
  (first(($s.stacks + $s.others)[] | select(.short == "processing" and .described != null)) // empty)
  | (.deployed.Outputs // {}) as $o | output("Paused") as $ov
  | if ($o | type) != "object" then
      {never: true, text: "cannot read \(.name)'s deployed outputs"}
    elif ($o | has("Paused") | not) then
      if described("Paused") | not then empty
      else {never: true, text: "the deployed \(.name)'s Paused output (\($ov // "with no value")) does not match its template (none)"} end
    elif ($o.Paused.Value | type) != "string" then
      {never: true, text: "cannot read from \(.name)'s deployed template whether it is paused"}
    elif $o.Paused.Value != $ov then
      {never: true, text: "the deployed \(.name)'s Paused output (\($ov // "missing")) does not match its template (\($o.Paused.Value))"}
    else empty end;

def settled: among(["CREATE_COMPLETE", "UPDATE_COMPLETE", "UPDATE_ROLLBACK_COMPLETE", "IMPORT_COMPLETE", "IMPORT_ROLLBACK_COMPLETE"]);
def statuses($s):
  $s.stacks[] | select(.described != null and (.described.StackStatus | settled | not))
  | {never: true, text: "\(.name) is \(.described.StackStatus): it must be settled (a create, update, rollback or import complete) before a \($s.command)"};

# ---- Rule 1: the live tables stay live; a rebuilt inventory generation goes live only by name,
# after its run finished, with processing paused since before that run and every consumer moving.
def consumers($s): [($s.stacks + $s.others)[] | select(.described != null and (.short | among(["ingestion", "archive", "processing"])))];
def switching($s; $sel; $storage; $sw; $mode):
  ($s.run // {}) as $run | ($run.startedAt | epochms) as $started
  | ($storage | lastchange) as $storageChanged
  | (first(($s.stacks + $s.others)[] | select(.short == "processing")) // null) as $proc
  | (if $proc == null or $proc.described == null then null else ($proc | lastchange) end) as $procChanged
  | (if $storage | selected($sel) | not then
       {never: true, text: "\($storage.name) must be deployed with the switch: select it, or use --all"} else empty end),
    (if tablenames($storage.deployed) | isin($sw.to) | not then
       {never: true, text: "\($sw.to) is not in the deployed storage stack: a switch goes to a generation a rebuild has filled"} else empty end),
    (if tablenames($storage.proposed) | isin($sw.from) | not then
       {never: true, text: "\($sw.from) must stay: add \($s.switch.from) to inventory.retainedGenerations"} else empty end),
    (if $mode == "resume" and (tablenames($storage.deployed) | isin($sw.from) | not) then
       {never: true, text: "\($sw.from) is not in the deployed storage stack, so this is not the switch from it that stopped part way"} else empty end),
    # A switch that stopped part way left a stack on the old generation. With none left there is
    # nothing to finish, and every stack on the new table may since have run unpaused.
    (if $mode == "resume" and ([consumers($s)[] | bindings(.deployed; families[1]; exports($storage.deployed)) | .names[]] | isin($sw.from) | not) then
       {never: true, text: "no deployed stack still uses \($sw.from), so there is no switch from it to finish: deploy without --switch"} else empty end),
    (if $s.run == null then {never: true, text: "rebuild run \($s.runId) is not in the deployed control table"}
     elif $run.mode != null then {never: true, text: "run \($s.runId) is an evidence restore: its switch goes through scripts/restore.sh"}
     elif $run.stopped != null then {never: true, text: "run \($s.runId) stopped: a switch needs a finished run"}
     elif $run.phase != "done" then {never: true, text: "run \($s.runId) has not finished (phase \($run.phase // "unknown"))"}
     elif $run.targetTable != $sw.to then {never: true, text: "run \($s.runId) filled \($run.targetTable // "no table"), not \($sw.to)"}
     elif $started == null then {never: true, text: "cannot read when run \($s.runId) started"}
     else empty end),
    (($s.target.created // null | epochms) as $created
     | if $s.target == null or $s.target.missing then {never: true, text: "\($sw.to) does not exist"}
       elif $created == null then {never: true, text: "cannot read when \($sw.to) was created"}
       elif $started != null and $created >= $started then
         {never: true, text: "\($sw.to) was created after run \($s.runId) started, so that run did not fill it (the table was discarded and made again)"}
       else empty end),
    (if $proc == null or $proc.described == null then {never: true, text: "a switch needs the deployed processing stack, paused"}
     elif ($proc.proposed // null) == null then {never: true, text: "\($proc.name) is deployed but not in this deployment (processing.enabled is off): turn it back on, paused, for the switch"}
     elif ($proc | output("Paused")) != "true" then {never: true, text: "the deployed processing stack is not paused: a rebuild's switch happens with processing.paused"}
     elif ($proc.proposed.Outputs.Paused.Value // null) != "true" then {never: true, text: "this deploy would unpause processing during the switch: keep processing.paused, and unpause in a separate deploy afterwards"}
     elif $started == null then empty
     elif $procChanged == null then {never: true, text: "cannot read when \($proc.name) last changed"}
     elif $procChanged < $started then empty
     # Changed since the run started: only by this switch itself, which stopped part way after
     # switching storage and then processing to the new table.
     elif $mode == "resume" and bindings($proc.deployed; families[1]; exports($storage.deployed)) == {names: [$sw.to], unreadable: false}
       and $storageChanged != null and $storageChanged > $started and $procChanged >= $storageChanged
       and (($proc.described.CreationTime | epochms) as $made | $made != null and $made < $started) then empty
     else {never: true, text: "\($proc.name) changed after run \($s.runId) started, so it may not have stayed paused: rebuild again"} end),
    (consumers($s)[] | select(.proposed == null or (selected($sel) | not))
      | {never: true, text: "\(.name) uses the inventory table, so it must be deployed with the switch" + (if .proposed == null then " (it is deployed but not in this deployment)" else ": select it, or use --all" end)});

def tables($s; $sel):
  (first($s.stacks[] | select(.short == "storage")) // null) as $storage
  | if $storage == null or $storage.described == null then empty else
    [families[] | .o as $o | {f, o, dep: live($storage.deployed; $o), out: ($storage | output($o)), new: live($storage.proposed; $o)}] as $lives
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
      # The deployed outputs are what the switch reads the run from: they must be the template's.
      ($lives[] | select(.dep != null and .out != .dep)
        | {never: true, text: "the deployed storage stack's \(.o) output (\(.out // "missing")) does not match its template (\(.dep))"}),
      ($changed[] | select(($mode == "switch" and .f == "inventory") | not)
        | {never: true, text: "this deploy would make \(.new) the live \(.f) table in place of \(.dep)"
            + (if .f == "inventory" then ": a rebuild's switch is named with --switch inventory:FROM:TO --rebuild-run RUN-ID"
               else ": only scripts/restore.sh switches the \(.f) table" end)}),
      (if $mode == "unmatched" then
         {never: true, text: "--switch inventory:\($s.switch.from):\($s.switch.to) does not match this deploy: the deployed live inventory table is \($inv.dep), and this deploy makes \($inv.new) live"}
       else empty end),
      (if $mode == "switch" or $mode == "resume" then
         [switching($s; $sel; $storage; $sw; $mode)] as $r
         | if ($r | length) > 0 then $r[]
           else {note: "--switch: the live inventory table moves from \($sw.from) to \($sw.to), filled by rebuild run \($s.runId)"
             + (if $mode == "resume" then ", finishing the switch that stopped part way" else "" end)} end
       else empty end),
      # A rebuild fills a fresh generation: never the live one, nor the one a switch leaves, nor one
      # the storage stack already holds, unless it is the deployed runner's own target (a run
      # resumed) or the deployed storage stack made it as the rebuild target (a setup retried).
      ((first(($s.stacks + $s.others)[] | select(.short == "processing")) // null) as $proc
       | if $proc == null or ($proc.proposed // null) == null or ($proc | selected($sel) | not) then empty else
           targets($proc.deployed) as $running
           | targets($proc.proposed)[] as $target
           | $target
           | if type != "string" then {never: true, text: "cannot read which table \($proc.name)'s rebuild runner would fill"}
             elif $sw != null and . == $sw.from then
               {never: true, text: "this deploy would make \(.), the generation the switch leaves, a rebuild's target: a rebuild fills a fresh generation"}
             elif . == $inv.dep or . == $inv.new or ((tablenames($storage.deployed) | isin($target)) and ($running | isin($target) | not)
                 and (marked($storage.deployed; $target) | not)) then
               {never: true, text: "this deploy would make \(.), which already holds an inventory generation, a rebuild's target: a rebuild fills a fresh generation"}
             else empty end
         end),
      # Unpausing: every consumer must already use the live tables. A processing stack without a
      # Paused output (an older commit's) runs.
      # A processing stack created running starts the same way.
      ((first($s.stacks[] | select(.short == "processing")) // null) as $proc
       | if $proc != null and ($proc.described == null or ($proc | output("Paused")) == "true")
            and ($proc.proposed.Outputs.Paused.Value // null) != "true" and ($proc | selected($sel)) then
           exports($storage.deployed) as $ex
           | consumers($s)[] as $c | families[] as $fam | live($storage.proposed; $fam.o) as $want
           | bindings($c.deployed; $fam; $ex) as $b
           | if $b.unreadable then
               {never: true, text: "cannot read which \($fam.f) table \($c.name) uses, so processing cannot resume: deploy it first, with processing paused"}
             elif ($b.names - [$want] | length) > 0 then
               {never: true, text: "processing would \(if $proc.described == null then "start" else "resume" end) while \($c.name) still uses \($b.names - [$want] | join(", ")), not the live \($fam.f) table \($want): finish the switch with processing paused, then unpause in a separate deploy"}
             else empty end
         else empty end)
    end;

# ---- Rules 2 and 3, for the stacks this deploy changes: nothing stateful leaves, is replaced, or
# becomes deletable silently.
# Log groups are renamed together (a name prefix's groups move at once), so one override covers a
# stack's: a renamed group that is not retained on both sides is deleted with its lines.
def loggroups($s; $sel):
  $s.stacks[] | select(.described != null and selected($sel)) | . as $st
  | (.proposed.Resources // {}) as $new
  | [.deployed | entries[] | select(.value.Type == "AWS::Logs::LogGroup") | . as $r | ($new[$r.key] // null)
     | select(. != null and (.Properties.LogGroupName // null) != ($r.value.Properties.LogGroupName // null)
         and ((replacement | retaining) and ($r.value | replacement | retaining) | not))
     | "\($r.key)\($r.value | physical)"] as $lost
  | if ($lost | length) > 0 then
      {need: "\($st.short)/LogGroups:rename", text: "\($st.name) would rename log groups, which deletes the old ones and every line in them: \($lost | join(", "))"}
    else empty end;
def resources($s; $sel):
  $s.stacks[] | select(.described != null and selected($sel)) | . as $st
  | (.proposed.Resources // {}) as $new
  | .deployed | entries[] | . as $r | ($new[$r.key] // null) as $n
  | if $n == null then
      # Before the rebuilds' log group was the stack's own (RebuildRunLogs), each runner had one,
      # removed with it. An older commit's stack has no such group, so a deploy of one removes it.
      if ($r.value | .Type == "AWS::Logs::LogGroup" and (deletion | retaining | not)) and ($r.key | startswith("RebuildLogs")) then
        {need: "\($st.short)/\($r.key):remove", text: "\($st.name) would delete an earlier rebuild runner's log group \($r.key)\($r.value | physical) and every line in it: export what you want to keep first"}
      elif $r.value.Type == "AWS::Logs::LogGroup" and ($r.key | startswith("RebuildRunLogs")) then
        {need: "\($st.short)/\($r.key):remove", text: "\($st.name) would "
          + (if ($r.value | deletion | retaining) then "leave behind the log group of every rebuild and restore, \($r.key)\($r.value | physical): the next upgrade cannot make it again while it is there, so export its lines and delete it before that"
             else "delete the log group of every rebuild and restore, \($r.key)\($r.value | physical), and every line in it: export what you want to keep first" end)}
      elif ($r.value.Type | stateful | not) then empty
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

# A rebuild runner goes on only with a run of its own version, and an older one looks for no owner of
# the table it fills. So replacing it with another version's strands a run under way.
def runner($s; $sel):
  $s.stacks[] | select(.short == "processing" and .described != null and selected($sel))
  | (.proposed.Outputs // {}) as $new
  | select(output("RebuildFunctionName") != null and $new.RebuildFunctionName != null
      and output("RebuildProtocol") != ($new.RebuildProtocol.Value // null))
  | {need: "\(.short)/RebuildRunner:replace", text: "\(.name) would replace its rebuild runner with one of another version, which cannot go on with a run that is under way: finish that run first with the version that started it, or give it up"};

# The storage stack marks only a table it creates as a rebuild's target: marking one it already
# holds, a retained generation say, would let a later rebuild fill it. A held table counts as
# marked only when its deployed tag names its own generation; one tagged otherwise is held too.
def marking($s; $sel):
  (first($s.stacks[] | select(.short == "storage" and .described != null)) // empty)
  | select(selected($sel)) | . as $st
  | [.deployed | entries[] | .value | select(.Type == "AWS::DynamoDB::Table" and (selfmarked | not)) | .Properties.TableName] as $plain
  | .proposed | entries[] | .value | select(.Type == "AWS::DynamoDB::Table" and tagged) | .Properties.TableName
  | select(. as $n | $plain | isin($n))
  | {never: true, text: "this deploy would mark \(.), which \($st.name) already holds, as a rebuild's target: a rebuild fills a fresh generation"};

# Where evidence replicates to, read from the storage template itself: each enabled rule's
# destination bucket and account, the account the replication role may write to, and the outputs.
def replication($t):
  ($t // {}) as $t
  | {rules: ([$t | entries[] | select(.value.Type == "AWS::S3::Bucket") | .value.Properties.ReplicationConfiguration.Rules // [] | .[]
       | select(.Status == "Enabled") | {bucket: .Destination.Bucket, account: (.Destination.Account // null)}] | sort),
     owners: ([$t | entries[] | select(.value.Type | among(["AWS::IAM::Policy", "AWS::IAM::ManagedPolicy", "AWS::IAM::Role"]))
       | .value.Properties | (.PolicyDocument, (.Policies // [] | .[].PolicyDocument)) | objects | .Statement // [] | .[]
       | select([.Action] | flatten | isin("s3:ReplicateObject")) | .Condition.StringEquals["aws:ResourceAccount"] // empty] | flatten | unique),
     bucket: ($t.Outputs.EvidenceCopyBucketName.Value // null), region: ($t.Outputs.EvidenceCopyRegion.Value // null)};
def place: "\(.bucket // "a bucket this check cannot name") (\(.region // "region unknown")\(if (.owners | length) > 0 then ", account \(.owners | join(", "))" else "" end))"
  + "; replication rules: \(if (.rules | length) == 0 then "none" else [.rules[] | (.bucket | if type == "string" then . else tojson end)
      + (if .account != null then " in account \(.account)" else "" end)] | join(", ") end)";
def redirect($s; $sel):
  (first($s.stacks[] | select(.short == "storage" and .described != null)) // empty)
  | select(selected($sel))
  | replication(.deployed) as $d | replication(.proposed) as $n
  | if (($d.rules | length) > 0 or $d.bucket != null) and $d != $n then
      {need: "storage/EvidenceCopy:redirect", text: "this deploy would "
        + (if ($n.rules | length) == 0 and $n.bucket == null then "stop replicating evidence to \($d | place)"
           else "replicate evidence to \($n | place) instead of \($d | place)" end)}
    else empty end;

# IAM administration routes, read from the templates, not the configuration: a deploy of an older
# commit is judged by what it would actually serve.
def routes($t): [($t // {}) | entries[] | select(.value.Type == "AWS::ApiGatewayV2::Route" or .value.Type == "AWS::ApiGateway::Method")];
def embedded($t): any(($t // {}) | entries[]; (.value.Type | among(["AWS::ApiGatewayV2::Api", "AWS::ApiGateway::RestApi"]))
  and (.value.Properties.Body != null or .value.Properties.BodyS3Location != null));
def iam($s; $sel):
  $s.stacks[] | select(.short == "ingestion" and .described != null and selected($sel))
  | routes(.deployed) as $d | routes(.proposed) as $n
  | if any(($d + $n)[]; (.value.Properties.AuthorizationType // "NONE") | type != "string") or embedded(.deployed) or embedded(.proposed) then
      {never: true, text: "cannot read how \(.name)'s API routes are authorized"}
    elif ([$d[] | select(.value.Properties.AuthorizationType == "AWS_IAM")] | length) == 0
      and ([$n[] | select(.value.Properties.AuthorizationType == "AWS_IAM")] | length) > 0 then
      {need: "ingestion/IamRoutes:enable", text: "this deploy would serve IAM-authorized administration routes, which the deployed \(.name) does not (adminApi.iamRoutes is true, or left out and so true)"}
    else empty end;

# ---- destroy: what a retain configuration keeps must already be kept.
def destroying($s; $sel): $s.stacks[] | select(.described != null and selected($sel));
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
   | select((.value.Type | among(["AWS::DynamoDB::Table", "AWS::DynamoDB::GlobalTable", "AWS::S3::Bucket", "AWS::Logs::LogGroup"]))
       and (.value | deletion | retaining | not))
   | "  \($st.name): \(.value.Type | sub("^AWS::[^:]+::"; "")) \(.key)\(.value | physical)"]
  | if length > 0 then ["this destroy deletes:"] + . else ["this destroy deletes no table, bucket or log group"] end;

def override: if (.need | startswith("adopt:")) then "--adopt \(.need[6:])" else "--allow \(.need)" end;
# Text from AWS and from deployed templates reaches the terminal: no control characters.
def printable: gsub("[[:cntrl:]]"; "?");

. as $s
| ($s.others //= [])
| . as $s
| selection($s) as $sel
| [if $s.command == "deploy" then ownership($s), statuses($s), paused($s), tables($s; $sel), marking($s; $sel), runner($s; $sel), resources($s; $sel), loggroups($s; $sel), redirect($s; $sel), iam($s; $sel)
   else ownership($s), statuses($s), destroy($s; $sel) end] as $reasons
| [$reasons[] | .note // empty] as $told
| [$reasons[] | select(.note == null)] as $reasons
| ($s.allow + [$s.adopt[] | "adopt:" + .]) as $given
| [$reasons[] | select(.need != null) | .need] as $needed
| {refusals: (
     [$reasons[] | select((.never // false) or (.need as $n | $given | isin($n) | not))
      | .text + (if .never then "" elif (.need | startswith("adopt:")) then "; if it is, name it with \(override)"
                 else "; if that is intended, name it with \(override)" end)]
     + [$s.allow[] | select(. as $a | $needed | isin($a) | not) | "--allow \(.) matches nothing this \($s.command) would do"]
     + [$s.adopt[] | select(("adopt:" + .) as $a | $needed | isin($a) | not) | "--adopt \(.) names no untagged stack of this deployment"])}
| .notes = ((if $s.command == "destroy" then deletes($s; $sel) else [] end)
     + (if (.refusals | length) == 0 then $told else [] end)
     + [$reasons[] | select((.never // false) | not) | select(.need as $n | $given | isin($n)) | "allowed by \(override): \(.text)"])
| .notes |= map(printable) | .refusals |= map(printable)
