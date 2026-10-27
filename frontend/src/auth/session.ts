/**
 * Sign-in for people (ADR-0016), in the browser.
 *
 * Authorization code flow with PKCE against Cognito managed login. Cognito cannot require PKCE
 * from a public client, so this module always sends a challenge and a `state`, and refuses a
 * callback whose `state` it did not issue. Tokens live in memory only: a reload signs you out of
 * this tab (managed login usually signs you straight back in). The only thing written to
 * sessionStorage is the one-time verifier and state that must survive the redirect, and they are
 * removed the moment the callback reads them.
 */
import type { WebConfig } from '../config.js';
import { MAX_SEARCH_CHARS, TOO_LONG } from '../search.js';

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Milliseconds since the epoch at which the access token expires. */
  expiresAt: number;
}

export interface AuthDeps {
  fetch: typeof fetch;
  crypto: Crypto;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  now: () => number;
  /** Send the browser somewhere else. */
  navigate: (url: string) => void;
}

export class SignInError extends Error {}

const PENDING_KEY = 'muster.signin.pending';
/** A screen address this app produces: `#/` then letters, digits and URL-safe punctuation. */
const SCREEN_FRAGMENT = /^#\/[A-Za-z0-9/%._~-]{0,200}$/;
/**
 * An inventory search address: one asset type, then the encoded search, which needs `?=&+:*`.
 * Only ever restored as this site's fragment, and read by the screen as untrusted input.
 */
const INVENTORY_SEARCH_FRAGMENT =
  /^#\/inventory\/(?=[a-z0-9-]{1,64}\?)[a-z][a-z0-9]*(?:-[a-z0-9]+)*\?[A-Za-z0-9/%._~?:=&+*-]+(?![\s\S])/;

/**
 * The screen to come back to after sign-in, checked both when it is kept and when it is read
 * back: a screen address, or an inventory search, or '' for anything else. A search too long to
 * send is kept as its type and TOO_LONG, so the screen can say so rather than drop it.
 */
export function returnScreen(fragment: string): string {
  if (SCREEN_FRAGMENT.test(fragment)) return fragment;
  if (!INVENTORY_SEARCH_FRAGMENT.test(fragment)) return '';
  const at = fragment.indexOf('?');
  return fragment.length - at - 1 > MAX_SEARCH_CHARS
    ? `${fragment.slice(0, at)}?${TOO_LONG}`
    : fragment;
}
/** OAuth error codes managed login may return, in plain words. */
const SIGN_IN_ERRORS: Record<string, string> = {
  access_denied: 'Sign-in was cancelled or refused. Try again, or ask an administrator.',
  invalid_request: 'Sign-in failed because the request was not accepted. Try again.',
  unauthorized_client:
    'This site is not allowed to sign in. Ask an administrator to check its address.',
  invalid_scope: 'Sign-in failed because of a configuration problem. Ask an administrator.',
  server_error: 'The sign-in service had a problem. Try again shortly.',
  temporarily_unavailable: 'The sign-in service is busy. Try again shortly.',
};
/** Refresh this long before the access token expires, so a request never races the expiry. */
const EARLY_REFRESH_MS = 60_000;

