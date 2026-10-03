# Web interface design prototype

24 artboards covering every screen the first release needs, at desktop and phone width, in light
and dark. They are the **target design**: what Muster should look like once the backend behind each
screen exists. The contract that says which API supplies each element, which role may act on it and
which phase owns it is [`../web-ui.md`](../web-ui.md). Read that first; it is the document that
governs.

These files are **reference material, not shippable source**. Nothing here is built, imported or
compiled. `make ci` does not touch them, and `.prettierignore` keeps them byte-identical to the
canvas they came from.

The live, clickable version is a private Claude design canvas:
<https://claude.ai/artifact/MXwdiNjkMHFP8rXQR3vYSN> (version 12, 2026-10-02). It is private to the
maintainer's account; the files here are the openly readable copy, and they are what to work from
if you cannot open the link.

## Reading an artboard file

Each `.dc.html` is one screen, self-contained. The format belongs to the design canvas, so take the
parts that are ordinary web markup and ignore the rest:

| In the file | What it means |
|---|---|
| Everything inside `<x-dc>` | ordinary HTML with inline styles — the actual design |
| `style="…"` attributes | the real values: colours, spacing, sizes. Use [`tokens.json`](tokens.json) rather than copying hexes one at a time |
| `<helmet>` | page-level basics only: fonts, `body` margin, link and row hover |
| `{{hole}}` | a value supplied by the file's own script block, for the few interactive artboards |
| `<sc-if>`, `<sc-for>` | the canvas's conditional and repeat tags. In React these become `&&` and `.map()` |
| `<script src="./support.js">`, `<script type="text/x-dc">` | the canvas runtime and the artboard's state. Not part of the design |
| `canvas.json` | where each artboard sits on the canvas, plus its title and the row headings. Layout of the board, not of the product |

So: read the markup for structure and the inline styles for values; get colours, type and spacing
from `tokens.json`; ignore `support.js`, the `x-dc` script blocks and `canvas.json`.

## The artboards

Phase is from [`../web-ui.md`](../web-ui.md) §2 — the phase that can first deliver the screen
usefully, with the phase that completes it in brackets. **P1** artboards are the ones worth opening
first.

| File | Screen | Size / theme | Phase |
|---|---|---|---|
| `SignIn.dc.html` | Single sign-on, role entry, session expiry | 1440 light | **1** |
| `Main.dc.html` | Overview dashboard | 1440 light | 3 |
| `Inventory.dc.html` | Inventory list, filters, column chooser, search suggestions | 1440 light | **1** (2, 3) |
| `InventoryDark.dc.html` | The same list in dark, plus the three silences | 1440 dark | **1** |
| `States.dc.html` | Loading, two empties, error, permission denied, not found, data edge cases, times | 1440 light | **1** |
| `AssetDetail.dc.html` | Asset detail, provenance panel, conflict, manual override form | 1440 light | **1** (2, 3) |
| `AssetHistory.dc.html` | Identifiers, per-source views, observations, change log, assignments | 1440 light | 2 |
| `DuplicateCompare.dc.html` | Side-by-side comparison, merge, not-a-duplicate | 1440 light | 2 (3) |
| `ReviewQueue.dc.html` | Steward work queue | 1440 light | 2 |
| `ReviewItem.dc.html` | One decision: attach, create, defer | 1440 light | 3 |
| `Findings.dc.html` | Data-quality findings by kind | 1440 light | 2 (3) |
| `Sources.dc.html` | Source list and health | 1440 light | **1** (2) |
| `SourceDetail.dc.html` | Source configuration, batches, per-field rejections | 1440 light | **1** (2) |
| `Collectors.dc.html` | Collector list, registration, delete confirmation | 1440 light | **1** |
| `CollectorSecret.dc.html` | Credentials shown once | 1440 light | **1** |
| `Exports.dc.html` | New export, profiles, job list | 1440 light | **1** (3) |
| `Schema.dc.html` | Active schema: fields, identifiers, rules, freshness, history | 1440 light | **1** (2) |
| `SchemaActivate.dc.html` | Upload, validation errors, diff, activation with consequences | 1440 light | **1** (2, 3) |
| `AuditLog.dc.html` | Append-only human and administrative actions | 1440 light | 3 |
| `PlatformHealth.dc.html` | Ingestion, backlogs, alarms, scheduled jobs | 1440 light | 3 |
| `PhoneInventory.dc.html` | Phone: search and identifier lookup | 390 light | **1** |
| `PhoneAsset.dc.html` | Phone: asset detail with provenance expanded | 390 light | **1** (2) |
| `PhoneReviewDark.dc.html` | Phone: a review decision | 390 dark | 3 |
| `VisualLanguage.dc.html` | Type, palette, status, density, controls, tone | 1440 light | **1** |

Four artboards have working behaviour rather than a drawn state: `AssetDetail` (every field's
source button re-renders the provenance panel), `ReviewItem` (pick a candidate, give a reason, see
the confirmation), and both inventory lists plus the phone screens for navigation. The rest are
static.

## Sample data

Everything is synthetic, per INV-S2 and §9 of the design brief: about 60 assets across the six
types, five sources, four collectors with one disabled. Hostnames under `example.com` and
`example.org`; IP addresses only from `192.0.2.0/24`, `198.51.100.0/24` and `203.0.113.0/24`; MAC
addresses with the locally administered `02:00:5e:` prefix; ARNs with the documented placeholder
account `123456789012`; people as role names such as "Steward A".

The realistic messiness is deliberate and each piece exercises a screen: four conflicts, two
suspected duplicate pairs, five review-queue items (one with two candidates, one below threshold), a
late source, a failing source, a rejected batch with per-field problems, a manual override with an
expiry date, a retired asset, and an asset whose cloud ID changed after a rebuild so an identifier
has an end date.

`CollectorSecret.dc.html` shows a client id and secret that are deliberately not
credential-shaped — `example-client-id-for-the-prototype`,
`example-secret-not-a-real-credential` — so that nothing in this repository looks like a leaked
secret to a scanner or to a reader. The real screen shows a real secret exactly once (ADR-0010,
INV-S6); do not copy the placeholder's shape as a format.

## Using this when building

- Take structure, hierarchy and wording from the artboards; take values from `tokens.json`. Do not
  port inline styles into components wholesale.
- The wording matters as much as the layout. "Best match 0.80 < threshold 0.90", "about 49
  matching assets", "the secret cannot be shown again", the list of consequences before a schema
  activation — those sentences are the design, and §1 of the contract explains why.
- Build what the current phase supports and leave the rest out. An inventory list with a greyed-out
  freshness column is worse than one without the column.
- Where a screen and the implementation disagree, `../web-ui.md` §6 lists every known case. Do not
  resolve one by changing the schema to match a picture.

## Keeping these in step

The canvas is the source; these files are a copy taken at the version named above. If a screen
changes, update the canvas and re-copy the artboard, rather than editing the copy — and say so in
the pull request, because this directory is how anyone without the link reads the design.
