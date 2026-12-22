# Muster documentation

| Document | What it is |
|---|---|
| [requirements/PRODUCT_REQUIREMENTS.md](requirements/PRODUCT_REQUIREMENTS.md) | The product requirements. Authoritative for *what* the system must do. |
| [design/data-model.md](design/data-model.md) | Observations, identity, merge, storage layout, access patterns. Authoritative for *how* data is held. |
| [decisions/](decisions/) | Architecture decision records. Why the big choices were made and what they rule out. |
| [INVARIANTS.md](INVARIANTS.md) | Rules that must always hold, each with the mechanism that enforces it. |
| [agent-workflow.md](agent-workflow.md) | How work is planned, approved, built, and merged, for humans and AI agents. |
| [configuration/schema.md](configuration/schema.md) | The inventory schema guide: asset types, identifiers, fields, freshness, correlation rules. |
| [schema/](schema/) | Generated JSON Schemas for the inventory schema format and the observation envelope. |
| [api/openapi.yaml](api/openapi.yaml) | The ingestion and administration API contract. |
| [collectors/guide.md](collectors/guide.md) | How to write a collector: registration, tokens, observations, retries. |
| [operations/deployment.md](operations/deployment.md) | Deploying, first-time setup, verifying, alarms, rebuild, restore, the evidence copy, and removing a deployment. |
| [operations/web-interface.md](operations/web-interface.md) | Hosting the web interface and its first deployment. |
| [operations/install-test.md](operations/install-test.md) | The fresh-install test run before each release, and its records. |
| security/ | Threat model, security architecture, data flows: not written yet (#136). |

## Roadmap

Phases follow section 19 of the requirements.

| Phase | Scope | Status |
|---|---|---|
| 0. Scaffold | Repository structure, governance, CI, design documents, base storage stack | done |
| 1. Foundation | Schema format, deployment, authentication and roles, source registration, ingestion, storage, basic UI, CSV export | built; the first usable release waits for the security hardening in #138 |
| 2. Correlation and quality | Correlation rules, duplicate detection, precedence and provenance, freshness, findings, source health | partly done: correlation, ambiguous matches held for a person, precedence and provenance. Freshness, findings and source health: #135 |
| 3. Operational maturity | Steward workflows, dashboards, async exports, backup automation, accessibility and performance testing, hardening | partly done: backup and recovery (point-in-time recovery, evidence copy, rebuild, restore) and alarms. Steward actions (#81, #82, #83), dashboards (#131) and background exports: planned |
| 4. Extensibility | More export formats, query API, notifications, additional collectors including AWS discovery, optional AI query layer | later |
