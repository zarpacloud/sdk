// Shared plumbing for the helpers that call Zarpa's own routes through an
// `appwrite` or `node-appwrite` `Client`. Browser-safe: it never adds a key;
// the client brings whatever credential it already carries (a session, a JWT
// or, on the server, the project key).
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** The part of an `appwrite` / `node-appwrite` `Client` these helpers use. */
export interface EngineClientLike {
  config: { endpoint: string; project: string };
  call(method: string, url: URL, headers?: Record<string, string>, params?: Record<string, unknown>): Promise<unknown>;
}

/** A client, or an object holding one (`createBrowserClient(...)`, `createServerClient(...)`). */
export type EngineClientInput = EngineClientLike | { client: EngineClientLike };

export function clientOf(input: EngineClientInput, what: string): EngineClientLike {
  const c = input && typeof input === 'object' && 'call' in input ? input : (input as { client?: EngineClientLike } | null)?.client;
  if (!c || typeof c.call !== 'function' || !c.config || typeof c.config.endpoint !== 'string') {
    throw new ZarpaConfigError(`${what}: pass an appwrite Client or the object createBrowserClient/createServerClient returns.`);
  }
  return c;
}

/**
 * One path segment, fully encoded. `.` and `..` are refused because URL
 * would resolve them away as dot segments.
 */
export function seg(what: string, v: unknown, max = 255): string {
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > max || v === '.' || v === '..') {
    throw new ZarpaConfigError(`${what} must be a non-empty string.`);
  }
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** An engine error as a ZarpaError: status, type and cause kept, so `fixOf` still finds the fix. */
export function failed(what: string, e: unknown): ZarpaError {
  const err = e as { code?: unknown; type?: unknown; message?: unknown };
  const opts: { status?: number; type?: string; cause: unknown } = { cause: e };
  if (typeof err?.code === 'number') opts.status = err.code;
  if (typeof err?.type === 'string') opts.type = err.type;
  return new ZarpaError(`${what}: ${typeof err?.message === 'string' && err.message ? err.message : 'request failed'}`, opts);
}

/** Sends one request; GET params go to the query string, others as a JSON body. */
export function sender(c: EngineClientLike) {
  return async (what: string, method: string, path: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const headers: Record<string, string> = { 'X-Appwrite-Project': c.config.project, accept: 'application/json' };
    if (method !== 'GET') headers['content-type'] = 'application/json';
    try {
      return await c.call(method, new URL(`${c.config.endpoint}/${path}`), headers, params);
    } catch (e) {
      throw failed(what, e);
    }
  };
}

/** Upper bound on pages a "walk every page" helper follows before it stops. */
export const MAX_PAGES = 1000;
