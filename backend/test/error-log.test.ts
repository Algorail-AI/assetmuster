import {
  ConditionalCheckFailedException,
  ProvisionedThroughputExceededException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { DEFAULT_CLEARANCE } from '@muster/shared';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createHandler as createAdminHandler } from '../src/admin/handler.js';
import { failureFields } from '../src/error-log.js';
import { createHandler as createIngestHandler } from '../src/ingest/handler.js';
import { createLogger } from '../src/logging.js';
import { createHandler as createReadHandler } from '../src/read/handler.js';
import { ReadDeadline } from '../src/read/service.js';
import {
  FakeControlStore,
  FakeEvidenceStore,
  FakeIdentity,
  FakeObservationStore,
} from './fakes.js';

/** Text that must never reach a log line: in an error's message, name, stack and codes. */
const CANARY = 'CANARY-error-text-4Kp';
const META = { httpStatusCode: 400, requestId: 'AWSREQID123' };

/** Failures as storage reports them, each with the marker wherever it can carry text. */
function failures(): [string, unknown, Record<string, unknown>][] {
  const plain = Object.assign(new Error(`boom ${CANARY}`), { name: CANARY });
  const cancelled = new TransactionCanceledException({
    message: `Transaction cancelled ${CANARY}`,
    $metadata: META,
    CancellationReasons: [
      { Code: 'None' },
      { Code: 'ConditionalCheckFailed', Message: CANARY },
      { Code: CANARY },
      { Code: 'TransactionConflict' },
    ],
  });
  // The class decides the category, not the name the error carries.
  Object.defineProperty(cancelled, 'name', { value: CANARY });
  const conditional = new ConditionalCheckFailedException({
    message: `condition ${CANARY}`,
    $metadata: META,
  });
  const throttled = new ProvisionedThroughputExceededException({
    message: `throttled ${CANARY}`,
    $metadata: { httpStatusCode: 400, requestId: `bad id ${CANARY}` },
  });
  const timeout = Object.assign(new Error(`socket timed out ${CANARY}`), { name: 'TimeoutError' });
  const s3 = new S3ServiceException({
    name: CANARY,
    $fault: 'client',
    message: `denied ${CANARY}`,
    $metadata: { httpStatusCode: 403, requestId: 'S3REQ456' },
  });
  return [
    ['a plain error', plain, { errorCategory: 'other' }],
    [
      'a cancelled transaction',
      cancelled,
      {
        errorCategory: 'transaction-cancelled',
        httpStatus: 400,
        awsRequestId: 'AWSREQID123',
        cancellationReasons: [
          'None',
          'ConditionalCheckFailed',
          'unrecognised',
          'TransactionConflict',
        ],
      },
    ],
    [
      'a failed condition',
      conditional,
      { errorCategory: 'conditional-check-failed', httpStatus: 400, awsRequestId: 'AWSREQID123' },
    ],
    // A request ID that is not one is left out.
    ['throttling', throttled, { errorCategory: 'throttled', httpStatus: 400 }],
    ['a timeout', timeout, { errorCategory: 'timeout' }],
    ['an S3 error', s3, { errorCategory: 's3', httpStatus: 403, awsRequestId: 'S3REQ456' }],
    ['a read deadline', new ReadDeadline(), { errorCategory: 'timeout' }],
    ['something not an error', CANARY, { errorCategory: 'other' }],
  ];
}

describe('failureFields', () => {
  it('gives a category, the AWS status and request ID, and documented cancellation codes only', () => {
    for (const [label, err, expected] of failures()) {
      const fields = failureFields(err);
      expect(fields, label).toEqual(expected);
      expect(JSON.stringify(fields), label).not.toContain(CANARY);
    }
  });
});

/** A logger that keeps every line it writes, as JSON text. */
function recording() {
  const lines: string[] = [];
  return { lines, log: createLogger({ service: 't' }, (l) => lines.push(l)) };
}

