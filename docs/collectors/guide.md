# Writing a collector

A collector is any program, anywhere, that gathers facts about assets and submits them to
Muster over HTTPS. It never needs inbound access from Muster, only outbound HTTPS to the API and
the token endpoint. This guide covers the contract; the shipped example collectors (planned)
show it in a few languages.

## 1. Get registered

An administrator registers a **source** (what the data is attributed to) and a **collector**
(the machine identity that submits it). Registration returns a client id and a client secret.
The secret is shown once. Store it the way you would any service credential: a secrets manager,
a root-only file, never in a script or a repository.

## 2. Get a token

Exchange the credentials for a short-lived access token (fifteen minutes) using the OAuth
client credentials grant. The administrator gives you three stack outputs of your deployment:
`TokenUrl`, `ApiUrl` and the scope. Set both addresses before sending any credentials. The
addresses in the API description (`docs/api/openapi.yaml`) are placeholders under `example.com`:
give a client generated from it your own `TokenUrl` as well as your `ApiUrl`, since changing its
server address does not change its token address.

Credentials never go on a command line, where any local user can read them in the process list.
These examples are bash, and call its built-in `printf` explicitly: what it prints reaches `curl`
on its standard input (`-K -` reads options from there) and never appears as an argument. Keep the
values in shell variables that are not exported, and do not trace the script (`set -x`). Each
value is checked first, so it cannot break out of its line.

```bash
# A value with any other character could break out of curl's config line.
safe() { [[ $1 =~ ^[A-Za-z0-9._~+/=-]+$ ]]; }
safe "$CLIENT_ID" && safe "$CLIENT_SECRET" || { echo 'unexpected credential characters' >&2; exit 1; }
TOKEN=$(builtin printf 'user = "%s:%s"\n' "$CLIENT_ID" "$CLIENT_SECRET" |
  curl -sS --fail --proto =https -K - \
    -d 'grant_type=client_credentials&scope=muster-ingest/observations:write' \
    "$TOKEN_URL" | jq -r '.access_token // empty')
safe "$TOKEN" || { echo 'no token' >&2; exit 1; }
```

Cache the token and refresh it when it expires; do not request a new one per observation.

## 3. Build observations

An observation says: source S saw asset-ish thing X with these values at time T. The full
format is in [`../schema/observation-envelope.schema.json`](../schema/observation-envelope.schema.json);
the fields that matter most:

| Field | What to put |
|---|---|
| `sourceId` | The registered source id. Every observation in one request must use the same one. |
| `collectorId` | Optional. If present it must be your own registered collector id; Muster records the authenticated collector regardless. |
| `observationId` | Your own unique id for this report within your source. Resubmitting the same id while Muster still holds the observation is harmless (a duplicate, never an overwrite; section 6 says for how long), so make it stable: a record id plus a poll timestamp works well. |
| `observedAt` | When you actually saw the data, RFC 3339 with a time zone. At most 5 minutes after Muster receives the request: a later time is rejected, with a message to check the collector's clock. There is no lower bound, so late history is accepted. Kept to the nanosecond, in UTC. |
| `assetType` | One of the schema's asset types. |
| `observationMode` | `snapshot` (fields you did not send are no longer reported by you) or `patch` (unsent fields are unchanged). Omit to use the source's default. See the schema guide. |
| `identifiers` | What you know that helps tell this asset from others: hostname, serial, cloud id. Use the schema's identifier types. At most 24 per observation. |
| `attributes` | The inventory fields, by the schema's field names. Send `null` to say "this is empty." |

**Numbers.** Muster accepts a number only if it can store it exactly: zero, or a magnitude from
1e-130 to 9,007,199,254,740,991. That holds for every attribute value, list entry and nested
value, and for an artifact's `bytes`. An observation with any other number is rejected, with the
problem reported at its field. Send larger integers (64-bit ids, for example) as strings. A
decimal with more than about 17 significant digits is rounded when Muster parses it, without an
error: the raw copy (section 7) keeps the exact text, but the stored value is the rounded one, so
send a value that must stay exact as a string too. A literal too small to represent, such as
`1e-400`, parses as zero and is stored as zero; one too large, such as `1e400`, is refused like
any other number that cannot be stored.

