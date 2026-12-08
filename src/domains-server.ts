// Custom domains for apps that host their customers' domains (a store
// builder, a SaaS with one domain per tenant). Server-only: the routes need
// a key with `sites.read` / `sites.write`, so this is exported from
// "@zarpa/sdk/server", never from the browser entry.
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** The part of a node-appwrite `Client` used here (`createServerClient(...).client`). */
export interface DomainsClientLike {
  config: { endpoint: string; project: string };
  call(method: string, url: URL, headers?: Record<string, string>, params?: Record<string, unknown>): Promise<unknown>;
}

export type DomainStatus = 'pending' | 'verified' | 'failed';

/** A DNS record the domain's owner creates. */
export interface DnsRecord {
  type: 'CNAME' | 'TXT' | 'A' | 'AAAA' | 'ALIAS' | (string & {});
  name: string;
  value: string;
  /** `both` proves the domain and points it (the one-record way); `certificate` is a wildcard's `_acme-challenge`. */
  purpose: 'ownership' | 'routing' | 'both' | 'certificate' | (string & {});
}

/** A domain as the engine returns it. */
export interface Domain {
  $id: string;
  $createdAt: string;
  $updatedAt: string;
  /** The name (`tienda.cliente.com`, or `*.tiendas.com` for a wildcard). */
  domain: string;
  siteId: string;
  apex: boolean;
  zone: string;
  status: DomainStatus;
  /** Why it is not verified (`target_missing`, `acme_missing`, …); `''` when nothing is missing. */
  reason: string;
  /** The same in a sentence. */
  error: string;
  /** What the recommended CNAME points to. */
  target: string;
  /** The records to show the domain's owner. */
  records: DnsRecord[];
  /** Another way, for DNS providers that flatten or proxy CNAME records; `[]` when there is none. */
  alternativeRecords: DnsRecord[];
  verifiedAt: string | null;
  lastCheckAt: string | null;
  failures: number;
  droppedAt: string | null;
  url: string;
  wildcard: boolean;
  /** A brand target: the site's other domains may CNAME to it. */
  isTarget: boolean;
  /** Brand targets never prove this one. */
  strict: boolean;
  proof: '' | 'txt' | 'cname' | 'target';
  tls: 'on_demand' | 'wildcard';
  /** The site's default host. */
  siteHost: string;
}

/** A domain in an event: the fields every event carries (others may come too). */
export type DomainSummary = Pick<Domain, '$id' | 'domain' | 'siteId' | 'status' | 'reason' | 'wildcard' | 'isTarget' | 'proof' | 'verifiedAt' | 'url'> &
  Partial<Omit<Domain, 'records' | 'alternativeRecords'>>;

export type DomainEventType = 'domain.created' | 'domain.verified' | 'domain.failing' | 'domain.failed' | 'domain.removed';

/** One entry of the domain events feed. */
export interface DomainEvent {
  /** Increasing; pass the last one back as `after`. */
  $id: string;
  type: DomainEventType;
  at: string;
  reason: string;
  domain: DomainSummary;
}

/**
 * The body a function subscribed to `sites.*.domains.*` receives: the
 * domain plus `event` and `eventId` (the same event may arrive twice: skip
 * an `eventId` already handled).
 */
export type DomainFunctionEvent = DomainSummary & { event: DomainEventType; eventId: string };

/** One name of `addMany`. */
export type DomainItem = string | { domain: string; strict?: boolean; isTarget?: boolean };

/** What happened to one name of `addMany`, in the order given. */
export interface BulkResult {
  /** The name as sent. */
  domain: string;
  /** `exists`: already in the project; `limit`: over the plan's limit; `invalid`: not a name Zarpa can connect. */
  result: 'created' | 'exists' | 'invalid' | 'limit' | 'error';
  data: Domain | null;
  error: { type: string; message: string } | null;
}

export interface DomainList {
  /** How many match the filters (all pages). */
  total: number;
  domains: Domain[];
  /** Pass back as `cursor` for the next page; `null` on the last one. */
  nextCursor: string | null;
}

