// Server-only entry ("@zarpa/sdk/server"). Holds the API key path; package.json
// maps browser builds of this entry to server-browser.js.
import { Client, Databases, Storage, Users } from 'node-appwrite';
import { readPublicConfig, required, type EnvLike, type ZarpaPublicConfig } from './config.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

export interface ZarpaServerConfig extends ZarpaPublicConfig {
  apiKey: string;
}

export interface ZarpaServerClient {
  client: Client;
  databases: Databases;
  users: Users;
  storage: Storage;
}

export interface ZarpaUser {
  id: string;
  email: string;
  name: string;
}

/** Public config plus `ZARPA_API_KEY`. Refuses `NEXT_PUBLIC_ZARPA_API_KEY`, which Next.js would ship to browsers. */
export function readServerConfig(env: EnvLike): ZarpaServerConfig {
  if (env.NEXT_PUBLIC_ZARPA_API_KEY !== undefined) {
    throw new ZarpaConfigError(
      'NEXT_PUBLIC_ZARPA_API_KEY is set: Next.js sends every NEXT_PUBLIC_ variable to the browser. Remove it, use ZARPA_API_KEY, and rotate the key.',
    );
  }
  const pub = readPublicConfig(env);
  return { ...pub, apiKey: required(env, 'ZARPA_API_KEY') };
}

/** node-appwrite client authenticated with the project key. Throws in a browser. */
export function createServerClient(cfg: ZarpaServerConfig): ZarpaServerClient {
  if (typeof (globalThis as { window?: unknown }).window !== 'undefined') {
    throw new ZarpaConfigError('createServerClient must not run in a browser: it carries the project API key.');
  }
  if (!cfg.apiKey) throw new ZarpaConfigError('ZARPA_API_KEY is not set.');
  const client = new Client().setEndpoint(cfg.endpoint).setProject(cfg.projectId).setKey(cfg.apiKey);
  return { client, databases: new Databases(client), users: new Users(client), storage: new Storage(client) };
}

const JWT_TIMEOUT_MS = 10_000;

/**
 * Resolves a browser-issued JWT (`account.createJWT()`) to its user.
 * Returns null when the engine answers 401 (expired, revoked or forged token);
 * any other failure is thrown so outages are not mistaken for "logged out".
 */
export async function userFromJwt(cfg: ZarpaPublicConfig, jwt: string): Promise<ZarpaUser | null> {
  if (!jwt) return null;
  // Only the project and the JWT: the server key must never ride along here,
  // or the request would act as the project, not as the user.
  const res = await fetch(`${cfg.endpoint}/account`, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'x-appwrite-project': cfg.projectId,
      'x-appwrite-jwt': jwt,
    },
    signal: AbortSignal.timeout(JWT_TIMEOUT_MS),
  });
  if (res.status === 401) return null;

  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok) {
    const opts: { status: number; type?: string } = { status: res.status };
    if (typeof body?.type === 'string') opts.type = body.type;
    throw new ZarpaError(`userFromJwt: the engine answered ${res.status}.`, opts);
  }
  if (!body || typeof body.$id !== 'string') {
    throw new ZarpaError('userFromJwt: the engine answered without a user.', { status: res.status });
  }
  return {
    id: body.$id,
    email: typeof body.email === 'string' ? body.email : '',
    name: typeof body.name === 'string' ? body.name : '',
  };
}
