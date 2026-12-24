# shellcheck shell=bash
# Sourced by restore.sh and smoke-restore.sh: the scratch table, a point-in-time recovery of the
# control table that an evidence restore copies from and then deletes. It is a full copy of the
# control data that no stack owns, so it is used and deleted only on proof that this run made it.
#
# The caller sets PREFIX, ENVIRONMENT, REGION and RUN_ID, and STATE, the run's state folder. There:
#   scratch.json      the table this run asked for: its random name, the table to recover and to
#                     which second, all saved before the request, and the new table's id, saved from
#                     AWS's answer once that answer names the same source and second. Without that
#                     id the table is never used or deleted.
#   scratch-unproven  names this run asked for without getting an answer, or can no longer prove.
#
# The id is what proves it afterwards: DynamoDB gives each table its own and never changes it, and
# it says where a table was recovered from only until the recovery has finished (seen on 2026-12-24:
# RestoreSummary is gone from the description of the finished table).
#
# DynamoDB has no delete that names a table's id, so between the last check and the delete someone
# able to delete tables could put another table under the same random name. scratch_delete compares
# the id in the delete's own answer, which says so if it ever happens but cannot undo it.

SCRATCH_WHY=''    # why the last check refused
SCRATCH_ANSWER='' # the last AWS call's answer, and what it said beside it
SCRATCH_SAID=''
SCRATCH_TABLE=''  # the last description read

scratch_field() { jq -r --arg k "$1" '.[$k] // empty | tostring' "$STATE/scratch.json" 2>/dev/null; }
scratch_name() { scratch_field name; }

# scratch_aws ARGS...: run the AWS CLI for JSON, and give its exit code. A failure of this machine's
# (no room for the temporary file, say) is a failure like any other, never an answer. The CLI's
# warnings are kept apart, so one beside a good answer does not spoil it.
scratch_aws() {
  local said rc
  SCRATCH_ANSWER='' SCRATCH_SAID='cannot create a temporary file'
  said=$(mktemp) || return 1
  SCRATCH_ANSWER=$(aws "$@" --output json 2>"$said") && rc=0 || rc=$?
  SCRATCH_SAID=$(cat "$said")
  rm -f "$said"
  return "$rc"
}

# scratch_epoch TIME: whole seconds since 1970, from the CLI's ISO 8601 time or epoch seconds.
# Nothing else is a time: `date` takes an empty text for midnight today.
scratch_epoch() {
  local t=$1
  [[ "$t" =~ ^[0-9]+(\.[0-9]+)?$ ]] && { echo "${t%%.*}"; return 0; }
  [[ "$t" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2} ]] && date -u -d "$t" +%s 2>/dev/null
}

# scratch_save JQ-EDIT [JQ-ARGS...]: change scratch.json, whole or not at all.
scratch_save() {
  local edit=$1 old='{}'
  shift
  [[ ! -f "$STATE/scratch.json" ]] || old=$(cat "$STATE/scratch.json") || return 1
  jq -e "$@" "$edit" <<<"$old" > "$STATE/scratch.json.new" && mv "$STATE/scratch.json.new" "$STATE/scratch.json"
}

# scratch_disown: stop using the table in scratch.json, and keep its name for the operator.
scratch_disown() {
  local name
  name=$(scratch_name)
  [[ -z "$name" ]] || grep -qxF -- "$name" "$STATE/scratch-unproven" 2>/dev/null || echo "$name" >> "$STATE/scratch-unproven" || return 1
  rm -f "$STATE/scratch.json"
}

# scratch_describe TABLE: its description, in SCRATCH_TABLE. 0 read, 1 no such table (AWS said so),
# 2 unreadable.
scratch_describe() {
  SCRATCH_TABLE=''
  if scratch_aws dynamodb describe-table --region "$REGION" --table-name "$1"; then
    SCRATCH_TABLE=$(jq -ce --arg n "$1" '.Table | select(.TableName == $n and (.TableId | type) == "string" and (.TableArn | type) == "string")' \
      <<<"$SCRATCH_ANSWER" 2>/dev/null) && return 0
    SCRATCH_WHY="cannot read $1's description"
    return 2
  fi
  [[ "$SCRATCH_SAID" == *"(ResourceNotFoundException)"* ]] && { SCRATCH_WHY="$1 does not exist"; return 1; }
  SCRATCH_WHY="cannot read $1: ${SCRATCH_SAID:0:300}"
  return 2
}

