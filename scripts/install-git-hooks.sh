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
# What it manages:
#   - the clone's shared setting (core.hooksPath in .git/config), unless the user
#     pointed it at a folder of their own outside the checkouts, or hooks of their own
#     are active in .git/hooks: then the shared setting is left alone (exit 3);
#   - every worktree-specific setting (extensions.worktreeConfig) that points into a
#     checkout, including worktrees that are not currently on disk. Each is turned off
#     and marked as the installer's (muster.hooksOverride), and once the managed folder
#     is in use it is removed again, so that worktree follows the shared setting.
# A setting "points into a checkout" when it is relative (git resolves it inside the
# worktree it runs in) or when it, or where it leads once links are followed, is inside a
# worktree. Settings are read with included files followed. A clone whose own or
# worktree configuration includes other files is not managed: hooks are turned off where
# the installer can, and it stops with exit 4, since an included file (one that applies
# only on some branches, say) could turn a checkout's hooks back on.
#
# Order, so that no checkout's hook can run at any point:
#   1. Hooks off: core.hooksPath=/dev/null in every scope above, then confirmed by
#      reading what git itself sees in every worktree on disk.
#      This happens on every run, also when the managed folder is already in use, so a
#      stray file in it cannot run while it is checked. The old value is replaced,
#      never just removed, so neither dormant hooks in .git/hooks nor a global setting
#      come back into use.
#   2. Check the managed folder (<git common dir>/muster-hooks): it must list cleanly
#      and hold nothing but this installer's own hook. Install the hook there from the
#      trusted ref, atomically.
#   3. Only then point the shared setting at the managed folder, remove the installer's
#      worktree overrides, and confirm git sees the managed folder in every worktree on
#      disk (or the user's own worktree setting); if not, hooks go off again (exit 1).
# If step 2 fails, hooks stay off and the reason is printed.
#
# Exit: 0 installed or up to date; 1 hooks left off (reason printed); 2 cannot run here
# (not a git repository, another install is running, or a stopped install left its
# lock); 3 the shared setting is the
# user's own and was left alone; 4 hooks could NOT be turned off, or that could not be
# confirmed (reason printed): a checkout's hook may still run.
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

# --- One installer at a time per clone --------------------------------------------
# The lock every installer takes is a folder holding the owner's process id, so all
# installers on a clone share one mechanism. Where flock is available, an installer
# also holds a kernel lock while it waits; only such an installer may clear a lock
# folder whose owner has died, so two of them can never clear it at once. Without
# flock (stock macOS), a dead owner's lock is never cleared: the installer stops and
# says how to remove it.
TMPF="" LIST="" LOCKDIR=""
cleanup() {
  [[ -n "$TMPF" ]] && rm -f -- "$TMPF"
  [[ -n "$LIST" ]] && rm -f -- "$LIST"
  [[ -n "${LISTING:-}" ]] && rm -f -- "$LISTING"
  if [[ -n "$LOCKDIR" && "$(cat "$LOCKDIR/pid" 2>/dev/null)" == "$$" ]]; then rm -f -- "$LOCKDIR/pid"; rmdir "$LOCKDIR" 2>/dev/null; fi
  return 0
}
trap cleanup EXIT
KERNEL_LOCK=false
if command -v flock >/dev/null 2>&1 && [[ "${MUSTER_HOOKS_LOCK:-}" != mkdir ]]; then
  exec 9>>"$COMMON/muster-hooks.flock" || { say "cannot open the lock file in $COMMON"; exit 2; }
  flock -w 10 9 || { say "another install is running in this clone; try again shortly"; exit 2; }
  KERNEL_LOCK=true
fi
dead_owner=false
for _ in $(seq 1 50); do
  if mkdir "$COMMON/muster-hooks.lock" 2>/dev/null; then
    if printf '%s\n' "$$" > "$COMMON/muster-hooks.lock/pid"; then LOCKDIR="$COMMON/muster-hooks.lock"; break; fi
    rmdir "$COMMON/muster-hooks.lock" 2>/dev/null
  else
    owner="$(cat "$COMMON/muster-hooks.lock/pid" 2>/dev/null || true)"
    if [[ "$owner" =~ ^[0-9]+$ ]] && ! kill -0 "$owner" 2>/dev/null; then
      dead_owner=true
      if [[ "$KERNEL_LOCK" == true ]]; then # cleared only under the kernel lock
        rm -f -- "$COMMON/muster-hooks.lock/pid"; rmdir "$COMMON/muster-hooks.lock" 2>/dev/null; continue
      fi
    fi
  fi
  sleep 0.2
