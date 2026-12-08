// Custom domains API (server entry) against a loopback stand-in for the
// engine's domain routes.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { ZarpaConfigError } from '../src/index.js';
import { createServerClient, domains, DomainsBatchError, readServerConfig } from '../src/server.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

type Handler = (s: Seen) => [number, unknown] | undefined;

async function engine(handler: Handler = () => undefined) {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      const [status, v] = handler(s) ?? [200, {}];
      if (status === 204) {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    });
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

const cfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

const dom = (name: string) => ({ $id: `d_${name}`, domain: name, siteId: 'shop', status: 'pending', records: [] });

describe('domains (server)', () => {
  test('domains_addMany_chunks_and_keeps_order', async () => {
    const e = await engine((s) => {
      if (!s.url.endsWith('/domains/bulk')) return undefined;
      const sent = (JSON.parse(s.body) as { domains: (string | { domain: string })[] }).domains;
      const results = sent.map((d) => {
        const name = typeof d === 'string' ? d : d.domain;
        return name.startsWith('bad')
          ? { domain: name, result: 'invalid', data: null, error: { type: 'domain_invalid', message: 'no' } }
          : { domain: name, result: 'created', data: dom(name), error: null };
      });
      return [200, { total: sent.length, created: results.filter((r) => r.result === 'created').length, results }];
    });
    try {
      const d = domains(createServerClient(cfg(e.endpoint)));
      const names = Array.from({ length: 230 }, (_, i) => (i === 150 ? 'bad name' : `s${i}.tiendas.com`));
      const items = names.map((n, i) => (i === 7 ? { domain: n, strict: true } : n));
      const out = await d.addMany('shop', items);
      expect(out).toHaveLength(230);
      expect(out.map((r) => r.domain)).toEqual(names);
      expect(out[150]!.result).toBe('invalid');
      expect(out[229]!.data!.domain).toBe('s229.tiendas.com');
      const bulks = e.seen.filter((s) => s.url === '/v1/sites/shop/domains/bulk');
      expect(bulks.map((s) => (JSON.parse(s.body) as { domains: unknown[] }).domains.length)).toEqual([100, 100, 30]);
      expect((JSON.parse(bulks[0]!.body) as { domains: unknown[] }).domains[7]).toEqual({ domain: 's7.tiendas.com', strict: true });
      expect(bulks[0]!.headers['x-appwrite-key']).toBe('zk_secret');
      expect(bulks[0]!.headers['x-appwrite-project']).toBe('p1');
      expect(await d.addMany('shop', [])).toEqual([]);
      expect(out.every((r, i) => r.domain === names[i])).toBe(true);
    } finally {
      await e.close();
    }
  });

  test('domains_addMany_reports_what_went_through_when_a_request_fails', async () => {
    let n = 0;
    const e = await engine((s) => {
      if (!s.url.endsWith('/bulk')) return undefined;
      n += 1;
      if (n === 2) return [429, { message: 'Too many domains added this hour.', code: 429, type: 'general_rate_limit_exceeded' }];
      const sent = (JSON.parse(s.body) as { domains: string[] }).domains;
      return [200, { results: sent.map((x) => ({ domain: x, result: 'created', data: dom(x), error: null })) }];
    });
    try {
      const d = domains(createServerClient(cfg(e.endpoint)).client);
      const names = Array.from({ length: 150 }, (_, i) => `s${i}.tiendas.com`);
      const err = (await d.addMany('shop', names).catch((x: unknown) => x)) as DomainsBatchError;
      expect(err).toBeInstanceOf(DomainsBatchError);
      expect(err.status).toBe(429);
      expect(err.type).toBe('general_rate_limit_exceeded');
      expect(err.results).toHaveLength(100);
      expect(err.message).toContain('names 101–150 were not sent (100 already done)');
      // A bad item is refused before any request.
      const before = e.seen.length;
      await expect(d.addMany('shop', ['a.com', { domain: '' }])).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen.length).toBe(before);
    } finally {
      await e.close();
    }
  });

  test('domains_addMany_never_attributes_a_result_to_another_name', async () => {
    const e = await engine((s) => (s.url.endsWith('/bulk') ? [200, { results: [{ domain: 'b.com', result: 'created', data: dom('b.com'), error: null }] }] : undefined));
    try {
      const out = await domains(createServerClient(cfg(e.endpoint))).addMany('shop', ['a.com', 'b.com']);
      expect(out.map((r) => [r.domain, r.result])).toEqual([
        ['a.com', 'error'],
        ['b.com', 'error'],
      ]);
    } finally {
      await e.close();
    }
  });

  test('domains_encode_path_segments', async () => {
    const e = await engine((s) => {
      if (s.method === 'DELETE') return [204, null];
      if (s.url.startsWith('/v1/domains/events')) return [200, { events: [{ $id: '43', type: 'domain.verified' }], nextAfter: 43 }];
      if (s.url.startsWith('/v1/domains')) return [200, { total: 1, domains: [dom('a.com')], nextCursor: 'd_a.com' }];
      return [200, dom('*.merti.store')];
    });
    try {
      const d = domains(createServerClient(cfg(e.endpoint)));
      await d.get('shop', '*.merti.store');
      await d.verify('shop', '*.merti.store');
      await d.remove('shop', '*.merti.store');
      await d.get('../admin', 'a/b.com');
      await d.add('shop', 'sites.merti.app', { isTarget: true, strict: true });
      await d.add('shop', 'tienda.cliente.com');
      const page = await d.list({ siteId: 'shop', status: 'pending', search: '50%_off', domain: '*.Merti.store', wildcard: false, limit: 500, cursor: 'd_x' });
      expect(page).toEqual({ total: 1, domains: [dom('a.com')], nextCursor: 'd_a.com' });
      const ev = await d.events({ after: '40', limit: 200 });
      expect(ev.nextAfter).toBe('43');
      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /v1/sites/shop/domains/%2A.merti.store',
        'PATCH /v1/sites/shop/domains/%2A.merti.store/verification',
        'DELETE /v1/sites/shop/domains/%2A.merti.store',
        'GET /v1/sites/..%2Fadmin/domains/a%2Fb.com',
        'POST /v1/sites/shop/domains',
        'POST /v1/sites/shop/domains',
        'GET /v1/domains?siteId=shop&status=pending&search=50%25_off&domain=*.Merti.store&wildcard=false&limit=500&cursor=d_x',
        'GET /v1/domains/events?after=40&limit=200',
      ]);
      expect(JSON.parse(e.seen[4]!.body)).toEqual({ domain: 'sites.merti.app', strict: true, isTarget: true });
      expect(JSON.parse(e.seen[5]!.body)).toEqual({ domain: 'tienda.cliente.com' });
      for (const [site, name] of [['', 'a.com'], ['..', 'a.com'], ['shop', '.'], ['shop', '..']]) {
        await expect(d.get(site!, name!)).rejects.toBeInstanceOf(ZarpaConfigError);
      }
      expect(e.seen).toHaveLength(8);
    } finally {
      await e.close();
    }
  });

  test('domains_hosts_register_list_and_forget_tenants', async () => {
    const e = await engine((s) => {
      if (s.method === 'DELETE') return [204, null];
      if (s.method === 'POST') {
        const names = (JSON.parse(s.body) as { names: string[] }).names;
        return [200, { added: names.filter((n) => !n.startsWith('old')), existing: names.filter((n) => n.startsWith('old')) }];
      }
      return [200, { total: 2, hosts: [{ host: 'a.merti.store', source: 'api', $createdAt: 'x', lastSeen: '2026-12-08' }], nextCursor: 'a.merti.store' }];
    });
    try {
      const d = domains(createServerClient(cfg(e.endpoint)));
      const names = Array.from({ length: 150 }, (_, i) => (i === 3 ? 'old3.merti.store' : `t${i}.merti.store`));
      const got = await d.hosts.add('dom 1', names);
      expect(got.added).toHaveLength(149);
      expect(got.existing).toEqual(['old3.merti.store']);
      const page = await d.hosts.list('dom 1', { limit: 1, cursor: 'a' });
      expect(page).toEqual({ total: 2, hosts: [{ host: 'a.merti.store', source: 'api', $createdAt: 'x', lastSeen: '2026-12-08' }], nextCursor: 'a.merti.store' });
      await d.hosts.remove('dom 1', 'a.merti.store');
      const posts = e.seen.filter((s) => s.method === 'POST');
      expect(posts.map((s) => (JSON.parse(s.body) as { names: string[] }).names.length)).toEqual([100, 50]);
      expect(posts[0]!.headers['x-appwrite-key']).toBe('zk_secret');
      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'POST /v1/domains/dom%201/hosts',
        'POST /v1/domains/dom%201/hosts',
        'GET /v1/domains/dom%201/hosts?limit=1&cursor=a',
        'DELETE /v1/domains/dom%201/hosts/a.merti.store',
      ]);
      // A bad name is refused before any request.
      const before = e.seen.length;
      await expect(d.hosts.add('dom', ['a.merti.store', ''])).rejects.toBeInstanceOf(ZarpaConfigError);
      expect(e.seen.length).toBe(before);
    } finally {
      await e.close();
    }
  });

  test('domains_hosts_errors_are_typed', async () => {
    let n = 0;
    const e = await engine((s) => {
      if (s.method !== 'POST') return undefined;
      n += 1;
      if (n === 1) return [409, { message: 'The wildcard is not verified yet.', code: 409, type: 'domain_not_verified' }];
      if (n === 3) return [503, { message: 'Try again in a few seconds.', code: 503, type: 'general_server_error' }];
      return [200, { added: (JSON.parse(s.body) as { names: string[] }).names, existing: [] }];
    });
    try {
      const d = domains(createServerClient(cfg(e.endpoint)));
      const first = (await d.hosts.add('w', ['a.m.store']).catch((x: unknown) => x)) as { status?: number; type?: string; message: string };
      expect([first.status, first.type]).toEqual([409, 'domain_not_verified']);
      const names = Array.from({ length: 120 }, (_, i) => `t${i}.m.store`);
      const busy = (await d.hosts.add('w', names).catch((x: unknown) => x)) as { status?: number; message: string };
      expect(busy.status).toBe(503);
      expect(busy.message).toContain('names 1–100 were registered');
    } finally {
      await e.close();
    }
  });

  test('domains_errors_keep_status_and_type', async () => {
    const e = await engine(() => [401, { message: 'The key lacks sites.write.', code: 401, type: 'general_unauthorized_scope' }]);
    try {
      const d = domains(createServerClient(cfg(e.endpoint)));
      const err = (await d.add('shop', 'a.com').catch((x: unknown) => x)) as { status?: number; type?: string; message: string };
      expect(err.status).toBe(401);
      expect(err.type).toBe('general_unauthorized_scope');
      expect(err.message).toContain('domains.add a.com');
    } finally {
      await e.close();
    }
  });

  test('domains_is_server_only', () => {
    expect('domains' in browser).toBe(false);
    expect('DomainsBatchError' in browser).toBe(false);
  });
});
