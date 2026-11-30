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
# _sw_record START END EXEC [TICK]: _SW_S[START, END) is a command substitution's body. EXEC is 1
# when it is unquoted, so its output may itself run as a command, "data" inside double quotes,
# where its output is one word of text, and 0 otherwise. TICK 1 marks a backtick body, in
# which bash turns \` \$ and \\ back into ` $ and \ before running it. SW_SUBST_SEG holds the
# number of top-level segments before it, so a guard can check it in its place in the command.
_sw_record() {
  local body="${_SW_S:$1:$2-$1}" out="" i c
  if [[ "${4:-0}" == 1 && "$body" == *'\'* ]]; then
    for ((i = 0; i < ${#body}; i++)); do
      c="${body:i:1}"
      if [[ "$c" == '\' && "${body:i+1:1}" == [\`\$\\] ]]; then i=$((i + 1)); c="${body:i:1}"; fi
      out+="$c"
    done
    body="$out"
  fi
  SW_SUBST+=("$body"); SW_SUBST_EXEC+=("$3"); SW_SUBST_SEG+=("${#SW_SEGMENTS[@]}")
  return 0
}

# _sw_continues LINE: true when LINE ends in an unescaped backslash, which joins it to the next.
_sw_continues() {
  local t="$1" n=0
  while [[ "$t" == *'\' ]]; do t="${t%?}"; n=$((n + 1)); done
  ((n % 2 == 1))
}

# _sw_ansi I: I is at the $ of $'...', in which a backslash escapes the next character (\' too).
_sw_ansi() {
  local i
  for ((i = $1 + 2; i < _SW_N; i++)); do
    case "${_SW_S:i:1}" in
      '\') i=$((i + 1)) ;;
      "'") _SW_END=$i; return 0 ;;
    esac
  done
  _sw_unsure "an unclosed quote"; _SW_END=$_SW_N; return 0
}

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

# _sw_dquote I REC: I is at a double quote. Substitutions inside are text, not run as commands:
# their output becomes one word (EXEC "data").
_sw_dquote() {
  local i c
  _sw_deep && return 0
  for ((i = $1 + 1; i < _SW_N; i++)); do
    c="${_SW_S:i:1}"
    case "$c" in
      '"') _SW_END=$i; return 0 ;;
      '\') i=$((i + 1)) ;;
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" data 1; i=$_SW_END ;;
      '$') _sw_dollar "$i" "${2:-0}" data 1 && i=$_SW_END ;;
    esac
  done
  _sw_unsure "an unclosed quote"; _SW_END=$_SW_N; return 0
}

# _sw_dollar I REC EXEC QUOTED: I is at a $. Reads $( ), $(( )), ${ }, $[ ] or, outside double
# quotes, $'...' and returns 0, or returns 1 for a plain $.
_sw_dollar() {
  local i=$1
  case "${_SW_S:i+1:1}" in
    "'") if [[ "${4:-0}" == 0 ]]; then _sw_ansi "$i"; return 0; fi ;;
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
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" "$3" 1; i=$_SW_END ;;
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
      '`') _sw_cmd $((i + 1)) tick; ((${2:-0})) && _sw_record $((i + 1)) "$_SW_END" 0 1; i=$_SW_END ;;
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
      # Inside double quotes a backslash escapes only $ ` " and \; before anything else it stays.
      if [[ "$c" == "$q" ]]; then q=""
      elif [[ "$q" == '"' && "$c" == '\' && "${_SW_S:i+1:1}" == [\$\`\"\\] ]]; then i=$((i + 1)); SW_DELIM+="${_SW_S:i:1}"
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
      '`') _sw_cmd $((i + 1)) tick; ((${3:-0})) && _sw_record $((i + 1)) "$_SW_END" 0 1; i=$_SW_END ;;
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
  local i mode=$2 rec=0 c n2 start=true depth=0 k strip line w found bs lstart logical cont sep hdtext tab=$'\t' nl=$'\n'
  local -a hd_delim=() hd_strip=() hd_quoted=() hd_seg=()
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
        _sw_cmd $((i + 1)) tick; ((rec)) && _sw_record $((i + 1)) "$_SW_END" 1 1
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
            hd_seg+=("${#SW_SEGMENTS[@]}")   # in the top text, the segment that opens it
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
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=(""); _SW_SEP+=(list); segstart=$((i + 1))
        fi
        start=true ;;
      '|' | ';')
        if [[ "$mode" == top ]]; then
          # A single | is a pipe; || and ; end a command in a list.
          sep=list
          if [[ "$c" == '|' && "${_SW_S:i+1:1}" != '|' ]] && { ((i == 0)) || [[ "${_SW_S:i-1:1}" != '|' ]]; }; then
            sep=pipe
          fi
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=(""); _SW_SEP+=("$sep"); segstart=$((i + 1))
        fi
        start=true ;;
      $'\n')
        if [[ "$mode" == top ]]; then
          SW_SEGMENTS+=("${_SW_S:segstart:i-segstart}"); _SW_BODY+=(""); _SW_SEP+=(nl)
        fi
        start=true
        # The bodies of the here-documents this line opened, in order, each up to its delimiter
        # line (leading tabs removed first for <<-). A quoted delimiter is compared with each
        # line as written. Bash joins a line ending in an unescaped backslash to the next before
        # it compares an unquoted delimiter, and a shell reading the body joins them too, so body
        # segments are joined lines. In the top text each body line is one segment, marked as
        # body, and the whole body is kept (_SW_HDTEXT) for sw_split to hand on as a command of
        # its own: read with quotes and substitutions, as a shell running it would.
        for k in "${!hd_delim[@]}"; do
          bs=$((i + 1)); found=false; logical=""; cont=false; hdtext=""
          while ((i + 1 < _SW_N)); do
            [[ "$cont" == true ]] || lstart=$((i + 1))
            line="${_SW_S:i+1}"; line="${line%%"$nl"*}"
            i=$((i + 1 + ${#line}))
            if [[ "${hd_quoted[k]}" == true ]]; then
              w="$line"; [[ "${hd_strip[k]}" == true ]] && w="${w#"${w%%[!$tab]*}"}"
              if [[ "$w" == "${hd_delim[k]}" ]]; then
                if [[ -n "$logical" && "$mode" == top ]]; then _sw_body_line "$logical" $((hd_seg[k] + 1)); fi
                found=true; break
              fi
            fi
            if _sw_continues "$line" && ((i < _SW_N)); then logical+="${line%\\}"; cont=true; continue; fi
            logical+="$line"; cont=false
            if [[ "${hd_quoted[k]}" == false ]]; then
              w="$logical"; [[ "${hd_strip[k]}" == true ]] && w="${w#"${w%%[!$tab]*}"}"
              if [[ "$w" == "${hd_delim[k]}" ]]; then _sw_hdscan "$bs" "$lstart" "$rec"; found=true; break; fi
            fi
            if [[ "$mode" == top ]]; then _sw_body_line "$logical" $((hd_seg[k] + 1)); fi
            logical=""
          done
          [[ "$found" == true ]] || _sw_unsure "a here-document without its end line"
          if [[ "$mode" == top ]]; then
            # With an unquoted delimiter, bash removes the backslash before $ ` and \ in the body.
            if [[ "${hd_quoted[k]}" == false && "$hdtext" == *'\'* ]]; then _sw_hd_unescape "$hdtext"; hdtext="$_SW_UNESC"; fi
            _SW_HDTEXT+=("$hdtext"); _SW_HDOPEN+=("${hd_seg[k]}")
          fi
        done
        hd_delim=(); hd_strip=(); hd_quoted=(); hd_seg=()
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
  if [[ "$mode" == top ]]; then SW_SEGMENTS+=("${_SW_S:segstart}"); _SW_BODY+=(""); _SW_SEP+=(end); fi
  _SW_END=$_SW_N
  return 0
}

# _sw_body_line LINE OPENER: a here-document body line (joined) as one segment, marked with OPENER,
# one more than the index of the segment that opened the here-document; and added to the body
# text _sw_cmd is collecting (its hdtext).
_sw_body_line() {
  SW_SEGMENTS+=("$1"); _SW_BODY+=("$2"); _SW_SEP+=(body)
  hdtext+="$1"$'\n'
  return 0
}

# _sw_hd_unescape TEXT: TEXT with each backslash before $ ` or \ removed, as bash does in the body
# of a here-document whose delimiter is unquoted. Sets _SW_UNESC.
_sw_hd_unescape() {
  local s="$1" i c out=""
  for ((i = 0; i < ${#s}; i++)); do
    c="${s:i:1}"
    if [[ "$c" == '\' && "${s:i+1:1}" == [\$\`\\] ]]; then i=$((i + 1)); c="${s:i:1}"; fi
    out+="$c"
  done
  _SW_UNESC="$out"
  return 0
}

# sw_split TEXT [FEED]: split TEXT into command segments at ; & | and newlines outside quotes and
# substitutions. An & or | that belongs to a redirection (2>&1, >&2, <&3, &>file, >|file) does not
# split. Sets SW_SEGMENTS, SW_INERT, SW_SUBST, SW_SUBST_EXEC, SW_SUBST_SEG and SW_LEX_UNSURE.
#
# A here-document is read twice. Each (joined) body line is a segment, so a guard reads it in its
# place among the others. And the whole body is added to SW_SUBST, with the index of the segment
# that opened it in SW_SUBST_SEG, so a guard reads it as a command of its own, with its quotes,
# separators and substitutions, as a shell running it would. Its SW_SUBST_EXEC says who reads it
# (see _sw_reader): "text" when the reader takes it as data (git commit -F -, gh pr create
# --body-file -), "file" when cat or tee only writes it out, where a later command could run it,
# and "body" when it goes to anything else (a shell, sudo -s, at, crontab, python3, timeout ...),
# which may run it now. SW_INERT marks the body lines the same way ("text", "file", or empty for
# body lines that may run and for every other segment), for checks that would misread prose.
#
# FEED 1 says the caller knows TEXT's output runs as commands, so every body may run, as when a
# segment outside the bodies may run its input (sw_inner's SW_FEEDS). FEED "data" says TEXT's
# output becomes one word of text (a double-quoted substitution). FEED "body" is TEXT run by a
# program, read like any command; it may not be shell at all (a Python script), so each
# substitution in it is read as "body" too. FEED "file" or "text" is TEXT read as a here-document
# body at that level: every segment, every here-document in it and every substitution in it is
# read at that level too, since none of them runs now.
sw_split() {
  local LC_ALL=C k all feeds=false segstart=0 lvl
  local -a body
  _SW_S="$1"; _SW_N=${#1}
  SW_SEGMENTS=(); _SW_BODY=(); _SW_SEP=(); _SW_LVL=(); SW_INERT=(); SW_SUBST=(); SW_SUBST_EXEC=(); SW_SUBST_SEG=(); SW_LEX_UNSURE=""
  _SW_HDTEXT=(); _SW_HDOPEN=()
  _sw_cmd 0 top
  case "${2:-0}" in
    file | text)
      for k in "${!SW_SEGMENTS[@]}"; do SW_INERT+=("$2"); done
      for k in "${!SW_SUBST_EXEC[@]}"; do SW_SUBST_EXEC[k]="$2"; done
      for k in "${!_SW_HDTEXT[@]}"; do
        SW_SUBST+=("${_SW_HDTEXT[k]}"); SW_SUBST_EXEC+=("$2"); SW_SUBST_SEG+=("${_SW_HDOPEN[k]}")
      done
      return 0 ;;
    body) for k in "${!SW_SUBST_EXEC[@]}"; do SW_SUBST_EXEC[k]=body; done ;;
    1) feeds=true ;;
  esac
  body=("${_SW_BODY[@]}"); all="${body[*]}"
  if [[ "$feeds" == false && -n "${all// /}" ]]; then
    for k in "${!SW_SEGMENTS[@]}"; do
      [[ -z "${body[k]}" ]] || continue
      sw_tokenize "${SW_SEGMENTS[k]}"; sw_inner
      if [[ "$SW_FEEDS" == true ]]; then feeds=true; break; fi
    done
  fi
  for k in "${!SW_SEGMENTS[@]}"; do
    if [[ -z "${body[k]}" || "$feeds" == true ]]; then SW_INERT+=(""); continue; fi
    _sw_reader $((body[k] - 1)) "${2:-0}"
    SW_INERT+=("$_SW_LEVEL")
  done
  for k in "${!_SW_HDTEXT[@]}"; do
    lvl=""
    if [[ "$feeds" == false ]]; then _sw_reader "${_SW_HDOPEN[k]}" "${2:-0}"; lvl="$_SW_LEVEL"; fi
    SW_SUBST+=("${_SW_HDTEXT[k]}"); SW_SUBST_EXEC+=("${lvl:-body}"); SW_SUBST_SEG+=("${_SW_HDOPEN[k]}")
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
# Here-string text (`<<< text`) is also kept in SW_HERESTR, because a shell given it runs it, and
# each file a redirection names (not a here-document's delimiter) in SW_REDIR, because a command
# may read it (git commit -F - < FILE). Sets SW_WORDS, SW_HERESTR and SW_REDIR.
sw_tokenize() {
  local LC_ALL=C
  local i c op word="" have=false lit=false drop="" saved_unsure="$SW_LEX_UNSURE"
  _SW_S="$1"; _SW_N=${#1}
  SW_WORDS=(); SW_HERESTR=(); SW_REDIR=()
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
        case "$op" in '<<<') drop=herestr ;; '<<') drop=delim ;; *) drop=target ;; esac ;;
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
    case "$drop" in herestr) SW_HERESTR+=("$word") ;; target) SW_REDIR+=("$word") ;; esac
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
# the segment has a shell that reads its commands from its input (no -c string and no script, -s,
# or the script /dev/stdin), as the command or behind another (timeout 5 bash), or source, at,
# batch, or sudo -s or -i with no command, as the command. SW_FEEDS is
# true when the segment may run what it reads: such a shell, xargs, or a shell whose -c string
# holds an expansion or xargs's {} (bash -c "$(cat)"). Sets SW_INNER, SW_INNER_KIND,
# SW_STDIN_SHELL and SW_FEEDS.
sw_inner() {
  local IFS=' '
  local -a w=(${SW_WORDS[@]+"${SW_WORDS[@]}"})
  local n=${#w[@]} i j b x seen operand stdin skipped cmdpos sub
  SW_INNER=(); SW_INNER_KIND=(); SW_STDIN_SHELL=false; SW_FEEDS=false
  _sw_cmdpos; cmdpos=$_SW_CMDPOS
  # sudo -s or sudo -i with no command starts a shell that reads its input.
  if [[ "$_SW_SUDO_SHELL" == true ]] && ((cmdpos < 0)); then
    for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" child; done
    SW_STDIN_SHELL=true; SW_FEEDS=true
    return 0
  fi
  for ((i = 0; i < n; i++)); do
    sw_bare "${w[i]}"; b="${SW_BARE##*/}"
    [[ "$b" == xargs ]] && SW_FEEDS=true
    # An option (-x/sh) is not a launcher.
    if [[ "${w[i]}" != -* && "${SW_SHELLS}su|runuser|script|" == *"|$b|"* ]]; then
      # A shell as the command, or anywhere later (behind timeout, xargs or find -exec). Only as
      # the command do the words after it certainly belong to it; elsewhere the scan goes on.
      seen=false; operand=false; stdin=false; skipped=0
      for ((j = i + 1; j < n; j++)); do
        x="${w[j]}"
        case "$x" in
          --command=* | -Command=*) x="${x#*=}"; _sw_add "$x" child; seen=done; break ;;
          --command | -Command | -command) seen=true ;;
          -c*[!A-Za-z]*) x="${x#-c}"; _sw_add "$x" child; seen=done; break ;;   # -c'git push': attached
          -*)
            [[ "$x" =~ ^-[A-Za-z]*c[A-Za-z]*$ ]] && seen=true
            [[ "$x" =~ ^-[A-Za-z]*s[A-Za-z]*$ ]] && stdin=true ;;
          *)
            if [[ "$seen" == true ]]; then _sw_add "$x" child; seen=done; break; fi
            # su and runuser take a user, and script a log file, as well as their -c.
            if [[ "$b" == su || "$b" == runuser || "$b" == script ]] && ((skipped < 1)); then
              skipped=$((skipped + 1)); continue
            fi
            # A script that is the shell's own input (sh /dev/stdin) is read from its input.
            case "$x" in /dev/stdin | /dev/fd/0 | /proc/self/fd/0) stdin=true ;; esac
            operand=true; break ;;
        esac
      done
      # A -c string built from its input (bash -c "$(cat)", xargs sh -c '{}') runs what it reads.
      if [[ "$seen" == done && ( "$x" == *'$'* || "$x" == *'`'* || "$x" == *'{}'* ) ]]; then SW_FEEDS=true; fi
      if [[ "$seen" != done ]] && [[ "$operand" == false || "$stdin" == true ]]; then
        for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" child; done
        SW_STDIN_SHELL=true; SW_FEEDS=true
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
          SW_STDIN_SHELL=true; SW_FEEDS=true
          return 0 ;;
        at | batch)
          # at and batch read the commands they run later from their input, unless -f names a file.
          for x in "${w[@]:i+1}"; do [[ "$x" == -f* ]] && return 0; done
          for x in ${SW_HERESTR[@]+"${SW_HERESTR[@]}"}; do _sw_add "$x" child; done
          SW_STDIN_SHELL=true; SW_FEEDS=true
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

# _sw_cmdpos: in the words of the last sw_tokenize, the index of the command word, past leading
# words, assignments, and sudo, doas or env with their options; -1 when there is none. Sets
# _SW_CMDPOS, and _SW_SUDO_SHELL when sudo or doas is given -s, -i, --shell or --login (with no
# command, that starts a shell that reads its input).
_sw_cmdpos() {
  local i x n=${#SW_WORDS[@]} wrap=false
  _SW_CMDPOS=-1; _SW_SUDO_SHELL=false
  for ((i = 0; i < n; i++)); do
    sw_bare "${SW_WORDS[i]}"; x="$SW_BARE"
    case "|$SW_LEADING_WORDS|" in *"|$x|"*) continue ;; esac
    case "$x" in
      sudo | doas) wrap=true; continue ;;
      '' | [A-Za-z_]*=* | env) continue ;;
      -u | -g | -h | -p | -C | -D | -r | -t | -U | -T | -S | --chdir | --unset | --split-string) i=$((i + 1)); continue ;;
      --shell | --login) [[ "$wrap" == true ]] && _SW_SUDO_SHELL=true; continue ;;
      -*) [[ "$wrap" == true && "$x" =~ ^-[A-Za-z]*[si] ]] && _SW_SUDO_SHELL=true; continue ;;
    esac
    _SW_CMDPOS=$i; return 0
  done
  return 0
}

