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

[[ $fails -eq 0 ]] && { echo "PASS guard-secrets"; exit 0; } || { echo "FAILED guard-secrets: $fails"; exit 1; }
