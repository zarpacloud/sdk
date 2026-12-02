// K1: OAuth2 token-flow helpers (engine gap 1, `GET /v1/account/tokens/oauth2/<provider>`).
import { Account, Client } from 'appwrite';
import { inspect } from 'node:util';
import { describe, expect, test, vi } from 'vitest';
import { auth, createBrowserClient, ZarpaConfigError, ZarpaError } from '../src/index.js';

const ZPK = `zpk_${'a1'.repeat(20)}`;
const SECRET = 'f'.repeat(64);
const pub = { endpoint: 'https://api.zarpa.test/v1', projectId: 'p1', databaseId: 'main' };

describe('auth.oauthUrl', () => {
  test('oauth_url_matches_engine_route', () => {
    const { client } = createBrowserClient(pub);
    const opts = {
      success: 'https://app.example.com/auth/done?next=%2Fhome',
      failure: 'https://app.example.com/auth/failed',
      scopes: ['openid', 'https://www.googleapis.com/auth/calendar.readonly'],
      state: 'S'.repeat(20),
    };
    const { url, state } = auth.oauthUrl(client, 'google', opts);
    expect(state).toBe(opts.state);
    // Exactly the URL the Appwrite web SDK builds for the same flow (it
    // returns it instead of navigating when there is no window).
    const appwrite = new Account(new Client().setEndpoint(pub.endpoint).setProject('p1')).createOAuth2Token({ provider: 'google' as never, ...opts });
    expect(url).toBe(appwrite);
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe('https://api.zarpa.test/v1/account/tokens/oauth2/google');
    expect([...u.searchParams.keys()]).toEqual(['success', 'failure', 'scopes[0]', 'scopes[1]', 'state', 'project']);
    expect(u.searchParams.get('success')).toBe(opts.success);
  });

  test('carries the publishable key as key=, the one place a navigation can', () => {
    const { client } = createBrowserClient({ ...pub, clientKey: ZPK });
    const { url } = auth.oauthUrl(client, 'github', { success: 'https://app.example.com/done' });
    const u = new URL(url);
    expect(u.searchParams.get('key')).toBe(ZPK);
    expect([...u.searchParams.keys()].at(-1)).toBe('key');
    // A plain client-like works too (a server redirecting to the start URL).
    const plain = auth.oauthUrl({ config: { endpoint: 'https://api.zarpa.test/v1', project: 'p1' } }, 'github', { success: 'https://a.example/done' });
    expect(new URL(plain.url).searchParams.has('key')).toBe(false);
  });

  test('makes a fresh random state when none is given', () => {
    const c = { config: { endpoint: 'https://api.zarpa.test/v1', project: 'p1' } };
    const a = auth.oauthUrl(c, 'google', { success: 'https://a.example/done' });
    const b = auth.oauthUrl(c, 'google', { success: 'https://a.example/done' });
    expect(a.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.state).not.toBe(b.state);
    expect(new URL(a.url).searchParams.get('state')).toBe(a.state);
  });

  test('refuses what the engine would refuse or what would break the return', () => {
    const c = { config: { endpoint: 'https://api.zarpa.test/v1', project: 'p1' } };
    const ok = { success: 'https://a.example/done' };
    expect(() => auth.oauthUrl(c, 'Google!', ok)).toThrow(ZarpaConfigError);
    expect(() => auth.oauthUrl(c, 'google', { success: 'not a url' })).toThrow(/absolute URL/);
    expect(() => auth.oauthUrl(c, 'google', { ...ok, state: 'short' })).toThrow(/state/);
    expect(() => auth.oauthUrl(c, 'google', { ...ok, state: 'has a space in it ok' })).toThrow(/state/);
    expect(() => auth.oauthUrl(c, 'google', { ...ok, state: 'x'.repeat(257) })).toThrow(/state/);
    for (const k of ['state', 'userId', 'secret', 'error']) {
      expect(() => auth.oauthUrl(c, 'google', { success: `https://a.example/done?${k}=1` })).toThrow(/engine adds it/);
    }
    expect(() => auth.oauthUrl(c, 'google', { ...ok, scopes: [''] })).toThrow(/scopes/);
    // Plain http to a remote engine is refused like everywhere else.
    expect(() => auth.oauthUrl({ config: { endpoint: 'http://192.0.2.1/v1', project: 'p1' } }, 'google', ok)).toThrow(/https/);
    // A secret key in the client headers never ends up in a URL.
    const leaky = { ...c, headers: { 'X-Zarpa-Client-Key': `zk_${'s'.repeat(48)}` } };
    expect(() => auth.oauthUrl(leaky, 'google', ok)).toThrow(/secret key/);
  });
});

