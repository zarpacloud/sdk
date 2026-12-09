// What an app's users can do with their own account: delete it (with the
// project's grace period), download their data, and take back a deletion
// they regret. Browser-safe: every call runs as the signed-in user (session
// or JWT), never with a key. The key-only side (restore any user, read the
// deletion records) is `privacyAdmin` in "@zarpa/sdk/server".
//
// The Appwrite SDKs have no account deletion method; any client that sends
// `DELETE /v1/account` with the user's session gets the same grace period. This
// helper adds the password for a session that is not recent and a typed error
// for "sign in again".
import { checkClientKey, CLIENT_KEY_HEADER, normalizeEndpoint, type ZarpaPublicConfig } from './config.js';
import { clientOf, MAX_PAGES, sender, type EngineClientInput } from './engine-call.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** The engine's error type when the session is too old to delete or export. */
export const REAUTH_REQUIRED = 'user_reauth_required';
/** The engine's error type at sign-in while the account waits to be deleted. */
export const DELETION_PENDING = 'user_deletion_pending';

/**
 * The session is too old for this step. Ask the user for their password and
 * call again with it, or (an account with no password, signed in with
 * Google or GitHub) sign them in again and retry. `fixOf(err)` gives the
 * engine's fix (`reauth_required`).
 */
export class ReauthRequiredError extends ZarpaError {
  constructor(message: string, opts: { status?: number; cause?: unknown }) {
    super(message, { ...opts, type: REAUTH_REQUIRED });
    this.name = 'ReauthRequiredError';
  }
}

/** One document of a declared collection, as exported. */
export interface ExportedDocument {
  databaseId: string;
  collectionId: string;
  data: Record<string, unknown>;
}

/** A file the user uploaded, as a reference (never its content). */
export interface ExportedFile {
  bucketId: string;
  $id: string;
  name: string;
  sizeOriginal: number;
  /** Where to download it with the user's own session. */
  download: string;
}

/** The user's data. `exportData` returns every page joined; `exportPage` one page. */
export interface AccountExport {
  exportedAt: string;
  /** Profile and preferences. */
  user: Record<string, unknown>;
  sessions: Record<string, unknown>[];
  identities: Record<string, unknown>[];
  memberships: Record<string, unknown>[];
  documents: ExportedDocument[];
  files: ExportedFile[];
  /** Pass to `exportPage` for the next page; `null` on the last one (always `null` from `exportData`). */
  nextCursor: string | null;
}

export interface DeleteAccountOptions {
  /**
   * The user's password, when the session was opened longer ago than the
   * project allows (15 minutes by default). Sent once in the request body;
   * this package never keeps it or puts it in an error.
   */
  password?: string;
}

const PASSWORD_MAX = 256;

function reauthAware(e: unknown): never {
  if (e instanceof ZarpaError && e.type === REAUTH_REQUIRED) {
    const opts: { status?: number; cause?: unknown } = { cause: e.cause };
    if (e.status !== undefined) opts.status = e.status;
    throw new ReauthRequiredError(e.message, opts);
  }
  throw e;
}

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

function page(raw: unknown): AccountExport {
  const r = (raw ?? {}) as Partial<AccountExport>;
  return {
    exportedAt: typeof r.exportedAt === 'string' ? r.exportedAt : '',
    user: r.user && typeof r.user === 'object' ? r.user : {},
    sessions: arr(r.sessions),
    identities: arr(r.identities),
    memberships: arr(r.memberships),
    documents: arr(r.documents),
    files: arr(r.files),
    nextCursor: typeof r.nextCursor === 'string' && r.nextCursor.length > 0 ? r.nextCursor : null,
  };
}

/**
 * Follows `nextCursor` from `first` and joins documents and files; profile,
 * sessions, identities and memberships come from the first page. Stops with
 * an error on a cursor seen before, so a bad answer never loops.
 */
export async function walkExport(first: AccountExport, next: (cursor: string) => Promise<AccountExport>, what: string): Promise<AccountExport> {
  const out: AccountExport = { ...first, documents: [...first.documents], files: [...first.files], nextCursor: null };
  const seen = new Set<string>();
  let cursor = first.nextCursor;
  for (let n = 1; cursor !== null; n++) {
    if (seen.has(cursor) || n >= MAX_PAGES) throw new ZarpaError(`${what}: the export did not end after ${n} pages.`);
    seen.add(cursor);
    const p = await next(cursor);
    out.documents.push(...p.documents);
    out.files.push(...p.files);
    cursor = p.nextCursor;
  }
  return out;
}

