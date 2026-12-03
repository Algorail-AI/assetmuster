#!/usr/bin/env bash
# Tests for scripts/install-git-hooks.sh: throwaway clones of a throwaway "origin",
# with a branch that tries to run its own hooks on checkout and commit.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL="$HERE/install-git-hooks.sh"
TMP="$(mktemp -d)" || { echo "test-install-git-hooks: cannot create a temporary directory" >&2; exit 1; }
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
trap 'chmod -R u+rwx "$TMP" 2>/dev/null; rm -rf "$TMP"' EXIT
TMP="$(cd "$TMP" && pwd -P)"
fails=0
ok() { echo "ok: $1"; }
bad() { echo "FAIL: $1"; fails=$((fails + 1)); }

# Nothing from the user's own git configuration takes part.
printf '[user]\n\tname = Test Human\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n' > "$TMP/global.gitconfig"
export GIT_CONFIG_GLOBAL="$TMP/global.gitconfig" GIT_CONFIG_NOSYSTEM=1
unset CLAUDECODE CLAUDE_CODE_SESSION_ID

# A hook that records that it ran, and the branch's own would-be hooks.
hook() { printf '#!/usr/bin/env bash\n# ADR-0008 test hook\nprintf "%%s\\n" %s >> "${HOOKLOG:-/dev/null}"\nexit 0\n' "$1"; }
O="$TMP/origin.git"; git init -q --bare "$O"
S="$TMP/seed"; git init -q "$S"
mkdir -p "$S/.githooks"; hook main > "$S/.githooks/prepare-commit-msg"; chmod +x "$S/.githooks/prepare-commit-msg"
echo readme > "$S/README"; git -C "$S" add -A; git -C "$S" commit -q -m base --no-verify
git -C "$S" remote add origin "$O"; git -C "$S" push -q origin main
git -C "$S" checkout -q -b evil
hook evil > "$S/.githooks/prepare-commit-msg"; hook evil-checkout > "$S/.githooks/post-checkout"
chmod +x "$S/.githooks/post-checkout"; git -C "$S" add -A; git -C "$S" commit -q -m evil --no-verify
git -C "$S" push -q origin evil; git -C "$S" checkout -q main

fresh() { git clone -q "$O" "$TMP/$1" 2>/dev/null; git -C "$TMP/$1" fetch -q origin evil:refs/remotes/origin/evil; echo "$TMP/$1"; }
inst() { ( cd "$1" && shift && bash "$INSTALL" "$@" ) >"$TMP/out" 2>&1; }
hp() { git -C "$1" config --get core.hooksPath; }
managed() { echo "$1/.git/muster-hooks"; }
ran() { [[ -f "$1" ]] && grep -qx "$2" "$1"; }
# evil_checkout DIR LOG: check out the branch with its own hooks; true only if the checkout
# itself worked, so "no hook ran" is never claimed for a checkout that did not happen.
evil_checkout() {
  HOOKLOG="$2" git -C "$1" checkout -q -B "e$RANDOM" origin/evil 2>/dev/null &&
    [[ -f "$1/.githooks/post-checkout" ]]
}
# no_hook_ran DIR LOG LABEL...: the checkout worked and none of the named hooks ran.
no_hook_ran() {
  local d="$1" l="$2" n; shift 2
  evil_checkout "$d" "$l" || return 1
  for n in "$@"; do ran "$l" "$n" && return 1; done
  return 0
}
ROOT=false; [[ "$(id -u)" -eq 0 ]] && ROOT=true # permission tests need an ordinary user

# Control: with the old setting, checking out a branch runs that branch's hook.
C="$(fresh control)"; git -C "$C" config core.hooksPath .githooks; L="$TMP/control.log"
evil_checkout "$C" "$L" && ran "$L" evil-checkout && ok "control: the old .githooks setting runs a branch's hook" || bad "control: the old setting did not run the branch's hook"

# 1. A fresh clone gets main's hook in the managed folder, and commits run it.
C="$(fresh one)"; inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "fresh clone: installed, core.hooksPath is the managed folder" || bad "fresh clone: rc $rc, hooksPath '$(hp "$C")'"
L="$TMP/one.log"; echo x >> "$C/README"; git -C "$C" add README
HOOKLOG="$L" git -C "$C" commit -q -m one >/dev/null 2>&1
ran "$L" main && ok "fresh clone: a commit runs main's hook" || bad "fresh clone: main's hook did not run"

