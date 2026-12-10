/**
 * What the API functions' catch-all handlers log about a failed request, and the pipeline's
 * workers, sweeps and archiver about a failed work item. An error's text can quote the request,
 * a stored value, or a library's view of either, so a failure is logged as:
 *
 * - a category from a fixed list, chosen by the error's class;
 * - AWS's HTTP status and request ID, when the error came from an AWS call;
 * - a cancelled transaction's reason codes, each only when it is one of DynamoDB's documented
 *   codes (`unrecognised` otherwise).
 *
 * Never the message, the stack, or an unrecognised name or code. The function's own request ID
 * is on every line (the handler's logger carries it), so the request's raw evidence and the
 * gateway's access log line can be found by it.
 */
import {
  ConditionalCheckFailedException,
  ProvisionedThroughputExceededException,
  RequestLimitExceeded,
  ThrottlingException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { S3ServiceException } from '@aws-sdk/client-s3';
import type { Logger } from './logging.js';
import { ReadDeadline } from './read/service.js';

export type FailureCategory =
  'conditional-check-failed' | 'transaction-cancelled' | 'throttled' | 'timeout' | 's3' | 'other';

/** DynamoDB's documented cancellation reason codes (TransactWriteItems, Errors). */
const CANCELLATION_CODES = new Set([
  'None',
  'ConditionalCheckFailed',
  'ItemCollectionSizeLimitExceeded',
  'TransactionConflict',
  'ProvisionedThroughputExceeded',
  'ThrottlingError',
  'ValidationError',
]);
/** The SDK's HTTP handler marks a request timeout and a cancelled request with these names. */
const TIMEOUT_NAMES = new Set(['TimeoutError', 'AbortError']);
/** What an AWS request ID looks like; anything else is left out. */
const AWS_REQUEST_ID = /^[A-Za-z0-9+/=_-]{1,128}$/;
/** A transaction has at most 100 items. */
const MAX_REASONS = 100;

export function failureCategory(err: unknown): FailureCategory {
  if (err instanceof ConditionalCheckFailedException) return 'conditional-check-failed';
  if (err instanceof TransactionCanceledException) return 'transaction-cancelled';
  if (
    err instanceof ProvisionedThroughputExceededException ||
    err instanceof ThrottlingException ||
    err instanceof RequestLimitExceeded
  )
    return 'throttled';
  if (err instanceof ReadDeadline) return 'timeout';
  // The handler's timeout and abort errors are plain Errors told apart only by their name, which
  // is compared with a fixed list and never logged.
  if (err instanceof Error && TIMEOUT_NAMES.has(err.name)) return 'timeout';
  if (err instanceof S3ServiceException) return 's3';
  return 'other';
}

/** The fields a failure is logged with: see the module comment. */
export function failureFields(err: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = { errorCategory: failureCategory(err) };
  const meta =
    typeof err === 'object' && err !== null
      ? (err as { $metadata?: { httpStatusCode?: unknown; requestId?: unknown } }).$metadata
      : undefined;
  const status = meta?.httpStatusCode;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599)
    fields.httpStatus = status;
  const requestId = meta?.requestId;
  if (typeof requestId === 'string' && AWS_REQUEST_ID.test(requestId))
    fields.awsRequestId = requestId;
  if (err instanceof TransactionCanceledException && Array.isArray(err.CancellationReasons))
    fields.cancellationReasons = err.CancellationReasons.slice(0, MAX_REASONS).map((r) =>
      typeof r?.Code === 'string' && CANCELLATION_CODES.has(r.Code) ? r.Code : 'unrecognised',
    );
  return fields;
}

/** Log a request's failure at error level: `message` is the caller's fixed text. */
export function logFailure(log: Logger, message: string, err: unknown): void {
  log.error(message, failureFields(err));
}
