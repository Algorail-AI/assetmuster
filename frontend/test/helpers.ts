import { webcrypto } from 'node:crypto';
import type { WebConfig } from '../src/config.js';
import { Session, type AuthDeps } from '../src/auth/session.js';

export const config: WebConfig = {
  apiUrl: 'https://api.example.com',
  signInUrl: 'https://signin.example.com',
  clientId: 'webclient123',
  collectorTokenUrl: 'https://collectors.example.com/oauth2/token',
  ingestScope: 'muster-ingest/observations:write',
};

export const ORIGIN = 'https://muster.example.com';

/** An unsigned token with the given claims; the browser never verifies signatures. */
export function fakeJwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc(claims)}.sig`;
}

export function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

export interface Call {
  url: string;
  init: RequestInit | undefined;
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** A fetch that answers from a list of handlers and records every call. */
export function fakeFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fn, calls };
}

export function makeSession(over: Partial<AuthDeps> = {}) {
  const storage = memoryStorage();
  const navigations: string[] = [];
  let now = 1_000_000;
  const deps: AuthDeps = {
    fetch: (async () => jsonResponse(500, {})) as typeof fetch,
    crypto: webcrypto as unknown as Crypto,
    storage,
    now: () => now,
    navigate: (u) => void navigations.push(u),
    ...over,
  };
  const session = new Session(config, ORIGIN, deps);
  return {
    session,
    storage,
    navigations,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** Run a full sign-in against a fake token endpoint and return a signed-in session. */
export async function signedInSession(
  groups: string[],
  tokenHandler?: (url: string, init?: RequestInit) => Response | Promise<Response>,
) {
  const token = fakeJwt({ 'cognito:groups': groups, username: 'admin-a', token_use: 'access' });
  const f = fakeFetch(
    tokenHandler ??
      (() => jsonResponse(200, { access_token: token, refresh_token: 'r1', expires_in: 900 })),
  );
  const s = makeSession({ fetch: f.fn });
  await s.session.signIn();
  const state = new URL(s.navigations[0]!).searchParams.get('state')!;
  await s.session.completeSignIn(`?code=abc&state=${state}`);
  return { ...s, fetch: f, token };
}
