// K3: organization and permission presets, and the column-rule helper
// (server entry) against a loopback stand-in for the engine's access routes.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Permission, Role } from 'appwrite';
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { perm, ZarpaConfigError } from '../src/index.js';
import { access, createServerClient, readServerConfig } from '../src/server.js';

describe('perm presets', () => {
  test('presets_produce_exact_permission_strings', () => {
    expect(perm.org('acme')).toEqual(['read("team:acme")', 'update("team:acme/owner")', 'delete("team:acme/owner")']);
    expect(perm.org('acme', { read: ['sales', 'support'], write: 'admin' })).toEqual([
      'read("team:acme/sales")',
      'read("team:acme/support")',
      'update("team:acme/admin")',
      'delete("team:acme/admin")',
    ]);
    expect(perm.org('acme', { write: true })).toEqual(['read("team:acme")', 'update("team:acme")', 'delete("team:acme")']);
    expect(perm.org('acme', { read: 'staff', write: false })).toEqual(['read("team:acme/staff")']);
    expect(perm.owner('u1')).toEqual(['read("user:u1")', 'update("user:u1")', 'delete("user:u1")']);
    expect(perm.publicRead()).toEqual(['read("any")']);

    // Byte for byte what the Appwrite SDK builds (and the engine parses).
    expect(perm.org('acme', { read: 'sales', write: 'admin' })).toEqual([
      Permission.read(Role.team('acme', 'sales')),
      Permission.update(Role.team('acme', 'admin')),
      Permission.delete(Role.team('acme', 'admin')),
    ]);
    expect(perm.owner('u1')).toEqual([Permission.read(Role.user('u1')), Permission.update(Role.user('u1')), Permission.delete(Role.user('u1'))]);
    expect(perm.publicRead()).toEqual([Permission.read(Role.any())]);
  });

  test('merge keeps order and drops repeats', () => {
    expect(perm.merge(perm.org('acme'), perm.owner('u1'), perm.org('acme'), perm.publicRead())).toEqual([
      'read("team:acme")',
      'update("team:acme/owner")',
      'delete("team:acme/owner")',
      'read("user:u1")',
      'update("user:u1")',
      'delete("user:u1")',
      'read("any")',
    ]);
    expect(perm.org('acme', { read: ['a', 'a'] })).toEqual(['read("team:acme/a")', 'update("team:acme/owner")', 'delete("team:acme/owner")']);
  });

  test('refuses ids and roles the engine would refuse, so nothing can be injected', () => {
    for (const bad of ['', 'a"b', 'x/y', 'team:acme', '-lead', 'a'.repeat(37)]) {
      expect(() => perm.org(bad)).toThrow(ZarpaConfigError);
      expect(() => perm.owner(bad)).toThrow(ZarpaConfigError);
    }
    for (const role of ['', 'a/b', 'a"', 'x'.repeat(33)]) expect(() => perm.org('acme', { read: role })).toThrow(/roles/);
    expect(() => perm.org('acme', { write: [] })).toThrow(/write/);
    expect(Object.isFrozen(perm)).toBe(true);
  });
});

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function engine() {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = req.url ?? '';
      seen.push({ method: req.method ?? '', url, headers: req.headers, body });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.method === 'GET') {
        const rules = { phone: { read: ['$update'], write: null }, email: { read: [], write: [] } };
        return json(200, url.includes('/tablesdb/') ? { columns: rules } : { attributes: rules });
      }
      if (url.includes('/bad/')) return json(400, { message: 'Invalid `read` param: "nope" is not a role', code: 400, type: 'general_argument_invalid' });
      const key = decodeURIComponent(url.split('/').at(-2)!);
      const b = JSON.parse(body) as { read: string[] | null; write: string[] | null };
      return json(200, { key, read: b.read, write: b.write });
    });
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

const cfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

