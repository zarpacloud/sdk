// Account deletion and export for an app's own users (browser entry), and
// the key-only privacy administration (server entry), against a loopback
// stand-in for the engine.
import { Client } from 'appwrite';
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { createBrowserClient, fixOf, privacy, ReauthRequiredError, ZarpaConfigError, ZarpaError } from '../src/index.js';
import * as server from '../src/server.js';
import { createServerClient, createSessionClient, privacyAdmin, readServerConfig } from '../src/server.js';
import { engine, refusal } from './mock-engine.js';

const pub = (endpoint: string) => ({ endpoint, projectId: 'p1', databaseId: 'main' });
const serverCfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

const reauthFix = { id: 'reauth_required', kind: 'relogin', summary: 'Sign in again, then retry.' };

describe('privacy (browser)', () => {
  test('deleteAccount_sends_the_password_once_and_resolves_on_204', async () => {
    const e = await engine((s) => (s.method === 'DELETE' && s.url === '/v1/account' ? [204, null] : undefined));
    try {
      const { client } = createSessionClient(pub(e.endpoint), { session: 'sess' });
      await expect(privacy.deleteAccount(client, { password: 'hunter2!' })).resolves.toBeUndefined();
      expect(e.seen).toHaveLength(1);
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ password: 'hunter2!' });
      expect(e.seen[0]!.headers['x-appwrite-key']).toBeUndefined();
      await privacy.deleteAccount({ client });
      expect(JSON.parse(e.seen[1]!.body)).toEqual({});
    } finally {
      await e.close();
    }
  });

  test('deleteAccount_maps_reauth_error', async () => {
    const e = await engine(() => refusal(401, 'user_reauth_required', 'Confirm your password to continue.', reauthFix));
    try {
      const { client } = createSessionClient(pub(e.endpoint), { session: 'sess' });
      const err = await privacy.deleteAccount(client, { password: 'wrong-pass' }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(ReauthRequiredError);
      expect(err).toBeInstanceOf(ZarpaError);
      expect((err as ReauthRequiredError).status).toBe(401);
      expect((err as ReauthRequiredError).type).toBe('user_reauth_required');
      expect(fixOf(err)?.id).toBe('reauth_required');
      // The password is never kept in what the app could log.
      expect(JSON.stringify({ m: (err as Error).message, s: (err as Error).stack })).not.toContain('wrong-pass');
    } finally {
      await e.close();
    }
  });

  test('deleteAccount_keeps_other_refusals_as_they_are', async () => {
    const e = await engine(() => refusal(403, 'general_access_forbidden', 'This project does not let users delete their own account.'));
    try {
      const { client } = createSessionClient(pub(e.endpoint), { session: 'sess' });
      const err = await privacy.deleteAccount(client).catch((x: unknown) => x);
      expect(err).not.toBeInstanceOf(ReauthRequiredError);
      expect((err as ZarpaError).status).toBe(403);
      expect((err as ZarpaError).message).toContain('does not let users delete');
    } finally {
      await e.close();
    }
  });

  test('deleteAccount_refuses_a_bad_password_before_calling', async () => {
    const e = await engine();
    try {
      const { client } = createSessionClient(pub(e.endpoint), { session: 'sess' });
      await expect(privacy.deleteAccount(client, { password: '' })).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen).toHaveLength(0);
    } finally {
      await e.close();
    }
  });

  test('exportData_walks_pages', async () => {
    const pages: Record<string, unknown> = {
      '': { exportedAt: 't', user: { $id: 'u1', email: 'a@b.co' }, sessions: [{ $id: 's1' }], identities: [], memberships: [], documents: [{ databaseId: 'main', collectionId: 'notes', data: { n: 1 } }], files: [], nextCursor: 'c2' },
      c2: { exportedAt: 't', user: {}, sessions: [], identities: [], memberships: [], documents: [{ databaseId: 'main', collectionId: 'notes', data: { n: 2 } }], files: [{ bucketId: 'b', $id: 'f1', name: 'x.png', sizeOriginal: 3, download: '/v1/storage/buckets/b/files/f1/download' }], nextCursor: 'c3' },
      c3: { exportedAt: 't', user: {}, sessions: [], identities: [], memberships: [], documents: [{ databaseId: 'main', collectionId: 'notes', data: { n: 3 } }], files: [], nextCursor: null },
    };
    const e = await engine((s) => {
      const u = new URL(s.url, 'http://x');
      return u.pathname === '/v1/account/export' ? [200, pages[u.searchParams.get('cursor') ?? '']] : undefined;
    });
    try {
      const { client } = createBrowserClient(pub(e.endpoint));
      const out = await privacy.exportData(client);
      expect(out.user.$id).toBe('u1');
      expect(out.sessions).toHaveLength(1);
      expect(out.documents.map((d) => d.data.n)).toEqual([1, 2, 3]);
      expect(out.files.map((f) => f.$id)).toEqual(['f1']);
      expect(out.nextCursor).toBeNull();
      expect(e.seen.map((s) => s.url)).toEqual(['/v1/account/export', '/v1/account/export?cursor=c2', '/v1/account/export?cursor=c3']);
      const one = await privacy.exportPage(client, 'c2');
      expect(one.nextCursor).toBe('c3');
    } finally {
      await e.close();
    }
  });

  test('exportData_stops_on_a_repeated_cursor', async () => {
    const e = await engine(() => [200, { exportedAt: 't', user: {}, documents: [], files: [], nextCursor: 'same' }]);
    try {
      const { client } = createBrowserClient(pub(e.endpoint));
      await expect(privacy.exportData(client)).rejects.toThrow('did not end');
      expect(e.seen.length).toBeLessThanOrEqual(3);
    } finally {
      await e.close();
    }
  });

  test('exportData_maps_reauth_error', async () => {
    const e = await engine(() => refusal(401, 'user_reauth_required', 'Sign in again to download your data.', reauthFix));
    try {
      const { client } = createBrowserClient(pub(e.endpoint));
      await expect(privacy.exportData(client)).rejects.toBeInstanceOf(ReauthRequiredError);
    } finally {
      await e.close();
    }
  });

  test('restoreAccount_posts_credentials_without_a_session_and_reports_refusals', async () => {
    let n = 0;
    const e = await engine(() => (n++ === 0 ? [204, null] : refusal(401, 'user_invalid_credentials', 'Invalid credentials.')));
    try {
      await privacy.restoreAccount(pub(e.endpoint), { email: 'ana@example.com', password: 'secret-pw' });
      const s = e.seen[0]!;
      expect(s.method).toBe('POST');
      expect(s.url).toBe('/v1/zarpa/account/restore');
      expect(s.headers['x-appwrite-project']).toBe('p1');
      expect(s.headers['x-appwrite-key']).toBeUndefined();
      expect(JSON.parse(s.body)).toEqual({ email: 'ana@example.com', password: 'secret-pw' });
      const err = await privacy.restoreAccount(pub(e.endpoint), { email: 'ana@example.com', password: 'secret-pw' }).catch((x: unknown) => x);
      expect((err as ZarpaError).status).toBe(401);
      expect((err as ZarpaError).type).toBe('user_invalid_credentials');
      expect(String((err as Error).message)).not.toContain('secret-pw');
    } finally {
      await e.close();
    }
  });

  test('restoreAccount_refuses_a_server_config', async () => {
    await expect(privacy.restoreAccount(serverCfg('https://api.example.com/v1') as never, { email: 'a@b.co', password: 'x' })).rejects.toBeInstanceOf(ZarpaConfigError);
  });

  test('isDeletionPending_reads_the_sign_in_error', () => {
    expect(privacy.isDeletionPending({ type: 'user_deletion_pending' })).toBe(true);
    expect(privacy.isDeletionPending(new ZarpaError('x', { cause: { type: 'user_deletion_pending' } }))).toBe(true);
    expect(privacy.isDeletionPending({ type: 'user_blocked' })).toBe(false);
    expect(privacy.isDeletionPending(null)).toBe(false);
  });

  test('works_with_a_plain_appwrite_client', async () => {
    const e = await engine(() => [204, null]);
    try {
      const c = new Client().setEndpoint(e.endpoint).setProject('p1');
      await privacy.deleteAccount(c);
      expect(e.seen[0]!.url).toBe('/v1/account');
    } finally {
      await e.close();
    }
  });
});