**Size.** Each value is at most 1 KB serialized, and an observation at most 300 KB serialized
after normalization. As stored, an observation must also fit in one DynamoDB item (400 KB).
DynamoDB counts nested lists and numbers above their JSON size, and Muster counts generously, so
an observation close to that limit can be rejected even though it would just fit. Put large
content in an artifact.

Validate locally before you ship:

```bash
pnpm muster-config validate-observations --schema your-schema.yaml your-observations.json
```

The messages are the API's own. Like the API's, they name the rule a value broke in Muster's own
words ("is not one of the allowed values", "is below the field's minimum"), with at most a count
or a list position: never the field's settings, never the value itself, and never other text you
sent, such as a member name the format does not have. A path names the place: a member of the format, a list position, or a field or identifier
type by its name when that is a well-formed name (one that meets every naming rule for its kind,
the 64-character limit and the reserved names included). A malformed key is reported at
`attributes` or
`identifiers` without it, and an unknown member at the object that holds it, unnamed. So a
problem repeats nothing you sent except a well-formed field or identifier type name, and is safe
to log. The schema has the settings. The local check differs from the API in four ways:

- It checks each observation on its own, so it does not make the checks only the API makes on a
  whole request: an empty batch, more than one source in a batch, more than 500 observations, a
  body over 6 MB.
- It does not apply the stored-size limit above: only ingestion builds the final item.
- Its source is unrestricted: it does not apply your source's registration (the asset types and
  fields it may report) or check the collector's own permissions (whether it is enabled, and the
  sources it may submit for). `--source` only fixes the source id.
- It checks `observedAt` against this machine's clock, not against when Muster receives the
  request.

