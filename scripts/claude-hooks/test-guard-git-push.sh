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

# A bare push runs where git runs: -C, --git-dir, --work-tree or an earlier cd can point it at a
# worktree on main while this directory is on a feature branch.
FIX="$(mktemp -d)" || { echo "test-guard-git-push: cannot create a temporary directory" >&2; exit 1; }
trap 'rm -rf "$FIX"' EXIT
git init -q -b main "$FIX/onmain" && git -C "$FIX/onmain" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
git init -q -b feature "$FIX/onfeature" && git -C "$FIX/onfeature" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
cd "$FIX/onfeature" || exit 1
run 0 "git push"
run 2 "git -C $FIX/onmain push"
run 2 "git -C $FIX -C onmain push"
run 2 "git --git-dir=$FIX/onmain/.git push"
run 2 "git --work-tree $FIX/onmain --git-dir $FIX/onmain/.git push"
run 2 "cd $FIX/onmain && git push"
run 2 "cd .. && cd onmain && git push origin"
run 2 "(cd $FIX/onmain; git push)"
run 2 'cd "$OTHER" && git push'
run 2 "cd - && git push"
run 2 'git -C "$OTHER" push'
run 2 "git -C $FIX/missing push"
run 0 "git -C $FIX/onmain push origin feature"
run 0 "git -C $FIX/onfeature push"
run 0 "cd $FIX/onfeature && git push"
cd "$HERE" || exit 1

[[ $fails -eq 0 ]] && { echo "PASS guard-git-push ($?)"; exit 0; } || { echo "FAILED guard-git-push: $fails"; exit 1; }
