# ADR-0004: Serverless compute: API Gateway, Lambda, SQS, EventBridge

**Status:** Accepted
**Date:** 2026-09-07

## Context

The platform must use managed services where practical, minimize operational burden for a small
team, scale from a few hundred assets to hundreds of thousands, and avoid persistent servers
that need patching in a customer's account.

## Decision

- **API:** Amazon API Gateway (HTTP API) in front of Lambda functions, with request validation
  and throttling at the gateway.
- **Processing:** ingestion writes observations and enqueues work on SQS; Lambda consumers
  perform identity resolution and merge. SQS gives retries, backpressure, and a dead-letter
  queue for poison messages.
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
