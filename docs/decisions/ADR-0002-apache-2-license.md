# ADR-0002: Apache License 2.0

**Status:** Accepted
**Date:** 2026-09-07

## Context

The product is open source and intended to be adoptable by small organizations and by U.S.
federal agencies, both of which need clear terms for use, modification, and redistribution
without copyleft obligations, and both of which benefit from an explicit patent grant.

## Decision

License the repository under the Apache License, Version 2.0, with a `NOTICE` file naming the
copyright holder. Contributions are accepted under the Developer Certificate of Origin (see
ADR-0008), not a contributor license agreement.

## Alternatives considered

- **MIT.** Simpler, but no patent grant.
- **GPL or AGPL.** Copyleft terms deter adoption in government and enterprise settings and
  complicate bundling with proprietary collectors.
- **Business Source or similar.** Not open source; contradicts the product goal.

## Consequences

Anyone may fork and deploy commercially. A redistributor carries the attribution notices in
`NOTICE` in one of the places section 4(d) of the license allows: a `NOTICE` file distributed
with the work, the source form or documentation, or a display the work generates. `LICENSE` is
the published license text, unchanged; the project's copyright line is in `NOTICE`.

Dependencies are accepted under a short list of reviewed licenses, enforced by the
dependency-review workflow (`.github/workflows/dependency-review.yml`):

- **The list:** `MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`,
  `BlueOak-1.0.0` and `MPL-2.0`. MPL-2.0 is approved deliberately: it is file-level copyleft, so
  using an unmodified MPL-2.0 package puts no obligation on Muster's own code, and changes to that
  package's own files would have to be shared.
- **Refused:** any other license, including every GPL, LGPL, AGPL and SSPL form, a license with
  a `WITH` exception, and a listed license combined by `AND` with one that is not listed.
- **A choice of licenses** (`MIT OR SSPL-1.0`) passes when one choice is listed. Muster then uses
  the dependency under that choice.
- **Exceptions** are added per package, after a maintainer's review, with
  `allow-dependencies-licenses`.
- **When it runs:** on pull requests, when the repository variable `GHAS_ENABLED` is `true`. It
  needs GitHub's dependency graph, which public repositories have. It checks the dependencies a
  pull request adds or changes, runtime and development alike, not the whole tree.
- **What it does not catch:** a dependency whose license GitHub cannot detect is listed in the
  run's summary for the reviewer, not refused. Like every workflow, its settings come from the
  pull request's own copy, so a change to them is a workflow change the maintainer reads before
  merging.
