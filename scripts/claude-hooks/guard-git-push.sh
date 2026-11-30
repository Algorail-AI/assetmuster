#!/usr/bin/env bash
# PreToolUse(Bash) guard: block pushes to main/master and dangerous push forms.
# Exit 0 = allow, exit 2 = block (reason on stderr). Fails CLOSED on anything it can't statically
# prove safe, and on its own failures.
set -euo pipefail

# The message is best-effort (stderr may be closed); the exit status is what blocks.
block() { echo "BLOCKED (repo-integrity): $1" >&2 || true; exit 2; }
# Claude Code runs the command anyway when a hook exits with any status but 0 or 2, so an
# unexpected failure here (a missing file, an unset variable) is turned into a block. A hook that
# runs out of time, or cannot start, is blocked by "onFailure": "block" in .claude/settings.json.
trap 'rc=$?; ((rc == 0 || rc == 2)) || { echo "BLOCKED (repo-integrity): the guard itself failed (exit $rc), so the command was not checked." >&2 || true; exit 2; }' EXIT

((BASH_VERSINFO[0] >= 4)) || block "the guards need bash 4 or later (this is bash $BASH_VERSION); install a newer bash and put it first in PATH."
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

command -v jq >/dev/null || block "jq is not installed, so the guard cannot read the command."
# The hook input, read once: exactly one JSON object. An x after each read keeps trailing
# newlines through $(...), and is only written when the read succeeded. The command runs in the
# session's directory, given as .cwd.
INPUT="$(cat && printf x)" && [[ "$INPUT" == *x ]] || block "cannot read the hook input."
INPUT="${INPUT%x}"
ONE='if length == 1 and (.[0] | type) == "object" then .[0] else error("not one JSON object") end'
CMD="$(printf '%s' "$INPUT" |
  jq -rs "$ONE"' | if (.tool_input.command | type) == "string" then .tool_input.command + "x" else error("no command") end')" ||
  block "cannot read the command from the hook input."
CMD="${CMD%x}"
[[ -n "$CMD" ]] || exit 0
BASE="$(printf '%s' "$INPUT" | jq -rs "$ONE"' | .cwd | if type == "string" then . else "" end')" ||
  block "cannot read the hook input."
UNSURE_DIR=""
if [[ -z "$BASE" ]]; then
  BASE="$PWD"
elif [[ ! -d "$BASE" ]]; then
  UNSURE_DIR="a session directory that does not exist ($BASE)"; BASE="$PWD"
fi

