#!/usr/bin/env bash
# Adversarial tests for guard-git-push.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/guard-git-push.sh"
fails=0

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
# The tests run from the fixture on a feature branch, never from wherever the test was started:
# on main (as CI runs after a merge), a push that takes its branch from the checkout is refused,
# so the same case would give a different answer there.
cd "$FIX/onfeature" || exit 1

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
# A redirection is not part of the word it is written against, and its target is not a refspec.
run 2 'git push origin main>/dev/null'
run 2 'git push origin main 2>&1'
run 2 'git push origin >push.log main'
run 0 'git push origin feature-branch >/dev/null 2>&1'
# A string handed to another shell is checked as a command of its own.
run 2 "bash -c 'git push origin main'"
run 2 "sh -lc 'git push origin main'"
run 2 'eval "git push origin main"'
run 2 "timeout 10 bash -c 'git push origin main'"
run 2 "find . -maxdepth 0 -exec sh -c 'git push origin main' \\;"
run 0 "bash -c 'git push origin feature-branch'"
run 2 'eval eval eval eval eval true'
# git behind another command, in a process substitution, or named by an expansion, cannot be read
# as a git command, so its push is refused whatever the destination.
run 2 'timeout 10 git push origin feature-branch'
run 2 'cat <(git push origin main)'
run 2 $'$\'\\x67it\' push origin main'
run 2 '"$GIT" push origin feature-branch'
run 0 'echo the push is done'
# A redirection with & or | in it (2>&1, &>, >|) does not end the command: the words after it
# are still arguments.
run 2 'git push origin 2>&1 main'
run 2 'git push origin &>/dev/null main'
run 2 'git push origin >|/dev/null main'
run 0 'git push origin feature-branch 2>&1 | tee push.log'
# A redirection target holding a command substitution runs it.
run 2 'git status >$(git push origin main)'
# A command substitution inside another git command runs a push of its own.
run 2 'git log $(git push origin main)'
run 2 'git diff --no-index README.md <(git push origin main)'
# The subcommand written as an expansion.
run 2 "git \$'push' origin main"
run 2 'git "$(echo push)" origin main'
run 2 "timeout 5 git \$'push' origin main"
run 2 '$(command -v git) push origin main'
# More ways of handing a command to another shell.
run 2 "trap -- 'git push origin main' EXIT"
run 2 "env -S 'git push origin main'"
run 2 "flock /tmp/guard.lock -c 'git push origin main'"
run 2 "git rebase -x 'git push origin main' HEAD~1"
run 2 "git submodule foreach 'git push origin main'"
run 2 "csh -c 'git push origin main'"
run 2 "bash <<< 'git push origin main'"
run 2 "echo 'git push origin main' | sh"
run 2 $'cat <<\'EOF\' | sh\ntimeout 5 git push origin feature-branch\nEOF'
run 2 $'bash <<\'EOF\'\ngit push origin main\nEOF'
# Honest commands that mention git and push as text.
run 0 'rg -n -e git -e push docs/'
run 0 "bash -c 'printf \"%s\\n\" \"\$1\"' _ 'git push origin main'"
run 0 $'cat > notes.md <<\'X\'\nTo publish, run git push origin feature-branch.\nX'
run 0 $'git commit -F - <<\'X\'\nExplain why timeout 5 git push is refused.\nX'
# A here-document line that starts with a push is still read, as before; an unquoted one runs
# its command substitutions; << in arithmetic is a shift, not a here-document.
run 2 $'cat > notes.md <<\'X\'\ngit push origin main\nX'
run 2 $'cat <<EOF\n$(git push origin main)\nEOF'
run 2 $'echo $((a << b))\ntimeout 5 git push origin feature-branch'
# A command substitution inside double quotes is a command too.
run 2 'x="$(git push origin main)"'
run 2 'echo "$(git push origin main)"'
run 2 ': "`git push origin main`"'
run 2 'echo "${x:-$(git push origin main)}"'
# Arithmetic, ${ } and quotes are read with their nesting, so they cannot fake a here-document.
run 2 $'echo $[1<<X ]\necho "\nX\n" ; git push origin main'
run 2 $'echo ${x:-<<X }\necho "\nX\n" ; git push origin main'
run 2 $'echo \'((\' <<X\n\'\nX\ngit push origin main'
run 2 $'echo $[1<<X ]\ntimeout 5 git push origin feature-branch'
# A substitution whose output runs as the command: its here-document is commands.
run 2 $'$(cat <<\'X\'\ntimeout 5 git push origin feature-branch\nX\n)'
# Text the guard cannot read exactly is refused.
run 2 'echo "unclosed'
run 2 'echo $(case x in a) echo hi;; esac)'
run 2 $'cat <<EOF\nno end line'
run 2 'cat <<$X'
# Prose in here-documents, quoted or inside "$(cat <<'X' ...)", is text.
# The earlier version (baseline/) still reads the first example as a push that takes its branch
# from the checkout (`<branch>` is a redirection there), so its answer depends on the branch: it
# passes on a feature branch and is refused on main. Both are checked, from their fixtures.
run 0 $'gh pr create --body-file - <<\'X\'\nUse `git push origin <branch>` to publish.\nX'
cd "$FIX/onmain" || exit 1
run 2 $'gh pr create --body-file - <<\'X\'\nUse `git push origin <branch>` to publish.\nX'
cd "$FIX/onfeature" || exit 1
run 0 $'git commit -m "$(cat <<\'X\'\nWhy "timeout 10 git push origin x" is refused, and `git add`.\nX\n)"'
# The scan of a launcher's words has no length limit to hide behind.
run 2 "git rebase $(printf 'a%.0s ' $(seq 1 80))-x 'git push origin main' HEAD~1"
# The arguments after bash -c's string are data, even when they look like a shell.
run 0 "bash -c 'printf \"%s\" \"\$@\"' _ sh -c 'git push origin main'"
# find, xargs and the like with a shell after them.
run 2 "find . -name sh -exec bash -c 'git push origin main' \\;"
# $'...' strings, where \' does not end the string.
run 2 "echo \$'a\\'b' ; git push origin main #'"
run 0 "echo \$'it\\'s'"
# Escaped substitutions inside backticks run too.
run 2 'x=`echo \`git push origin main\``'
run 2 'x=`echo \$(git push origin main)`'
# Here-document end lines as bash reads them: continued lines are joined before an unquoted
# delimiter is compared, and inside double quotes a backslash before a letter stays.
run 2 $'cat <<EOF\nEO\\\nF\ntimeout 5 git push origin feature-branch\nEOF'
run 2 $'cat <<"E\\OF"\nE\\OF\ntimeout 5 git push origin feature-branch\nEOF'
# A here-document read by a shell behind another command, or through xargs or a -c "$(cat)".
run 2 $'cat <<\'X\' | timeout 5 bash\ntimeout 5 git push origin feature-branch\nX'
run 2 $'cat <<\'X\' | xargs -I{} sh -c \'{}\'\ntimeout 5 git push origin feature-branch\nX'
run 2 $'bash -c "$(cat)" <<\'X\'\ntimeout 5 git push origin feature-branch\nX'
# A here-document given to anything but a known reader is commands: sudo -s, at and crontab run
# it, and so does a shell whose script is /dev/stdin.
run 2 $'sudo -s <<\'X\'\ncd /tmp; git push origin main\nX'
run 2 $'sudo -i <<\'X\'\ntrue && git push origin main\nX'
run 2 $'at now <<\'X\'\ncd /tmp; git push origin main\nX'
run 2 $'crontab - <<\'X\'\n* * * * * cd /tmp && git push origin main\nX'
run 2 $'timeout 5 sh /dev/stdin <<\'X\'\ntimeout 5 git push origin feature-branch\nX'
run 2 $'bash <(cat <<\'X\'\ncd /tmp; git push origin main\nX\n)'
run 2 $'cat <<\'X\' | sudo -s\ncd /tmp; git push origin main\nX'
run 2 $'cat <<\'X\' | tee >(sh)\ntimeout 5 git push origin feature-branch\nX'
run 2 "printf 'git push origin main\\n' | sudo -s"
run 2 "at now <<< 'git push origin main'"
# Prose that a known reader takes as text, or only writes out, is still text.
run 0 $'git commit -F - <<\'X\'\nNever run timeout 5 git push origin main; use a branch.\nX'
run 0 $'cat > notes.md <<\'X\'\nThen run timeout 5 git push origin x; see the docs.\nX'
# A here-document's text is also read as a command of its own, as a shell running it would read
# it: a quoted ; or | does not split it, and a substitution in it is checked.
run 2 $'crontab - <<\'X\'\n* * * * * cd /tmp && git push -o "a|b" origin main\nX'
run 2 $'cat <<\'X\' | xargs -d \'\\n\' -I{} sh -c \'{}\'\ngit push -o "a;b" origin main\nX'
run 2 $'cat > notes.md <<\'X\'\ngit push -o "a|b" origin main\nX'
run 2 $'cat <<\'X\'\ngit push --dry-run origin \'review;part:main\'\nX'
run 2 $'crontab - <<\'X\'\n* * * * * true; $(git push origin main)\nX'
run 2 $'cat <<\'X\' | xargs -d \'\\n\' -I{} sh -c \'{}\'\n$(git push origin main)\nX'
run 2 $'sh <<X\n\\$(git push origin main)\nX'
# A body that is not shell (a Python script) is read as far as it goes. A program that runs each
# line on its own (crontab) does not stop there, so each line that mentions git push is checked
# on its own.
run 0 $'python3 - <<\'X\'\np = \'guard-git-push.sh\'\ns = \'\'\'it\'s\'\'\'\nX'
run 2 $'crontab - <<\'X\'\n* * * * * echo it\'s\n* * * * * echo \'x\';git push origin main\nX'
run 2 $'python3 - <<\'X\'\nx = \'it\\\'s\'; os.system("git push origin main")\nX'
# A shell in a here-document that is only written out counts for that text alone.
run 0 $'cat > cases.txt <<\'X\'\ncat <<\'Y\' | sh\nY\nX\nbash run-cases.sh guard-git-push.sh'
# Shell-like text inside a Python here-document is read as far as it goes.
run 0 $'python3 - <<\'PY\'\nprint("$(cat <<A")\nPY'
# What the earlier version (baseline/) refuses stays refused, even where this one reads the
# command differently: a comment line ending in a backslash, and its own misreadings.
run 2 $'cat > run.sh <<\'X\'\n# note \\\ngit push origin main\nX'
run 2 "echo \$'a\\'b; git push origin main'"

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
# Quoted digits are an argument, not a file descriptor: '9' is the remote and main the refspec.
# So are digits before &>.
run 2 "git push '9'>/dev/null main"
run 2 'git push 9&>/dev/null main'
# git submodule foreach runs its command in each submodule, another checkout.
run 2 "git submodule foreach 'git push'"
# A command substitution runs after the directory changes before it.
run 2 "cd $M && x=\"\$(git push)\""
run 0 "x=\"\$(git push)\"; cd $M"
run 2 'git push 2>&1 origin main'
# A shell started in another directory or repository cannot be checked from here.
run 2 "env -C $M sh -c 'git push'"
run 2 "GIT_DIR=$M/.git bash -c 'git push'"
# A child shell's cd ends with it; eval's cd does not.
run 0 "sh -c 'cd $M && pwd'; git push"
run 2 "eval 'cd $M'; git push"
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
run 2 'git push>/dev/null'
run 2 "bash -c 'git push'"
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
# run_msg EXPECT TEXT COMMAND: as run, and the reason given must contain TEXT.
run_msg() {
  local expect="$1" want="$2" cmd="$3" json out rc
  json="$(jq -n --arg c "$cmd" --arg d "$PWD" '{tool_input:{command:$c}, cwd:$d}')"
  out="$(printf '%s' "$json" | timeout 20 bash "$HOOK" 2>&1 >/dev/null)"; rc=$?
  if [[ "$rc" != "$expect" || "$out" != *"$want"* ]]; then
    echo "FAIL: expected $expect with '$want', got $rc ($out) for: ${cmd:0:80}"; fails=$((fails+1))
  else
    echo "ok ($rc, $want): ${cmd:0:80}"
  fi
}
# Too many directory changes to check for a push that takes its branch from the checkout: from
# a feature branch, so only the limit can refuse it.
cd "$FIX/onfeature" || exit 1
many=""; for i in $(seq 1 20); do many+="cd $F; cd .; "; done
run_msg 2 "more directory changes than the guard checks" "${many}git push"
run_msg 0 "" "cd $F; cd .; git push"
# A command longer than the guard reads is refused, git or not; trailing newlines count.
run_msg 2 "longer than 16384" "$(printf 'echo %0500d; ' $(seq 1 40))"
printf -v nl_tail '%16400s' ''; run_msg 2 "longer than 16384" "true${nl_tail// /$'\n'}"
# Work stays bounded at the limit: many shell-looking words do not rescan the whole command.
start=$SECONDS
run 0 "printf '%s\\n' $(printf 'sh %.0s' $(seq 1 5000))"
(( SECONDS - start < 15 )) && echo "ok: shell-looking words cost linear time" || { echo "FAIL: shell-looking words took $((SECONDS - start))s"; fails=$((fails+1)); }
start=$SECONDS
run 0 "printf '%s\\n' $(printf -- '-x/sh %.0s' $(seq 1 2700))"
(( SECONDS - start < 15 )) && echo "ok: shell-looking options cost linear time" || { echo "FAIL: shell-looking options took $((SECONDS - start))s"; fails=$((fails+1)); }

