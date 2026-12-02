#!/usr/bin/env bash
# Tests for scripts/install-git-hooks.sh: throwaway clones of a throwaway "origin",
# with a branch that tries to run its own hooks on checkout and commit.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL="$HERE/install-git-hooks.sh"
TMP="$(mktemp -d)" || { echo "test-install-git-hooks: cannot create a temporary directory" >&2; exit 1; }
[[ -n "$TMP" && -d "$TMP" && "$TMP" != / ]] || exit 1 # never carry on with an empty or root path
trap 'rm -rf "$TMP"' EXIT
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

# Control: with the old setting, checking out a branch runs that branch's hook.
C="$(fresh control)"; git -C "$C" config core.hooksPath .githooks; L="$TMP/control.log"
HOOKLOG="$L" git -C "$C" checkout -q -b e origin/evil 2>/dev/null
ran "$L" evil-checkout && ok "control: the old .githooks setting runs a branch's hook" || bad "control: the old setting did not run the branch's hook"

# 1. A fresh clone gets main's hook in the managed folder, and commits run it.
C="$(fresh one)"; inst "$C"; rc=$?
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "fresh clone: installed, core.hooksPath is the managed folder" || bad "fresh clone: rc $rc, hooksPath '$(hp "$C")'"
L="$TMP/one.log"; echo x >> "$C/README"; git -C "$C" add README
HOOKLOG="$L" git -C "$C" commit -q -m one >/dev/null 2>&1
ran "$L" main && ok "fresh clone: a commit runs main's hook" || bad "fresh clone: main's hook did not run"

# 2. The copy comes from the trusted ref, not the checked-out tree; a branch's hooks never run.
C="$(fresh two)"; git -C "$C" checkout -q -b e origin/evil; inst "$C"; rc=$?
grep -q 'evil' "$(managed "$C")/prepare-commit-msg" && bad "installed copy came from the checkout" || ok "installed copy comes from origin/main, not the checkout"
L="$TMP/two.log"; git -C "$C" checkout -q main; HOOKLOG="$L" git -C "$C" checkout -q e
ran "$L" evil-checkout && bad "a branch's post-checkout hook ran" || ok "a branch's post-checkout hook does not run"
echo y >> "$C/README"; git -C "$C" add README; HOOKLOG="$L" git -C "$C" commit -q -m two >/dev/null 2>&1
ran "$L" main && ! ran "$L" evil && ok "on the branch, a commit runs main's hook, not the branch's" || bad "commit on the branch ran the wrong hook"

# 3. An old clone moves over; dormant hooks in .git/hooks stay dormant.
C="$(fresh three)"; git -C "$C" config core.hooksPath .githooks
hook dormant > "$C/.git/hooks/post-checkout"; chmod +x "$C/.git/hooks/post-checkout"
inst "$C"; rc=$?; L="$TMP/three.log"
HOOKLOG="$L" git -C "$C" checkout -q -b e origin/evil
[[ $rc -eq 0 && "$(hp "$C")" == "$(managed "$C")" ]] && ok "old clone: moved to the managed folder" || bad "old clone: rc $rc, hooksPath '$(hp "$C")'"
ran "$L" dormant || ran "$L" evil-checkout && bad "old clone: a dormant or branch hook ran" || ok "old clone: neither dormant nor branch hooks run"

# 4. When installing fails, hooks are off: no checkout's hook and no dormant hook runs.
C="$(fresh four)"; git -C "$C" config core.hooksPath .githooks; git -C "$C" config muster.hooksRef refs/remotes/origin/missing
hook dormant > "$C/.git/hooks/post-checkout"; chmod +x "$C/.git/hooks/post-checkout"
inst "$C"; rc=$?; L="$TMP/four.log"
HOOKLOG="$L" git -C "$C" checkout -q -b e origin/evil
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "missing trusted ref: exit 1, hooks off" || bad "missing trusted ref: rc $rc, hooksPath '$(hp "$C")'"
ran "$L" dormant || ran "$L" evil-checkout && bad "missing trusted ref: a hook ran" || ok "missing trusted ref: no hook runs"
grep -q 'hooks are off' "$TMP/out" && ok "missing trusted ref: says why" || bad "missing trusted ref: no explanation"

