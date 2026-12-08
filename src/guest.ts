// Guest (visitor) reads for server code, ruling P2-C13. Deliberately not a
// node-appwrite Client: a Client can be handed a credential in many ways
// (setKey, setSession, setCookie, addHeader, client.headers, impersonation),
// and one call on a cached instance would make every later "guest" read run
// as someone. Here every request is built from a fixed allowlist of headers
// at send time, against an endpoint fixed at creation, and nothing in the
// returned object can be reconfigured.
import { AppwriteException, type Models } from 'node-appwrite';
import { checkClientKey, CLIENT_KEY_HEADER, normalizeEndpoint, type ZarpaPublicConfig } from './config.js';
import { ZarpaConfigError } from './errors.js';

type Target = { databaseId: string; collectionId: string };
type FileRef = { bucketId: string; fileId: string };

/**
 * The document reads a public page needs, object-style like `Databases`, so
 * `collection(guest.databases, …)` works for `get`/`list`/`listAll`/`listUpTo`.
 * Writes always reject without a request: visitors never write (C12).
 */
export interface GuestDatabases {
  getDocument(params: Target & { documentId: string; queries?: string[] }): Promise<Models.Document>;
  listDocuments(params: Target & { queries?: string[] }): Promise<Models.DocumentList<Models.Document>>;
  createDocument(params: unknown): Promise<never>;
  updateDocument(params: unknown): Promise<never>;
  deleteDocument(params: unknown): Promise<never>;
}

/** The file reads a public page needs. */
export interface GuestStorage {
  getFile(params: FileRef): Promise<Models.File>;
  getFileView(params: FileRef): Promise<ArrayBuffer>;
  getFileDownload(params: FileRef): Promise<ArrayBuffer>;
  /** Absolute URL a browser may load directly (`<img src>`): works only for files guests may read. */
  fileViewUrl(params: FileRef): string;
  /** Like `fileViewUrl`, served as an attachment. */
  fileDownloadUrl(params: FileRef): string;
}

/**
 * Server-side reads as an anonymous visitor: no key, session, cookie or
 * JWT can ever ride along, so the engine applies exactly the permissions it
 * applies to an anonymous browser (drafts and private rows stay hidden).
 * There is no raw client: the object is frozen and its endpoint fixed.
 */
export interface ZarpaGuestClient {
  readonly databases: GuestDatabases;
  readonly storage: GuestStorage;
}

/** Appwrite response format the documents are shaped for (as node-appwrite sends it). */
const RESPONSE_FORMAT = '2.7.2';
const TIMEOUT_MS = 15_000;
/**
 * The only header names a guest request may carry; any other name is
 * dropped at send time. Credentials (key, JWT, session, impersonation,
 * cookie, X-Fallback-Cookies, Authorization) are therefore never sent. The
 * publishable key is not a credential: it never changes who the request is.
 */
const ALLOWED_HEADERS = new Set([
  'accept',
  'x-appwrite-project',
  'x-appwrite-response-format',
  CLIENT_KEY_HEADER.toLowerCase(),
  // The app's identity (not a credential: it never changes who the request is).
  'x-zarpa-app',
]);

/** Keeps only allowlisted header names (case-insensitive). Exported for tests. */
export function guestHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (ALLOWED_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  }
  return out;
}

const seg = (what: string, v: unknown): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 255) {
    throw new ZarpaConfigError(`guest client: ${what} must be a non-empty string.`);
  }
  return encodeURIComponent(v);
};

const readOnly = () => Promise.reject(new ZarpaConfigError('The guest client is read-only: visitors never write. Write through a server route with the key.'));

/**
 * The guest client for `cfg` (the public config: endpoint, project). Refuses
 * a config that carries `apiKey`, such as the object from readServerConfig.
 */
export function createGuestClient(cfg: ZarpaPublicConfig, opts: { appIdentity?: string } = {}): ZarpaGuestClient {
  // `in` also sees the prototype getter of readServerConfig's object.
  if ('apiKey' in cfg) {
    throw new ZarpaConfigError(
      'createGuestClient got a config with apiKey; pass readPublicConfig(...) instead. Guest reads must not carry the project key.',
    );
  }
  // Fixed here, for the life of the client: https unless loopback.
  const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
  const project = seg('projectId', cfg.projectId);
  const projectId = cfg.projectId;
  // Fixed at creation too; a secret key put here is refused.
  const clientKey = cfg.clientKey === undefined ? undefined : checkClientKey(cfg.clientKey, 'clientKey');
  // Fixed at creation (the server entry passes ZARPA_APP_IDENTITY).
  const appIdentity = opts.appIdentity;

  async function send(path: string, query: string[] | undefined, as: 'json' | 'bytes'): Promise<any> {
    const url = new URL(`${endpoint}${path}`);
    for (const q of query ?? []) url.searchParams.append('queries[]', q);
    const base: Record<string, string> = {
      accept: as === 'json' ? 'application/json' : '*/*',
      'x-appwrite-project': projectId,
      'x-appwrite-response-format': RESPONSE_FORMAT,
    };
    if (clientKey) base[CLIENT_KEY_HEADER.toLowerCase()] = clientKey;
    if (appIdentity) base['x-zarpa-app'] = appIdentity;
    const headers = guestHeaders(base);
    // Never follow a redirect: it could lead anywhere, and the engine sends none for reads.
    const res = await fetch(url, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let body: { message?: unknown; type?: unknown } = {};
      try {
        body = JSON.parse(text) as typeof body;
      } catch {
        // Not JSON: keep the status alone.
      }
      const message = typeof body.message === 'string' ? body.message : `The engine answered ${res.status}.`;
      throw new AppwriteException(message, res.status, typeof body.type === 'string' ? body.type : '', text);
    }
    return as === 'json' ? res.json() : res.arrayBuffer();
  }

  const docPath = (p: Target) => `/databases/${seg('databaseId', p.databaseId)}/collections/${seg('collectionId', p.collectionId)}/documents`;
  const filePath = (p: FileRef) => `/storage/buckets/${seg('bucketId', p.bucketId)}/files/${seg('fileId', p.fileId)}`;
  const fileUrl = (p: FileRef, kind: 'view' | 'download') => `${endpoint}${filePath(p)}/${kind}?project=${project}`;

  const databases: GuestDatabases = Object.freeze({
    getDocument: async (p: Target & { documentId: string; queries?: string[] }) =>
      send(`${docPath(p)}/${seg('documentId', p.documentId)}`, p.queries, 'json'),
    listDocuments: async (p: Target & { queries?: string[] }) => send(docPath(p), p.queries, 'json'),
    createDocument: readOnly,
    updateDocument: readOnly,
    deleteDocument: readOnly,
  });
  const storage: GuestStorage = Object.freeze({
    getFile: async (p: FileRef) => send(filePath(p), undefined, 'json'),
    getFileView: async (p: FileRef) => send(`${filePath(p)}/view`, undefined, 'bytes'),
    getFileDownload: async (p: FileRef) => send(`${filePath(p)}/download`, undefined, 'bytes'),
    fileViewUrl: (p: FileRef) => fileUrl(p, 'view'),
    fileDownloadUrl: (p: FileRef) => fileUrl(p, 'download'),
  });
  return Object.freeze({ databases, storage });
}
