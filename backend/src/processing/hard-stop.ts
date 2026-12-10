/**
 * A processing sweep's hard stop (ADR-0017 section 12, as built). After it, every AWS operation
 * the sweep's work clients issue is refused before it is sent, so a run always ends with time left
 * to save its checkpoints and report, inside Lambda's 15-minute limit.
 *
 * Stopping between any two requests is safe: a decision commits in one transaction or not at all,
 * and projection is a compare-and-swap on the asset head whose re-application is idempotent.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';

export class SweepDeadline extends Error {
  override name = 'SweepDeadline';
}

/** When the work must stop, in epoch milliseconds; set at the start of each run. */
export interface HardStop {
  at: number;
}

/**
 * Refuse every operation the client issues at or after `stop.at`. The check runs once per
 * operation at the `initialize` step, before the SDK's retries, so a refusal is never retried
 * and nothing is sent.
 */
export function addHardStop(
  client: DynamoDBClient | S3Client,
  stop: HardStop,
  now: () => number = Date.now,
): void {
  const refuse = () => {
    if (now() >= stop.at)
      throw new SweepDeadline('the sweep passed its hard stop; request not sent');
  };
  const options = { step: 'initialize', name: 'musterSweepHardStop', priority: 'high' } as const;
  if (client instanceof S3Client)
    client.middlewareStack.add(
      (next) => async (args) => {
        refuse();
        return next(args);
      },
      options,
    );
  else
    client.middlewareStack.add(
      (next) => async (args) => {
        refuse();
        return next(args);
      },
      options,
    );
}