# scratch_recovered DESCRIPTION: whether its RestoreSummary names the source and the second this run
# asked for.
scratch_recovered() {
  local at
  at=$(jq -r '.RestoreSummary.RestoreDateTime // empty' <<<"$1")
  [[ -n "$at" && $(scratch_epoch "$at") == "$(scratch_field second)" &&
    $(jq -r '.RestoreSummary.SourceTableArn // empty' <<<"$1") == "$(scratch_field sourceArn)" ]]
}

# scratch_request SOURCE-TABLE SECOND [AWS-ARGS...]: ask for a recovery of SOURCE-TABLE as it was at
# that second (epoch), into a new, randomly named table. 0 asked and its id saved; 1 not, or not
# known (SCRATCH_WHY): the name is then in scratch-unproven, and is never used.
scratch_request() {
  local source=$1 second=$2 token name described id
  shift 2
  # Never two at once: whatever is there was not finished, or could not be proven.
  scratch_disown || { SCRATCH_WHY="cannot write in $STATE"; return 1; }
  token=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  [[ "$token" =~ ^[0-9a-f]{32}$ ]] || { SCRATCH_WHY="cannot make a random name"; return 1; }
  name="$PREFIX-$ENVIRONMENT-control-pitr-$token"
  scratch_describe "$source" || return 1
  described=$SCRATCH_TABLE
  scratch_save '{name: $n, run: $r, sourceName: $s, sourceId: $d.TableId, sourceArn: $d.TableArn, second: $t}' \
    --arg n "$name" --arg r "$RUN_ID" --arg s "$source" --argjson d "$described" --argjson t "$second" ||
    { SCRATCH_WHY="cannot save the scratch table's name in $STATE"; return 1; }
  if ! scratch_aws dynamodb restore-table-to-point-in-time --region "$REGION" --source-table-name "$source" \
    --target-table-name "$name" --restore-date-time "$(date -u -d "@$second" +%Y-%m-%dT%H:%M:%SZ)" \
    --billing-mode-override PAY_PER_REQUEST "$@"; then
    # Named here, because a table whose request got no answer may not be visible yet.
    SCRATCH_WHY="the recovery of $source into $name was refused, or its answer was lost: ${SCRATCH_SAID:0:300}"
    scratch_disown
    return 1
  fi
  described=$(jq -ce --arg n "$name" '.TableDescription | select(.TableName == $n and (.TableId | type) == "string")' <<<"$SCRATCH_ANSWER" 2>/dev/null)
  if [[ -z "$described" ]] || ! scratch_recovered "$described"; then
    SCRATCH_WHY="the recovery into $name began, but AWS's answer does not say it is of $source at the second asked for"
    scratch_disown
    return 1
  fi
  id=$(jq -r .TableId <<<"$described")
  if ! scratch_save '.tableId = $i' --arg i "$id"; then
    SCRATCH_WHY="the recovery into $name began, but its table id could not be saved in $STATE"
    scratch_disown
    return 1
  fi
}

# scratch_mine [active]: whether the table under the saved name is the one this run asked for, by
# its id and, while AWS still reports them, its source and second; with `active`, whether its
# recovery has finished too. 0 yes; 1 no such table; 2 it could not be read; 3 it is not
# (SCRATCH_WHY says for all).
scratch_mine() {
  local name id now
  name=$(scratch_name) id=$(scratch_field tableId)
  # What was saved must be of a scratch table: this installation's name for one, never the source.
  [[ -n "$id" && "$id" != "$(scratch_field sourceId)" && $(scratch_field run) == "$RUN_ID" &&
    "$name" == "$PREFIX-$ENVIRONMENT-control-pitr-"* && "${name#"$PREFIX-$ENVIRONMENT-control-pitr-"}" =~ ^[0-9a-f]{32}$ ]] ||
    { SCRATCH_WHY="this run holds no proof of a scratch table"; return 3; }
  scratch_describe "$name" || return
  now=$SCRATCH_TABLE
  if [[ $(jq -r .TableId <<<"$now") != "$id" ]]; then
    SCRATCH_WHY="$name is another table now: its id is not the one this run was given"
    return 3
  fi
  if jq -e '.RestoreSummary != null' <<<"$now" >/dev/null && ! scratch_recovered "$now"; then
    SCRATCH_WHY="$name does not say it was recovered from $(scratch_field sourceName) at the second this run asked for"
    return 3
  fi
  if [[ ${1:-} == active ]] && ! jq -e '.TableStatus == "ACTIVE" and (.RestoreSummary.RestoreInProgress // false) == false' <<<"$now" >/dev/null; then
    SCRATCH_WHY="the recovery into $name has not finished (it is $(jq -r '.TableStatus // "unreadable"' <<<"$now"))"
    return 3
  fi
}

