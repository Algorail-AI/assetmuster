import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addHardStop, SweepDeadline } from '../src/processing/hard-stop.js';
import { BOUNDED_REQUESTS } from '../src/store/bounded-requests.js';
import { readBoundedObject } from '../src/store/bounded-object.js';
import { evidenceBucket } from '../src/store/evidence-bucket.js';

const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' };

/** A request handler that counts what reaches it and refuses it, so nothing leaves the test. */
function countingHandler() {
  const seen = { n: 0 };
  return {
    seen,
    handler: {
      handle: async () => {
        seen.n++;
        throw Object.assign(new Error('stub handler'), { name: 'StubHandlerError' });
      },
    },
  };
}

describe('the to-do sweep hard stop', () => {
  it('refuses a DynamoDB operation issued after the stop without sending it, and the SDK does not retry it', async () => {
    const { seen, handler } = countingHandler();
    const client = new DynamoDBClient({
      region: 'us-east-1',
      credentials,
      requestHandler: handler,
    });
    let now = 1_000;
    const stop = { at: 2_000 };
    addHardStop(client, stop, () => now);
    const get = () =>
      client.send(new GetItemCommand({ TableName: 't', Key: { pk: { S: 'a' }, sk: { S: 'b' } } }));

    await expect(get()).rejects.toThrow('stub handler'); // before the stop: sent
    const before = seen.n;
    expect(before).toBeGreaterThan(0);
    now = 2_000;
    await expect(get()).rejects.toBeInstanceOf(SweepDeadline);
    expect(seen.n).toBe(before);
  });

  it('refuses an S3 operation issued after the stop, and follows a stop moved by the next run', async () => {
    const { seen, handler } = countingHandler();
    const client = new S3Client({ region: 'us-east-1', credentials, requestHandler: handler });
    let now = 5_000;
    const stop = { at: 1_000 };
    addHardStop(client, stop, () => now);
    const get = () => client.send(new GetObjectCommand({ Bucket: 'b', Key: 'k' }));
    await expect(get()).rejects.toBeInstanceOf(SweepDeadline);
    expect(seen.n).toBe(0);
    stop.at = 10_000; // a new run sets a new stop
    await expect(get()).rejects.toThrow('stub handler');
    expect(seen.n).toBeGreaterThan(0);
    now = 10_000;
    await expect(get()).rejects.toBeInstanceOf(SweepDeadline);
  });

  it('bounds every request: connection, request and socket timeouts, and a request timeout that throws', () => {
    expect(BOUNDED_REQUESTS).toEqual({
      connectionTimeout: 3_000,
      requestTimeout: 10_000,
      // Under 6 seconds, the handler registers it on the socket at once, for the whole response.
      socketTimeout: 5_000,
      throwOnRequestTimeout: true,
    });
  });
});

describe('a response body that stalls after its headers', () => {
  let server: Server;
  let endpoint: string;
  beforeAll(async () => {
    // Headers promise 100 bytes; 10 arrive, then nothing.
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100', 'content-type': 'application/json' });
      res.write('{"stalled"');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const s3 = (requestHandler: Record<string, unknown>) =>
    new S3Client({
      region: 'us-east-1',
      credentials,
      endpoint,
      forcePathStyle: true,
      maxAttempts: 1,
      requestHandler,
    });

  it("is cut off by the sweep's whole-read limit on an S3 read", async () => {
    const started = Date.now();
    await expect(
      readBoundedObject(
        s3({ requestTimeout: 60_000 }),
        evidenceBucket('evidence', '111111111111'),
        'observations/x.json',
        300,
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('is cut off by the socket timeout on any response, even without a whole-read limit', async () => {
    const started = Date.now();
    await expect(
      readBoundedObject(
        s3({ ...BOUNDED_REQUESTS, socketTimeout: 300 }),
        evidenceBucket('evidence', '111111111111'),
        'observations/x.json',
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
