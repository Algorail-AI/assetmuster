#!/usr/bin/env bash
# Shell-word splitting for the guard hooks, without running anything.
#
# The guards read a command string the way the shell would split it, but they must never expand
# it: no globbing against the filesystem (a `/*/*/*/*` word could keep a guard busy past the hook
# timeout), no command substitution, no subshell per word. Everything here is pure bash string
# work in the guard's own process.
#
# The reader follows the shell's nesting: quotes, $( ), backticks, ${ }, $(( )), $[ ], (( )),
# <( ) and >( ), and here-documents. Every command substitution body ($( ), backticks, <( ), >( )),
# wherever it appears (inside double quotes, ${ } or a here-document too), is collected in
# SW_SUBST so a guard can check it as a command of its own. Text it cannot read exactly (an open
# quote or substitution, a here-document without its end line or with a delimiter it cannot read,
# a case statement inside $( )) is reported in SW_LEX_UNSURE, and a guard refuses it rather than
# guess: bash would reject most of it anyway.

# Words that can come before a command in the same segment without being the command:
# grouping, negation, the control words of if/while/until/for, and wrappers that run the next
# word as the command.
SW_LEADING_WORDS='|(|{|!|if|then|else|elif|do|while|until|time|builtin|command|exec|nohup|nice|'
# Programs that are shells: they run a command string (-c) or read commands from their input.
SW_SHELLS='|bash|sh|dash|zsh|ksh|mksh|ash|yash|posh|fish|csh|tcsh|pwsh|'
SW_MAX_NEST=48   # function depth for nested constructs; deeper is unsure

_sw_unsure() { [[ -n "$SW_LEX_UNSURE" ]] || SW_LEX_UNSURE="$1"; return 0; }
# _sw_deep: true (and unsure) when constructs nest too deeply to follow.
_sw_deep() {
  if (( ${#FUNCNAME[@]} > SW_MAX_NEST )); then _sw_unsure "constructs nested too deeply"; _SW_END=$_SW_N; return 0; fi
  return 1
}
# _sw_record START END EXEC: _SW_S[START, END) is a command substitution's body; EXEC is 1 when
# it is unquoted, so its output may itself run as a command.
_sw_record() { SW_SUBST+=("${_SW_S:$1:$2-$1}"); SW_SUBST_EXEC+=("$3"); return 0; }

# The scanners below read _SW_S (length _SW_N) from an index and set _SW_END to the index of the
# construct's last character, or _SW_N when it never closes (and then mark it unsure). REC is 1
# when substitutions found are to be recorded.

# _sw_squote I: I is at a single quote.
_sw_squote() {
  local rest="${_SW_S:$1+1}" body
  body="${rest%%\'*}"
  if [[ "$body" == "$rest" ]]; then _sw_unsure "an unclosed quote"; _SW_END=$_SW_N; return 0; fi
  _SW_END=$(($1 + 1 + ${#body}))
}

# _sw_dquote I REC: I is at a double quote. Substitutions inside are text, not run as commands.
_sw_dquote() {
  local i c
  _sw_deep && return 0
  for ((i = $1 + 1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      '"') _SW_END=$i; return 0 ;;
      '\') i=$((i + 1)) ;;
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" 0; i=$_SW_END ;;
      '$') _sw_dollar "$i" "${2:-0}" 0 1 && i=$_SW_END ;;
    esac
  done
  _sw_unsure "an unclosed quote"; _SW_END=$_SW_N; return 0
}

# _sw_dollar I REC EXEC QUOTED: I is at a $. Reads $( ), $(( )), ${ } or $[ ] and returns 0, or
# returns 1 for a plain $.
_sw_dollar() {
  local i=$1
  case "${_SW_S:i+1:1}" in
    '(')
      if [[ "${_SW_S:i+2:1}" == '(' ]]; then
        _sw_arith $((i + 3)) "$2" '))'
      else
        _sw_cmd $((i + 2)) paren; ((${2:-0})) && _sw_record $((i + 2)) "$_SW_END" "$3"
      fi
      return 0 ;;
    '{') _sw_param $((i + 2)) "$2" "$3" "$4"; return 0 ;;
    '[') _sw_arith $((i + 2)) "$2" ']'; return 0 ;;
  esac
  return 1
}

# _sw_param START REC EXEC QUOTED: START is just after ${. Inside double quotes a single quote is
# text.
_sw_param() {
  local i c
  _sw_deep && return 0
  for ((i = $1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      '}') _SW_END=$i; return 0 ;;
      '\') i=$((i + 1)) ;;
      "'") if [[ "${4:-0}" == 0 ]]; then _sw_squote "$i"; i=$_SW_END; fi ;;
      '"') _sw_dquote "$i" "$2"; i=$_SW_END ;;
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" "$3"; i=$_SW_END ;;
      '$') _sw_dollar "$i" "$2" "$3" "$4" && i=$_SW_END ;;
    esac
  done
  _sw_unsure 'an unclosed ${'; _SW_END=$_SW_N; return 0
}

# _sw_arith START REC KIND: arithmetic after $(( or (( (KIND "))") or $[ (KIND "]").
_sw_arith() {
  local i c depth=0
  _sw_deep && return 0
  for ((i = $1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      '(') depth=$((depth + 1)) ;;
      ')')
        if ((depth > 0)); then
          depth=$((depth - 1))
        elif [[ "$3" == '))' && "${_SW_S:i+1:1}" == ')' ]]; then
          _SW_END=$((i + 1)); return 0
        fi ;;
      ']') if [[ "$3" == ']' ]] && ((depth == 0)); then _SW_END=$i; return 0; fi ;;
      '\') i=$((i + 1)) ;;
      "'") _sw_squote "$i"; i=$_SW_END ;;
      '"') _sw_dquote "$i" "$2"; i=$_SW_END ;;
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" 0; i=$_SW_END ;;
      '$') _sw_dollar "$i" "$2" 0 0 && i=$_SW_END ;;
    esac
  done
  _sw_unsure "an unclosed arithmetic expression"; _SW_END=$_SW_N; return 0
}

