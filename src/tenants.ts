// Host -> tenant for multi-tenant apps: which customer a request is for,
// from the host the visitor typed (the app's own host, a subdomain under
// the app's base domain, or the customer's own domain). Server-only.

/** What a host is, for the app. */
export type TenantHost =
  | { kind: 'app' }
  | { kind: 'subdomain'; host: string; label: string; base: string }
  | { kind: 'custom'; host: string };

/** Something that carries request headers. */
export type HostInput = Request | Headers | { headers: Headers | Record<string, string | string[] | undefined> };

/** A resolved request: the app's own host (no tenant) or a tenant's host. */
export type Resolved<T> =
  | { host: { kind: 'app' }; tenant: null }
  | { host: Exclude<TenantHost, { kind: 'app' }>; tenant: T };

export interface ResolverOptions<T> {
  /** The app's own hosts (its dashboard, its marketing site): never looked up. */
  appHosts: readonly string[];
  /**
   * Domains whose one-level subdomains are tenants (`merti.store`: `tienda1.merti.store`).
   * A base domain itself is not an app host: list it in `appHosts` if the app answers there
   * (otherwise it is looked up as `custom`).
   */
  baseDomains?: readonly string[];
  /**
   * The tenant of a host, or `null` when there is none. A throw is not cached. For a
   * `custom` host return the tenant only when that domain is that tenant's and Zarpa
   * verified it (keep the status from the domain events), never on the name alone.
   */
  lookup(host: Exclude<TenantHost, { kind: 'app' }>): Promise<T | null>;
  /** How long an answer (a miss too) is kept, in ms. 60 000 by default. */
  ttlMs?: number;
  /** How many hosts are kept, least recently used dropped first. 1 000 by default. */
  max?: number;
}

export interface TenantResolver<T> {
  /** The tenant the request is for; `null` for an invalid host or a host with no tenant. */
  resolve(input: HostInput): Promise<Resolved<T> | null>;
  /** Drops a host from the cache (all hosts without an argument), e.g. after its tenant changed domain. */
  forget(host?: string): void;
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function headerOf(input: HostInput): string | null {
  const h: unknown = input instanceof Headers ? input : (input as { headers?: unknown }).headers;
  if (h instanceof Headers) return h.get('host');
  if (typeof h === 'object' && h !== null) {
    const v = (h as Record<string, unknown>).host;
    if (typeof v === 'string') return v;
  }
  return null;
}

/** Lowercase, no port, no trailing dot; `null` for an IP or anything that is not a host name. */
function normalize(raw: string): string | null {
  let host = raw.trim().toLowerCase();
  // A bracketed (or bare) IPv6 address is not a tenant's name.
  if (host.startsWith('[') || host.split(':').length > 2) return null;
  const colon = host.indexOf(':');
  if (colon !== -1) {
    if (!/^\d{1,5}$/.test(host.slice(colon + 1))) return null;
    host = host.slice(0, colon);
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (host.length === 0 || host.length > 253) return null;
  const labels = host.split('.');
  if (!labels.every((l) => LABEL_RE.test(l))) return null;
  // An IPv4 address (or any name ending in a number) is not a domain.
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  return host;
}

/**
 * The visitor's host from the `Host` header: lowercase, without port or
 * trailing dot; `null` for an IP address or anything else that is not a
 * host name. On Zarpa the engine puts the real host in `Host` and replaces
 * whatever the client sent; `X-Forwarded-Host` is never read (a visitor
 * could set it to another tenant's domain).
 */
function hostOf(input: HostInput): string | null {
  const raw = headerOf(input);
  return raw === null ? null : normalize(raw);
}

function classify(host: string, appHosts: ReadonlySet<string>, bases: readonly string[]): TenantHost {
  if (appHosts.has(host)) return { kind: 'app' };
  for (const base of bases) {
    if (host.endsWith(`.${base}`)) {
      const label = host.slice(0, -(base.length + 1));
      // Only one level: `a.b.merti.store` is a customer's own name, not a store label.
      if (!label.includes('.')) return { kind: 'subdomain', host, label, base };
    }
  }
  return { kind: 'custom', host };
}

function createResolver<T>(opts: ResolverOptions<T>): TenantResolver<T> {
  const clean = (list: readonly string[] | undefined) =>
    (list ?? []).map((h) => normalize(h)).filter((h): h is string => h !== null);
  const appHosts = new Set(clean(opts.appHosts));
  // Longest first, so `tiendas.merti.app` wins over `merti.app`.
  const bases = clean(opts.baseDomains).sort((a, b) => b.length - a.length);
  const ttl = opts.ttlMs ?? 60_000;
  const max = Math.max(1, opts.max ?? 1_000);
  // A Map keeps insertion order: re-inserting on a hit makes it the newest.
  const cache = new Map<string, { tenant: T | null; until: number }>();
  const inflight = new Map<string, Promise<T | null>>();

  async function tenantOf(th: Exclude<TenantHost, { kind: 'app' }>): Promise<T | null> {
    const hit = cache.get(th.host);
    if (hit && hit.until > Date.now()) {
      cache.delete(th.host);
      cache.set(th.host, hit);
      return hit.tenant;
    }
    if (hit) cache.delete(th.host);
    // Concurrent requests for one host share a single lookup.
    let p = inflight.get(th.host);
    if (!p) {
      const mine: Promise<T | null> = opts.lookup(th).then((tenant) => {
        // Kept only if no forget() happened meanwhile (it drops the lookup in flight).
        if (inflight.get(th.host) === mine) cache.set(th.host, { tenant, until: Date.now() + ttl });
        while (cache.size > max) cache.delete(cache.keys().next().value!);
        return tenant;
      });
      p = mine;
      inflight.set(th.host, p);
      // Errors are not cached: the next request tries again.
      const done = () => {
        if (inflight.get(th.host) === mine) inflight.delete(th.host);
      };
      p.then(done, done);
    }
    return p;
  }

  return Object.freeze({
    async resolve(input: HostInput): Promise<Resolved<T> | null> {
      const host = hostOf(input);
      if (host === null) return null;
      const th = classify(host, appHosts, bases);
      if (th.kind === 'app') return { host: th, tenant: null };
      const tenant = await tenantOf(th);
      return tenant === null ? null : { host: th, tenant };
    },
    forget(host?: string) {
      if (host === undefined) {
        cache.clear();
        inflight.clear();
        return;
      }
      const h = normalize(host);
      if (h !== null) {
        cache.delete(h);
        inflight.delete(h);
      }
    },
  });
}

/**
 * Host -> tenant helpers: `tenants.hostOf(request)` and
 * `tenants.createResolver({ appHosts, baseDomains, lookup })`.
 */
export const tenants = Object.freeze({ hostOf, createResolver });
