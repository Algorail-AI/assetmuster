#!/usr/bin/env bash
# Adversarial tests for guard-git-push.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/guard-git-push.sh"
fails=0

# run <expect 0|2> <command-string>
run() {
  local expect="$1" cmd="$2"
  local json; json="$(jq -n --arg c "$cmd" '{tool_input:{command:$c}}')"
  printf '%s' "$json" | bash "$HOOK" >/dev/null 2>&1
  local rc=$?
  if [[ "$rc" != "$expect" ]]; then
    echo "FAIL: expected $expect got $rc for: $cmd"; fails=$((fails+1))
  else
    echo "ok ($rc): $cmd"
  fi
}

run 2 "git push origin main"
run 2 "git push origin HEAD:refs/heads/main"
run 2 "git push --force origin feature"
run 2 "git push --mirror origin"
run 2 "git -C . push origin +main"
run 2 'git push origin $(echo main)'
run 0 "git push origin feature-branch"
run 0 "git push -u origin my-feature"
run 0 "git push --force-with-lease origin my-feature"
run 2 "git push https://github.com/example/repo.git main"
run 2 "git push git@github.com:example/repo.git HEAD:main"
run 2 "git push https://github.com/example/repo.git HEAD:refs/heads/master"
run 0 "git push https://github.com/example/repo.git feature-branch"
run 0 "git push git@github.com:example/repo.git feature:feature"
run 0 "echo not a push command"

[[ $fails -eq 0 ]] && { echo "PASS guard-git-push ($?)"; exit 0; } || { echo "FAILED guard-git-push: $fails"; exit 1; }