describe('access (column rules, server)', () => {
  test('access_helper_calls_zarpa_route', async () => {
    const e = await engine();
    try {
      const a = access(createServerClient(cfg(e.endpoint)));
      const target = { databaseId: 'shop', collectionId: 'customers' };
      const set = await a.set(target, {
        phone: { read: ['team:acme/support', access.updaters], write: ['team:acme/support'] },
        email: { read: [access.updaters], write: null },
        notes: { read: null, write: null },
      });
      expect(set).toEqual({
        phone: { read: ['team:acme/support', '$update'], write: ['team:acme/support'] },
        email: { read: ['$update'], write: null },
        notes: { read: null, write: null },
      });
      await expect(a.get(target)).resolves.toMatchObject({ phone: { read: ['$update'], write: null } });
      // tablesDB alias.
      await a.set({ databaseId: 'shop', tableId: 'customers' }, { phone: { read: [], write: [] } });
      await expect(a.get({ databaseId: 'shop', tableId: 'customers' })).resolves.toHaveProperty('phone');

      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'PUT /v1/zarpa/databases/shop/collections/customers/attributes/phone/access',
        'PUT /v1/zarpa/databases/shop/collections/customers/attributes/email/access',
        'PUT /v1/zarpa/databases/shop/collections/customers/attributes/notes/access',
        'GET /v1/zarpa/databases/shop/collections/customers/access',
        'PUT /v1/zarpa/tablesdb/shop/tables/customers/columns/phone/access',
        'GET /v1/zarpa/tablesdb/shop/tables/customers/access',
      ]);
      // Both lists are sent as given; null (inherit) only when written out.
      expect(JSON.parse(e.seen[1]!.body)).toEqual({ read: ['$update'], write: null });
      expect(JSON.parse(e.seen[4]!.body)).toEqual({ read: [], write: [] });
      for (const s of e.seen) {
        expect(s.headers['x-appwrite-key']).toBe('zk_secret');
        expect(s.headers['x-appwrite-project']).toBe('p1');
      }
    } finally {
      await e.close();
    }
  });

  test('a failed attribute is named, with the ones already set; bad input makes no request', async () => {
    const e = await engine();
    try {
      const a = access(createServerClient(cfg(e.endpoint)).client);
      const err = await a.set({ databaseId: 'shop', collectionId: 'bad' }, { phone: { read: ['nope'], write: null } }).catch((x: unknown) => x);
      expect(err).toMatchObject({ status: 400, type: 'general_argument_invalid' });
      expect((err as Error).message).toContain('"phone"');
      const before = e.seen.length;
      await expect(a.set({ databaseId: 'shop', collectionId: 'c' }, { ok: { read: ['any'], write: null }, bad: { read: 'any' as never, write: null } })).rejects.toThrow(/bad.read/);
      await expect(a.set({ databaseId: 'shop', collectionId: 'c' }, { x: { read: Array(101).fill('any'), write: null } })).rejects.toThrow(/at most 100/);
      await expect(a.set({ databaseId: '', collectionId: 'c' }, {})).rejects.toThrow(/databaseId/);
      expect(e.seen.length).toBe(before);
      // Keys are path segments.
      await a.set({ databaseId: 'shop', collectionId: 'c' }, { '../../x': { read: ['any'], write: null } });
      expect(e.seen.at(-1)!.url).toBe('/v1/zarpa/databases/shop/collections/c/attributes/..%2F..%2Fx/access');
    } finally {
      await e.close();
    }
  });

  test('partial_or_misspelled_rule_refused_without_request', async () => {
    const e = await engine();
    try {
      const a = access(createServerClient(cfg(e.endpoint)));
      const t = { databaseId: 'shop', collectionId: 'customers' };
      // The review's scenario: tightening write must not reset read to inherit (public).
      const partial = await a.set(t, { email: { write: [] } } as never).catch((x: unknown) => x);
      expect(partial).toBeInstanceOf(ZarpaConfigError);
      expect((partial as Error).message).toMatch(/email\.read is missing/);
      for (const rule of [{ read: ['$update'] }, {}, { read: undefined, write: [] }, { read: [], write: undefined }]) {
        await expect(a.set(t, { email: rule } as never)).rejects.toThrow(/is missing/);
      }
      // A misspelled field never turns into "inherit".
      await expect(a.set(t, { email: { raed: ['$update'], write: [] } } as never)).rejects.toThrow(/unknown field\(s\) "raed"/);
      await expect(a.set(t, { email: { read: [], write: [], extra: 1 } } as never)).rejects.toThrow(/"extra"/);
      await expect(a.set(t, { email: [] } as never)).rejects.toThrow(/must be \{ read, write \}/);
      // A bad rule anywhere in the call stops the whole call before the first request.
      await expect(a.set(t, { phone: { read: [], write: [] }, email: { write: [] } } as never)).rejects.toThrow(/email\.read/);
      expect(e.seen).toEqual([]);
      // Inherit is still possible, written out.
      await a.set(t, { email: { read: null, write: null } });
      expect(JSON.parse(e.seen[0]!.body)).toEqual({ read: null, write: null });
    } finally {
      await e.close();
    }
  });

  test('access_helper_is_server_only', () => {
    expect('access' in browser).toBe(false);
    expect(access.updaters).toBe('$update');
    expect(access.deleters).toBe('$delete');
    expect(Object.isFrozen(access)).toBe(true);
    const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    expect(index).not.toContain('access-server');
  });
});
