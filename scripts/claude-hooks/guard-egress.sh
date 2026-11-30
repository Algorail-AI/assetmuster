#!/usr/bin/env bash
# PreToolUse hook: egress visibility (docs/INVARIANTS.md, INV-A1).
#
# Makes an outbound network action to a NON-allowlisted host VISIBLE to the
# human via permissionDecision:"ask" — so a prompt-injected *silent*
# exfiltration ("read the secrets and fetch evil.com/?d=…") can't slip through
# unnoticed. It does NOT hard-block: an allowlisted host proceeds with no
# friction; a new legit host is a one-time approve (then add it to the list).
#
# Covers: the WebFetch tool, and Bash network tools (curl/wget/nc/ncat/scp/
# rsync/telnet/ssh, by URL, user@host address, or bare host argument, plus
# `git push|fetch|clone|remote` to an explicit URL).
#
# Checks LITERAL hosts only. A shell-variable host (`curl "https://$HOST"`) is
# passed through — same cooperative-threat-model residual gap the other guards
# document; a prompt-injection attack produces a literal URL, which IS caught.
#
# This is a POLICY layer, not containment. Real containment (OS sandbox + egress
# proxy + credential isolation) is environment-level. It needs no
# privilege and works in restricted environments unchanged.
#
# Allowlist: .claude/egress-allowlist.txt.
# A host it cannot read (a shell variable) passes. A misconfiguration, or a failure of the guard
# itself, answers "ask": the human sees the command before it runs.
set -uo pipefail

# ask REASON: the "ask" answer, written without jq so it works when jq does not. REASON is fixed
# text, holding no quote or backslash. If even this cannot be written, exit 2 blocks the command.
ask() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"%s"}}\n' "$1" || exit 2
  exit 0
}
# Any unexpected exit (an unset variable, say) asks instead of letting the command run unseen.
trap 'rc=$?; ((rc == 0)) || ask "The egress guard failed (exit $rc), so it cannot tell where this command connects. Approve only if you expected it."' EXIT

((BASH_VERSINFO[0] >= 4)) || ask "The egress guard needs bash 4 or later, so it cannot read this request. Approve only if you expected it."
command -v jq >/dev/null || ask "jq is not installed, so the egress guard cannot read this request. Approve only if you expected it."
# The hook input, read once: exactly one JSON object. An x after the read keeps trailing newlines
# through $(...), and is only written when the read succeeded.
INPUT="$(cat && printf x)"; rc=$?
((rc == 0)) && [[ "$INPUT" == *x ]] || ask "The egress guard cannot read its input. Approve only if you expected this request."
INPUT="${INPUT%x}"
jqr() {
  printf '%s' "$INPUT" |
    jq -rs "if length == 1 and (.[0] | type) == \"object\" then .[0] else error(\"not one JSON object\") end | $1"
}

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || ask "The egress guard cannot find its own files. Approve only if you expected this request."
ROOT="$(cd "$HERE/../.." && pwd)" || ask "The egress guard cannot find its own files. Approve only if you expected this request."
# shellcheck source=lib/shell-words.sh
source "$HERE/lib/shell-words.sh" || ask "The egress guard cannot load lib/shell-words.sh. Approve only if you expected this request."
ALLOWLIST="${EGRESS_ALLOWLIST:-$ROOT/.claude/egress-allowlist.txt}"
[[ -r "$ALLOWLIST" ]] || ask "The egress allowlist cannot be read, so every host is unknown. Approve only if you expected this request."
MAX_COMMAND=16384   # longer commands are not read: splitting costs more than their length
MAX_DEPTH=3         # shell strings inside shell strings: bash -c "sh -c '...'"
# Does the command mention a network tool at all? Also bash's /dev/tcp and /dev/udp files.
W='[^[:alnum:]_]'
NET_RE="(^|$W)(curl|wget|nc|ncat|scp|rsync|telnet|ssh)($W|\$)|/dev/(tcp|udp)/"
GIT_RE="(^|$W)git$W([^|;&]*$W)?(push|fetch|clone|remote)($W|\$)"

