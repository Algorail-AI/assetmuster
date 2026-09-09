import type { APIGatewayRequestAuthorizerEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { createAuthorizer } from '../src/auth/authorizer.js';

const SCOPE = 'muster-ingest/observations:write';
const event = (authorization?: string) =>
  ({
    headers: authorization ? { authorization } : {},
    requestContext: { requestId: 'r1' },
  }) as unknown as APIGatewayRequestAuthorizerEventV2;

describe('authorizer', () => {
  const good = { verify: async () => ({ client_id: 'c1', scope: `${SCOPE} other/scope` }) };
  it('authorizes a verified token with the ingest scope and passes the client id through', async () => {
    const r = await createAuthorizer(good, SCOPE)(event('Bearer abc.def.ghi'));
    expect(r.isAuthorized).toBe(true);
    expect(r.context.clientId).toBe('c1');
  });
  it('denies missing, malformed, unverifiable, and under-scoped tokens', async () => {
    expect((await createAuthorizer(good, SCOPE)(event())).isAuthorized).toBe(false);
    expect((await createAuthorizer(good, SCOPE)(event('Basic abc'))).isAuthorized).toBe(false);
    expect((await createAuthorizer(good, SCOPE)(event('Bearer with space'))).isAuthorized).toBe(
      false,
    );
    const bad = {
      verify: async () => {
        throw new Error('signature');
      },
    };
    expect((await createAuthorizer(bad, SCOPE)(event('Bearer abc'))).isAuthorized).toBe(false);
    const noScope = { verify: async () => ({ client_id: 'c1', scope: 'other/scope' }) };
    expect((await createAuthorizer(noScope, SCOPE)(event('Bearer abc'))).isAuthorized).toBe(false);
    const noClient = { verify: async () => ({ scope: SCOPE }) };
    expect((await createAuthorizer(noClient, SCOPE)(event('Bearer abc'))).isAuthorized).toBe(false);
  });
});
