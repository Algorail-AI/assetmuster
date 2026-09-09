# shared

Definitions used by every other package: the inventory schema format and its compiler, the
observation envelope and validator, and the normalization rules. No AWS dependencies, so it
runs anywhere (collectors, the frontend build, CI).

```bash
pnpm --filter @muster/shared muster-config validate config/example-schema.yaml
pnpm --filter @muster/shared muster-config validate-observations --schema config/example-schema.yaml --source example-cmdb config/example-observations/valid/*.json
pnpm --filter @muster/shared muster-config json-schema [--observation]
```

Layout: `src/schema/` (format, compiler, loader), `src/observation/` (envelope, value checks,
validator), `src/normalize/` (identifier and value normalization), `src/cli.ts`.
