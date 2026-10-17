import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pkceChallenge, startSession } from '../src/auth/session.js';
import {
  config,
  fakeFetch,
  jsonResponse,
  makeSession,
  ORIGIN,
  signedInSession,
} from './helpers.js';

const crypto = webcrypto as unknown as Crypto;

describe('PKCE', () => {
  it('matches the RFC 7636 appendix B test vector', async () => {
    expect(await pkceChallenge(crypto, 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('signIn', () => {
  it('always sends an S256 challenge and a state, and remembers the verifier for the callback', async () => {
    const { session, navigations, storage } = makeSession();
    await session.signIn();
    const url = new URL(navigations[0]!);
    expect(url.origin + url.pathname).toBe(`${config.signInUrl}/oauth2/authorize`);
    const q = url.searchParams;
    expect(q.get('response_type')).toBe('code');
    expect(q.get('client_id')).toBe(config.clientId);
    expect(q.get('redirect_uri')).toBe(`${ORIGIN}/`);
    expect(q.get('scope')).toBe('openid');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('state')).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    const pending = JSON.parse(storage.map.get('muster.signin.pending')!) as {
      verifier: string;
      state: string;
    };
    expect(pending.state).toBe(q.get('state'));
    // RFC 7636: 43 to 128 characters from the unreserved set.
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(q.get('code_challenge')).toBe(await pkceChallenge(crypto, pending.verifier));
  });

  it('uses a fresh verifier and state every time', async () => {
    const { session, navigations } = makeSession();
    await session.signIn();
    await session.signIn();
    const a = new URL(navigations[0]!).searchParams;
    const b = new URL(navigations[1]!).searchParams;
    expect(a.get('state')).not.toBe(b.get('state'));
    expect(a.get('code_challenge')).not.toBe(b.get('code_challenge'));
  });
});

describe('completeSignIn', () => {
  it('does nothing when the page is not a callback', async () => {
    const { session } = makeSession();
    expect(await session.completeSignIn('')).toBe(false);
    expect(await session.completeSignIn('?foo=bar')).toBe(false);
    expect(session.signedIn).toBe(false);
  });

  it('exchanges the code with the verifier and keeps tokens in memory only', async () => {
    const f = fakeFetch(() =>
      jsonResponse(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 900 }),
    );
    const { session, navigations, storage } = makeSession({ fetch: f.fn });
    await session.signIn();
    const pending = JSON.parse(storage.map.get('muster.signin.pending')!) as {
      verifier: string;
      state: string;
    };
    const state = new URL(navigations[0]!).searchParams.get('state');
    expect(await session.completeSignIn(`?code=c0de&state=${state}`)).toBe('');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.url).toBe(`${config.signInUrl}/oauth2/token`);
    const body = new URLSearchParams(String(f.calls[0]!.init!.body));
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      code: 'c0de',
      redirect_uri: `${ORIGIN}/`,
      code_verifier: pending.verifier,
    });
    expect(await session.accessToken()).toBe('a1');
    // Nothing is left in storage: not the verifier, not a token.
    expect(storage.map.size).toBe(0);
  });

  it('refuses a callback whose state it did not issue, without calling the token endpoint', async () => {
    const f = fakeFetch(() => jsonResponse(200, { access_token: 'a', expires_in: 1 }));
    const { session } = makeSession({ fetch: f.fn });
    await session.signIn();
    await expect(session.completeSignIn('?code=c&state=forged')).rejects.toThrow(/not started/);
    expect(f.calls).toHaveLength(0);
    expect(session.signedIn).toBe(false);
  });

  it('refuses a callback when no sign-in is pending in this tab', async () => {
    const { session } = makeSession();
    await expect(session.completeSignIn('?code=c&state=s')).rejects.toThrow(/not started/);
  });

  it('refuses to use the same callback twice', async () => {
    const f = fakeFetch(() =>
      jsonResponse(200, { access_token: 'a', refresh_token: 'r', expires_in: 900 }),
    );
    const { session, navigations } = makeSession({ fetch: f.fn });
    await session.signIn();
    const state = new URL(navigations[0]!).searchParams.get('state');
    await session.completeSignIn(`?code=c&state=${state}`);
    await expect(session.completeSignIn(`?code=c&state=${state}`)).rejects.toThrow(/already used/);
    expect(f.calls).toHaveLength(1);
  });

  it('reports an error returned by managed login and clears the pending sign-in', async () => {
    const { session, storage } = makeSession();
    await session.signIn();
    await expect(
      session.completeSignIn('?error=access_denied&error_description=Call+555-0100+now'),
    ).rejects.toThrow('Sign-in was cancelled or refused');
    expect(storage.map.size).toBe(0);
  });

  it('never shows text from the address bar, even for an unknown error code', async () => {
    const { session } = makeSession();
    const err = (await session
      .completeSignIn('?error=<b>x</b>&error_description=Your+account+is+locked')
      .catch((e: unknown) => e)) as Error;
    expect(err.message).toBe('Sign-in did not complete. Try again.');
  });

  it('returns to the screen sign-in started from, and only to a screen address', async () => {
    const f = fakeFetch(() =>
      jsonResponse(200, { access_token: 'a', refresh_token: 'r', expires_in: 900 }),
    );
    for (const [from, back] of [
      ['#/sources/example-cmdb', '#/sources/example-cmdb'],
      ['https://evil.example.com/', ''],
      ['#/x"><script>', ''],
      ['', ''],
    ] as const) {
      const { session, navigations } = makeSession({ fetch: f.fn });
      await session.signIn(from);
      const state = new URL(navigations[0]!).searchParams.get('state');
      expect(await session.completeSignIn(`?code=c&state=${state}`)).toBe(back);
    }
  });

  it('reports a refused code exchange', async () => {
    const f = fakeFetch(() => jsonResponse(400, { error: 'invalid_grant' }));
    const { session, navigations } = makeSession({ fetch: f.fn });
    await session.signIn();
    const state = new URL(navigations[0]!).searchParams.get('state');
    await expect(session.completeSignIn(`?code=c&state=${state}`)).rejects.toThrow(/invalid_grant/);
  });

  it('startSession turns a failure into a message', async () => {
    const { session } = makeSession();
    expect(await startSession(session, '')).toEqual({});
    expect((await startSession(session, '?code=c&state=s')).error).toMatch(/not started/);
  });
});

describe('refresh and sign-out', () => {
  it('refreshes shortly before expiry and keeps the rotated refresh token', async () => {
    let n = 0;
    const s = await signedInSession(['muster-reader'], (url, init) => {
      n += 1;
      const body = new URLSearchParams(String(init?.body));
      if (body.get('grant_type') === 'refresh_token') {
        expect(body.get('refresh_token')).toBe(n === 2 ? 'r1' : 'r2');
        return jsonResponse(200, {
          access_token: `a${n}`,
          refresh_token: `r${n}`,
          expires_in: 900,
        });
      }
      return jsonResponse(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 900 });
    });
    expect(await s.session.accessToken()).toBe('a1');
    s.advance(850_000); // within a minute of expiry
    expect(await s.session.accessToken()).toBe('a2');
    s.advance(850_000);
    expect(await s.session.accessToken()).toBe('a3');
  });

  it('shares one refresh among concurrent callers', async () => {
    const s = await signedInSession(['muster-reader']);
    const before = s.fetch.calls.length;
    await Promise.all([s.session.refresh(), s.session.refresh(), s.session.refresh()]);
    expect(s.fetch.calls.length - before).toBe(1);
  });

  it('ends the session when the refresh is refused', async () => {
    const s = await signedInSession(['muster-reader'], (_u, init) =>
      new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token'
        ? jsonResponse(400, { error: 'invalid_grant' })
        : jsonResponse(200, { access_token: 'a', refresh_token: 'r', expires_in: 900 }),
    );
    s.advance(900_000);
    expect(await s.session.accessToken()).toBeUndefined();
    expect(s.session.signedIn).toBe(false);
  });

  it('a refresh in flight cannot revive a session that was forgotten', async () => {
    let release: (r: Response) => void = () => undefined;
    const s = await signedInSession(['muster-reader'], (_u, init) =>
      new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token'
        ? new Promise<Response>((r) => (release = r))
        : jsonResponse(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 900 }),
    );
    const pending = s.session.refresh();
    await Promise.resolve();
    s.session.forget();
    release(jsonResponse(200, { access_token: 'a2', refresh_token: 'r2', expires_in: 900 }));
    expect(await pending).toBe(false);
    expect(s.session.signedIn).toBe(false);
    expect(await s.session.accessToken()).toBeUndefined();
  });

  it('sign-out during a refresh revokes the newest refresh token and stays signed out', async () => {
    let release: (r: Response) => void = () => undefined;
    const s = await signedInSession(['muster-reader'], (url, init) => {
      if (url.endsWith('/revoke')) return new Response(null, { status: 200 });
      return new URLSearchParams(String(init?.body)).get('grant_type') === 'refresh_token'
        ? new Promise<Response>((r) => (release = r))
        : jsonResponse(200, { access_token: 'a1', refresh_token: 'r1', expires_in: 900 });
    });
    void s.session.refresh();
    await Promise.resolve();
    const out = s.session.signOut();
    release(jsonResponse(200, { access_token: 'a2', refresh_token: 'r2', expires_in: 900 }));
    await out;
    const revoke = s.fetch.calls.find((c) => c.url.endsWith('/revoke'))!;
    expect(new URLSearchParams(String(revoke.init!.body)).get('token')).toBe('r2');
    expect(s.session.signedIn).toBe(false);
  });

  it('revokes the refresh token, forgets the tokens and ends the managed-login session', async () => {
    const s = await signedInSession(['muster-reader']);
    await s.session.signOut();
    const revoke = s.fetch.calls.at(-1)!;
    expect(revoke.url).toBe(`${config.signInUrl}/oauth2/revoke`);
    expect(Object.fromEntries(new URLSearchParams(String(revoke.init!.body)))).toEqual({
      token: 'r1',
      client_id: config.clientId,
    });
    expect(s.session.signedIn).toBe(false);
    const logout = new URL(s.navigations.at(-1)!);
    expect(logout.origin + logout.pathname).toBe(`${config.signInUrl}/logout`);
    expect(logout.searchParams.get('logout_uri')).toBe(`${ORIGIN}/`);
    expect(logout.searchParams.get('client_id')).toBe(config.clientId);
  });

  it('still signs out when revocation fails', async () => {
    const s = await signedInSession(['muster-reader'], (url) => {
      if (url.endsWith('/revoke')) throw new Error('offline');
      return jsonResponse(200, { access_token: 'a', refresh_token: 'r', expires_in: 900 });
    });
    await s.session.signOut();
    expect(s.session.signedIn).toBe(false);
    expect(s.navigations.at(-1)).toContain('/logout?');
  });
});