done
if [[ -z "$LOCKDIR" ]]; then
  if [[ "$dead_owner" == true ]]; then
    say "an earlier install stopped without releasing its lock: remove $COMMON/muster-hooks.lock and run again"
  else
    say "another install is running in this clone; try again shortly"
  fi
  exit 2
fi

# --- How to read a setting --------------------------------------------------------
# resolve PATH: where an absolute path leads, following every link in it, even a link
# whose target does not exist yet; "." and ".." are applied as git applies them after
# links are followed. A relative path is returned as it is (it is a checkout's anyway).
resolve() {
  local out="" rest comp link hops=0
  [[ "$1" == /* ]] || { printf '%s\n' "$1"; return 0; }
  rest="${1#/}"
  while [[ -n "$rest" ]]; do
    comp="${rest%%/*}"
    if [[ "$rest" == */* ]]; then rest="${rest#*/}"; else rest=""; fi
    case "$comp" in
      "" | .) continue ;;
      ..) out="${out%/*}"; continue ;;
    esac
    if [[ -L "$out/$comp" ]] && ((hops < 40)); then
      hops=$((hops + 1))
      link="$(readlink "$out/$comp" 2>/dev/null)" || link=""
      [[ "$link" == /* ]] || link="$out/$link"
      rest="${link#/}${rest:+/$rest}"; out=""
    else
      out="$out/$comp"
    fi
  done
  printf '%s\n' "${out:-/}"
}
# Every worktree of this clone, as listed and as resolved. The listing must succeed:
# a worktree missing from it would be missed by every check below.
WORKTREES=() ONDISK=()
LISTING="$(mktemp "$COMMON/muster-hooks.wt.XXXXXX" 2>/dev/null)" || { say "cannot write a temporary file in $COMMON"; exit 2; }
if git worktree list --porcelain -z > "$LISTING" 2>/dev/null; then
  while IFS= read -r -d '' line; do
    [[ "$line" == "worktree "* ]] || continue
    w="${line#worktree }"
    WORKTREES+=("$w" "$(resolve "$w")")
    [[ -d "$w" ]] && ONDISK+=("$w")
  done < "$LISTING"
elif git worktree list --porcelain > "$LISTING" 2>/dev/null; then # git before 2.36: no -z
  while IFS= read -r line; do
    [[ "$line" == "worktree "* ]] || continue
    w="${line#worktree }"
    WORKTREES+=("$w" "$(resolve "$w")")
    [[ -d "$w" ]] && ONDISK+=("$w")
  done < "$LISTING"
else
  rm -f -- "$LISTING"
  say "cannot list this clone's worktrees, so cannot check them"
  git config --local core.hooksPath /dev/null 2>/dev/null
  say "could NOT confirm hooks are off: a hook from a checkout may still run. Fix it by hand: git config core.hooksPath /dev/null"
  exit 4
fi
rm -f -- "$LISTING"
((${#WORKTREES[@]} > 0)) || { say "found no worktrees for this clone"; exit 4; }
# into_checkout VALUE: true when git would look for hooks inside a checkout.
into_checkout() {
  local v="$1" r w
  [[ "$v" == /* ]] || return 0
  r="$(resolve "$v")"
  for w in ${WORKTREES[@]+"${WORKTREES[@]}"}; do
    [[ "$v" == "$w" || "$v" == "$w"/* || "$r" == "$w" || "$r" == "$w"/* ]] && return 0
  done
  return 1
}
is_managed() { [[ "$1" == "$MANAGED" ]] || { [[ "$1" == /* ]] && [[ "$(resolve "$1")" == "$MANAGED" ]]; }; }
# Settings are read with --includes, so a value from an included file is seen. A file
# that includes others is not edited around: see INCLUDES below.
cfg() { git config --includes --path "$@" --get core.hooksPath 2>/dev/null || true; }

# --- Which settings are this installer's to manage --------------------------------
SHARED=manage
shared_val="$(cfg --local)"
if [[ -n "$shared_val" ]]; then
  if ! is_managed "$shared_val" && [[ "$shared_val" != /dev/null ]] && ! into_checkout "$shared_val"; then
    SHARED=user # a folder of the user's own, outside the checkouts
  fi
else
  inherited="$(cfg --global)"
  [[ -n "$inherited" ]] || inherited="$(cfg --system)"
  if [[ -n "$inherited" ]]; then
    into_checkout "$inherited" || SHARED=user
  else
    active=0
    for h in "$COMMON/hooks"/*; do
      [[ -f "$h" && -x "$h" && "$h" != *.sample ]] && active=$((active + 1))
    done
    ((active == 0)) || SHARED=user-default
  fi
fi

# Worktree-specific settings live in config.worktree files: the main worktree's in the
# common directory, each linked worktree's in its own folder there, on disk or not.
# One is the installer's when it set it to /dev/null itself (muster.hooksOverride, written
# before the value, so an interrupted run is still recognised), or when it points into a
# checkout. A marker beside any other value is stale: the user has set it since.
OVERRIDES=()
WT_FILES=()
if [[ "$(git config --local --bool --get extensions.worktreeConfig 2>/dev/null)" == true ]]; then
  for f in "$COMMON/config.worktree" "$COMMON"/worktrees/*/config.worktree; do
    [[ -f "$f" ]] || continue
    WT_FILES+=("$f")
    v="$(cfg --file "$f")"
    marked="$(git config --file "$f" --get muster.hooksOverride 2>/dev/null || true)"
    if [[ -n "$v" ]] && { into_checkout "$v" || is_managed "$v" || [[ "$marked" == installer && "$v" == /dev/null ]]; }; then
      OVERRIDES+=("$f")
    else
      [[ -n "$marked" ]] && git config --file "$f" --unset-all muster.hooksOverride 2>/dev/null
      [[ -n "$v" && "$v" != /dev/null ]] && say "a worktree has its own core.hooksPath ($v); leaving it alone"
    fi
  done
fi
# A configuration that includes other files: the installer cannot tell where a later
# value would come from, so it turns hooks off where it can and goes no further.
INCLUDES=false
for f in "$COMMON/config" ${WT_FILES[@]+"${WT_FILES[@]}"}; do
  git config --file "$f" --name-only --get-regexp '^include(if\..*)?\.path$' >/dev/null 2>&1 && INCLUDES=true
done

# effective WORKTREE: core.hooksPath as git itself sees it there, every file included.
effective() { git -C "$1" config --path --get core.hooksPath 2>/dev/null || true; }
# own_override WORKTREE: the user's own worktree-specific value there, if any.
own_override() {
  local gd f v
  gd="$(git -C "$1" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || return 0
  f="$gd/config.worktree"; [[ "$gd" == "$COMMON" ]] && f="$COMMON/config.worktree"
  [[ -f "$f" ]] || return 0
  v="$(cfg --file "$f")"
  [[ -n "$v" ]] || return 0
  if [[ "$v" == /dev/null ]]; then
    [[ "$(git config --file "$f" --get muster.hooksOverride 2>/dev/null)" == installer ]] || printf '%s\n' "$v"
  elif ! into_checkout "$v" && ! is_managed "$v"; then
    printf '%s\n' "$v"
  fi
  return 0
}

# --- 1. Hooks off, then confirm git sees them off ---------------------------------
unsafe=""
for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do
  git config --file "$f" muster.hooksOverride installer 2>/dev/null &&
    git config --file "$f" core.hooksPath /dev/null 2>/dev/null || unsafe="$unsafe $f"
done
if [[ "$SHARED" == manage ]]; then
  git config --local core.hooksPath /dev/null 2>/dev/null || unsafe="$unsafe $COMMON/config"
fi
# In every worktree on disk, git must now see /dev/null, or the user's own setting there.
for w in ${ONDISK[@]+"${ONDISK[@]}"}; do
  e="$(effective "$w")"; mine="$(own_override "$w")"
  if [[ -n "$mine" ]]; then [[ "$e" == "$mine" ]] || unsafe="$unsafe $w"
  elif [[ "$SHARED" == manage ]]; then [[ "$e" == /dev/null ]] || unsafe="$unsafe $w"
  elif [[ -n "$e" ]] && into_checkout "$e"; then unsafe="$unsafe $w"
  fi
done
if [[ -n "$unsafe" ]]; then
  say "could NOT turn hooks off in:$unsafe"
  say "a hook from a checkout may still run. Fix it by hand: git config core.hooksPath /dev/null"
  exit 4
fi
# A test can hold the installer here, with hooks off, to check nothing runs meanwhile.
if [[ -n "${MUSTER_HOOKS_TEST_PAUSE:-}" ]]; then
  for _ in $(seq 1 300); do [[ -e "$MUSTER_HOOKS_TEST_PAUSE" ]] && break; sleep 0.1; done
fi

# fail REASON: hooks are off (step 1 confirmed it); say why they stay off.
fail() {
  say "$1"
  say "hooks are off for this clone until this is fixed: commits are not stamped (CI still requires a sign-off: use git commit -s)"
  exit 1
}

if [[ "$INCLUDES" == true ]]; then
  say "this clone's git configuration includes other files, which the installer does not judge: an included"
  say "file (for example one that applies only on some branches) could turn a checkout's hooks back on."
  say "could NOT confirm hooks stay off: a hook from a checkout may still run. Remove the include, or set core.hooksPath to /dev/null in the included file too."
  exit 4
fi

if [[ "$SHARED" != manage ]]; then
  restored=true
  for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do # these follow the user's shared setting again
    git config --file "$f" --unset-all core.hooksPath 2>/dev/null
    if [[ -z "$(cfg --file "$f")" ]]; then
      git config --file "$f" --unset-all muster.hooksOverride 2>/dev/null
    else
      restored=false # the mark stays, so the next run still recognises this override
    fi
  done
  [[ "$restored" == true ]] || fail "could not remove a worktree's own setting; that worktree keeps hooks off"
  if [[ "$SHARED" == user-default ]]; then
    say "$COMMON/hooks has active hook(s) of your own; leaving them in charge. Commits are not stamped: use git commit -s."
  else
    say "core.hooksPath points at a folder of your own, outside this clone's checkouts; leaving it alone. Commits are not stamped: use git commit -s."
  fi
  exit 3
fi

# --- 2. Check the managed folder and install the hook from the trusted ref -------
[[ "$REF" =~ ^refs/[A-Za-z0-9._/-]+$ ]] || fail "muster.hooksRef is not a ref name"
[[ ! -L "$MANAGED" ]] || fail "$MANAGED is a symbolic link; refusing to use it"
if [[ -e "$MANAGED" ]]; then
  [[ -d "$MANAGED" ]] || fail "$MANAGED is not a folder; refusing to use it"
  LIST="$(mktemp "$COMMON/muster-hooks.list.XXXXXX" 2>/dev/null)" || LIST=""
  [[ -n "$LIST" ]] || fail "cannot write a temporary file in $COMMON"
  find "$MANAGED" -mindepth 1 -maxdepth 1 -print0 > "$LIST" 2>/dev/null || fail "cannot list $MANAGED"
  while IFS= read -r -d '' f; do
    name="${f##*/}"
    [[ "$name" == "$HOOK" ]] || fail "$MANAGED holds a file this installer did not write ($name); remove it and run again"
    [[ -f "$f" && ! -L "$f" ]] || fail "$MANAGED/$HOOK is not a plain file; remove it and run again"
    grep -qxF "$MARKER" "$f" 2>/dev/null || fail "$MANAGED/$HOOK was not written by this installer; remove it and run again"
  done < "$LIST"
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
if [[ -f "$MANAGED/$HOOK" && -x "$MANAGED/$HOOK" ]] && cmp -s "$TMPF" "$MANAGED/$HOOK"; then
  changed=false
else
  mv -f -- "$TMPF" "$MANAGED/$HOOK" || fail "cannot install the hook into $MANAGED"
  [[ -x "$MANAGED/$HOOK" ]] || fail "the installed hook is not executable"
fi

# --- 3. Point git at the managed folder, then confirm git sees it -------------------
git config --local core.hooksPath "$MANAGED" 2>/dev/null || fail "could not point core.hooksPath at $MANAGED"
wrong=""
for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do # these follow the shared setting again
  git config --file "$f" --unset-all core.hooksPath 2>/dev/null
  if [[ -z "$(cfg --file "$f")" ]]; then
    git config --file "$f" --unset-all muster.hooksOverride 2>/dev/null
  else
    wrong="$wrong $f" # the mark stays, so the next run still recognises this override
  fi
done
for w in ${ONDISK[@]+"${ONDISK[@]}"}; do
  e="$(effective "$w")"; mine="$(own_override "$w")"
  [[ "$e" == "${mine:-$MANAGED}" ]] || wrong="$wrong $w"
done
if [[ -n "$wrong" ]]; then
  if git config --local core.hooksPath /dev/null 2>/dev/null &&
     [[ "$(git config --local --get core.hooksPath 2>/dev/null)" == /dev/null ]]; then
    fail "the managed folder is not in effect in:$wrong"
  fi
  say "the managed folder is not in effect in:$wrong, and hooks could NOT be turned off again"
  say "a hook from a checkout may still run. Fix it by hand: git config core.hooksPath /dev/null"
  exit 4
fi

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
