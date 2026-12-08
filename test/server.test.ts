import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format, inspect } from 'node:util';
import { Teams } from 'node-appwrite';
import { describe, expect, test, vi } from 'vitest';
import { collection, ZarpaConfigError, ZarpaError, type ZarpaPublicConfig } from '../src/index.js';
import { createGuestClient, createServerClient, guestHeaders, readServerConfig, userFromJwt } from '../src/server.js';

const full = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: 'https://api.zarpa.run/v1',
  NEXT_PUBLIC_ZARPA_PROJECT: 'p1',
  NEXT_PUBLIC_ZARPA_DATABASE: 'main',
  SERVER_API_KEY: 'zk_secret',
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

  test('requires SERVER_API_KEY', () => {
    expect(() => readServerConfig({ ...full, SERVER_API_KEY: undefined })).toThrow('SERVER_API_KEY');
    expect(() => readServerConfig({ ...full, SERVER_API_KEY: ' ' })).toThrow('SERVER_API_KEY');
  });

  test('reads the deprecated ZARPA_API_KEY when SERVER_API_KEY is absent or blank', () => {
    const { SERVER_API_KEY: _, ...legacy } = full;
    expect(readServerConfig({ ...legacy, ZARPA_API_KEY: 'zk_old' }).apiKey).toBe('zk_old');
    expect(readServerConfig({ ...legacy, SERVER_API_KEY: ' ', ZARPA_API_KEY: 'zk_old' }).apiKey).toBe('zk_old');
  });

  test('SERVER_API_KEY wins over ZARPA_API_KEY', () =>
    expect(readServerConfig({ ...full, ZARPA_API_KEY: 'zk_old' }).apiKey).toBe('zk_secret'));

  test('names the variable that holds a publishable key', () => {
    expect(() => readServerConfig({ ...full, SERVER_API_KEY: 'zpk_x' })).toThrow(/SERVER_API_KEY holds a publishable key/);
    const { SERVER_API_KEY: _, ...legacy } = full;
    expect(() => readServerConfig({ ...legacy, ZARPA_API_KEY: 'zpk_x' })).toThrow(/ZARPA_API_KEY holds a publishable key/);
  });

  test('refuses NEXT_PUBLIC_SERVER_API_KEY', () =>
    expect(() => readServerConfig({ ...full, NEXT_PUBLIC_SERVER_API_KEY: 'zk_x' })).toThrow('NEXT_PUBLIC_SERVER_API_KEY'));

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

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
}

/**
 * A loopback engine stand-in that records every request. Documents and file
 * routes answer like the engine; `/missing` answers 404 and `/moved` a redirect.
 */
async function recorder(): Promise<{ endpoint: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    const url = req.url ?? '';
    if (url.includes('/missing')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Collection not found', code: 404, type: 'collection_not_found' }));
    } else if (url.includes('/moved')) {
      res.writeHead(302, { location: 'http://192.0.2.5/steal' });
      res.end();
    } else if (url.endsWith('/view') || url.endsWith('/download')) {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([1, 2, 3]));
    } else if (url.includes('/files/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ $id: 'f1', name: 'a.png' }));
    } else if (/\/documents\/[^/?]+/.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ $id: 'd1', title: 'Hi' }));
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ total: 0, documents: [] }));
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

// Every header that would make a request act as someone (P2-C13).
const CREDENTIAL_HEADERS = [
  'x-appwrite-key',
  'x-appwrite-jwt',
  'x-appwrite-session',
  'x-appwrite-impersonate-user-id',
  'x-appwrite-impersonate-user-email',
  'x-appwrite-impersonate-user-phone',
  'x-fallback-cookies',
  'cookie',
  'authorization',
];

function noCredentials(h: IncomingHttpHeaders) {
  for (const name of CREDENTIAL_HEADERS) expect(h[name], name).toBeUndefined();
  const appwrite = Object.keys(h).filter((k) => k.startsWith('x-appwrite-')).sort();
  expect(appwrite).toEqual(['x-appwrite-project', 'x-appwrite-response-format']);
}

