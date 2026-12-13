// Typed client of the engine's RPC API (`POST /api/rpc`): one endpoint, the
// action in the JSON body, Odoo-style filter domains and batches. Browser-safe:
// it sends what the given `appwrite` / `node-appwrite` Client already carries
// (a session, a JWT, a publishable key or, on the server, the project key) and
// never adds a credential of its own.
import { clientOf, type EngineClientInput, type EngineClientLike } from './engine-call.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** Every action the endpoint serves (engine `contracts/rpc.json`). */
export const RPC_ACTIONS = ['describe', 'search', 'read', 'count', 'create', 'update', 'delete', 'call'] as const;
export type RpcAction = (typeof RPC_ACTIONS)[number];

/** Filter operators of a domain term. */
export type RpcOperator =
  | '='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | 'in'
  | 'not in'
  | 'like'
  | 'ilike'
  | 'not like'
  | 'not ilike'
  | '=like'
  | '=ilike'
  | 'contains'
  | 'not contains';

/** A value a term compares with (`null` only with `=` / `!=`; lists with `in`, `not in`, `contains`). */
export type RpcValue = string | number | boolean | null | (string | number | boolean)[];
/** `[field, operator, value]`; fields are `id`, `createdAt`, `updatedAt`, `sequence` or an attribute. */
export type RpcTerm = [field: string, op: RpcOperator, value: RpcValue];
/** An Odoo-style domain: terms ANDed, prefix `&`, `|` (next two) and `!` (next one). */
export type RpcDomain = (RpcTerm | '&' | '|' | '!')[];

/** Most calls in one batch (engine limit). */
export const RPC_MAX_CALLS = 20;

/** One call as the endpoint takes it. */
export interface RpcCall {
  action: RpcAction;
  /** Every action but `call`. */
  collection?: string;
  /** Default: the client's `database` option, else the project's default database. */
  database?: string;
  params?: Record<string, unknown>;
}

/** A document as the native API answers it (user attributes under `data`). */
export interface RpcDocument<T = Record<string, unknown>> {
  id: string;
  database: string;
  collection: string;
  createdAt: string;
  updatedAt: string;
  permissions: string[];
  data: T;
}

export interface RpcSearchParams {
  filter?: RpcDomain;
  fields?: string[];
  /** `"total desc, createdAt"`. */
  order?: string;
  /** 1 to 1000 (default 25; the plan's list limit may be lower). */
  limit?: number;
  offset?: number;
  /** Also count every match (`total` in the answer). */
  total?: boolean;
}

export interface RpcWriteOptions {
  /** Permission strings (`read("any")`, `update("user:abc")`…). */
  permissions?: string[];
}

/** One answer of a batch: its `result`, or the error of that call. */
export type RpcItem = { result: unknown; error?: undefined } | { result?: undefined; error: { status: number; type: string; message: string } };

export interface RpcOptions {
  /** The database of calls that name none. */
  database?: string;
}

/** The RPC URL beside the client's endpoint (`…/v1` or `…/api/appwrite/v1` → `…/api/rpc`). */
export function rpcUrl(endpoint: string): URL {
  const base = endpoint.replace(/\/+$/, '').replace(/\/api\/appwrite\/v1$|\/v1$/, '');
  return new URL(`${base}/api/rpc`);
}

/** An engine refusal as a ZarpaError (status and type kept, so `fixOf` still works). */
function failed(what: string, e: unknown): ZarpaError {
  const err = e as { code?: unknown; type?: unknown; message?: unknown; response?: unknown };
  let body: { error?: { type?: unknown; message?: unknown; status?: unknown; index?: unknown } } = {};
  try {
    if (typeof err?.response === 'string' && err.response) body = JSON.parse(err.response);
  } catch {
    // Not JSON: keep what the exception says.
  }
  const type = typeof body.error?.type === 'string' ? body.error.type : typeof err?.type === 'string' ? err.type : undefined;
  const msg = typeof body.error?.message === 'string' ? body.error.message : typeof err?.message === 'string' && err.message ? err.message : 'request failed';
  const status = typeof err?.code === 'number' ? err.code : typeof body.error?.status === 'number' ? body.error.status : undefined;
  const opts: { status?: number; type?: string; cause: unknown } = { cause: e };
  if (status !== undefined) opts.status = status;
  if (type !== undefined) opts.type = type;
  const at = typeof body.error?.index === 'number' ? ` (call ${body.error.index})` : '';
  return new ZarpaError(`${what}${at}: ${msg}`, opts);
}

function checked(c: RpcCall): RpcCall {
  if (!c || !RPC_ACTIONS.includes(c.action)) throw new ZarpaConfigError(`rpc: unknown action ${String(c?.action)}.`);
  if (c.action !== 'call' && (typeof c.collection !== 'string' || !c.collection)) {
    throw new ZarpaConfigError(`rpc.${c.action}: collection is required.`);
  }
  return c;
}

/**
 * The RPC API of a project.
 *
 * ```ts
 * const api = rpc(client);
 * const { records } = await api.search<Order>('orders', { filter: [['status', '=', 'paid']], order: 'total desc' });
 * await api.batch([api.op.create('orders', { title: 'a' }), api.op.update('orders', 'o1', { paid: true })], { atomic: true });
 * ```
 */
