// Server-only entry ("@zarpa/sdk/server"). Holds the API key path; package.json
// maps browser builds of this entry to server-browser.js.
// The clients are the Appwrite Node.js SDK's (the Zarpa API speaks the
// Appwrite protocol), bundled into dist at build time so apps install only
// "@zarpa/sdk". They send the X-Appwrite-* headers the engine accepts.
import { Account, AppwriteException as ZarpaException, Client, Databases, Functions, Messaging, Storage, Teams, Tokens, Users } from 'node-appwrite';
import {
  checkClientKey,
  CLIENT_KEY_HEADER,
  normalizeEndpoint,
  readPublicConfig,
  required,
  type EnvLike,
  type ZarpaPublicConfig,
} from './config.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';
import { files as clientFiles } from './files.js';
import { revokeSignedUrls, signedUrl } from './files-server.js';
import { rooms as clientRooms } from './rooms.js';
import { roomsServer } from './rooms-server.js';

import { createGuestClient as guestClient, type ZarpaGuestClient } from './guest.js';

export { Account, Client, Databases, Functions, Messaging, Storage, Teams, Tokens, Users, ZarpaException };
export { ID, Permission, Query, Role } from 'node-appwrite';
export type { Models } from 'node-appwrite';
/** Builds the `File` that server-side `storage.createFile` takes (from a path, a buffer or text). */
export { InputFile } from 'node-appwrite/file';
/**
 * @deprecated Use {@link ZarpaException}. Kept so apps moving from the
 * Appwrite SDK keep compiling; it is the same class.
 */
export const AppwriteException = ZarpaException;
/** @deprecated Use {@link ZarpaException}. */
export type AppwriteException = ZarpaException;
export { guestHeaders } from './guest.js';
export type { GuestDatabases, GuestStorage, ZarpaGuestClient } from './guest.js';
export type { LiveRoom, RoomsServer, RoomsServerClientLike } from './rooms-server.js';
export type { FilesServerClientLike, SignedUrl, SignedUrlOptions } from './files-server.js';
export { access } from './access-server.js';
export { APP_ENDPOINT_ENV, claimRun, cron } from './claims-server.js';
export type { ClaimOptions, CronJob, CronOptions } from './claims-server.js';
export type { AccessApi, AccessClientLike, AccessTarget, ColumnRule, StoredColumnRule } from './access-server.js';
export { BULK_MAX as DOMAINS_BULK_MAX, domains, DomainsBatchError } from './domains-server.js';
export type {
  BulkResult,
  DnsRecord,
  Domain,
  DomainEvent,
  DomainEventType,
  DomainFunctionEvent,
  DomainItem,
  DomainList,
  DomainsApi,
  DomainsClientLike,
  DomainStatus,
  DomainSummary,
  HostList as WildcardHostList,
  HostsApi as WildcardHostsApi,
  ListOptions as DomainListOptions,
  WildcardHost,
} from './domains-server.js';
export { messaging, e164, RetryBatchError, RETRY_MAX as MESSAGING_RETRY_MAX } from './messaging-server.js';
export type {
  EmailInput,
  Message,
  MessageChannel,
  MessageRecipient,
  MessagingApi,
  MessagingSettings,
  MessagingSettingsInput,
  ResendResult,
  RetryFilter,
  RetryReport,
  RetryResult,
  SkippedRecipient,
  SmsInput,
  SuppressionExplained,
  TextChannelSettings,
  WhatsappInput,
} from './messaging-server.js';
export { createParty, issueRoomTicket, submitScore } from './game-server.js';
export type { Party, RoomTicket, RoomTicketOptions, ScoreInput } from './game-server.js';
export { privacyAdmin } from './privacy-server.js';
export type { Erasure, ErasureCheck, ErasureSummary, PendingUser, PrivacyAdminApi } from './privacy-server.js';
export { tenants } from './tenants.js';
export type { HostInput, Resolved, ResolverOptions, TenantHost, TenantResolver } from './tenants.js';

