#!/usr/bin/env bash
# Shared git-command parser for the guard hooks.
#
# Recognizes a real `git <subcommand>` invocation inside a command string even
# when it's reached via wrapper prefixes (`env A=B`, `command`), git global
# options (`git -C . push`, `git -c k=v push`), or quote-split words (`g''it`).
#
# Usage:
#   source "$(dirname "$0")/lib/git-command-parse.sh"
#   gcp_parse_segment "<one shell segment>"
#   # -> sets GCP_SUBCOMMAND (string, lowercased), GCP_ARGS (array, raw) and GCP_GLOBAL
#   #    (array: the global options that choose the repository, -C, --git-dir, --work-tree,
#   #    in order, so a guard can ask git about the repository the command would really use)
#
# This is a *cooperative* parser: it makes the common honest invocations
# parseable so the guard can inspect them. It is not a sandbox. Anything it
# cannot statically resolve (shell expansion in a sensitive position) should be
# treated as fail-closed by the calling guard.

# Strip one layer of surrounding single/double quotes and collapse adjacent
# quote-split words like  g''it  ->  git
gcp_strip_quotes() {
  local s="$1"
  s="${s//\'/}"
  s="${s//\"/}"
  printf '%s' "$s"
}

# Parse a single shell segment. Sets GCP_SUBCOMMAND and GCP_ARGS.
gcp_parse_segment() {
  local seg="$1"
  GCP_SUBCOMMAND=""
  GCP_ARGS=()
  GCP_GLOBAL=()

  # Tokenize on whitespace (cooperative; honest commands are space-separated).
  # shellcheck disable=SC2206
  local raw_tokens=($seg)
  local -a tokens=()
  local t
  for t in "${raw_tokens[@]}"; do
    t="$(gcp_strip_quotes "$t")"
    # A subshell's parentheses are not part of a word: "(cd x; git push)" ends in "push)".
    t="${t#\(}"; t="${t%\)}"
    tokens+=("$t")
  done

  local i=0 n=${#tokens[@]}

  # Skip leading env-var assignments and wrapper words.
  while (( i < n )); do
    case "${tokens[$i]}" in
      *=*) i=$((i+1)); continue ;;                 # FOO=bar prefix
      env|command|exec|builtin|nohup|nice|time) i=$((i+1)); continue ;;
      *) break ;;
    esac
  done

  # `env` may be followed by VAR=val pairs already handled above; also skip
  # env flags like -i, -u VAR.
  while (( i < n )) && [[ "${tokens[$i]}" == -* ]]; do i=$((i+1)); done

  (( i < n )) || return 1

  # Expect a git launcher (possibly a path ending in /git).
  local launcher="${tokens[$i]}"
  case "$launcher" in
    git|*/git) ;;
    *) return 1 ;;
  esac
  i=$((i+1))

  # Skip git global options: -C <dir>, -c <k=v>, --git-dir=..., -p, --no-pager, etc.
  while (( i < n )); do
    case "${tokens[$i]}" in
      -C) GCP_GLOBAL+=(-C "${tokens[$((i+1))]:-}"); i=$((i+2)); continue ;;
      -c) i=$((i+2)); continue ;;
      --git-dir|--work-tree) GCP_GLOBAL+=("${tokens[$i]}=${tokens[$((i+1))]:-}"); i=$((i+2)); continue ;;
      --git-dir=*|--work-tree=*) GCP_GLOBAL+=("${tokens[$i]}"); i=$((i+1)); continue ;;
      --namespace) i=$((i+2)); continue ;;
      --namespace=*) i=$((i+1)); continue ;;
      -p|--paginate|--no-pager|--bare|--no-replace-objects|--literal-pathspecs) i=$((i+1)); continue ;;
      -*) i=$((i+1)); continue ;;
      *) break ;;
    esac
  done

  (( i < n )) || return 1

  GCP_SUBCOMMAND="$(printf '%s' "${tokens[$i]}" | tr '[:upper:]' '[:lower:]')"
  i=$((i+1))
  while (( i < n )); do GCP_ARGS+=("${tokens[$i]}"); i=$((i+1)); done
  return 0
}

# Split a full command string into segments on shell separators ; & | and newlines.
# Prints one segment per line.
gcp_split_segments() {
  # Trailing newline guarantees the final segment is delivered to `read`.
  printf '%s\n' "$1" | tr ';&|' '\n\n\n'
}