describe('privacyAdmin (server)', () => {
  test('privacy_admin_calls_the_key_routes', async () => {
    const e = await engine((s) => {
      const u = new URL(s.url, 'http://x');
      switch (u.pathname) {
        case '/v1/zarpa/users/pending-deletion':
          return [200, { total: 1, users: [{ $id: 'u1', deletionRequestedAt: 'a', deleteAfter: 'b' }] }];
        case '/v1/zarpa/users/u1/restore':
          return [204, null];
        case '/v1/zarpa/users/erasures':
          return [200, { total: 1, erasures: [{ $id: 'e1', userHash: 'ab', origin: 'self', requestedAt: null, erasedAt: 'z', summary: {} }] }];
        case '/v1/zarpa/users/erasures/verify':
          return [200, { userHash: 'ab', erased: true, erasedAt: 'z' }];
        case '/v1/zarpa/users/u1/export':
          return [200, { exportedAt: 't', user: { $id: 'u1' }, documents: [{ databaseId: 'main', collectionId: 'c', data: {} }], files: [], nextCursor: u.searchParams.get('cursor') ? null : 'k' }];
        default:
          return [404, {}];
      }
    });
    try {
      const p = privacyAdmin(createServerClient(serverCfg(e.endpoint)));
      expect((await p.pending({ limit: 10 })).users[0]!.$id).toBe('u1');
      await p.restoreUser('u1');
      expect((await p.erasures()).erasures[0]!.origin).toBe('self');
      expect(await p.verifyErasure('u1')).toEqual({ userHash: 'ab', erased: true, erasedAt: 'z' });
      expect((await p.exportUser('u1')).documents).toHaveLength(2);
      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /v1/zarpa/users/pending-deletion?limit=10',
        'POST /v1/zarpa/users/u1/restore',
        'GET /v1/zarpa/users/erasures',
        'GET /v1/zarpa/users/erasures/verify?userId=u1',
        'GET /v1/zarpa/users/u1/export',
        'GET /v1/zarpa/users/u1/export?cursor=k',
      ]);
      expect(e.seen.every((s) => s.headers['x-appwrite-key'] === 'zk_secret')).toBe(true);
    } finally {
      await e.close();
    }
  });

  test('privacy_admin_rejections_keep_status_and_type', async () => {
    const e = await engine((s) =>
      s.method === 'POST' ? refusal(401, 'general_unauthorized_scope', 'The key lacks users.write.') : refusal(403, 'general_unauthorized_scope', 'The key lacks users.read.'),
    );
    try {
      const p = privacyAdmin(createServerClient(serverCfg(e.endpoint)));
      for (const call of [() => p.pending(), () => p.erasures(), () => p.verifyErasure('u1'), () => p.exportUser('u1')]) {
        const err = await call().catch((x: unknown) => x);
        expect((err as ZarpaError).status).toBe(403);
        expect((err as ZarpaError).message).toContain('users.read');
      }
      const err = await p.restoreUser('u1').catch((x: unknown) => x);
      expect((err as ZarpaError).status).toBe(401);
      expect((err as ZarpaError).type).toBe('general_unauthorized_scope');
    } finally {
      await e.close();
    }
  });

  test('exportUserPage_checks_the_cursor_before_calling', async () => {
    const e = await engine();
    try {
      const p = privacyAdmin(createServerClient(serverCfg(e.endpoint)));
      await expect(p.exportUserPage('u1', '')).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(p.exportUserPage('u1', 'x'.repeat(513))).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen).toHaveLength(0);
    } finally {
      await e.close();
    }
  });

  test('privacy_admin_is_server_only', () => {
    expect('privacyAdmin' in browser).toBe(false);
    expect(Object.keys(browser.privacy)).not.toContain('restoreUser');
    expect(typeof server.privacyAdmin).toBe('function');
  });
});