**How often to report.** Once a day per asset, unless your source's registration says otherwise
(`expectedUpdateFrequencyHours`). That meets Muster's default freshness requirement of one update
every 24 hours. Muster stores and processes every report in full, even when nothing changed, so
reporting hourly costs about 24 times as much as daily (see the cost section of
[the deployment guide](../operations/deployment.md#what-it-costs)). Send each run's reports in
batches rather than one request per asset.

## 4. Submit

One observation, with the token passed the same way as the credentials, and the body in a file.
The `ApiUrl` output ends in a slash, so trim it once. Check the token again wherever you use it,
since it came from a network reply:

```bash
API_URL=${API_URL%/}
safe "$TOKEN" || { echo 'unexpected token characters' >&2; exit 1; }
builtin printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" |
  curl -sS --proto =https -K - -X POST "$API_URL/v1/observations" \
    -H 'Content-Type: application/json' -H "X-Request-Id: $(date +%s)-$$" \
    --data @observation.json
```

A batch (a JSON array, up to 500, all for one source):

```bash
safe "$TOKEN" || { echo 'unexpected token characters' >&2; exit 1; }
builtin printf 'header = "Authorization: Bearer %s"\n' "$TOKEN" |
  curl -sS --proto =https -K - -X POST "$API_URL/v1/observations/batch" \
    -H 'Content-Type: application/json' \
    --data @observations.json
```

## 5. Read the response

Every response has `requestId` (Muster's own id for the request, which is what its logs and
evidence are keyed by). A response to a request Muster read has `receivedAt`, counts, and one
result per observation with a status of `accepted`, `duplicate`, or `rejected` and, for
rejections, a list of problems with a path into your observation. A refusal has `error` instead.
A batch returns 200 when at least one observation was accepted or a duplicate, and 400 when
nothing was usable. Treat `duplicate` as success.

A status alone does not say what was kept. A `400` that rejects every observation of a request
comes after its raw copy and its receipt were stored (section 7), and a `500` can come after the
raw copy and some of its observations were. What counts is each observation's own result.

If you send an `X-Request-Id` header of 1 to 128 letters, digits, `.`, `_`, `:` or `-`, every
response from the submission routes carries it back as `clientRequestId`, refusals included,
and every request leaves at least one log line carrying it next to Muster's `requestId`, so you
can match its logs to yours. A header that does not match that pattern is ignored: neither
returned nor logged. Put nothing confidential in it: a counter, a timestamp or a random id is
enough. A request the gateway refuses before Muster's function runs (a token it cannot verify,
or its rate limit) gets the gateway's own answer, without either id.

## 6. Resend until acknowledged

An observation is acknowledged only by a `2xx` response whose result for it is `accepted` or
`duplicate`. Until then the collector keeps it:

- **Delivery uncertain** (a network error, a timeout, `401`, `403`, `429`, a `5xx`, or a response
  with no result for that observation): resend it unchanged, with the same `observationId`,
  until it is acknowledged. Back off exponentially with jitter (start at one second, double, cap
  at a minute). After repeated failures, alert, but do not discard it. A `401` or `403` usually
  needs a new token, or a fix to the credentials or the registration, first.
- **`rejected`**: correct the observation (its problems say what is wrong), then send it. One
  rule depends on time: an `observedAt` more than 5 minutes ahead of when Muster received the
  request. For that one, check the collector's clock first. If the timestamp is wrong, correct
  it. If it is accurate (the data really is from that time), keep the observation unchanged and
  send it again once that time is within 5 minutes; it can then be accepted as it is.
- **A request refused as a whole, without results** (`400` for a malformed request, `413` for one
  too large): correct or split the request before sending it again, never unchanged.
- **`503` with a `Retry-After` header**: Muster is paused for maintenance. Nothing in the request
  was kept. Wait at least `Retry-After` seconds and send the observations again. A pause can last
  hours (a recovery after losing tables pauses ingestion until the observations are back), so do
  not give up on these: keep retrying at the advertised interval.

**How long a resend is a duplicate.** Muster recognises an `observationId` as a duplicate while
it still holds the stored item for it: at least `retention.observationHotDays` after it was
received (400 days by default), and longer, until the item has been archived and actually
removed. Within that window a resend is answered `duplicate` and changes nothing. After it, the
same `observationId` is stored as a new observation, and both are kept as evidence.

## 7. What Muster keeps

- **The request's exact bytes**, under `raw/` in the evidence bucket, for every request that
  passed the checks made on the whole request: Muster is not paused; the token is valid, with the
  ingest scope, for a registered collector that is enabled; the request has no `Content-Type`, an
  empty one, or one that begins with `application/json` in any mix of upper and lower case (so
  `application/json; charset=utf-8` passes, and so does any type whose name only starts that way,
  such as `application/json-patch+json`; a request with any other type is refused and nothing of
  it is kept); the body is JSON of at most 6 MB (for a batch, an array of
  1 to 500 observations); every observation names the same source; the collector may submit for
  it; the source is registered and enabled; and a schema is active.
  Observations the request carries that are then rejected are in it too. The copy is kept
  indefinitely, moved to a colder storage class after `retention.rawArchiveAfterDays` (90 days by
  default), except objects under 128 KB, which S3 keeps in standard storage. With the evidence
  copy enabled (`evidenceCopy`), S3 replicates them as well, with no guarantee about any one
  object at the moment a response is sent.
- **Each accepted observation**, normalized: an item in DynamoDB (section 6 says for how long) and
  an archive object in S3, kept indefinitely.
- **A receipt for each request** whose observations were all processed, each to its own result:
  its counts of accepted, duplicate and rejected observations. It is written after the last
  observation, so a request that fails part way through (a `500`) can have a raw copy and some
  stored observations but no receipt.

A request refused by one of the checks on the whole request is not kept, and neither are the
problems reported for a rejected observation. Never send secrets, or anything you would not want
retained: a rejected value is still kept in the raw copy.