describe('auth.completeOAuth', () => {
  const state = 'kept-state-0123456789';
  const back = (q: Record<string, string>) => `https://app.example.com/auth/done?${new URLSearchParams(q)}`;

  test('exchanges userId and secret once the state matches', async () => {
    const createSession = vi.fn(async (p: { userId: string; secret: string }) => ({ $id: 's1', userId: p.userId }));
    const session = await auth.completeOAuth({ createSession }, back({ userId: 'u1', secret: SECRET, state }), { state });
    expect(createSession).toHaveBeenCalledWith({ userId: 'u1', secret: SECRET });
    expect(session).toEqual({ $id: 's1', userId: 'u1' });
    // `location.search`, URLSearchParams and `{account}` work too.
    await auth.completeOAuth({ account: { createSession } }, `?userId=u1&secret=${SECRET}&state=${state}`, { state });
    await auth.completeOAuth({ createSession }, new URLSearchParams({ userId: 'u1', secret: SECRET, state }), { state });
    expect(createSession).toHaveBeenCalledTimes(3);
  });

  test('a return with another state is never exchanged (login CSRF)', async () => {
    const createSession = vi.fn();
    for (const got of [{ state: 'someone-elses-state-01' }, {}, { state: '' }, { state: `${state}x` }] as Record<string, string>[]) {
      const err = await auth.completeOAuth({ createSession }, back({ userId: 'u1', secret: SECRET, ...got }), { state }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ZarpaError);
      expect(err).toMatchObject({ status: 401, type: 'oauth_state_mismatch' });
      expect(String((err as Error).message)).not.toContain(SECRET);
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  test('without the kept state it refuses to run', async () => {
    const createSession = vi.fn();
    await expect(auth.completeOAuth({ createSession }, back({ userId: 'u1', secret: SECRET, state }), { state: '' })).rejects.toBeInstanceOf(
      ZarpaConfigError,
    );
    await expect(auth.completeOAuth({ createSession }, back({ userId: 'u1', secret: SECRET, state }), undefined as never)).rejects.toBeInstanceOf(
      ZarpaConfigError,
    );
    expect(createSession).not.toHaveBeenCalled();
  });

  test('an engine refusal on the failure URL becomes a ZarpaError with its status and type', async () => {
    const createSession = vi.fn();
    const error = JSON.stringify({ message: 'This provider is disabled.', type: 'project_provider_disabled', code: 412 });
    const err = await auth.completeOAuth({ createSession }, back({ error, state }), { state }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 412, type: 'project_provider_disabled' });
    expect((err as Error).message).toContain('This provider is disabled.');
    await expect(auth.completeOAuth({ createSession }, back({ error: 'garbage', state }), { state })).rejects.toThrow(/refused/);
    expect(createSession).not.toHaveBeenCalled();
  });

  test('a malformed return makes no request and never echoes the secret', async () => {
    const createSession = vi.fn();
    for (const q of [{ state }, { userId: 'u1', state }, { userId: '../x', secret: SECRET, state }, { userId: 'u1', secret: `${SECRET}%`, state }] as Record<string, string>[]) {
      const err = await auth.completeOAuth({ createSession }, back(q), { state }).catch((e: unknown) => e);
      expect(err).toMatchObject({ type: 'oauth_return_invalid' });
      expect(String((err as Error).message)).not.toContain(SECRET);
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  test('a malformed return URL never puts the URL or the secret in the error', async () => {
    const createSession = vi.fn();
    const bad = `https://[x/auth/done?userId=u1&secret=${SECRET}&state=${state}`;
    const err = await auth.completeOAuth({ createSession }, bad, { state }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ZarpaError);
    expect(err).toMatchObject({ status: 400, type: 'oauth_return_invalid' });
    expect(err).not.toHaveProperty('input');
    expect((err as Error).cause).toBeUndefined();
    expect(JSON.stringify(err)).not.toContain(SECRET);
    expect(inspect(err)).not.toContain(SECRET);
    expect(createSession).not.toHaveBeenCalled();
  });

  test('the kept state has the same bounds as oauthUrl', async () => {
    const createSession = vi.fn();
    for (const kept of ['x', 'a'.repeat(15), 'has a space in it ok', 'y'.repeat(257)]) {
      const ret = back({ userId: 'u1', secret: SECRET, state: kept });
      await expect(auth.completeOAuth({ createSession }, ret, { state: kept })).rejects.toBeInstanceOf(ZarpaConfigError);
    }
    expect(createSession).not.toHaveBeenCalled();
  });

  test('checkOAuthState compares whole values', () => {
    expect(auth.checkOAuthState('abc', 'abc')).toBe(true);
    expect(auth.checkOAuthState('abc', 'abd')).toBe(false);
    expect(auth.checkOAuthState('abc', 'abcd')).toBe(false);
    expect(auth.checkOAuthState('', '')).toBe(false);
    expect(auth.checkOAuthState('abc', null)).toBe(false);
    expect(auth.checkOAuthState(undefined, 'abc')).toBe(false);
  });
});