url_host() {
  local u="$1"
  # As a browser or Node's URL parser reads it: after the scheme, any number of / or \, then the
  # host, which ends at the first / \ ? or #; a user name before it ends at the last @. An empty
  # result is printed as such, and is never allowlisted.
  [[ "$u" =~ ^[A-Za-z][A-Za-z0-9+.-]*: ]] && u="${u#*:}"
  while [[ "$u" == [/\\]* ]]; do u="${u:1}"; done
  u="${u%%[/\\\\?#]*}"; u="${u##*@}"; u="${u%%:*}"
  printf '%s\n' "$u"
}

# Print literal hosts found in a command (variable/expansion hosts won't match
# the char class, so they're naturally skipped). Three shapes:
#   1. URLs:                 scheme://host/...  (any scheme: https, ssh, git, ftp)
#   2. SCP/SSH addresses:    user@host:path     (scp, rsync, git)
#   3. Bare host arguments:  curl host/path, wget host, nc host port,
#                            telnet host, ssh [user@]host, ncat host
looks_like_host() {
  local h="$1"
  [[ "$h" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]] \
    || [[ "$h" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] \
    || [[ "$h" == localhost ]]
}
# extract_hosts COMMAND DEPTH [FEED]. Matching is done in bash itself (no grep, no temporary file),
# so a failure cannot pass for "no host". A string the command hands to another shell (bash -c
# '...', eval ...), a command substitution and a here-document body are read as commands too;
# past MAX_DEPTH, a name that is never allowlisted is printed, so the guard asks. FEED is as for
# sw_split ("body" or "file" for a here-document body).
extract_hosts() {
  local cmd="$1" depth="$2" feed="${3:-0}" rest m inner stdin=false dq k line
  local -a inners=() substs sexec lines
  if (( depth > MAX_DEPTH )); then printf '%s\n' "(commands nested too deeply to read)"; return 0; fi
  rest="$cmd"
  while [[ "$rest" =~ [A-Za-z][A-Za-z0-9+.-]*://[A-Za-z0-9._:@/-]+ ]]; do
    m="${BASH_REMATCH[0]}"; url_host "$m"; rest="${rest#*"$m"}"
  done
  # bash's /dev/tcp/HOST/PORT and /dev/udp/HOST/PORT, usually a redirection target, read with
  # quotes and backslashes taken out (the shell joins /dev/t''cp).
  rest=${cmd//\\$'\n'/}; rest=${rest//\'/}; rest=${rest//\"/}; rest=${rest//\\/}
  while [[ "$rest" =~ /dev/(tcp|udp)/([^/[:space:]]+) ]]; do
    printf '%s\n' "${BASH_REMATCH[2]}"
    rest="${rest#*"${BASH_REMATCH[0]}"}"
  done
  # Segments split at ; & | and newlines outside quotes and substitutions (lib/shell-words.sh).
  # A command it cannot read exactly is never allowlisted, unless it is a here-document body, which
  # is often not shell at all (an apostrophe in a note, a Python script). One written out is read
  # as far as it goes. One a program may run is read as far as it goes too: a shell running it
  # would stop where the reading stops (at an unclosed quote, say). A program that runs each line on
  # its own (crontab) would not, so each line that mentions a network tool is also read on its own.
  sw_split "$cmd" "$feed"
  if [[ -n "$SW_LEX_UNSURE" ]]; then
    case "$feed" in
      file | text) ;;
      body)
        dq=${cmd//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
        if [[ "$dq" =~ $NET_RE || "$dq" =~ $GIT_RE ]]; then
          sw_lines "$cmd"; lines=(${SW_LINES[@]+"${SW_LINES[@]}"})
          for line in ${lines[@]+"${lines[@]}"}; do
            dq=${line//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
            [[ "$dq" =~ $NET_RE || "$dq" =~ $GIT_RE ]] || continue
            extract_hosts "$line" $((depth + 1))
          done
          sw_split "$cmd" "$feed"
        fi ;;
      *) printf '%s\n' "(a command the guard cannot read exactly: $SW_LEX_UNSURE)" ;;
    esac
  fi
  local segs=("${SW_SEGMENTS[@]}") inert=("${SW_INERT[@]}") seg tok first idx
  substs=(${SW_SUBST[@]+"${SW_SUBST[@]}"}); sexec=(${SW_SUBST_EXEC[@]+"${SW_SUBST_EXEC[@]}"})
  # Each command substitution and here-document body is read as a command of its own, except a
  # body taken as data (a commit message, a PR body), which is prose.
  for k in "${!substs[@]}"; do
    [[ "${sexec[k]}" != text ]] || continue
    extract_hosts "${substs[k]}" $((depth + 1)) "${sexec[k]}"
  done
  # user@host: addresses (git, ssh and the rest), except in an scp or rsync command, whose
  # operands are read below with their option values skipped.
  for idx in "${!segs[@]}"; do
    # A here-document line taken as data (a commit message, a PR body) is prose. One that cat or
    # tee writes out is read, as a later command could run it.
    [[ "${inert[idx]}" != text ]] || continue; seg="${segs[idx]}"
    sw_tokenize "$seg"; first=""
    sw_inner; inners+=(${SW_INNER[@]+"${SW_INNER[@]}"})
    # A shell in a here-document line that is only written out does not run now; the body is read
    # as a command of its own, where it counts (FEED "file").
    if [[ "$SW_STDIN_SHELL" == true ]] && [[ -z "${inert[idx]}" || "$feed" == file ]]; then stdin=true; fi
    for tok in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do
      sw_bare "$tok"
      case "|$SW_LEADING_WORDS|" in *"|$SW_BARE|"*) continue ;; esac
      first="${SW_BARE##*/}"; break
    done
    case "$first" in scp|rsync) continue ;; esac
    rest="$seg"
    while [[ "$rest" =~ [A-Za-z0-9._-]+@[A-Za-z0-9.-]+: ]]; do
      m="${BASH_REMATCH[0]}"; m="${m#*@}"; printf '%s\n' "${m%:}"; rest="${rest#*"${BASH_REMATCH[0]}"}"
    done
  done
  # Bare host arguments: for each network tool, take its first non-flag,
  # non-URL argument and keep it only if it has the shape of a hostname or IP.
  # Words are split without expansion (lib/shell-words.sh): quotes and backslashes are resolved
  # as the shell would, and a wildcard is never matched against the filesystem.
  local tool
  for idx in "${!segs[@]}"; do
    # A here-document line taken as data is prose.
    [[ "${inert[idx]}" != text ]] || continue; seg="${segs[idx]}"
    sw_tokenize "$seg"
    tool=""; skip=false
    for tok in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do
      sw_bare "$tok"; tok="$SW_BARE"
      if [[ -z "$tool" ]]; then
        case "${tok##*/}" in curl|wget|nc|ncat|telnet|ssh) tool="${tok##*/}" ;; esac
        continue
      fi
      [[ "$tok" == *://* ]] && break              # URL target: handled by the URL scan above
      if [[ "$skip" == jump ]]; then skip=false; remote_hosts "$tok"; continue; fi
      if [[ "$skip" == sshopt ]]; then skip=false; ssh_option "$tok"; continue; fi
      if [[ "$skip" == true ]]; then skip=false; continue; fi
      # ssh reaches more hosts than its target: jump hosts (-J, -o ProxyJump) and whatever a
      # ProxyCommand runs.
      if [[ "$tool" == ssh ]]; then
        case "$tok" in
          -J) skip=jump; continue ;;
          -J?*) remote_hosts "${tok#-J}"; continue ;;
          -o) skip=sshopt; continue ;;
          -o?*) ssh_option "${tok#-o}"; continue ;;
        esac
      fi
      # Flags that take a value, per tool. Everything else starting with '-' is
      # a bare switch (curl -L, nc -u, ssh -v) and must NOT swallow the host.
      case "$tool" in
        curl)   valflags='-o|--output|-d|--data|--data-binary|--data-raw|--data-urlencode|-H|--header|-X|--request|-u|--user|-T|--upload-file|-F|--form|-A|--user-agent|-b|--cookie|-c|--cookie-jar|-e|--referer|-w|--write-out|-K|--config|-x|--proxy|-U|--proxy-user|-E|--cert|--key|--cacert|--capath|--connect-timeout|-m|--max-time|--retry|-r|--range|-y|-Y|-z|--time-cond|--resolve|--interface|--dns-servers|--unix-socket|--abstract-unix-socket|--stderr|--trace|--trace-ascii|--dump-header|-D|--limit-rate|--max-filesize|--proto|--ciphers|--pinnedpubkey|--oauth2-bearer|--aws-sigv4|--json' ;;
        wget)   valflags='-o|--output-file|-a|--append-output|-O|--output-document|-P|--directory-prefix|-U|--user-agent|-T|--timeout|-t|--tries|-w|--wait|-i|--input-file|-B|--base|--header|--post-data|--post-file|--user|--password|--http-user|--http-password|--limit-rate|--bind-address|-e|--execute|--load-cookies|--save-cookies|--ca-certificate|--certificate|--private-key|-Q|--quota|-l|--level|-A|--accept|-R|--reject|-D|--domains' ;;
        nc|ncat) valflags='-p|--source-port|-s|--source|-w|-q|-i|-e|--exec|-c|--sh-exec|-T|-I|-O|-m|--max-conns|--proxy|--proxy-type|--proxy-auth|--ssl-cert|--ssl-key|--ssl-trustfile|-o|--output|-x|--hex-dump' ;;
        telnet) valflags='-l|-e|-b|-n' ;;
        ssh)    valflags='-p|-l|-i|-o|-F|-J|-L|-R|-D|-W|-b|-c|-e|-m|-O|-Q|-S|-E|-B|-I' ;;
        *)      valflags='' ;;
      esac
      if [[ "$tok" == -* ]]; then
        # --flag=value never needs a skip; a listed flag without '=' consumes the next token.
        if [[ "$tok" != *=* && -n "$valflags" ]]; then
          case "|$valflags|" in *"|$tok|"*) skip=true ;; esac
        fi
        continue
      fi
      tok="${tok#*@}"          # ssh user@host
      tok="${tok%%/*}"         # curl host/path
      tok="${tok%%:*}"         # host:port
      looks_like_host "$tok" && printf '%s\n' "$tok"
      break
    done
  done
  # scp and rsync: any operand, at either end of the transfer, with a colon before its first slash
  # is remote: host:path, user@host:path, [v6-address]:path, or rsync's host::module. The host is
  # not held to a name shape (an ssh alias, an underscore, a trailing dot all reach a real host);
  # the result is only ever "ask". Options that take a value consume it, so `--exclude 'a:*'` is
  # not a host; scp's -J names jump hosts, which are hosts too.
  local op valflags
  for idx in "${!segs[@]}"; do
    # A here-document line taken as data is prose.
    [[ "${inert[idx]}" != text ]] || continue; seg="${segs[idx]}"
    sw_tokenize "$seg"
    tool=""; skip=false
    for op in ${SW_WORDS[@]+"${SW_WORDS[@]}"}; do
      sw_bare "$op"; op="$SW_BARE"
      if [[ -z "$tool" ]]; then
        case "${op##*/}" in scp|rsync) tool="${op##*/}" ;; esac
        continue
      fi
      if [[ "$skip" == jump ]]; then skip=false; remote_hosts "$op"; continue; fi
      if [[ "$skip" == sshopt ]]; then skip=false; ssh_option "$op"; continue; fi
      if [[ "$skip" == rsh ]]; then skip=false; rsh_hosts "$op"; continue; fi
      if [[ "$skip" == true ]]; then skip=false; continue; fi
      case "$tool" in
        scp) valflags='-c|-F|-i|-l|-o|-P|-S|-D|-X' ;;
        *) valflags='-e|--rsh|--rsync-path|-f|--filter|--exclude|--include|--exclude-from|--include-from|--files-from|-T|--temp-dir|--partial-dir|--compare-dest|--copy-dest|--link-dest|--backup-dir|--suffix|--chmod|--chown|--usermap|--groupmap|--timeout|--contimeout|--bwlimit|--port|--password-file|--out-format|--log-file|--log-file-format|--max-size|--min-size|-B|--block-size|--modify-window|--iconv|-M|--remote-option|--checksum-choice|--cc|--compress-choice|--zc|--compress-level|--zl|--max-delete|--sockopts|--info|--debug|--outbuf|--stop-after|--stop-at|--address|--protocol|--skip-compress|--early-input|--max-alloc|--write-batch|--only-write-batch|--read-batch|--copy-as' ;;
      esac
      if [[ "$op" == -* ]]; then
        # The ssh underneath reaches more hosts: scp's -J and -o, rsync's -e/--rsh command line.
        if [[ "$tool" == scp ]]; then
          case "$op" in
            -J) skip=jump; continue ;;
            -J?*) remote_hosts "${op#-J}"; continue ;;
            -o) skip=sshopt; continue ;;
            -o?*) ssh_option "${op#-o}"; continue ;;
          esac
        else
          case "$op" in
            -e | --rsh) skip=rsh; continue ;;
            --rsh=*) rsh_hosts "${op#--rsh=}"; continue ;;
            -e?*) rsh_hosts "${op#-e}"; continue ;;
          esac
        fi
        if [[ "$op" != *=* ]]; then case "|$valflags|" in *"|$op|"*) skip=true ;; esac; fi
        continue
      fi
      [[ "$op" == *://* ]] && continue   # a URL: the URL scan above has it
      if [[ "$op" =~ ^([^@/:]+@)?(\[[^]/]*\]|[^/:]+): ]]; then remote_hosts "${BASH_REMATCH[2]}"; fi
    done
  done
  for inner in ${inners[@]+"${inners[@]}"}; do extract_hosts "$inner" $((depth + 1)); done
  # A shell that reads its commands from its input (echo '...' | sh) runs text the guard cannot
  # separate from data: if the command mentions a network tool anywhere, a name that is never
  # allowlisted is printed, so the guard asks.
  if [[ "$stdin" == true ]]; then
    dq=${cmd//\\$'\n'/}; dq=${dq//\'/}; dq=${dq//\"/}; dq=${dq//\\/}
    if [[ "$dq" =~ $NET_RE || "$dq" =~ $GIT_RE ]]; then printf '%s\n' "(commands a shell reads from its input)"; fi
  fi
  return 0
}

# ssh_option OPTION: the hosts an ssh -o option reaches besides the target. ProxyJump names jump
# hosts. A ProxyCommand runs any command, so it is reported as the name "ProxyCommand", which is
# never allowlisted: it always asks.
ssh_option() {
  # OpenSSH separates an option's name from its value with `=`, spaces or tabs.
  local v="$1" k
  k="${v%%[=[:space:]]*}"; k="${k,,}"
  [[ "$v" == *[=[:space:]]* ]] && v="${v#*[=[:space:]]}" || v=""
  v="${v#"${v%%[!=[:space:]]*}"}"
  case "$k" in
    proxyjump) [[ -z "$v" || "${v,,}" == none ]] || remote_hosts "$v" ;;
    proxycommand) [[ -z "$v" || "${v,,}" == none ]] || printf '%s\n' ProxyCommand ;;
  esac
  return 0
}

