# Muster web interface: UI contract

This document turns the design prototype into a contract. For every screen it says what the
screen shows, **which API supplies it**, **which role may act on it**, and **which delivery phase
owns it**. It exists because the prototype describes Muster at roughly the end of Phase 3, while
Phase 1 is what is being built (`docs/requirements/PRODUCT_REQUIREMENTS.md` §19).

The pictures live in `docs/design/prototype/` (24 artboards, with a canvas link and the design
tokens). They are a **target design**, not a work order. Nothing in this document authorises
building a screen whose backend phase has not arrived.

Precedence, as everywhere in this repository: current code, tests, schemas and accepted ADRs beat
this document. Where the prototype and the implementation disagree today, §7 says so plainly
rather than quietly picking a side.

---

## 1. Rules the interface must obey

These hold on every screen. A pull request that breaks one is a design regression, not a
preference.

| # | Rule | Why |
|---|---|---|
| R1 | **Nothing field-shaped is hard-coded.** Columns, filters, detail sections, forms, sort options, search suggestions and export columns are built from the active schema at runtime. | INV-D5 |
| R2 | **The browser holds no business logic and enforces no authorization.** It renders what the API returns and posts user decisions back. Hiding a control is a courtesy; the API refuses the call. | §12.2 of the requirements |
| R3 | **Search is exact or prefix matching on `searchable` fields, plus exact identifier lookup.** No substring, no fuzzy ranking, and no `contains` operator — now or later, without a new ADR. The search box must set that expectation in its own interface. | ADR-0006 |
| R4 | **Counts are approximate and paging is by opaque cursor.** No page numbers, no exact grand totals for filtered sets, no "jump to last page". | ADR-0005, data-model.md §6.5 |
| R5 | **Times show relative age with the exact UTC instant on hover and in copied values.** Local time is never the only representation. Date fields stay dates. | auditability |
| R6 | **Three silences are distinguishable**: the schema does not apply this field to this asset type; no source has ever reported it; a source reported it empty. | data-model.md §3.2 |
| R7 | **Status is never carried by colour alone.** Every state chip carries an icon and a word. | WCAG 2.1 AA, Section 508 |
| R8 | **No screen ever offers to edit an observation.** Evidence is immutable; corrections are new observations, new assignments, or manual values. | INV-D1 |
| R9 | **Every human action takes a reason** and appears in the audit log with actor, time and target: review decisions, manual values, merges, splits, lifecycle changes, configuration changes. | §5 of the requirements |
| R10 | **Masked fields arrive masked.** A field the caller may not see is masked or omitted by the API, never filtered in the browser, and the same applies to exports. | ADR-0012; INV-S7 |
| R11 | **Keyboard operable, visible focus, real controls.** `button`, `a`, `input` with `label`; tables with real headers and scope; form errors tied to their field and announced. No clickable `div`. | Section 508 |
| R12 | **Export escaping is server-side.** The browser never builds a CSV. | INV-D6 |

Two further constraints the prototype demonstrates and the implementation must keep: the asset ID
is shown, copyable and never editable (INV-D3), and no screen offers an automatic merge of two
existing assets (INV-D4).

---

## 2. Screen inventory

"Phase" is the phase that can first deliver the screen **usefully**; a later phase in brackets is
the phase that completes it. Role names are from §12.2 of the requirements.

