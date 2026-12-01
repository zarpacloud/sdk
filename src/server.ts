// Server-only entry ("@zarpa/sdk/server"). Holds the API key path; package.json
// maps browser builds of this entry to server-browser.js.
import { Client, Databases, Storage, Teams, Users } from 'node-appwrite';
import { normalizeEndpoint, readPublicConfig, required, type EnvLike, type ZarpaPublicConfig } from './config.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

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

/**
 * Server-side client that acts as an anonymous visitor: no key, no session.
 * Public pages read through it so the engine itself hides what a visitor
 * may not see (drafts, private rows), instead of the app filtering
 * key-level reads. Its `client` refuses every credential setter (`setKey`,
 * `setJWT`, `setSession`, `setBearer`, and `addHeader` with an auth header),
 * so a cached guest client can never turn into an authenticated one.
 */
export interface ZarpaGuestClient {
  client: Client;
  databases: Databases;
  storage: Storage;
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

// Headers that would make a guest request act as someone (lower-cased).
const AUTH_HEADER = /^(x-appwrite-(key|jwt|session|impersonate-.*)|authorization|cookie)$/;

/** Pins `client` as a guest: every way to attach a credential throws. */
function lockGuest(client: Client): Client {
  const refuse = (what: string) => () => {
    throw new ZarpaConfigError(`The guest client cannot ${what}; use createServerClient for key access.`);
  };
  const pin = (name: string, value: unknown) =>
    Object.defineProperty(client, name, { value, writable: false, configurable: false, enumerable: false });
  pin('setKey', refuse('carry an API key'));
  pin('setJWT', refuse('carry a JWT'));
  pin('setSession', refuse('carry a session'));
  pin('setBearer', refuse('carry a bearer token'));
  const addHeader = client.addHeader.bind(client);
  pin('addHeader', (header: string, value: string) => {
    if (AUTH_HEADER.test(String(header).toLowerCase())) refuse(`send the ${header} header`)();
    return addHeader(header, value);
  });
  return client;
}

/**
 * node-appwrite client for server code that must read **as a visitor**
 * (public pages, sitemaps, feeds): it sends only the project id, never a
 * key, session or JWT, so the engine applies the same permissions it would
 * to an anonymous browser. Refuses a config that carries `apiKey` (such as
 * the object from readServerConfig): build it from readPublicConfig.
 */
export function createGuestClient(cfg: ZarpaPublicConfig): ZarpaGuestClient {
  // `in` also sees the prototype getter of readServerConfig's object.
  if ('apiKey' in cfg) {
    throw new ZarpaConfigError(
      'createGuestClient got a config with apiKey; pass readPublicConfig(...) instead. Guest reads must not carry the project key.',
    );
  }
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  const client = lockGuest(new Client().setEndpoint(endpoint).setProject(cfg.projectId));
  return Object.freeze({ client, databases: new Databases(client), storage: new Storage(client) });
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
