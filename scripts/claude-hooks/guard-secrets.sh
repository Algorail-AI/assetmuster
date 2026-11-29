#!/usr/bin/env bash
# PreToolUse(Bash) guard: block staging/committing secret files.
# Exit 0 = allow, exit 2 = block. Fails CLOSED on quoted/expanded paths.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/git-command-parse.sh
source "$HERE/lib/git-command-parse.sh"

CMD="$(jq -r 'try (.tool_input.command | strings) catch empty' 2>/dev/null || true)"
[[ -n "$CMD" ]] || exit 0

block() { echo "BLOCKED (secrets): $1" >&2; exit 2; }

# Word-boundary anchored so we don't false-positive on e.g. some-env.d.ts.
PATTERNS=(
  '(^|[[:space:]]|/|\()\.env([[:space:]]|$|\.|/|\)|;|,|"|'\'')'
  '\.pem([[:space:]]|$|\)|;|,|"|'\'')'
  '\.key([[:space:]]|$|\)|;|,|"|'\'')'
  'credentials\.json'
  '(^|[[:space:]]|/|\()secret'
  '(^|[[:space:]]|/|\()\.npmrc([[:space:]]|$)'
  'id_rsa'
)

sw_split "$CMD"
for seg in "${SW_SEGMENTS[@]}"; do
  [[ -n "${seg//[[:space:]]/}" ]] || continue
  gcp_parse_segment "$seg" || continue
  if [[ "$GCP_UNSURE" == true ]] && { gcp_has_word add || gcp_has_word commit; }; then
    block "a git option the guard does not know comes before the subcommand; cannot verify what is staged. Run it without that option."
  fi
  [[ "$GCP_SUBCOMMAND" == "add" || "$GCP_SUBCOMMAND" == "commit" ]] || continue

  argstr="${GCP_ARGS[*]:-}"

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

  # Neutralize the intentionally-committed safe variants before matching, so
  # `.env.example`/`.sample`/`.template`/`.dist` don't trip the `.env` pattern
  # while real files like `.env` and `.env.production` still do.
  argstr="$(printf '%s' "$argstr" | sed -E 's/\.env\.(example|sample|template|dist)\b/__SAFE_ENV__/g')"

  # Fail closed on ANSI-C / locale quoted paths in `git add` ($'\x2eenv').
  # Check the RAW segment ($seg) — the parser strips quotes from $argstr.
  if [[ "$GCP_SUBCOMMAND" == "add" ]] && grep -qE "\\\$'" <<<"$seg"; then
    block "git add uses an ANSI-C/locale-quoted path; cannot verify it isn't a secret. Stage the file explicitly by name."
  fi

  for p in "${PATTERNS[@]}"; do
    if grep -qE "$p" <<<"$argstr"; then
      block "command appears to stage/commit a secret file (matched /$p/). Add it to .gitignore; never commit secrets."
    fi
  done
done

# NOTE: residual gaps (working-tree inspection needed, not command-string):
# bulk `git add .` / `-A`, variable indirection (f=.env; git add $f),
# `git commit --pathspec-from-file=<f>`. .gitignore is the backstop for those.
exit 0
