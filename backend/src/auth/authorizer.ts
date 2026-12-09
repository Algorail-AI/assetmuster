/**
 * Lambda authorizer for the observation routes (ADR-0010).
 *
 * API Gateway's built-in JWT authorizer needs a fixed audience list, but collector
 * app clients are created at registration time, so the token is verified here
 * instead: signature against the user pool's published keys (cached), token use
 * "access", issuer, expiry, and the ingest scope. Any registered client of the pool
 * is acceptable at this layer; the ingest handler then maps the client id to a
 * collector and its allowed sources. API Gateway does not cache the result: every request's
 * token is checked here, and every request's collector at ingest.
 *
 * A refusal is logged with a fixed reason chosen by the token library's error class, never the
 * library's message, which can repeat parts of the unverified token.
 */
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import {
  FetchError,
  JwkInvalidKtyError,
  JwkInvalidUseError,
  JwksNotAvailableInCacheError,
  JwksValidationError,
  JwkValidationError,
  JwtExpiredError,
  JwtInvalidClaimError,
  JwtInvalidSignatureAlgorithmError,
  JwtInvalidSignatureError,
  JwtNotBeforeError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
  WaitPeriodNotYetEndedJwkError,
} from 'aws-jwt-verify/error';
import type {
  APIGatewayRequestAuthorizerEventV2,
  APIGatewaySimpleAuthorizerWithContextResult,
} from 'aws-lambda';
import { createLogger, type Logger } from '../logging.js';

/** Why a token was refused, as logged: a fixed list, never the token library's text. */
export type RejectionReason =
  | 'expired'
  | 'not-yet-valid'
  | 'bad-signature'
  | 'unknown-key'
  | 'malformed'
  | 'invalid-claim'
  | 'keys-unavailable'
  | 'other';

/** The reason for a verification error, by its class. Order matters: expiry is also a claim. */
export function rejectionReason(err: unknown): RejectionReason {
  if (err instanceof JwtExpiredError) return 'expired';
  if (err instanceof JwtNotBeforeError) return 'not-yet-valid';
  if (err instanceof JwtInvalidSignatureError || err instanceof JwtInvalidSignatureAlgorithmError)
    return 'bad-signature';
  if (
    err instanceof KidNotFoundInJwksError ||
    err instanceof JwtWithoutValidKidError ||
    err instanceof WaitPeriodNotYetEndedJwkError
  )
    return 'unknown-key';
  if (err instanceof JwtParseError) return 'malformed';
  if (err instanceof JwtInvalidClaimError) return 'invalid-claim';
  if (
    err instanceof FetchError ||
    err instanceof JwksNotAvailableInCacheError ||
    err instanceof JwksValidationError ||
    err instanceof JwkValidationError ||
    err instanceof JwkInvalidUseError ||
    err instanceof JwkInvalidKtyError
  )
    return 'keys-unavailable';
  return 'other';
}

export interface AuthorizerContext extends Record<string, string> {
  clientId: string;
  scope: string;
}

export interface TokenVerifier {
  /** Resolves to the verified claims or throws. */
  verify(token: string): Promise<{ client_id?: string; sub?: string; scope?: string }>;
}

export function createAuthorizer(
  verifier: TokenVerifier,
  requiredScope: string,
  log: Logger = createLogger({ service: 'authorizer' }),
) {
  return async (
    event: APIGatewayRequestAuthorizerEventV2,
  ): Promise<APIGatewaySimpleAuthorizerWithContextResult<AuthorizerContext>> => {
    /** Every denial is logged the same way: a reason from the fixed list and the request id. */
    const deny = (
      reason: RejectionReason,
    ): APIGatewaySimpleAuthorizerWithContextResult<AuthorizerContext> => {
      log.warn('token rejected', { reason, requestId: event.requestContext?.requestId });
      return { isAuthorized: false, context: { clientId: '', scope: '' } };
    };
    const header = event.headers?.authorization ?? event.headers?.Authorization ?? '';
    const m = /^Bearer\s+([A-Za-z0-9._~+/=-]+)$/.exec(header);
    // No header, another scheme, or a token with characters no token has.
    if (!m) return deny('malformed');
    try {
      const claims = await verifier.verify(m[1]!);
      const clientId = claims.client_id ?? claims.sub;
      const scopes = (claims.scope ?? '').split(' ').filter(Boolean);
      // A verified token without a client or without the ingest scope fails a claim check.
      if (!clientId || !scopes.includes(requiredScope)) return deny('invalid-claim');
      return { isAuthorized: true, context: { clientId, scope: scopes.join(' ') } };
    } catch (err) {
      return deny(rejectionReason(err));
    }
  };
}

function fromEnvironment() {
  const userPoolId = process.env.MUSTER_USER_POOL_ID;
  const scope = process.env.MUSTER_INGEST_SCOPE ?? 'muster-ingest/observations:write';
  if (!userPoolId) throw new Error('missing environment variable MUSTER_USER_POOL_ID');
  const verifier = CognitoJwtVerifier.create({
    userPoolId,
    tokenUse: 'access',
    clientId: null,
    scope,
  });
  return createAuthorizer({ verify: (t) => verifier.verify(t) }, scope);
}

let cached: ReturnType<typeof createAuthorizer> | undefined;
export const handler = async (event: APIGatewayRequestAuthorizerEventV2) => {
  cached ??= fromEnvironment();
  return cached(event);
};
