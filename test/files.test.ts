// K1: file links. Token links (browser entry) and stateless signed URLs
// (server entry) against a loopback stand-in for the engine routes.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { createBrowserClient, files, ZarpaConfigError } from '../src/index.js';
import * as server from '../src/server.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJ0b2tlbklkIjoidDEifQ.c2lnbmF0dXJl';
const pub = { endpoint: 'https://api.zarpa.test/v1', projectId: 'p1', databaseId: 'main' };

describe('files.tokenUrl', () => {
  test('builds the engine read route with the token', () => {
    expect(files.tokenUrl(pub, { bucketId: 'docs', fileId: 'f1', token: JWT })).toBe(
      `https://api.zarpa.test/v1/storage/buckets/docs/files/f1/view?project=p1&token=${JWT}`,
    );
    // A client works as the target, and the token model as the token.
    const { client } = createBrowserClient(pub);
    expect(files.tokenUrl(client, { bucketId: 'docs', fileId: 'f1', token: { secret: JWT }, mode: 'download' })).toBe(
      `https://api.zarpa.test/v1/storage/buckets/docs/files/f1/download?project=p1&token=${JWT}`,
    );
    expect(files.tokenUrl(pub, { bucketId: 'docs', fileId: 'f1', token: JWT, mode: 'preview', width: 320, output: 'webp', gravity: 'top' })).toBe(
      `https://api.zarpa.test/v1/storage/buckets/docs/files/f1/preview?project=p1&width=320&gravity=top&output=webp&token=${JWT}`,
    );
  });

  test('refuses bad input without a request and without echoing the token', () => {
    const bad = 'not-a-jwt-secret-value';
    let err: unknown;
    try {
      files.tokenUrl(pub, { bucketId: 'docs', fileId: 'f1', token: bad });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ZarpaConfigError);
    expect(String((err as Error).message)).not.toContain(bad);
    expect(() => files.tokenUrl(pub, { bucketId: 'docs', fileId: 'f1', token: JWT, width: 10 })).toThrow(/mode "preview"/);
    expect(() => files.tokenUrl(pub, { bucketId: 'docs', fileId: 'f1', token: JWT, mode: 'edit' as never })).toThrow(/mode/);
    expect(() => files.tokenUrl(pub, { bucketId: '', fileId: 'f1', token: JWT })).toThrow(/bucketId/);
    // Ids are path segments.
    expect(files.tokenUrl(pub, { bucketId: 'docs', fileId: '../x', token: JWT })).toContain('/files/..%2Fx/view?');
  });
});

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function engine(answerUrl: string) {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      if ((req.url ?? '').endsWith('/revoke')) {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ url: answerUrl, expire: '2026-12-02T11:00:00.000+00:00' }));
    });
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

const serverCfg = (endpoint: string) =>
  server.readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

describe('files.signedUrl (server)', () => {
  test('signs through the zarpa route with the key and returns an absolute link', async () => {
    const e = await engine('/v1/storage/buckets/docs/files/f1/preview?project=p1&width=200&expires=1&signature=abc');
    try {
      const sc = server.createServerClient(serverCfg(e.endpoint));
      const link = await server.files.signedUrl(sc, { bucketId: 'docs', fileId: 'f1', mode: 'preview', expiresIn: 600, width: 200 });
      // The engine without a public endpoint answers a path: resolved on the endpoint's origin.
      expect(link).toEqual({
        url: `${new URL(e.endpoint).origin}/v1/storage/buckets/docs/files/f1/preview?project=p1&width=200&expires=1&signature=abc`,
        expire: '2026-12-02T11:00:00.000+00:00',
      });
      await server.files.revokeSignedUrls(sc.client, { bucketId: 'docs', fileId: 'f1' });
      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'POST /v1/zarpa/storage/buckets/docs/files/f1/signed-url',
        'POST /v1/zarpa/storage/buckets/docs/files/f1/signed-url/revoke',
      ]);
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ mode: 'preview', expiresIn: 600, width: 200 });
      for (const s of e.seen) {
        expect(s.headers['x-appwrite-key']).toBe('zk_secret');
        expect(s.headers['x-appwrite-project']).toBe('p1');
      }
    } finally {
      await e.close();
    }
  });

  test('an absolute engine link is kept and bad options make no request', async () => {
    const e = await engine('https://files.zarpa.test/v1/storage/buckets/docs/files/f1/view?project=p1&expires=1&signature=abc');
    try {
      const sc = server.createServerClient(serverCfg(e.endpoint));
      await expect(server.files.signedUrl(sc, { bucketId: 'docs', fileId: 'f1' })).resolves.toMatchObject({
        url: 'https://files.zarpa.test/v1/storage/buckets/docs/files/f1/view?project=p1&expires=1&signature=abc',
      });
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ mode: 'view' });
      for (const expiresIn of [59, 604_801, 1.5]) {
        await expect(server.files.signedUrl(sc, { bucketId: 'docs', fileId: 'f1', expiresIn })).rejects.toThrow(/expiresIn/);
      }
      await expect(server.files.signedUrl(sc, { bucketId: 'docs', fileId: 'f1', height: 5 })).rejects.toThrow(/mode "preview"/);
      expect(e.seen).toHaveLength(1);
    } finally {
      await e.close();
    }
  });

  test('signed_url_helper_is_server_only', () => {
    expect(Object.keys(browser.files)).toEqual(['tokenUrl']);
    expect('signedUrl' in browser.files).toBe(false);
    expect(typeof server.files.signedUrl).toBe('function');
    expect(typeof server.files.revokeSignedUrls).toBe('function');
    expect(typeof server.files.tokenUrl).toBe('function');
    // The browser entry's import graph never reaches the signing helper.
    const seen = new Set<string>();
    const queue = ['index.ts'];
    while (queue.length) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
      for (const [, spec] of src.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)) {
        if (spec!.startsWith('./')) queue.push(spec!.slice(2).replace(/\.js$/, '.ts'));
      }
    }
    expect(seen.has('files.ts')).toBe(true);
    expect(seen.has('files-server.ts')).toBe(false);
  });
});
