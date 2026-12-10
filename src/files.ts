// File links (gap 2). Browser-safe: `tokenUrl` turns a file token's secret
// (Appwrite `Tokens.createFileToken`, made on your server) into a link an
// `<img>` or a download button can use. Stateless signed URLs need a key
// and live in "@zarpa/sdk/server" (`files.signedUrl`).
import { normalizeEndpoint } from './config.js';
import { ZarpaConfigError } from './errors.js';

export type FileLinkMode = 'view' | 'download' | 'preview';

export type PreviewGravity =
  | 'center'
  | 'top-left'
  | 'top'
  | 'top-right'
  | 'left'
  | 'right'
  | 'bottom-left'
  | 'bottom'
  | 'bottom-right';

export type PreviewOutput = 'jpg' | 'jpeg' | 'png' | 'webp' | 'gif' | 'avif' | 'heic';

/** The preview parameters a link may carry (mode `preview` only). The engine checks the ranges. */
export interface PreviewOptions {
  width?: number;
  height?: number;
  gravity?: PreviewGravity;
  quality?: number;
  output?: PreviewOutput;
}

export interface FileRef {
  bucketId: string;
  fileId: string;
}

export interface TokenUrlOptions extends FileRef, PreviewOptions {
  /** The token's `secret` (a JWT), or the token model itself. */
  token: string | { secret: string };
  /** Default `view`. */
  mode?: FileLinkMode;
}

/** A client (`config.endpoint`, `config.project`) or a public config (`endpoint`, `projectId`). */
export type FileTargetLike = { config: { endpoint: string; project: string } } | { endpoint: string; projectId: string };

const PREVIEW_KEYS = ['width', 'height', 'gravity', 'quality', 'output'] as const;
const MODES: readonly FileLinkMode[] = ['view', 'download', 'preview'];
// Three base64url segments, as the engine issues file token secrets.
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export function segment(what: string, v: unknown): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 255) {
    throw new ZarpaConfigError(`files: ${what} must be a non-empty string.`);
  }
  return encodeURIComponent(v);
}

export function modeOf(mode: unknown): FileLinkMode {
  if (mode === undefined) return 'view';
  if (!MODES.includes(mode as FileLinkMode)) throw new ZarpaConfigError('files: mode must be view, download or preview.');
  return mode as FileLinkMode;
}

/** The preview pairs present in `opts`, in the engine's canonical order; refused outside mode `preview`. */
export function previewPairs(opts: PreviewOptions, mode: FileLinkMode): [string, string][] {
  const pairs: [string, string][] = [];
  for (const k of PREVIEW_KEYS) {
    const v = opts[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' && typeof v !== 'number') throw new ZarpaConfigError(`files: ${k} must be a string or a number.`);
    pairs.push([k, String(v)]);
  }
  if (pairs.length && mode !== 'preview') {
    throw new ZarpaConfigError('files: width, height, gravity, quality and output need mode "preview".');
  }
  return pairs;
}

function targetOf(t: FileTargetLike): { endpoint: string; project: string } {
  return 'config' in t ? { endpoint: t.config.endpoint, project: t.config.project } : { endpoint: t.endpoint, project: t.projectId };
}

/**
 * A link that opens one file with a file token
 * (`/v1/storage/buckets/<b>/files/<f>/<mode>?project=&token=`). Anyone who
 * holds it reads that file until the token expires or is deleted, so treat
 * it like a password: send it only to who should see the file. No request
 * is made; file reads need no publishable key.
 */
export function tokenUrl(target: FileTargetLike, opts: TokenUrlOptions): string {
  const secret = typeof opts.token === 'string' ? opts.token : opts.token?.secret;
  if (typeof secret !== 'string' || secret.length > 4096 || !JWT_RE.test(secret)) {
    // Never echo the value: it is a credential.
    throw new ZarpaConfigError('files.tokenUrl: token must be a file token secret (the `secret` of Tokens.createFileToken).');
  }
  const mode = modeOf(opts.mode);
  const pairs = previewPairs(opts, mode);
  const t = targetOf(target);
  const endpoint = normalizeEndpoint(t.endpoint, 'endpoint');
  const url = new URL(`${endpoint}/storage/buckets/${segment('bucketId', opts.bucketId)}/files/${segment('fileId', opts.fileId)}/${mode}`);
  url.searchParams.append('project', t.project);
  for (const [k, v] of pairs) url.searchParams.append(k, v);
  url.searchParams.append('token', secret);
  return url.toString();
}

/** Browser-safe file link helpers. */
export interface FilesApi {
  /** See {@link tokenUrl}. */
  tokenUrl(target: FileTargetLike, opts: TokenUrlOptions): string;
}

export const files: Readonly<FilesApi> = Object.freeze({ tokenUrl });
