#!/usr/bin/env bash
# Shared git-command parser for the guard hooks.
#
# Recognizes a real `git <subcommand>` invocation inside a command string even
# when it's reached via wrapper prefixes (`env A=B`, `command`, `sudo`), shell
# grouping (`( git push )`, `{ git push; }`, `if git push; then`), git global
# options (`git -C . push`, `git -c k=v push`), or quote-split words (`g''it`).
# Words are split by lib/shell-words.sh: quotes respected, nothing expanded.
#
# Usage:
#   source "$(dirname "$0")/lib/git-command-parse.sh"
#   gcp_parse_segment "<one shell segment>"
#   # -> sets GCP_SUBCOMMAND (string, lowercased), GCP_ARGS (array: the words after
#   #    the subcommand, without a closing ) } or backtick of shell grouping),
#   #    GCP_RAW_ARGS (the same words exactly as written, so a guard can see `$(`
#   #    and backticks and refuse them),
#   #    GCP_GLOBAL (array, values as written: what chooses the repository, in order: -C DIR,
#   #    --git-dir=X and --work-tree=X, including GIT_DIR= and GIT_WORK_TREE=
#   #    prefixes and env -C/--chdir), GCP_WORDS (every word of the segment), and
#   #    GCP_UNSURE (true when a git option was not recognised, so the subcommand
#   #    may have been misread; a guard should then fail closed if the words it
#   #    cares about appear anywhere in GCP_WORDS).
#
# This is a *cooperative* parser: it makes the common honest invocations
# parseable so the guard can inspect them. It is not a sandbox. Anything it
# cannot statically resolve (shell expansion in a sensitive position) should be
# treated as fail-closed by the calling guard.

GCP_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/shell-words.sh
source "$GCP_LIB_DIR/shell-words.sh"

# gcp_has_word WORD: true when WORD is one of the last parsed segment's words.
gcp_has_word() {
  local w
  for w in ${GCP_WORDS[@]+"${GCP_WORDS[@]}"}; do
    SW_BARE=""; sw_bare "$w"
    [[ "$SW_BARE" == "$1" ]] && return 0
  done
  return 1
}