export interface ListOptions {
  /** Only this site's domains. */
  siteId?: string;
  status?: DomainStatus;
  /** Part of the name (at most 100 characters). */
  search?: string;
  /** Only wildcards (`true`) or only exact names (`false`). */
  wildcard?: boolean;
  /** 1–500, 100 by default. */
  limit?: number;
  cursor?: string;
}

export interface DomainsApi {
  /** Connects one name to a site (`POST /v1/sites/<site>/domains`). */
  add(siteId: string, domain: string, opts?: { strict?: boolean; isTarget?: boolean }): Promise<Domain>;
  /**
   * Connects many names, 100 per request, and returns one result per name in
   * the order given. A bad name does not stop the others. When a request
   * fails as a whole, throws a {@link DomainsBatchError} carrying the
   * results of the requests that went through.
   */
  addMany(siteId: string, items: readonly DomainItem[]): Promise<BulkResult[]>;
  /** One page of the project's domains (`GET /v1/domains`). */
  list(opts?: ListOptions): Promise<DomainList>;
  get(siteId: string, domain: string): Promise<Domain>;
  /** Checks the DNS now (at most once a minute per domain). */
  verify(siteId: string, domain: string): Promise<Domain>;
  /** Disconnects it; with a server key it is immediate. */
  remove(siteId: string, domain: string): Promise<void>;
  /** The project's domain events after `after`, oldest first (kept 30 days). */
  events(opts?: { after?: string; limit?: number }): Promise<{ events: DomainEvent[]; nextAfter: string | null }>;
}

/** `addMany` stopped at a request that failed as a whole. */
export class DomainsBatchError extends ZarpaError {
  /** The results of the names sent before the failure, in order. */
  readonly results: BulkResult[];

  constructor(message: string, results: BulkResult[], opts: { status?: number; type?: string; cause?: unknown }) {
    super(message, opts);
    this.name = 'DomainsBatchError';
    this.results = results;
  }
}

/** The engine's cap per bulk request. */
export const BULK_MAX = 100;

/**
 * One path segment, fully encoded. `encodeURIComponent` leaves `*` as is, so
 * a wildcard (`*.x.com`) is encoded by hand to `%2A.x.com`.
 */
function seg(what: string, v: unknown): string {
  // `.` and `..` would be resolved away by URL as dot segments.
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > 255 || v === '.' || v === '..') {
    throw new ZarpaConfigError(`domains: ${what} must be a non-empty string.`);
  }
  return encodeURIComponent(v).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function item(v: DomainItem): string | { domain: string; strict?: boolean; isTarget?: boolean } {
  if (typeof v === 'string') {
    seg('each domain', v);
    return v;
  }
  if (typeof v !== 'object' || v === null) throw new ZarpaConfigError('domains.addMany: each item is a name or { domain, strict?, isTarget? }.');
  seg('each domain', v.domain);
  const out: { domain: string; strict?: boolean; isTarget?: boolean } = { domain: v.domain };
  if (v.strict !== undefined) out.strict = Boolean(v.strict);
  if (v.isTarget !== undefined) out.isTarget = Boolean(v.isTarget);
  return out;
}

/** An engine error as a ZarpaError (status, type and cause kept). */
function failed(what: string, e: unknown): ZarpaError {
  const err = e as { code?: unknown; type?: unknown; message?: unknown };
  const opts: { status?: number; type?: string; cause: unknown } = { cause: e };
  if (typeof err.code === 'number') opts.status = err.code;
  if (typeof err.type === 'string') opts.type = err.type;
  return new ZarpaError(`${what}: ${typeof err.message === 'string' ? err.message : 'request failed'}`, opts);
}

