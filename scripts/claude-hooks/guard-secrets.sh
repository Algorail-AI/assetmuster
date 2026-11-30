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
# The hook input, read once: exactly one JSON object. An x after each read keeps trailing
# newlines through $(...), and is only written when the read succeeded.
INPUT="$(cat && printf x)" && [[ "$INPUT" == *x ]] || block "cannot read the hook input."
INPUT="${INPUT%x}"
CMD="$(printf '%s' "$INPUT" |
  jq -rs 'if length == 1 and (.[0] | type) == "object" then .[0] else error("not one JSON object") end
    | if (.tool_input.command | type) == "string" then .tool_input.command + "x" else error("no command") end')" ||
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

# has_subst WORD: true when WORD, as written, holds a command substitution.
has_subst() { [[ "$1" == *'$('* || "$1" == *'`'* ]]; }

# check_command TEXT DEPTH [FEED]: check TEXT. Its command substitutions ($( ), backticks, <( ))
# and here-document bodies are checked first, each as a command of its own; then each segment,
# after any string it hands to another shell (bash -c '...', eval ...). FEED is as for sw_split:
# 1 says TEXT's output runs as commands, so its here-document bodies are commands too; "body",
# "file" or "text" says TEXT is a here-document body and who reads it.
check_command() {
  local text="$1" depth="$2" feed="${3:-0}" idx seg w a p argstr paths k j c cmd dq name o istext stdin_shell=false line
  local -a segs inert words raws inners substs sexec pathargs rawpaths lines
  (( depth <= MAX_DEPTH )) || block "commands are nested in shell strings too deeply to check; run them directly."
  sw_split "$text" "$feed"
  # Text the guard cannot read exactly is refused, unless it is a here-document body, which is
  # often not shell at all (a commit message with an apostrophe, a Python script). Prose is read as
  # far as it goes. A body that a program may run is read as far as it goes too: a shell running it
  # would stop where the reading stops (at an unclosed quote, say). A program that runs each line
  # on its own (crontab) would not, so each line that mentions git add or commit is also checked
  # on its own.
  if [[ -n "$SW_LEX_UNSURE" ]]; then
    case "$feed" in
      file | text) ;;
      body)
        dq=${text//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
        if [[ "$dq" =~ $STAGE_RE ]]; then
          sw_lines "$text"; lines=(${SW_LINES[@]+"${SW_LINES[@]}"})
          for line in ${lines[@]+"${lines[@]}"}; do
            dq=${line//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
            [[ "$dq" =~ $STAGE_RE ]] || continue
            check_command "$line" $((depth + 1))
          done
          sw_split "$text" "$feed"
        fi ;;
      *) block "the guard cannot read this command exactly ($SW_LEX_UNSURE); write it more simply, or put it in a script file." ;;
    esac
  fi
  segs=("${SW_SEGMENTS[@]}"); inert=("${SW_INERT[@]}")
  substs=(${SW_SUBST[@]+"${SW_SUBST[@]}"}); sexec=(${SW_SUBST_EXEC[@]+"${SW_SUBST_EXEC[@]}"})
  for k in "${!substs[@]}"; do check_command "${substs[k]}" $((depth + 1)) "${sexec[k]}"; done
  for idx in "${!segs[@]}"; do
    seg="${segs[idx]}"
    [[ -n "${seg//[[:space:]]/}" ]] || continue
    sw_tokenize "$seg"
    [[ ${#SW_WORDS[@]} -gt 0 ]] || continue
    raws=("${SW_WORDS[@]}")
    sw_inner; inners=(${SW_INNER[@]+"${SW_INNER[@]}"})
    # A shell in a here-document line that is only written out or taken as text does not run now;
    # the body is checked as a command of its own, where a written-out one (FEED "file") counts.
    if [[ "$SW_STDIN_SHELL" == true ]] && [[ -z "${inert[idx]}" || "$feed" == file ]]; then stdin_shell=true; fi
    words=()
    for w in "${raws[@]}"; do sw_bare "$w"; words+=("$SW_BARE"); done
    for k in "${!inners[@]}"; do check_command "${inners[k]}" $((depth + 1)); done

    if ! gcp_parse_segment "$seg"; then
      # Not read as a git command, but it may still run one: git behind another command
      # (timeout, xargs, find -exec) or named by an expansion. A search or print command's words
      # are text, and a here-document line that cannot run is prose.
      if [[ -z "${inert[idx]}" ]]; then
        k=0
        while (( k < ${#words[@]} )); do
          case "|$SW_LEADING_WORDS|" in *"|${words[$k]}|"*) k=$((k+1)); continue ;; esac
          break
        done
        cmd="${words[$k]:-}"
        if [[ "$READ_ONLY" != *"|${cmd##*/}|"* ]]; then
          GCPH_RAW=("${raws[@]}"); GCPH_BARE=("${words[@]}")
          gcp_hidden add commit &&
            block "this runs $GCPH_WHY through another command or an expansion, which the guard cannot check; run it directly."
        fi
      fi
      continue
    fi
    if [[ "$GCP_UNSURE" == true ]] && { gcp_has_word add || gcp_has_word commit; }; then
      block "a git option the guard does not know comes before the subcommand; cannot verify what is staged. Run it without that option."
    fi
    [[ "$GCP_SUB_RAW" == *'$'* || "$GCP_SUB_RAW" == *'`'* ]] &&
      block "the git subcommand is written as an expansion ($GCP_SUB_RAW), so the guard cannot tell what it stages; write it out."
    [[ "$GCP_SUBCOMMAND" == "add" || "$GCP_SUBCOMMAND" == "commit" ]] || continue

    # The files git reads: the pathspecs (arguments that are not options or option values; after
    # --, every word), and for git commit the files whose contents become the message (-F,
    # --file, -t, --template), which a push would publish. The message, author, trailer and
    # similar values are text, and are not matched, unless they hold a command substitution,
    # whose output (-m "$(cat key.pem)") becomes the text.
    pathargs=(); rawpaths=(); paths=false
    for ((k = 0; k < ${#GCP_ARGS[@]}; k++)); do
      a="${GCP_ARGS[k]}"
      if [[ "$paths" == false && "$a" == -* ]]; then
        [[ "$a" == -- ]] && { paths=true; continue; }
        # Paths read from a file (or standard input) cannot be checked. git accepts any
        # unambiguous abbreviation of a long option.
        name="${a%%=*}"
        if [[ "$name" == --?* && "--pathspec-from-file" == "$name"* ]]; then
          block "git $GCP_SUBCOMMAND --pathspec-from-file reads its paths from a file the guard cannot check; stage the files by name."
        fi
        if [[ "$GCP_SUBCOMMAND" == commit ]]; then
          case "$a" in
            --file | --template)
              ((k + 1 < ${#GCP_ARGS[@]})) && { pathargs+=("${GCP_ARGS[k+1]}"); rawpaths+=("${GCP_RAW_ARGS[k+1]}"); }
              k=$((k + 1)) ;;
            --*=*)
              # git takes any unambiguous abbreviation (--templ=FILE). A value is matched unless
              # the option can only be one whose value is text; one that may be --file or
              # --template is always matched.
              istext=false
              for o in --message --reuse-message --reedit-message --author --date --trailer --fixup --squash --cleanup; do
                [[ "$o" == "$name"* ]] && istext=true
              done
              [[ "--file" == "$name"* || "--template" == "$name"* ]] && istext=false
              if [[ "$istext" == false ]] || has_subst "${GCP_RAW_ARGS[k]}"; then
                pathargs+=("${a#*=}"); rawpaths+=("${GCP_RAW_ARGS[k]#*=}")
              fi ;;
            --message | --reuse-message | --reedit-message | --author | --date | --trailer | --fixup | \
            --squash | --cleanup)
              if ((k + 1 < ${#GCP_ARGS[@]})) && has_subst "${GCP_RAW_ARGS[k+1]}"; then
                pathargs+=("${GCP_ARGS[k+1]}"); rawpaths+=("${GCP_RAW_ARGS[k+1]}")
              fi
              k=$((k + 1)) ;;
            --*) ;;
            -*)
              # A short-option cluster, read from the left: m F C c t take the rest of the word,
              # or the next word when they end it; S and u take only an attached value.
              for ((j = 1; j < ${#a}; j++)); do
                c="${a:j:1}"
                case "$c" in
                  m | F | C | c | t)
                    if ((j + 1 < ${#a})); then w="${a:j+1}"
                    elif ((k + 1 < ${#GCP_ARGS[@]})); then k=$((k + 1)); w="${GCP_ARGS[k]}"
                    else w=""; fi
                    if [[ ( "$c" == F || "$c" == t ) && -n "$w" ]] || has_subst "$w"; then pathargs+=("$w"); rawpaths+=("$w"); fi
                    break ;;
                  S | u) break ;;
                esac
              done ;;
          esac
        fi
        continue
      fi
      pathargs+=("$a"); rawpaths+=("${GCP_RAW_ARGS[k]}")
    done

    # The guard never expands a wildcard (that could walk the whole filesystem), so it cannot see
    # what `git add sec*` would stage: a wildcard pathspec in an add is refused instead.
    if [[ "$GCP_SUBCOMMAND" == "add" ]]; then
      for a in ${pathargs[@]+"${pathargs[@]}"}; do
        [[ "$a" == *[\*\?\[]* ]] && block "git add with a wildcard ($a); the guard cannot check what it matches. Stage the files by name."
      done
    fi

    # Fail closed on ANSI-C / locale quoted paths in `git add` ($'\x2eenv'). The raw segment is
    # checked: the parser has removed the quotes from the arguments.
    if [[ "$GCP_SUBCOMMAND" == "add" && "$seg" == *"\$'"* ]]; then
      block "git add uses an ANSI-C/locale-quoted path; cannot verify it isn't a secret. Stage the file explicitly by name."
    fi

    # The intentionally committed variants (.env.example, .sample, .template, .dist) are left out
    # when the whole file name, as written, is one of them; .env.example.backup is still matched,
    # and so is the directory a variant is in (secrets/.env.example).
    argstr=""
    for k in "${!pathargs[@]}"; do
      case "${rawpaths[k]##*/}" in
        .env.example | .env.sample | .env.template | .env.dist)
          [[ "${pathargs[k]}" == */* ]] && argstr+=" ${pathargs[k]%/*}/"
          continue ;;
      esac
      argstr+=" ${pathargs[k]}"
    done
    # A file a redirection names may be read too (git commit -F - < key.pem).
    for a in ${GCP_REDIR[@]+"${GCP_REDIR[@]}"}; do argstr+=" $a"; done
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
    dq=${text//\\$'\n'/}; dq=${dq//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
    [[ "$dq" =~ $STAGE_RE ]] &&
      block "a shell reads its commands from its input here, and the command mentions git add or commit; the guard cannot check it. Run it directly."
  fi
  return 0
}

check_command "$CMD" 0

# The guard as it was before this rewrite (baseline/, a frozen copy) checks the command too, and
# a command either one refuses is refused: this guard never lets through what the old one stopped.
# It is given the same input. If it fails, the command is refused.
rc=0
out="$(printf '%s' "$INPUT" | bash "$HERE/baseline/guard-secrets.sh" 2>&1 >/dev/null)" || rc=$?
case "$rc" in
  0) ;;
  2) block "the earlier version of this guard refuses it: ${out#BLOCKED (secrets): }" ;;
  *) block "the earlier version of this guard failed (exit $rc), so the command was not checked." ;;
esac

# NOTE: residual gaps (working-tree inspection needed, not command-string):
# bulk `git add .` / `-A`, variable indirection (f=.env; git add $f), and git aliases.
# .gitignore is the backstop for those.
exit 0
