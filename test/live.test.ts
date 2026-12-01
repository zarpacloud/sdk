// Runs against a real engine only when the ZARPA_LIVE_* variables are set
// (for example from a project created by `zarpa init` on the dev stack):
//   ZARPA_LIVE_ENDPOINT, ZARPA_LIVE_PROJECT, ZARPA_LIVE_DATABASE, ZARPA_LIVE_API_KEY
//   optional: ZARPA_LIVE_COLLECTION, ZARPA_LIVE_DEMO_EMAIL + ZARPA_LIVE_DEMO_PASSWORD,
//   ZARPA_LIVE_ROOM_RULE (a room id; the test creates that rule for guests with
//   the key, needs `rooms.read`/`rooms.write` on it and a plan with rooms, and
//   deletes the rule at the end)
import { describe, expect, test } from 'vitest';
import { collection, createBrowserClient, readPublicConfig, type RoomMember, type RoomSender } from '../src/index.js';
import { createGuestClient, createServerClient, readServerConfig, rooms, userFromJwt } from '../src/server.js';

const L = process.env;
const live = Boolean(L.ZARPA_LIVE_ENDPOINT && L.ZARPA_LIVE_PROJECT && L.ZARPA_LIVE_DATABASE && L.ZARPA_LIVE_API_KEY);
const env = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: L.ZARPA_LIVE_ENDPOINT,
  NEXT_PUBLIC_ZARPA_PROJECT: L.ZARPA_LIVE_PROJECT,
  NEXT_PUBLIC_ZARPA_DATABASE: L.ZARPA_LIVE_DATABASE,
  ZARPA_API_KEY: L.ZARPA_LIVE_API_KEY,
};

describe.skipIf(!live)('live engine', () => {
  test('userFromJwt answers null for a forged token', async () => {
    await expect(userFromJwt(readPublicConfig(env), 'eyJhbGciOiJIUzI1NiJ9.e30.forged')).resolves.toBeNull();
  });

  test('the guest client reads as a visitor', async () => {
    const guest = createGuestClient(readPublicConfig(env));
    // An unknown collection: the engine answers as it would to a browser.
    await expect(
      guest.databases.listDocuments({ databaseId: env.NEXT_PUBLIC_ZARPA_DATABASE!, collectionId: 'zarpa-live-missing' }),
    ).rejects.toSatisfy((e: unknown) => [401, 404].includes((e as { code?: number }).code ?? 0));
  });

  test('the browser client has no session and no key', async () => {
    const { account } = createBrowserClient(readPublicConfig(env));
    await expect(account.get()).rejects.toMatchObject({ code: 401 });
  });

  test.skipIf(!L.ZARPA_LIVE_COLLECTION)('the server client pages a collection with listAll', async () => {
    const cfg = readServerConfig(env);
    const { databases } = createServerClient(cfg);
    const c = collection<Record<string, unknown>>(databases, cfg.databaseId, L.ZARPA_LIVE_COLLECTION!);
    const page = await c.list();
    const all = await c.listAll([], { pageSize: 2, max: 50 });
    expect(all.length).toBe(Math.min(page.total, 50));
  });

  test.skipIf(!(L.ZARPA_LIVE_DEMO_EMAIL && L.ZARPA_LIVE_DEMO_PASSWORD))('userFromJwt resolves a real JWT', async () => {
    const cfg = readPublicConfig(env);
    const headers = { 'content-type': 'application/json', 'x-appwrite-project': cfg.projectId };
    const login = await fetch(`${cfg.endpoint}/account/sessions/email`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: L.ZARPA_LIVE_DEMO_EMAIL, password: L.ZARPA_LIVE_DEMO_PASSWORD }),
    });
    expect(login.status).toBe(201);
    const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const jwtRes = await fetch(`${cfg.endpoint}/account/jwts`, { method: 'POST', headers: { ...headers, cookie } });
    expect(jwtRes.status).toBe(201);
    const { jwt } = (await jwtRes.json()) as { jwt: string };
    const user = await userFromJwt(cfg, jwt);
    expect(user?.email).toBe(L.ZARPA_LIVE_DEMO_EMAIL);
  });

  test.skipIf(!L.ZARPA_LIVE_ROOM_RULE)('two clients share a room: presence, a message and server state', async () => {
    const cfg = readServerConfig(env);
    const roomId = L.ZARPA_LIVE_ROOM_RULE!;
    const keyHeaders = { 'content-type': 'application/json', 'x-appwrite-project': cfg.projectId, 'x-appwrite-key': cfg.apiKey };
    const created = await fetch(`${cfg.endpoint}/zarpa/rooms`, {
      method: 'POST',
      headers: keyHeaders,
      body: JSON.stringify({ roomId, permissions: ['read("any")', 'update("any")'], graceSeconds: 0 }),
    });
    expect(created.status).toBe(201);
    const guest = { config: { endpoint: cfg.endpoint, project: cfg.projectId } };
    try {
      const a = await rooms.join<string>(guest, roomId, { meta: { name: 'a' }, connection: 'a' });
      const b = await rooms.join<string>(guest, roomId, { meta: { name: 'b' }, connection: 'b' });
      expect(b.members().map((m) => m.memberId).sort()).toEqual([a.self.memberId, b.self.memberId].sort());
      if (a.members().length < 2) {
        await new Promise<void>((done) => a.on('presence', (members: RoomMember[]) => members.length === 2 && done()));
      }
      const got = new Promise<[string, RoomSender]>((done) => a.on('message', (m: string, from: RoomSender) => done([m, from])));
      await b.send('hello');
      const [text, from] = await got;
      expect(text).toBe('hello');
      expect(from).toMatchObject({ memberId: b.self.memberId });

      const seen = new Promise<string>((done) => b.on('state', (_s, change) => done(change.by)));
      await expect(rooms.server(createServerClient(cfg)).setState(roomId, { set: { round: 1 } })).resolves.toBeGreaterThan(0);
      expect(await seen).toBe('server');
      await a.leave();
      await b.leave();
    } finally {
      await rooms.leaveAll();
      await fetch(`${cfg.endpoint}/zarpa/rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE', headers: keyHeaders });
    }
  });
});
