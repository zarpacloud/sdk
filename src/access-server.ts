// Column rules (gap 7, P1-P3): who may read or write one attribute of the
// rows a role already reaches. Server-only: the routes need a key with
// `attributes.read` / `attributes.write`, so this is exported from
// "@zarpa/sdk/server", never from the browser entry.
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** The part of a node-appwrite `Client` used here (`createServerClient(...).client`). */
export interface AccessClientLike {
  config: { endpoint: string; project: string };
  call(method: string, url: URL, headers?: Record<string, string>, params?: Record<string, unknown>): Promise<unknown>;
}

/** A collection (`/databases` routes) or a tablesDB table (`/tablesdb` aliases). */
export type AccessTarget = { databaseId: string; collectionId: string } | { databaseId: string; tableId: string };

/**
 * One attribute's rule. Each list holds roles (`any`, `users`,
 * `team:acme/support`, `label:hr`, `user:<id>`, …) or the per-row tokens
 * `$update` / `$delete` (whoever may update / delete that row). `null` =
 * inherit (the attribute behaves as in Appwrite); `[]` = server keys only.
 * Both lists are required: the engine replaces the whole rule, so a list
 * left out would silently become "inherit" and could open the attribute.
 */
export interface ColumnRule {
  read: readonly string[] | null;
  write: readonly string[] | null;
}

/** A rule as the engine stores it: both lists explicit. */
export interface StoredColumnRule {
  read: string[] | null;
  write: string[] | null;
}

export interface AccessApi {
  /** Every attribute's rule (`GET .../access`); attributes without a rule are absent or both `null`. */
  get(target: AccessTarget): Promise<Record<string, StoredColumnRule>>;
  /**
   * Sets the rule of each attribute named in `rules`, one request each, in
   * order (`PUT .../attributes/<key>/access`). Each rule replaces that
   * attribute's whole rule, so both `read` and `write` are required (`null`
   * = inherit); a missing list or an unknown field is refused before the
   * first request. Attributes not named keep their rules. Not atomic: when one fails, the
   * ones before it stay applied and the error names the one that failed.
   */
  set(target: AccessTarget, rules: Record<string, ColumnRule>): Promise<Record<string, StoredColumnRule>>;
}

// The engine's bound on a list.
const MAX_ENTRIES = 100;
const MAX_ENTRY = 256;

const seg = (what: string, v: unknown): string => {
  if (typeof v !== 'string' || v.length === 0 || v.length > 255) throw new ZarpaConfigError(`access: ${what} must be a non-empty string.`);
  return encodeURIComponent(v);
};

function list(attr: string, name: 'read' | 'write', v: unknown): string[] | null {
  // Only an explicit null means inherit; a missing list is a mistake, never a reset.
  if (v === null) return null;
  if (v === undefined) {
    throw new ZarpaConfigError(
      `access.set: ${attr}.${name} is missing. Give both read and write: a list, [] (server keys only) or null (inherit). A rule replaces the whole rule.`,
    );
  }
  if (!Array.isArray(v) || v.length > MAX_ENTRIES || v.some((e) => typeof e !== 'string' || e.length === 0 || e.length > MAX_ENTRY)) {
    throw new ZarpaConfigError(`access.set: ${attr}.${name} must be null or a list of at most ${MAX_ENTRIES} roles.`);
  }
  return [...(v as string[])];
}

function stored(v: unknown): StoredColumnRule {
  const r = (typeof v === 'object' && v !== null ? v : {}) as { read?: unknown; write?: unknown };
  const arr = (x: unknown) => (Array.isArray(x) ? x.filter((e): e is string => typeof e === 'string') : null);
  return { read: arr(r.read), write: arr(r.write) };
}

