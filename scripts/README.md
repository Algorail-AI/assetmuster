# scripts

Development and CI utilities. Every script is plain bash (one small Node helper, `totp.mjs`), runs without network access unless it
says otherwise, and has a matching `test-*.sh` that `make test-hooks` executes.

| Script | Purpose |
|---|---|
| `setup-dev.sh` | One-time local setup: git hooks and dependencies. |
| `check-portability.sh` | INV-P1: refuses partition, region, account, and endpoint literals in shipped code. |
| `check-dco.sh` | CI: every commit in a range carries `Signed-off-by`. |
| `smoke-dev.sh` | **Network.** End-to-end smoke test of a deployed environment (`make smoke`). Refuses non-dev environments (unless `SMOKE_CONFIRM`) and the wrong account. Leaves two disabled `smoke-test-*` sources and a few observations; always deletes its collector and its temporary sign-in users. With `SMOKE_TODO_SWEEP=1` (`make smoke-todo-sweep`, dev/test only, about 20 minutes more) it also stalls the processing worker's stream mapping and proves the to-do sweep decides a report the stream never delivered; it always re-enables the mapping. With `SMOKE_UNFINISHED=1` (`make smoke-unfinished`, dev/test only, about 20 minutes more) it denies both resolver roles their decision copies to S3 and proves the decision-archive and projection sweeps finish a report the stream left half done; it always removes the denies. |
| `seed-dev.sh` | **Network.** Loads the permanent synthetic dev data set (`make seed-dev`): 16 `seed-*` sources, about 21,000 invented observations through the real ingest API. Repeatable (fixed observation ids). Dev/test only unless `SEED_CONFIRM`; always deletes its temporary collector. |
| `rebuild.sh` | **Network.** Runs a repair rebuild (ADR-0017 section 13), or one stage of an evidence restore for `restore.sh`. |
| `remerge-now.sh` | **Network.** Runs the re-merge pass now (ADR-0017 section 7) instead of waiting for its hourly schedule, and prints its report, including whether every asset is current under the active rules. One run at a time: exits 3 if one is already going; refuses while processing is paused. |
| `smoke-rebuild.sh` | **Network, deploys.** The repair rebuild's whole cycle, part of `make smoke`. `--preflight` runs only its read-only checks. |
| `restore.sh` | **Network, deploys.** Runs an evidence restore (ADR-0018): builds each stage's configuration, previews and asks before each deploy, resumable by run id. |
| `smoke-restore.sh` | **Network, deploys.** The evidence restore's whole cycle up to the switch, then discarded (`make smoke-restore`); measures the rate per shard. Dev/test only, `removalPolicy` destroy only. |
| `totp.mjs` | Prints the current authenticator (TOTP) code for a secret read from standard input. The smoke test uses it to enroll temporary users. No dependencies. |
| `verify-archiver-iam.sh` | **Network.** Proves the deployed archiver role (ADR-0011) can make its one housekeeping update and is refused evidence updates, other partitions, read-back, and overwriting S3 writes. Copies each role's policies onto a temporary role of its own, deleted afterwards, so no answer can come from a role probed earlier, and waits up to 3 minutes (`MUSTER_IAM_WAIT_SECONDS`) for them to take effect; a role still refused after that is one "timed out" failure with the error, its allowed probes are skipped rather than reported as wrong, and an action allowed where it should be denied still fails. Because IAM endpoints can disagree for a while even after that, a probe refused where it should be allowed (or should get another error) is retried every 3 seconds for up to a minute of real time and reports how long it took; an allow where a refusal is wanted is never retried, and every refusal is asked twice, so one endpoint still answering with an older policy cannot make a grant look refused. An error other than a refusal is reported, not waited out as a timeout. Dev/test only unless `VERIFY_CONFIRM`. |
| `claude-hooks/guard-git-push.sh` | Agent guard: no pushes to `main`, no bare `--force`. A push that takes its branch from the checkout (`git push`, `HEAD`, `@`) is judged in every directory the command might run git in (`cd`, `pushd`, `-C`, `GIT_DIR`, `env -C`), and blocked when that cannot be told. |
| `claude-hooks/guard-secrets.sh` | Agent guard: no staging or committing secret files. |
| `claude-hooks/guard-egress.sh` | Agent guard: asks before network access to a host outside `.claude/egress-allowlist.txt`. A misconfiguration or a failure of the guard asks too. |
| `claude-hooks/bootstrap-git-hooks.sh` | Session start: wires `core.hooksPath` when unset. |
| `claude-hooks/test-hook-settings.sh` | Checks `.claude/settings.json`: each guard is wired, and every guard hook has a 30-second limit and blocks when it runs out of time or cannot start. |
| `claude-hooks/lib/` | Shared by the guards: shell-word splitting that expands nothing (`shell-words.sh`) and git command parsing (`git-command-parse.sh`). |
| `test-hermetic.sh` | Tests the tests: every temporary directory is checked, and inherited AWS settings never reach the offline tests. |