# _sw_delimiter K: the here-document delimiter word at K, quotes and backslashes removed. Sets
# SW_DELIM, SW_DELIM_QUOTED (a quote or backslash was used, so the body is not expanded) and
# SW_DELIM_BAD (it holds an expansion, or runs into a parenthesis, so it cannot be read exactly).
_sw_delimiter() {
  local i c q=""
  SW_DELIM=""; SW_DELIM_QUOTED=false; SW_DELIM_BAD=false
  for ((i = $1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    if [[ -n "$q" ]]; then
      if [[ "$c" == "$q" ]]; then q=""
      elif [[ "$q" == '"' && "$c" == '\' ]] && ((i + 1 < _SW_N)); then i=$((i + 1)); SW_DELIM+="${_SW_S:i:1}"
      else SW_DELIM+="$c"; fi
      continue
    fi
    case "$c" in
      "'" | '"') q="$c"; SW_DELIM_QUOTED=true ;;
      '\') SW_DELIM_QUOTED=true; if ((i + 1 < _SW_N)); then i=$((i + 1)); SW_DELIM+="${_SW_S:i:1}"; fi ;;
      '$' | '`') SW_DELIM_BAD=true; SW_DELIM+="$c" ;;
      '(') SW_DELIM_BAD=true; break ;;
      ' ' | $'\t' | $'\n' | ';' | '&' | '|' | '<' | '>' | ')') break ;;
      *) SW_DELIM+="$c" ;;
    esac
  done
  [[ -z "$q" ]] || SW_DELIM_BAD=true
  return 0
}

# _sw_hdscan START END REC: the body of a here-document with an unquoted delimiter, which bash
# expands: its substitutions are recorded. Quotes are text there.
_sw_hdscan() {
  local i c
  for ((i = $1; i < $2; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      '\') i=$((i + 1)) ;;
      '`') _sw_cmd $((i + 1)) tick; ((${3:-0})) && _sw_record $((i + 1)) "$_SW_END" 0; i=$_SW_END ;;
      '$') _sw_dollar "$i" "${3:-0}" 0 1 && i=$_SW_END ;;
      *) continue ;;
    esac
    ((i < $2)) || _sw_unsure "a substitution that runs past the end of its here-document"
  done
  return 0
}