# 2. The copy comes from the trusted ref, not the checked-out tree; a branch's hooks never run.
C="$(fresh two)"; git -C "$C" checkout -q -b e0 origin/evil; inst "$C"; rc=$?
[[ $rc -eq 0 ]] && ! grep -q 'evil' "$(managed "$C")/prepare-commit-msg" && ok "installed copy comes from origin/main, not the checkout" || bad "installed copy: rc $rc"
L="$TMP/two.log"; git -C "$C" checkout -q main
no_hook_ran "$C" "$L" evil-checkout && ok "a branch's post-checkout hook does not run" || bad "a branch's post-checkout hook ran, or the checkout failed"
echo y >> "$C/README"; git -C "$C" add README; HOOKLOG="$L" git -C "$C" commit -q -m two >/dev/null 2>&1
ran "$L" main && ! ran "$L" evil && ok "on the branch, a commit runs main's hook, not the branch's" || bad "commit on the branch ran the wrong hook"

# 3. An old clone moves over; dormant hooks in .git/hooks stay dormant.
C="$(fresh three)"; git -C "$C" config core.hooksPath .githooks
hook dormant > "$C/.git/hooks/post-checkout"; chmod +x "$C/.git/hooks/post-checkout"
inst "$C"; rc=$?; L="$TMP/three.log"
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "old clone: moved to the managed folder" || bad "old clone: rc $rc, hooksPath '$(hp "$C")'"
no_hook_ran "$C" "$L" dormant evil-checkout && ok "old clone: neither dormant nor branch hooks run" || bad "old clone: a dormant or branch hook ran"

# 4. When installing fails, hooks are off: no checkout's hook and no dormant hook runs.
C="$(fresh four)"; git -C "$C" config core.hooksPath .githooks; git -C "$C" config muster.hooksRef refs/remotes/origin/missing
hook dormant > "$C/.git/hooks/post-checkout"; chmod +x "$C/.git/hooks/post-checkout"
inst "$C"; rc=$?; L="$TMP/four.log"
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "missing trusted ref: exit 1, hooks off" || bad "missing trusted ref: rc $rc, hooksPath '$(hp "$C")'"
no_hook_ran "$C" "$L" dormant evil-checkout && ok "missing trusted ref: no hook runs" || bad "missing trusted ref: a hook ran"
grep -q 'hooks are off' "$TMP/out" && ok "missing trusted ref: says why" || bad "missing trusted ref: no explanation"

# 5. A foreign file in the managed folder: refused, and it never runs.
C="$(fresh five)"; git -C "$C" config core.hooksPath .githooks
mkdir -p "$(managed "$C")"; hook foreign > "$(managed "$C")/post-checkout"; chmod +x "$(managed "$C")/post-checkout"
inst "$C"; rc=$?; L="$TMP/five.log"
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "foreign file in the managed folder: exit 1, hooks off" || bad "foreign file: rc $rc, hooksPath '$(hp "$C")'"
no_hook_ran "$C" "$L" foreign && ok "the foreign hook never runs" || bad "the foreign hook ran"
# ...also when the managed folder was already in use: hooks are off while it is checked.
C="$(fresh five-b)"; inst "$C"; hook foreign > "$(managed "$C")/post-checkout"; chmod +x "$(managed "$C")/post-checkout"
inst "$C"; rc=$?; L="$TMP/five-b.log"
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && no_hook_ran "$C" "$L" foreign && ok "foreign file added later: refused and never runs" || bad "foreign file added later: rc $rc, hooksPath '$(hp "$C")'"

# 6. A global .githooks setting is not exposed, on failure or success.
GLOBAL2="$TMP/global2.gitconfig"; cp "$TMP/global.gitconfig" "$GLOBAL2"; printf '[core]\n\thooksPath = .githooks\n' >> "$GLOBAL2"
C="$(fresh six)"
GIT_CONFIG_GLOBAL="$GLOBAL2" git -C "$C" config muster.hooksRef refs/remotes/origin/missing
( export GIT_CONFIG_GLOBAL="$GLOBAL2"; inst "$C" ); rc=$?; L="$TMP/six.log"
( export GIT_CONFIG_GLOBAL="$GLOBAL2"; no_hook_ran "$C" "$L" evil-checkout ) && [[ $rc -eq 1 && "$(GIT_CONFIG_GLOBAL="$GLOBAL2" hp "$C")" == /dev/null ]] \
  && ok "global .githooks: hooks off on failure, branch hook does not run" || bad "global .githooks on failure: rc $rc"
