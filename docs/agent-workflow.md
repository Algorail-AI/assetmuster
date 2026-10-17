# How work gets done

This applies to humans and AI agents alike. It is written for a maintainer who is a Linux
sysadmin and directs the work, and for agents that do most of the typing.

## Batches, not slices

Work is planned and approved in **batches at pull-request granularity**. A batch is a whole
functional area, for example "ingestion API plus observation storage plus its tests," not a
single endpoint. Modern agents can carry a batch that size; splitting it smaller costs more in
handoffs than it saves in risk.

Within an approved batch, the agent makes routine technical choices itself, documents them in the
pull request, and keeps going. Library choice, file layout, error-handling shape, and test
structure are not questions for the maintainer.

## The three gates

Exactly three points stop for a human decision on the happy path.

1. **Approve to start.** Before building, the agent gives a plain-English summary of what the
   batch will deliver and how it will be verified, and waits for a free-text go-ahead.
2. **Approve before deploy.** Any deployment to a shared environment is announced (branch, what
   changed in deployable surfaces, cost effect) and waits for approval. Development-account
   deploys of the agent's own branch are announced but do not block.
3. **Approve before merge.** CI green, review done, failure modes written down, and for any
   change to a deployable surface, the branch deployed to dev with `make smoke` passing: the agent
   asks "ready to merge?" and waits. No auto-merge.

## Review

Every pull request gets bounded review, so review cannot stall visible progress (agreed with the
maintainer on 2026-10-17):

- **Security review** by the `security-reviewer` agent for anything touching sign-in,
  permissions, or AWS resources.
- **One full code review** of the diff by an independent model (Codex).
- **At most two follow-up rounds**, each limited to the findings list: every finding is marked
  closed, partly closed (saying what remains), or open. No fresh open-ended reviews.
- After that, anything still open goes to the maintainer as a decision with a recommendation,
  never into another round.

The pull request records who reviewed, how many rounds ran, and what was left open.

## The two flags

Raise these the moment they appear in a plan, not at deploy time:

- **A security-reducing change.** Removing a validator or guard, widening IAM, relaxing a
  header, disabling a check.
- **A cost change** above the project threshold (recurring more than $20 a month or a one-time
  $20 by default).

## Asking questions

- One question at a time, in prose, with a recommendation. Never a multiple-choice menu.
- Before asking, check whether the maintainer can decide it without learning a new term. If not,
  either explain the term in one sentence first or decide it yourself and say what you did.
- End every message with the single next action.

## Reporting

Lead with the outcome. Say plainly what failed, was skipped, or is unverified. Do not narrate
the diff. Security impact, cost impact, and verification status always get an explicit value,
even when it is "none," so "clean" never looks like "not checked."

## Loops and parallelism

Background loops and multi-agent fan-out are for looking, not building: polling CI, diagnosing a
flaky test, parallel review. The build-and-ship path stays one gated batch at a time.

## Documentation precedence

Current code, tests, schemas, and accepted ADRs beat stale prose. If a document contradicts the
system, fix the document in the same pull request or say why not.
