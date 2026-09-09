# ADR-0004: Serverless compute: API Gateway, Lambda, SQS, EventBridge

**Status:** Accepted
**Date:** 2026-09-07 (amended 2026-09-07: HTTP API has no request validation; amended 2026-09-09: stream hand-off instead of a post-write queue publish)

## Context

The platform must use managed services where practical, minimize operational burden for a small
team, scale from a few hundred assets to hundreds of thousands, and avoid persistent servers
that need patching in a customer's account.

## Decision

- **API:** Amazon API Gateway (HTTP API) in front of Lambda functions. The gateway handles
  authentication (JWT authorizer), throttling, and request-size limits. HTTP APIs do not offer
  request body validation, so every handler validates its input against the same JSON Schema
  that the published OpenAPI document carries, before any other work. REST API was considered
  for its gateway-side validators and rejected: it costs more, and validation in the handler is
  needed anyway for the rules a schema cannot express.
- **Processing:** ingestion writes observations; the observations table's DynamoDB stream
  invokes the processing consumer (identity resolution and merge). A separate "publish to a
  queue after writing" step was rejected in review because a failure between the two would
  strand observations; with the stream, an item cannot exist without its event. SQS remains
  the tool for retries and backpressure inside processing where a consumer needs them.
- **Schedules:** EventBridge rules trigger the freshness evaluator, source health checks, and
  retention jobs.
- **Streams:** DynamoDB Streams may drive derived work (audit copies, projections) where a queue
  would be redundant, but the event architecture stays as small as the requirements allow.
- No EC2, ECS, or EKS in the core product. If a workload ever exceeds Lambda's limits (fifteen
  minutes, 10 GB memory), it gets a documented exception, most likely a Fargate task.

## Alternatives considered

- **Containers on ECS or EKS.** Familiar to many operators, but they are servers to size, patch,
  and pay for at idle, in someone else's account.
- **Step Functions for the pipeline.** Considered for later; the initial pipeline is simple
  enough that a queue and a consumer are easier to reason about and cheaper.

## Consequences

Cold starts affect latency on rarely used endpoints; acceptable for an inventory tool. All state
lives in DynamoDB and S3, never in a function. Every function gets its own least-privilege role.
