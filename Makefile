.PHONY: install setup lint format typecheck test web synth test-hooks portability validate-config json-schema check-json-schema audit smoke smoke-quick smoke-todo-sweep smoke-unfinished smoke-saturation smoke-restore seed-dev ci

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

# Unit tests with coverage. Each package's vitest.config.ts sets coverage floors; a drop fails.
test:
	pnpm test

# Build the web interface into frontend/dist (static files; the web stack deploys them).
web:
	pnpm --filter @muster/frontend build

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

# The shipped example schema and observations must validate.
validate-config:
	pnpm -s muster-config validate config/example-schema.yaml
	pnpm -s muster-config validate-observations --schema config/example-schema.yaml config/example-observations/valid/*.json
	@# The upload body (muster-config json) is the schema itself, as JSON.
	pnpm -s muster-config json config/example-schema.yaml | jq -e '.schemaVersion and (.assetTypes | length > 0)' >/dev/null

# Regenerate the machine-readable schemas under docs/schema/ (commit the result).
json-schema:
	pnpm --filter @muster/shared exec tsx src/cli.ts json-schema > docs/schema/inventory-schema.schema.json
	pnpm --filter @muster/shared exec tsx src/cli.ts json-schema --observation > docs/schema/observation-envelope.schema.json
	pnpm prettier --write docs/schema/*.json > /dev/null

# CI: the committed JSON Schemas must match what the code generates (compared as
# canonical JSON, so formatting differences do not matter).
check-json-schema:
	@tmp=$$(mktemp -d) || { echo "check-json-schema: cannot create a temporary directory" >&2; exit 1; }; \
	pnpm --filter @muster/shared exec tsx src/cli.ts json-schema | jq -cS . > "$$tmp/a.json"; \
	pnpm --filter @muster/shared exec tsx src/cli.ts json-schema --observation | jq -cS . > "$$tmp/b.json"; \
	jq -cS . docs/schema/inventory-schema.schema.json > "$$tmp/a2.json"; \
	jq -cS . docs/schema/observation-envelope.schema.json > "$$tmp/b2.json"; \
	if cmp -s "$$tmp/a.json" "$$tmp/a2.json" && cmp -s "$$tmp/b.json" "$$tmp/b2.json"; then \
	  echo "json-schema: up to date"; rm -rf "$$tmp"; \
	else \
	  echo "docs/schema is stale: run 'make json-schema' and commit" >&2; rm -rf "$$tmp"; exit 1; \
	fi

audit:
	pnpm audit --audit-level=high

# End-to-end check of a deployed environment (network + AWS credentials). Run after every deploy;
# not part of ci. Override the target with MUSTER_CONFIG=path/to/config.json.
# smoke-quick: the public API, sign-in, processing and the web interface (a few minutes).
# smoke: smoke-quick, then the repair rebuild's whole cycle when processing is enabled: pause,
#   rebuild into a fresh table, compare, restore (about 30 minutes; it deploys twice).
smoke-quick:
	bash scripts/smoke-dev.sh

# smoke-quick, plus the to-do sweep's live test (ADR-0017 section 12): it stalls the stream for
# about 20 minutes and shows the sweep deciding a report the stream never delivered.
smoke-todo-sweep:
	SMOKE_TODO_SWEEP=1 bash scripts/smoke-dev.sh

# smoke-quick, plus the decision-archive and projection sweeps' live test (ADR-0017 section 12):
# it denies the stream its decision copies for about 20 minutes and shows each sweep finishing
# the work the stream left half done.
smoke-unfinished:
	SMOKE_UNFINISHED=1 bash scripts/smoke-dev.sh

# The evidence restore's whole cycle (ADR-0018). Separate from smoke: it pauses ingestion for one
# to two hours. Through scripts/deploy.sh, which runs it from a checked copy of main for any
# configuration but a disposable one (INV-DEP1).
smoke-restore:
	bash scripts/deploy.sh "$${MUSTER_CONFIG:-infrastructure/config/dev.json}" run smoke-restore.sh

# smoke-quick, plus the saturated stream consumer's live test (ADR-0017 section 12): it holds a
# stream backlog for over half an hour and shows the to-do sweep still working. It sends tens of
# thousands of reports, so point MUSTER_CONFIG at a temporary deployment, environment test (see
# docs/operations/deployment.md, "The saturation test"). About 90 to 120 extra minutes.
smoke-saturation:
	SMOKE_SATURATION=1 bash scripts/smoke-dev.sh

seed-dev:
	bash scripts/seed-dev.sh

# The rebuild cycle goes through scripts/deploy.sh, like smoke-restore.
smoke: smoke-quick
	@cfg=$${MUSTER_CONFIG:-infrastructure/config/dev.json}; \
	if [ "$$(jq -r '.processing.enabled // false' "$$cfg")" = true ]; then bash scripts/deploy.sh "$$cfg" run smoke-rebuild.sh; \
	else echo "smoke: processing is not enabled in $$cfg; rebuild cycle skipped"; fi

# Authoritative pre-merge gate. Requires `make install` first.
ci: lint typecheck test web portability validate-config check-json-schema test-hooks audit