# _sw_reader K FEED: who reads the here-document opened in segment K. Sets _SW_LEVEL:
#   "text" when git commit, tag or notes, or gh pr, issue, release or api, takes it as data, or
#          when cat passes it into a double-quoted substitution (FEED "data"), whose output is
#          one word of text;
#   "file" when cat or tee only writes it out, to a file or the terminal, where it does not run
#          now but a later command could run it;
#   ""     for anything else, which may run it (sh, sudo -s, at, crontab, python3, timeout ...).
# Through a pipe, the command after it reads what cat or tee passes on. Each segment's answer is
# kept in _SW_LVL (reset by sw_split), so a long pipeline is walked once.
_sw_reader() {
  local j=$1 n=${#SW_SEGMENTS[@]} lvl="" v
  local -a seen=()
  while :; do
    if [[ -n "${_SW_LVL[j]+set}" ]]; then lvl="${_SW_LVL[j]}"; break; fi
    seen+=("$j")
    _sw_level1 "$j" "${2:-0}"
    [[ "$_SW_L1" == next ]] || { lvl="$_SW_L1"; break; }
    for ((j = j + 1; j < n; j++)); do
      [[ -z "${_SW_BODY[j]}" && -n "${SW_SEGMENTS[j]//[[:space:]]/}" ]] && break
    done
    ((j < n)) || { lvl=""; break; }
  done
  for v in ${seen[@]+"${seen[@]}"}; do _SW_LVL[v]="$lvl"; done
  _SW_LEVEL="$lvl"
  return 0
}

# _sw_level1 K FEED: segment K on its own as the reader of a here-document. Sets _SW_L1 to "text",
# "file" or "" as for _sw_reader, or "next" when cat or tee passes it on through a pipe.
_sw_level1() {
  local b sub x m
  _SW_L1=""
  sw_tokenize "${SW_SEGMENTS[$1]}"; _sw_cmdpos
  ((_SW_CMDPOS >= 0)) || return 0
  sw_bare "${SW_WORDS[_SW_CMDPOS]}"; b="${SW_BARE##*/}"
  case "$b" in
    git | gh)
      # The subcommand: the first word after the program's own options. A configured alias
      # (git -c alias.x='!sh') may run its input.
      sub=""
      for ((m = _SW_CMDPOS + 1; m < ${#SW_WORDS[@]}; m++)); do
        x="${SW_WORDS[m]}"
        case "$x" in
          -c* | --config-env*) return 0 ;;
          -C | --git-dir | --work-tree | --namespace | --exec-path | -R | --repo) m=$((m + 1)) ;;
          -*) ;;
          *) sub="$x"; break ;;
        esac
      done
      case "$b:$sub" in
        git:commit | git:tag | git:notes | gh:pr | gh:issue | gh:release | gh:api) _SW_L1=text ;;
      esac ;;
    cat | tee)
      # tee >(sh) runs what it writes.
      [[ "${SW_SEGMENTS[$1]}" != *'>('* ]] || return 0
      if [[ "${_SW_SEP[$1]}" == pipe ]]; then _SW_L1=next
      elif [[ "$b" == cat && "${2:-0}" == data ]]; then _SW_L1=text
      else _SW_L1=file; fi ;;
  esac
  return 0
}

# sw_lines TEXT: the lines of TEXT that are not empty, in SW_LINES, split in one pass with no
# subshell, no temporary file and no globbing.
sw_lines() {
  local IFS=$'\n' noglob=false
  [[ "$-" == *f* ]] && noglob=true
  set -f
  # shellcheck disable=SC2206 # split on newlines only, with globbing off
  SW_LINES=($1)
  [[ "$noglob" == true ]] || set +f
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
