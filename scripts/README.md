# scripts

Development and CI utilities. Every script is plain bash (one small Node helper, `totp.mjs`), runs without network access unless it
says otherwise, and has a matching `test-*.sh` that `make test-hooks` executes.

| Script | Purpose |
|---|---|
| `setup-dev.sh` | One-time local setup: git hooks and dependencies. |
| `check-portability.sh` | INV-P1: refuses partition, region, account, and endpoint literals in shipped code. |
| `check-dco.sh` | CI: every commit in a range carries `Signed-off-by`. |
| `smoke-dev.sh` | **Network.** End-to-end smoke test of a deployed environment (`make smoke`). Refuses non-dev environments (unless `SMOKE_CONFIRM`) and the wrong account. Leaves two disabled `smoke-test-*` sources and a few observations; always deletes its collector and its temporary sign-in users. |
| `totp.mjs` | Prints the current authenticator (TOTP) code for a secret read from standard input. The smoke test uses it to enroll temporary users. No dependencies. |
| `verify-archiver-iam.sh` | **Network.** Proves the deployed archiver role (ADR-0011) can make its one housekeeping update and is refused evidence updates, other partitions, read-back, and overwriting S3 writes. Copies the role's policies onto a temporary role it deletes afterwards. Dev/test only unless `VERIFY_CONFIRM`. |
| `convert-legacy-observations.sh` | **Network.** Runs the one-time ADR-0011 legacy conversion through the deployed conversion function. See `docs/operations/archive-legacy-conversion.md`. |
| `claude-hooks/guard-git-push.sh` | Agent guard: no pushes to `main`, no bare `--force`. |
| `claude-hooks/guard-secrets.sh` | Agent guard: no staging or committing secret files. |
| `claude-hooks/guard-egress.sh` | Agent guard: asks before network access to a host outside `.claude/egress-allowlist.txt`. |
| `claude-hooks/bootstrap-git-hooks.sh` | Session start: wires `core.hooksPath` when unset. |
