#!/usr/bin/env bash
# PreToolUse(Bash) guard: block staging/committing secret files.
# Exit 0 = allow, exit 2 = block. Fails CLOSED on quoted/expanded paths, and on its own failures.
set -euo pipefail

block() { echo "BLOCKED (secrets): $1" >&2; exit 2; }
# Claude Code runs the command anyway when a hook exits with any status but 0 or 2, so an
# unexpected failure here is turned into a block. A hook that runs out of time, or cannot start,
# is blocked by "onFailure": "block" in .claude/settings.json.
trap 'rc=$?; ((rc == 0 || rc == 2)) || { echo "BLOCKED (secrets): the guard itself failed (exit $rc), so the command was not checked." >&2; exit 2; }' EXIT

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

command -v jq >/dev/null || block "jq is not installed, so the guard cannot read the command."
CMD="$(jq -r '.tool_input.command | strings')" || block "cannot read the hook input."
[[ -n "$CMD" ]] || exit 0

# A long command is refused rather than checked slowly: splitting costs more than its length.
MAX_COMMAND=16384
(( ${#CMD} <= MAX_COMMAND )) ||
  block "the command is longer than $MAX_COMMAND characters, more than the guard checks; split it into shorter commands, or put long text in a file."
MAX_DEPTH=3   # shell strings inside shell strings: bash -c "sh -c '...'"

# Word-boundary anchored so we don't false-positive on e.g. some-env.d.ts. Matched in bash itself
# (no grep, no temporary file), so a failure cannot pass for "no match".
PATTERNS=(
  '(^|[[:space:]]|/|\()\.env([[:space:]]|$|\.|/|\)|;|,|"|'\'')'
  '\.pem([[:space:]]|$|\)|;|,|"|'\'')'
  '\.key([[:space:]]|$|\)|;|,|"|'\'')'
  'credentials\.json'
  '(^|[[:space:]]|/|\()secret'
  '(^|[[:space:]]|/|\()\.npmrc([[:space:]]|$)'
  'id_rsa'
)
# The intentionally committed variants .env.example, .sample, .template and .dist, when the name
# ends there.
SAFE_ENV='^(.*)\.env\.(example|sample|template|dist)([^[:alnum:]_].*)?$'

# check_command TEXT DEPTH: check each segment of TEXT. A string a segment hands to another shell
# (bash -c '...', eval ...) is checked first, as a command of its own.
check_command() {
  local text="$1" depth="$2" seg w a p argstr paths gitlike inner
  local -a segs words inners
  (( depth <= MAX_DEPTH )) || block "commands are nested in shell strings too deeply to check; run them directly."
  sw_split "$text"; segs=("${SW_SEGMENTS[@]}")
  for seg in "${segs[@]}"; do
    [[ -n "${seg//[[:space:]]/}" ]] || continue
    sw_tokenize "$seg"
    sw_inner; inners=(${SW_INNER[@]+"${SW_INNER[@]}"})
    words=()
    for w in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do sw_bare "$w"; words+=("$SW_BARE"); done
    for inner in ${inners[@]+"${inners[@]}"}; do check_command "$inner" $((depth + 1)); done

    if ! gcp_parse_segment "$seg"; then
      # Not read as a git command, but it may still run one: git behind another command
      # (timeout, xargs, find -exec), in a process substitution, or named by an expansion.
      # git or an expansion followed by the word add or commit is refused.
      gitlike=false
      for w in ${words[@]+"${words[@]}"}; do
        [[ "$gitlike" == true && ( "$w" == add || "$w" == commit ) ]] &&
          block "this runs git $w through another command or an expansion, which the guard cannot check; run git $w directly."
        case "$w" in git | */git | *'$'* | *'`'*) gitlike=true ;; esac
      done
      continue
    fi
    if [[ "$GCP_UNSURE" == true ]] && { gcp_has_word add || gcp_has_word commit; }; then
      block "a git option the guard does not know comes before the subcommand; cannot verify what is staged. Run it without that option."
    fi
    [[ "$GCP_SUBCOMMAND" == "add" || "$GCP_SUBCOMMAND" == "commit" ]] || continue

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

    # Neutralize the intentionally committed safe variants before matching, so `.env.example`
    # doesn't trip the `.env` pattern while `.env` and `.env.production` still do.
    argstr="${GCP_ARGS[*]:-}"
    while [[ "$argstr" =~ $SAFE_ENV ]]; do argstr="${BASH_REMATCH[1]}__SAFE_ENV__${BASH_REMATCH[3]}"; done

    for p in "${PATTERNS[@]}"; do
      if [[ "$argstr" =~ $p ]]; then
        block "command appears to stage/commit a secret file (matched /$p/). Add it to .gitignore; never commit secrets."
      fi
    done
  done
  return 0
}

check_command "$CMD" 0

# NOTE: residual gaps (working-tree inspection needed, not command-string):
# bulk `git add .` / `-A`, variable indirection (f=.env; git add $f),
# `git commit --pathspec-from-file=<f>`, and git aliases. .gitignore is the backstop for those.
exit 0