function accessApi(client: AccessClientLike | { client: AccessClientLike }): AccessApi {
  const c = 'call' in client ? client : client.client;
  const headers = (body: boolean): Record<string, string> => {
    const h: Record<string, string> = { 'X-Appwrite-Project': c.config.project, accept: 'application/json' };
    if (body) h['content-type'] = 'application/json';
    return h;
  };
  // Collections use `/zarpa/databases/<db>/collections/<c>`, tables the tablesDB alias.
  const base = (t: AccessTarget): { path: string; item: string; field: 'attributes' | 'columns' } =>
    'tableId' in t
      ? { path: `zarpa/tablesdb/${seg('databaseId', t.databaseId)}/tables/${seg('tableId', t.tableId)}`, item: 'columns', field: 'columns' }
      : {
          path: `zarpa/databases/${seg('databaseId', t.databaseId)}/collections/${seg('collectionId', t.collectionId)}`,
          item: 'attributes',
          field: 'attributes',
        };
  const url = (path: string) => new URL(`${c.config.endpoint}/${path}`);

  return Object.freeze({
    async get(target: AccessTarget) {
      const b = base(target);
      const r = (await c.call('GET', url(`${b.path}/access`), headers(false), {})) as Record<string, unknown>;
      const map = (r?.[b.field] ?? {}) as Record<string, unknown>;
      const out: Record<string, StoredColumnRule> = {};
      for (const k of Object.keys(map)) Object.defineProperty(out, k, { value: stored(map[k]), enumerable: true, writable: true, configurable: true });
      return out;
    },
    async set(target: AccessTarget, rules: Record<string, ColumnRule>) {
      const b = base(target);
      if (typeof rules !== 'object' || rules === null || Array.isArray(rules)) {
        throw new ZarpaConfigError('access.set: rules must be an object of { attribute: { read, write } }.');
      }
      // Checked before the first request, so a bad entry changes nothing.
      const bodies = Object.keys(rules).map((attr) => {
        const rule = rules[attr];
        if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
          throw new ZarpaConfigError(`access.set: ${attr} must be { read, write }.`);
        }
        // A misspelled key (`raed`) would otherwise leave its list missing.
        const unknown = Object.keys(rule).filter((k) => k !== 'read' && k !== 'write');
        if (unknown.length) {
          throw new ZarpaConfigError(`access.set: ${attr} has unknown field(s) ${unknown.map((k) => `"${k}"`).join(', ')}; only read and write are allowed.`);
        }
        return { attr, path: `${b.path}/${b.item}/${seg('attribute key', attr)}/access`, body: { read: list(attr, 'read', rule.read), write: list(attr, 'write', rule.write) } };
      });
      const out: Record<string, StoredColumnRule> = {};
      for (const { attr, path, body } of bodies) {
        let r: unknown;
        try {
          r = await c.call('PUT', url(path), headers(true), body);
        } catch (e) {
          const err = e as { code?: unknown; type?: unknown; message?: unknown };
          const opts: { status?: number; type?: string; cause: unknown } = { cause: e };
          if (typeof err.code === 'number') opts.status = err.code;
          if (typeof err.type === 'string') opts.type = err.type;
          const done = Object.keys(out);
          throw new ZarpaError(
            `access.set: the rule of "${attr}" was not set${done.length ? ` (already set: ${done.join(', ')})` : ''}: ${typeof err.message === 'string' ? err.message : 'request failed'}`,
            opts,
          );
        }
        Object.defineProperty(out, attr, { value: stored(r), enumerable: true, writable: true, configurable: true });
      }
      return out;
    },
  });
}

/**
 * Column rules over a node-appwrite `Client` with a key (or the object
 * `createServerClient` returns): `access(client).set({databaseId,
 * collectionId}, {phone: {read: [access.updaters], write: [access.updaters]}})`.
 */
export const access = Object.freeze(Object.assign(accessApi, {
  /** Per-row token: whoever may update this row. Allowed in `read` and `write`, not usable in queries. */
  updaters: '$update' as const,
  /** Per-row token: whoever may delete this row. */
  deleters: '$delete' as const,
}));
