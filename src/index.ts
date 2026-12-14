// Browser-safe entry. Nothing reachable from here may touch server keys or
// node-appwrite; server helpers live in "@zarpa/sdk/server".
// The Zarpa API speaks the Appwrite protocol, so the clients below are the
// Appwrite web SDK's, bundled into dist at build time: apps install only
// "@zarpa/sdk". They send the X-Appwrite-* headers the engine accepts.
import { Account, AppwriteException as ZarpaException, Client, Databases, Functions, Storage, Teams } from 'appwrite';
import { ZarpaConfigError } from './errors.js';
import { checkClientKey, CLIENT_KEY_HEADER, normalizeEndpoint, type ZarpaPublicConfig } from './config.js';

export { Account, Client, Databases, Functions, Storage, Teams, ZarpaException };
export { ID, Permission, Query, Role } from 'appwrite';
export type { Models } from 'appwrite';
/**
 * @deprecated Use {@link ZarpaException}. Kept so apps moving from the
 * Appwrite SDK keep compiling; it is the same class.
 */
export const AppwriteException = ZarpaException;
/** @deprecated Use {@link ZarpaException}. */
export type AppwriteException = ZarpaException;
export { readPublicConfig, normalizeEndpoint, PUBLIC_ENV, CLIENT_KEY_HEADER } from './config.js';
export { applyClientKey } from './client-key.js';
export type { HeadersClientLike } from './client-key.js';
export { auth } from './auth.js';
export type { AccountLike, CompleteOAuthOptions, OAuthClientLike, OAuthProvider, OAuthStart, OAuthUrlOptions } from './auth.js';
export { perm } from './perm.js';
export type { OrgAccess, OrgPermissionOptions } from './perm.js';
export { files } from './files.js';
export type {
  FileLinkMode,
  FileRef,
  FileTargetLike,
  PreviewGravity,
  PreviewOptions,
  PreviewOutput,
  TokenUrlOptions,
} from './files.js';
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
  SocketOptions,
  WebSocketCtor,
  WebSocketLike,
} from './rooms.js';
export { game } from './game/index.js';
export type {
  BoardEntry,
  BoardTop,
  EntityFields,
  InputData,
  InputRejection,
  LeaderboardOptions,
  LeaderboardPage,
  Lobby,
  Match,
  MatchJoinOptions,
  Matched,
  PendingInput,
  PredictFn,
  QueueHandle,
  QueueOptions,
  QueueStatus,
  RankResult,
  ScoreEntry,
  WatchOptions,
  WorldChange,
  WorldFrame,
} from './game/index.js';
export { privacy, ReauthRequiredError, REAUTH_REQUIRED, DELETION_PENDING } from './privacy.js';
export type { AccountExport, DeleteAccountOptions, ExportedDocument, ExportedFile } from './privacy.js';
export type { EngineClientInput, EngineClientLike } from './engine-call.js';
export { search } from './search.js';
export { scoreOf } from './search.js';
export type { SearchHit, SearchMetric, SearchRequest } from './search.js';
export { rpc, rpcUrl, RPC_ACTIONS, RPC_MAX_CALLS } from './rpc.js';
export type {
  RpcAction,
  RpcCall,
  RpcClient,
  RpcDocument,
  RpcDomain,
  RpcItem,
  RpcOperator,
  RpcOptions,
  RpcTerm,
  RpcValue,
  RpcSearchParams,
  RpcWriteOptions,
} from './rpc.js';
export { fixOf } from './fix.js';
export type { Fix, FixKind, FixOfOptions } from './fix.js';
export { videos, JWT_HEADER } from './videos.js';
export type {
  AttachJwtOptions,
  EmbedHtmlOptions,
  HeaderPlayerLike,
  HlsLike,
  JwtAccountLike,
  JwtAttachment,
  JwtPlayerLike,
  PlayerUrlOptions,
  ShakaLike,
  ShakaNetworkingEngineLike,
  ShakaRequestFilter,
  VideoTargetLike,
  XhrLike,
} from './videos.js';

export interface ZarpaBrowserClient {
  client: Client;
  account: Account;
  databases: Databases;
  storage: Storage;
}

/**
 * Zarpa web client for the configured project. Uses the visitor's
 * session, never a secret key; sends the publishable key
 * (`X-Zarpa-Client-Key`) when the config has one.
 */
export function createBrowserClient(cfg: ZarpaPublicConfig): ZarpaBrowserClient {
  if ('apiKey' in cfg) {
    // A server config passed here would put the key into client-side code.
    throw new ZarpaConfigError('createBrowserClient got a config with apiKey; pass readPublicConfig(...) instead.');
  }
  // Re-checked here: a hand-built config must not talk to a remote host over plain http.
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  // Refuses a secret key put where the publishable one belongs.
  const clientKey = cfg.clientKey === undefined ? undefined : checkClientKey(cfg.clientKey, 'clientKey');
  const client = new Client().setEndpoint(endpoint).setProject(cfg.projectId);
  if (clientKey) client.headers[CLIENT_KEY_HEADER] = clientKey;
  return { client, account: new Account(client), databases: new Databases(client), storage: new Storage(client) };
}
