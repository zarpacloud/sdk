// Host -> tenant helpers for multi-tenant apps (server entry).
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as browser from '../src/index.js';
import { tenants, type TenantHost } from '../src/server.js';

const req = (host: string | null, extra: Record<string, string> = {}) => {
  const h = new Headers(extra);
  if (host !== null) h.set('host', host);
  return new Request('http://placeholder.invalid/', { headers: h });
};

describe('tenants.hostOf', () => {
  test('hostOf_normalizes_and_ignores_forwarded_host', () => {
    expect(tenants.hostOf(req('Tienda.Cliente.COM:443'))).toBe('tienda.cliente.com');
    expect(tenants.hostOf(req('tienda.cliente.com.'))).toBe('tienda.cliente.com');
    expect(tenants.hostOf(new Headers({ host: 'a.merti.store' }))).toBe('a.merti.store');
    expect(tenants.hostOf({ headers: new Headers({ host: 'a.merti.store:8080' }) })).toBe('a.merti.store');
    // Node's IncomingMessage carries a plain object.
    expect(tenants.hostOf({ headers: { host: 'B.merti.store' } })).toBe('b.merti.store');
    // A visitor can send X-Forwarded-Host; it never decides the tenant.
    expect(tenants.hostOf(req('tienda.cliente.com', { 'x-forwarded-host': 'victima.com' }))).toBe('tienda.cliente.com');
    expect(tenants.hostOf(req(null, { 'x-forwarded-host': 'victima.com' }))).toBeNull();
    expect(tenants.hostOf({ headers: { 'x-forwarded-host': 'victima.com' } })).toBeNull();
  });

  test('hostOf_rejects_ips_and_garbage', () => {
    for (const bad of [
      '10.0.0.1',
      '10.0.0.1:8080',
      '[2001:db8::1]',
      '[2001:db8::1]:443',
      '2001:db8::1',
      '',
      '  ',
      'a..b.com',
      '-a.com',
      'a_b.com',
      'tienda.com:abc',
      'tienda.com/x',
      'tiénda.com',
      `${'a'.repeat(64)}.com`,
      `${'a.'.repeat(127)}com`,
      'x.123',
    ]) {
      expect(tenants.hostOf(req(bad)), bad).toBeNull();
    }
  });
});

describe('tenants.createResolver', () => {
  afterEach(() => vi.useRealTimers());

  const make = (lookup: (h: Exclude<TenantHost, { kind: 'app' }>) => Promise<string | null>, ttlMs?: number) =>
    tenants.createResolver({
      appHosts: ['app.merti.com', 'Merti.com'],
      baseDomains: ['merti.store', 'tiendas.merti.app', 'merti.app'],
      lookup,
      ...(ttlMs === undefined ? {} : { ttlMs }),
    });

  test('resolver_classifies_app_subdomain_and_custom', async () => {
    const seen: TenantHost[] = [];
    const r = make(async (h) => {
      seen.push(h);
      return h.kind === 'subdomain' ? `store:${h.label}` : `custom:${h.host}`;
    });
    // The app's own host never reaches lookup.
    expect(await r.resolve(req('merti.com'))).toEqual({ host: { kind: 'app' }, tenant: null });
    expect(await r.resolve(req('tienda1.merti.store'))).toEqual({
      host: { kind: 'subdomain', host: 'tienda1.merti.store', label: 'tienda1', base: 'merti.store' },
      tenant: 'store:tienda1',
    });
    // The longest base wins.
    expect((await r.resolve(req('x.tiendas.merti.app')))!.host).toEqual({
      kind: 'subdomain',
      host: 'x.tiendas.merti.app',
      label: 'x',
      base: 'tiendas.merti.app',
    });
    // Two levels under a base is a customer's own name.
    expect(await r.resolve(req('a.b.merti.store'))).toEqual({ host: { kind: 'custom', host: 'a.b.merti.store' }, tenant: 'custom:a.b.merti.store' });
    expect(await r.resolve(req('www.cliente.com'))).toEqual({ host: { kind: 'custom', host: 'www.cliente.com' }, tenant: 'custom:www.cliente.com' });
    // An invalid host is no tenant, without a lookup.
    expect(await r.resolve(req('10.0.0.1'))).toBeNull();
    expect(seen.map((h) => h.kind)).toEqual(['subdomain', 'subdomain', 'custom', 'custom']);
  });

  test('resolver_caches_hits_and_misses_until_ttl', async () => {
    vi.useFakeTimers();
    const lookup = vi.fn(async (h: Exclude<TenantHost, { kind: 'app' }>) => (h.host === 'tienda.cliente.com' ? 't1' : null));
    const r = make(lookup, 1_000);
    expect((await r.resolve(req('tienda.cliente.com')))!.tenant).toBe('t1');
    expect((await r.resolve(req('TIENDA.cliente.com:443')))!.tenant).toBe('t1');
    expect(await r.resolve(req('nadie.com'))).toBeNull();
    expect(await r.resolve(req('nadie.com'))).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_001);
    await r.resolve(req('tienda.cliente.com'));
    await r.resolve(req('nadie.com'));
    expect(lookup).toHaveBeenCalledTimes(4);
    // forget drops one host; the next request looks it up again.
    r.forget('nadie.com');
    await r.resolve(req('nadie.com'));
    expect(lookup).toHaveBeenCalledTimes(5);

    // forget() during a lookup: its (old) answer is not kept.
    let release!: (v: string | null) => void;
    const slowOld = vi.fn(() => new Promise<string | null>((r) => (release = r)));
    const r3 = make(slowOld);
    const pending = r3.resolve(req('moved.com'));
    r3.forget('moved.com');
    release('old-tenant');
    await pending;
    const again = r3.resolve(req('moved.com'));
    expect(slowOld).toHaveBeenCalledTimes(2);
    release('new-tenant');
    expect((await again)!.tenant).toBe('new-tenant');

    // Concurrent requests share one lookup.
    const slow = vi.fn(async () => 't');
    const r2 = make(slow);
    await Promise.all([r2.resolve(req('a.com')), r2.resolve(req('a.com')), r2.resolve(req('a.com'))]);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  test('resolver_keeps_at_most_max_hosts', async () => {
    const lookup = vi.fn(async (h: Exclude<TenantHost, { kind: 'app' }>) => h.host);
    const r = tenants.createResolver({ appHosts: [], lookup, max: 2 });
    await r.resolve(req('a.com'));
    await r.resolve(req('b.com'));
    await r.resolve(req('a.com')); // a.com is now the most recent
    await r.resolve(req('c.com')); // drops b.com
    await r.resolve(req('a.com'));
    expect(lookup).toHaveBeenCalledTimes(3);
    await r.resolve(req('b.com'));
    expect(lookup).toHaveBeenCalledTimes(4);
  });

  test('resolver_does_not_cache_errors', async () => {
    let fail = true;
    const lookup = vi.fn(async () => {
      if (fail) throw new Error('database down');
      return 't1';
    });
    const r = make(lookup);
    await expect(r.resolve(req('tienda.cliente.com'))).rejects.toThrow('database down');
    fail = false;
    expect((await r.resolve(req('tienda.cliente.com')))!.tenant).toBe('t1');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  test('tenants_is_server_only', () => {
    expect('tenants' in browser).toBe(false);
    expect(Object.isFrozen(tenants)).toBe(true);
  });
});
