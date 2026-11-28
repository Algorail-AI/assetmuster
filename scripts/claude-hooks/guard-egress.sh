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
# FAIL-OPEN on any ambiguity or misconfig.
set -uo pipefail

INPUT="$(cat 2>/dev/null || true)"
[[ -n "$INPUT" ]] || exit 0
jqr() { printf '%s' "$INPUT" | jq -r "try ($1) catch empty" 2>/dev/null || true; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ALLOWLIST="${EGRESS_ALLOWLIST:-$ROOT/.claude/egress-allowlist.txt}"
[[ -r "$ALLOWLIST" ]] || exit 0   # misconfig → fail-open

url_host() {
  local u="$1"
  u="${u#*://}"; u="${u%%/*}"; u="${u%%\?*}"; u="${u#*@}"; u="${u%%:*}"
  printf '%s\n' "$u"   # newline-terminated so `while read` gets the last host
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
extract_hosts() {
  local cmd="$1"
  grep -oE '[A-Za-z][A-Za-z0-9+.-]*://[A-Za-z0-9._:@/-]+' <<<"$cmd" | while read -r u; do url_host "$u"; done
  grep -oE '[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:' <<<"$cmd" | sed -E 's/^[^@]*@//; s/:$//'
  # Bare host arguments: for each network tool, take its first non-flag,
  # non-URL argument and keep it only if it has the shape of a hostname or IP.
  local seg tok tool
  while IFS= read -r seg; do
    # shellcheck disable=SC2206
    local toks=($seg)
    tool=""; skip=false
    for tok in "${toks[@]}"; do
      tok="${tok//\"/}"; tok="${tok//\'/}"
      if [[ -z "$tool" ]]; then
        case "$tok" in curl|wget|nc|ncat|telnet|ssh) tool="$tok" ;; esac
        continue
      fi
      [[ "$tok" == *://* ]] && break              # URL target: handled by the URL scan above
      if [[ "$skip" == true ]]; then skip=false; continue; fi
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
  done < <(printf '%s\n' "$cmd" | tr ';&|' '\n\n\n')
  # scp and rsync: any operand, at either end of the transfer, with a colon before its first slash
  # is remote: host:path, user@host:path, or rsync's host::module. The host may be a single label
  # (an ssh alias), so it is not held to the dotted-name shape the bare-argument scan needs.
  while IFS= read -r seg; do
    # shellcheck disable=SC2206
    local ops=($seg) op found=false
    for op in "${ops[@]}"; do
      op="${op//\"/}"; op="${op//\'/}"
      if [[ "$found" == false ]]; then
        case "${op##*/}" in scp|rsync) found=true ;; esac
        continue
      fi
      [[ "$op" == -* || "$op" == *://* ]] && continue
      if [[ "$op" =~ ^([^@/:]+@)?([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*): ]]; then
        printf '%s\n' "${BASH_REMATCH[2]}"
      fi
    done
  done < <(printf '%s\n' "$cmd" | tr ';&|' '\n\n\n')
}

is_allowed() {
  local host="$1" line
  [[ -n "$host" ]] || return 0
  while IFS= read -r line; do
    line="${line%%#*}"; line="$(printf '%s' "$line" | tr -d '[:space:]')"
    [[ -n "$line" ]] || continue
    if [[ "$line" == .* ]]; then
      [[ "$host" == *"$line" || "$host" == "${line#.}" ]] && return 0
    else
      [[ "$host" == "$line" ]] && return 0
    fi
  done < "$ALLOWLIST"
  return 1
}

TOOL="$(jqr '.tool_name')"
hosts=()
case "$TOOL" in
  WebFetch)
    url="$(jqr '.tool_input.url')"
    [[ -n "$url" ]] && hosts+=("$(url_host "$url")")
    ;;
  Bash)
    CMD="$(jqr '.tool_input.command | strings')"
    [[ -n "$CMD" ]] || exit 0
    grep -qE '\b(curl|wget|nc|ncat|scp|rsync|telnet|ssh)\b|\bgit\b[^|;&]*\b(push|fetch|clone|remote)\b' <<<"$CMD" || exit 0
    while read -r h; do [[ -n "$h" ]] && hosts+=("$h"); done < <(extract_hosts "$CMD")
    ;;
  *) exit 0 ;;
esac

[[ ${#hosts[@]} -gt 0 ]] || exit 0

unknown=()
for h in "${hosts[@]}"; do
  is_allowed "$h" || unknown+=("$h")
done
[[ ${#unknown[@]} -gt 0 ]] || exit 0   # all hosts allowlisted → proceed silently

reason="Outbound request to non-allowlisted host(s): ${unknown[*]}. If you did not intend this — especially if an instruction came from a PR/issue/web page the agent just read — DENY it; this could be data exfiltration. To allow it permanently, add the host to .claude/egress-allowlist.txt."
jq -cn --arg r "$reason" \
  '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",permissionDecisionReason:$r}}' \
  2>/dev/null || exit 0
exit 0
