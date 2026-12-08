// K1: the publishable key (`zpk_…`) on every guest and user request, from
// browsers and from servers (SSR), and secret keys refused wherever a
// browser could read them.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { Client as NodeClient } from 'node-appwrite';
import { describe, expect, test } from 'vitest';
import { applyClientKey, CLIENT_KEY_HEADER, createBrowserClient, readPublicConfig, ZarpaConfigError } from '../src/index.js';
import { createGuestClient, createServerClient, createSessionClient, readServerConfig, userFromJwt } from '../src/server.js';

const ZPK = `zpk_${'q7'.repeat(20)}`;
const ZK = `zk_${'S'.repeat(48)}`;
const env = (extra: Record<string, string> = {}) => ({
  NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.zarpa.test/v1',
  NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
  NEXT_PUBLIC_ZARPA_DATABASE: 'main',
  ...extra,
});

/** A loopback engine that answers every request with an empty user and records the headers. */
async function engine() {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const srv = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ $id: 'u1', email: 'a@b.c', name: 'A', labels: [], total: 0, documents: [] }));
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

describe('publishable key in the config', () => {
  test('client_key_header_set_and_secret_key_refused_in_browser_config', async () => {
    const cfg = readPublicConfig(env({ NEXT_PUBLIC_ZARPA_CLIENT_KEY: ` ${ZPK} ` }));
    expect(cfg.clientKey).toBe(ZPK);
    const { client } = createBrowserClient(cfg);
    expect(client.headers[CLIENT_KEY_HEADER]).toBe(ZPK);

    // On the wire: every request of the web client carries it.
    const e = await engine();
    try {
      const { account } = createBrowserClient({ ...cfg, endpoint: e.endpoint });
      await account.get();
      expect(e.seen[0]!.headers['x-zarpa-client-key']).toBe(ZPK);
      expect(e.seen[0]!.headers['x-appwrite-key']).toBeUndefined();
    } finally {
      await e.close();
    }

    // A secret where the publishable key belongs: refused, with the fix, never echoed.
    for (const secret of [ZK, `zfx_${'a'.repeat(40)}`, `zat_${'b'.repeat(40)}`]) {
      let err: unknown;
      try {
        readPublicConfig(env({ NEXT_PUBLIC_ZARPA_CLIENT_KEY: secret }));
      } catch (x) {
        err = x;
      }
      expect(err).toBeInstanceOf(ZarpaConfigError);
      expect((err as Error).message).toMatch(/secret key.*rotate/s);
      expect((err as Error).message).not.toContain(secret);
      expect(() => createBrowserClient({ ...cfg, clientKey: secret })).toThrow(/secret key/);
    }
    expect(() => readPublicConfig(env({ NEXT_PUBLIC_ZARPA_CLIENT_KEY: 'pk_live_123' }))).toThrow(/not a publishable key/);
    expect(() => createBrowserClient({ ...cfg, clientKey: 'zpk_' })).toThrow(/not a publishable key/);
    // Optional: a project without a key keeps today's config shape.
    expect(readPublicConfig(env())).toEqual({ endpoint: 'https://api.zarpa.test/v1', projectId: 'p1', databaseId: 'main' });
    expect(readPublicConfig(env({ NEXT_PUBLIC_ZARPA_CLIENT_KEY: '  ' })).clientKey).toBeUndefined();
  });

  test('applyClientKey sets the header on any Appwrite client and refuses a secret', () => {
    const node = applyClientKey(new NodeClient(), ZPK);
    expect(node.headers['X-Zarpa-Client-Key']).toBe(ZPK);
    const same = applyClientKey(new NodeClient(), { clientKey: undefined });
    expect(same.headers['X-Zarpa-Client-Key']).toBeUndefined();
    expect(() => applyClientKey(new NodeClient(), ZK)).toThrow(/secret key/);
  });

  test('the server config refuses a publishable key as SERVER_API_KEY and keeps the public one', () => {
    expect(() => readServerConfig(env({ SERVER_API_KEY: ZPK }))).toThrow(/publishable key/);
    const cfg = readServerConfig(env({ SERVER_API_KEY: ZK, NEXT_PUBLIC_ZARPA_CLIENT_KEY: ZPK }));
    expect(cfg.clientKey).toBe(ZPK);
    expect(JSON.parse(JSON.stringify(cfg))).toEqual({ endpoint: 'https://api.zarpa.test/v1', projectId: 'p1', databaseId: 'main', clientKey: ZPK });
    expect({ ...cfg }).not.toHaveProperty('apiKey');
    expect(inspect(cfg)).not.toContain(ZK);
  });
});

describe('server-side guest and user requests send the publishable key (requireClientKey)', () => {
  test('guest client, userFromJwt and the session client send it; the key client does not', async () => {
    const e = await engine();
    try {
      const pub = { endpoint: e.endpoint, projectId: 'p1', databaseId: 'main', clientKey: ZPK };
      await createGuestClient(pub).databases.listDocuments({ databaseId: 'main', collectionId: 'posts' });
      await userFromJwt(pub, 'aaa.bbb.ccc');
      await createSessionClient(pub, { session: 'sess-secret' }).account.get();
      await createSessionClient(pub, { jwt: 'aaa.bbb.ccc' }).account.get();
      const keyed = readServerConfig({
        NEXT_PUBLIC_ZARPA_ENDPOINT: e.endpoint,
        NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
        NEXT_PUBLIC_ZARPA_DATABASE: 'main',
        NEXT_PUBLIC_ZARPA_CLIENT_KEY: ZPK,
        SERVER_API_KEY: ZK,
      });
      await createServerClient(keyed).users.list();

      const [guest, jwt, session, sessionJwt, key] = e.seen.map((s) => s.headers);
      for (const h of [guest, jwt, session, sessionJwt]) {
        expect(h!['x-zarpa-client-key']).toBe(ZPK);
        expect(h!['x-appwrite-key']).toBeUndefined();
      }
      expect(session!['x-appwrite-session']).toBe('sess-secret');
      expect(sessionJwt!['x-appwrite-jwt']).toBe('aaa.bbb.ccc');
      // Secret-key requests are exempt; sending the key would spend the app's per-key rate.
      expect(key!['x-appwrite-key']).toBe(ZK);
      expect(key!['x-zarpa-client-key']).toBeUndefined();
    } finally {
      await e.close();
    }
  });

  test('createSessionClient refuses a key config and an empty credential', () => {
    const keyed = readServerConfig(env({ SERVER_API_KEY: ZK }));
    expect(() => createSessionClient(keyed, { session: 's' })).toThrow(/apiKey/);
    const pub = readPublicConfig(env());
    expect(() => createSessionClient(pub, { session: '' })).toThrow(/session/);
    expect(() => createSessionClient({ ...pub, clientKey: ZK }, { session: 's' })).toThrow(/secret key/);
    expect(() => createGuestClient({ ...pub, clientKey: ZK })).toThrow(/secret key/);
    expect(Object.isFrozen(createSessionClient(pub, { jwt: 'a.b.c' }))).toBe(true);
  });
});