const SCOPE = 'muster-ingest/observations:write';
const ISSUER = 'https://issuer.example.com/pool';
const person = {
  iss: ISSUER,
  token_use: 'access',
  client_id: 'web',
  sub: 'u1',
  'cognito:groups': ['muster-administrator'],
};

describe('the API functions log a failed request without its error text', () => {
  it('ingest', async () => {
    for (const [label, err, expected] of failures()) {
      const { lines, log } = recording();
      const control = new FakeControlStore();
      control.getCollectorByClientId = async () => {
        throw err;
      };
      const handler = createIngestHandler({
        control,
        observations: new FakeObservationStore(),
        evidence: new FakeEvidenceStore(),
        maxBatchSize: 10,
        observationHotDays: 400,
        now: () => new Date('2026-09-09T12:00:00Z'),
        requiredScope: SCOPE,
        log,
      });
      const r = (await handler({
        routeKey: 'POST /v1/observations',
        rawPath: '/v1/observations',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        isBase64Encoded: false,
        requestContext: {
          requestId: 'gw-1',
          authorizer: { lambda: { clientId: 'c1', scope: SCOPE } },
        },
      } as unknown as APIGatewayProxyEventV2)) as { statusCode: number };
      expect(r.statusCode, label).toBe(500);
      expect(lines.join('\n'), label).not.toContain(CANARY);
      expect(JSON.parse(lines.at(-1)!), label).toMatchObject({
        level: 'error',
        message: 'ingest failed',
        requestId: 'gw-1',
        ...expected,
      });
    }
  });

  it('administration', async () => {
    for (const [label, err, expected] of failures()) {
      const { lines, log } = recording();
      const control = new FakeControlStore();
      control.listSources = async () => {
        throw err;
      };
      const handler = createAdminHandler({
        control,
        identity: new FakeIdentity(),
        access: { issuer: ISSUER, clientIds: ['web'] },
        clearance: DEFAULT_CLEARANCE,
        now: () => new Date('2026-10-03T12:00:00Z'),
        log,
      });
      const r = (await handler({
        routeKey: 'GET /v1/sources',
        rawPath: '/v1/sources',
        headers: {},
        requestContext: { requestId: 'gw-2', authorizer: { jwt: { claims: person } } },
      } as unknown as APIGatewayProxyEventV2)) as { statusCode: number };
      expect(r.statusCode, label).toBe(500);
      expect(lines.join('\n'), label).not.toContain(CANARY);
      expect(JSON.parse(lines.at(-1)!), label).toMatchObject({
        level: 'error',
        message: 'admin request failed',
        requestId: 'gw-2',
        ...expected,
      });
    }
  });

  it('reads', async () => {
    for (const [label, err, expected] of failures()) {
      const { lines, log } = recording();
      const handler = createReadHandler({
        store: {
          listOpenReviews: async () => ({ items: [] }),
          getReview: async () => undefined,
          getReport: async () => undefined,
          queryIndex: async () => ({ entries: [], done: true }),
          queryChanges: async () => ({ items: [] }),
          listType: async () => ({ assetIds: [], more: false }),
          getCurrent: async () => new Map(),
          getActiveSchema: async () => {
            throw err;
          },
        },
        access: { issuer: ISSUER, clientIds: ['web'] },
        clearance: DEFAULT_CLEARANCE,
        log,
      });
      const r = (await handler({
        routeKey: 'GET /v1/assets/{assetId}',
        rawPath: '/v1/assets/01JASSET000000000000000001',
        headers: {},
        pathParameters: { assetId: '01JASSET000000000000000001' },
        requestContext: { requestId: 'gw-3', authorizer: { jwt: { claims: person } } },
      } as unknown as APIGatewayProxyEventV2)) as { statusCode: number };
      expect(r.statusCode, label).toBe(500);
      expect(lines.join('\n'), label).not.toContain(CANARY);
      expect(JSON.parse(lines.at(-1)!), label).toMatchObject({
        level: 'error',
        message: 'read request failed',
        requestId: 'gw-3',
        ...expected,
      });
    }
  });
});
