#!/usr/bin/env bash
# Tests for scripts/scratch-table.sh, through scripts/restore.sh: which table is used and deleted.
# Offline: scripts/test-stubs/restore.sh holds the stand-ins.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/test-stubs/restore.sh" || exit 1

cfg
# ---- The scratch table: used and deleted only on proof that this run made it.
edit_table() { jq "$1" "$DEPLOYED/tables/$(scratch).json" > "$TMPD/t" && cp "$TMPD/t" "$DEPLOYED/tables/$(scratch).json"; }
fresh_state; STUB_RECOVERY=lost run "$TMPD/cfg.json" --run-id c1 --yes; first=$(scratch)
[[ $rc -eq 1 && "$out" == *"its answer was lost"* && "$out" == *"$first may be a scratch table this run asked for, but there is no proof"* && -n "$first" ]] &&
  ! grep -q 'control-copy-cli' "$AWS_LOG" && ok "a recovery whose answer was lost is reported, and not used" || bad "lost answer ($rc): $out"
run "$TMPD/cfg.json" --run-id c1 --yes
[[ $rc -eq 0 && "$(scratch)" == "$first" && "$out" == *"$first may be a scratch table"* ]] && ! grep -q "control-copy-cli.*$first\|delete-table.*$first\|tag-resource.*$first" "$AWS_LOG" &&
  ok "the retry makes another, and never copies, tags or deletes the unproven one" || bad "retry after a lost answer ($rc): $out"
fresh_state; STUB_RECOVERY=refused run "$TMPD/cfg.json" --run-id c2 --yes
[[ $rc -eq 1 && "$out" == *"was refused, or its answer was lost: An error occurred (AccessDeniedException)"* && "$out" != *"may be a scratch table"* ]] && ok "a refused recovery says why, and names no table that exists" || bad "refused recovery ($rc): $out"
fresh_state; STUB_RECOVERY=unseen run "$TMPD/cfg.json" --run-id c7 --yes
[[ $rc -eq 1 && "$out" =~ into\ (muster-dev-control-pitr-[0-9a-f]{32})\ was\ refused,\ or ]] && grep -qE "^${BASH_REMATCH[1]} [0-9]+$" "$(state c7)/scratch-unproven" &&
  [[ "$out" == *"${BASH_REMATCH[1]} was asked for by this run a few minutes ago without an answer, and cannot be seen yet"* ]] &&
  ok "a recovery whose answer was lost is named even while its table cannot be seen" || bad "unseen recovery ($rc): $out"
# Long after it was asked for, a table that is not there will not come.
sed -i 's/ [0-9]*$/ 1700000000/' "$(state c7)/scratch-unproven"; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c7 --yes
[[ $rc -eq 1 && "$out" != *"cannot be seen yet"* ]] && ok "and is dropped once it would have shown" || bad "unseen, later ($rc): $out"
# A proven one that cannot be seen yet is waited for, not made again.
fresh_state; STUB_UNSEEN_ROUNDS=3 run "$TMPD/cfg.json" --run-id c12 --yes
[[ $rc -eq 0 && $(grep -c 'restore-table-to-point-in-time' "$AWS_LOG") == 1 && "$out" == *"waiting for the recovery of"* && -z "$(scratch)" ]] &&
  ok "a scratch table too new to be seen is waited for" || bad "unseen, proven ($rc): $out"
