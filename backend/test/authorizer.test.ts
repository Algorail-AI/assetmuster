import type { APIGatewayRequestAuthorizerEventV2 } from 'aws-lambda';
import {
  CognitoJwtInvalidClientIdError,
  CognitoJwtInvalidTokenUseError,
  FetchError,
  JwksNotAvailableInCacheError,
  JwksValidationError,
  JwtExpiredError,
  JwtInvalidIssuerError,
  JwtInvalidScopeError,
  JwtInvalidSignatureAlgorithmError,
  JwtInvalidSignatureError,
  JwtNotBeforeError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
  NonRetryableFetchError,
  ParameterValidationError,
  WaitPeriodNotYetEndedJwkError,
} from 'aws-jwt-verify/error';
import { describe, expect, it } from 'vitest';
import { createAuthorizer, rejectionReason } from '../src/auth/authorizer.js';
import { createLogger } from '../src/logging.js';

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

  it("logs a fixed reason for each kind of token library error, never the library's message", async () => {
    // The token library's messages repeat parts of the unverified token: its key id, algorithm,
    // claims, or the JSON parser's text. Each error below carries a marker in its message, and
    // in what it says it found, that must never reach a log line.
    const CANARY = 'CANARY-token-text-7Qz';
    const cases: [Error, string][] = [
      [new JwtExpiredError(`expired ${CANARY}`, CANARY, 'now'), 'expired'],
      [new JwtNotBeforeError(`not before ${CANARY}`, CANARY, 'now'), 'not-yet-valid'],
      [new JwtInvalidSignatureError(`bad signature ${CANARY}`), 'bad-signature'],
      [new JwtInvalidSignatureAlgorithmError(`alg ${CANARY}`, CANARY, ['RS256']), 'bad-signature'],
      [new KidNotFoundInJwksError(`kid ${CANARY}`), 'unknown-key'],
      [new JwtWithoutValidKidError(`kid ${CANARY}`), 'unknown-key'],
      [new WaitPeriodNotYetEndedJwkError(`kid ${CANARY}`), 'unknown-key'],
      [new JwtParseError(`Unexpected token '${CANARY}'`, new SyntaxError(CANARY)), 'malformed'],
      [new JwtInvalidIssuerError(`issuer ${CANARY}`, CANARY, 'x'), 'invalid-claim'],
      [new JwtInvalidScopeError(`scope ${CANARY}`, CANARY, 'x'), 'invalid-claim'],
      [new CognitoJwtInvalidTokenUseError(`use ${CANARY}`, CANARY, 'access'), 'invalid-claim'],
      [new CognitoJwtInvalidClientIdError(`client ${CANARY}`, CANARY, 'x'), 'invalid-claim'],
      [new FetchError(`keys ${CANARY}`, CANARY), 'keys-unavailable'],
      [new NonRetryableFetchError(`keys ${CANARY}`, CANARY), 'keys-unavailable'],
      [new JwksNotAvailableInCacheError(`keys ${CANARY}`), 'keys-unavailable'],
      [new JwksValidationError(`keys ${CANARY}`), 'keys-unavailable'],
      [new ParameterValidationError(`parameter ${CANARY}`), 'other'],
      [Object.assign(new Error(`plain ${CANARY}`), { name: CANARY }), 'other'],
    ];
    for (const [err, reason] of cases) {
      expect(rejectionReason(err), err.constructor.name).toBe(reason);
      const lines: string[] = [];
      const log = createLogger({ service: 'authorizer' }, (l) => lines.push(l));
      const verifier = {
        verify: async () => {
          throw err;
        },
      };
      const r = await createAuthorizer(verifier, SCOPE, log)(event(`Bearer abc.${CANARY}.def`));
      expect(r.isAuthorized).toBe(false);
      expect(lines, err.constructor.name).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({
        message: 'token rejected',
        reason,
        requestId: 'r1',
      });
      expect(lines[0], err.constructor.name).not.toContain(CANARY);
    }
    // Something thrown that is not an Error at all.
    expect(rejectionReason(CANARY)).toBe('other');
  });

  it('logs every other denial with a reason from the same list and the request id, and nothing the caller sent', async () => {
    const CANARY = 'CANARY-header-text-4Kv';
    const cases: [ReturnType<typeof event>, { verify: () => Promise<object> }, string][] = [
      [event(), good, 'malformed'],
      [event(`Basic ${CANARY}`), good, 'malformed'],
      [event(`Bearer with ${CANARY}`), good, 'malformed'],
      [event('Bearer abc'), { verify: async () => ({ scope: SCOPE }) }, 'invalid-claim'],
      [
        event('Bearer abc'),
        { verify: async () => ({ client_id: 'c1', scope: `other/${CANARY}` }) },
        'invalid-claim',
      ],
    ];
    for (const [e, verifier, reason] of cases) {
      const lines: string[] = [];
      const log = createLogger({ service: 'authorizer' }, (l) => lines.push(l));
      const r = await createAuthorizer(verifier, SCOPE, log)(e);
      expect(r.isAuthorized, reason).toBe(false);
      expect(lines, reason).toHaveLength(1);
      expect(JSON.parse(lines[0]!), reason).toMatchObject({
        message: 'token rejected',
        reason,
        requestId: 'r1',
      });
      expect(lines[0], reason).not.toContain(CANARY);
    }
  });
});
