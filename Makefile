.PHONY: install setup lint format typecheck test synth test-hooks portability audit ci

install:
	pnpm install --frozen-lockfile

# One-time local setup: git hooks (attribution + DCO) and dependencies.
setup:
	bash scripts/setup-dev.sh

lint:
	pnpm lint
	pnpm format:check

typecheck:
	pnpm typecheck

test:
	pnpm test

# CDK synth with cdk-nag runs inside the infrastructure tests; this target
# produces the template for inspection.
synth:
	pnpm synth

# Self-contained shell tests for the guard hooks and helper scripts. No node deps.
test-hooks:
	@set -e; found=0; \
	for t in scripts/test-*.sh scripts/claude-hooks/test-*.sh; do \
		[ -f "$$t" ] || continue; \
		found=$$((found+1)); \
		echo "--- $$t"; \
		bash "$$t"; \
	done; \
	[ "$$found" -gt 0 ] || { echo "test-hooks: no test scripts found" >&2; exit 1; }; \
	echo "test-hooks: $$found test script(s) passed"

# INV-P1: no partition/region/account literals in infrastructure or backend code.
portability:
	bash scripts/check-portability.sh

audit:
	pnpm audit --audit-level=high

# Authoritative pre-merge gate. Requires `make install` first.
ci: lint typecheck test portability test-hooks audit