# _sw_cmd START MODE: commands from START. MODE "top" reads the whole text and records its
# segments (in the caller's SW_SEGMENTS, _SW_BODY and segstart) and its substitutions; "paren"
# ends at the ) that closes a $( or <( ); "tick" ends at the closing backtick.
_sw_cmd() {
  local i mode=$2 rec=0 c n2 start=true depth=0 k strip line w found bs tab=$'\t' nl=$'\n'
  local -a hd_delim=() hd_strip=() hd_quoted=()
  [[ "$mode" == top ]] && rec=1
  _sw_deep && return 0
  for ((i = $1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      "'") _sw_squote "$i"; i=$_SW_END; start=false ;;
      '"') _sw_dquote "$i" "$rec"; i=$_SW_END; start=false ;;
      '\') ((i + 1 < _SW_N)) && i=$((i + 1)); start=false ;;
      '`')
        if [[ "$mode" == tick ]]; then _SW_END=$i; return 0; fi
        _sw_cmd $((i + 1)) tick; ((rec)) && _sw_record $((i + 1)) "$_SW_END" 1
        i=$_SW_END; start=false ;;
      '$') _sw_dollar "$i" "$rec" 1 0 && i=$_SW_END; start=false ;;
      '(')
        if [[ "$start" == true && "${_SW_S:i+1:1}" == '(' ]]; then
          _sw_arith $((i + 2)) "$rec" '))'; i=$_SW_END; start=false
        else
          [[ "$mode" == paren ]] && depth=$((depth + 1))
          start=true
        fi ;;
      ')')
        if [[ "$mode" == paren ]]; then
          if ((depth == 0)); then _SW_END=$i; return 0; fi
          depth=$((depth - 1))
        fi
        start=true ;;
      '<' | '>')
        n2="${_SW_S:i+1:1}"
        if [[ "$n2" == '(' ]]; then
          # <( ) and >( ): a command of its own.
          _sw_cmd $((i + 2)) paren; ((rec)) && _sw_record $((i + 2)) "$_SW_END" 0
          i=$_SW_END; start=false
        elif [[ "${_SW_S:i:3}" == '<<<' ]]; then
          i=$((i + 2)); start=true
        elif [[ "$c" == '<' && "$n2" == '<' ]]; then
          i=$((i + 1)); k=$((i + 1)); strip=false
          if [[ "${_SW_S:k:1}" == '-' ]]; then strip=true; k=$((k + 1)); fi
          while [[ "${_SW_S:k:1}" == ' ' || "${_SW_S:k:1}" == "$tab" ]]; do k=$((k + 1)); done
          _sw_delimiter "$k"
          if [[ -z "$SW_DELIM" || "$SW_DELIM_BAD" == true ]]; then
            _sw_unsure "a here-document delimiter the guard cannot read"
          else
            hd_delim+=("$SW_DELIM"); hd_strip+=("$strip"); hd_quoted+=("$SW_DELIM_QUOTED")
          fi
          start=true
        else
          # >>, <>, >&, <&, >|: the second character belongs to the operator (| is no pipe).
          if [[ "$n2" == '&' || "$n2" == "$c" || ( "$c" == '<' && "$n2" == '>' ) || ( "$c" == '>' && "$n2" == '|' ) ]]; then
            i=$((i + 1))
          fi
          start=true
        fi ;;
      '&')
        # &> and &>> are redirections; any other & ends a command.
        if [[ "${_SW_S:i+1:1}" != '>' && "$mode" == top ]]; then
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=(""); segstart=$((i + 1))
        fi
        start=true ;;
      '|' | ';')
        if [[ "$mode" == top ]]; then
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=(""); segstart=$((i + 1))
        fi
        start=true ;;
      $'\n')
        if [[ "$mode" == top ]]; then
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=("")
        fi
        start=true
        # The bodies of the here-documents this line opened, in order, each up to its delimiter
        # line (leading tabs removed first for <<-). In the top text each body line is also a
        # segment, marked as body.
        for k in "${!hd_delim[@]}"; do
          bs=$((i + 1)); found=false
          while ((i + 1 < _SW_N)); do
            line="${_SW_S:i+1}"; line="${line%%"$nl"*}"
            w="$line"
            [[ "${hd_strip[k]}" == true ]] && w="${w#"${w%%[!$tab]*}"}"
            if [[ "$w" == "${hd_delim[k]}" ]]; then
              [[ "${hd_quoted[k]}" == true ]] || _sw_hdscan "$bs" $((i + 1)) "$rec"
              i=$((i + 1 + ${#line})); found=true; break
            fi
            i=$((i + 1 + ${#line}))
            if [[ "$mode" == top ]]; then SW_SEGMENTS+=("$line"); _SW_BODY+=(1); fi
          done
          [[ "$found" == true ]] || _sw_unsure "a here-document without its end line"
        done
        hd_delim=(); hd_strip=(); hd_quoted=()
        [[ "$mode" == top ]] && segstart=$((i + 1)) ;;
      '#')
        # A # that starts a word starts a comment, to the end of the line: an apostrophe in it is
        # not a quote, and the newline still ends the segment.
        if [[ "$start" == true ]]; then
          while ((i + 1 < _SW_N)) && [[ "${_SW_S:i+1:1}" != "$nl" ]]; do i=$((i + 1)); done
        fi ;;
      ' ' | "$tab") start=true ;;
      *)
        # In a case statement a pattern ends with an unmatched ), which this reader would take
        # for the end of $( ): unsure.
        if [[ "$mode" == paren && "$start" == true && "${_SW_S:i:4}" == case ]] && [[ "${_SW_S:i+4:1}" == [[:space:]] ]]; then
          _sw_unsure "a case statement inside a command substitution"
        fi
        start=false ;;
    esac
  done
  [[ "$mode" == top ]] || _sw_unsure 'an unclosed $( or backtick'
  ((${#hd_delim[@]} == 0)) || _sw_unsure "a here-document without its end line"
  if [[ "$mode" == top ]]; then SW_SEGMENTS+=("${_SW_S:segstart}"); _SW_BODY+=(""); fi
  _SW_END=$_SW_N
  return 0
}

# sw_split TEXT [FEED]: split TEXT into command segments at ; & | and newlines outside quotes and
# substitutions. An & or | that belongs to a redirection (2>&1, >&2, <&3, &>file, >|file) does not
# split. Sets SW_SEGMENTS, SW_INERT, SW_SUBST, SW_SUBST_EXEC and SW_LEX_UNSURE.
#
# Here-document bodies stay segments, one per line, so a guard still reads a line that starts with
# a command. SW_INERT marks the body lines that cannot run, for checks that would misread prose:
# every body line, unless FEED is 1 (the caller knows the text's output runs as commands) or a
# segment outside the bodies is a shell, or source, that reads its commands from its input.
sw_split() {
  local LC_ALL=C k w feeds=false segstart=0
  local -a body
  _SW_S="$1"; _SW_N=${#1}
  SW_SEGMENTS=(); _SW_BODY=(); SW_INERT=(); SW_SUBST=(); SW_SUBST_EXEC=(); SW_LEX_UNSURE=""
  _sw_cmd 0 top
  body=("${_SW_BODY[@]}")
  [[ "${2:-0}" == 1 ]] && feeds=true
  if [[ "$feeds" == false && " ${body[*]} " == *" 1 "* ]]; then
    # A here-document runs when a shell (or source) reads its commands from its input:
    # bash <<'EOF', cat <<'EOF' | sh. A shell that runs a script or a -c string does not.
    for k in "${!SW_SEGMENTS[@]}"; do
      [[ -z "${body[k]}" ]] || continue
      sw_tokenize "${SW_SEGMENTS[k]}"; sw_inner
      if [[ "$SW_STDIN_SHELL" == true ]]; then feeds=true; break; fi
    done
  fi
  for k in "${!SW_SEGMENTS[@]}"; do
    if [[ -n "${body[k]}" && "$feeds" == false ]]; then SW_INERT+=(1); else SW_INERT+=(""); fi
  done
  return 0
}

# sw_tokenize TEXT: split one segment into words. Quotes group and are removed (inside double
# quotes a backslash escapes only $ ` " \ and newline); a backslash keeps the next character;
# `$` and backticks stay literal, so a guard can see them and refuse; a substitution or other
# nested construct stays whole inside its word, as written.
#
# A redirection is not a word. An unquoted `<` or `>`, with the rest of its operator (`>>`, `>&`,
# `<&`, `>|`, `<>`, `<<`, `<<<`, and `&>`), ends the word before it (`main>/dev/null` is `main`).
# Unquoted digits written right before `<` or `>` are its file descriptor (`2>`); before `&>`
# they are a word. The word after the operator is its target, which is dropped unless it holds an
# expansion (`>$(cmd)` runs cmd, so it stays for a guard to see). `<( )` and `>( )` are words.
# Here-string text (`<<< text`) is also kept in SW_HERESTR, because a shell given it runs it.
# Sets SW_WORDS and SW_HERESTR.
sw_tokenize() {
  local LC_ALL=C
  local i c op word="" have=false lit=false drop="" saved_unsure="$SW_LEX_UNSURE"
  _SW_S="$1"; _SW_N=${#1}
  SW_WORDS=(); SW_HERESTR=()
  for ((i = 0; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      "'") _sw_squote "$i"; word+="${_SW_S:i+1:_SW_END-i-1}"; i=$_SW_END; have=true; lit=true ;;
      '"')
        _sw_dquote "$i" 0; _sw_unescape_dq "${_SW_S:i+1:_SW_END-i-1}"
        word+="$SW_UNESC"; i=$_SW_END; have=true; lit=true ;;
      '\')
        # A backslash-newline joins lines and is not part of any word.
        if ((i + 1 < _SW_N)) && [[ "${_SW_S:i+1:1}" == $'\n' ]]; then i=$((i + 1)); continue; fi
        if ((i + 1 < _SW_N)); then i=$((i + 1)); word+="${_SW_S:i:1}"; fi
        have=true; lit=true ;;
      '`') _sw_cmd $((i + 1)) tick; word+="${_SW_S:i:_SW_END-i+1}"; i=$_SW_END; have=true ;;
      '$')
        if _sw_dollar "$i" 0 1 0; then word+="${_SW_S:i:_SW_END-i+1}"; i=$_SW_END; else word+='$'; fi
        have=true ;;
      '(')
        if [[ "$have" == false && "${_SW_S:i+1:1}" == '(' ]]; then
          _sw_arith $((i + 2)) 0 '))'; word+="${_SW_S:i:_SW_END-i+1}"; i=$_SW_END
        else
          word+="$c"
        fi
        have=true ;;
      ' ' | $'\t' | $'\n') _sw_end_word ;;
      '<' | '>' | '&')
        if [[ "$c" != '&' && "${_SW_S:i+1:1}" == '(' ]]; then
          _sw_cmd $((i + 2)) paren; word+="${_SW_S:i:_SW_END-i+1}"; i=$_SW_END; have=true; continue
        fi
        # & starts an operator only as &> or &>>; anywhere else it is kept as text.
        if [[ "$c" == '&' && "${_SW_S:i+1:1}" != '>' ]]; then word+="$c"; have=true; continue; fi
        if [[ "$c" != '&' && "$have" == true && "$lit" == false && -z "$drop" && "$word" =~ ^[0-9]+$ ]]; then
          word=""; have=false
        fi
        _sw_end_word
        op="$c"
        while ((i + 1 < _SW_N)) && [[ "${_SW_S:i+1:1}" == [\<\>\&\|] ]]; do i=$((i + 1)); op+="${_SW_S:i:1}"; done
        if [[ "$op" == '<<<' ]]; then drop=herestr; else drop=target; fi ;;
      '#')
        # A # that starts a word starts a comment: the rest of the text is not words.
        if [[ "$have" == false ]]; then break; fi
        word+="$c" ;;
      *) word+="$c"; have=true ;;
    esac
  done
  _sw_end_word
  SW_LEX_UNSURE="$saved_unsure"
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

# _sw_unescape_dq TEXT: double-quoted TEXT with its backslash escapes resolved. Sets SW_UNESC.
_sw_unescape_dq() {
  local s="$1" i c out=""
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == '\' ]] && ((i + 1 < ${#s})); then
      case "${s:i+1:1}" in
        '$' | '`' | '"' | '\') i=$((i + 1)); out+="${s:i:1}"; continue ;;
        $'\n') i=$((i + 1)); continue ;;
      esac
    fi
    out+="$c"
  done
  SW_UNESC="$out"
}