# 5. A foreign file in the managed folder: refused, and it never runs.
C="$(fresh five)"; git -C "$C" config core.hooksPath .githooks
mkdir -p "$(managed "$C")"; hook foreign > "$(managed "$C")/post-checkout"; chmod +x "$(managed "$C")/post-checkout"
inst "$C"; rc=$?; L="$TMP/five.log"
HOOKLOG="$L" git -C "$C" checkout -q -b e origin/evil
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "foreign file in the managed folder: exit 1, hooks off" || bad "foreign file: rc $rc, hooksPath '$(hp "$C")'"
ran "$L" foreign && bad "the foreign hook ran" || ok "the foreign hook never runs"
# ...and also when the managed folder was already in use.
C="$(fresh five-b)"; inst "$C"; hook foreign > "$(managed "$C")/post-checkout"; chmod +x "$(managed "$C")/post-checkout"
inst "$C"; rc=$?; L="$TMP/five-b.log"; HOOKLOG="$L" git -C "$C" checkout -q -b e origin/evil
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ! ran "$L" foreign && ok "foreign file added later: refused and never runs" || bad "foreign file added later: rc $rc, hooksPath '$(hp "$C")'"

# 6. A global .githooks setting is not exposed, on failure or success.
GLOBAL2="$TMP/global2.gitconfig"; cp "$TMP/global.gitconfig" "$GLOBAL2"; printf '[core]\n\thooksPath = .githooks\n' >> "$GLOBAL2"
C="$(fresh six)"
GIT_CONFIG_GLOBAL="$GLOBAL2" git -C "$C" config muster.hooksRef refs/remotes/origin/missing
( export GIT_CONFIG_GLOBAL="$GLOBAL2"; inst "$C" ); rc=$?; L="$TMP/six.log"
( export GIT_CONFIG_GLOBAL="$GLOBAL2" HOOKLOG="$L"; git -C "$C" checkout -q -b e origin/evil )
[[ $rc -eq 1 && "$(GIT_CONFIG_GLOBAL="$GLOBAL2" hp "$C")" == /dev/null ]] && ! ran "$L" evil-checkout \
  && ok "global .githooks: hooks off on failure, branch hook does not run" || bad "global .githooks on failure: rc $rc"
git -C "$C" config --unset muster.hooksRef
( export GIT_CONFIG_GLOBAL="$GLOBAL2"; inst "$C" ); rc=$?
[[ $rc -eq 0 && "$(GIT_CONFIG_GLOBAL="$GLOBAL2" hp "$C")" == "$(managed "$C")" ]] && ok "global .githooks: overridden by the managed folder" || bad "global .githooks on success: rc $rc"

# 7. A worktree-specific .githooks setting is corrected; that worktree runs main's hook.
C="$(fresh seven)"; git -C "$C" config extensions.worktreeConfig true; git -C "$C" config core.hooksPath .githooks
git -C "$C" worktree add -q "$TMP/seven-wt" -b wt 2>/dev/null; git -C "$TMP/seven-wt" config --worktree core.hooksPath .githooks
inst "$C"; rc=$?; L="$TMP/seven.log"
HOOKLOG="$L" git -C "$TMP/seven-wt" checkout -q -b e origin/evil
[[ $rc -eq 0 && "$(hp "$TMP/seven-wt")" == "$(managed "$C")" ]] && ! ran "$L" evil-checkout \
  && ok "worktree-specific setting corrected" || bad "worktree-specific: rc $rc, hooksPath '$(hp "$TMP/seven-wt")'"

