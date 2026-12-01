// Browser-safe entry. Nothing reachable from here may touch server keys or
// node-appwrite; server helpers live in "@zarpa/sdk/server".
import { Account, Client, Databases, Storage } from 'appwrite';
import { ZarpaConfigError } from './errors.js';
import { normalizeEndpoint, type ZarpaPublicConfig } from './config.js';

export { ID, Permission, Query, Role } from 'appwrite';
export type { Models } from 'appwrite';
export { readPublicConfig, normalizeEndpoint, PUBLIC_ENV } from './config.js';
export type { EnvLike, ZarpaPublicConfig } from './config.js';
export { collection } from './collection.js';
export type { DatabasesLike, Doc, ListAllOptions, TypedCollection, UpTo } from './collection.js';
export { RoomErrorCode, ZarpaConfigError, ZarpaError, ZarpaRoomError, ZarpaUnavailableError } from './errors.js';
export type { ZarpaFeature } from './errors.js';
export { rooms } from './rooms.js';
export type {
  ClientLike,
  Room,
  RoomJoinOptions,
  RoomMember,
  RoomPresenceChange,
  RoomSendOptions,
  RoomSender,
  RoomStateChange,
  RoomStateSnapshot,
  RoomStatus,
  ServerSender,
  WebSocketCtor,
  WebSocketLike,
} from './rooms.js';
export { search } from './search.js';
export type { SearchHit, SearchRequest } from './search.js';

export interface ZarpaBrowserClient {
  client: Client;
  account: Account;
  databases: Databases;
  storage: Storage;
}

/** Appwrite web client for the configured project. Uses the visitor's session, never a key. */
export function createBrowserClient(cfg: ZarpaPublicConfig): ZarpaBrowserClient {
  if ('apiKey' in cfg) {
    // A server config passed here would put the key into client-side code.
    throw new ZarpaConfigError('createBrowserClient got a config with apiKey; pass readPublicConfig(...) instead.');
  }
  // Re-checked here: a hand-built config must not talk to a remote host over plain http.
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  const client = new Client().setEndpoint(endpoint).setProject(cfg.projectId);
  return { client, account: new Account(client), databases: new Databases(client), storage: new Storage(client) };
}
