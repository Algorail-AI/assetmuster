#!/usr/bin/env bash
# PreToolUse(Bash) guard: block pushes to main/master and dangerous push forms.
# Exit 0 = allow, exit 2 = block (reason on stderr). Fails CLOSED on anything
# it can't statically prove safe.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

# Read the hook input once; survive malformed input (fail open on parse: there's nothing to guard
# if there's no command). The command runs in the session's directory, given as .cwd.
INPUT="$(cat 2>/dev/null || true)"
CMD="$(jq -r 'try (.tool_input.command | strings) catch empty' <<<"$INPUT" 2>/dev/null || true)"
[[ -n "$CMD" ]] || exit 0
BASE="$(jq -r 'try (.cwd | strings) catch empty' <<<"$INPUT" 2>/dev/null || true)"
[[ -n "$BASE" && -d "$BASE" ]] || BASE="$PWD"

block() { echo "BLOCKED (repo-integrity): $1" >&2; exit 2; }

is_protected_ref() {
  local r="$1"
  r="${r#+}"                      # drop leading + (force refspec)
  r="${r#refs/heads/}"            # drop refs/heads/ prefix
  [[ "$r" == "main" || "$r" == "master" ]]
}

# Every directory the command might run git in. A push that takes its branch from the checkout
# (a bare `git push`, or a HEAD or @ refspec) is judged in each of them, because the guard does
# not model shell scope: `(cd a; ...); git push` returns to the starting directory, `cd a && git
# push` does not. DIRS starts with the session's directory; every cd or pushd adds its target,
# resolved both from the start and from the previous target. A directory change the guard cannot
# follow (a variable, `cd -`, popd, an exported GIT_DIR) sets UNSURE_DIR.
DIRS=("$BASE")
UNSURE_DIR=""
EXPORTED=()   # --git-dir=X / --work-tree=X set by `export GIT_DIR=...` earlier in the command
chain="$BASE"
resolve() { # resolve DIR FROM: an absolute path for DIR, given relative to FROM
  local d="$1"
  [[ "$d" == "~" ]] && d="$HOME"
  [[ "$d" == "~/"* ]] && d="$HOME/${d#\~/}"
  [[ "$d" == /* ]] || d="$2/$d"
  printf '%s' "$d"
}
literal() { [[ -n "$1" && "$1" != *'$'* && "$1" != *'`'* && "$1" != "-" ]]; }

sw_split "$CMD"
for seg in "${SW_SEGMENTS[@]}"; do
  [[ -n "${seg//[[:space:]]/}" ]] || continue
  sw_tokenize "$seg"
  [[ ${#SW_WORDS[@]} -gt 0 ]] || continue
  words=()
  for w in "${SW_WORDS[@]}"; do sw_bare "$w"; words+=("$SW_BARE"); done
  # The command word: past grouping, control and wrapper words.
  k=0
  while (( k < ${#words[@]} )); do
    case "|$SW_LEADING_WORDS|" in *"|${words[$k]}|"*) k=$((k+1)); continue ;; esac
    [[ -z "${words[$k]}" ]] && { k=$((k+1)); continue; }
    break
  done
  (( k < ${#words[@]} )) || continue
  cmd="${words[$k]}"
  case "$cmd" in
    cd|pushd)
      # cd's own flags (-P, -L, -e, -@) come before the directory.
      j=$((k+1)); while (( j < ${#words[@]} )) && [[ "${words[$j]}" == -[PLe@] ]]; do j=$((j+1)); done
      d="${words[$j]:-}"
      if literal "$d"; then
        DIRS+=("$(resolve "$d" "$BASE")")
        chain="$(resolve "$d" "$chain")"
        DIRS+=("$chain")
      else
        UNSURE_DIR="a '$cmd' the guard cannot follow"
      fi
      continue ;;
    popd) UNSURE_DIR="a popd"; continue ;;
    export|declare|typeset|readonly|local)
      for w in "${words[@]:k+1}"; do
        case "$w" in
          GIT_DIR=*|GIT_WORK_TREE=*)
            v="${w#*=}"
            literal "$v" || { UNSURE_DIR="an exported ${w%%=*} the guard cannot follow"; continue; }
            [[ "$w" == GIT_DIR=* ]] && EXPORTED+=("--git-dir=$v") || EXPORTED+=("--work-tree=$v") ;;
        esac
      done
      continue ;;
  esac

  gcp_parse_segment "$seg" || continue
  if [[ "$GCP_UNSURE" == true ]] && gcp_has_word push; then
    block "a git option the guard does not know comes before the subcommand; cannot verify this push. Run it without that option."
  fi
  [[ "$GCP_SUBCOMMAND" == "push" ]] || continue

  # Fail closed on shell expansion anywhere in the push args, as written.
  for a in ${GCP_RAW_ARGS[@]+"${GCP_RAW_ARGS[@]}"}; do
    if [[ "$a" == *'$'* || "$a" == *'`'* ]]; then
      block "push target contains an unresolved shell expansion; cannot verify it isn't main."
    fi
  done

  # Walk positionals: the FIRST non-flag positional is the remote (a name OR a
  # URL, which may itself contain ':'), consumed BEFORE any refspec inspection.
  # Every later positional is an explicit destination.
  saw_refspec=false
  remote_seen=false
  from_checkout=false   # the destination is the checked-out branch's name
  for a in ${GCP_ARGS[@]+"${GCP_ARGS[@]}"}; do
    case "$a" in
      --force|-f)     block "bare --force is not allowed; use --force-with-lease on a feature branch." ;;
      --mirror|--all|--branches) block "--mirror/--all/--branches can push protected branches; not allowed." ;;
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
      # HEAD or @ alone pushes the checked-out branch to the branch of the same name.
      case "${a#+}" in HEAD|@) from_checkout=true ;; esac
    fi
  done

  # A bare `git push`, or a HEAD/@ refspec, pushes whatever branch is checked out where git runs:
  # read it in every directory the command might use, and block if any is main or cannot be read.
  if [[ "$saw_refspec" == false || "$from_checkout" == true ]]; then
    [[ -n "$UNSURE_DIR" ]] &&
      block "a push that takes its branch from the checkout follows $UNSURE_DIR; name an explicit destination (git push origin <branch>)."
    for a in ${GCP_GLOBAL[@]+"${GCP_GLOBAL[@]}"}; do
      [[ "$a" == *'$'* || "$a" == *'`'* ]] &&
        block "the push's repository is chosen by an unresolved shell expansion; cannot verify it isn't main."
    done
    # An exported GIT_DIR may not reach this push (it may sit in a finished subshell or an untaken
    # branch), so each directory is checked both with and without it. With more than one, which of
    # them is in force cannot be told: refused.
    [[ ${#EXPORTED[@]} -le 1 ]] ||
      block "a push that takes its branch from the checkout follows several GIT_DIR or GIT_WORK_TREE settings; name an explicit destination (git push origin <branch>)."
    variants=(without)
    [[ ${#EXPORTED[@]} -gt 0 ]] && variants+=(with)
    for variant in "${variants[@]}"; do
    globals=()
    [[ "$variant" == with ]] && globals=("${EXPORTED[@]}")
    globals+=(${GCP_GLOBAL[@]+"${GCP_GLOBAL[@]}"})
    for d in "${DIRS[@]}"; do
      # Passed on in order after the start directory, so git resolves relative values exactly as
      # the command would; only a -C directory gets the shell's ~ expansion.
      where=(-C "$d")
      for a in ${globals[@]+"${globals[@]}"}; do
        case "$a" in
          -C) ;;
          --git-dir=*|--work-tree=*) where+=("$a") ;;
          *) where+=(-C "$(resolve "$a" .)") ;;
        esac
      done
      if ! cur="$(git "${where[@]}" rev-parse --abbrev-ref HEAD 2>/dev/null)"; then
        # Outside any repository the push fails on its own; anywhere the command chose explicitly,
        # not knowing the branch is a block.
        [[ "$d" == "$BASE" && ${#globals[@]} -eq 0 ]] && continue
        block "cannot tell which branch this push would use in $d; name an explicit destination (git push origin <branch>)."
      fi
      [[ "$cur" == "main" || "$cur" == "master" ]] &&
        block "this push would push $cur (checked out in $d); switch to a feature branch or name an explicit destination."
    done
    done
  fi
done

exit 0
