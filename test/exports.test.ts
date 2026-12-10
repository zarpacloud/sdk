// The Zarpa-named surface over the bundled SDKs: each entry exposes the
// clients and helpers under Zarpa names, keeps AppwriteException as a
// deprecated alias, and the clients still send the headers the engine reads.
import { describe, expect, test, vi } from 'vitest';
import * as web from '../src/index.js';
import * as server from '../src/server.js';

const SHARED = ['Client', 'Account', 'Databases', 'Storage', 'Teams', 'Functions', 'ID', 'Query', 'Permission', 'Role', 'ZarpaException'] as const;

describe('Zarpa-named exports', () => {
  test.each([
    ['@zarpa/sdk', web as Record<string, unknown>],
    ['@zarpa/sdk/server', server as Record<string, unknown>],
  ])('%s exposes the clients and helpers', (_name, mod) => {
    for (const name of SHARED) expect(typeof mod[name], name).toBe('function');
    expect(mod.AppwriteException).toBe(mod.ZarpaException);
  });

  test('Users, Messaging, Tokens and InputFile are server-only', () => {
    for (const name of ['Users', 'Messaging', 'Tokens', 'InputFile'] as const) {
      expect(typeof server[name], name).toBe('function');
      expect(name in web, name).toBe(false);
    }
    // The class and the existing helper live side by side.
    expect(typeof server.messaging).toBe('function');
  });

  test('ZarpaException carries the engine code and type', () => {
    const e = new web.ZarpaException('nope', 404, 'document_not_found');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe(404);
    expect(e.type).toBe('document_not_found');
  });

  test('clients send the X-Appwrite-* headers the engine accepts', async () => {
    const fetch = vi.fn(async () => new Response('{"$id":"u1"}', { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const { account } = web.createBrowserClient({ endpoint: 'https://api.example.com/v1', projectId: 'p1', databaseId: 'main' });
    await account.get();
    const headers = new Headers((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
    expect(headers.get('X-Appwrite-Project')).toBe('p1');
    expect(headers.get('X-Appwrite-Response-Format')).toBeTruthy();

    const s = server.createServerClient(
      server.readServerConfig({
        NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.example.com/v1',
        NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
        NEXT_PUBLIC_ZARPA_DATABASE: 'main',
        SERVER_API_KEY: 'standard_x',
      }),
    );
    expect(s.client.headers['X-Appwrite-Key']).toBe('standard_x');
    expect((s.client as unknown as { config: { project: string } }).config.project).toBe('p1');
  });

  test('Query and ID build the strings the engine expects', () => {
    expect(JSON.parse(web.Query.equal('title', 'x'))).toMatchObject({ method: 'equal', attribute: 'title', values: ['x'] });
    expect(web.ID.unique()).toMatch(/^[a-z0-9]{20}$/i);
    expect(server.ID.custom('abc')).toBe('abc');
  });
});
