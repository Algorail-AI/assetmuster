#!/usr/bin/env bash
# PreToolUse(Bash) guard: block staging/committing secret files.
# Exit 0 = allow, exit 2 = block. Fails CLOSED on quoted/expanded paths, and on its own failures.
set -euo pipefail

# The message is best-effort (stderr may be closed); the exit status is what blocks.
block() { echo "BLOCKED (secrets): $1" >&2 || true; exit 2; }
# Claude Code runs the command anyway when a hook exits with any status but 0 or 2, so an
# unexpected failure here is turned into a block. A hook that runs out of time, or cannot start,
# is blocked by "onFailure": "block" in .claude/settings.json.
trap 'rc=$?; ((rc == 0 || rc == 2)) || { echo "BLOCKED (secrets): the guard itself failed (exit $rc), so the command was not checked." >&2 || true; exit 2; }' EXIT

((BASH_VERSINFO[0] >= 4)) || block "the guards need bash 4 or later (this is bash $BASH_VERSION); install a newer bash and put it first in PATH."
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

command -v jq >/dev/null || block "jq is not installed, so the guard cannot read the command."
# The hook input, read once; an x after it keeps trailing newlines through $(...).
INPUT="$(cat; printf x)"; INPUT="${INPUT%x}"
[[ -n "$INPUT" ]] || block "the hook got no input."
CMD="$(printf '%s' "$INPUT" |
  jq -r 'if (.tool_input.command | type) == "string" then .tool_input.command + "x" else error("no command") end')" ||
  block "cannot read the command from the hook input."
CMD="${CMD%x}"
[[ -n "$CMD" ]] || exit 0

# A long command is refused rather than checked slowly: splitting costs more than its length.
MAX_COMMAND=16384
(( ${#CMD} <= MAX_COMMAND )) ||
  block "the command is longer than $MAX_COMMAND characters, more than the guard checks; split it into shorter commands, or put long text in a file."
MAX_DEPTH=3   # shell strings inside shell strings: bash -c "sh -c '...'"
# Commands that only print or search their arguments: a plain word git there is text.
READ_ONLY='|grep|egrep|fgrep|rg|ag|ack|echo|printf|'
W='[^[:alnum:]_]'
STAGE_RE="(^|$W)git($W|$W.*$W)(add|commit)($W|\$)"

# Matched in bash itself (no grep, no temporary file), so a failure cannot pass for "no match",
# against the lowercased arguments: git's :(icase) pathspec magic and --icase-pathspecs stage
# .ENV as .env. The left boundary includes ) and :, which end pathspec magic (':(literal).env').
PATTERNS=(
  '(^|[[:space:]]|/|\(|\)|:)\.env([[:space:]]|$|\.|/|\)|;|,|"|'\'')'
  '\.pem([[:space:]]|$|\)|;|,|"|'\'')'
  '\.key([[:space:]]|$|\)|;|,|"|'\'')'
  'credentials\.json'
  '(^|[[:space:]]|/|\(|\)|:)secret'
  '(^|[[:space:]]|/|\(|\)|:)\.npmrc([[:space:]]|$)'
  'id_rsa'
)

