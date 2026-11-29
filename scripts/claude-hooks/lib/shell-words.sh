#!/usr/bin/env bash
# Shell-word splitting for the guard hooks, without running anything.
#
# The guards read a command string the way the shell would split it, but they must never expand
# it: no globbing against the filesystem (a `/*/*/*/*` word could keep a guard busy past the hook
# timeout), no command substitution, no subshell per word. Everything here is pure bash string
# work in the guard's own process.

# sw_tokenize TEXT: split TEXT into words. Quotes group and are removed; a backslash keeps the next
# character (inside double quotes too); `$` and backticks stay literal, so a guard can see them and
# refuse. An unterminated quote runs to the end of TEXT. A redirection is not a word: an unquoted
# `<` or `>` ends the word before it (`main>/dev/null` is `main`), digits written against it are
# its file descriptor (`2>`), and the word after it is its target (a file, a here-document
# delimiter, here-string text), which is dropped. `<(` and `>(` start a command, which stays.
# Sets SW_WORDS.
sw_tokenize() {
  local LC_ALL=C
  local s="$1" n=${#1} i c word="" have=false q="" drop=false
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
        if [[ "$have" == true ]]; then
          if [[ "$drop" == true ]]; then drop=false; else SW_WORDS+=("$word"); fi
          word=""; have=false
        fi ;;
      '<' | '>')
        if [[ "$have" == true ]]; then
          if [[ "$drop" == true ]]; then
            drop=false
          elif ! [[ "$word" =~ ^[0-9]+$ ]]; then
            SW_WORDS+=("$word")
          fi
          word=""; have=false
        fi
        while ((i + 1 < n)) && [[ "${s:i+1:1}" == [\<\>] ]]; do i=$((i + 1)); done
        if ! { ((i + 1 < n)) && [[ "${s:i+1:1}" == '(' ]]; }; then drop=true; fi ;;
      '#')
        # A # that starts a word starts a comment: the rest of the text is not words.
        if [[ "$have" == false ]]; then break; fi
        word+="$c" ;;
      *) word+="$c"; have=true ;;
    esac
  done
  if [[ "$have" == true && "$drop" == false ]]; then SW_WORDS+=("$word"); fi
  return 0
}

# sw_inner: the command strings that the words of the last sw_tokenize hand to another shell, so a
# guard can check them as commands of their own: what follows a shell's -c option (bash -c, sh -lc,
# su -c, script -c, wherever the shell appears in the segment, so also behind timeout, xargs or
# find -exec), everything after eval or watch, and trap's first argument. Checking a word that is
# not really a command string costs nothing but time. Sets SW_INNER.
sw_inner() {
  local IFS=' '
  local -a w=(${SW_WORDS[@]+"${SW_WORDS[@]}"})
  local n=${#w[@]} i j b seen
  SW_INNER=()
  for ((i = 0; i < n; i++)); do
    sw_bare "${w[i]}"; b="${SW_BARE##*/}"
    case "$b" in
      bash | sh | dash | zsh | ksh | mksh | ash | yash | posh | fish | su | runuser | script)
        seen=false
        for ((j = i + 1; j < n; j++)); do
          case "${w[j]}" in
            --command=*) SW_INNER+=("${w[j]#--command=}") ;;
            --command) seen=true ;;
            -c*[!A-Za-z]*) SW_INNER+=("${w[j]#-c}") ;;   # -c'git push': the string is attached
            -*) if [[ "${w[j]}" =~ ^-[A-Za-z]*c[A-Za-z]*$ ]]; then seen=true; fi ;;
            *) if [[ "$seen" == true ]]; then SW_INNER+=("${w[j]}"); fi ;;
          esac
        done ;;
      eval | watch) if ((i + 1 < n)); then SW_INNER+=("${w[*]:i+1}"); fi ;;
      trap) if ((i + 1 < n)); then SW_INNER+=("${w[i+1]}"); fi ;;
    esac
  done
  return 0
}

# sw_bare WORD: WORD without the shell grouping around a command: a leading `(`, `{`, `$(`, or
# backtick (repeated), anything before a `$(` or backtick inside it (`x=$(scp` -> `scp`), and a
# trailing `)`, `}`, or backtick. Sets SW_BARE (no subshell).
sw_bare() {
  local w="$1"
  # The closing side first, so a word that ends in a backtick keeps what comes before it.
  while [[ "$w" == *')' || "$w" == *'}' || "$w" == *'`' ]]; do w="${w%?}"; done
  # Only when present: a longest-prefix removal costs time on a long word.
  if [[ "$w" == *'$('* ]]; then w="${w##*\$(}"; fi
  if [[ "$w" == *'`'* ]]; then w="${w##*\`}"; fi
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
