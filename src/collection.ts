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
  /** Upper bound on documents returned in total. Default 5000. */
  max?: number;
}

export interface TypedCollection<T extends object> {
  get(id: string): Promise<Doc<T>>;
  list(queries?: string[]): Promise<{ total: number; documents: Doc<T>[] }>;
  /** Pages with `cursorAfter` until an empty page or `max` documents. */
  listAll(queries?: string[], opts?: ListAllOptions): Promise<Doc<T>[]>;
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

  return {
    async get(id) {
      return (await db.getDocument({ ...at, documentId: id })) as Doc<T>;
    },

    async list(queries) {
      const res = await db.listDocuments(queries === undefined ? { ...at } : { ...at, queries });
      return { total: res.total, documents: res.documents as Doc<T>[] };
    },

    async listAll(queries = [], { pageSize = 500, max = 5000 } = {}) {
      if (!Number.isInteger(pageSize) || pageSize < 1) throw new ZarpaError('listAll: pageSize must be a positive integer.');
      if (!Number.isInteger(max) || max < 0) throw new ZarpaError('listAll: max must be a non-negative integer.');
      for (const q of queries) {
        const method = queryMethod(q);
        if (method && PAGING_METHODS.has(method)) {
          throw new ZarpaError(`listAll: do not pass Query.${method}; listAll pages by itself (use pageSize and max).`);
        }
      }

      const out: Doc<T>[] = [];
      let cursor: string | undefined;
      while (out.length < max) {
        const page = [...queries, Query.limit(Math.min(pageSize, max - out.length))];
        if (cursor !== undefined) page.push(Query.cursorAfter(cursor));
        const { documents } = await db.listDocuments({ ...at, queries: page });
        // Only an empty page ends the scan: the engine clamps limit() per plan,
        // so a short page does not mean the collection is exhausted.
        if (documents.length === 0) break;
        for (const d of documents) {
          if (out.length >= max) break;
          out.push(d as Doc<T>);
        }
        const last = documents[documents.length - 1]!.$id;
        if (last === cursor) throw new ZarpaError('listAll: the cursor did not advance; stopping to avoid a loop.');
        cursor = last;
      }
      return out;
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

function queryMethod(q: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(q);
    if (parsed && typeof parsed === 'object' && 'method' in parsed && typeof parsed.method === 'string') return parsed.method;
  } catch {
    // Not a JSON query; let the engine judge it.
  }
  return undefined;
}
