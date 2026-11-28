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

# A bare push uses the branch checked out where git runs, which may not be here: an earlier
# `cd DIR` segment, or git's -C/--git-dir/--work-tree, can point it at another worktree.
# CD_DIR follows literal cd segments; CD_UNKNOWN marks one the guard cannot follow.
CD_DIR=""; CD_UNKNOWN=false
expand_home() { local d="$1"; [[ "$d" == "~" ]] && d=$HOME; [[ "$d" == "~/"* ]] && d="$HOME/${d#\~/}"; printf '%s' "$d"; }
while IFS= read -r seg; do
  [[ -n "${seg// }" ]] || continue
  read -r -a words <<<"$seg"   # no glob expansion of the command's words
  first="${words[0]#(}"
  if [[ "$first" == cd ]]; then
    d="$(gcp_strip_quotes "${words[1]:-}")"
    if [[ -z "$d" || "$d" == "-" || "$d" == *'$'* || "$d" == *'`'* || ${#words[@]} -gt 2 ]]; then
      CD_UNKNOWN=true
    else
      d="$(expand_home "$d")"
      if [[ "$d" == /* ]]; then CD_DIR="$d"; else CD_DIR="${CD_DIR:-.}/$d"; fi
    fi
    continue
  fi
  gcp_parse_segment "$seg" || continue
  [[ "$GCP_SUBCOMMAND" == "push" ]] || continue

  # Fail closed on shell expansion anywhere in the push args.
  for a in "${GCP_ARGS[@]}"; do
    if [[ "$a" == *'$'* || "$a" == *'`'* ]]; then
      block "push target contains an unresolved shell expansion; cannot verify it isn't main."
    fi
  done

  # Walk positionals: the FIRST non-flag positional is the remote (a name OR a
  # URL, which may itself contain ':'), consumed BEFORE any refspec inspection.
  # Every later positional is an explicit destination.
  saw_refspec=false
  remote_seen=false
  for a in "${GCP_ARGS[@]}"; do
    case "$a" in
      --force|-f)     block "bare --force is not allowed; use --force-with-lease on a feature branch." ;;
      --mirror|--all) block "--mirror/--all can push protected branches; not allowed." ;;
      -*)             continue ;;
    esac
    if [[ "$remote_seen" == false ]]; then
      remote_seen=true            # first positional = the remote (origin, a URL, ...)
      continue
    fi
    saw_refspec=true
    if [[ "$a" == *:* ]]; then
      # <src>:<dst> refspec: the destination is what matters.
      is_protected_ref "${a##*:}" && block "push to main/master is not allowed."
    else
      is_protected_ref "$a" && block "push to main/master is not allowed."
    fi
  done

  # Bare `git push` (no explicit destination) while on main → would push main. The branch is
  # read in the repository the push would use; if that cannot be told, the push is blocked.
  if [[ "$saw_refspec" == false ]]; then
    where=()
    [[ -n "$CD_DIR" ]] && where=(-C "$CD_DIR")
    for a in ${GCP_GLOBAL[@]+"${GCP_GLOBAL[@]}"}; do
      [[ "$a" == *'$'* || "$a" == *'`'* ]] &&
        block "the push's repository is chosen by an unresolved shell expansion; cannot verify it isn't main."
      where+=("$(expand_home "$a")")
    done
    [[ "$CD_UNKNOWN" == true ]] &&
      block "a bare 'git push' after a cd the guard cannot follow; name an explicit destination."
    if [[ ${#where[@]} -gt 0 ]]; then
      cur="$(git "${where[@]}" rev-parse --abbrev-ref HEAD 2>/dev/null)" ||
        block "cannot tell which branch a bare 'git push' would use in ${where[*]}; name an explicit destination."
    else
      cur="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "")"
    fi
    [[ "$cur" == "main" || "$cur" == "master" ]] &&
      block "bare 'git push' while on $cur would push the protected branch; switch to a feature branch or name an explicit destination."
  fi
done < <(gcp_split_segments "$CMD")

exit 0
