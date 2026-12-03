// Runs against a real engine only when the ZARPA_LIVE_* variables are set
// (for example from a project created by `zarpa init` on the dev stack):
//   ZARPA_LIVE_ENDPOINT, ZARPA_LIVE_PROJECT, ZARPA_LIVE_DATABASE, ZARPA_LIVE_API_KEY
//   optional: ZARPA_LIVE_COLLECTION, ZARPA_LIVE_DEMO_EMAIL + ZARPA_LIVE_DEMO_PASSWORD,
//   ZARPA_LIVE_ROOM_RULE (a room id; the test creates that rule for guests with
//   the key, needs `rooms.read`/`rooms.write` on it and a plan with rooms, and
//   deletes the rule at the end)
//   gaps plan K1/K3 (each test creates what it needs and deletes it):
//   ZARPA_LIVE_CLIENT_KEY (a publishable key of the project) and
//   ZARPA_LIVE_REQUIRE_CLIENT_KEY=1 when the project has requireClientKey on;
//   ZARPA_LIVE_OAUTH_SUCCESS (a URL on one of the project's platforms);
//   ZARPA_LIVE_FILES=1 (key with buckets.*, files.*, tokens.*);
//   ZARPA_LIVE_ACCESS=1 (key with databases.*, collections.*, attributes.*, documents.*)
import { Databases, Storage, Tokens } from 'node-appwrite';
import { InputFile } from 'node-appwrite/file';
import { describe, expect, test } from 'vitest';
import {
  auth,
  collection,
  createBrowserClient,
  files,
  perm,
  readPublicConfig,
  type RoomMember,
  type RoomSender,
} from '../src/index.js';
import {
  access,
  createGuestClient,
  createServerClient,
  createSessionClient,
  files as serverFiles,
  readServerConfig,
  rooms,
  userFromJwt,
} from '../src/server.js';

