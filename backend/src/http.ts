/**
 * Minimal HTTP helpers for API Gateway HTTP API (payload format 2.0) Lambda handlers.
 * Responses are JSON. Errors use a small "problem" shape with a request id so a
 * collector author can quote it when asking for help.
 */
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { ulid } from 'ulid';

export interface Problem {
  path: string;
  message: string;
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  /** The body is base64 of binary content (a compressed download); the gateway decodes it. */
  isBase64Encoded?: boolean;
}

const BASE_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function json(statusCode: number, body: unknown, requestId: string): HttpResponse {
  return {
    statusCode,
    headers: { ...BASE_HEADERS, 'x-request-id': requestId },
    body: JSON.stringify(body),
  };
}

export function problem(
  statusCode: number,
  requestId: string,
  title: string,
  problems: Problem[] = [],
): HttpResponse {
  return json(statusCode, { requestId, error: title, problems }, requestId);
}

/**
 * Request id: always platform-generated (the gateway's id, else a fresh ULID), because it keys
 * evidence objects and receipts and must not be chosen by the caller.
 */
export function requestIdFrom(event: APIGatewayProxyEventV2): string {
  const gw = event.requestContext?.requestId;
  return gw && /^[A-Za-z0-9._:=-]{1,128}$/.test(gw) ? gw : ulid();
}

/** The caller's own correlation id (X-Request-Id), echoed back and logged but never used as a key. */
export function clientRequestIdFrom(event: APIGatewayProxyEventV2): string | undefined {
  const supplied = event.headers?.['x-request-id'];
  return supplied && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : undefined;
}

/** Body as parsed JSON, or a problem. Enforces a byte cap before parsing. */
export function parseJsonBody(
  event: APIGatewayProxyEventV2,
  maxBytes: number,
): { value?: unknown; problem?: string } {
  if (event.body === undefined || event.body === null)
    return { problem: 'request body is required' };
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64')
    : Buffer.from(event.body, 'utf8');
  if (raw.byteLength > maxBytes)
    return { problem: `request body is ${raw.byteLength} bytes; the limit is ${maxBytes}` };
  const ct = (event.headers?.['content-type'] ?? '').toLowerCase();
  if (ct && !ct.startsWith('application/json'))
    return { problem: `content-type must be application/json (got ${ct})` };
  try {
    return { value: JSON.parse(raw.toString('utf8')) as unknown };
  } catch (err) {
    return { problem: `body is not valid JSON: ${(err as Error).message}` };
  }
}

/** Seconds a caller is asked to wait while a pause switch is on (ADR-0018 section 5). */
export const MAINTENANCE_RETRY_AFTER_SECONDS = 300;

/** 503 with Retry-After: the deployment is paused for maintenance, so try again later. */
export function maintenance(requestId: string, what: string): HttpResponse {
  const res = problem(503, requestId, `${what} is paused for maintenance; retry later`);
  return {
    ...res,
    headers: { ...res.headers, 'retry-after': String(MAINTENANCE_RETRY_AFTER_SECONDS) },
  };
}

export type Handler = (event: APIGatewayProxyEventV2) => Promise<HttpResponse>;

/** Convert to the shape API Gateway expects. */
export function toResult(res: HttpResponse): APIGatewayProxyResultV2 {
  return {
    statusCode: res.statusCode,
    headers: res.headers,
    body: res.body,
    ...(res.isBase64Encoded ? { isBase64Encoded: true } : {}),
  };
}
