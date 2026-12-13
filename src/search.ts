// Similarity search over a vector attribute (`POST /v1/zarpa/search`). The
// embedding of the query is computed by your code, with the same model as
// the stored vectors; search by plain text (server-side embeddings) needs the
// engine's AI gateway and rejects with ZarpaUnavailableError('search') until
// it ships.
import type { Doc } from './collection.js';
import { clientOf, sender, type EngineClientInput } from './engine-call.js';
import { ZarpaConfigError, ZarpaUnavailableError } from './errors.js';

export type SearchMetric = 'cosine' | 'dot' | 'euclidean';

export interface SearchRequest {
  databaseId: string;
  collectionId: string;
  /** The query embedding (as many numbers as the attribute's dimensions). */
  vector?: number[];
  /** Plain-text search: not available yet (needs server-side embeddings). */
  query?: string;
  /** The vector attribute; default: the collection's only one. */
  attribute?: string;
  /** Default: the metric of the attribute's HNSW index, else cosine. */
  metric?: SearchMetric;
  /** 1..100, default 10. */
  limit?: number;
  /** Appwrite query strings that narrow the candidates (for example `Query.equal(...)`). */
  filters?: string[];
}

export interface SearchHit<T> {
  document: Doc<T>;
  /** The engine's `$distance` (smaller is closer). */
  distance: number;
  /** Higher is closer: 1 - distance (cosine), the inner product (dot), 1 / (1 + distance) (euclidean). */
  score: number;
}

/** Converts a distance into a "higher is better" score for the metric used. */
export function scoreOf(metric: SearchMetric, distance: number): number {
  if (metric === 'dot') return -distance;
  if (metric === 'euclidean') return 1 / (1 + distance);
  return 1 - distance;
}

function asMetric(m: unknown): SearchMetric | undefined {
  return m === 'cosine' || m === 'dot' || m === 'euclidean' ? m : undefined;
}

/** Closest documents first. Rejects with ZarpaUnavailableError('search') for text-only requests. */
export async function search<T extends object>(client: EngineClientInput, req: SearchRequest): Promise<SearchHit<T>[]> {
  if (!req?.vector) {
    if (typeof req?.query === 'string') throw new ZarpaUnavailableError('search');
    throw new ZarpaConfigError('search: pass `vector` (the query embedding).');
  }
  if (!Array.isArray(req.vector) || req.vector.length === 0 || !req.vector.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new ZarpaConfigError('search: `vector` must be a non-empty array of finite numbers.');
  }
  const send = sender(clientOf(client, 'search'));
  const body: Record<string, unknown> = { databaseId: req.databaseId, collectionId: req.collectionId, vector: req.vector };
  if (req.attribute) body.attribute = req.attribute;
  if (req.metric) body.metric = req.metric;
  if (req.limit !== undefined) body.limit = req.limit;
  if (req.filters?.length) body.queries = req.filters;
  const out = (await send('search', 'POST', 'zarpa/search', body)) as {
    documents?: (Doc<T> & { $distance?: number })[];
    metric?: string;
  };
  // The engine says which metric it used (without `metric` it takes the
  // attribute's index metric), so the score matches the distance.
  const metric = asMetric(out?.metric) ?? req.metric ?? 'cosine';
  return (out?.documents ?? []).map((d) => {
    const { $distance, ...rest } = d;
    const distance = typeof $distance === 'number' ? $distance : Number.NaN;
    return { document: rest as unknown as Doc<T>, distance, score: scoreOf(metric, distance) };
  });
}
