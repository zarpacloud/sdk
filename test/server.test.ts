import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format, inspect } from 'node:util';
import { Databases, Storage, Teams } from 'node-appwrite';
import { describe, expect, test, vi } from 'vitest';
import { ZarpaConfigError, ZarpaError, type ZarpaPublicConfig } from '../src/index.js';
import { createGuestClient, createServerClient, readServerConfig, userFromJwt } from '../src/server.js';

const full = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.zarpa.run/v1',
  NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
  NEXT_PUBLIC_ZARPA_DATABASE: 'main',
  ZARPA_API_KEY: 'zk_secret',
};
const cfg = readServerConfig(full);
const pub: ZarpaPublicConfig = { endpoint: 'https://api.zarpa.run/v1', projectId: 'p1', databaseId: 'main' };

describe('readServerConfig', () => {
  test('reads the key next to the public config', () => {
    expect(cfg.apiKey).toBe('zk_secret');
    expect(cfg.endpoint).toBe(pub.endpoint);
    expect(cfg.projectId).toBe(pub.projectId);
    expect(cfg.databaseId).toBe(pub.databaseId);
  });

  test('refuses a public api key', () =>
    expect(() => readServerConfig({ ...full, NEXT_PUBLIC_ZARPA_API_KEY: 'zk_x' })).toThrow('NEXT_PUBLIC_ZARPA_API_KEY'));

  test('refuses a public api key even when empty', () =>
    expect(() => readServerConfig({ ...full, NEXT_PUBLIC_ZARPA_API_KEY: '' })).toThrow(ZarpaConfigError));

  test('requires ZARPA_API_KEY', () => {
    expect(() => readServerConfig({ ...full, ZARPA_API_KEY: undefined })).toThrow('ZARPA_API_KEY');
    expect(() => readServerConfig({ ...full, ZARPA_API_KEY: ' ' })).toThrow('ZARPA_API_KEY');
  });

  test('never echoes the key in errors', () => {
    expect(() => readServerConfig({ ...full, NEXT_PUBLIC_ZARPA_API_KEY: 'zk_leaky' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('zk_leaky') }),
    );
  });
});

