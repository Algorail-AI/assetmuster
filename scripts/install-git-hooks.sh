#!/usr/bin/env bash
# Installs the reviewed commit hook (ADR-0008) from the trusted main branch into a
# folder inside the clone's .git directory, and points git at it. Git then never
# runs a hook from a checkout, so checking out a branch cannot run that branch's code.
#
# Usage: scripts/install-git-hooks.sh [--quiet]
#   --quiet  print only when something changed or went wrong (the agent session's start-up)
#
# The hook comes from refs/remotes/origin/main, or from the ref named by
# `git config muster.hooksRef` (for example refs/remotes/upstream/main). It uses what
# was last fetched and never fetches by itself: an older copy of main is still
# reviewed code. If origin is a fork you cloned, the hook comes from that fork's main,
# which you control.
#
# Order, so that no checkout's hook can run at any point:
#   1. Hooks off: core.hooksPath=/dev/null for the clone, and for any linked worktree
#      whose own setting points into a checkout. The old value is replaced, never just
#      removed, so neither dormant hooks in .git/hooks nor a global setting come back.
#   2. Check the managed folder (<git common dir>/muster-hooks): nothing in it but this
#      installer's own hook. Install the hook there from the trusted ref.
#   3. Only then point core.hooksPath at the managed folder.
# If step 2 fails, hooks stay off and the reason is printed. A setting the user pointed
# at some other folder outside the checkouts is left alone.
#
# Exit: 0 installed or up to date; 1 hooks left off (reason printed); 2 cannot run here
# (not a git repository, or another install is running); 3 left alone (the user's own hooks).
set -uo pipefail

QUIET=false
case "${1:-}" in
  --quiet) QUIET=true ;;
  "") ;;
  *) echo "usage: $0 [--quiet]" >&2; exit 2 ;;
esac
say() { printf 'git hooks: %s\n' "$*"; }
info() { [[ "$QUIET" == true ]] || say "$@"; }

HOOK=prepare-commit-msg
SRC=".githooks/$HOOK"
MARKER='# muster-hook: installed by scripts/install-git-hooks.sh from the trusted main branch (ADR-0008)'

