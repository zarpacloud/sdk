// Stateless signed file URLs (gap 2, S3). Server-only: the engine signs a
// link only for a key with `tokens.write`, so these helpers run with one and
// are exported from "@zarpa/sdk/server", never from the browser entry.
import { ZarpaError } from './errors.js';
import { modeOf, previewPairs, segment, type FileLinkMode, type FileRef, type PreviewOptions } from './files.js';

/** The part of a node-appwrite `Client` used here (`createServerClient(...).client`). */
export interface FilesServerClientLike {
  config: { endpoint: string; project: string };
  call(method: string, url: URL, headers?: Record<string, string>, params?: Record<string, unknown>): Promise<unknown>;
}

export interface SignedUrlOptions extends FileRef, PreviewOptions {
  /** Seconds the link works: 60 to 604 800 (7 days). Default 3 600. */
  expiresIn?: number;
  /** Default `view`. */
  mode?: FileLinkMode;
}

export interface SignedUrl {
  /** Absolute link: the engine route plus `project`, `expires` and `signature`. */
  url: string;
  /** ISO 8601 expiry. */
  expire: string;
}

const MIN_EXPIRES = 60;
const MAX_EXPIRES = 604_800;

function clientOf(c: FilesServerClientLike | { client: FilesServerClientLike }): FilesServerClientLike {
  return 'call' in c ? c : c.client;
}

const headers = (c: FilesServerClientLike): Record<string, string> => ({
  'X-Appwrite-Project': c.config.project,
  accept: 'application/json',
  'content-type': 'application/json',
});

const route = (c: FilesServerClientLike, ref: FileRef, tail: string) =>
  new URL(`${c.config.endpoint}/zarpa/storage/buckets/${segment('bucketId', ref.bucketId)}/files/${segment('fileId', ref.fileId)}/${tail}`);

/**
 * Signs a link to one file (`POST /v1/zarpa/storage/.../signed-url`). The
 * link is a bearer: whoever holds it reads that file until it expires or
 * `revokeSignedUrls` runs. Nothing is stored, so there is nothing to list.
 */
export async function signedUrl(client: FilesServerClientLike | { client: FilesServerClientLike }, opts: SignedUrlOptions): Promise<SignedUrl> {
  const c = clientOf(client);
  const mode = modeOf(opts.mode);
  const body: Record<string, unknown> = { mode };
  if (opts.expiresIn !== undefined) {
    if (!Number.isInteger(opts.expiresIn) || opts.expiresIn < MIN_EXPIRES || opts.expiresIn > MAX_EXPIRES) {
      throw new ZarpaError(`files.signedUrl: expiresIn must be a whole number of seconds from ${MIN_EXPIRES} to ${MAX_EXPIRES}.`);
    }
    body.expiresIn = opts.expiresIn;
  }
  for (const [k, v] of previewPairs(opts, mode)) body[k] = opts[k as keyof PreviewOptions] ?? v;
  const r = (await c.call('POST', route(c, opts, 'signed-url'), headers(c), body)) as { url?: unknown; expire?: unknown };
  if (typeof r?.url !== 'string' || typeof r.expire !== 'string') {
    throw new ZarpaError('files.signedUrl: the engine answered without a link.');
  }
  // An engine without ZARPA_PUBLIC_ENDPOINT answers a path ("/v1/..."): resolve it on the endpoint's origin.
  return { url: new URL(r.url, c.config.endpoint).toString(), expire: r.expire };
}

/** Every signed link issued for the file so far stops working (`POST .../signed-url/revoke`). File tokens are separate. */
export async function revokeSignedUrls(client: FilesServerClientLike | { client: FilesServerClientLike }, ref: FileRef): Promise<void> {
  const c = clientOf(client);
  await c.call('POST', route(c, ref, 'signed-url/revoke'), headers(c), {});
}