# 8. Symbolic links are refused: the hook file, or the managed folder itself.
C="$(fresh eight)"; mkdir -p "$(managed "$C")"; ln -s /bin/true "$(managed "$C")/prepare-commit-msg"
inst "$C"; rc=$?
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "symbolic link as the hook: refused" || bad "symlinked hook: rc $rc"
C="$(fresh eight-b)"; mkdir -p "$TMP/elsewhere"; ln -s "$TMP/elsewhere" "$(managed "$C")"
inst "$C"; rc=$?
[[ $rc -eq 1 && "$(hp "$C")" == /dev/null ]] && ok "symbolic link as the managed folder: refused" || bad "symlinked folder: rc $rc"

# 9. A refresh when main's hook changes; up to date is quiet.
C="$(fresh nine)"; inst "$C"
hook main-v2 > "$S/.githooks/prepare-commit-msg"; git -C "$S" commit -q -am v2 --no-verify; git -C "$S" push -q origin main
inst "$C" --quiet; rc=$?
grep -q 'main-v2' "$(managed "$C")/prepare-commit-msg" && bad "refreshed before fetching" || ok "no refresh before the new main is fetched"
git -C "$C" fetch -q origin; inst "$C" --quiet; rc=$?
[[ $rc -eq 0 ]] && grep -q 'main-v2' "$(managed "$C")/prepare-commit-msg" && ok "refreshed once main is fetched" || bad "refresh: rc $rc"
inst "$C" --quiet; rc=$?
[[ $rc -eq 0 && ! -s "$TMP/out" ]] && ok "up to date: quiet, exit 0" || bad "up to date: rc $rc, output '$(cat "$TMP/out")'"

# 10. Two worktrees installing at once end with one good copy and no leftovers.
C="$(fresh ten)"; git -C "$C" worktree add -q "$TMP/ten-wt" -b wt 2>/dev/null
( cd "$C" && bash "$INSTALL" --quiet >/dev/null 2>&1; echo $? > "$TMP/ten-a" ) &
( cd "$TMP/ten-wt" && bash "$INSTALL" --quiet >/dev/null 2>&1; echo $? > "$TMP/ten-b" ) &
wait
leftovers="$(find "$C/.git" -maxdepth 1 -name 'muster-hooks.*' | wc -l)"
[[ "$(cat "$TMP/ten-a")" == 0 && "$(cat "$TMP/ten-b")" == 0 && "$leftovers" -eq 0 ]] \
  && grep -q 'main-v2' "$(managed "$C")/prepare-commit-msg" && ok "two worktrees at once: one good copy, no leftovers" \
  || bad "two worktrees at once: rc $(cat "$TMP/ten-a")/$(cat "$TMP/ten-b"), leftovers $leftovers"

# 11. Other setups are left alone.
C="$(fresh eleven)"; mkdir -p "$TMP/userhooks"; git -C "$C" config core.hooksPath "$TMP/userhooks"
inst "$C"; rc=$?
[[ $rc -eq 3 && "$(hp "$C")" == "$TMP/userhooks" ]] && ok "the user's own hooks folder is left alone" || bad "user's own folder: rc $rc"
C="$(fresh eleven-b)"; hook mine > "$C/.git/hooks/pre-commit"; chmod +x "$C/.git/hooks/pre-commit"
inst "$C"; rc=$?
[[ $rc -eq 3 && -z "$(hp "$C")" ]] && ok "active hooks in .git/hooks are left in charge" || bad "active default hooks: rc $rc"
mkdir -p "$TMP/plain"; ( cd "$TMP/plain" && GIT_CEILING_DIRECTORIES="$TMP" bash "$INSTALL" >/dev/null 2>&1 ); rc=$?
[[ $rc -eq 2 ]] && ok "outside a git repository: exit 2" || bad "outside a repository: rc $rc"

[[ $fails -eq 0 ]] && { echo "PASS install-git-hooks"; exit 0; } || { echo "FAILED install-git-hooks: $fails"; exit 1; }