git -C "$C" config --unset muster.hooksRef
( export GIT_CONFIG_GLOBAL="$GLOBAL2"; inst "$C" ); rc=$?
[[ $rc -eq 0 && "$(GIT_CONFIG_GLOBAL="$GLOBAL2" hp "$C")" == "$(managed "$C")" ]] && ok "global .githooks: overridden by the managed folder" || bad "global .githooks on success: rc $rc"

# 7. Worktree-specific settings (extensions.worktreeConfig).
wtcfg() { git -C "$1" config --worktree "$2" "$3"; }
# A worktree's .githooks setting is turned off, then removed: that worktree follows the managed folder.
C="$(fresh seven)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath .githooks
git -C "$C" worktree add -q "$TMP/seven-wt" -b wt 2>/dev/null; wtcfg "$TMP/seven-wt" core.hooksPath .githooks
inst "$C"; rc=$?; L="$TMP/seven.log"
[[ $rc -eq 0 && "$(hp "$TMP/seven-wt")" == "$(managed "$C")" ]] && no_hook_ran "$TMP/seven-wt" "$L" evil-checkout \
  && ok "worktree-specific .githooks: corrected, follows the managed folder" || bad "worktree-specific: rc $rc, hooksPath '$(hp "$TMP/seven-wt")'"
# Run from a worktree whose own setting is the user's: the shared .githooks is still managed.
C="$(fresh seven-b)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath .githooks
git -C "$C" worktree add -q "$TMP/seven-b-wt" -b wt 2>/dev/null; mkdir -p "$TMP/mine"; wtcfg "$TMP/seven-b-wt" core.hooksPath "$TMP/mine"
inst "$TMP/seven-b-wt"; rc=$?; L="$TMP/seven-b.log"
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" && "$(hp "$TMP/seven-b-wt")" == "$TMP/mine" ]] && no_hook_ran "$C" "$L" evil-checkout \
  && ok "run from a worktree with its own hooks: the shared .githooks is still managed, its own kept" || bad "worktree with its own hooks: rc $rc, shared '$(hp "$C")'"
# The reverse: the shared setting is the user's, and a worktree points into a checkout.
C="$(fresh seven-c)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath "$TMP/mine"
git -C "$C" worktree add -q "$TMP/seven-c-wt" -b wt 2>/dev/null; wtcfg "$TMP/seven-c-wt" core.hooksPath .githooks
inst "$C"; rc=$?
[[ $rc -eq 3 && "$(hp "$C")" == "$TMP/mine" && "$(hp "$TMP/seven-c-wt")" == "$TMP/mine" ]] \
  && ok "shared setting is the user's: kept; the worktree's .githooks is removed and follows it" || bad "user's shared setting: rc $rc, worktree '$(hp "$TMP/seven-c-wt")'"
# A worktree that is not on disk still has its setting corrected.
C="$(fresh seven-d)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath .githooks
git -C "$C" worktree add -q "$TMP/seven-d-wt" -b wt 2>/dev/null; wtcfg "$TMP/seven-d-wt" core.hooksPath .githooks
WTCFG="$(git -C "$TMP/seven-d-wt" rev-parse --path-format=absolute --git-dir)/config.worktree"
before="$(git config --file "$WTCFG" --get core.hooksPath)"; rm -rf "$TMP/seven-d-wt"
inst "$C"; rc=$?
[[ "$before" == .githooks && $rc -eq 0 && -z "$(git config --file "$WTCFG" --get core.hooksPath)" ]] && ok "a worktree not on disk: its .githooks setting is removed" || bad "offline worktree: rc $rc, '$(git config --file "$WTCFG" --get core.hooksPath)'"
# A failed run leaves the worktree's override off; the next good run removes it again.
C="$(fresh seven-e)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath .githooks
git -C "$C" worktree add -q "$TMP/seven-e-wt" -b wt 2>/dev/null; wtcfg "$TMP/seven-e-wt" core.hooksPath .githooks
git -C "$C" config muster.hooksRef refs/remotes/origin/missing; inst "$C"; rc1=$?
v1="$(hp "$TMP/seven-e-wt")"; git -C "$C" config --unset muster.hooksRef; inst "$C"; rc2=$?
[[ $rc1 -eq 1 && "$v1" == /dev/null && $rc2 -eq 0 && "$(hp "$TMP/seven-e-wt")" == "$(managed "$C")" ]] \
  && ok "retry after a failure: the worktree's override is removed and stamping returns" || bad "retry: rc $rc1/$rc2, worktree '$v1' then '$(hp "$TMP/seven-e-wt")'"

