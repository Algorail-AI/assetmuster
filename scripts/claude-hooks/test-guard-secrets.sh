#!/usr/bin/env bash
# Adversarial tests for guard-secrets.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOOK="$HERE/guard-secrets.sh"
fails=0
run() {
  local expect="$1" cmd="$2"
  local json; json="$(jq -n --arg c "$cmd" '{tool_input:{command:$c}}')"
  printf '%s' "$json" | bash "$HOOK" >/dev/null 2>&1
  local rc=$?
  if [[ "$rc" != "$expect" ]]; then echo "FAIL: expected $expect got $rc for: $cmd"; fails=$((fails+1));
  else echo "ok ($rc): $cmd"; fi
}

run 2 "git add .env"
run 2 "git add config/.env.production"
run 2 "git add server.pem"
run 2 "git add credentials.json"
run 2 "git commit -m wip secret.txt"
run 2 "git add id_rsa"
run 2 $'git add $\'\\x2eenv\''
run 0 "git add some-env.d.ts"
run 0 "git add src/index.ts"
run 0 "git add .env.example"
run 0 "git commit -m 'normal message'"
# An option the parser does not know may take a value that hides the subcommand: blocked.
run 2 "git --config-env user.name=HOME add .env"
run 2 "git --no-such-option value add .env"
# Quoted and grouped spellings reach the same check.
run 2 "( git add \".env\" )"
run 2 "sudo git add .env"
run 2 "git add 'my dir/.env'"
# The guard expands no wildcard, so it cannot see what one matches: a wildcard add is refused.
run 2 "git add sec*"
run 2 "git add '*.ts'"
run 2 "git add src/file?.ts"
run 0 "git commit -m 'fix *bold* text'"
# A separator inside quotes does not hide the add.
run 2 "git add 'a;b' .env"
# After --, a word starting with - is a path, so its wildcard is checked too.
run 2 "git add -- -key*"
run 0 "git add -- -notes.txt"
# An apostrophe in a comment is not a quote: the next line is still checked.
run 2 $'# don\'t worry\ngit add .env'
run 2 $'(true)# don\'t worry\ngit add .env'
# An escaped blank and a `{` do not start a word, so a # after them is not a comment.
run 2 'echo a\ #b; git add .env'
run 2 'echo {#}; git add .env'
# A real comment still hides nothing that follows it on the next line, and is not a path.
run 0 $'# git add .env\ngit add src/index.ts'
# A redirection is not part of the word it is written against.
run 2 'git add .env>/dev/null'
run 2 'git add .env 2>&1'
run 0 'git add src/index.ts >/dev/null 2>&1'
# A string handed to another shell is checked as a command of its own.
run 2 "bash -c 'git add .env'"
run 2 'eval git add .env'
run 0 "bash -c 'git add src/index.ts'"
# git behind another command, or named by an expansion, cannot be read as a git command.
run 2 'timeout 5 git add src/index.ts'
run 2 'xargs git commit -m wip'
run 2 '"$GIT" add src/index.ts'
# The safe variants, matched without grep or sed.
run 0 'git add config/.env.example docs/.env.sample'
run 2 'git add config/.env.example .env'
# A command longer than the guard reads is refused.
run 2 "$(printf 'echo %0500d; ' $(seq 1 40))"
# Redirections with & in them do not end the command.
run 2 'git add 2>&1 .env'
run 2 'git add &>/dev/null .env'
# Pathspec magic and case: git stages .env for each of these.
run 2 "git add -f ':(literal).env'"
run 2 "git add -f ':(icase).ENV'"
run 2 'git --icase-pathspecs add -f .ENV'
# Only the whole safe name is exempt.
run 2 'git add config/.env.example.backup'
# Paths read from a file or standard input cannot be checked.
run 2 "git add --pathspec-from-file=- <<< '.env'"
run 2 'git commit --pathspec-from-file=paths.txt -m wip'
# The subcommand written as an expansion, and other shells.
run 2 "git \$'add' .env"
run 2 'git log $(git add .env)'
run 2 "echo 'git add .env' | sh"
run 2 "trap -- 'git add .env' EXIT"
# A command substitution inside double quotes is a command too.
run 2 'echo "$(git add .env)"'
# Abbreviated long options, and a name changed only by characters the parser trims.
run 2 "git add --pathspec-fr=- <<< '.env'"
run 2 'git add --pathspec-from=list.txt'
run 2 "git add '.env.example)'"
# A commit message, author or trailer is text, not a path; a path after them is still checked.
# The earlier guard, kept as a backstop (baseline/), still refuses message text that names a
# secret file in lowercase.
run 0 'git commit -m "Store the collector key in AWS Secrets Manager"'
run 2 'git commit -am "Explain the .env handling"'
run 0 'git commit --author="Secret Agent <agent@example.com>" -m wip'
run 0 'git commit -mSecrets'
run 2 'git commit -m wip .env'
run 2 'git commit -am wip -- config/.env.production'
# A file whose contents become the commit message is read, and a push would publish it.
run 2 'git commit -F .env'
run 2 'git commit --file=.env'
run 2 'git commit --template .env'
run 2 'git commit -t .env'
run 2 'git commit -aF ~/.ssh/id_rsa'
run 0 'git commit -F docs/commit-message.txt'
# An attached signing key does not hide the path after it.
run 2 'git commit -Sabc .env'
# $'...' strings, and escaped substitutions inside backticks.
run 2 "echo \$'a\\'b' ; git add .env #'"
run 2 'x=`echo \`git add .env\``'
# Honest commands that mention git add as text.
run 0 'rg -n -e git -e add docs/'
run 0 "bash -c 'printf \"%s\\n\" \"\$1\"' _ 'git add .env'"
run 0 $'git commit -F - <<\'X\'\nExplain git add and git commit.\nX'
# A here-document given to anything but a known reader is commands.
run 2 $'sudo -s <<\'X\'\ncd /tmp; git add .env\nX'
run 2 $'at now <<\'X\'\ncd /tmp; git add .env\nX'
run 2 $'crontab - <<\'X\'\n* * * * * cd /tmp && git add .env\nX'
run 2 $'timeout 5 sh /dev/stdin <<\'X\'\ntimeout 5 git add src/index.ts\nX'
# git takes any unambiguous abbreviation of --file and --template.
run 2 'git commit --dry-run --templat=fixture.pem'
run 2 'git commit --fil=.env'
run 0 'git commit --mess="Store the key in AWS Secrets Manager" --reuse-mes=HEAD'
# A file fed in, a file a substitution reads into the message, and the directory a committed
# variant is in.
run 2 'git commit --dry-run -F - < fixture.pem'
run 2 'git commit -F /dev/stdin < .env'
run 2 'git commit --dry-run -m "$(cat fixture.pem)"'
run 2 'git commit --mess="$(cat .env)"'
run 2 'git commit -m "`cat .env`"'
run 2 'git commit -am "$(< key.pem)"'
run 2 'git add --dry-run -- secrets/.env.example'
run 0 'git commit -m "$(cat notes.md)"'
run 2 'git commit -F - <<< "Rotate the secret weekly"'   # the earlier guard refuses it
run 2 'git commit -m "$(cat ".env")"'   # the earlier guard catches the quoted name
# A here-document's text is also read as a command of its own: a quoted ; or | does not split
# it, a substitution in it is checked, and a crontab line is checked on its own.
run 2 $'crontab - <<\'X\'\n* * * * * cd /tmp && git add -f "a|b" .env\nX'
run 2 $'cat <<\'X\'\ngit add --dry-run -- \'review;part.pem\'\nX'
run 2 $'crontab - <<\'X\'\n* * * * * true; $(git add .env)\nX'
run 2 $'crontab - <<\'X\'\n* * * * * echo it\'s\n* * * * * echo \'x\';git add .env\nX'

