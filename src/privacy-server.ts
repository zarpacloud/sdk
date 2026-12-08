// The project's side of account deletion: users waiting to be deleted,
// taking a deletion back, exporting a user's data for a request that came by
// email, and the deletion records that prove an account is gone.
// Server-only: every route needs a project key (`users.read` to read,
// `users.write` to restore), so this is exported from "@zarpa/sdk/server".
import { clientOf, seg, sender, type EngineClientInput } from './engine-call.js';
import { ZarpaConfigError } from './errors.js';
import { walkExport, type AccountExport } from './privacy.js';

/** Rows removed or changed by one deletion. Counts only: no ids, emails or names. */
export interface ErasureSummary {
  sessions: number;
  identities: number;
  memberships: number;
  files: number;
  /** By `<databaseId>/<collectionId>`. */
  documents: Record<string, { deleted: number; anonymized: number }>;
  messages: number;
}

/** One deletion record. The user is known only by a hash of their id. */
export interface Erasure {
  $id: string;
  userHash: string;
  /** `self`: the user asked; `key`: your server; `console`: someone in the console; `restore`: deleted again after a backup restore. */
  origin: 'self' | 'key' | 'console' | 'restore' | (string & {});
  requestedAt: string | null;
  erasedAt: string | null;
  summary: ErasureSummary;
}

export interface ErasureCheck {
  userHash: string;
  erased: boolean;
  erasedAt: string | null;
}

/** A user as the engine returns it, with the deletion dates (`null` when none). */
export interface PendingUser extends Record<string, unknown> {
  $id: string;
  deletionRequestedAt: string | null;
  deleteAfter: string | null;
}

export interface PrivacyAdminApi {
  /** Users waiting for their deletion date (`users.read`). */
  pending(opts?: { limit?: number; offset?: number }): Promise<{ total: number; users: PendingUser[] }>;
  /** Takes back a user's deletion request and unlocks the account (`users.write`). */
  restoreUser(userId: string): Promise<void>;
  /** One user's data, every page joined (`users.read`). */
  exportUser(userId: string): Promise<AccountExport>;
  /** One page of `exportUser`. */
  exportUserPage(userId: string, cursor?: string): Promise<AccountExport>;
  /** The project's deletion records, newest first (`users.read`). */
  erasures(opts?: { limit?: number; offset?: number }): Promise<{ total: number; erasures: Erasure[] }>;
  /** Whether a user id was deleted, without the engine ever storing the id (`users.read`). */
  verifyErasure(userId: string): Promise<ErasureCheck>;
}

function paging(what: string, opts: { limit?: number; offset?: number }): Record<string, unknown> {
  const q: Record<string, unknown> = {};
  for (const k of ['limit', 'offset'] as const) {
    const v = opts[k];
    if (v === undefined) continue;
    if (!Number.isSafeInteger(v) || v < 0) throw new ZarpaConfigError(`${what}: ${k} must be a whole number of 0 or more.`);
    q[k] = String(v);
  }
  return q;
}

/** Privacy administration over a node-appwrite `Client` with a key, or what `createServerClient` returns. */
export function privacyAdmin(client: EngineClientInput): PrivacyAdminApi {
  const send = sender(clientOf(client, 'privacyAdmin'));
  const exportUserPage = async (userId: string, cursor?: string): Promise<AccountExport> => {
    const q: Record<string, unknown> = {};
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 512) throw new ZarpaConfigError('privacyAdmin.exportUserPage: cursor must be the nextCursor of the previous page.');
      q.cursor = cursor;
    }
    const r = ((await send('privacyAdmin.exportUser', 'GET', `zarpa/users/${seg('userId', userId, 36)}/export`, q)) ?? {}) as Partial<AccountExport>;
    return {
      exportedAt: r.exportedAt ?? '',
      user: r.user ?? {},
      sessions: r.sessions ?? [],
      identities: r.identities ?? [],
      memberships: r.memberships ?? [],
      documents: r.documents ?? [],
      files: r.files ?? [],
      nextCursor: typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null,
    };
  };

  return Object.freeze({
    async pending(opts: { limit?: number; offset?: number } = {}) {
      const r = ((await send('privacyAdmin.pending', 'GET', 'zarpa/users/pending-deletion', paging('privacyAdmin.pending', opts))) ?? {}) as {
        total?: unknown;
        users?: PendingUser[];
      };
      return { total: Number(r.total ?? 0), users: r.users ?? [] };
    },

    async restoreUser(userId: string) {
      await send('privacyAdmin.restoreUser', 'POST', `zarpa/users/${seg('userId', userId, 36)}/restore`);
    },

    async exportUser(userId: string) {
      const first = await exportUserPage(userId);
      return walkExport(first, (c) => exportUserPage(userId, c), 'privacyAdmin.exportUser');
    },

    exportUserPage,

    async erasures(opts: { limit?: number; offset?: number } = {}) {
      const r = ((await send('privacyAdmin.erasures', 'GET', 'zarpa/users/erasures', paging('privacyAdmin.erasures', opts))) ?? {}) as {
        total?: unknown;
        erasures?: Erasure[];
      };
      return { total: Number(r.total ?? 0), erasures: r.erasures ?? [] };
    },

    async verifyErasure(userId: string) {
      seg('userId', userId, 36);
      const r = ((await send('privacyAdmin.verifyErasure', 'GET', 'zarpa/users/erasures/verify', { userId })) ?? {}) as Partial<ErasureCheck>;
      return { userHash: r.userHash ?? '', erased: r.erased === true, erasedAt: r.erasedAt ?? null };
    },
  });
}
