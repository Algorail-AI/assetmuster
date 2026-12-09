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
| `observationId` | Your own unique id for this report within your source. Resubmitting the same id is harmless (a duplicate, never an overwrite), so make it stable: a record id plus a poll timestamp works well. |
| `observedAt` | When you actually saw the data, RFC 3339 with a time zone. |
| `assetType` | One of the schema's asset types. |
| `observationMode` | `snapshot` (fields you did not send are no longer reported by you) or `patch` (unsent fields are unchanged). Omit to use the source's default. See the schema guide. |
| `identifiers` | What you know that helps tell this asset from others: hostname, serial, cloud id. Use the schema's identifier types. At most 24 per observation. |
| `attributes` | The inventory fields, by the schema's field names. Send `null` to say "this is empty." |

Validate locally before you ship:

```bash
pnpm muster-config validate-observations --schema your-schema.yaml your-observations.json
```

The errors you see there are the same ones the API returns.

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

If you send an `X-Request-Id` header of 1 to 128 letters, digits, `.`, `_`, `:` or `-`, every
response from the submission routes carries it back as `clientRequestId`, refusals included,
and every request leaves at least one log line carrying it next to Muster's `requestId`, so you
can match its logs to yours. A header that does not match that pattern is ignored: neither
returned nor logged. Put nothing confidential in it: a counter, a timestamp or a random id is
enough. A request the gateway refuses before Muster's function runs (a token it cannot verify,
or its rate limit) gets the gateway's own answer, without either id.

## 6. Retry and back off

- 401 or 403: fix credentials or registration; do not retry blindly.
- 400: fix the observation; retrying the same body gives the same answer.
- 413: split the batch.
- 429, 5xx, or a network error: retry with exponential backoff and jitter (start at one second,
  double, cap at a minute, give up after a bounded number of tries and alert). Because
  `observationId` makes submission idempotent, a retry after an uncertain outcome is safe.
- 503 with a `Retry-After` header: Muster is paused for maintenance. Nothing in the request was
  kept. Keep the observations, wait at least `Retry-After` seconds, and send them again. A pause
  can last hours (a recovery after losing tables pauses ingestion until the observations are
  back), so do not give up on these: queue and keep retrying at the advertised interval.

## 7. What Muster keeps

The exact bytes of every request are kept as evidence, so a collector never needs to prove what
it sent. Do not include secrets or anything you would not want retained.