# gcp_hidden MODE SUBCOMMAND...: true when the words in GCPH_RAW (as written) and GCPH_BARE (bare,
# from sw_bare) run git in a way the parser cannot read, with one of the SUBCOMMANDs: a word
# naming git or holding an expansion, followed later in the segment by the subcommand, or git
# followed directly by an expansion (git $'push'). In MODE "subst" only a command substitution
# ($(...), a backtick, <(...)) counts as the start: in a git command's own arguments, or a search
# tool's, a plain word git is text. Sets GCPH_WHY to what was found.
gcp_hidden() {
  local mode="$1"; shift
  local n=${#GCPH_RAW[@]} j r b s armed=false start
  for ((j = 0; j < n; j++)); do
    r="${GCPH_RAW[j]}"; b="${GCPH_BARE[j]}"
    if [[ "$armed" == true ]]; then
      for s in "$@"; do [[ "$b" == "$s" ]] && { GCPH_WHY="git $s"; return 0; }; done
    fi
    start=false
    if [[ "$mode" == subst ]]; then
      [[ "$r" == *'$('* || "$r" == *'`'* || "$r" == '('* ]] && start=true
    else
      [[ "$b" == git || "$b" == */git || "$r" == *'$'* || "$r" == *'`'* ]] && start=true
    fi
    [[ "$start" == true ]] || continue
    armed=true
    if [[ "$b" == git || "$b" == */git ]] && ((j + 1 < n)) && [[ "${GCPH_RAW[j+1]}" == *'$'* || "${GCPH_RAW[j+1]}" == *'`'* ]]; then
      GCPH_WHY="git with a subcommand written as an expansion"; return 0
    fi
  done
  return 1
}

# Parse a single shell segment. Sets GCP_SUBCOMMAND (and GCP_SUB_RAW, as written), GCP_ARGS,
# GCP_GLOBAL, GCP_WORDS, GCP_UNSURE.
gcp_parse_segment() {
  local seg="$1"
  GCP_SUBCOMMAND=""
  GCP_SUB_RAW=""
  GCP_ARGS=()
  GCP_RAW_ARGS=()
  GCP_GLOBAL=()
  GCP_WORDS=()
  GCP_UNSURE=false

  # Cheap test first: a segment without g, i and t in that order cannot name git.
  [[ "$seg" == *g*i*t* ]] || return 1
  sw_tokenize "$seg"
  GCP_WORDS=(${SW_WORDS[@]+"${SW_WORDS[@]}"})
  # tokens: the bare words, for recognising wrappers, git, options and the subcommand. raw: the
  # words as written, for every value a guard judges, so an expansion stays visible.
  local -a tokens=() raw=()
  local t
  for t in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do
    sw_bare "$t"
    tokens+=("$SW_BARE")
    while [[ "$t" == *')' || "$t" == *'}' ]]; do t="${t%?}"; done
    raw+=("$t")
  done

  local i=0 n=${#tokens[@]}

  # Skip leading grouping and control words, env-var assignments and wrapper words. GIT_DIR and
  # GIT_WORK_TREE choose the repository, as --git-dir and --work-tree do.
  while (( i < n )); do
    t="${tokens[$i]}"
    case "|$SW_LEADING_WORDS|" in *"|$t|"*) i=$((i+1)); continue ;; esac
    case "$t" in
      '') i=$((i+1)); continue ;;
      GIT_DIR=*) GCP_GLOBAL+=("--git-dir=${raw[$i]#*GIT_DIR=}"); i=$((i+1)); continue ;;
      GIT_WORK_TREE=*) GCP_GLOBAL+=("--work-tree=${raw[$i]#*GIT_WORK_TREE=}"); i=$((i+1)); continue ;;
      [A-Za-z_]*=*) i=$((i+1)); continue ;;      # FOO=bar prefix
      sudo|doas) i=$((i+1))
        # sudo's own options; those that take a value consume the next word.
        while (( i < n )) && [[ "${tokens[$i]}" == -* ]]; do
          case "${tokens[$i]}" in -u|-g|-h|-p|-C|-D|-r|-t|-U|-T) i=$((i+2)) ;; *) i=$((i+1)) ;; esac
        done
        continue ;;
      env) i=$((i+1))
        while (( i < n )) && [[ "${tokens[$i]}" == -* ]]; do
          case "${tokens[$i]}" in
            -C|--chdir) GCP_GLOBAL+=(-C "${raw[$((i+1))]:-}"); i=$((i+2)) ;;
            --chdir=*) GCP_GLOBAL+=(-C "${raw[$i]#--chdir=}"); i=$((i+1)) ;;
            -u|--unset|-S|--split-string) i=$((i+2)) ;;
            *) i=$((i+1)) ;;
          esac
        done
        continue ;;
      *) break ;;
    esac
  done

  (( i < n )) || return 1

  # Expect a git launcher (possibly a path ending in /git).
  case "${tokens[$i]}" in
    git|*/git) ;;
    *) return 1 ;;
  esac
  i=$((i+1))

  # Git's global options. Those that take a separate value consume it. An option the parser does
  # not know may take one too, so the next word could be its value rather than the subcommand:
  # GCP_UNSURE tells the guard so.
  while (( i < n )); do
    case "${tokens[$i]}" in
      -C) GCP_GLOBAL+=(-C "${raw[$((i+1))]:-}"); i=$((i+2)); continue ;;
      -c|--config-env|--attr-source|--namespace|--exec-path) i=$((i+2)); continue ;;
      --git-dir|--work-tree) GCP_GLOBAL+=("${tokens[$i]}=${raw[$((i+1))]:-}"); i=$((i+2)); continue ;;
      --git-dir=*|--work-tree=*) GCP_GLOBAL+=("${raw[$i]}"); i=$((i+1)); continue ;;
      --config-env=*|--attr-source=*|--namespace=*|--exec-path=*|--list-cmds=*) i=$((i+1)); continue ;;
      -p|--paginate|-P|--no-pager|--bare|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|\
      --no-advice|--literal-pathspecs|--glob-pathspecs|--noglob-pathspecs|--icase-pathspecs)
        i=$((i+1)); continue ;;
      -*) GCP_UNSURE=true; i=$((i+1)); continue ;;
      *) break ;;
    esac
  done

  (( i < n )) || return 1

  GCP_SUBCOMMAND="${tokens[$i],,}"
  GCP_SUB_RAW="${raw[$i]}"
  i=$((i+1))
  while (( i < n )); do
    t="${SW_WORDS[$i]}"
    GCP_RAW_ARGS+=("$t")
    while [[ "$t" == *')' || "$t" == *'}' || "$t" == *'`' ]]; do t="${t%?}"; done
    GCP_ARGS+=("$t")
    i=$((i+1))
  done
  return 0
}