# sw_inner: from the words of the last sw_tokenize, the command strings the segment hands to
# another shell, so a guard can check them as commands of their own. SW_INNER_KIND says where
# each runs: "child" for a new process, which cannot change the caller's directory (bash -c, sh
# -lc, su -c, script -c, flock -c, env -S, watch, git rebase -x, and here-string text given to a
# shell), "elsewhere" for a child in another repository (git submodule foreach), "same" for the
# current shell (eval, trap, and here-string text given to source). For -c only the string itself
# is taken: the words after it are its arguments, as the words after eval, a script, or a trap
# handler are theirs, so the scan stops there and costs linear time. SW_STDIN_SHELL is true when
# the segment's command is a shell that reads its commands from its input (no -c string and no
# script, or -s). Sets SW_INNER, SW_INNER_KIND and SW_STDIN_SHELL.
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
      # A shell as the command, or anywhere later (behind timeout, xargs or find -exec). Only as
      # the command do the words after it certainly belong to it; elsewhere the scan goes on.
      seen=false; operand=false; stdin=false; skipped=0
      for ((j = i + 1; j < n; j++)); do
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
      # As the command, what follows is its -c string's arguments, or a script and its
      # arguments: data, not commands. Elsewhere the word may itself be data (find -name sh), so
      # the scan goes on from the next word.
      if ((i == cmdpos)) && [[ "$seen" == done || "$operand" == true ]]; then return 0; fi
      continue
    fi
    # Builtins run only as the command itself.
    if ((i == cmdpos)); then
      case "$b" in
        eval) ((i + 1 < n)) && _sw_add "${w[*]:i+1}" same; return 0 ;;
        source | .)
          for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" same; done
          SW_STDIN_SHELL=true
          return 0 ;;
        trap)
          # trap [-lp] [--] HANDLER SIGNAL...
          for ((j = i + 1; j < n; j++)); do
            [[ "${w[j]}" == -* ]] || { _sw_add "${w[j]}" same; break; }
          done
          return 0 ;;
      esac
    fi
    case "$b" in
      watch) ((i + 1 < n)) && _sw_add "${w[*]:i+1}" child; return 0 ;;
      env)
        for ((j = i + 1; j < n; j++)); do
          x="${w[j]}"
          case "$x" in
            -S | --split-string) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; return 0 ;;
            --split-string=*) _sw_add "${x#*=}" child; return 0 ;;
            -S?*) _sw_add "${x#-S}" child; return 0 ;;
            -u | -C | --unset | --chdir) j=$((j + 1)) ;;
            -* | [A-Za-z_]*=*) ;;
            *) break ;;
          esac
        done
        i=$((j - 1)) ;;
      flock)
        # flock [options] FILE -c COMMAND, or flock [options] FILE COMMAND ARGS...
        skipped=0
        for ((j = i + 1; j < n; j++)); do
          x="${w[j]}"
          case "$x" in
            -c | --command) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; return 0 ;;
            --command=*) _sw_add "${x#*=}" child; return 0 ;;
            -w | --timeout | -E | --conflict-exit-code) j=$((j + 1)) ;;
            -*) ;;
            *) ((skipped++ < 1)) || break ;;
          esac
        done
        i=$((j - 1)) ;;
      git)
        # git rebase -x CMD and git submodule foreach CMD run commands. The subcommand is the
        # first word after git's own options.
        sub=""
        for ((j = i + 1; j < n; j++)); do
          sw_bare "${w[j]}"; x="$SW_BARE"
          case "$x" in
            -C | -c | --git-dir | --work-tree | --namespace | --exec-path | --config-env) j=$((j + 1)) ;;
            -*) ;;
            *) sub="$x"; break ;;
          esac
        done
        case "$sub" in
          rebase)
            for ((j = j + 1; j < n; j++)); do
              x="${w[j]}"
              case "$x" in
                -x | --exec) ((j + 1 < n)) && _sw_add "${w[j+1]}" child; j=$((j + 1)) ;;
                --exec=*) _sw_add "${x#*=}" child ;;
                -x?*) _sw_add "${x#-x}" child ;;
              esac
            done
            return 0 ;;
          submodule)
            for ((j = j + 1; j < n; j++)); do
              if [[ "${w[j]}" == foreach ]]; then
                ((j + 1 < n)) && _sw_add "${w[*]:j+1}" elsewhere
                break
              fi
            done
            return 0 ;;
        esac
        i=$((j - 1)) ;;
    esac
  done
  return 0
}
_sw_add() { SW_INNER+=("$1"); SW_INNER_KIND+=("$2"); return 0; }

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
