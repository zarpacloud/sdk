// Server authority helpers (gap R1) over a real node-appwrite Client against
// a loopback stand-in for the engine's /v1/zarpa/rooms/<id>/... routes.
import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test } from 'vitest';
import * as browser from '../src/index.js';
import { ZarpaRoomError } from '../src/index.js';
import { createServerClient, readServerConfig, rooms } from '../src/server.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function engine(): Promise<{ endpoint: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const url = req.url ?? '';
      seen.push({ method: req.method ?? '', url, headers: req.headers, body });
      const json = (status: number, v: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (url.includes('/stale/')) {
        return json(409, { message: 'The room state is at version 7, not the one given in ifVersion.', code: 409, type: 'room_state_conflict' });
      }
      if (url.includes('/gone/')) return json(404, { message: "Room 'gone' is not live.", code: 404, type: 'room_not_found' });
      if (req.method === 'GET' && url.endsWith('/live')) {
        return json(200, { $id: 'match-1', members: [{ memberId: 'm_000000000000000a', userId: 'u1', meta: {}, joinedAt: 't' }], version: 3, stateBytes: 12 });
      }
      if (req.method === 'PATCH') return json(200, { version: 4 });
      res.writeHead(204);
      res.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => server.close(() => d())) };
}

const cfg = (endpoint: string) =>
  readServerConfig({ NEXT_PUBLIC_ZARPA_ENDPOINT: endpoint, NEXT_PUBLIC_ZARPA_PROJECT: 'p1', NEXT_PUBLIC_ZARPA_DATABASE: 'main', SERVER_API_KEY: 'zk_secret' });

describe('rooms.server', () => {
  test('server_helpers_call_the_engine_routes_with_the_key', async () => {
    const e = await engine();
    try {
      const srv = rooms.server(createServerClient(cfg(e.endpoint)));
      await expect(srv.live('match-1')).resolves.toMatchObject({ $id: 'match-1', version: 3, stateBytes: 12 });
      await srv.send('match-1', { round: 2 }, { to: 'm_000000000000000a' });
      await expect(srv.setState('match-1', { set: { turn: 'b' }, delete: ['old'], ifVersion: 3 })).resolves.toBe(4);
      await srv.kick('match-1', 'm_000000000000000a');
      await srv.close('match-1');

      expect(e.seen.map((s) => `${s.method} ${s.url}`)).toEqual([
        'GET /v1/zarpa/rooms/match-1/live',
        'POST /v1/zarpa/rooms/match-1/messages',
        'PATCH /v1/zarpa/rooms/match-1/state',
        'DELETE /v1/zarpa/rooms/match-1/members/m_000000000000000a',
        'DELETE /v1/zarpa/rooms/match-1/live',
      ]);
      expect(JSON.parse(e.seen[1]!.body)).toEqual({ data: { round: 2 }, to: 'm_000000000000000a' });
      expect(JSON.parse(e.seen[2]!.body)).toEqual({ set: { turn: 'b' }, delete: ['old'], ifVersion: 3 });
      for (const s of e.seen) {
        expect(s.headers['x-appwrite-key']).toBe('zk_secret');
        expect(s.headers['x-appwrite-project']).toBe('p1');
      }
    } finally {
      await e.close();
    }
  });

  test('stale_if_version_is_a_4409_room_error_and_other_errors_pass_through', async () => {
    const e = await engine();
    try {
      const srv = rooms.server(createServerClient(cfg(e.endpoint)).client);
      const err = await srv.setState('stale', { set: { a: 1 }, ifVersion: 1 }).catch((x: unknown) => x);
      expect(err).toBeInstanceOf(ZarpaRoomError);
      expect(err).toMatchObject({ code: 4409, version: 7, room: 'stale' });
      await expect(srv.live('gone')).rejects.toMatchObject({ code: 404, type: 'room_not_found' });
      // Ids are path segments: nothing a caller passes can reach another route.
      await srv.kick('match-1', '../../live');
      expect(e.seen.at(-1)!.url).toBe('/v1/zarpa/rooms/match-1/members/..%2F..%2Flive');
    } finally {
      await e.close();
    }
  });

  test('server_helpers_not_in_browser_entry', () => {
    expect('server' in browser.rooms).toBe(false);
    expect(Object.keys(browser.rooms).sort()).toEqual(['join', 'leaveAll']);
    expect(typeof rooms.server).toBe('function');
    expect(typeof rooms.join).toBe('function');
    // The browser entry's import graph never reaches the server helpers.
    const seen = new Set<string>();
    const queue = ['index.ts'];
    while (queue.length) {
      const f = queue.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8');
      for (const [, spec] of src.matchAll(/(?:from|import)\s*['"]([^'"]+)['"]/g)) {
        expect(spec).not.toMatch(/server|node-appwrite/);
        if (spec!.startsWith('./')) queue.push(spec!.slice(2).replace(/\.js$/, '.ts'));
      }
    }
    expect(seen.has('rooms.ts')).toBe(true);
  });
});