# A long command is refused rather than checked slowly: splitting costs more than its length.
MAX_COMMAND=16384
(( ${#CMD} <= MAX_COMMAND )) ||
  block "the command is longer than $MAX_COMMAND characters, more than the guard checks; split it into shorter commands, or put long text in a file."
MAX_DEPTH=3   # shell strings inside shell strings: bash -c "sh -c '...'"
MAX_DIRS=32   # directories a push that takes its branch from the checkout is checked in
# Commands that only print or search their arguments: a plain word git there is text.
READ_ONLY='|grep|egrep|fgrep|rg|ag|ack|echo|printf|'
W='[^[:alnum:]_]'
PUSH_RE="(^|$W)git($W|$W.*$W)push($W|\$)"

is_protected_ref() {
  local r="$1"
  r="${r#+}"                      # drop leading + (force refspec)
  r="${r#refs/heads/}"            # drop refs/heads/ prefix
  [[ "$r" == "main" || "$r" == "master" ]]
}

# Every directory the command might run git in. A push that takes its branch from the checkout
# (a bare `git push`, or a HEAD or @ refspec) is judged in each of them, because the guard does
# not model the scope of a subshell: `(cd a; ...); git push` returns to the starting directory,
# `cd a && git push` does not. A child process (bash -c '...') is modelled: its directory changes
# end with it. DIRS starts with the session's directory; every cd or pushd adds its target,
# resolved both from the start and from the previous target. A directory change the guard cannot
# follow (a variable, `cd -`, popd, an exported GIT_DIR) sets UNSURE_DIR.
DIRS=("$BASE")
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

# check_command TEXT DEPTH [FEED]: check TEXT. Its command substitutions ($( ), backticks, <( ))
# and here-document bodies are checked first, each as a command of its own run by a child shell;
# then each segment, after any string it hands to another shell (bash -c '...', eval ...). FEED
# is as for sw_split: 1 says TEXT's output runs as commands, so its here-document bodies are
# commands too; "body", "file" or "text" says TEXT is a here-document body and who reads it.
check_command() {
  local text="$1" depth="$2" feed="${3:-0}" idx seg w k j d cmd a saw_refspec remote_seen from_checkout
  local cur variant ctx dq stdin_shell=false sc su line
  local -a segs inert words raws inners kinds variants globals where sd se substs sexec sseg byseg lines
  (( depth <= MAX_DEPTH )) || block "commands are nested in shell strings too deeply to check; run them directly."
  sw_split "$text" "$feed"
  # Text the guard cannot read exactly is refused, unless it is a here-document body, which is
  # often not shell at all (a commit message with an apostrophe, a Python script). Prose is read as
  # far as it goes. A body that a program may run is read as far as it goes too: a shell running it
  # would stop where the reading stops (at an unclosed quote, say). A program that runs each line
  # on its own (crontab) would not, so each line that mentions git push is also checked on its own.
  if [[ -n "$SW_LEX_UNSURE" ]]; then
    case "$feed" in
      file | text) ;;
      body)
        dq=${text//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
        if [[ "$dq" =~ $PUSH_RE ]]; then
          sw_lines "$text"; lines=(${SW_LINES[@]+"${SW_LINES[@]}"})
          for line in ${lines[@]+"${lines[@]}"}; do
            dq=${line//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
            [[ "$dq" =~ $PUSH_RE ]] || continue
            sd=("${DIRS[@]}"); se=(${EXPORTED[@]+"${EXPORTED[@]}"}); sc="$chain"; su="$UNSURE_DIR"
            check_command "$line" $((depth + 1))
            DIRS=("${sd[@]}"); EXPORTED=(${se[@]+"${se[@]}"}); chain="$sc"; UNSURE_DIR="$su"
          done
          sw_split "$text" "$feed"
        fi ;;
      *) block "the guard cannot read this command exactly ($SW_LEX_UNSURE); write it more simply, or put it in a script file." ;;
    esac
  fi
  segs=("${SW_SEGMENTS[@]}"); inert=("${SW_INERT[@]}")
  substs=(${SW_SUBST[@]+"${SW_SUBST[@]}"}); sexec=(${SW_SUBST_EXEC[@]+"${SW_SUBST_EXEC[@]}"})
  sseg=(${SW_SUBST_SEG[@]+"${SW_SUBST_SEG[@]}"})
  # Each substitution and here-document body, listed under the segment it runs before (one past
  # the last segment: after them all), so the walk below costs no more than the text's length.
  byseg=()
  for k in "${!substs[@]}"; do
    j=${sseg[k]}; (( j <= ${#segs[@]} )) || j=${#segs[@]}
    byseg[j]+=" $k"
  done
  for ((idx = 0; idx <= ${#segs[@]}; idx++)); do
    # The command substitutions of this segment run first, before its command: after the
    # directory changes of the segments before it. Each runs in a child shell, so its own
    # directory changes end with it.
    for k in ${byseg[idx]:-}; do
      sd=("${DIRS[@]}"); se=(${EXPORTED[@]+"${EXPORTED[@]}"}); sc="$chain"; su="$UNSURE_DIR"
      check_command "${substs[k]}" $((depth + 1)) "${sexec[k]}"
      DIRS=("${sd[@]}"); EXPORTED=(${se[@]+"${se[@]}"}); chain="$sc"; UNSURE_DIR="$su"
    done
    (( idx < ${#segs[@]} )) || break
    seg="${segs[idx]}"
    [[ -n "${seg//[[:space:]]/}" ]] || continue
    sw_tokenize "$seg"
    [[ ${#SW_WORDS[@]} -gt 0 ]] || continue
    raws=("${SW_WORDS[@]}")
    sw_inner
    inners=(${SW_INNER[@]+"${SW_INNER[@]}"}); kinds=(${SW_INNER_KIND[@]+"${SW_INNER_KIND[@]}"})
    # A shell in a here-document line that is only written out or taken as text does not run now;
    # the body is checked as a command of its own, where a written-out one (FEED "file") counts.
    if [[ "$SW_STDIN_SHELL" == true ]] && [[ -z "${inert[idx]}" || "$feed" == file ]]; then stdin_shell=true; fi
    words=()
    for w in "${raws[@]}"; do sw_bare "$w"; words+=("$SW_BARE"); done

    # Commands this segment hands to another shell. One started in another directory or
    # repository (env -C, sudo -D, GIT_DIR=..., git -C) cannot be checked against this one.
    ctx=false
    for w in "${words[@]}"; do
      case "$w" in -C | -C?* | --chdir | --chdir=* | -D | --git-dir | --git-dir=* | --work-tree | --work-tree=* | GIT_DIR=* | GIT_WORK_TREE=*) ctx=true; break ;; esac
    done
    for k in "${!inners[@]}"; do
      if [[ "${kinds[k]}" == child || "${kinds[k]}" == elsewhere ]]; then
        # A child's directory changes end with it. git submodule foreach runs its child in each
        # submodule, another checkout.
        sd=("${DIRS[@]}"); se=(${EXPORTED[@]+"${EXPORTED[@]}"}); sc="$chain"; su="$UNSURE_DIR"
        [[ "$ctx" == true || "${kinds[k]}" == elsewhere ]] && UNSURE_DIR="a shell started in another directory or repository"
        check_command "${inners[k]}" $((depth + 1))
        DIRS=("${sd[@]}"); EXPORTED=(${se[@]+"${se[@]}"}); chain="$sc"; UNSURE_DIR="$su"
      else
        [[ "$ctx" == true ]] && UNSURE_DIR="commands run with another directory or repository"
        check_command "${inners[k]}" $((depth + 1))
      fi
    done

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
              a="${w#*=}"
              literal "$a" || { UNSURE_DIR="an exported ${w%%=*} the guard cannot follow"; continue; }
              if [[ "$w" == GIT_DIR=* ]]; then EXPORTED+=("--git-dir=$a"); else EXPORTED+=("--work-tree=$a"); fi ;;
          esac
        done
        continue ;;
    esac

    if ! gcp_parse_segment "$seg"; then
      # Not read as a git command, but it may still run one: git behind another command
      # (timeout, xargs, find -exec) or named by an expansion ($'\x67it', "$GIT"). A search or
      # print command's words are text, and a here-document line that cannot run is prose.
      if [[ -z "${inert[idx]}" && "$READ_ONLY" != *"|${cmd##*/}|"* ]]; then
        GCPH_RAW=("${raws[@]}"); GCPH_BARE=("${words[@]}")
        gcp_hidden push &&
          block "this runs $GCPH_WHY through another command or an expansion, which the guard cannot check; run git push directly."
      fi
      continue
    fi
    if [[ "$GCP_UNSURE" == true ]] && gcp_has_word push; then
      block "a git option the guard does not know comes before the subcommand; cannot verify this push. Run it without that option."
    fi
    [[ "$GCP_SUB_RAW" == *'$'* || "$GCP_SUB_RAW" == *'`'* ]] &&
      block "the git subcommand is written as an expansion ($GCP_SUB_RAW), so the guard cannot tell whether it pushes; write it out."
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
      [[ ${#DIRS[@]} -le $MAX_DIRS ]] ||
        block "a push that takes its branch from the checkout follows more directory changes than the guard checks; name an explicit destination (git push origin <branch>)."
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
          # Passed on in order after the start directory, so git resolves relative values exactly
          # as the command would; only a -C directory gets the shell's ~ expansion.
          where=(-C "$d")
          for a in ${globals[@]+"${globals[@]}"}; do
            case "$a" in
              -C) ;;
              --git-dir=*|--work-tree=*) where+=("$a") ;;
              *) where+=(-C "$(resolve "$a" .)") ;;
            esac
          done
          # Not knowing the branch is a block, in the session's directory too.
          cur="$(git "${where[@]}" rev-parse --abbrev-ref HEAD 2>/dev/null)" ||
            block "cannot tell which branch this push would use in $d; name an explicit destination (git push origin <branch>)."
          [[ "$cur" == "main" || "$cur" == "master" ]] &&
            block "this push would push $cur (checked out in $d); switch to a feature branch or name an explicit destination."
        done
      done
    fi
  done
  # A shell that reads its commands from its input (echo '...' | sh, cat <<EOF | bash) runs text
  # the guard cannot separate from data: with git and push anywhere in the command, refused.
  if [[ "$stdin_shell" == true ]]; then
    dq=${text//\\$'\n'/}; dq=${dq//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
    [[ "$dq" =~ $PUSH_RE ]] &&
      block "a shell reads its commands from its input here, and the command mentions git push; the guard cannot check it. Run git push directly."
  fi
  return 0
}

check_command "$CMD" 0

# The guard as it was before this rewrite (baseline/, a frozen copy) checks the command too, and
# a command either one refuses is refused: this guard never lets through what the old one stopped.
# It is given the same input, in the same directory. If it fails, the command is refused.
rc=0
out="$(printf '%s' "$INPUT" | bash "$HERE/baseline/guard-git-push.sh" 2>&1 >/dev/null)" || rc=$?
case "$rc" in
  0) ;;
  2) block "the earlier version of this guard refuses it: ${out#BLOCKED (repo-integrity): }" ;;
  *) block "the earlier version of this guard failed (exit $rc), so the command was not checked." ;;
esac
exit 0
