/**
 * AWS clients for a processing sweep's function (ADR-0017 section 12, as built). Two sets: the
 * work's (decide, archive, project), which refuse every request after the run's hard stop, and
 * the bookkeeping's (the index, the checkpoints, the age read), which do not, so a run can always
 * record where it got to. Every request is bounded either way.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { BOUNDED_REQUESTS } from '../store/bounded-requests.js';
import { documentClient } from '../store/dynamo.js';
import { addHardStop, type HardStop } from './hard-stop.js';

/** One S3 read, every attempt and the body included. */
export const OBJECT_READ_TIMEOUT_MS = 15_000;

export function sweepClients() {
  const hardStop: HardStop = { at: Number.POSITIVE_INFINITY };
  const workDynamo = new DynamoDBClient({ requestHandler: BOUNDED_REQUESTS });
  const workS3 = new S3Client({ requestHandler: BOUNDED_REQUESTS });
  addHardStop(workDynamo, hardStop);
  addHardStop(workS3, hardStop);
  return {
    hardStop,
    work: documentClient(workDynamo),
    workS3,
    bookkeeping: documentClient(new DynamoDBClient({ requestHandler: BOUNDED_REQUESTS })),
  };
}