const L = process.env;
const live = Boolean(L.ZARPA_LIVE_ENDPOINT && L.ZARPA_LIVE_PROJECT && L.ZARPA_LIVE_DATABASE && L.ZARPA_LIVE_API_KEY);
const env = {
  NEXT_PUBLIC_ZARPA_ENDPOINT: L.ZARPA_LIVE_ENDPOINT,
  NEXT_PUBLIC_ZARPA_PROJECT: L.ZARPA_LIVE_PROJECT,
  NEXT_PUBLIC_ZARPA_DATABASE: L.ZARPA_LIVE_DATABASE,
  SERVER_API_KEY: L.ZARPA_LIVE_API_KEY,
  NEXT_PUBLIC_ZARPA_CLIENT_KEY: L.ZARPA_LIVE_CLIENT_KEY,
};
const suffix = () => Math.random().toString(36).slice(2, 10);
const codeOf = (e: unknown) => (e as { code?: number }).code ?? 0;
const typeOf = (e: unknown) => (e as { type?: string }).type ?? '';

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
    // With a publishable key the handshake carries it as key= (required when the project has requireClientKey on).
    const guest = { config: { endpoint: cfg.endpoint, project: cfg.projectId }, headers: (cfg.clientKey ? { 'X-Zarpa-Client-Key': cfg.clientKey } : {}) as Record<string, string> };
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

  test.skipIf(!L.ZARPA_LIVE_CLIENT_KEY)('the publishable key reaches the engine from browser and server clients', async () => {
    const withKey = readPublicConfig(env);
    const without = { ...withKey };
    delete without.clientKey;
    const required = L.ZARPA_LIVE_REQUIRE_CLIENT_KEY === '1';
    const missing = { databaseId: withKey.databaseId, collectionId: 'zarpa-live-missing' };

    // Guest reads from a server: with the key the engine answers about the collection, not the key.
    const guestErr = await createGuestClient(withKey).databases.listDocuments(missing).catch((e: unknown) => e);
    expect([401, 404]).toContain(codeOf(guestErr));
    expect(typeOf(guestErr)).not.toMatch(/client_key/);
    if (required) {
      const bare = await createGuestClient(without).databases.listDocuments(missing).catch((e: unknown) => e);
      expect(typeOf(bare)).toBe('general_client_key_required');
    }
    // A wrong publishable key is never a silent guest.
    const wrong = await createGuestClient({ ...withKey, clientKey: `zpk_${'0'.repeat(40)}` }).databases.listDocuments(missing).catch((e: unknown) => e);
    expect(typeOf(wrong)).toBe('general_client_key_invalid');

    // Browser client and SSR session client: signed out / bad session, but past the key check.
    const browserErr = await createBrowserClient(withKey).account.get().catch((e: unknown) => e);
    expect(codeOf(browserErr)).toBe(401);
    expect(typeOf(browserErr)).not.toMatch(/client_key/);
    const sessionErr = await createSessionClient(withKey, { session: 'not-a-session' }).account.get().catch((e: unknown) => e);
    expect(codeOf(sessionErr)).toBe(401);
    expect(typeOf(sessionErr)).not.toMatch(/client_key/);
    await expect(userFromJwt(withKey, 'eyJhbGciOiJIUzI1NiJ9.e30.forged')).resolves.toBeNull();
  });

  test.skipIf(!L.ZARPA_LIVE_OAUTH_SUCCESS)('the OAuth2 start URL is accepted by the engine route', async () => {
    const { client } = createBrowserClient(readPublicConfig(env));
    const { url, state } = auth.oauthUrl(client, 'google', { success: L.ZARPA_LIVE_OAUTH_SUCCESS!, failure: L.ZARPA_LIVE_OAUTH_SUCCESS! });
    const res = await fetch(url, { redirect: 'manual' });
    const body = res.status >= 400 ? ((await res.json().catch(() => ({}))) as { type?: string }) : {};
    // 301 to Google when the provider is set up; otherwise the provider refusal, never a
    // parameter, URL or publishable-key error (those would mean the SDK built it wrong).
    expect(
      res.status === 301 || ['project_provider_disabled', 'general_service_disabled'].includes(body.type ?? ''),
      `${res.status} ${body.type}`,
    ).toBe(true);
    if (res.status === 301) expect(res.headers.get('location')).toMatch(/^https:\/\/accounts\.google\.com\//);
    expect(state.length).toBe(43);
  });

  test.skipIf(!L.ZARPA_LIVE_FILES)('file token links and signed URLs open one file; revoke kills signed links', async () => {
    const cfg = readServerConfig(env);
    const sc = createServerClient(cfg);
    const bucketId = `sdklive${suffix()}`;
    const storage = new Storage(sc.client);
    await storage.createBucket({ bucketId, name: 'sdk live', permissions: [], fileSecurity: false });
    try {
      const file = await storage.createFile({ bucketId, fileId: 'f1', file: InputFile.fromBuffer(new TextEncoder().encode('hello zarpa'), 'hello.txt') });
      // A guest cannot read it without a link.
      expect((await fetch(`${cfg.endpoint}/storage/buckets/${bucketId}/files/${file.$id}/view?project=${cfg.projectId}`)).status).not.toBe(200);

      const token = await new Tokens(sc.client).createFileToken({ bucketId, fileId: file.$id });
      const viaToken = await fetch(files.tokenUrl(readPublicConfig(env), { bucketId, fileId: file.$id, token }));
      expect(viaToken.status).toBe(200);
      expect(await viaToken.text()).toBe('hello zarpa');

      const signed = await serverFiles.signedUrl(sc, { bucketId, fileId: file.$id, mode: 'download', expiresIn: 120 });
      const viaSigned = await fetch(signed.url);
      expect(viaSigned.status).toBe(200);
      expect(await viaSigned.text()).toBe('hello zarpa');
      await serverFiles.revokeSignedUrls(sc, { bucketId, fileId: file.$id });
      expect((await fetch(signed.url)).status).toBe(401);
    } finally {
      await storage.deleteBucket({ bucketId }).catch(() => {});
    }
  });

  test.skipIf(!L.ZARPA_LIVE_ACCESS)('column rules hide an attribute from guests; org presets are accepted', async () => {
    const cfg = readServerConfig(env);
    const sc = createServerClient(cfg);
    const databases = new Databases(sc.client);
    const databaseId = `sdklive${suffix()}`;
    const collectionId = 'people';
    await databases.create({ databaseId, name: 'sdk live' });
    try {
      await databases.createCollection({ databaseId, collectionId, name: 'people', permissions: ['read("any")'], documentSecurity: true });
      for (const key of ['name', 'phone']) await databases.createStringAttribute({ databaseId, collectionId, key, size: 64, required: false });
      for (let i = 0; i < 100; i++) {
        const attrs = await Promise.all(['name', 'phone'].map((key) => databases.getAttribute({ databaseId, collectionId, key }) as Promise<{ status: string }>));
        if (attrs.every((a) => a.status === 'available')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const set = await access(sc).set({ databaseId, collectionId }, { phone: { read: [access.updaters], write: [access.updaters] } });
      expect(set.phone).toEqual({ read: ['$update'], write: ['$update'] });
      await expect(access(sc).get({ databaseId, collectionId })).resolves.toMatchObject({ phone: { read: ['$update'] } });

      const doc = await databases.createDocument({
        databaseId,
        collectionId,
        documentId: 'd1',
        data: { name: 'Ana', phone: '+593 99 000 0000' },
        permissions: perm.merge(perm.org('acme', { read: 'staff', write: 'admin' }), perm.owner('u1')),
      });
      expect(doc.$permissions).toEqual(expect.arrayContaining(['read("team:acme/staff")', 'update("team:acme/admin")', 'delete("user:u1")']));
      const seen = (await createGuestClient(readPublicConfig(env)).databases.getDocument({ databaseId, collectionId, documentId: 'd1' })) as Record<string, unknown>;
      expect(seen.name).toBe('Ana');
      expect(seen).not.toHaveProperty('phone');
    } finally {
      await databases.delete({ databaseId }).catch(() => {});
    }
  });
});
