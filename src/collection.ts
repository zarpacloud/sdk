import { ID, Query, type Models } from 'appwrite';
import { ZarpaError } from './errors.js';

/** A stored document: the caller's shape plus Appwrite's `$` system fields. */
export type Doc<T> = T & Models.Document;

type Target = { databaseId: string; collectionId: string };

/**
 * The object-style document methods that both `appwrite` (browser) and
 * `node-appwrite` (server) `Databases` share, typed loosely enough that either
 * class (or a test fake) fits.
 */
export interface DatabasesLike {
  getDocument(params: Target & { documentId: string; queries?: string[] }): Promise<Models.Document>;
  listDocuments(params: Target & { queries?: string[] }): Promise<{ total: number; documents: Models.Document[] }>;
  createDocument(
    params: Target & { documentId: string; data: Record<string, any>; permissions?: string[] | null },
  ): Promise<Models.Document>;
  updateDocument(
    params: Target & { documentId: string; data?: Record<string, any>; permissions?: string[] | null },
  ): Promise<Models.Document>;
  deleteDocument(params: Target & { documentId: string }): Promise<unknown>;
}

export interface ListAllOptions {
  /** Documents asked for per request. The engine may return fewer (plan clamp). Default 500. */
  pageSize?: number;
  /**
   * Most documents `listAll` returns. When more match, it throws instead of
   * returning a partial list. Default 5000; `Infinity` reads everything.
   */
  max?: number;
}

/** A list that stopped at its cap, and says so. */
export interface UpTo<T> {
  documents: T[];
  /** True when more documents matched than were returned. */
  truncated: boolean;
}

export interface TypedCollection<T extends object> {
  get(id: string): Promise<Doc<T>>;
  list(queries?: string[]): Promise<{ total: number; documents: Doc<T>[] }>;
  /**
   * Every matching document, paging with `cursorAfter`. Throws a
   * `ZarpaError` when more than `max` match: a silently partial list would
   * make totals, charts and exports wrong.
   */
  listAll(queries?: string[], opts?: ListAllOptions): Promise<Doc<T>[]>;
  /**
   * At most `max` matching documents, and whether more matched. For views
   * that show a capped list with a "partial" note.
   */
  listUpTo(queries: string[], max: number, opts?: { pageSize?: number }): Promise<UpTo<Doc<T>>>;
  create(data: T, opts?: { id?: string; permissions?: string[] }): Promise<Doc<T>>;
  update(id: string, patch: Partial<T>): Promise<Doc<T>>;
  remove(id: string): Promise<void>;
}

// Query methods listAll manages itself; a caller's copy would fight its paging.
const PAGING_METHODS = new Set(['limit', 'offset', 'cursorAfter', 'cursorBefore']);

/** Typed view over one collection. Works with either SDK's `Databases`. */
export function collection<T extends object>(
  db: DatabasesLike,
  databaseId: string,
  collectionId: string,
): TypedCollection<T> {
  const at: Target = { databaseId, collectionId };
  const scan = (queries: string[], max: number, pageSize: number, name: string) =>
    scanWith<T>(db, at, queries, max, pageSize, name);

  return {
    async get(id) {
      return (await db.getDocument({ ...at, documentId: id })) as Doc<T>;
    },

    async list(queries) {
      const res = await db.listDocuments(queries === undefined ? { ...at } : { ...at, queries });
      return { total: res.total, documents: res.documents as Doc<T>[] };
    },

    async listAll(queries = [], { pageSize = 500, max = 5000 } = {}) {
      const { documents, truncated } = await scan(queries, max, pageSize, 'listAll');
      if (truncated) {
        throw new ZarpaError(
          `listAll: more than ${max} documents match; narrow the query, raise max (max: Infinity reads all), ` +
            'or use listUpTo to show a capped list.',
        );
      }
      return documents;
    },

    async listUpTo(queries, max, { pageSize = 500 } = {}) {
      return scan(queries, max, pageSize, 'listUpTo');
    },

    async create(data, opts = {}) {
      const params: Parameters<DatabasesLike['createDocument']>[0] = {
        ...at,
        documentId: opts.id ?? ID.unique(),
        data: data as Record<string, any>,
      };
      if (opts.permissions !== undefined) params.permissions = opts.permissions;
      return (await db.createDocument(params)) as Doc<T>;
    },

    async update(id, patch) {
      return (await db.updateDocument({ ...at, documentId: id, data: patch as Record<string, any> })) as Doc<T>;
    },

    async remove(id) {
      await db.deleteDocument({ ...at, documentId: id });
    },
  };
}

/**
 * Pages with `cursorAfter` until an empty page or `max` documents, then
 * checks whether more match. Every request asks for one document past
 * `max`, so a single extra document is enough to know.
 */
async function scanWith<T>(
  db: DatabasesLike,
  at: Target,
  queries: string[],
  max: number,
  pageSize: number,
  name: string,
): Promise<UpTo<Doc<T>>> {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new ZarpaError(`${name}: pageSize must be a positive integer.`);
  if (max !== Infinity && (!Number.isInteger(max) || max < 0)) {
    throw new ZarpaError(`${name}: max must be a non-negative integer or Infinity.`);
  }
  for (const q of queries) {
    const method = queryMethod(q);
    if (method && PAGING_METHODS.has(method)) {
      throw new ZarpaError(`${name}: do not pass Query.${method}; ${name} pages by itself (use pageSize and max).`);
    }
  }

  const out: Doc<T>[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = [...queries, Query.limit(Math.min(pageSize, max - out.length + 1))];
    if (cursor !== undefined) page.push(Query.cursorAfter(cursor));
    const { documents } = await db.listDocuments({ ...at, queries: page });
    // Only an empty page ends the scan: the engine clamps limit() per plan,
    // so a short page does not mean the collection is exhausted.
    if (documents.length === 0) return { documents: out, truncated: false };
    for (const d of documents) {
      if (out.length >= max) return { documents: out, truncated: true };
      out.push(d as Doc<T>);
    }
    const last = documents[documents.length - 1]!.$id;
    if (last === cursor) throw new ZarpaError(`${name}: the cursor did not advance; stopping to avoid a loop.`);
    cursor = last;
  }
}

function queryMethod(q: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(q);
    if (parsed && typeof parsed === 'object' && 'method' in parsed && typeof parsed.method === 'string') return parsed.method;
  } catch {
    // Not a JSON query; let the engine judge it.
  }
  return undefined;
}