# scratch_wait SECONDS: until its recovery has finished. 0 it has; otherwise as scratch_mine, or 3
# when it has not finished in that time.
scratch_wait() {
  local deadline=$((SECONDS + $1))
  until scratch_mine active; do
    scratch_mine || return
    ((SECONDS < deadline)) || { SCRATCH_WHY="the recovery into $(scratch_name) had not finished after $(($1 / 60)) minutes"; return 3; }
    sleep 30
  done
}

# scratch_tagged: whether it carries this run's tags.
scratch_tagged() {
  local arn tags
  arn=$(scratch_arn) || return 1
  tags=$(aws dynamodb list-tags-of-resource --region "$REGION" --resource-arn "$arn" --output json 2>/dev/null) &&
    jq -e --arg p "$PREFIX" --arg e "$ENVIRONMENT" --arg r "$RUN_ID" '[.Tags[]? | {(.Key): .Value}] | add // {}
      | .["muster:prefix"] == $p and .["muster:environment"] == $e and .["muster:restore-run"] == $r' <<<"$tags" >/dev/null 2>&1
}
# Its ARN: the source's, with its own name in place of the source's.
scratch_arn() {
  local source
  source=$(scratch_field sourceArn)
  [[ "$source" == */"$(scratch_field sourceName)" ]] && echo "${source%/*}/$(scratch_name)"
}

# scratch_tag: put this run's tags on it, once it is proven and active, and see them there. A tag
# takes a few seconds to show. 0 tagged, 1 not (SCRATCH_WHY).
scratch_tag() {
  local arn out
  scratch_tagged && return 0
  arn=$(scratch_arn) || { SCRATCH_WHY="cannot tell the scratch table's ARN"; return 1; }
  out=$(aws dynamodb tag-resource --region "$REGION" --resource-arn "$arn" --tags \
    "Key=muster:prefix,Value=$PREFIX" "Key=muster:environment,Value=$ENVIRONMENT" \
    "Key=muster:restore-run,Value=$RUN_ID" "Key=muster:purpose,Value=restore-control-copy-source" 2>&1) ||
    { SCRATCH_WHY="cannot tag $(scratch_name): ${out:0:300}"; return 1; }
  for _ in {1..12}; do
    scratch_tagged && return 0
    sleep 5
  done
  SCRATCH_WHY="$(scratch_name) does not show the tags it was given"
  return 1
}

# scratch_delete: delete it, on every proof above and its tags. 0 deleted (or already gone), 1 left
# as it is (SCRATCH_WHY).
scratch_delete() {
  local name rc
  name=$(scratch_name)
  scratch_mine active && rc=0 || rc=$?
  if [[ $rc -eq 1 ]]; then rm -f "$STATE/scratch.json"; return 0; fi
  [[ $rc -eq 0 ]] || return 1
  scratch_tagged || { SCRATCH_WHY="$name does not carry this run's tags"; return 1; }
  scratch_aws dynamodb delete-table --region "$REGION" --table-name "$name" ||
    { SCRATCH_WHY="cannot delete $name: ${SCRATCH_SAID:0:300}"; return 1; }
  if [[ $(jq -r '.TableDescription.TableId // empty' <<<"$SCRATCH_ANSWER" 2>/dev/null) != "$(scratch_field tableId)" ]]; then
    SCRATCH_WHY="THE TABLE DELETED AS $name WAS NOT THE ONE THIS RUN MADE: another took its name after the last check. Recover it from its point-in-time backup if it had one, and find out who made it"
    return 1
  fi
  rm -f "$STATE/scratch.json"
}

# scratch_left: say which tables this run may have left; nothing when there are none.
scratch_left() {
  local name rc
  name=$(scratch_name)
  [[ -z "$name" ]] || echo "the scratch table $name still exists: a full copy of the control data, until it is deleted"
  [[ -f "$STATE/scratch-unproven" ]] || return 0
  while IFS= read -r name; do
    scratch_describe "$name" && rc=0 || rc=$?
    [[ $rc -eq 1 ]] || echo "$name may be a scratch table this run asked for, but there is no proof, so the script never uses or deletes it: find out what it is, and delete it yourself if it is one"
  done < "$STATE/scratch-unproven"
}