# The guard's own failures block: bad input, a missing jq, no usable temporary directory.
try_hook() { # try_hook EXPECT LABEL INPUT [env assignments...]
  local expect="$1" label="$2" input="$3"; shift 3
  printf '%s' "$input" | env "$@" "$BASH" "$HOOK" >/dev/null 2>&1
  local rc=$?
  if [[ "$rc" != "$expect" ]]; then echo "FAIL: expected $expect got $rc for: $label"; fails=$((fails+1)); else echo "ok ($rc): $label"; fi
}
ENV_ADD="$(jq -n '{tool_input:{command:"git add .env"}}')"
try_hook 2 "input that is not JSON" 'not json' PATH="$PATH"
try_hook 2 "a command that is not text" '{"tool_input":{"command":17}}' PATH="$PATH"
try_hook 2 "no input at all" '' PATH="$PATH"
try_hook 2 "input that is only blanks" $'  \n ' PATH="$PATH"
printf '{' | bash "$HOOK" >/dev/null 2>&-; rc=$?
[[ $rc -eq 2 ]] && echo "ok (2): bad input with standard error closed" || { echo "FAIL: closed standard error gave $rc"; fails=$((fails+1)); }
TOP="$(mktemp -d)" || { echo "test-guard-secrets: cannot create a temporary directory" >&2; exit 1; }
[[ -n "$TOP" && -d "$TOP" && "$TOP" != / ]] || exit 1 # never carry on with an empty or root path
trap 'rm -rf "$TOP"' EXIT
mkdir -p "$TOP/nojq" || exit 1
for t in cat dirname; do ln -s "$(command -v "$t")" "$TOP/nojq/$t"; done
try_hook 2 "jq missing" "$(jq -n '{tool_input:{command:"echo hi"}}')" PATH="$TOP/nojq"
try_hook 2 "no temporary directory, git add .env" "$ENV_ADD" PATH="$PATH" TMPDIR=/nonexistent
# The earlier version (baseline/) runs on every command; without it, the command is refused.
mkdir -p "$TOP/nobase/lib" || exit 1
cp "$HOOK" "$TOP/nobase/" && cp "$HERE"/lib/*.sh "$TOP/nobase/lib/" || exit 1
printf '%s' "$(jq -n '{tool_input:{command:"echo hi"}}')" | "$BASH" "$TOP/nobase/guard-secrets.sh" >/dev/null 2>&1; rc=$?
[[ $rc -eq 2 ]] && echo "ok (2): the earlier version missing" || { echo "FAIL: the earlier version missing gave $rc"; fails=$((fails+1)); }

[[ $fails -eq 0 ]] && { echo "PASS guard-secrets"; exit 0; } || { echo "FAILED guard-secrets: $fails"; exit 1; }