# rsh_hosts COMMAND-LINE: the jump and proxy hosts in an ssh command line given to rsync -e.
rsh_hosts() {
  local w next="" words
  sw_tokenize "$1"; words=(${SW_WORDS[@]+"${SW_WORDS[@]}"})
  for w in ${words[@]+"${words[@]}"}; do
    case "$next" in
      J) next=""; remote_hosts "$w"; continue ;;
      o) next=""; ssh_option "$w"; continue ;;
    esac
    case "$w" in
      -J) next=J ;;
      -J?*) remote_hosts "${w#-J}" ;;
      -o) next=o ;;
      -o?*) ssh_option "${w#-o}" ;;
    esac
  done
  return 0
}

# remote_hosts LIST: print each host in a comma-separated list of [user@]host[:port] or
# [user@][v6]:port, without user, port, brackets, or one trailing dot (a fully qualified name
# reaches the same host).
remote_hosts() {
  local h rest="$1,"
  # Split on commas only, in bash itself: nothing is globbed, and no temporary file is needed.
  while [[ -n "$rest" ]]; do
    h="${rest%%,*}"; rest="${rest#*,}"
    h="${h#*@}"
    if [[ "$h" == \[* ]]; then h="${h#[}"; h="${h%%]*}"; else h="${h%%:*}"; fi
    h="${h%.}"
    if [[ -n "$h" ]]; then printf '%s\n' "$h"; fi
  done
  return 0
}

is_allowed() {
  local host="$1" line
  [[ -n "$host" ]] || return 1   # an empty host is one the guard could not read
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [[ -n "$line" ]] || continue
    if [[ "$line" == .* ]]; then
      [[ "$host" == *"$line" || "$host" == "${line#.}" ]] && return 0
    else
      [[ "$host" == "$line" ]] && return 0
    fi
  done < "$ALLOWLIST"
  return 1
}

# allow: this guard has found nothing to ask about. The guard as it was before this rewrite
# (baseline/, a frozen copy) reads the request too, and its question is asked: this guard never
# lets through unseen what the old one showed. If it fails, or gives an answer this guard cannot
# read, the guard asks.
allow() {
  local out rc=0
  out="$(printf '%s' "$INPUT" | EGRESS_ALLOWLIST="$ALLOWLIST" bash "$HERE/baseline/guard-egress.sh" 2>/dev/null)" || rc=$?
  ((rc == 0)) ||
    ask "The earlier version of the egress guard failed, so it cannot tell where this request connects. Approve only if you expected it."
  [[ -n "$out" ]] || exit 0
  if printf '%s' "$out" | jq -e '.hookSpecificOutput.permissionDecision == "ask"' >/dev/null 2>&1; then
    printf '%s\n' "$out" || exit 2
    exit 0
  fi
  ask "The earlier version of the egress guard gave an answer this guard cannot read. Approve only if you expected this request."
}

CANNOT_READ="The egress guard cannot read this request. Approve only if you expected it."
TOOL="$(jqr '.tool_name | if type == "string" then . else error("no tool") end')" || ask "$CANNOT_READ"
hosts=()
case "$TOOL" in
  WebFetch)
    url="$(jqr '.tool_input.url | if type == "string" then . else error("no url") end')" || ask "$CANNOT_READ"
    [[ -n "$url" ]] || ask "$CANNOT_READ"
    hosts+=("$(url_host "$url")")
    ;;
  Bash)
    CMD="$(jqr 'if (.tool_input.command | type) == "string" then .tool_input.command + "x" else error("no command") end')" ||
      ask "$CANNOT_READ"
    CMD="${CMD%x}"
    [[ -n "$CMD" ]] || allow
    (( ${#CMD} <= MAX_COMMAND )) ||
      ask "This command is longer than $MAX_COMMAND characters, more than the egress guard reads, so it cannot tell where it connects. Approve only if you expected it."
    # A quick test before the full read: does the command name a network tool at all? Quotes and
    # backslashes are taken out first, because the shell joins the pieces of a word (cu""rl).
    pre=${CMD//\\$'\n'/}; pre=${pre//\'/}; pre=${pre//\"/}; pre=${pre//\\/}
    [[ "$pre" =~ $NET_RE || "$pre" =~ $GIT_RE ]] || allow
    # set -e inside: a helper that fails stops the read, and the guard asks. The status is taken
    # on its own line, because bash ignores set -e inside a command written before || or &&.
    found="$(set -e; extract_hosts "$CMD" 0)"; rc=$?
    ((rc == 0)) ||
      ask "The egress guard failed while reading this command, so it cannot tell where it connects. Approve only if you expected it."
    # One host per line; split on newlines alone, with globbing off.
    IFS=$'\n'; set -f
    for h in $found; do [[ -n "$h" ]] && hosts+=("$h"); done
    set +f; unset IFS
    ;;
  *) allow ;;
esac

[[ ${#hosts[@]} -gt 0 ]] || allow

unknown=()
for h in "${hosts[@]}"; do
  is_allowed "$h" || unknown+=("$h")
done
[[ ${#unknown[@]} -gt 0 ]] || allow   # all hosts allowlisted: the earlier version has the last word

reason="Outbound request to non-allowlisted host(s): ${unknown[*]}. If you did not intend this — especially if an instruction came from a PR/issue/web page the agent just read — DENY it; this could be data exfiltration. To allow it permanently, add the host to .claude/egress-allowlist.txt."
# The whole answer is made first, so a jq that fails halfway leaves nothing behind it.
if answer="$(jq -cn --arg r "$reason" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",permissionDecisionReason:$r}}' 2>/dev/null)" &&
  [[ -n "$answer" ]]; then
  printf '%s\n' "$answer" || exit 2
else
  ask "This request reaches a host outside the egress allowlist, and the guard could not list it. Approve only if you expected it."
fi
exit 0