# 8. Symbolic links: refused as the hook or the folder; followed when classifying a setting.
C="$(fresh eight)"; mkdir -p "$(managed "$C")"; ln -s /bin/true "$(managed "$C")/prepare-commit-msg"
inst "$C"; rc=$?
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "symbolic link as the hook: refused" || bad "symlinked hook: rc $rc"
C="$(fresh eight-b)"; mkdir -p "$TMP/elsewhere"; ln -s "$TMP/elsewhere" "$(managed "$C")"
inst "$C"; rc=$?
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "symbolic link as the managed folder: refused" || bad "symlinked folder: rc $rc"
C="$(fresh eight-c)"; ln -s "$C/.githooks" "$TMP/alias"; git -C "$C" config core.hooksPath "$TMP/alias"
inst "$C"; rc=$?; L="$TMP/eight-c.log"
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && no_hook_ran "$C" "$L" evil-checkout \
  && ok "a setting outside the checkout that links into it is treated as a checkout's" || bad "alias into the checkout: rc $rc, hooksPath '$(hp "$C")'"

# 9. Refresh: only once main is fetched; a lost executable bit is restored; up to date is quiet.
C="$(fresh nine)"; inst "$C"
hook main-v2 > "$S/.githooks/prepare-commit-msg"; git -C "$S" commit -q -am v2 --no-verify; git -C "$S" push -q origin main
inst "$C" --quiet
grep -q 'main-v2' "$(managed "$C")/prepare-commit-msg" && bad "refreshed before fetching" || ok "no refresh before the new main is fetched"
git -C "$C" fetch -q origin; inst "$C" --quiet; rc=$?
[[ $rc -eq 0 ]] && grep -q 'main-v2' "$(managed "$C")/prepare-commit-msg" && ok "refreshed once main is fetched" || bad "refresh: rc $rc"
chmod -x "$(managed "$C")/prepare-commit-msg"; inst "$C" --quiet; rc=$?
[[ $rc -eq 0 && -x "$(managed "$C")/prepare-commit-msg" ]] && ok "a hook that lost its executable bit is reinstalled" || bad "executable bit: rc $rc"
inst "$C" --quiet; rc=$?
[[ $rc -eq 0 && ! -s "$TMP/out" ]] && ok "up to date: quiet, exit 0" || bad "up to date: rc $rc, output '$(cat "$TMP/out")'"

# 10. Failures part-way: a folder that cannot be listed, a hook that cannot be replaced, and
# a configuration that cannot be written.
if [[ "$ROOT" == true ]]; then
  echo "note: permission cases skipped (running as root, which permissions do not stop)"