// The config object must not carry the key anywhere it could be copied,
// serialized or printed: logs, Sentry and React props to client components.
describe('server config does not reveal the key', () => {
  const leaks = (out: unknown) => expect(String(out)).not.toContain('zk_secret');

  test('JSON.stringify', () => {
    leaks(JSON.stringify(cfg));
    expect(JSON.parse(JSON.stringify(cfg))).toEqual(pub);
    leaks(JSON.stringify({ nested: { cfg } }));
  });

  test('spread and Object.assign keep only public fields', () => {
    expect({ ...cfg }).toEqual(pub);
    expect(Object.assign({}, cfg)).toEqual(pub);
    expect(Object.keys(cfg)).toEqual(['endpoint', 'projectId', 'databaseId']);
    expect(Object.getOwnPropertyNames(cfg)).not.toContain('apiKey');
    expect(Reflect.ownKeys(cfg)).not.toContain('apiKey');
  });

  test('structuredClone (what crosses worker and RSC-like boundaries)', () => {
    const clone = structuredClone(cfg) as unknown as Record<string, unknown>;
    expect(clone.apiKey).toBeUndefined();
    leaks(JSON.stringify(clone));
  });

  test('console.log and util.inspect, even with hidden fields and getters', () => {
    leaks(format('%o', cfg));
    leaks(format('%O %j %s', cfg, cfg, cfg));
    leaks(inspect(cfg, { showHidden: true, getters: true, depth: 10 }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    console.log(cfg);
    leaks(format(...(log.mock.calls[0] as [unknown])));
  });

  test('React props: the config is a class instance, not a plain object', () => {
    // Flight warns in development about props that are not plain objects; in
    // every mode it serializes through toJSON, which holds only public fields.
    expect(Object.getPrototypeOf(cfg)).not.toBe(Object.prototype);
    expect(Object.getPrototypeOf(cfg)).not.toBeNull();
  });

  test('the object is frozen', () => {
    expect(Object.isFrozen(cfg)).toBe(true);
  });

  test('a spread copy cannot build a server client', () => {
    expect(() => createServerClient({ ...cfg } as never)).toThrow(/readServerConfig/);
  });
});

describe('createServerClient', () => {
  test('refuses to run in a browser', () => {
    vi.stubGlobal('window', {});
    expect(() => createServerClient(cfg)).toThrow(ZarpaConfigError);
  });

  test('builds node-appwrite services with the key', () => {
    const { client, databases, users, storage } = createServerClient(cfg);
    expect(client.config.endpoint).toBe('https://api.zarpa.run/v1');
    expect(client.config.project).toBe('p1');
    expect(client.config.key).toBe('zk_secret');
    expect(databases).toBeDefined();
    expect(users).toBeDefined();
    expect(storage).toBeDefined();
  });

  test('refuses a config without a key', () => {
    expect(() => createServerClient({ ...pub, apiKey: '' })).toThrow(ZarpaConfigError);
  });

  test('re-checks the endpoint of a hand-built config', () => {
    expect(() => createServerClient({ ...pub, endpoint: 'http://192.0.2.5/v1', apiKey: 'zk_x' })).toThrow(/https/);
    expect(createServerClient({ ...pub, endpoint: 'http://localhost:8790', apiKey: 'zk_x' }).client.config.endpoint).toBe(
      'http://localhost:8790/v1',
    );
  });
});

describe('createServerClient teams', () => {
  test('server client exposes teams', () => {
    expect(createServerClient(cfg).teams).toBeInstanceOf(Teams);
  });
});

/** A loopback server that records request headers and answers an empty list. */
async function recorder(): Promise<{ endpoint: string; seen: IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total: 0, documents: [] }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe('createGuestClient', () => {
  test('createGuestClient sends no key and refuses a server config', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      expect(guest.databases).toBeInstanceOf(Databases);
      expect(guest.storage).toBeInstanceOf(Storage);
      await guest.databases.listDocuments('main', 'posts');
      expect(rec.seen).toHaveLength(1);
      const headers = rec.seen[0]!;
      expect(headers['x-appwrite-project']).toBe('p1');
      for (const name of ['x-appwrite-key', 'x-appwrite-session', 'x-appwrite-jwt', 'cookie']) {
        expect(headers[name], name).toBeUndefined();
      }
    } finally {
      await rec.close();
    }
    // The object readServerConfig returns, or any hand-built config with a key.
    expect(() => createGuestClient(cfg)).toThrow(ZarpaConfigError);
    expect(() => createGuestClient({ ...pub, apiKey: '' } as never)).toThrow(ZarpaConfigError);
    expect(() => createGuestClient(cfg)).toThrow(expect.objectContaining({ message: expect.not.stringContaining('zk_secret') }));
  });

  test('exposes only the services a visitor may use', () => {
    const guest = createGuestClient(pub) as unknown as Record<string, unknown>;
    expect(Object.keys(guest).sort()).toEqual(['client', 'databases', 'storage']);
    expect(Object.isFrozen(guest)).toBe(true);
  });

  test('re-checks the endpoint of a hand-built config', () => {
    expect(() => createGuestClient({ ...pub, endpoint: 'http://192.0.2.5/v1' })).toThrow(/https/);
  });

  test('a guest client can never be given a credential', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      const c = guest.client as unknown as Record<string, (...a: string[]) => unknown>;
      for (const setter of ['setKey', 'setJWT', 'setSession', 'setBearer']) {
        expect(() => c[setter]!('zk_secret'), setter).toThrow(ZarpaConfigError);
        expect(() => {
          c[setter] = () => guest.client;
        }, `reassign ${setter}`).toThrow(TypeError);
      }
      for (const header of ['X-Appwrite-Key', 'x-appwrite-jwt', 'X-Appwrite-Session', 'Authorization', 'Cookie', 'X-Appwrite-Impersonate-User-Id']) {
        expect(() => guest.client.addHeader(header, 'x'), header).toThrow(ZarpaConfigError);
      }
      guest.client.addHeader('X-Trace', 't1').setLocale('es');
      await guest.databases.listDocuments('main', 'posts');
      const sent = rec.seen[0]!;
      expect(sent['x-trace']).toBe('t1');
      for (const name of ['x-appwrite-key', 'x-appwrite-jwt', 'x-appwrite-session', 'authorization', 'cookie']) {
        expect(sent[name], name).toBeUndefined();
      }
    } finally {
      await rec.close();
    }
  });
});

test('the server client result is frozen', () => {
  expect(Object.isFrozen(createServerClient(cfg))).toBe(true);
});

