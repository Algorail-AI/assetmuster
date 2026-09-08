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

Anyone may fork and deploy commercially. The `NOTICE` file must be preserved by redistributors.
Dependencies with incompatible licenses (GPL family, SSPL) are rejected by the dependency-review
check.