else
  C="$(fresh ten)"; inst "$C"; chmod 311 "$(managed "$C")"
  inst "$C"; rc=$?; chmod 755 "$(managed "$C")"
  [[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "a managed folder that cannot be listed: exit 1, hooks off" || bad "unlistable folder: rc $rc, hooksPath '$(hp "$C")'"
  C="$(fresh ten-b)"; inst "$C"
  hook main-v3 > "$S/.githooks/prepare-commit-msg"; git -C "$S" commit -q -am v3 --no-verify; git -C "$S" push -q origin main
  git -C "$C" fetch -q origin; chmod 555 "$(managed "$C")"
  inst "$C"; rc=$?; chmod 755 "$(managed "$C")"
  [[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "a hook that cannot be replaced: exit 1, hooks off" || bad "replace failure: rc $rc, hooksPath '$(hp "$C")'"
fi
C="$(fresh ten-c)"; git -C "$C" config core.hooksPath .githooks; : > "$C/.git/config.lock"
inst "$C"; rc=$?; rm -f "$C/.git/config.lock"
[[ $rc -eq 4 ]] && grep -q 'could NOT turn hooks off' "$TMP/out" && ok "a configuration that cannot be written: exit 4, says hooks may still run" || bad "unwritable config: rc $rc"

# 11. The lock.
if command -v flock >/dev/null 2>&1; then
  # flock: the kernel holds it; others wait and give up, and it is free once its holder exits.
  C="$(fresh eleven)"
  ( exec 9>>"$C/.git/muster-hooks.flock"; flock 9; sleep 30 ) & HOLDER=$!
  sleep 1; inst "$C"; rc=$?; kill "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null
  [[ $rc -eq 2 ]] && ok "flock held by another installer: wait, then give up" || bad "flock held: rc $rc"
  inst "$C"; rc=$?
  [[ $rc -eq 0 ]] && ok "flock freed when its holder exits" || bad "flock freed: rc $rc"
fi
# Without flock: a folder lock. A live owner makes others give up; a dead owner's lock is
# never taken over, and the installer says how to remove it.
C="$(fresh eleven-m)"; sleep 30 & LIVE=$!
mkdir "$C/.git/muster-hooks.lock"; echo "$LIVE" > "$C/.git/muster-hooks.lock/pid"
( export MUSTER_HOOKS_LOCK=mkdir; inst "$C" ); rc=$?; kill "$LIVE" 2>/dev/null; wait "$LIVE" 2>/dev/null
[[ $rc -eq 2 && "$(cat "$C/.git/muster-hooks.lock/pid")" == "$LIVE" ]] && ok "folder lock held by a live installer: give up, leave it" || bad "live folder lock: rc $rc"
( export MUSTER_HOOKS_LOCK=mkdir; inst "$C" ); rc=$?
[[ $rc -eq 2 && -d "$C/.git/muster-hooks.lock" ]] && grep -q 'remove .*muster-hooks.lock' "$TMP/out" \
  && ok "folder lock of a dead installer: not taken over; says how to remove it" || bad "dead folder lock: rc $rc"
if command -v flock >/dev/null 2>&1; then
  inst "$C"; rc=$?
  [[ $rc -eq 0 && ! -e "$C/.git/muster-hooks.lock" ]] && ok "under the kernel lock, a dead installer's folder lock is cleared, taken and released" || bad "dead folder lock with flock: rc $rc"
fi
rm -rf "$C/.git/muster-hooks.lock"; ( export MUSTER_HOOKS_LOCK=mkdir; inst "$C" ); rc=$?
[[ $rc -eq 0 && ! -e "$C/.git/muster-hooks.lock" ]] && ok "folder lock: taken and released" || bad "folder lock: rc $rc"
# Two worktrees installing at once end with one good copy and no leftovers.
C="$(fresh eleven-b)"; git -C "$C" worktree add -q "$TMP/eleven-b-wt" -b wt 2>/dev/null
( cd "$C" && bash "$INSTALL" --quiet >/dev/null 2>&1; echo $? > "$TMP/r-a" ) &
( cd "$TMP/eleven-b-wt" && bash "$INSTALL" --quiet >/dev/null 2>&1; echo $? > "$TMP/r-b" ) &
wait
leftovers="$(find "$C/.git" -maxdepth 1 -name 'muster-hooks.*' ! -name 'muster-hooks.flock' | wc -l)"
[[ "$(cat "$TMP/r-a")" == 0 && "$(cat "$TMP/r-b")" == 0 && "$leftovers" -eq 0 ]] \
  && grep -q 'main-v' "$(managed "$C")/prepare-commit-msg" && ok "two worktrees at once: one good copy, no leftovers" \
  || bad "two worktrees at once: rc $(cat "$TMP/r-a")/$(cat "$TMP/r-b"), leftovers $leftovers"

# 13. While the installer checks the managed folder, hooks are already off: a stray hook
# placed in a folder that was in use cannot run meanwhile.
C="$(fresh thirteen)"; inst "$C"; hook foreign > "$(managed "$C")/post-checkout"; chmod +x "$(managed "$C")/post-checkout"
( cd "$C" && MUSTER_HOOKS_TEST_PAUSE="$TMP/go13" bash "$INSTALL" >"$TMP/out13" 2>&1; echo $? > "$TMP/r13" ) & PAUSED=$!
for _ in $(seq 1 100); do [[ "$(hp "$C")" == /dev/null ]] && break; sleep 0.1; done
L="$TMP/thirteen.log"; during="$(hp "$C")"
no_hook_ran "$C" "$L" foreign; nr=$?
touch "$TMP/go13"; wait "$PAUSED"
[[ "$during" == /dev/null && $nr -eq 0 && "$(cat "$TMP/r13")" == 1 ]] && ok "during the check hooks are off and the stray hook does not run" || bad "during the check: hooksPath '$during', hook ran $nr, rc $(cat "$TMP/r13")"

# 14. Included configuration files.
# A hooks setting from a file the clone's configuration includes: never reported as off or
# installed when git still sees the checkout's folder.
C="$(fresh fourteen)"; printf '[core]\n\thooksPath = .githooks\n' > "$TMP/inc14.cfg"; git -C "$C" config include.path "$TMP/inc14.cfg"
inst "$C"; rc=$?
[[ $rc -eq 4 ]] && grep -q 'could NOT turn hooks off' "$TMP/out" && ok "an included .githooks that wins over the installer's value: exit 4, says so" || bad "included .githooks: rc $rc, git sees '$(hp "$C")'"
# An include that does not decide the value still stops the installer, with hooks off.
C="$(fresh fourteen-b)"; printf '[user]\n\tname = Included\n' > "$TMP/inc14b.cfg"; git -C "$C" config include.path "$TMP/inc14b.cfg"
inst "$C"; rc=$?
[[ $rc -eq 4 && "$(hp "$C")" == /dev/null ]] && grep -q 'includes other files' "$TMP/out" && ok "a configuration that includes other files: hooks off where possible, exit 4" || bad "includes: rc $rc, git sees '$(hp "$C")'"
# A global configuration that includes .githooks is seen, and overridden by the clone's own.
GLOBAL3="$TMP/global3.gitconfig"; cp "$TMP/global.gitconfig" "$GLOBAL3"; printf '[include]\n\tpath = %s\n' "$TMP/inc14.cfg" >> "$GLOBAL3"
C="$(fresh fourteen-c)"; hook mine > "$C/.git/hooks/pre-commit"; chmod +x "$C/.git/hooks/pre-commit"
( export GIT_CONFIG_GLOBAL="$GLOBAL3"; inst "$C" ); rc=$?
[[ $rc -eq 0 && "$(GIT_CONFIG_GLOBAL="$GLOBAL3" hp "$C")" == "$(managed "$C")" ]] && ok "a global include of .githooks is seen and overridden" || bad "global include: rc $rc, git sees '$(GIT_CONFIG_GLOBAL="$GLOBAL3" hp "$C")'"

# 15. A link into a checkout counts as the checkout even when the last folder does not exist yet.
C="$(fresh fifteen)"; ln -s "$C" "$TMP/alias15"; git -C "$C" config core.hooksPath "$TMP/alias15/.hooks-not-yet"
inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "a link to the checkout with a folder not there yet is the checkout's" || bad "partial link: rc $rc, hooksPath '$(hp "$C")'"

# 15b. A relative .githooks that does not exist on the current branch is a checkout's, and
# reading it never hangs; a link whose target folder does not exist yet, but would be
# inside a checkout, is a checkout's too.
C="$(fresh fifteen-b)"; git -C "$C" config core.hooksPath .githooks; rm -rf "$C/.githooks"
( cd "$C" && timeout 30 bash "$INSTALL" ) >"$TMP/out" 2>&1; rc=$?
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "a relative .githooks that is not there: managed, no hang" || bad "absent relative .githooks: rc $rc"
C="$(fresh fifteen-c)"; ln -s "$C/.not-yet/hooks" "$TMP/dangle15"; git -C "$C" config core.hooksPath "$TMP/dangle15"
inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "a dangling link whose target would be inside the checkout is the checkout's" || bad "dangling link: rc $rc, hooksPath '$(hp "$C")'"

# 16. Worktree markers. An install interrupted after marking but before turning off is
# still recognised; a marker beside a value the user has set since is stale and dropped.
C="$(fresh sixteen)"; git -C "$C" config extensions.worktreeConfig true
git -C "$C" worktree add -q "$TMP/sixteen-wt" -b wt 2>/dev/null
wtcfg "$TMP/sixteen-wt" muster.hooksOverride installer; wtcfg "$TMP/sixteen-wt" core.hooksPath .githooks
inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$TMP/sixteen-wt")" == "$(managed "$C")" ]] && ok "an interrupted mark is recognised: the worktree follows the managed folder" || bad "interrupted mark: rc $rc, '$(hp "$TMP/sixteen-wt")'"
mkdir -p "$TMP/mine16"; wtcfg "$TMP/sixteen-wt" muster.hooksOverride installer; wtcfg "$TMP/sixteen-wt" core.hooksPath "$TMP/mine16"
inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$TMP/sixteen-wt")" == "$TMP/mine16" && -z "$(git -C "$TMP/sixteen-wt" config --worktree --get muster.hooksOverride)" ]] \
  && ok "a stale mark beside the user's own setting: setting kept, mark dropped" || bad "stale mark: rc $rc, '$(hp "$TMP/sixteen-wt")'"
