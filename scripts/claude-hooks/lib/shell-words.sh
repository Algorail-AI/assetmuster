#!/usr/bin/env bash
# Shell-word splitting for the guard hooks, without running anything.
#
# The guards read a command string the way the shell would split it, but they must never expand
# it: no globbing against the filesystem (a `/*/*/*/*` word could keep a guard busy past the hook
# timeout), no command substitution, no subshell per word. Everything here is pure bash string
# work in the guard's own process.

# Words that can come before a command in the same segment without being the command:
# grouping, negation, the control words of if/while/until/for, and wrappers that run the next
# word as the command.
SW_LEADING_WORDS='|(|{|!|if|then|else|elif|do|while|until|time|builtin|command|exec|nohup|nice|'
# Programs that are shells: they run a command string (-c) or read commands from their input.
SW_SHELLS='|bash|sh|dash|zsh|ksh|mksh|ash|yash|posh|fish|csh|tcsh|pwsh|'

# sw_tokenize TEXT: split TEXT into words. Quotes group and are removed; a backslash keeps the next
# character (inside double quotes too); `$` and backticks stay literal, so a guard can see them and
# refuse. An unterminated quote runs to the end of TEXT.
#
# A redirection is not a word. An unquoted `<` or `>`, with the rest of its operator (`>>`, `>&`,
# `<&`, `>|`, `<>`, `<<`, `<<<`, and `&>`), ends the word before it (`main>/dev/null` is `main`).
# Unquoted digits written against it are its file descriptor (`2>`). The word after it is its
# target, which is dropped unless it holds an expansion (`>$(cmd)` runs cmd, so it stays for a
# guard to see). `<(` and `>(` start a command, which stays. Here-string text (`<<< text`) is
# also kept in SW_HERESTR, because a shell given it runs it. Sets SW_WORDS and SW_HERESTR.
sw_tokenize() {
  local LC_ALL=C
  local s="$1" n=${#1} i c op word="" have=false lit=false q="" drop=""
  SW_WORDS=(); SW_HERESTR=()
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
      "'" | '"') q="$c"; have=true; lit=true ;;
      '\')
        # A backslash-newline joins lines and is not part of any word.
        if ((i + 1 < n)) && [[ "${s:i+1:1}" == $'\n' ]]; then i=$((i + 1)); continue; fi
        if ((i + 1 < n)); then i=$((i + 1)); word+="${s:i:1}"; fi
        have=true; lit=true ;;
      ' ' | $'\t' | $'\n') _sw_end_word ;;
      '<' | '>' | '&')
        # & starts an operator only as &> or &>>; anywhere else it is kept as text.
        if [[ "$c" == '&' ]] && ! { ((i + 1 < n)) && [[ "${s:i+1:1}" == '>' ]]; }; then
          word+="$c"; have=true; continue
        fi
        if [[ "$have" == true && "$lit" == false && -z "$drop" && "$word" =~ ^[0-9]+$ ]]; then
          word=""; have=false
        fi
        _sw_end_word
        op="$c"
        while ((i + 1 < n)) && [[ "${s:i+1:1}" == [\<\>\&\|] ]]; do i=$((i + 1)); op+="${s:i:1}"; done
        if [[ "$op" == '<' || "$op" == '>' ]] && ((i + 1 < n)) && [[ "${s:i+1:1}" == '(' ]]; then
          :   # <( and >(: the ( begins the next word
        elif [[ "$op" == '<<<' ]]; then
          drop=herestr
        else
          drop=target
        fi ;;
      '#')
        # A # that starts a word starts a comment: the rest of the text is not words.
        if [[ "$have" == false ]]; then break; fi
        word+="$c" ;;
      *) word+="$c"; have=true ;;
    esac
  done
  _sw_end_word
  return 0
}

# _sw_end_word: end the word sw_tokenize is reading (it shares sw_tokenize's variables).
_sw_end_word() {
  [[ "$have" == true ]] || return 0
  if [[ -n "$drop" ]]; then
    [[ "$drop" == herestr ]] && SW_HERESTR+=("$word")
    if [[ "$word" == *'$'* || "$word" == *'`'* ]]; then SW_WORDS+=("$word"); fi
    drop=""
  else
    SW_WORDS+=("$word")
  fi
  word=""; have=false; lit=false
  return 0
}

