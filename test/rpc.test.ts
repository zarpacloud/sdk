// The RPC client (`POST /api/rpc`) against a loopback stand-in for the
// engine: the URL beside the endpoint, the body of every action, the
// default database, batches and their client-side limits, and engine
// refusals turned into ZarpaError with the type kept.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import { Client, rpc, rpcUrl, RPC_ACTIONS, RPC_MAX_CALLS, ZarpaConfigError, ZarpaError } from '../src/index.js';
import { createServerClient, readServerConfig } from '../src/server.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

async function engine(answer: (s: Seen) => [number, unknown] = () => [200, { result: {} }]) {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      seen.push(s);
      const [status, v] = answer(s);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    });
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

const serverClient = (endpoint: string) =>
  createServerClient(
    readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' }),
  );

describe('rpc', () => {
  test('rpcUrl_sits_beside_the_endpoint', () => {
    expect(rpcUrl('https://api.zarpa.run/v1').href).toBe('https://api.zarpa.run/api/rpc');
    expect(rpcUrl('https://h.example/api/appwrite/v1/').href).toBe('https://h.example/api/rpc');
    expect(RPC_ACTIONS).toEqual(['describe', 'search', 'read', 'count', 'create', 'update', 'delete', 'call']);
  });

  test('every_action_sends_its_body_with_the_client_credential', async () => {
    const e = await engine((s) => {
      const a = s.body.action;
      if (a === 'count') return [200, { result: { count: 3 } }];
      if (a === 'delete') return [200, { result: { deleted: ['o1'] } }];
      if (a === 'call') return [200, { result: { execution: { status: 'completed' } } }];
      return [200, { result: { records: [{ id: 'o1', data: { total: 5 } }], total: null } }];
    });
    try {
      const api = rpc(serverClient(e.endpoint), { database: 'shop' });
      const found = await api.search<{ total: number }>('orders', { filter: ['|', ['total', '>', 100], ['status', '=', 'paid']], order: 'total desc', limit: 5 });
      expect(found.records[0]?.data.total).toBe(5);
      expect(await api.count('orders', [['paid', '=', true]])).toBe(3);
      await api.read('orders', ['o1', 'o2'], ['total']);
      await api.create('orders', [{ total: 1 }, { total: 2 }], { permissions: ['read("any")'] });
      await api.update('orders', 'o1', { total: 9 });
      await api.update('orders', ['o1', 'o2'], { paid: true });
      expect(await api.delete('orders', 'o1')).toEqual(['o1']);
      expect(await api.run('hello', { body: 'hi', method: 'POST' })).toEqual({ status: 'completed' });
      await api.describe('orders');
      expect(e.seen.every((s) => s.method === 'POST' && s.url === '/api/rpc')).toBe(true);
      expect(e.seen[0]?.headers['x-appwrite-key']).toBe('zk_secret');
      expect(e.seen[0]?.headers['x-appwrite-project']).toBe('p1');
      expect(e.seen[0]?.headers['content-type']).toContain('application/json');
      expect(e.seen.map((s) => s.body)).toEqual([
        { action: 'search', collection: 'orders', database: 'shop', params: { filter: ['|', ['total', '>', 100], ['status', '=', 'paid']], order: 'total desc', limit: 5 } },
        { action: 'count', collection: 'orders', database: 'shop', params: { filter: [['paid', '=', true]] } },
        { action: 'read', collection: 'orders', database: 'shop', params: { ids: ['o1', 'o2'], fields: ['total'] } },
        { action: 'create', collection: 'orders', database: 'shop', params: { values: [{ total: 1 }, { total: 2 }], permissions: ['read("any")'] } },
        { action: 'update', collection: 'orders', database: 'shop', params: { id: 'o1', values: { total: 9 } } },
        { action: 'update', collection: 'orders', database: 'shop', params: { ids: ['o1', 'o2'], values: { paid: true } } },
        { action: 'delete', collection: 'orders', database: 'shop', params: { id: 'o1' } },
        { action: 'call', params: { function: 'hello', body: 'hi', method: 'POST' } },
        { action: 'describe', collection: 'orders', database: 'shop' },
      ]);
    } finally {
      await e.close();
    }
  });

  test('batch_sends_calls_and_returns_each_item', async () => {
    const e = await engine(() => [200, { results: [{ result: { count: 1 } }, { error: { status: 404, type: 'collection_not_found', message: 'x' } }] }]);
    try {
      const api = rpc(new Client().setEndpoint(e.endpoint).setProject('p1'));
      const items = await api.batch([api.op.count('a'), api.op.count('nope')]);
      expect(items[1]?.error?.type).toBe('collection_not_found');
      expect(e.seen[0]?.body).toEqual({ calls: [{ action: 'count', collection: 'a', params: {} }, { action: 'count', collection: 'nope', params: {} }], atomic: false });
      await expect(api.batch([])).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(api.batch(Array.from({ length: RPC_MAX_CALLS + 1 }, () => api.op.count('a')))).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(api.batch([api.op.call('f')], { atomic: true })).rejects.toThrow(/atomic/);
      await expect(api.call({ action: 'drop' as never, collection: 'a' })).rejects.toBeInstanceOf(ZarpaConfigError);
      await expect(api.call({ action: 'search' })).rejects.toThrow(/collection/);
      expect(e.seen).toHaveLength(1);
    } finally {
      await e.close();
    }
  });

  test('engine_refusals_keep_status_type_and_batch_index', async () => {
    const e = await engine(() => [409, { error: { status: 409, type: 'document_already_exists', message: 'Taken.', index: 2 } }]);
    try {
      const api = rpc(serverClient(e.endpoint));
      const err = await api.batch([api.op.create('a', { x: 1 })], { atomic: true }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(ZarpaError);
      expect((err as ZarpaError).status).toBe(409);
      expect((err as ZarpaError).type).toBe('document_already_exists');
      expect((err as Error).message).toContain('call 2');
      expect(e.seen[0]?.body.atomic).toBe(true);
    } finally {
      await e.close();
    }
  });
});