| Screen | Artboard | Roles | Phase | Supplied by |
|---|---|---|---|---|
| Sign-in, session expiry | `SignIn` | everyone | 1 | Cognito managed login, authorization code with PKCE (ADR-0016) |
| Navigation shell, theme, "view as" | all | everyone | 1 | token group claims |
| List and page states | `States` | everyone | 1 | applies to every screen below |
| Inventory list | `Inventory`, `InventoryDark` | read-only + | 1 (2, 3) | `GET /v1/assets` (proposed) |
| Asset detail, fields | `AssetDetail` | read-only + | 1 (2, 3) | `GET /v1/assets/{assetId}` (proposed) |
| Provenance panel, conflicts | `AssetDetail` | read-only + | 2 | per-field provenance in the current record |
| Manual override set / edit / release | `AssetDetail` | steward | 3 | `PUT`/`DELETE /v1/assets/{assetId}/manual/{field}` (proposed) |
| Identifiers, per-source view | `AssetHistory` | read-only + | 2 | `/identifiers`, `/sources` (proposed) |
| Change log | `AssetDetail` (a card on the asset page) | read-only + | 2 | `GET /v1/assets/{assetId}/changes` — **exists today** (maintainer decision, 2026-11-03: everyone who can open the asset) |
| Observations, assignments | `AssetHistory` | auditor + | 2 | `/observations`, `/assignments` (proposed) |
| Review queue list | `ReviewQueue` | steward, auditor | 2 | `GET /v1/review` and `GET /v1/review/{itemId}`, read-only, from the control `byStatus` index (A10) — **exist today** |
| Review decision | `ReviewItem` | steward | 3 | `POST /v1/review/{itemId}/decision` (proposed) |
| Findings list | `Findings` | steward, operator | 2 | `GET /v1/findings` (proposed) |
| Acknowledge a finding | `Findings` | steward | 3 | `POST /v1/findings/{id}/acknowledge` (proposed) |
| Duplicate comparison, read | `DuplicateCompare` | steward | 2 | two asset reads plus the duplicate finding |
| Merge, split, not-a-duplicate | `DuplicateCompare`, `AssetDetail` | steward | 3 | `POST /v1/merges`, `POST /v1/splits` (proposed) |
| Sources list and detail | `Sources`, `SourceDetail` | operator, admin | 1 (2) | `GET /v1/sources`, `GET`/`PUT /v1/sources/{id}` — **exist today** |
| Source health, batches, rejections | `Sources`, `SourceDetail` | operator, admin | 2 | control `HEALTH#id`/`STATUS`, batch receipts `BATCH#id` in the observations table (A13); per-observation problems are not stored yet (ADR-0014) |
| Collectors list and lifecycle | `Collectors` | admin | 1 | `GET`/`POST`/`PUT`/`DELETE /v1/collectors` — **exist today** |
| Collector credentials, shown once | `CollectorSecret` | admin | 1 | `POST /v1/collectors` response (ADR-0010, INV-S6) |
| Export, direct CSV | `Exports` | read-only + | 1 | configurable CSV export (Phase 1 scope) |
| Export profiles and job list | `Exports` | admin; everyone runs | 3 | `/v1/exports/*` (proposed), async exports are Phase 3 |
| Schema, active version | `Schema` | admin, auditor | 1 | `GET /v1/schema` — **exists today** |
| Schema activation, validation | `SchemaActivate` | admin | 1 | `PUT /v1/schema` — **exists today** |
| Version history and diff | `Schema`, `SchemaActivate` | admin, auditor | 2 (3) | schema versions in the control table; impact analysis is Phase 3 |
| Audit log | `AuditLog` | auditor, admin | 3 | `GET /v1/audit` (proposed), control `AUDIT#date` (A12) |
| Platform health | `PlatformHealth` | operator | 3 | `GET /v1/health`, CloudWatch |
| Overview dashboard | `Main` | everyone, filtered | 3 | `GET /v1/metrics/overview` (proposed) |
| Phone layouts | `PhoneInventory`, `PhoneAsset`, `PhoneReviewDark` | as their screen | with their screen | same endpoints |
| Visual language, tokens | `VisualLanguage` | — | 1 | `docs/design/prototype/tokens.json` |

---

## 3. The Phase 1 slice

This is the first buildable batch of the web interface, and it is visibly thinner than the
prototype. Shipping it with the parts below **absent** is correct; shipping them as empty
scaffolding is not.

**Prerequisite, now done.** User-token authorization in front of the sources, collectors and
schema routes, with roles from group claims, shipped with ADR-0016. What it means for the
interface:

- Sign in through Cognito managed login with the authorization code flow, and **always send a
  PKCE challenge and `state`**. Cognito cannot require PKCE, so the interface must, and its batch
  carries a test for it.
- Hold tokens in memory only. Send the access token (never the ID token, which the API refuses) in
  the `Authorization` header. Refresh through the token endpoint; refresh tokens rotate on use.