/**
 * `files.tokenUrl` (as in the browser entry) plus the key-only helpers:
 * `files.signedUrl(client, …)` and `files.revokeSignedUrls(client, …)`.
 */
export const files = Object.freeze({ ...clientFiles, signedUrl, revokeSignedUrls });

/**
 * `rooms.join` and `rooms.leaveAll` (as in the browser entry, for Node
 * clients such as bots) plus `rooms.server(client)`: the server authority
 * API (send as the server, set state, kick, close, read live members).
 */
export const rooms = Object.freeze({ ...clientRooms, server: roomsServer });

/** The app identity's variable: the engine sets it in an app with a server. */
export const APP_IDENTITY_ENV = 'ZARPA_APP_IDENTITY';
/** The header the identity travels in. */
export const APP_IDENTITY_HEADER = 'x-zarpa-app';
const APP_IDENTITY_RE = /^zap_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * The app's identity when this code runs as a Zarpa app with a server
 * (`ZARPA_APP_IDENTITY`, set by the engine): sent as `x-zarpa-app`, it
 * tells the engine the calls are the app's own, so its per-address traffic
 * limits do not count all the app's visitors as one address. It grants no
 * permission: each request keeps its own session, JWT, key or guest role.
 * Read from the server environment only; this entry never runs in a
 * browser build (see server-browser.ts). `undefined` when unset or malformed.
 */
export function appIdentity(env: EnvLike = typeof process === 'undefined' ? {} : process.env): string | undefined {
  const v = env[APP_IDENTITY_ENV]?.trim();
  return v && v.length <= 1024 && APP_IDENTITY_RE.test(v) ? v : undefined;
}

/**
 * The guest client (see `createGuestClient` in `guest.ts`), with the app's
 * identity when the server environment has one.
 */
export function createGuestClient(cfg: ZarpaPublicConfig): ZarpaGuestClient {
  const id = appIdentity();
  return guestClient(cfg, id === undefined ? {} : { appIdentity: id });
}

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
  // `declare`: no own property unless set, so configs without a key keep their exact shape.
  declare readonly clientKey?: string;
  readonly #apiKey: string;

  constructor(pub: ZarpaPublicConfig, apiKey: string) {
    this.endpoint = pub.endpoint;
    this.projectId = pub.projectId;
    this.databaseId = pub.databaseId;
    // Public by design; kept so server code can pass it on to session clients.
    if (pub.clientKey !== undefined) this.clientKey = pub.clientKey;
    this.#apiKey = apiKey;
    Object.freeze(this);
  }

  get apiKey(): string {
    return this.#apiKey;
  }

  toJSON(): ZarpaPublicConfig {
    const pub: ZarpaPublicConfig = { endpoint: this.endpoint, projectId: this.projectId, databaseId: this.databaseId };
    if (this.clientKey !== undefined) pub.clientKey = this.clientKey;
    return pub;
  }

  // util.inspect with `getters: true` would otherwise call the getter and print the key.
  [Symbol.for('nodejs.util.inspect.custom')](): object {
    return { ...this.toJSON(), apiKey: '[redacted]' };
  }
}

/** The server key's variable. */
const SERVER_KEY_ENV = 'SERVER_API_KEY';
/**
 * Its earlier name, still read when SERVER_API_KEY is not set. Deprecated:
 * the engine reserves the ZARPA_ prefix, so a deployed site cannot hold it.
 */
const LEGACY_SERVER_KEY_ENV = 'ZARPA_API_KEY';
/** Names Next.js would ship to every browser. */
const PUBLIC_KEY_ENVS = ['NEXT_PUBLIC_SERVER_API_KEY', 'NEXT_PUBLIC_ZARPA_API_KEY'];

/**
 * Public config plus the server key: `SERVER_API_KEY`, else the deprecated
 * `ZARPA_API_KEY`. Refuses `NEXT_PUBLIC_SERVER_API_KEY` and
 * `NEXT_PUBLIC_ZARPA_API_KEY`, which Next.js would ship to browsers. Never
 * pass the result to client components; copying or serializing it keeps only
 * the public fields.
 */