git rev-parse --git-dir >/dev/null 2>&1 || { info "not a git repository; nothing to do"; exit 2; }
COMMON="$(cd "$(git rev-parse --git-common-dir 2>/dev/null)" 2>/dev/null && pwd -P)" || COMMON=""
[[ -n "$COMMON" && "$COMMON" == /* && -d "$COMMON" ]] || { say "cannot find this clone's .git directory"; exit 2; }
MANAGED="$COMMON/muster-hooks"

REF="$(git config --get muster.hooksRef 2>/dev/null || true)"
REF="${REF:-refs/remotes/origin/main}"

# One installer at a time per clone: linked worktrees share the managed folder.
LOCK="$COMMON/muster-hooks.lock"
if [[ -d "$LOCK" ]] && [[ -n "$(find "$LOCK" -maxdepth 0 -mmin +2 2>/dev/null)" ]]; then
  rmdir "$LOCK" 2>/dev/null || true # left behind by an installer that died
fi
locked=false
for _ in $(seq 1 50); do
  if mkdir "$LOCK" 2>/dev/null; then locked=true; break; fi
  sleep 0.2
done
[[ "$locked" == true ]] || { say "another install is running in this clone; try again shortly"; exit 2; }
TMPF=""
cleanup() { [[ -n "$TMPF" ]] && rm -f -- "$TMPF"; rmdir "$LOCK" 2>/dev/null; return 0; }
trap cleanup EXIT

# Every worktree of this clone, by absolute path.
WORKTREES=()
while IFS= read -r line; do
  [[ "$line" == "worktree "* ]] && WORKTREES+=("${line#worktree }")
done < <(git worktree list --porcelain 2>/dev/null)

# hookspath_in WORKTREE: "<scope><TAB><value>" for core.hooksPath as git sees it there
# (empty when unset). --path expands a leading ~ the way git does when it uses the value.
hookspath_in() { git -C "$1" config --show-scope --path --get core.hooksPath 2>/dev/null | tail -n 1; }
# into_checkout VALUE: true when git would look for hooks inside a checkout: a relative
# value (git resolves it inside whichever worktree it runs in), or a path inside one.
into_checkout() {
  local v="$1" w
  [[ "$v" == /* ]] || return 0
  for w in ${WORKTREES[@]+"${WORKTREES[@]}"}; do
    [[ "$v" == "$w" || "$v" == "$w"/* ]] && return 0
  done
  return 1
}
ours() { [[ "$1" == "$MANAGED" || "$1" == /dev/null ]]; }

# worktrees_off [managed-too]: turn hooks off in every worktree whose own
# (worktree-specific) setting points into a checkout, and, when asked, at the managed
# folder too. Remembers them so step 3 can point them at the managed folder.
WT_FIXED=()
worktrees_off() {
  local w sv v
  for w in ${WORKTREES[@]+"${WORKTREES[@]}"}; do
    [[ -d "$w" ]] || continue
    sv="$(hookspath_in "$w")"
    [[ "${sv%%$'\t'*}" == worktree ]] || continue
    v="${sv#*$'\t'}"
    if into_checkout "$v" || [[ -n "${1:-}" && "$v" == "$MANAGED" ]]; then
      git -C "$w" config --worktree core.hooksPath /dev/null || return 1
      WT_FIXED+=("$w")
    elif ! ours "$v"; then
      say "worktree $w has its own core.hooksPath; leaving it alone"
    fi
  done
}
fail() {
  git config --local core.hooksPath /dev/null >/dev/null 2>&1 || true
  worktrees_off managed-too >/dev/null 2>&1 || true
  say "$1"
  say "hooks are off for this clone until this is fixed: commits are not stamped (CI still requires a sign-off: use git commit -s)"
  exit 1
}

# --- Is this clone ours to manage? -------------------------------------------
cur="$(hookspath_in .)"; cur_val="${cur#*$'\t'}"; [[ "$cur" == *$'\t'* ]] || cur_val=""
if [[ -z "$cur_val" ]]; then
  active=0
  for h in "$COMMON/hooks"/*; do
    [[ -f "$h" && -x "$h" && "$h" != *.sample ]] && active=$((active + 1))
  done
  if ((active > 0)); then
    say "$COMMON/hooks already has $active active hook(s); leaving them in charge. Commits are not stamped: use git commit -s."
    exit 3
  fi
elif ! ours "$cur_val" && ! into_checkout "$cur_val"; then
  say "core.hooksPath points at $cur_val, outside this clone's checkouts; leaving it alone. Commits are not stamped: use git commit -s."
  exit 3
fi

# --- 1. Hooks off, unless the managed folder is already the one in use --------
local_val="$(git config --local --path --get core.hooksPath 2>/dev/null || true)"
if [[ "$local_val" != "$MANAGED" ]]; then
  git config --local core.hooksPath /dev/null || fail "could not turn hooks off in the git configuration"
fi
worktrees_off || fail "could not turn hooks off in a linked worktree's configuration"

# --- 2. Check the managed folder and install the hook from the trusted ref ----
[[ "$REF" =~ ^refs/[A-Za-z0-9._/-]+$ ]] || fail "muster.hooksRef is not a ref name"
[[ ! -L "$MANAGED" ]] || fail "$MANAGED is a symbolic link; refusing to use it"
if [[ -e "$MANAGED" ]]; then
  [[ -d "$MANAGED" ]] || fail "$MANAGED is not a folder; refusing to use it"
  while IFS= read -r -d '' f; do
    name="${f##*/}"
    [[ "$name" == "$HOOK" ]] || fail "$MANAGED holds a file this installer did not write ($name); remove it and run again"
    [[ -f "$f" && ! -L "$f" ]] || fail "$MANAGED/$HOOK is not a plain file; remove it and run again"
    grep -qxF "$MARKER" "$f" 2>/dev/null || fail "$MANAGED/$HOOK was not written by this installer; remove it and run again"
  done < <(find "$MANAGED" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)
else
  mkdir -m 755 "$MANAGED" 2>/dev/null || fail "cannot create $MANAGED"
fi

git rev-parse --verify --quiet "$REF^{commit}" >/dev/null \
  || fail "the trusted ref $REF is not here; fetch it (git fetch) or set muster.hooksRef"
blob="$(git rev-parse --verify --quiet "$REF:$SRC" 2>/dev/null)" || blob=""
[[ -n "$blob" ]] || fail "$REF has no $SRC"
TMPF="$(mktemp "$COMMON/muster-hooks.tmp.XXXXXX" 2>/dev/null)" || TMPF=""
[[ -n "$TMPF" && -f "$TMPF" ]] || fail "cannot write a temporary file in $COMMON"
body="$(git cat-file blob "$blob" 2>/dev/null)" || fail "cannot read $SRC from $REF"
[[ "${body%%$'\n'*}" == "#!/usr/bin/env bash" && "$body" == *ADR-0008* ]] \
  || fail "$SRC on $REF does not look like the reviewed commit hook"
{ printf '%s\n%s\n' "${body%%$'\n'*}" "$MARKER"; printf '%s\n' "${body#*$'\n'}"; } > "$TMPF" \
  || fail "cannot write a temporary file in $COMMON"
chmod 755 "$TMPF" || fail "cannot make the hook executable"
changed=true
if [[ -f "$MANAGED/$HOOK" ]] && cmp -s "$TMPF" "$MANAGED/$HOOK"; then
  changed=false
else
  mv -f -- "$TMPF" "$MANAGED/$HOOK" || fail "cannot install the hook into $MANAGED"
fi

# --- 3. Point git at the managed folder ---------------------------------------
git config --local core.hooksPath "$MANAGED" || fail "could not point core.hooksPath at $MANAGED"
for w in ${WT_FIXED[@]+"${WT_FIXED[@]}"}; do
  git -C "$w" config --worktree core.hooksPath "$MANAGED" || fail "could not set core.hooksPath in worktree $w"
done

remote=""
if [[ "$REF" =~ ^refs/remotes/([A-Za-z0-9._-]+)/ ]]; then
  remote="$(git remote get-url "${BASH_REMATCH[1]}" 2>/dev/null | sed -E 's#//[^/@]*@#//#')"
fi
if [[ "$changed" == true ]]; then
  say "installed $HOOK from $REF${remote:+ ($remote)} into $MANAGED"
else
  info "$HOOK is up to date with $REF${remote:+ ($remote)}"
fi
exit 0
