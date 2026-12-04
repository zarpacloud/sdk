// Apps with a server: the engine puts ZARPA_APP_IDENTITY in their
// environment; server-side clients send it as x-zarpa-app on their own,
// browser builds never read or send it.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  APP_IDENTITY_HEADER,
  appIdentity,
  createGuestClient,
  createServerClient,
  createSessionClient,
  readServerConfig,
  userFromJwt,
} from '../src/server.js';

const TOKEN = 'zap_eyJwIjoicDEiLCJkIjoiZDEiLCJlIjoyMDQyNn0.AbCdEf-_123';
const env = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.zarpa.run/v1',
  NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
  NEXT_PUBLIC_ZARPA_DATABASE: 'main',
  SERVER_API_KEY: 'zk_secret',
};

async function recorder(): Promise<{ endpoint: string; seen: IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ $id: 'u1', email: '', name: '', labels: [], total: 0, documents: [] }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise((r) => server.close(() => r())) };
}

afterEach(() => vi.unstubAllEnvs());

describe('appIdentity', () => {
  test('reads a well-formed ZARPA_APP_IDENTITY only', () => {
    expect(appIdentity({ ZARPA_APP_IDENTITY: TOKEN })).toBe(TOKEN);
    expect(appIdentity({ ZARPA_APP_IDENTITY: ` ${TOKEN} ` })).toBe(TOKEN);
    expect(appIdentity({})).toBeUndefined();
    expect(appIdentity({ ZARPA_APP_IDENTITY: 'zk_not_an_identity' })).toBeUndefined();
    expect(appIdentity({ ZARPA_APP_IDENTITY: 'zap_x.y\r\nx-appwrite-key: zk_1' })).toBeUndefined();
  });
});

describe('server-side clients send it on their own', () => {
  test('server and session clients', () => {
    vi.stubEnv('ZARPA_APP_IDENTITY', TOKEN);
    expect(createServerClient(readServerConfig(env)).client.headers[APP_IDENTITY_HEADER]).toBe(TOKEN);
    const pub = { endpoint: env.NEXT_PUBLIC_ZARPA_ENDPOINT, projectId: 'p1', databaseId: 'main' };
    expect(createSessionClient(pub, { session: 's' }).client.headers[APP_IDENTITY_HEADER]).toBe(TOKEN);
  });

  test('guest client and userFromJwt', async () => {
    vi.stubEnv('ZARPA_APP_IDENTITY', TOKEN);
    const rec = await recorder();
    try {
      const pub = { endpoint: rec.endpoint, projectId: 'p1', databaseId: 'main' };
      await createGuestClient(pub).databases.listDocuments({ databaseId: 'main', collectionId: 'posts' });
      await userFromJwt(pub, 'aaa.bbb.ccc');
      expect(rec.seen.map((h) => h[APP_IDENTITY_HEADER])).toEqual([TOKEN, TOKEN]);
      // Still a guest: no credential rides along.
      expect(rec.seen[0]?.['x-appwrite-key']).toBeUndefined();
    } finally {
      await rec.close();
    }
  });

  test('nothing is sent outside an app', async () => {
    vi.stubEnv('ZARPA_APP_IDENTITY', '');
    expect(createServerClient(readServerConfig(env)).client.headers[APP_IDENTITY_HEADER]).toBeUndefined();
    const rec = await recorder();
    try {
      await createGuestClient({ endpoint: rec.endpoint, projectId: 'p1', databaseId: 'main' }).databases.listDocuments({ databaseId: 'main', collectionId: 'posts' });
      expect(rec.seen[0]?.[APP_IDENTITY_HEADER]).toBeUndefined();
    } finally {
      await rec.close();
    }
  });
});

describe('browser builds never touch it', () => {
  test('the browser entry and its modules never name the variable', () => {
    const browserModules = ['index', 'config', 'client-key', 'auth', 'perm', 'files', 'collection', 'errors', 'rooms', 'search'];
    for (const m of browserModules) {
      expect(readFileSync(new URL(`../src/${m}.ts`, import.meta.url), 'utf8'), m).not.toContain('ZARPA_APP_IDENTITY');
    }
    // Browser bundles resolve "@zarpa/sdk/server" to the throwing stub.
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(pkg.exports['./server'].browser).toBe('./dist/server-browser.js');
  });
});
