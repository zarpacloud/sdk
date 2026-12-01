// Runs against a real engine only when the ZARPA_LIVE_* variables are set
// (for example from a project created by `zarpa init` on the dev stack):
//   ZARPA_LIVE_ENDPOINT, ZARPA_LIVE_PROJECT, ZARPA_LIVE_DATABASE, ZARPA_LIVE_API_KEY
//   optional: ZARPA_LIVE_COLLECTION, ZARPA_LIVE_DEMO_EMAIL + ZARPA_LIVE_DEMO_PASSWORD
import { describe, expect, test } from 'vitest';
import { collection, createBrowserClient, readPublicConfig } from '../src/index.js';
import { createGuestClient, createServerClient, readServerConfig, userFromJwt } from '../src/server.js';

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
});