export function rpc(input: EngineClientInput, options: RpcOptions = {}) {
  const c: EngineClientLike = clientOf(input, 'rpc');
  const withDb = (call: RpcCall): RpcCall =>
    call.action === 'call' || call.database || !options.database ? call : { ...call, database: options.database };
  const send = async (what: string, body: unknown): Promise<unknown> => {
    const headers = { 'X-Appwrite-Project': c.config.project, 'content-type': 'application/json', accept: 'application/json' };
    try {
      return await c.call('POST', rpcUrl(c.config.endpoint), headers, body as Record<string, unknown>);
    } catch (e) {
      throw failed(what, e);
    }
  };
  const one = async <R>(call: RpcCall): Promise<R> => {
    const v = (await send(`rpc.${call.action}`, withDb(checked(call)))) as { result: R };
    return v.result;
  };
  const idParam = (id: string | string[]) => (Array.isArray(id) ? { ids: id } : { id });

  /** Call builders, for {@link batch}. */
  const op = {
    describe: (collection: string): RpcCall => ({ action: 'describe', collection }),
    search: (collection: string, params: RpcSearchParams = {}): RpcCall => ({ action: 'search', collection, params: { ...params } }),
    read: (collection: string, ids: string[], fields?: string[]): RpcCall => ({ action: 'read', collection, params: fields ? { ids, fields } : { ids } }),
    count: (collection: string, filter?: RpcDomain): RpcCall => ({ action: 'count', collection, params: filter ? { filter } : {} }),
    create: (collection: string, values: Record<string, unknown> | Record<string, unknown>[], opts: RpcWriteOptions & { id?: string } = {}): RpcCall => ({
      action: 'create',
      collection,
      params: { values, ...opts },
    }),
    update: (collection: string, id: string | string[], values: Record<string, unknown>, opts: RpcWriteOptions = {}): RpcCall => ({
      action: 'update',
      collection,
      params: { ...idParam(id), values, ...opts },
    }),
    delete: (collection: string, id: string | string[]): RpcCall => ({ action: 'delete', collection, params: idParam(id) }),
    call: (fn: string, params: { body?: string | object; async?: boolean; path?: string; method?: string; headers?: Record<string, string> } = {}): RpcCall => ({
      action: 'call',
      params: { function: fn, ...params },
    }),
  };

  return {
    op,
    /** Any single call. */
    call: <R = unknown>(call: RpcCall) => one<R>(call),
    describe: (collection: string) => one<{ collection: Record<string, unknown> }>(op.describe(collection)),
    search: <T = Record<string, unknown>>(collection: string, params: RpcSearchParams = {}) =>
      one<{ records: RpcDocument<T>[]; total: number | null }>(op.search(collection, params)),
    read: <T = Record<string, unknown>>(collection: string, ids: string[], fields?: string[]) =>
      one<{ records: RpcDocument<T>[] }>(op.read(collection, ids, fields)),
    count: async (collection: string, filter?: RpcDomain) => (await one<{ count: number }>(op.count(collection, filter))).count,
    create: <T = Record<string, unknown>>(collection: string, values: Partial<T> | Partial<T>[], opts: RpcWriteOptions & { id?: string } = {}) =>
      one<{ records: RpcDocument<T>[] }>(op.create(collection, values as Record<string, unknown>, opts)),
    update: <T = Record<string, unknown>>(collection: string, id: string | string[], values: Partial<T>, opts: RpcWriteOptions = {}) =>
      one<{ records: RpcDocument<T>[] }>(op.update(collection, id, values as Record<string, unknown>, opts)),
    delete: async (collection: string, id: string | string[]) => (await one<{ deleted: string[] }>(op.delete(collection, id))).deleted,
    /** Runs a function (same rules as an execution); the answer is the Execution. */
    run: async (fn: string, params: Parameters<typeof op.call>[1] = {}) =>
      (await one<{ execution: Record<string, unknown> }>(op.call(fn, params))).execution,
    /**
     * Several calls in one request, in order. `atomic`: one transaction, the
     * first error undoes everything and rejects; `call` is not allowed then.
     * Not atomic: each item is that call's `result` or `error`.
     */
    batch: async (calls: RpcCall[], opts: { atomic?: boolean } = {}): Promise<RpcItem[]> => {
      if (!Array.isArray(calls) || calls.length === 0 || calls.length > RPC_MAX_CALLS) {
        throw new ZarpaConfigError(`rpc.batch: send 1 to ${RPC_MAX_CALLS} calls.`);
      }
      if (opts.atomic && calls.some((x) => x.action === 'call')) {
        throw new ZarpaConfigError('rpc.batch: an atomic batch cannot run a function.');
      }
      const v = (await send('rpc.batch', { calls: calls.map((x) => withDb(checked(x))), atomic: !!opts.atomic })) as { results: RpcItem[] };
      return v.results;
    },
  };
}

export type RpcClient = ReturnType<typeof rpc>;
