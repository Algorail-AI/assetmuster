# Machine-readable schemas

Generated files. Do not edit by hand; regenerate with `make json-schema` and commit. CI fails
if they are stale.

- `inventory-schema.schema.json`: the format of an organization's inventory schema YAML.
- `observation-envelope.schema.json`: the observation envelope collectors submit.

Both are JSON Schema draft 2020-12, produced from the definitions in `shared/src/`.
