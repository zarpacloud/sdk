// STUB: search ships with the engine's search piece (E4). The types below are
// the planned API so templates can be written against it today; every call
// rejects with ZarpaUnavailableError('search') until then.
import type { Doc } from './collection.js';
import { ZarpaUnavailableError } from './errors.js';
import type { ClientLike } from './rooms.js';

export interface SearchRequest {
  databaseId: string;
  collectionId: string;
  query: string;
  limit?: number;
  /** Appwrite query strings that narrow the candidates (for example `Query.equal(...)`). */
  filters?: string[];
}

export interface SearchHit<T> {
  document: Doc<T>;
  score: number;
}

export async function search<T extends object>(_client: ClientLike, _req: SearchRequest): Promise<SearchHit<T>[]> {
  throw new ZarpaUnavailableError('search');
}