# sw_inner: from the words of the last sw_tokenize, the command strings the segment hands to
# another shell, so a guard can check them as commands of their own. SW_INNER_KIND says where
# each runs: "child" for a new process, which cannot change the caller's directory (bash -c, sh
# -lc, su -c, script -c, flock -c, env -S, watch, git rebase -x, git submodule foreach, and
# here-string text given to a shell), "same" for the current shell (eval, trap, and here-string
# text given to source). For -c, only the string itself is taken, not the arguments after it.
# SW_STDIN_SHELL is true when the segment's command is a shell that reads its commands from its
# input (no -c string and no script, or -s). Sets SW_INNER, SW_INNER_KIND and SW_STDIN_SHELL.
SW_SCAN=64   # words looked at after a launcher, so a long segment costs linear time
sw_inner() {
  local IFS=' '
  local -a w=(${SW_WORDS[@]+"${SW_WORDS[@]}"})
  local n=${#w[@]} i j b x seen operand stdin skipped cmdpos=-1 sub
  SW_INNER=(); SW_INNER_KIND=(); SW_STDIN_SHELL=false
  # The command word: past leading words, assignments, and sudo, doas or env with their options.
  for ((i = 0; i < n; i++)); do
    sw_bare "${w[i]}"; x="$SW_BARE"
    case "|$SW_LEADING_WORDS|" in *"|$x|"*) continue ;; esac
    case "$x" in
      '' | [A-Za-z_]*=* | sudo | doas | env) continue ;;
      -u | -g | -h | -p | -C | -D | -r | -t | -U | -T | -S | --chdir | --unset | --split-string) i=$((i + 1)); continue ;;
      -*) continue ;;
    esac
    cmdpos=$i; break
  done
  for ((i = 0; i < n; i++)); do
    sw_bare "${w[i]}"; b="${SW_BARE##*/}"
    if [[ "${SW_SHELLS}su|runuser|script|" == *"|$b|"* ]]; then
      seen=false; operand=false; stdin=false; skipped=0
      for ((j = i + 1; j < n && j <= i + SW_SCAN; j++)); do
        x="${w[j]}"
        case "$x" in
          --command=* | -Command=*) _sw_add "${x#*=}" child; seen=done; break ;;
          --command | -Command | -command) seen=true ;;
          -c*[!A-Za-z]*) _sw_add "${x#-c}" child; seen=done; break ;;   # -c'git push': attached
          -*)
            [[ "$x" =~ ^-[A-Za-z]*c[A-Za-z]*$ ]] && seen=true
            [[ "$x" =~ ^-[A-Za-z]*s[A-Za-z]*$ ]] && stdin=true ;;
          *)
            if [[ "$seen" == true ]]; then _sw_add "$x" child; seen=done; break; fi
            # su and runuser take a user, and script a log file, as well as their -c.
            if [[ "$b" == su || "$b" == runuser || "$b" == script ]] && ((skipped < 1)); then
              skipped=$((skipped + 1)); continue
            fi
            operand=true; break ;;
        esac
      done
      if [[ "$seen" != done ]] && [[ "$operand" == false || "$stdin" == true ]]; then
        for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" child; done
        ((i == cmdpos)) && SW_STDIN_SHELL=true
      fi
      continue
    fi
    case "$b" in
      eval) ((i + 1 < n)) && _sw_add "${w[*]:i+1}" same ;;
      watch) ((i + 1 < n)) && _sw_add "${w[*]:i+1}" child ;;
      source | .)
        for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" same; done
        ((i == cmdpos)) && SW_STDIN_SHELL=true ;;
      trap)
        # trap [-lp] [--] HANDLER SIGNAL...
        for ((j = i + 1; j < n && j <= i + SW_SCAN; j++)); do
          [[ "${w[j]}" == -* ]] || { _sw_add "${w[j]}" same; break; }
        done ;;
      env)
        for ((j = i + 1; j < n && j <= i + SW_SCAN; j++)); do
          x="${w[j]}"
          case "$x" in
            -S | --split-string) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; break ;;
            --split-string=*) _sw_add "${x#*=}" child; break ;;
            -S?*) _sw_add "${x#-S}" child; break ;;
            -u | -C | --unset | --chdir) j=$((j + 1)) ;;
            -* | [A-Za-z_]*=*) ;;
            *) break ;;
          esac
        done ;;
      flock)
        for ((j = i + 1; j < n && j <= i + SW_SCAN; j++)); do
          x="${w[j]}"
          case "$x" in
            -c | --command) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; break ;;
            --command=*) _sw_add "${x#*=}" child; break ;;
          esac
        done ;;
      git)
        # git rebase -x CMD and git submodule foreach CMD run commands. The subcommand is the
        # first word after git's own options.
        sub=""
        for ((j = i + 1; j < n && j <= i + SW_SCAN; j++)); do
          sw_bare "${w[j]}"; x="$SW_BARE"
          case "$x" in
            -C | -c | --git-dir | --work-tree | --namespace | --exec-path | --config-env) j=$((j + 1)) ;;
            -*) ;;
            *) sub="$x"; break ;;
          esac
        done
        case "$sub" in
          rebase)
            for ((j = j + 1; j < n && j <= i + SW_SCAN; j++)); do
              x="${w[j]}"
              case "$x" in
                -x | --exec) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; j=$((j + 1)) ;;
                --exec=*) _sw_add "${x#*=}" child ;;
                -x?*) _sw_add "${x#-x}" child ;;
              esac
            done ;;
          submodule)
            for ((j = j + 1; j < n && j <= i + SW_SCAN; j++)); do
              if [[ "${w[j]}" == foreach ]]; then
                ((j + 1 < n)) && _sw_add "${w[*]:j+1}" child
                break
              fi
            done ;;
        esac ;;
    esac
  done
  return 0
}
_sw_add() { SW_INNER+=("$1"); SW_INNER_KIND+=("$2"); }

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
# (a quoted "a;b" stays one word of one segment). An & or | that belongs to a redirection (2>&1,
# >&2, <&3, &>file, >|file) does not split. Quotes are kept, for sw_tokenize. Sets SW_SEGMENTS.
#
# Here-document bodies stay segments, one per line, so a guard still reads a line that starts with
# a command. SW_INERT marks the body lines that cannot run, for checks that would misread prose:
# the body of a here-document when no segment outside the bodies runs a shell (or eval or
# source), on a line with no command substitution. Sets SW_INERT, parallel to SW_SEGMENTS.
sw_split() {
  local LC_ALL=C
  # start: the next character would begin a new word. That is true at the start, after unquoted
  # blanks, and after the operators ( ) < >; it is false after a quote or an escaped character
  # (`a\ #b` is one word) and after `{`, which is a word only when it stands alone (`{#}` is a word).
  local s="$1" n=${#1} i k c seg="" q="" start=true line tab=$'\t' nl=$'\n' strip feeds=false w
  local -a hd_delim=() hd_strip=() body=()
  SW_SEGMENTS=(); SW_INERT=()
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
      '&')
        if [[ "${s:i+1:1}" == '>' ]]; then seg+="$c"; start=true   # &> and &>>
        else SW_SEGMENTS+=("$seg"); body+=(""); seg=""; start=true; fi ;;
      '>')
        seg+="$c"; start=true
        if [[ "${s:i+1:1}" == [\&\|] ]]; then i=$((i + 1)); seg+="${s:i:1}"; fi ;;   # >& and >|
      '<')
        start=true
        if [[ "${s:i:3}" == '<<<' ]]; then
          seg+='<<<'; i=$((i + 2))
        elif [[ "${s:i:2}" == '<<' ]] && ! _sw_in_arith "$seg"; then
          seg+='<<'; i=$((i + 1))
          # The delimiter: an optional -, blanks, then a word with its quotes removed. Its
          # characters are left for the loop to copy into the segment.
          k=$((i + 1)); strip=false
          if [[ "${s:k:1}" == '-' ]]; then strip=true; k=$((k + 1)); fi
          while [[ "${s:k:1}" == ' ' || "${s:k:1}" == "$tab" ]]; do k=$((k + 1)); done
          _sw_delimiter "$s" "$k"
          if [[ -n "$SW_DELIM" ]]; then hd_delim+=("$SW_DELIM"); hd_strip+=("$strip"); fi
        else
          seg+="$c"
          if [[ "${s:i+1:1}" == '&' ]]; then i=$((i + 1)); seg+='&'; fi   # <&
        fi ;;
      ';' | '|') SW_SEGMENTS+=("$seg"); body+=(""); seg=""; start=true ;;
      $'\n')
        SW_SEGMENTS+=("$seg"); body+=(""); seg=""; start=true
        # The bodies of the here-documents this line opened, in order, each up to its delimiter
        # line (leading tabs removed first for <<-).
        for k in "${!hd_delim[@]}"; do
          while ((i + 1 < n)); do
            line="${s:i+1}"; line="${line%%"$nl"*}"
            i=$((i + 1 + ${#line}))
            w="$line"
            [[ "${hd_strip[k]}" == true ]] && w="${w#"${w%%[!$tab]*}"}"
            [[ "$w" == "${hd_delim[k]}" ]] && break
            SW_SEGMENTS+=("$line"); body+=(1)
          done
        done
        hd_delim=(); hd_strip=() ;;
      ' ' | "$tab" | '(' | ')') seg+="$c"; start=true ;;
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
  SW_SEGMENTS+=("$seg"); body+=("")
  if [[ " ${body[*]} " == *" 1 "* ]]; then
    for k in "${!SW_SEGMENTS[@]}"; do
      [[ -z "${body[k]}" ]] || continue
      sw_tokenize "${SW_SEGMENTS[k]}"
      for w in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do
        sw_bare "$w"; w="${SW_BARE##*/}"
        if [[ "$SW_SHELLS" == *"|$w|"* || "$w" == eval || "$w" == source || "$w" == . ]]; then feeds=true; break 2; fi
      done
    done
  fi
  for k in "${!SW_SEGMENTS[@]}"; do
    if [[ -n "${body[k]}" && "$feeds" == false && "${SW_SEGMENTS[k]}" != *'$('* && "${SW_SEGMENTS[k]}" != *'`'* ]]; then
      SW_INERT+=(1)
    else
      SW_INERT+=("")
    fi
  done
  return 0
}

# _sw_in_arith SEGMENT: true inside an unclosed (( or $(( in SEGMENT, where << is a shift.
_sw_in_arith() {
  local t="$1" o c
  o="${t//((/}"; c="${t//))/}"
  (( (${#t} - ${#o}) > (${#t} - ${#c}) ))
}

# _sw_delimiter TEXT START: the here-document delimiter word at START, with quotes and backslashes
# removed, up to an unquoted blank, newline or operator character. Sets SW_DELIM.
_sw_delimiter() {
  local s="$1" i="$2" n=${#1} c q=""
  SW_DELIM=""
  for ((; i < n; i++)); do
    c="${s:i:1}"
    if [[ -n "$q" ]]; then
      if [[ "$c" == "$q" ]]; then q=""
      elif [[ "$q" == '"' && "$c" == '\' ]] && ((i + 1 < n)); then i=$((i + 1)); SW_DELIM+="${s:i:1}"
      else SW_DELIM+="$c"; fi
      continue
    fi
    case "$c" in
      "'" | '"') q="$c" ;;
      '\') if ((i + 1 < n)); then i=$((i + 1)); SW_DELIM+="${s:i:1}"; fi ;;
      ' ' | $'\t' | $'\n' | ';' | '&' | '|' | '<' | '>' | '(' | ')') break ;;
      *) SW_DELIM+="$c" ;;
    esac
  done
  return 0
}