export function readServerConfig(env: EnvLike): ZarpaServerConfig {
  const leaked = PUBLIC_KEY_ENVS.find((name) => env[name] !== undefined);
  if (leaked !== undefined) {
    throw new ZarpaConfigError(
      `${leaked} is set: Next.js sends every NEXT_PUBLIC_ variable to the browser. Remove it, use ${SERVER_KEY_ENV}, and rotate the key.`,
    );
  }
  // The legacy name counts only when the new one is absent or blank, so a
  // missing key is always reported as SERVER_API_KEY.
  const legacy = !env[SERVER_KEY_ENV]?.trim() && Boolean(env[LEGACY_SERVER_KEY_ENV]?.trim());
  const name = legacy ? LEGACY_SERVER_KEY_ENV : SERVER_KEY_ENV;
  const apiKey = required(env, name);
  if (apiKey.startsWith('zpk_')) {
    throw new ZarpaConfigError(
      `${name} holds a publishable key (zpk_…). Server code needs a secret key (zk_…) here; the publishable key goes in NEXT_PUBLIC_ZARPA_CLIENT_KEY.`,
    );
  }
  return new ServerConfig(readPublicConfig(env), apiKey);
}

/**
 * node-appwrite client authenticated with the project key. Throws in a
 * browser. It does not send the publishable key: requests with a secret key
 * never need one, and sending it would charge the app's per-key rate limit
 * for backend work. Guest and user requests from a server use
 * `createGuestClient`, `createSessionClient` or `userFromJwt`, which do.
 */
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
  const id = appIdentity();
  if (id !== undefined) client.addHeader(APP_IDENTITY_HEADER, id);
  return Object.freeze({
    client,
    databases: new Databases(client),
    users: new Users(client),
    storage: new Storage(client),
    teams: new Teams(client),
  });
}

export interface ZarpaSessionClient {
  client: Client;
  account: Account;
  databases: Databases;
  storage: Storage;
  teams: Teams;
}

/**
 * node-appwrite client that acts as one signed-in user, for server-side
 * rendering and route handlers: the user's session secret (the
 * `a_session_<project>` cookie value) or a JWT, never a key. Sends the
 * publishable key when the config has one, so it keeps working when the
 * project turns `requireClientKey` on. Refuses a config with `apiKey`.
 */
export function createSessionClient(cfg: ZarpaPublicConfig, auth: { session: string } | { jwt: string }): ZarpaSessionClient {
  if ('apiKey' in cfg) {
    throw new ZarpaConfigError(
      'createSessionClient got a config with apiKey; pass readPublicConfig(...) instead. A user request must not carry the project key.',
    );
  }
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  const client = new Client().setEndpoint(endpoint).setProject(cfg.projectId);
  const session = 'session' in auth ? auth.session : undefined;
  const jwt = 'jwt' in auth ? auth.jwt : undefined;
  if (typeof session === 'string' && session.length > 0) client.setSession(session);
  else if (typeof jwt === 'string' && jwt.length > 0) client.setJWT(jwt);
  else throw new ZarpaConfigError('createSessionClient needs { session } or { jwt } with a value.');
  if (cfg.clientKey !== undefined) client.addHeader(CLIENT_KEY_HEADER, checkClientKey(cfg.clientKey, 'clientKey'));
  const id = appIdentity();
  if (id !== undefined) client.addHeader(APP_IDENTITY_HEADER, id);
  return Object.freeze({
    client,
    account: new Account(client),
    databases: new Databases(client),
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
  // Only the project, the JWT and the publishable key: the server key must
  // never ride along here, or the request would act as the project, not as the user.
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-appwrite-project': cfg.projectId,
    'x-appwrite-jwt': jwt,
  };
  if (cfg.clientKey !== undefined) headers[CLIENT_KEY_HEADER.toLowerCase()] = checkClientKey(cfg.clientKey, 'clientKey');
  const id = appIdentity();
  if (id !== undefined) headers[APP_IDENTITY_HEADER] = id;
  const res = await fetch(`${endpoint}/account`, {
    method: 'GET',
    headers,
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