# check_command TEXT DEPTH: check each segment of TEXT. A string a segment hands to another shell
# (bash -c '...', eval ...) is checked first, as a command of its own.
check_command() {
  local text="$1" depth="$2" idx seg w a p argstr paths mode k cmd dq stdin_shell=false
  local -a segs inert words raws inners
  (( depth <= MAX_DEPTH )) || block "commands are nested in shell strings too deeply to check; run them directly."
  sw_split "$text"; segs=("${SW_SEGMENTS[@]}"); inert=("${SW_INERT[@]}")
  for idx in "${!segs[@]}"; do
    seg="${segs[idx]}"
    [[ -n "${seg//[[:space:]]/}" ]] || continue
    sw_tokenize "$seg"
    [[ ${#SW_WORDS[@]} -gt 0 ]] || continue
    raws=("${SW_WORDS[@]}")
    sw_inner; inners=(${SW_INNER[@]+"${SW_INNER[@]}"})
    [[ "$SW_STDIN_SHELL" == true ]] && stdin_shell=true
    words=()
    for w in "${raws[@]}"; do sw_bare "$w"; words+=("$SW_BARE"); done
    for k in "${!inners[@]}"; do check_command "${inners[k]}" $((depth + 1)); done

    if ! gcp_parse_segment "$seg"; then
      # Not read as a git command, but it may still run one: git behind another command
      # (timeout, xargs, find -exec), in a process substitution, or named by an expansion.
      # A here-document line that cannot run is prose, and is not judged so.
      if [[ -z "${inert[idx]}" ]]; then
        k=0
        while (( k < ${#words[@]} )); do
          case "|$SW_LEADING_WORDS|" in *"|${words[$k]}|"*) k=$((k+1)); continue ;; esac
          break
        done
        cmd="${words[$k]:-}"
        mode=full; [[ "$READ_ONLY" == *"|${cmd##*/}|"* ]] && mode=subst
        GCPH_RAW=("${raws[@]}"); GCPH_BARE=("${words[@]}")
        gcp_hidden "$mode" add commit &&
          block "this runs $GCPH_WHY through another command or an expansion, which the guard cannot check; run it directly."
      fi
      continue
    fi
    if [[ "$GCP_UNSURE" == true ]] && { gcp_has_word add || gcp_has_word commit; }; then
      block "a git option the guard does not know comes before the subcommand; cannot verify what is staged. Run it without that option."
    fi
    [[ "$GCP_SUB_RAW" == *'$'* || "$GCP_SUB_RAW" == *'`'* ]] &&
      block "the git subcommand is written as an expansion ($GCP_SUB_RAW), so the guard cannot tell what it stages; write it out."
    # A command substitution in a git command's arguments runs a command of its own.
    if [[ -z "${inert[idx]}" ]]; then
      GCPH_RAW=(${GCP_RAW_ARGS[@]+"${GCP_RAW_ARGS[@]}"}); GCPH_BARE=()
      for w in ${GCP_RAW_ARGS[@]+"${GCP_RAW_ARGS[@]}"}; do sw_bare "$w"; GCPH_BARE+=("$SW_BARE"); done
      gcp_hidden subst add commit &&
        block "this runs $GCPH_WHY inside another git command, which the guard cannot check; run it directly."
    fi
    [[ "$GCP_SUBCOMMAND" == "add" || "$GCP_SUBCOMMAND" == "commit" ]] || continue

    # Paths read from a file (or from standard input) cannot be checked.
    for a in ${GCP_ARGS[@]+"${GCP_ARGS[@]}"}; do
      [[ "$a" == --pathspec-from-file* ]] &&
        block "git $GCP_SUBCOMMAND --pathspec-from-file reads its paths from a file the guard cannot check; stage the files by name."
    done

    # The guard never expands a wildcard (that could walk the whole filesystem), so it cannot see
    # what `git add sec*` would stage: a wildcard pathspec in an add is refused instead.
    if [[ "$GCP_SUBCOMMAND" == "add" ]]; then
      paths=false   # after --, every word is a path, even one starting with -
      for a in ${GCP_ARGS[@]+"${GCP_ARGS[@]}"}; do
        if [[ "$paths" == false ]]; then
          [[ "$a" == -- ]] && { paths=true; continue; }
          [[ "$a" == -* ]] && continue
        fi
        [[ "$a" == *[\*\?\[]* ]] && block "git add with a wildcard ($a); the guard cannot check what it matches. Stage the files by name."
      done
    fi

    # Fail closed on ANSI-C / locale quoted paths in `git add` ($'\x2eenv'). The raw segment is
    # checked: the parser has removed the quotes from the arguments.
    if [[ "$GCP_SUBCOMMAND" == "add" && "$seg" == *"\$'"* ]]; then
      block "git add uses an ANSI-C/locale-quoted path; cannot verify it isn't a secret. Stage the file explicitly by name."
    fi

    # The intentionally committed variants (.env.example, .sample, .template, .dist) are left out
    # when the whole file name is one of them; .env.example.backup is still matched.
    argstr=""
    for a in ${GCP_ARGS[@]+"${GCP_ARGS[@]}"}; do
      case "${a##*/}" in .env.example | .env.sample | .env.template | .env.dist) continue ;; esac
      argstr+=" $a"
    done
    argstr="${argstr# }"; argstr="${argstr,,}"

    for p in "${PATTERNS[@]}"; do
      if [[ "$argstr" =~ $p ]]; then
        block "command appears to stage/commit a secret file (matched /$p/). Add it to .gitignore; never commit secrets."
      fi
    done
  done
  # A shell that reads its commands from its input (echo '...' | sh) runs text the guard cannot
  # separate from data: with git and add or commit anywhere in the command, refused.
  if [[ "$stdin_shell" == true ]]; then
    dq=${text//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
    [[ "$dq" =~ $STAGE_RE ]] &&
      block "a shell reads its commands from its input here, and the command mentions git add or commit; the guard cannot check it. Run it directly."
  fi
  return 0
}

check_command "$CMD" 0

# NOTE: residual gaps (working-tree inspection needed, not command-string):
# bulk `git add .` / `-A`, variable indirection (f=.env; git add $f), and git aliases.
# .gitignore is the backstop for those.
exit 0