- Sign-out revokes the refresh token, clears held tokens, and ends the managed-login session.
- The deployment must list the interface's origin in `web.allowedOrigins` and its return addresses
  in `web.callbackUrls` and `web.logoutUrls`.
- Navigation filters items by role for convenience only; the API enforces the permission table.

In scope:

- Sign-in through the identity provider, the session-expiry notice, sign-out, and the navigation
  shell with role-filtered items and the light/dark theme.
- Inventory list: schema-driven columns and column chooser (honouring `display`), prefix search on
  `searchable` fields, sort on `sortable` fields, identifier lookup, cursor paging, and the
  loading, empty, error, permission-denied and not-found states.
- Asset detail: current values grouped by schema section, identifiers, asset ID with copy,
  last-observed, and which sources report the asset.
- Sources and collectors administration, including the credentials-shown-once screen. This has the
  strongest backend support of anything in the prototype.
- Schema: the read-only view of the active version, and the upload, validate and activate flow.
- CSV export of the current view, synchronous, honouring `exportable` and
  `includeInDefaultExport`.

**Built so far** (`frontend/`, hosted by the web stack: see
[`docs/operations/web-interface.md`](../operations/web-interface.md)):

- sign-in with PKCE and `state`, tokens in memory only, refresh, sign-out, and the session-expiry
  notice;
- the navigation shell with role-filtered items and the light/dark theme;
- sources (list, add, edit, read-only for operators and auditors);
- collectors (list, register, credentials shown once, enable and disable, change sources, delete
  with typed confirmation);
- schema (read-only view of the active version, then upload, compare and activate).

- inventory list, thin first version: one asset type at a time, columns from the schema's display
  fields, cursor paging, masked fields shown as masked;
- asset detail, thin first version: every field with its value and the source and observation
  that supplied it, schema defaults marked, sources, artifacts.
- review queue, read-only first version (2026-10-25): the reports the pipeline held back for a
  person, with why each is here, and for each one the report's identifiers and fields (masked as
  on the asset page) and the assets it might belong to. Administrators, stewards and auditors
  see it. It lists newest first, from the control table's `byStatus` index, where the prototype
  opens on the oldest ("the queue is work, not a log"). Until a person can close an item, oldest
  first would open on reports that may never be dealt with; the batch that adds decisions
  (Phase 3) should switch the order, which is one query setting. The report is
  read from the observations table, so once it ages out (`retention.observationHotDays`) the
  screen says only the archive holds it.
- CSV export (2026-10-26): **Export CSV** on the Inventory page downloads every asset of the type
  on screen, one row each, asset ID and type first. The picker lists the type's exportable fields
  in schema order with `includeInDefaultExport` ticked; a person can tick others, reorder them,
  choose labels or field names for the header row, and add last observed, last updated and the
  source count. Fields above the person's clearance (ADR-0012) are listed disabled, with the
  reason, because the API refuses them. The API builds and escapes the file
  (`GET /v1/assets.csv`, R12); the browser only saves it. It is synchronous, so a type over
  25,000 assets, a file over 3.75 MB compressed, or an export that would take more than 20
  seconds is refused with a clear message (background exports are Phase 3). Exports run on their
  own function, two at a time, so they never take the inventory pages' capacity; the route also
  lets exports start at most once a second. Each export the function handles, refused or not, is
  a pair of audit lines in the export function's log: started, then finished with its outcome. When search and filters arrive, the export should take the same
  filter as the list.

