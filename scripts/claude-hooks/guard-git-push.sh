#!/usr/bin/env bash
# PreToolUse(Bash) guard: block pushes to main/master and dangerous push forms.
# Exit 0 = allow, exit 2 = block (reason on stderr). Fails CLOSED on anything
# it can't statically prove safe.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

# Read the tool command from stdin JSON; survive malformed input (fail open on
# parse — there's nothing to guard if there's no command).
CMD="$(jq -r 'try (.tool_input.command | strings) catch empty' 2>/dev/null || true)"
[[ -n "$CMD" ]] || exit 0

block() { echo "BLOCKED (repo-integrity): $1" >&2; exit 2; }

is_protected_ref() {
  local r="$1"
  r="${r#+}"                      # drop leading + (force refspec)
  r="${r#refs/heads/}"            # drop refs/heads/ prefix
  [[ "$r" == "main" || "$r" == "master" ]]
}

while IFS= read -r seg; do
  [[ -n "${seg// }" ]] || continue
  gcp_parse_segment "$seg" || continue
  [[ "$GCP_SUBCOMMAND" == "push" ]] || continue

  # Fail closed on shell expansion anywhere in the push args.
  for a in "${GCP_ARGS[@]}"; do
    if [[ "$a" == *'$'* || "$a" == *'`'* ]]; then
      block "push target contains an unresolved shell expansion; cannot verify it isn't main."
    fi
  done

  on_main_branch=false
  cur="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
  [[ "$cur" == "main" || "$cur" == "master" ]] && on_main_branch=true

  # Walk positionals: the FIRST non-flag positional is the remote; any positional
  # after it is an explicit destination refspec (so it's not a "bare push").
  saw_refspec=false
  remote_seen=false
  for a in "${GCP_ARGS[@]}"; do
    case "$a" in
      --force|-f)     block "bare --force is not allowed; use --force-with-lease on a feature branch." ;;
      --mirror|--all) block "--mirror/--all can push protected branches; not allowed." ;;
      -*)             continue ;;
    esac
    if [[ "$a" == *:* ]]; then
      # <src>:<dst> refspec — the destination is what matters.
      saw_refspec=true
      is_protected_ref "${a##*:}" && block "push to main/master is not allowed."
    elif [[ "$remote_seen" == false ]]; then
      remote_seen=true            # first positional = the remote (origin, a URL, …)
    else
      # an explicit branch/refspec destination, e.g. `git push origin <branch>`
      saw_refspec=true
      is_protected_ref "$a" && block "push to main/master is not allowed."
    fi
  done

  # Bare `git push` (no explicit destination) while on main → would push main.
  if [[ "$saw_refspec" == false && "$on_main_branch" == true ]]; then
    block "bare 'git push' while on $cur would push the protected branch; switch to a feature branch or name an explicit destination."
  fi
done < <(gcp_split_segments "$CMD")

exit 0