/** Domains over a node-appwrite `Client` with a key, or the object `createServerClient` returns. */
export function domains(client: DomainsClientLike | { client: DomainsClientLike }): DomainsApi {
  const c = 'call' in client ? client : client.client;
  const headers = (body: boolean): Record<string, string> => {
    const h: Record<string, string> = { 'X-Appwrite-Project': c.config.project, accept: 'application/json' };
    if (body) h['content-type'] = 'application/json';
    return h;
  };
  const url = (path: string) => new URL(`${c.config.endpoint}/${path}`);
  const send = async (what: string, method: string, path: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    try {
      return await c.call(method, url(path), headers(method !== 'GET' && method !== 'DELETE'), params);
    } catch (e) {
      throw failed(what, e);
    }
  };
  const one = (siteId: string, domain: string) => `sites/${seg('siteId', siteId)}/domains/${seg('domain', domain)}`;

  return Object.freeze({
    async add(siteId: string, domain: string, opts: { strict?: boolean; isTarget?: boolean } = {}) {
      seg('domain', domain);
      const body: Record<string, unknown> = { domain };
      if (opts.strict) body.strict = true;
      if (opts.isTarget) body.isTarget = true;
      return (await send(`domains.add ${domain}`, 'POST', `sites/${seg('siteId', siteId)}/domains`, body)) as Domain;
    },

    async addMany(siteId: string, items: readonly DomainItem[]) {
      if (!Array.isArray(items)) throw new ZarpaConfigError('domains.addMany: items must be a list.');
      // Checked before the first request, so a bad entry sends nothing.
      const all = items.map(item);
      const path = `sites/${seg('siteId', siteId)}/domains/bulk`;
      const out: BulkResult[] = [];
      for (let i = 0; i < all.length; i += BULK_MAX) {
        const chunk = all.slice(i, i + BULK_MAX);
        let r: unknown;
        try {
          r = await c.call('POST', url(path), headers(true), { domains: chunk });
        } catch (e) {
          const base = failed('domains.addMany', e);
          const opts: { status?: number; type?: string; cause: unknown } = { cause: e };
          if (base.status !== undefined) opts.status = base.status;
          if (base.type !== undefined) opts.type = base.type;
          throw new DomainsBatchError(
            `domains.addMany: names ${i + 1}–${i + chunk.length} were not sent (${out.length} already done): ${base.message.replace(/^domains\.addMany: /, '')}`,
            out,
            opts,
          );
        }
        const got = ((r as { results?: unknown })?.results ?? []) as BulkResult[];
        chunk.forEach((sent, k) => {
          const name = typeof sent === 'string' ? sent : sent.domain;
          const r = got[k];
          // Results come in the order sent; one for another name is never attributed here.
          out.push(
            r && r.domain === name
              ? r
              : { domain: name, result: 'error', data: null, error: { type: 'general_server_error', message: 'The engine sent no result for this name.' } },
          );
        });
      }
      return out;
    },

    async list(opts: ListOptions = {}) {
      const q: Record<string, unknown> = {};
      if (opts.siteId !== undefined) q.siteId = opts.siteId;
      if (opts.status !== undefined) q.status = opts.status;
      if (opts.search !== undefined) q.search = opts.search;
      if (opts.wildcard !== undefined) q.wildcard = String(opts.wildcard);
      if (opts.limit !== undefined) q.limit = String(opts.limit);
      if (opts.cursor !== undefined) q.cursor = opts.cursor;
      const r = ((await send('domains.list', 'GET', 'domains', q)) ?? {}) as Partial<DomainList>;
      return { total: Number(r.total ?? 0), domains: r.domains ?? [], nextCursor: r.nextCursor ?? null };
    },

    async get(siteId: string, domain: string) {
      return (await send(`domains.get ${domain}`, 'GET', one(siteId, domain))) as Domain;
    },

    async verify(siteId: string, domain: string) {
      return (await send(`domains.verify ${domain}`, 'PATCH', `${one(siteId, domain)}/verification`)) as Domain;
    },

    async remove(siteId: string, domain: string) {
      await send(`domains.remove ${domain}`, 'DELETE', one(siteId, domain));
    },

    async events(opts: { after?: string; limit?: number } = {}) {
      const q: Record<string, unknown> = {};
      if (opts.after !== undefined) q.after = String(opts.after);
      if (opts.limit !== undefined) q.limit = String(opts.limit);
      const r = ((await send('domains.events', 'GET', 'domains/events', q)) ?? {}) as { events?: DomainEvent[]; nextAfter?: unknown };
      const next = r.nextAfter;
      return { events: r.events ?? [], nextAfter: next === null || next === undefined ? null : String(next) };
    },
  });
}
