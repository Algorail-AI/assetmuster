# frontend

The web application (React + TypeScript). Planned for Phase 1 after the API exists. It will use
the same documented API as collectors and integrations; no business logic lives in the browser.

Before writing code here, read:

- [`docs/design/web-ui.md`](../docs/design/web-ui.md) — the UI contract: every screen with the API
  that supplies it, the role that may act on it, and the delivery phase that owns it. §3 is the
  Phase 1 slice, which is deliberately thinner than the design.
- [`docs/design/prototype/`](../docs/design/prototype/) — the design prototype: 24 reference
  artboards and the design tokens. Reference material to work from, not shippable source.