# A worktree the user turned off on purpose (/dev/null, no mark) is left off, and the rest
# of the clone is still managed.
C="$(fresh sixteen-c)"; git -C "$C" config extensions.worktreeConfig true
git -C "$C" worktree add -q "$TMP/sixteen-c-wt" -b wt 2>/dev/null; wtcfg "$TMP/sixteen-c-wt" core.hooksPath /dev/null
inst "$C"; rc1=$?; inst "$C"; rc2=$?
[[ $rc1 -eq 0 && $rc2 -eq 0 && "$(hp "$TMP/sixteen-c-wt")" == /dev/null && "$(hp "$C")" == "$(managed "$C")" ]] \
  && ok "a worktree the user turned off stays off; the clone is managed, also on a second run" || bad "user /dev/null: rc $rc1/$rc2, worktree '$(hp "$TMP/sixteen-c-wt")', clone '$(hp "$C")'"
# The final step is checked: an override that cannot be removed is reported, not called done.
if [[ "$ROOT" != true ]]; then
  C="$(fresh sixteen-b)"; git -C "$C" config extensions.worktreeConfig true
  git -C "$C" worktree add -q "$TMP/sixteen-b-wt" -b wt 2>/dev/null; wtcfg "$TMP/sixteen-b-wt" core.hooksPath .githooks
  WTD="$(git -C "$TMP/sixteen-b-wt" rev-parse --path-format=absolute --git-dir)"
  ( cd "$C" && MUSTER_HOOKS_TEST_PAUSE="$TMP/go16" bash "$INSTALL" >"$TMP/out16" 2>&1; echo $? > "$TMP/r16" ) & PAUSED=$!
  for _ in $(seq 1 100); do [[ "$(git config --file "$WTD/config.worktree" --get core.hooksPath)" == /dev/null ]] && break; sleep 0.1; done
  chmod 555 "$WTD"; touch "$TMP/go16"; wait "$PAUSED"; chmod 755 "$WTD"
  [[ "$(cat "$TMP/r16")" == 1 ]] && grep -q 'not in effect\|could not remove' "$TMP/out16" && ok "an override that cannot be removed: exit 1, says so" || bad "unremovable override: rc $(cat "$TMP/r16")"
fi

# 12. Other setups are left alone.
C="$(fresh twelve)"; mkdir -p "$TMP/userhooks"; git -C "$C" config core.hooksPath "$TMP/userhooks"
inst "$C"; rc=$?
[[ $rc -eq 3 && "$(hp "$C")" == "$TMP/userhooks" ]] && ok "the user's own hooks folder is left alone" || bad "user's own folder: rc $rc"
C="$(fresh twelve-b)"; hook mine > "$C/.git/hooks/pre-commit"; chmod +x "$C/.git/hooks/pre-commit"
inst "$C"; rc=$?
[[ $rc -eq 3 && -z "$(hp "$C")" ]] && ok "active hooks in .git/hooks are left in charge" || bad "active default hooks: rc $rc"
mkdir -p "$TMP/plain"; ( cd "$TMP/plain" && GIT_CEILING_DIRECTORIES="$TMP" bash "$INSTALL" >/dev/null 2>&1 ); rc=$?
[[ $rc -eq 2 ]] && ok "outside a git repository: exit 2" || bad "outside a repository: rc $rc"

[[ $fails -eq 0 ]] && { echo "PASS install-git-hooks"; exit 0; } || { echo "FAILED install-git-hooks: $fails"; exit 1; }