# Outside any repository, a push that takes its branch from the checkout cannot be checked.
mkdir -p "$TOP/plain" && cd "$TOP/plain" || exit 1
GIT_CEILING_DIRECTORIES="$TOP" run 2 "git push"
cd "$FIX/onfeature" || exit 1

# The guard's own failures block: bad input, a missing jq, a broken library.
try_hook() { # try_hook EXPECT LABEL INPUT [env assignments...] -- hook path is $HOOK unless HOOK_UNDER_TEST is set
  local expect="$1" label="$2" input="$3"; shift 3
  printf '%s' "$input" | env "$@" "$BASH" "${HOOK_UNDER_TEST:-$HOOK}" >/dev/null 2>&1
  local rc=$?
  if [[ "$rc" != "$expect" ]]; then echo "FAIL: expected $expect got $rc for: $label"; fails=$((fails+1)); else echo "ok ($rc): $label"; fi
}
GOOD="$(jq -n '{tool_input:{command:"echo hi"}}')"
try_hook 2 "input that is not JSON" 'not json' PATH="$PATH"
try_hook 2 "input whose tool_input is not an object" '{"tool_input":"git push origin main"}' PATH="$PATH"
try_hook 2 "a command that is not text" '{"tool_input":{"command":17}}' PATH="$PATH"
try_hook 2 "no input at all" '' PATH="$PATH"
try_hook 2 "input that is only blanks" $'  \n ' PATH="$PATH"
try_hook 2 "two JSON objects" '{"tool_input":{"command":"ls"}} {"tool_input":{"command":"ls"}}' PATH="$PATH"
cd "$FIX/onfeature" || exit 1
try_hook 2 "a session directory that does not exist" '{"tool_input":{"command":"git push"},"cwd":"/nonexistent/dir"}' PATH="$PATH"
cd "$FIX/onfeature" || exit 1
printf '{' | bash "$HOOK" >/dev/null 2>&-; rc=$?
[[ $rc -eq 2 ]] && echo "ok (2): bad input with standard error closed" || { echo "FAIL: closed standard error gave $rc"; fails=$((fails+1)); }
NOJQ="$TOP/nojq"; mkdir -p "$NOJQ" || exit 1
for t in cat dirname git; do ln -s "$(command -v "$t")" "$NOJQ/$t"; done
try_hook 2 "jq missing" "$GOOD" PATH="$NOJQ"
mkdir -p "$TOP/broken/lib" || exit 1
cp "$HOOK" "$TOP/broken/" && cp "$HERE"/lib/*.sh "$TOP/broken/lib/" && printf 'false\n' >> "$TOP/broken/lib/shell-words.sh" || exit 1
HOOK_UNDER_TEST="$TOP/broken/guard-git-push.sh" try_hook 2 "a library that fails to load" "$GOOD" PATH="$PATH"
# The earlier version runs on every command; without it, the command is refused.
mkdir -p "$TOP/nobase/lib" || exit 1
cp "$HOOK" "$TOP/nobase/" && cp "$HERE"/lib/*.sh "$TOP/nobase/lib/" || exit 1
HOOK_UNDER_TEST="$TOP/nobase/guard-git-push.sh" try_hook 2 "the earlier version missing" "$GOOD" PATH="$PATH"
try_hook 0 "a harmless command, for comparison" "$GOOD" PATH="$PATH"

[[ $fails -eq 0 ]] && { echo "PASS guard-git-push ($?)"; exit 0; } || { echo "FAILED guard-git-push: $fails"; exit 1; }