function base64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(crypto: Crypto, byteCount = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(verifier))). */
export async function pkceChallenge(crypto: Crypto, verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** The return address registered with Cognito: the site root. Fragments are not allowed there. */
export function redirectUri(origin: string): string {
  return `${origin}/`;
}

export class Session {
  private tokens: Tokens | undefined;
  private refreshing: Promise<boolean> | undefined;
  /** Bumped whenever the session ends, so a refresh already in flight cannot revive it. */
  private generation = 0;

  constructor(
    private readonly config: WebConfig,
    private readonly origin: string,
    private readonly deps: AuthDeps,
  ) {}

  get signedIn(): boolean {
    return this.tokens !== undefined;
  }

  /**
   * Begin sign-in: remember a fresh verifier and state, and the screen to come back to, then go
   * to managed login. `returnTo` is a screen fragment such as `#/sources/a`, or an inventory
   * search; anything else is dropped (returnScreen).
   */
  async signIn(returnTo = ''): Promise<void> {
    const verifier = randomString(this.deps.crypto);
    const state = randomString(this.deps.crypto, 16);
    const back = returnScreen(returnTo);
    this.deps.storage.setItem(PENDING_KEY, JSON.stringify({ verifier, state, returnTo: back }));
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: redirectUri(this.origin),
      scope: 'openid',
      state,
      code_challenge: await pkceChallenge(this.deps.crypto, verifier),
      code_challenge_method: 'S256',
    });
    this.deps.navigate(`${this.config.signInUrl}/oauth2/authorize?${q}`);
  }

  /**
   * If `search` (the page's query string) is a sign-in callback, finish sign-in and return true.
   * Returns false when there is no callback to handle. Throws SignInError when the callback is
   * an error, has the wrong state, or the code exchange fails.
   */
  async completeSignIn(search: string): Promise<string | false> {
    const q = new URLSearchParams(search);
    const code = q.get('code');
    const error = q.get('error');
    if (!code && !error) return false;
    const pendingText = this.deps.storage.getItem(PENDING_KEY);
    // One use only, whatever happens next.
    this.deps.storage.removeItem(PENDING_KEY);
    if (error) {
      // Only fixed wording: the address bar is attacker-controlled, so error_description is
      // never shown (it could put any text under Muster's name).
      throw new SignInError(SIGN_IN_ERRORS[error] ?? 'Sign-in did not complete. Try again.');
    }
    let pending: { verifier?: unknown; state?: unknown; returnTo?: unknown } = {};
    try {
      pending = pendingText ? (JSON.parse(pendingText) as typeof pending) : {};
    } catch {
      pending = {};
    }
    if (
      typeof pending.state !== 'string' ||
      typeof pending.verifier !== 'string' ||
      q.get('state') !== pending.state
    ) {
      throw new SignInError(
        'This sign-in response was not started from this tab, or was already used. Sign in again.',
      );
    }
    const tokens = await this.tokenRequest({
      grant_type: 'authorization_code',
      client_id: this.config.clientId,
      code: code!,
      redirect_uri: redirectUri(this.origin),
      code_verifier: pending.verifier,
    });
    if (!tokens.refresh_token) throw new SignInError('Sign-in returned no refresh token.');
    this.store(tokens, tokens.refresh_token);
    return typeof pending.returnTo === 'string' ? returnScreen(pending.returnTo) : '';
  }

  /**
   * A current access token, refreshing first if it is about to expire. Undefined when signed out
   * or when the refresh failed (the session has expired).
   */
  async accessToken(): Promise<string | undefined> {
    if (!this.tokens) return undefined;
    if (this.tokens.expiresAt - EARLY_REFRESH_MS <= this.deps.now()) {
      if (!(await this.refresh())) return undefined;
    }
    return this.tokens?.accessToken;
  }

  /** Exchange the refresh token for new tokens. Concurrent callers share one request. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<boolean> {
    const current = this.tokens;
    if (!current) return false;
    const generation = this.generation;
    try {
      const tokens = await this.tokenRequest({
        grant_type: 'refresh_token',
        client_id: this.config.clientId,
        refresh_token: current.refreshToken,
      });
      // Signed out (or forgotten) while the request was in flight: discard the new tokens.
      if (generation !== this.generation) return false;
      // Rotation is on: every refresh returns a new refresh token and retires the old one.
      this.store(tokens, tokens.refresh_token ?? current.refreshToken);
      return true;
    } catch {
      if (generation === this.generation) this.tokens = undefined;
      return false;
    }
  }

  /** Revoke the refresh token, forget every token, and end the managed-login session. */
  async signOut(): Promise<void> {
    // Revoke the newest refresh token, including one a refresh in flight is about to deliver.
    if (this.refreshing) await this.refreshing.catch(() => false);
    const current = this.tokens;
    this.end();
    if (current) {
      // Best effort: the tokens are already gone from this tab whatever the answer.
      await this.deps
        .fetch(`${this.config.signInUrl}/oauth2/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: current.refreshToken,
            client_id: this.config.clientId,
          }),
        })
        .catch(() => undefined);
    }
    const q = new URLSearchParams({
      client_id: this.config.clientId,
      logout_uri: redirectUri(this.origin),
    });
    this.deps.navigate(`${this.config.signInUrl}/logout?${q}`);
  }

  /** Forget the tokens without leaving the page (the session expired, or the API refused it). */
  forget(): void {
    this.end();
  }

  private end(): void {
    this.tokens = undefined;
    this.generation += 1;
  }

  private store(t: TokenResponse, refreshToken: string): void {
    this.tokens = {
      accessToken: t.access_token,
      refreshToken,
      expiresAt: this.deps.now() + t.expires_in * 1000,
    };
  }

  private async tokenRequest(params: Record<string, string>): Promise<TokenResponse> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.config.signInUrl}/oauth2/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params),
      });
    } catch {
      throw new SignInError('The sign-in service could not be reached.');
    }
    const body = (await res.json().catch(() => ({}))) as Partial<TokenResponse> & {
      error?: string;
    };
    if (!res.ok || typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
      throw new SignInError(
        `The sign-in service refused the request (${body.error ?? res.status}).`,
      );
    }
    return body as TokenResponse;
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
}

/**
 * The address to show once a callback is handled: this site's own path, without the callback's
 * `?code=…&state=…`, and the screen to return to (or the one already in the fragment).
 */
export function addressAfterSignIn(pathname: string, returnTo: string | undefined, hash: string) {
  return pathname + (returnTo ?? hash);
}

/**
 * Complete a pending sign-in callback, if any. Returns the screen to return to after a
 * successful sign-in, or the message to show when it failed.
 */
export async function startSession(
  session: Session,
  search: string,
): Promise<{ error?: string; returnTo?: string }> {
  try {
    const back = await session.completeSignIn(search);
    return back ? { returnTo: back } : {};
  } catch (err) {
    return { error: err instanceof SignInError ? err.message : 'Sign-in failed.' };
  }
}