describe('createGuestClient', () => {
  test('createGuestClient sends no key and refuses a server config', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      await expect(guest.databases.listDocuments({ databaseId: 'main', collectionId: 'posts', queries: ['{"method":"limit","values":[5]}'] })).resolves.toEqual({ total: 0, documents: [] });
      await expect(guest.databases.getDocument({ databaseId: 'main', collectionId: 'posts', documentId: 'd1' })).resolves.toMatchObject({ $id: 'd1' });
      await expect(guest.storage.getFile({ bucketId: 'b', fileId: 'f1' })).resolves.toMatchObject({ $id: 'f1' });
      expect(new Uint8Array(await guest.storage.getFileView({ bucketId: 'b', fileId: 'f1' }))).toEqual(new Uint8Array([1, 2, 3]));
      expect((await guest.storage.getFileDownload({ bucketId: 'b', fileId: 'f1' })).byteLength).toBe(3);
      expect(rec.seen.map((r) => r.url)).toEqual([
        '/v1/databases/main/collections/posts/documents?queries%5B%5D=%7B%22method%22%3A%22limit%22%2C%22values%22%3A%5B5%5D%7D',
        '/v1/databases/main/collections/posts/documents/d1',
        '/v1/storage/buckets/b/files/f1',
        '/v1/storage/buckets/b/files/f1/view',
        '/v1/storage/buckets/b/files/f1/download',
      ]);
      for (const r of rec.seen) {
        expect(r.method).toBe('GET');
        expect(r.headers['x-appwrite-project']).toBe('p1');
        noCredentials(r.headers);
      }
    } finally {
      await rec.close();
    }
    // The object readServerConfig returns, or any hand-built config with a key.
    expect(() => createGuestClient(cfg)).toThrow(ZarpaConfigError);
    expect(() => createGuestClient({ ...pub, apiKey: '' } as never)).toThrow(ZarpaConfigError);
    expect(() => createGuestClient(cfg)).toThrow(expect.objectContaining({ message: expect.not.stringContaining('zk_secret') }));
  });

  test('exposes no raw client: nothing to give a credential to', () => {
    const guest = createGuestClient(pub) as unknown as Record<string, Record<string, unknown>>;
    expect(Object.keys(guest).sort()).toEqual(['databases', 'storage']);
    expect(Object.keys(guest.databases!).sort()).toEqual(['createDocument', 'deleteDocument', 'getDocument', 'listDocuments', 'updateDocument']);
    expect(Object.keys(guest.storage!).sort()).toEqual(['fileDownloadUrl', 'fileViewUrl', 'getFile', 'getFileDownload', 'getFileView']);
    for (const obj of [guest, guest.databases!, guest.storage!]) {
      expect(Object.isFrozen(obj)).toBe(true);
      for (const probe of ['client', 'headers', 'setCookie', 'setKey', 'setSession', 'setJWT', 'setImpersonateUserId', 'addHeader', 'setEndpoint']) {
        expect(obj[probe], probe).toBeUndefined();
      }
    }
  });

  // The re-review's probes against the old Client-based guest: each one is
  // impossible now, and every request stays credential-free afterwards.
  test('re-review probes cannot authenticate it', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      const g = guest as unknown as Record<string, any>;
      // setCookie / setImpersonateUserId / addHeader('X-Fallback-Cookies') / setSession do not exist.
      expect(() => g.client.setCookie('a_session_p1=SECRET')).toThrow(TypeError);
      expect(() => g.client.addHeader('X-Fallback-Cookies', '{"a_session_p1":"SECRET"}')).toThrow(TypeError);
      expect(() => g.databases.client.setImpersonateUserId('u1')).toThrow(TypeError);
      // Direct header writes, in mixed case, have nowhere to land.
      expect(() => {
        g.client.headers['X-Appwrite-Session'] = 'SECRET';
      }).toThrow(TypeError);
      for (const target of [g, g.databases, g.storage]) {
        expect(() => {
          target.headers = { 'X-Appwrite-Key': 'zk_secret', Cookie: 'a_session_p1=SECRET' };
        }).toThrow(TypeError);
        expect(() => {
          target.client = { headers: { 'x-appwrite-session': 'SECRET' } };
        }).toThrow(TypeError);
      }
      // Replacing a method is refused too.
      expect(() => {
        g.databases.listDocuments = () => null;
      }).toThrow(TypeError);
      // A query string cannot smuggle a header either.
      await g.databases.listDocuments({ databaseId: 'main', collectionId: 'posts', queries: ['x\r\nCookie: a_session_p1=SECRET'] });
      expect(rec.seen).toHaveLength(1);
      noCredentials(rec.seen[0]!.headers);
    } finally {
      await rec.close();
    }
  });

  test('the send-time filter keeps only the allowlisted headers', () => {
    const mixed: Record<string, string> = { Accept: 'a', 'X-Appwrite-Project': 'p', 'x-appwrite-response-format': '2.7.2' };
    for (const name of [...CREDENTIAL_HEADERS, 'X-Appwrite-Key', 'COOKIE', 'X-Fallback-Cookies', 'X-Appwrite-Impersonate-User-Id', 'Authorization', 'X-Forwarded-For']) {
      mixed[name] = 'SECRET';
    }
    expect(guestHeaders(mixed)).toEqual({ accept: 'a', 'x-appwrite-project': 'p', 'x-appwrite-response-format': '2.7.2' });
  });

  test('the endpoint is fixed at creation and checked', async () => {
    expect(() => createGuestClient({ ...pub, endpoint: 'http://192.0.2.5/v1' })).toThrow(/https/);
    const rec = await recorder();
    try {
      const mutable = { ...pub, endpoint: rec.endpoint };
      const guest = createGuestClient(mutable);
      // Changing the config object afterwards changes nothing.
      mutable.endpoint = 'http://192.0.2.5/v1';
      mutable.projectId = 'other';
      expect(guest.storage.fileViewUrl({ bucketId: 'b', fileId: 'f 1' })).toBe(`${rec.endpoint}/storage/buckets/b/files/f%201/view?project=p1`);
      expect(guest.storage.fileDownloadUrl({ bucketId: 'b/../x', fileId: 'f' })).toBe(`${rec.endpoint}/storage/buckets/b%2F..%2Fx/files/f/download?project=p1`);
      await guest.databases.listDocuments({ databaseId: 'main', collectionId: 'posts' });
      expect(rec.seen[0]!.headers['x-appwrite-project']).toBe('p1');
      // A redirect is never followed (it could lead off the engine).
      await expect(guest.databases.listDocuments({ databaseId: 'main', collectionId: 'moved' })).rejects.toThrow();
      expect(rec.seen).toHaveLength(2);
    } finally {
      await rec.close();
    }
  });

  test('engine errors keep their status and type; bad ids and writes make no request', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      await expect(guest.databases.listDocuments({ databaseId: 'main', collectionId: 'missing' })).rejects.toMatchObject({
        code: 404,
        type: 'collection_not_found',
      });
      const before = rec.seen.length;
      await expect(guest.databases.getDocument({ databaseId: 'main', collectionId: 'posts', documentId: '' })).rejects.toThrow(ZarpaConfigError);
      await expect(guest.databases.createDocument({ databaseId: 'main', collectionId: 'posts', documentId: 'x', data: {} })).rejects.toThrow(/read-only/);
      await expect(guest.databases.updateDocument({})).rejects.toThrow(ZarpaConfigError);
      await expect(guest.databases.deleteDocument({})).rejects.toThrow(ZarpaConfigError);
      expect(rec.seen.length).toBe(before);
    } finally {
      await rec.close();
    }
  });

  test('typed collections read through it', async () => {
    const rec = await recorder();
    try {
      const guest = createGuestClient({ ...pub, endpoint: rec.endpoint });
      const posts = collection<{ title: string }>(guest.databases, 'main', 'posts');
      await expect(posts.get('d1')).resolves.toMatchObject({ title: 'Hi' });
      await expect(posts.list()).resolves.toEqual({ total: 0, documents: [] });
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