- inventory search (2026-10-27, search part 4 of 4): up to four filters, all of which must match,
  each "is" or "starts with" on a `searchable` field, and a sort on a `sortable` field, from the
  search bar or a column header. "Starts with" is offered only for the types the API takes it
  for. Masked fields, and lists and structured values, are listed disabled with the reason. The
  search lives in the page address after the inventory screen's `?`, so it can be bookmarked and
  shared, and sign-in keeps it (a second, narrow pattern for inventory search addresses beside
  the general one). An address is untrusted: a search that cannot run as written is not run, and
  its problems are shown, never dropped. A search runs only on Search, Enter, a header click,
  Next, Keep searching or Retry, one request at a time with only the latest waiting one sent; a
  partial page continues only on a **Keep searching** click (search part 3's review, S2). A
  search is at most 6,000 characters in the address, because the API gateway takes 10,240 bytes
  of request line and headers. While a search is on screen, CSV export still holds every asset
  of the type, and says so.

Still to come in Phase 1: the column chooser, CSV export of a search result, and identifier
lookup.

Deliberately absent in Phase 1, because the backend does not produce it yet:

| Absent | Arrives |
|---|---|
| Freshness chips, the freshness filter, and "last observed" thresholds | 2 — freshness is a scheduled evaluation |
| The provenance panel, "other sources say", the Manual badge | 2 — per-field precedence and provenance |
| Findings columns and indicators | 2 |
| The review queue's navigation count, and the report's key identifiers on each list row | 2 — the count needs a counter kept with each review write; the identifiers need a report read per row |
| Facet counts beside filter values | 2, and only if ADR-0015 is accepted |
| Manual overrides, lifecycle changes, confirm, merge, split | 3 |
| Saved views (the Phase 1 substitute is a copyable URL that carries the view state) | 3 or later; not in the requirements at all today |
| Export profiles, job list, expiring download links | 3 |
| Audit log, platform health, the overview dashboard | 3 |

---

## 4. Read-API shapes the prototype implies

Detail and rationale in ADR-0015. Summary, so the gap is countable:

| Endpoint | Purpose | Phase |
|---|---|---|
| `GET /v1/assets?where&sort&order&cursor` | the inventory list | 1 |
| `GET /v1/assets/{assetId}` | current record; per-field provenance from Phase 2 | 1 |
| `GET /v1/lookup?type=&value=` | identifier lookup, one or more hits | 1 |
| `GET /v1/suggest?q=` | per-field search suggestions with the operator and a count | 1 |
| `GET /v1/assets/{assetId}/identifiers` | identifiers with `validFrom` / `validTo` | 2 |
| `GET /v1/assets/{assetId}/sources` | each source's own latest effective values | 2 |
| `GET /v1/assets/{assetId}/observations` | evidence timeline, cursor paged | 2 |
| `GET /v1/assets/{assetId}/changes` | merged-record change log with rule and version — **exists today** | 2 |
| `GET /v1/assets/{assetId}/assignments` | assignment and correction history | 2 |
| `GET /v1/assets.csv?filter&columns` | Phase 1 export: the list endpoint in CSV, escaped server-side | 1 |
| `GET /v1/sources/{sourceId}/batches` | submissions with accepted, duplicate and rejected counts, and the per-field problems of a rejected batch (ADR-0014) | 2 |
| `GET /v1/review`, `POST /v1/review/{itemId}/decision` | the steward queue | 2 / 3 |
| `GET /v1/findings`, `POST /v1/findings/{id}/acknowledge` | data quality | 2 / 3 |
| `GET /v1/facets?filter` | approximate per-value counts for `lowCardinality` fields | 2 |
| `PUT`/`DELETE /v1/assets/{assetId}/manual/{field}` | set and release manual values | 3 |
| `POST /v1/assets/{assetId}/lifecycle`, `/v1/merges`, `/v1/splits` | steward actions | 3 |
| `GET /v1/exports/profiles`, `POST /v1/exports`, `GET /v1/exports/{jobId}` | async exports | 3 |
| `GET /v1/audit`, `GET /v1/metrics/overview`, `GET /v1/health` | audit and operations | 3 |

Every list endpoint returns `nextCursor` and never a total. Errors keep the established shape:
`{"requestId", "error", "problems": [{"path", "message"}]}`, and the interface shows the message,
the per-field problems against their fields, and the request ID for support.

---

## 5. Decisions this design forced

| ADR | Decision | Blocks |
|---|---|---|
| [ADR-0012](../decisions/ADR-0012-field-sensitivity-and-role-clearance.md) | How `sensitivity` maps to roles, and where masking is enforced | Accepted 2026-11-04 and built (#78); blocks nothing now |
| [ADR-0013](../decisions/ADR-0013-structured-list-fields.md) | Whether a list may contain records (network interfaces) or stays scalar | the asset-detail network section; a schema change |
| [ADR-0014](../decisions/ADR-0014-finding-scope-and-ingestion-errors.md) | Whether findings gain a scope, or ingestion errors stay separate | the Findings screen's "invalid submission" tab |
| [ADR-0015](../decisions/ADR-0015-read-api-for-the-web-ui.md) | The read-API shapes above, including facet counts and per-field freshness | Phase 1 inventory and asset detail |

---

## 6. Where the prototype and today's implementation disagree

Recorded so nobody resolves these by accident.

1. **Network interfaces as a list of objects.** The prototype renders a sub-table of
   `{name, mac, ipv4}`. `shared/src/schema/definition.ts` restricts list `items` to scalar types,
   so that field cannot exist today. ADR-0013 decides; until then the design is aspirational on
   this one field.
2. **Merge-strategy vocabulary.** The prototype's schema screen says "precedence",
   "authoritative", "most recent wins" and "merge keys". The implementation's strategies are
   `manual_then_precedence`, `precedence`, `freshest` and `authoritative_only`. The interface must
   show the real names (with a plain-English gloss), not invented ones.
3. **Facet counts.** The filter rail shows "production 38". `IDXSTAT` currently holds an
   approximate item count and distinct-value count **per field index**, not per value, and its
   exact shape is an open item in data-model.md §11. ADR-0015 proposes extending it for
   `lowCardinality` fields only.
4. **Invalid submissions in the findings list.** Findings are keyed `FINDING#<assetId>` and an
   invalid submission has no asset. ADR-0014 decides whether the screen reads a second endpoint
   or the key changes.
5. **Saved views.** In the design brief, absent from the requirements. Treated here as Phase 3 or
   later, with a copyable URL as the Phase 1 substitute.
6. **Per-field freshness.** The schema has `freshnessHours` per field, but an asset carries one
   `freshnessStatus`. The list shows one chip per row, so the API needs both the asset status and
   a per-field map, and the dashboard needs a stated definition of "meets its requirement" — the
   prototype assumes the asset's own type threshold, ignoring field overrides.
7. **Source precedence direction.** The prototype's Sources screen says "lowest number wins".
   The accepted decision (ADR-0017, recorded in PR #34) is that the **higher** priority number
   wins. The interface says "higher wins".
8. **Session expiry keeps the page.** The prototype's expiry notice re-authenticates in place,
   keeping typed input. Tokens are held in memory only, and managed login is a full-page
   redirect, so signing in again today reloads the screen. Typed input is lost. A later batch
   can keep drafts in memory across a pop-up sign-in, if that proves to matter.
9. **Web fonts.** The prototype loads IBM Plex from Google Fonts. The interface makes no
   third-party requests, so it uses IBM Plex only when installed and the system font otherwise.
   Self-hosting the font files is a later, optional change.
10. **When an asset is "expiring".** The prototype's Schema and Main screens say "expiring" at
    75% of the threshold (a network device expiring at 36 hours, stale at 48), and the dashboard
    counts current plus expiring assets as meeting the freshness requirement (47 of 60). The
    decision since (ADR-0019 section 1) is a grace period after the threshold, 6 hours by
    default: that network device is expiring at 48 hours and stale at 54, and only current
    assets meet the requirement. The interface follows the decision, not the prototype.

---

## 7. Open questions for the maintainer

- Does the review **decision** belong in Phase 2 with correlation, or Phase 3 with the other
  steward workflows? The requirements put "manual exception workflows" in Phase 3, which would
  leave Phase 2 with a queue you can read but not clear. The table above assumes Phase 3 and
  flags it here rather than deciding quietly.
- ~~Is masking (ADR-0012) wanted at all for version 1?~~ Settled 2026-11-04: yes, ADR-0012 is
  accepted with three sensitivity levels and per-role ceilings in deployment configuration, built
  in #78. The screens learn the person's clearance from `GET /v1/schema` and show a masked or
  disabled field with the reason. Since security batch 2 a masked value also carries the API's own
  reason: the asset page, the inventory list, history and the review screen (including a masked
  namespace's tooltip) say "not a field of this asset type" or "cannot be verified as recorded
  under this field's current definition, hidden from every role" when the API gives that reason,
  and fall back to the clearance text otherwise. The second does not say the value is older: only
  that the schema's history cannot show it is not.