# The time that counts is that of AWS's answer, or of its loss: a script stopped between its record and
# its request can have sent the request long after the record was made.
LONG_AGO='for f in "$MUSTER_RESTORE_STATE"/*/scratch.json; do jq ".asked = 1700000000" "$f" > "$DEPLOYED/t" && cp "$DEPLOYED/t" "$f"; done'
fresh_state; STUB_RECOVERY=unseen STUB_WHEN='dynamodb restore-table-to-point-in-time *' STUB_DO="$LONG_AGO" run "$TMPD/cfg.json" --run-id c17 --yes
[[ $rc -eq 1 && "$out" == *"was asked for by this run a few minutes ago without an answer, and cannot be seen yet"* ]] && ok "a request sent long after its record was made is still named when its answer is lost" || bad "late request, lost ($rc): $out"
fresh_state; STUB_UNSEEN_ROUNDS=3 STUB_WHEN='dynamodb restore-table-to-point-in-time *' STUB_DO="$LONG_AGO" run "$TMPD/cfg.json" --run-id c18 --yes
[[ $rc -eq 0 && $(grep -c 'restore-table-to-point-in-time' "$AWS_LOG") == 1 && -z "$(scratch)" ]] && ok "and its table is waited for when it is answered" || bad "late request, answered ($rc): $out"
# However the script ends, it says that the scratch table is still there.
jq "$switched" "$TMPD/cfg.json" > "$TMPD/other-switch.json"
fresh_state; STUB_INTRUDER=inventory:$TMPD/other-switch.json run "$TMPD/cfg.json" --run-id c8 --yes
[[ $rc -eq 2 && -n "$(scratch)" && "$out" == *"scratch table $(scratch) still exists"* ]] && ok "a refusal says the scratch table is still there" || bad "note after a refusal ($rc): $out"
fresh_state; STUB_WHEN='REBUILD observations *' STUB_DO='kill -TERM $PPID' run "$TMPD/cfg.json" --run-id c9 --yes
[[ $rc -eq 143 && -n "$(scratch)" && "$out" == *"scratch table $(scratch) still exists"* ]] && ok "so does an interrupt" || bad "note after an interrupt ($rc): $out"
# A warning beside a good answer does not spoil the proof.
fresh_state; STUB_WARNING=1 run "$TMPD/cfg.json" --run-id c10 --yes
[[ $rc -eq 0 && -z "$(scratch)" && "$out" != *"may be a scratch table"* && "$out" != *"WAS NOT THE ONE"* ]] && ok "a warning beside AWS's answers does not spoil them" || bad "warning ($rc): $out"
# The recovery starts from the saved time of the freeze, or not at all.
fresh_state; STUB_RECOVERY=refused run "$TMPD/cfg.json" --run-id c11 --yes
for saved in '' 'soon' '2026-12-24'; do
  echo "$saved" > "$(state c11)/frozen-at"; run "$TMPD/cfg.json" --run-id c11 --yes
  [[ $rc -eq 1 && "$out" == *"cannot read when the freeze was deployed"* ]] && ! grep -q 'restore-table' "$AWS_LOG" && ok "a freeze time saved as '$saved' is not used" || bad "frozen-at '$saved' ($rc): $out"
done
fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c3 --yes; first=$(scratch)
[[ $rc -eq 1 && "$out" == *"cannot tag $first"* ]] && ! grep -q 'control-copy-cli\|delete-table' "$AWS_LOG" && ok "a scratch table that cannot be tagged is not copied from" || bad "untagged ($rc): $out"
run "$TMPD/cfg.json" --run-id c3 --yes
[[ $rc -eq 0 && -z "$(scratch)" ]] && ! grep -q 'restore-table' "$AWS_LOG" && grep -q "control-copy-cli.*$first" "$AWS_LOG" &&
  ok "a proven recovery is taken up again, not made twice" || bad "proven resume ($rc): $out"
# After the copy, before the switch: each way the table can stop being the one this run made.
n=0
while IFS='~' read -r edit why; do
  n=$((n + 1)); fresh_state; run "$TMPD/cfg.json" --run-id "d$n" --yes --until inventory; edit_table "$edit"
  STUB_STATUS=done run "$TMPD/cfg.json" --run-id "d$n" --yes
  [[ $rc -eq 1 && "$out" == *"THE SWITCH IS DONE, but not everything after it"*"was not deleted: "*"$why"* && -n "$(scratch)" ]] && ! grep -q 'delete-table' "$AWS_LOG" &&
    ok "a scratch table is left alone: $why" || bad "unproven deletion $edit ($rc): $(grep 'pitr' <<<"$out")"
done <<'EDITS'
.TableId = "another"~its id is not the one this run was given
.RestoreSummary = {SourceTableArn: "arn:aws:dynamodb:example-region-1:123456789012:table/other", RestoreDateTime: "2026-01-01T00:00:00+00:00", RestoreInProgress: false}~does not say it was recovered from muster-dev-control
.TableStatus = "UPDATING"~has not finished (it is UPDATING)
.tags = []~does not carry this run's tags
.tags |= map(if .Key == "muster:restore-run" then .Value = "other" else . end)~does not carry this run's tags
EDITS
# The same, when it is what the run saved that does not prove it.
n=0
for change in '.run = "other"' '.name = "muster-dev-control" | .tableId = "id-of-muster-dev-control"' '.name = "muster-dev-control-pitr-old"' '.tableId = .sourceId' 'del(.tableId)'; do
  n=$((n + 1)); fresh_state; run "$TMPD/cfg.json" --run-id "e$n" --yes --until inventory; f="$(state "e$n")/scratch.json"
  jq "$change" "$f" > "$TMPD/t" && cp "$TMPD/t" "$f"
  STUB_STATUS=done run "$TMPD/cfg.json" --run-id "e$n" --yes
  [[ $rc -eq 1 && "$out" == *"was not deleted: this run holds no proof of a scratch table"* && -n "$(scratch)" ]] && ! grep -q 'delete-table\|tag-resource' "$AWS_LOG" &&
    ok "a saved proof that is not of this run's scratch table is no proof: $change" || bad "saved proof $change ($rc): $(grep 'pitr\|deleted' <<<"$out")"