async function exportPage(client: EngineClientInput, cursor?: string): Promise<AccountExport> {
  const send = sender(clientOf(client, 'privacy.exportPage'));
  const q: Record<string, unknown> = {};
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) throw new ZarpaConfigError('privacy.exportPage: cursor must be the nextCursor of the previous page.');
    q.cursor = cursor;
  }
  try {
    return page(await send('privacy.exportData', 'GET', 'account/export', q));
  } catch (e) {
    return reauthAware(e);
  }
}

/** The signed-in user's own account (`account`): delete, export, restore. */
export const privacy = Object.freeze({
  /**
   * Asks to delete the signed-in user's account (`DELETE /v1/account`). With
   * the project's grace period the account is locked and every session is
   * closed; the user can take it back until then (`restoreAccount`). With no
   * grace period it is deleted now. Throws {@link ReauthRequiredError} when
   * the session is not recent and no (or a wrong) password was given.
   */
  async deleteAccount(client: EngineClientInput, opts: DeleteAccountOptions = {}): Promise<void> {
    const send = sender(clientOf(client, 'privacy.deleteAccount'));
    const body: Record<string, unknown> = {};
    if (opts.password !== undefined) {
      if (typeof opts.password !== 'string' || opts.password.length === 0 || opts.password.length > PASSWORD_MAX) {
        throw new ZarpaConfigError('privacy.deleteAccount: password must be a non-empty string.');
      }
      body.password = opts.password;
    }
    try {
      await send('privacy.deleteAccount', 'DELETE', 'account', body);
    } catch (e) {
      reauthAware(e);
    }
  },

  /**
   * Everything the project holds about the signed-in user as one object:
   * profile, preferences, sessions, sign-in methods, teams, documents of the
   * collections the project declared and the list of files they uploaded.
   * Walks every page. Same recent-session rule as `deleteAccount`.
   */
  async exportData(client: EngineClientInput): Promise<AccountExport> {
    const first = await exportPage(client);
    return walkExport(first, (c) => exportPage(client, c), 'privacy.exportData');
  },

  /** One page of `exportData` (1 000 documents at most); pass `nextCursor` back for the next. */
  exportPage,

  /**
   * Takes back a deletion request during the grace period, with the
   * account's email and password (`POST /v1/zarpa/account/restore`). Opens no
   * session: sign in afterwards. Needs no session, so it takes the public
   * config. A wrong password gets the same answer as an unknown email.
   */
  async restoreAccount(cfg: ZarpaPublicConfig, creds: { email: string; password: string }): Promise<void> {
    if ('apiKey' in cfg) throw new ZarpaConfigError('privacy.restoreAccount takes the public config (readPublicConfig), never one with apiKey.');
    if (typeof creds?.email !== 'string' || !creds.email.includes('@') || creds.email.length > 320) {
      throw new ZarpaConfigError('privacy.restoreAccount: email must be the account email.');
    }
    if (typeof creds.password !== 'string' || creds.password.length === 0 || creds.password.length > PASSWORD_MAX) {
      throw new ZarpaConfigError('privacy.restoreAccount: password must be a non-empty string.');
    }
    const endpoint = normalizeEndpoint(cfg.endpoint, 'endpoint');
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-appwrite-project': cfg.projectId,
    };
    if (cfg.clientKey !== undefined) headers[CLIENT_KEY_HEADER.toLowerCase()] = checkClientKey(cfg.clientKey, 'clientKey');
    const res = await fetch(`${endpoint}/zarpa/account/restore`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ email: creds.email, password: creds.password }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      await res.body?.cancel();
      return;
    }
    const text = await res.text().catch(() => '');
    let body: { message?: unknown; type?: unknown } = {};
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      // Not JSON: keep the status only.
    }
    const opts: { status: number; type?: string; cause: unknown } = { status: res.status, cause: { response: text } };
    if (typeof body.type === 'string') opts.type = body.type;
    const msg = typeof body.message === 'string' && body.message ? body.message : `the engine answered ${res.status}`;
    throw new ZarpaError(`privacy.restoreAccount: ${msg}`, opts);
  },

  /** True for the error a sign-in gets while the account waits to be deleted: offer `restoreAccount`. */
  isDeletionPending(err: unknown): boolean {
    const seen = new Set<unknown>();
    for (let e: unknown = err; e && typeof e === 'object' && !seen.has(e); e = (e as { cause?: unknown }).cause) {
      seen.add(e);
      if ((e as { type?: unknown }).type === DELETION_PENDING) return true;
    }
    return false;
  },
});