describe('userFromJwt', () => {
  function mockFetch(status: number, body: unknown) {
    const fn = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  test('returns null on 401', async () => {
    mockFetch(401, { message: 'Invalid token', code: 401, type: 'user_jwt_invalid' });
    await expect(userFromJwt(pub, 'eyJ.bad.jwt')).resolves.toBeNull();
  });

  test('returns the user and sends the JWT to the account route', async () => {
    const fn = mockFetch(200, { $id: 'u1', email: 'ana@example.com', name: 'Ana', prefs: {} });
    await expect(userFromJwt(pub, 'eyJ.good.jwt')).resolves.toEqual({ id: 'u1', email: 'ana@example.com', name: 'Ana', labels: [] });
    const [url, init] = fn.mock.calls[0]!;
    expect(String(url)).toBe('https://api.zarpa.run/v1/account');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-appwrite-project')).toBe('p1');
    expect(headers.get('x-appwrite-jwt')).toBe('eyJ.good.jwt');
    expect(headers.has('x-appwrite-key')).toBe(false);
  });

  test('returns the engine labels (only well-formed strings)', async () => {
    mockFetch(200, { $id: 'u1', email: 'a@example.com', name: 'A', labels: ['admin', 'vip', 7, '', 'bad label', 'x'.repeat(37), null] });
    await expect(userFromJwt(pub, 'eyJ.good.jwt')).resolves.toMatchObject({ labels: ['admin', 'vip'] });
    mockFetch(200, { $id: 'u1', labels: 'admin' });
    await expect(userFromJwt(pub, 'eyJ.good.jwt')).resolves.toMatchObject({ labels: [] });
  });

  test('never sends the server key, even when given the server config', async () => {
    const fn = mockFetch(200, { $id: 'u1', email: '', name: '' });
    await userFromJwt(cfg, 'eyJ.good.jwt');
    const headers = new Headers(fn.mock.calls[0]![1]?.headers);
    expect(headers.has('x-appwrite-key')).toBe(false);
  });

  test('returns null for an empty token without calling the engine', async () => {
    const fn = mockFetch(200, {});
    await expect(userFromJwt(pub, '')).resolves.toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  test('returns null for a malformed token without calling the engine', async () => {
    const fn = mockFetch(200, { $id: 'u1' });
    for (const bad of ['eyJsecret\nX.a.b', 'eyJ.a.b\n', 'not-a-jwt', 'a.b', 'a.b.c.d', 'eyJ.ä.b', `eyJ.${'a'.repeat(5000)}.b`]) {
      await expect(userFromJwt(pub, bad)).resolves.toBeNull();
    }
    await expect(userFromJwt(pub, undefined as unknown as string)).resolves.toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  test('errors never echo the token', async () => {
    expect.assertions(2);
    mockFetch(500, { message: 'boom eyJ.secret.tok', code: 500, type: 'general_unknown' });
    try {
      await userFromJwt(pub, 'eyJ.secret.tok');
    } catch (e) {
      expect((e as Error).message).not.toContain('eyJ.secret.tok');
      expect(inspect(e)).not.toContain('eyJ.secret.tok');
    }
  });

  test('re-checks the endpoint of a hand-built config', async () => {
    const fn = mockFetch(200, { $id: 'u1' });
    await expect(userFromJwt({ ...pub, endpoint: 'http://192.0.2.5/v1' }, 'eyJ.a.b')).rejects.toThrow(/https/);
    expect(fn).not.toHaveBeenCalled();
  });

  test('cancels the body of a 401 response', async () => {
    const cancel = vi.fn(async () => {});
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 401, ok: false, body: { cancel } })));
    await expect(userFromJwt(pub, 'eyJ.a.b')).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  test('rethrows other statuses', async () => {
    mockFetch(500, { message: 'boom', code: 500, type: 'general_unknown' });
    await expect(userFromJwt(pub, 'eyJ.x.y')).rejects.toMatchObject({ status: 500, type: 'general_unknown' });
    mockFetch(429, { message: 'slow down', code: 429, type: 'general_rate_limit_exceeded' });
    await expect(userFromJwt(pub, 'eyJ.x.y')).rejects.toBeInstanceOf(ZarpaError);
  });

  test('rethrows network errors', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    await expect(userFromJwt(pub, 'eyJ.x.y')).rejects.toThrow('fetch failed');
  });

  test('rejects a 200 that is not a user', async () => {
    mockFetch(200, { hello: 'world' });
    await expect(userFromJwt(pub, 'eyJ.x.y')).rejects.toBeInstanceOf(ZarpaError);
  });
});

// The server key must never reach a browser bundle. These tests pin the
// structure that guarantees it: the browser entry cannot reach server code,
// and bundlers that build for the browser resolve "./server" to a guard.
describe('browser boundary', () => {
  const read = (f: string) => readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');

  function importsOf(file: string): string[] {
    return [...read(file).matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm)].map(
      (m) => (m[1] ?? m[2])!,
    );
  }

  test('the browser entry never reaches server code or node-appwrite', () => {
    const seen = new Set<string>();
    const queue = ['index.ts'];
    while (queue.length) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const spec of importsOf(f)) {
        expect(spec, `${f} imports ${spec}`).not.toMatch(/node-appwrite|server|node:/);
        if (spec.startsWith('./')) queue.push(spec.slice(2).replace(/\.js$/, '.ts'));
      }
    }
    expect(seen).toContain('collection.ts');
    expect([...seen].some((f) => f.startsWith('server'))).toBe(false);
  });

  test('package exports send browser builds of ./server to the guard', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const server = pkg.exports['./server'];
    const keys = Object.keys(server);
    expect(server.browser).toBe('./dist/server-browser.js');
    expect(server.default).toBe('./dist/server.js');
    // "browser" must win over "default"; conditions are matched in key order.
    expect(keys.indexOf('browser')).toBeLessThan(keys.indexOf('default'));
    expect(pkg.exports['.'].browser).toBeUndefined();
    // Tree shaking must never drop the guard's server-only import.
    expect(pkg.sideEffects).toContain('./dist/server-browser.js');
  });

  test('the guard fails on import', async () => {
    await expect(import('../src/server-browser.js')).rejects.toThrow();
  });
});
