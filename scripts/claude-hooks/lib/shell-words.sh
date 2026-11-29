#!/usr/bin/env bash
# Shell-word splitting for the guard hooks, without running anything.
#
# The guards read a command string the way the shell would split it, but they must never expand
# it: no globbing against the filesystem (a `/*/*/*/*` word could keep a guard busy past the hook
# timeout), no command substitution, no subshell per word. Everything here is pure bash string
# work in the guard's own process.

# sw_tokenize TEXT: split TEXT into words. Quotes group and are removed; a backslash keeps the next
# character (inside double quotes too); `$` and backticks stay literal, so a guard can see them and
# refuse. An unterminated quote runs to the end of TEXT. Sets SW_WORDS.
sw_tokenize() {
  local LC_ALL=C
  local s="$1" n=${#1} i c word="" have=false q=""
  SW_WORDS=()
  for ((i = 0; i < n; i++)); do
    c="${s:i:1}"
    if [[ -n "$q" ]]; then
      if [[ "$c" == "$q" ]]; then
        q=""
      elif [[ "$q" == '"' && "$c" == '\' ]] && ((i + 1 < n)); then
        i=$((i + 1))
        word+="${s:i:1}"
      else
        word+="$c"
      fi
      continue
    fi
    case "$c" in
      "'" | '"') q="$c"; have=true ;;
      '\')
        # A backslash-newline joins lines and is not part of any word.
        if ((i + 1 < n)) && [[ "${s:i+1:1}" == $'\n' ]]; then i=$((i + 1)); continue; fi
        if ((i + 1 < n)); then i=$((i + 1)); word+="${s:i:1}"; fi
        have=true ;;
      ' ' | $'\t' | $'\n')
        if [[ "$have" == true ]]; then SW_WORDS+=("$word"); word=""; have=false; fi ;;
      '#')
        # A # that starts a word starts a comment: the rest of the text is not words.
        if [[ "$have" == false ]]; then break; fi
        word+="$c" ;;
      *) word+="$c"; have=true ;;
    esac
  done
  if [[ "$have" == true ]]; then SW_WORDS+=("$word"); fi
  return 0
}

# sw_bare WORD: WORD without the shell grouping around a command: a leading `(`, `{`, `$(`, or
# backtick (repeated), anything before a `$(` or backtick inside it (`x=$(scp` -> `scp`), and a
# trailing `)`, `}`, or backtick. Sets SW_BARE (no subshell).
sw_bare() {
  local w="$1"
  # The closing side first, so a word that ends in a backtick keeps what comes before it.
  while [[ "$w" == *')' || "$w" == *'}' || "$w" == *'`' ]]; do w="${w%?}"; done
  w="${w##*\$(}"
  w="${w##*\`}"
  while [[ "$w" == '('* || "$w" == '{'* ]]; do w="${w:1}"; done
  SW_BARE="$w"
}

# sw_split TEXT: split TEXT into command segments at ; & | and newlines that are outside quotes
# (a quoted "a;b" stays one word of one segment). Quotes are kept, for sw_tokenize. Sets SW_SEGMENTS.
sw_split() {
  local LC_ALL=C
  # start: the next character would begin a new word. That is true at the start, after unquoted
  # blanks, and after the operators ( ) < >; it is false after a quote or an escaped character
  # (`a\ #b` is one word) and after `{`, which is a word only when it stands alone (`{#}` is a word).
  local s="$1" n=${#1} i c seg="" q="" start=true
  SW_SEGMENTS=()
  for ((i = 0; i < n; i++)); do
    c="${s:i:1}"
    if [[ -n "$q" ]]; then
      seg+="$c"
      if [[ "$c" == "$q" ]]; then
        q=""
      elif [[ "$q" == '"' && "$c" == '\' ]] && ((i + 1 < n)); then
        i=$((i + 1)); seg+="${s:i:1}"
      fi
      continue
    fi
    case "$c" in
      "'" | '"') q="$c"; seg+="$c"; start=false ;;
      '\') seg+="$c"; if ((i + 1 < n)); then i=$((i + 1)); seg+="${s:i:1}"; fi; start=false ;;
      ';' | '&' | '|' | $'\n') SW_SEGMENTS+=("$seg"); seg=""; start=true ;;
      ' ' | $'\t' | '(' | ')' | '<' | '>') seg+="$c"; start=true ;;
      '#')
        # A # that starts a word starts a comment, to the end of the line: an apostrophe in it is
        # not a quote, and the newline still ends the segment.
        if [[ "$start" == true ]]; then
          while ((i + 1 < n)) && [[ "${s:i+1:1}" != $'\n' ]]; do i=$((i + 1)); done
        else
          seg+="$c"
        fi ;;
      *) seg+="$c"; start=false ;;
    esac
  done
  SW_SEGMENTS+=("$seg")
  return 0
}

# Words that can come before a command in the same segment without being the command:
# grouping, negation, the control words of if/while/until/for, and wrappers that run the next
# word as the command.
SW_LEADING_WORDS='|(|{|!|if|then|else|elif|do|while|until|time|builtin|command|exec|nohup|nice|'
