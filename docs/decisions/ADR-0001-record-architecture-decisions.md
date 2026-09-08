# ADR-0001: Record architecture decisions

**Status:** Accepted
**Date:** 2026-09-07

## Context

Muster is built largely by AI coding agents under human direction, in public, over a long
period. Decisions made in a conversation are invisible to the next contributor or the next agent
session. The requirements document (section 21) asks for the major decisions to be captured with
context, alternatives, selection, and consequences.

## Decision

Keep architecture decision records in `docs/decisions/`, numbered sequentially, using the template
in that folder. A decision earns a record when reversing it later would be expensive, when it
rules out an alternative a reasonable person would otherwise reach for, or when it touches
security, data durability, cost, or portability. Records are short; the detail lives in design
documents and issues they link to.

Accepted records are binding on agents: a change that contradicts one is a critical review
finding unless it comes with a superseding record.

## Alternatives considered

- **Decisions in the design document only.** Loses the "why not" and the date; the design
  document describes the current state, not the road to it.
- **The long AOSD template** with work-item tables, principle checklists, and sync sections.
  Good for a framework; too heavy for a product repo, and most sections would be empty.

## Consequences

A little writing per decision. In exchange, a reviewer or agent can answer "why is it like
this" without archaeology, and reversals are deliberate.
