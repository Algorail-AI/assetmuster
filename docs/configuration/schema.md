# Inventory schema configuration

The inventory schema is the YAML file where your organization defines what Muster tracks:
asset types, the identifiers that tell assets apart, the fields each asset carries, freshness
expectations, and the rules that decide when two reports describe the same asset. The
application code never changes when this file changes.

- Example: [`config/example-schema.yaml`](../../config/example-schema.yaml)
- Machine-readable format: [`docs/schema/inventory-schema.schema.json`](../schema/inventory-schema.schema.json)
  (a JSON Schema; point your editor at it for completion and inline errors)
- Validate: `pnpm muster-config validate path/to/schema.yaml`

Muster refuses to activate a schema that fails validation, and it reports its problems at
once with a path into the file, so a fix is usually one pass rather than a loop. The list stops
at 100 problems (the shape and cross-reference problems first, then numbers that cannot be
stored), with a last entry saying more were left out; a path or message longer than 500
characters is cut short. In a path, a key other than a plain name (a letter or `_`, then letters,
digits, `_` or `-`) is quoted in brackets, as in `extra["a.b"]`, so a key `a.b` and a key `b`
inside a key `a` never share a path. Activation and the `validate` and `json` commands report the
same list.

## The document

```yaml
schemaVersion: "1.0"        # your version label for this schema; recorded on every observation
name: ...                   # optional
description: ...            # optional
assetTypes: [...]
identifierTypes: [...]
fields: [...]
freshness: {...}            # optional, defaults shown below
correlation: {...}          # optional
defaults: {...}             # optional
```

Unknown keys anywhere are errors, so a typo cannot silently do nothing.

## Asset types

```yaml
assetTypes:
  - name: virtual-system     # lowercase kebab-case; used in observations and keys
    label: Virtual system    # shown in the UI
    description: ...         # optional
```

Fields and correlation rules can be restricted to some asset types. A field with no
`appliesTo` applies to all of them.

## Identifier types

Identifiers are the evidence Muster uses to decide which asset an observation belongs to.
They are never the asset's key; the asset ID is generated internally and never changes.

```yaml
identifierTypes:
  - name: serial-number
    label: Serial number
    strength: strong                        # strong | weak
    namespace: { kind: field, field: vendor }
    normalization: lowercase                # exact | trim | lowercase | hostname | ip | mac | uri
    pattern: "^[A-Z0-9]{6,}$"               # optional regular expression on the raw value (supported subset, see below)
```

**Strength.** A `strong` identifier denotes exactly one live asset within its namespace, so
Muster claims it exclusively when an asset is created and refuses to let a second asset claim
the same value. Cloud resource IDs in fully qualified form (an ARN), hypervisor VM IDs, and
vendor serials are strong. A `weak` identifier is useful but routinely shared or reused:
hostnames, IP addresses, MAC addresses on virtual interfaces. Several assets may share one.

