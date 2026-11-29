#!/usr/bin/env bash
# Adversarial tests for guard-git-push.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/guard-git-push.sh"
fails=0

# run <expect 0|2> <command-string>: the hook gets the command and, as Claude Code sends it, the
# session's directory (here, the test's current directory).
run() {
  local expect="$1" cmd="$2"
  local json; json="$(jq -n --arg c "$cmd" --arg d "$PWD" '{tool_input:{command:$c}, cwd:$d}')"
  printf '%s' "$json" | timeout 20 bash "$HOOK" >/dev/null 2>&1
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
# An expansion in a destination is refused even when it names no protected branch.
run 2 'git push origin $(echo feature)'
run 2 'git push origin `echo feature`'
run 2 'git push origin "$BRANCH"'

# Fixtures: one repository on main, one on a feature branch, under a path with a space in it.
TOP="$(mktemp -d)" || { echo "test-guard-git-push: cannot create a temporary directory" >&2; exit 1; }
[[ -n "$TOP" && -d "$TOP" && "$TOP" != / ]] || exit 1 # never carry on with an empty or root path
trap 'rm -rf "$TOP"' EXIT
FIX="$TOP/with space"
for r in onmain:main onfeature:feature 'semi;colon:main'; do
  git init -q -b "${r#*:}" "$FIX/${r%%:*}" &&
    git -C "$FIX/${r%%:*}" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init ||
    { echo "test-guard-git-push: cannot make fixtures" >&2; exit 1; }
done
M="\"$FIX/onmain\"" F="\"$FIX/onfeature\""

# A bare push runs where git runs: -C, --git-dir, --work-tree, GIT_DIR, env -C, or a cd in any of
# its shell spellings can point it at a worktree on main while this directory is on a feature
# branch.
cd "$FIX/onfeature" || exit 1
run 0 "git push"
run 0 "git push origin HEAD"
run 2 "git -C $M push"
run 2 "git -C \"$FIX\" -C onmain push"
run 2 "git --git-dir=$M/.git push"
run 2 "git --work-tree $M --git-dir $M/.git push"
run 2 "GIT_DIR=$M/.git git push"
run 2 "env GIT_DIR=$M/.git git push"
run 2 "export GIT_DIR=$M/.git; git push"
run 2 "env -C $M git push"
run 2 "cd $M && git push"
run 2 "cd .. && cd onmain && git push origin"
run 2 "(cd $M; git push)"
run 2 "( cd $M && git push )"
run 2 "{ cd $M; git push; }"
run 2 "if cd $M; then git push; fi"
run 2 "pushd $M && git push"
run 2 "builtin cd $M && git push"
run 2 'cd "$OTHER" && git push'
run 2 "cd - && git push"
run 2 "popd && git push"
run 2 'git -C "$OTHER" push'
run 2 "git -C \"$FIX/missing\" push"
run 2 "git -C $M push origin HEAD"
run 0 "git -C $M push origin feature"
run 0 "git -C $F push"
run 0 "cd $F && git push"
# A subshell's cd does not outlast it, but the guard does not model scope: it checks every
# directory the command names, so this is blocked too (fail closed; name the destination).
run 2 "(cd $M; git status); git push"
run 0 "(cd $M; git status); git push origin feature"
# A separator inside quotes is part of the word: the directory is "semi;colon", on main.
run 2 "git -C \"$FIX/semi;colon\" push"
run 2 "cd \"$FIX/semi;colon\" && git push"

# On main itself: HEAD and @ push main; an explicit other destination does not.
cd "$FIX/onmain" || exit 1
run 2 "git push"
run 2 "git push origin HEAD"
run 2 "git push -u origin HEAD"
run 2 "git push origin @"
run 2 "(cd $F; git status); git push"
run 0 "git push origin HEAD:feature"
# An export inside a finished subshell, or an untaken branch, does not reach the push: the
# repository here (main) is checked too.
run 2 "(export GIT_DIR=$F/.git); git push"
run 2 "false && export GIT_DIR=$F/.git; git push"
# A backslash-newline joins lines; it is not an argument.
run 2 $'git push \\\n  origin'
# With several GIT_DIR settings, which is in force cannot be told: refused.
run 2 "export GIT_DIR=$M/.git; (export GIT_DIR=$F/.git); git push"
# An apostrophe in a comment is not a quote: the next line is still checked.
run 2 $'# don\'t worry\ngit push'
run 2 $'ls # it\'s fine\ngit push origin main'
run 2 $'(cd ..)# don\'t worry\ngit push origin main'
# An escaped blank and a `{` do not start a word, so a # after them is not a comment.
run 2 'echo a\ #b; git push origin main'
run 2 'echo {#}; git push origin main'

# Options the parser does not know may take a value that hides the subcommand: blocked.
run 2 "git --config-env user.name=HOME push origin main"
run 2 "git --no-such-option value push origin feature"
# A line holding only a tab must not stop the guard before the next command.
run 2 $'\t\ngit push origin main'
# A wildcard is never expanded: the guard answers at once instead of walking the filesystem.
start=$SECONDS
run 2 "ls /*/*/*/*/*/*; git push origin main"
(( SECONDS - start < 10 )) && echo "ok: a wildcard word costs no time" || { echo "FAIL: the guard expanded a wildcard ($((SECONDS - start))s)"; fails=$((fails+1)); }
cd "$HERE" || exit 1

[[ $fails -eq 0 ]] && { echo "PASS guard-git-push ($?)"; exit 0; } || { echo "FAILED guard-git-push: $fails"; exit 1; }