done
# A failure on this machine is never "there is no such table".
fresh_state; run "$TMPD/cfg.json" --run-id d6 --yes --until inventory
said=$(PREFIX=muster ENVIRONMENT=dev REGION=example-region-1 RUN_ID=d6 STATE=$(state d6) bash -c 'source "$1"; mktemp() { return 1; }; scratch_delete; echo "rc $? $SCRATCH_WHY"' _ "$HERE/scratch-table.sh")
[[ "$said" == "rc 1 cannot read $(scratch): cannot create a temporary file" && -f "$(state d6)/scratch.json" && -n "$(scratch)" ]] &&
  ok "no room for a temporary file is not taken for a table that is gone" || bad "full disk: $said"
fresh_state; run "$TMPD/cfg.json" --run-id d0 --yes --until inventory
STUB_STATUS=done STUB_DELETED_ID=another run "$TMPD/cfg.json" --run-id d0 --yes
[[ $rc -eq 1 && "$out" == *"WAS NOT THE ONE THIS RUN MADE"* ]] && ok "a delete that hit another table says so" || bad "deleted id: $out"
# AWS's answer to the request must name the source and the second asked for, and the table's id.
n=0
for edit in '.RestoreSummary.SourceTableArn = "arn:aws:dynamodb:example-region-1:123456789012:table/other"' \
  '.RestoreSummary.RestoreDateTime = "2026-01-01T00:00:00+00:00"' '.RestoreSummary.RestoreDateTime |= sub("\\.000000"; ".900000")' '.RestoreSummary.RestoreDateTime |= sub("\\.000000"; ",900000")' 'del(.RestoreSummary)' 'del(.TableId)' '.TableName = "other"'; do
  n=$((n + 1)); fresh_state; STUB_ANSWER="$edit" run "$TMPD/cfg.json" --run-id "a$n" --yes
  [[ $rc -eq 1 && "$out" == *"AWS's answer does not say"* && "$out" == *"$(scratch) may be a scratch table"* ]] && ! grep -q 'control-copy-cli\|tag-resource' "$AWS_LOG" &&
    ok "an answer that does not prove the recovery is not relied on: $edit" || bad "answer $edit ($rc): $(tail -4 <<<"$out")"
done
# While AWS still reports them, a changed source is noticed too.
fresh_state; STUB_SCRATCH_ROUNDS=99 STUB_TAG_DENIED=1 STUB_RECOVERING_AS=other run "$TMPD/cfg.json" --run-id a9 --yes
[[ $rc -eq 1 && "$out" == *"does not say it was recovered from muster-dev-control"* ]] && ! grep -q 'control-copy-cli\|tag-resource' "$AWS_LOG" &&
  ok "a recovery that reports another source is not waited for" || bad "another source ($rc): $(tail -4 <<<"$out")"
# Another table under the saved name, before the copy.
fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c4 --yes; first=$(scratch); edit_table '.TableId = "another"'
run "$TMPD/cfg.json" --run-id c4 --yes --until inventory
[[ $rc -eq 0 && "$out" == *"$first is another table now"* && "$out" == *"$first may be a scratch table"* ]] && ! grep -q "control-copy-cli.*$first\|tag-resource.*$first" "$AWS_LOG" &&
  ok "a table that took the scratch table's place is not copied from" || bad "swapped before the copy ($rc): $out"
# The table is proven once more right before the copy, after everything else was looked at.
fresh_state; run "$TMPD/cfg.json" --run-id c5 --yes --until inventory
awk '/tag-resource/ { t = NR } /list-stack-resources/ && t && !c { s = NR } /describe-table .*control-pitr/ && s && !c { p = NR } /control-copy-cli/ { c = NR } END { exit !(t && s > t && p > s && c > p) }' "$AWS_LOG" &&
  ok "the scratch table is proven last of all before the copy" || bad "order before the copy: $(grep -nE 'tag-resource|list-stack|pitr|control-copy' "$AWS_LOG" | tail -8)"
