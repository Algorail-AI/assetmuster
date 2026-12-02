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
# worktree it runs in) or when it, or the folder it resolves to, is inside a worktree.
#
# Order, so that no checkout's hook can run at any point:
#   1. Hooks off: core.hooksPath=/dev/null in every scope above, read back to confirm.
#      This happens on every run, also when the managed folder is already in use, so a
#      stray file in it cannot run while it is checked. The old value is replaced,
#      never just removed, so neither dormant hooks in .git/hooks nor a global setting
#      come back into use.
#   2. Check the managed folder (<git common dir>/muster-hooks): it must list cleanly
#      and hold nothing but this installer's own hook. Install the hook there from the
#      trusted ref, atomically.
#   3. Only then point the shared setting at the managed folder, and remove the
#      installer's worktree overrides.
# If step 2 fails, hooks stay off and the reason is printed.
#
# Exit: 0 installed or up to date; 1 hooks left off (reason printed); 2 cannot run here
# (not a git repository, or another install is running); 3 the shared setting is the
# user's own and was left alone; 4 hooks could NOT be turned off (reason printed): a
# checkout's hook may still run.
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

# --- One installer at a time per clone, by a lock this process owns ------------
# The lock is a folder holding the owner's process id. A lock whose owner has died
# is taken over; one that was never claimed is taken over after a minute.
LOCK="$COMMON/muster-hooks.lock"
TMPF="" LIST=""
cleanup() {
  [[ -n "$TMPF" ]] && rm -f -- "$TMPF"
  [[ -n "$LIST" ]] && rm -f -- "$LIST"
  if [[ "$(cat "$LOCK/pid" 2>/dev/null)" == "$$" ]]; then rm -f -- "$LOCK/pid"; rmdir "$LOCK" 2>/dev/null; fi
  return 0
}
trap cleanup EXIT
locked=false
for _ in $(seq 1 50); do
  if mkdir "$LOCK" 2>/dev/null; then
    if printf '%s\n' "$$" > "$LOCK/pid"; then locked=true; break; fi
    rmdir "$LOCK" 2>/dev/null
  else
    owner="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [[ "$owner" =~ ^[0-9]+$ ]] && ! kill -0 "$owner" 2>/dev/null; then
      rm -f -- "$LOCK/pid"; rmdir "$LOCK" 2>/dev/null; continue # its owner has died
    fi
    if [[ -z "$owner" && -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]]; then
      rmdir "$LOCK" 2>/dev/null; continue # created but never claimed
    fi
  fi
  sleep 0.2
done
[[ "$locked" == true ]] || { say "another install is running in this clone; try again shortly"; exit 2; }

# --- How to read a setting --------------------------------------------------------
# Every worktree of this clone, as listed and as resolved on disk.
WORKTREES=()
while IFS= read -r line; do
  [[ "$line" == "worktree "* ]] || continue
  w="${line#worktree }"
  WORKTREES+=("$w")
  [[ -d "$w" ]] && WORKTREES+=("$(cd "$w" 2>/dev/null && pwd -P)")
done < <(git worktree list --porcelain 2>/dev/null)
# resolve PATH: the folder a path leads to on disk, when it exists.
resolve() {
  local p="$1"
  if [[ -d "$p" ]]; then (cd "$p" 2>/dev/null && pwd -P) || printf '%s\n' "$p"
  else printf '%s\n' "$p"; fi
}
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
is_managed() { [[ "$1" == "$MANAGED" || "$(resolve "$1")" == "$MANAGED" ]]; }

# --- Which settings are this installer's to manage --------------------------------
SHARED=manage
shared_val="$(git config --local --path --get core.hooksPath 2>/dev/null || true)"
if [[ -n "$shared_val" ]]; then
  if ! is_managed "$shared_val" && [[ "$shared_val" != /dev/null ]] && ! into_checkout "$shared_val"; then
    SHARED=user # a folder of the user's own, outside the checkouts
  fi
else
  inherited="$(git config --global --path --get core.hooksPath 2>/dev/null || true)"
  [[ -n "$inherited" ]] || inherited="$(git config --system --path --get core.hooksPath 2>/dev/null || true)"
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
OVERRIDES=()
if [[ "$(git config --local --bool --get extensions.worktreeConfig 2>/dev/null)" == true ]]; then
  for f in "$COMMON/config.worktree" "$COMMON"/worktrees/*/config.worktree; do
    [[ -f "$f" ]] || continue
    v="$(git config --file "$f" --path --get core.hooksPath 2>/dev/null || true)"
    [[ -n "$v" ]] || continue
    if [[ "$(git config --file "$f" --get muster.hooksOverride 2>/dev/null)" == installer ]] || is_managed "$v" || into_checkout "$v"; then
      OVERRIDES+=("$f")
    elif [[ "$v" != /dev/null ]]; then
      say "a worktree has its own core.hooksPath ($v); leaving it alone"
    fi
  done
fi

# --- 1. Hooks off, read back to confirm -------------------------------------------
unsafe=""
for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do
  git config --file "$f" core.hooksPath /dev/null 2>/dev/null &&
    git config --file "$f" muster.hooksOverride installer 2>/dev/null &&
    [[ "$(git config --file "$f" --get core.hooksPath 2>/dev/null)" == /dev/null ]] || unsafe="$unsafe $f"
done
if [[ "$SHARED" == manage ]]; then
  git config --local core.hooksPath /dev/null 2>/dev/null &&
    [[ "$(git config --local --get core.hooksPath 2>/dev/null)" == /dev/null ]] || unsafe="$unsafe $COMMON/config"
fi
if [[ -n "$unsafe" ]]; then
  say "could NOT turn hooks off in:$unsafe"
  say "a hook from a checkout may still run. Fix it by hand: git config --file <file> core.hooksPath /dev/null"
  exit 4
fi

# fail REASON: hooks are off (step 1 confirmed it); say why they stay off.
fail() {
  say "$1"
  say "hooks are off for this clone until this is fixed: commits are not stamped (CI still requires a sign-off: use git commit -s)"
  exit 1
}

if [[ "$SHARED" != manage ]]; then
  for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do # these follow the user's shared setting again
    git config --file "$f" --unset-all core.hooksPath 2>/dev/null
    git config --file "$f" --unset-all muster.hooksOverride 2>/dev/null
  done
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

# --- 3. Point git at the managed folder ---------------------------------------
git config --local core.hooksPath "$MANAGED" 2>/dev/null || fail "could not point core.hooksPath at $MANAGED"
for f in ${OVERRIDES[@]+"${OVERRIDES[@]}"}; do # these follow the shared setting again
  git config --file "$f" --unset-all core.hooksPath 2>/dev/null
  git config --file "$f" --unset-all muster.hooksOverride 2>/dev/null
  [[ -z "$(git config --file "$f" --get core.hooksPath 2>/dev/null)" ]] || say "could not remove the override in $f; that worktree keeps hooks off"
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
