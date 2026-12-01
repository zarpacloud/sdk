// Server-only entry ("@zarpa/sdk/server"). Holds the API key path; package.json
// maps browser builds of this entry to server-browser.js.
import { Client, Databases, Storage, Teams, Users } from 'node-appwrite';
import { normalizeEndpoint, readPublicConfig, required, type EnvLike, type ZarpaPublicConfig } from './config.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';
import { rooms as clientRooms } from './rooms.js';
import { roomsServer } from './rooms-server.js';

export { createGuestClient, guestHeaders } from './guest.js';
export type { GuestDatabases, GuestStorage, ZarpaGuestClient } from './guest.js';
export type { LiveRoom, RoomsServer, RoomsServerClientLike } from './rooms-server.js';

/**
 * `rooms.join` and `rooms.leaveAll` (as in the browser entry, for Node
 * clients such as bots) plus `rooms.server(client)`: the server authority
 * API (send as the server, set state, kick, close, read live members).
 */
export const rooms = Object.freeze({ ...clientRooms, server: roomsServer });

export interface ZarpaServerConfig extends ZarpaPublicConfig {
  readonly apiKey: string;
}

export interface ZarpaServerClient {
  client: Client;
  databases: Databases;
  users: Users;
  storage: Storage;
  /** Needs `teams.read`/`teams.write` on the key (declared in `zarpa.json` `serverKey.scopes`). */
  teams: Teams;
}


export interface ZarpaUser {
  id: string;
  email: string;
  name: string;
  /**
   * The user's engine labels (each also the role `label:<name>`). Only a
   * server key can set them, never the user, so `labels.includes('admin')`
   * is a safe admin gate (ruling P2-C11).
   */
  labels: string[];
}

// The engine's label rule (Appwrite `users.updateLabels`).
const LABEL_RE = /^[A-Za-z0-9]{1,36}$/;

/**
 * The config returned by readServerConfig. The key sits in a private field
 * behind a prototype getter, so it is not an own property: JSON.stringify,
 * spreads, structuredClone, console.log/util.inspect and React Flight props
 * all see only the public fields (React also warns in development that the
 * prop is not a plain object).
 */
class ServerConfig implements ZarpaServerConfig {
  readonly endpoint: string;
  readonly projectId: string;
  readonly databaseId: string;
  readonly #apiKey: string;

  constructor(pub: ZarpaPublicConfig, apiKey: string) {
    this.endpoint = pub.endpoint;
    this.projectId = pub.projectId;
    this.databaseId = pub.databaseId;
    this.#apiKey = apiKey;
    Object.freeze(this);
  }

  get apiKey(): string {
    return this.#apiKey;
  }

  toJSON(): ZarpaPublicConfig {
    return { endpoint: this.endpoint, projectId: this.projectId, databaseId: this.databaseId };
  }

  // util.inspect with `getters: true` would otherwise call the getter and print the key.
  [Symbol.for('nodejs.util.inspect.custom')](): object {
    return { ...this.toJSON(), apiKey: '[redacted]' };
  }
}

/**
 * Public config plus `ZARPA_API_KEY`. Refuses `NEXT_PUBLIC_ZARPA_API_KEY`, which
 * Next.js would ship to browsers. Never pass the result to client components;
 * copying or serializing it keeps only the public fields.
 */
export function readServerConfig(env: EnvLike): ZarpaServerConfig {
  if (env.NEXT_PUBLIC_ZARPA_API_KEY !== undefined) {
    throw new ZarpaConfigError(
      'NEXT_PUBLIC_ZARPA_API_KEY is set: Next.js sends every NEXT_PUBLIC_ variable to the browser. Remove it, use ZARPA_API_KEY, and rotate the key.',
    );
  }
  return new ServerConfig(readPublicConfig(env), required(env, 'ZARPA_API_KEY'));
}

/** node-appwrite client authenticated with the project key. Throws in a browser. */
export function createServerClient(cfg: ZarpaServerConfig): ZarpaServerClient {
  if (typeof (globalThis as { window?: unknown }).window !== 'undefined') {
    throw new ZarpaConfigError('createServerClient must not run in a browser: it carries the project API key.');
  }
  if (!cfg.apiKey) {
    throw new ZarpaConfigError(
      'createServerClient got no API key. Pass the object returned by readServerConfig as is; spreading or copying it drops the key on purpose.',
    );
  }
  // Re-checked here: a hand-built config must not send the key over plain http.
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  const client = new Client().setEndpoint(endpoint).setProject(cfg.projectId).setKey(cfg.apiKey);
  return Object.freeze({
    client,
    databases: new Databases(client),
    users: new Users(client),
    storage: new Storage(client),
    teams: new Teams(client),
  });
}

const JWT_TIMEOUT_MS = 10_000;
const JWT_MAX_LENGTH = 4096;
// Three base64url segments; anything else cannot be a JWT the engine issued.
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/**
 * Resolves a browser-issued JWT (`account.createJWT()`) to its user.
 * Returns null for a token that is empty or malformed, or when the engine
 * answers 401 (expired, revoked or forged token). Any other failure is thrown
 * so outages are not mistaken for "logged out". Errors never include the token.
 */
export async function userFromJwt(cfg: ZarpaPublicConfig, jwt: string): Promise<ZarpaUser | null> {
  // Checked before fetch: Headers would reject odd characters with an error that echoes the value.
  if (typeof jwt !== 'string' || jwt.length > JWT_MAX_LENGTH || !JWT_RE.test(jwt)) return null;
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  // Only the project and the JWT: the server key must never ride along here,
  // or the request would act as the project, not as the user.
  const res = await fetch(`${endpoint}/account`, {
    method: 'GET',
    headers: {
      accept: 'application/json',
      'x-appwrite-project': cfg.projectId,
      'x-appwrite-jwt': jwt,
    },
    signal: AbortSignal.timeout(JWT_TIMEOUT_MS),
  });
  if (res.status === 401) {
    // Release the connection now instead of when the body is garbage-collected.
    await res.body?.cancel();
    return null;
  }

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
    labels: Array.isArray(body.labels)
      ? body.labels.filter((l): l is string => typeof l === 'string' && LABEL_RE.test(l))
      : [],
  };
}