fresh_state; STUB_WHEN='dynamodb list-tags-of-resource *' STUB_DO='for f in "$DEPLOYED"/tables/*.json; do jq ".TableId = \"another\"" "$f" > "$DEPLOYED/t" && cp "$DEPLOYED/t" "$f"; done' run "$TMPD/cfg.json" --run-id c13 --yes
[[ $rc -eq 1 && "$out" == *"is another table now"* ]] && ! grep -q 'tag-resource \|control-copy-cli' "$AWS_LOG" && ok "a table swapped in after the recovery is neither tagged nor copied" || bad "swapped before the tag ($rc): $out"
# The record of the scratch table is the only one: unreadable is not "none".
for damage in 'echo "{" > $D/scratch.json' ': > $D/scratch.json' 'echo "[]" > $D/scratch.json' 'jq "del(.second)" $D/scratch.json > $D/t; cp $D/t $D/scratch.json' 'cat $D/scratch.json $D/scratch.json > $D/t; cp $D/t $D/scratch.json' 'rm $D/scratch.json; ln -s nowhere $D/scratch.json'; do
  fresh_state; STUB_TAG_DENIED=1 run "$TMPD/cfg.json" --run-id c14 --yes; D=$(state c14); eval "$damage"; before=$(ls -l "$D/scratch.json"; cat "$D/scratch.json" 2>/dev/null)
  run "$TMPD/cfg.json" --run-id c14 --yes
  [[ $rc -eq 1 && "$out" == *"cannot read $D/scratch.json, the only record of the scratch table"* && "$(ls -l "$D/scratch.json"; cat "$D/scratch.json" 2>/dev/null)" == "$before" ]] && ! grep -q 'restore-table' "$AWS_LOG" &&
    ok "a scratch record that cannot be read stops the run, and is kept: ${damage%%\$D*}" || bad "damaged scratch record $damage ($rc): $out"
done
fresh_state; run "$TMPD/cfg.json" --run-id c15 --yes --until inventory; echo '{' > "$(state c15)/scratch.json"; STUB_STATUS=done run "$TMPD/cfg.json" --run-id c15 --yes
[[ $rc -eq 1 && "$out" == *"THE SWITCH IS DONE, but not everything after it"*"the only record of the scratch table"* && "$out" != *"restore: done"* ]] && ok "nor is the run called done with one" || bad "damaged record at the end ($rc): $out"
# Only DescribeTable's own answer says that a table does not exist: not another call's, even in the
# same words.
for said in 'GetSecretValue operation: no such secret' 'UpdateTable operation: Requested resource not found'; do
  fresh_state; STUB_NOT_FOUND="An error occurred (ResourceNotFoundException) when calling the $said" run "$TMPD/cfg.json" --run-id c16 --yes
  [[ $rc -eq 2 && "$out" == *"cannot choose fresh table generations"* ]] && unchanged && ok "another call's not-found error says nothing of a table: $said" || bad "other not found, $said ($rc): $out"
done
# Nor does what a credential program printed, when the CLI got no credentials, whatever it is (this is
# how the CLI prints it, seen 2026-12-25).
fresh_state; STUB_NOT_FOUND=$'Error when retrieving credentials from custom-process: cannot refresh:\nAn error occurred (ResourceNotFoundException) when calling the DescribeTable operation: Requested resource not found' run "$TMPD/cfg.json" --run-id c20 --yes
[[ $rc -eq 2 && "$out" == *"cannot choose fresh table generations"* ]] && unchanged && ok "nor does one that a credential program printed" || bad "credential program ($rc): $out"
# Nor does the same answer about another table, one whose name only begins or ends the same included.
for name in muster-dev-other %1 %-old my-% %+old old+% '% not found, nor x'; do
  fresh_state; STUB_NOT_FOUND_NAME=$name run "$TMPD/cfg.json" --run-id c19 --yes
  [[ $rc -eq 2 && "$out" == *"cannot choose fresh table generations"* ]] && unchanged && ok "that $name does not exist says nothing of the table asked about (%)" || bad "not found $name ($rc): $out"
done
# The operator's own recovered table is never deleted.
fresh_state; STUB_OTHER_TABLES=muster-dev-control-recovered run "$TMPD/cfg.json" --run-id c6 --yes --control-source muster-dev-control-recovered
[[ $rc -eq 0 ]] && ! grep -q 'delete-table\|tag-resource' "$AWS_LOG" && ok "a table given with --control-source is never tagged or deleted" || bad "control source ($rc): $out"

# The stubs accept any option, so check the real AWS CLI knows every one used with these commands.
check_options() { # check_options SCRIPT: prints each option the real CLI does not know
  local SOURCE=$1 cmd help opt bad_opts=""
  for cmd in restore-table-to-point-in-time tag-resource list-tags-of-resource delete-table update-table describe-continuous-backups; do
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
  for f in restore.sh scratch-table.sh; do
    bad_opts=$(check_options "$HERE/$f")
    [[ -z "$bad_opts" ]] && ok "the AWS CLI accepts every option $f passes" || bad "unknown AWS CLI options in $f:$bad_opts"
  done
  printf 'aws dynamodb restore-table-to-point-in-time --target-table-name x \\\n  --tags "Key=a,Value=b"\n' > "$TMPD/bad.sh"
  [[ "$(check_options "$TMPD/bad.sh")" == *"--tags"* ]] && ok "the option check catches an option on a continuation line" || bad "option check is blind"
fi

finish "scratch table"