**Namespace.** What makes the value unique. `global`: the value alone. `source`: unique only
within the submitting source (right for a source's own record IDs). `field`: unique within the
value of another identifier or attribute in the same observation, named by `field` (a serial
within its `vendor`, a VM ID within its `hypervisor`). If an observation carries a
field-namespaced identifier without the namespacing value, it is rejected.

**Normalization.** Applied before comparison and storage. `hostname` lowercases and strips a
trailing dot. `ip` canonicalizes IPv4 (no leading zeros) and IPv6 (RFC 5952). `mac` produces
twelve lowercase hex digits with colons. `uri` lowercases scheme and host. The raw value is
kept alongside the normalized one.

**Patterns cannot blow up.** Because patterns run against untrusted collector input, Muster
does not use JavaScript's regular-expression engine to match them. It compiles each pattern
into a small state machine and simulates it, which costs at most (input length) x (pattern
size) steps for any pattern at all, so `(a+)+`-style patterns that hang other engines are
harmless here. The supported syntax is the everyday subset: literals, `\d \w \s` and their
negations, `\xHH` and `\uHHHH`, `.`, character classes with ranges and negation, groups,
alternation, `* + ? {n} {n,} {n,m}` (counts up to 100), and the anchors `^` and `$`.
Patterns work on Unicode code points (an emoji is one character, as with JavaScript's `u`
flag). Backreferences, lookaround, named groups, word boundaries, and unicode property escapes
are refused at schema validation time with a message saying so. The same applies to
`validation.pattern` on fields.

**Format after normalization.** An identifier with `normalization: ip`, `mac`, `hostname`, or
`uri` must have that shape after normalization; `999.1.1.1` under `ip` is rejected, not stored.

**Namespace chains are not supported.** An identifier may be namespaced by another identifier
only if that one is namespaced by `global` or `source`. The referenced identifier's complete
identity (type, namespace, value) becomes the namespace, so two sources' native ID `123` stay
distinct. Stored namespaces are encoded with their kind so they can never collide:
`src:<sourceId>`, `id:<type>#<namespace>#<value>`, or `attr:<field>#<value>`; a global
namespace is the empty string, and every component has `#` and `%` percent-encoded so a value
containing the separator cannot shift boundaries. Namespaces are resolved in dependency order, whatever order the
collector wrote the identifiers in.

## Fields

```yaml
fields:
  - name: os.release            # camelCase segments joined by dots
    label: OS release
    description: ...
    type: string                # see the type table
    required: false             # completeness expectation, evaluated on the merged record
    appliesTo: [virtual-system, physical-system]
    default: ...                # optional
    validation: { pattern: "...", minLength: 1, maxLength: 64, minimum: 0, maximum: 10 }
    allowedValues: [...]        # required for type enum
    searchable: true
    sortable: true
    lowCardinality: false       # true for fields with few distinct values (status, environment)
    display: true
    exportable: true
    includeInDefaultExport: false
    sensitivity: internal       # internal | confidential | restricted
    manuallyMaintainable: false # may a data steward set this by hand
    freshnessHours: 720         # field-level freshness override
    merge:
      strategy: precedence      # see merge strategies
      sourcePriority: [example-endpoint-agent, example-scanner]
      authoritativeSources: [...]  # for authoritative_only
    normalization: exact
```

### Types

| Type | Accepts | Notes |
|---|---|---|
| `string` | text | `validation.pattern`, `minLength`, `maxLength` apply |
| `number` | a number DynamoDB stores exactly: zero, or a magnitude from 1e-130 to 9,007,199,254,740,991 | `minimum`, `maximum` apply; the storable range is checked inside lists and objects too. Larger integers are sent as strings; a decimal with more than about 17 significant digits is rounded when parsed; `1e-400` parses as zero |
| `integer` | whole number, in the same range | same |
| `boolean` | `true` or `false` | |
| `date` | `YYYY-MM-DD` | must be a real calendar date |
| `datetime` | RFC 3339 timestamp with zone | stored in UTC |
| `email` | address with one `@` and a dotted domain | |
| `uri` | absolute URI with a scheme | |
| `ipAddress` | IPv4 or IPv6 | |
| `hostname` | RFC 1123 labels | |
| `enum` | one of `allowedValues` | |
| `list` | array of one scalar type, given by `items` | at most 100 entries; `items: enum` uses `allowedValues` |
| `object` | a small plain key/value map | not sortable; keys `__proto__`, `constructor`, `prototype` refused |
| `artifact` | a reference `{ sha256, mediaType, bytes, kind?, uri? }` | the content lives in S3 |

### Limits that the validator enforces

These come from the storage design (docs/design/data-model.md, sections 6.4 and 6.5) and are
not adjustable in the schema.

| Limit | Value | Why |
|---|---|---|
| Fields per asset type | 250 | keeps a merged record under the DynamoDB item size |
| Searchable or sortable fields per asset type | 40 | keeps an update inside one DynamoDB transaction |
| Any single value, serialized as JSON (quotes included) | 1 KB | same budget; larger content is an artifact |
| Normalized value of a searchable or sortable field | 256 bytes | fits the index sort key |
| Identifier value | 256 bytes | fits the lookup key |
| List entries | 100 | |
| Nesting depth of a value | 8 | |
| Name of an asset type, identifier type, or field | 64 characters | keys stay small |
| One accepted observation, serialized | 300 KB | a first, simple bound on its size |
| One accepted observation, as the DynamoDB item ingestion writes and the archiver later updates | 400 KB, counted generously | DynamoDB's item limit. Nested lists and numbers count above their JSON size, so this can refuse an observation under 300 KB. The count never comes out under DynamoDB's own, and so can refuse a few observations close to the limit that DynamoDB would accept |
| `observedAt` | at most 5 minutes after receipt | a collector's fast clock cannot put its reports ahead of later ones; no lower bound |
| The whole schema document, as a DynamoDB item | 300 KB | stored whole in one control-table item; DynamoDB counts nested lists and numbers a little above their JSON size |
| Every number in the schema document (defaults, validation bounds, freshness and correlation settings) | zero, or a magnitude from 1e-130 to 9,007,199,254,740,991 | stored exactly |

A field name may not also be a prefix of another field (`os` and `os.release` cannot both
exist), because attributes are a flat map.

The checks on numbers and on `observedAt` are made when something new comes in: a schema being
activated (and the CLI's `validate` and `json` commands), a source being registered, an
observation being submitted. A schema revision already active, and observations already stored,
are not checked against them again, so they keep working as they did.

### `sensitivity`: who may read a field

`sensitivity` is `internal` (the default), `confidential` or `restricted`. Every role may read
`internal` fields; each deployment sets which roles may read the other two (ADR-0012; by default
stewards read `confidential`, administrators and auditors also `restricted`, and operators and
readers neither). Anyone else sees the field masked, cannot search, sort or export it, and sees
only that it changed in history. `public` was a fourth level until 2026-11-04 and is now refused:
use `internal`. A confidential field may still be `searchable` or `sortable`; only cleared roles
can use that.

### What the export settings do

The inventory's CSV export (`GET /v1/assets.csv`, and **Export CSV** on the Inventory page)
offers every field of the asset type except those marked `exportable: false`. The fields marked
`includeInDefaultExport: true` start ticked, in the order the schema lists them; a person can
add others and change the order. `display` does not affect exports.

A field above the person's clearance (ADR-0012; `docs/operations/deployment.md`, Field
clearance) is withheld from them, on screen and in exports: it is left out of their default
columns, and asking for it is refused. Every
cell is escaped on the server: an apostrophe goes before anything a spreadsheet could run as a
formula, at the start of a cell and after a `;`, `,`, tab or line break inside it (so a list
entry `=x` comes out as `'=x`). Lists are written as their entries joined with "; ", and objects
and artifact references as JSON.

### `required` does not reject observations

Collectors rarely know every field. `required: true` means "the merged record should have
this"; a record missing it gets a completeness finding. An observation that omits a required
field is still accepted.

## Merge strategies

When several sources report the same field, the strategy picks the current value.

| Strategy | Behaviour |
|---|---|
| `manual_then_precedence` (default) | a live manual value wins; otherwise `sourcePriority` order; otherwise the source's default priority; ties by most recent observation |
| `precedence` | same, but manual values are ignored for this field |
| `freshest` | most recent observation wins regardless of source |
| `authoritative_only` | only `authoritativeSources` may supply the field; other sources' values are recorded as conflicts |

## Freshness

```yaml
freshness:
  defaultHours: 24              # every active asset must be observed at least this often
  expiringAfterFraction: 0.75   # "expiring" once 75% of the threshold has elapsed
  byAssetType:
    specialized-equipment: 168
```

Source-level overrides live in source registration; environment-level ones in deployment
configuration; per-asset exceptions are data.

Nothing evaluates freshness yet. When the freshness evaluation is built, a grace period after
the threshold, 6 hours by default, takes the place of `expiringAfterFraction`: an asset is
"expiring" once its threshold has passed and stale once the grace has too, so a source reporting
once a day raises nothing on a normal day (ADR-0019 section 1). `expiringAfterFraction` then stays
accepted but unused, so stored schema revisions that set it still load.

## Correlation rules

```yaml
correlation:
  threshold: 0.9
  rules:
    - name: vendor-serial
      assetTypes: [physical-system, network-device]
      identifiers: [serial-number]     # all listed identifiers must match (composite when several)
      match: normalized                # exact | normalized
      confidence: 0.98
```

Rules run in order. A match at or above `threshold` attaches the observation; a match below it,
or more than one candidate, goes to a steward. A rule whose confidence is below the threshold is
reported as a problem because it could never do anything but create review items. Muster never
merges two existing assets automatically.

## Validating observations against a schema

```bash
pnpm muster-config validate-observations --schema config/example-schema.yaml \
  config/example-observations/valid/*.json
```

The output names every problem with a path (`attributes.cpuCount: expected an integer`) and is
the same text a collector gets back from the API. A message names the rule a value broke, in
Muster's own words (`attributes.environment: is not one of the allowed values`), with at most a
count or a list position: never the field's settings, never the value, and never other text
from the observation, such as the name of a member the format does not have. A path holds only the place: a member the format defines, a
list position, or a field or identifier type by its name, kept only when that key is a
well-formed name: one that meets every naming rule for its kind, the 64-character limit and the
reserved names included. A malformed key is reported at `attributes` or `identifiers` without it, and
an unknown member at the object that holds it, unnamed. So a problem carries no value and no
other text from the observation, except a well-formed field or identifier type name in its path,
which makes problems safe to log. The schema says what the settings are. Without `--source`, each
envelope's own `sourceId` is trusted with no field or asset-type restrictions; pass `--source
<id>` to check that a file's observations really come from one source. The local check differs
from the API in a few ways (it cannot apply the stored-size limit, the source's registration or
the checks on a whole request, and it uses this machine's clock for `observedAt`); the
[collector guide](../collectors/guide.md#3-build-observations) lists them. Run these from the
repository root.

### What "normalized" means for stored values

Accepted attribute values are stored in normalized form: the field's `normalization` rule for
strings (and each entry of a list, by the list's item type), hostname and IP canonical forms for
those types, and UTC for `datetime` values. Timestamps are stored fixed-width with nine
fractional digits (`2026-09-07T13:31:20.000100000Z`) so they sort correctly as text while
keeping every digit of precision the source supplied. Size limits are checked on the value as
stored, after normalization. The exact bytes the collector sent are kept separately as raw
evidence.

An `enum` field's `allowedValues` must already be in the field's normalized form (for example
lowercase when `normalization: lowercase`), so a reported value can never pass validation and
then be stored as something the field would reject.
