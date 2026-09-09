# config

Example, organization-neutral configuration: an inventory schema and export profiles. A deploying
organization copies these outside the public repository and edits them; the application never
needs code changes to accept different fields.

- `example-schema.yaml`: a complete example exercising every field type, identifier strength,
  merge strategy, and correlation rule shape. Guide: `docs/configuration/schema.md`.
- `example-observations/`: synthetic observations, valid and invalid, used by tests and the
  `muster-config` tool.
- `example-exports.yaml`: illustrative export profile (format finalized with the export batch).

Validate a schema: `pnpm --filter @muster/shared muster-config validate config/example-schema.yaml`
