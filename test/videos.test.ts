// Video helpers: hosted player links, the embed snippet and the JWT keeper.
import { Client } from 'appwrite';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createBrowserClient, JWT_HEADER, videos, ZarpaConfigError, type XhrLike } from '../src/index.js';

const HOST = 'player.zarpa.test';
const JWT1 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsIm4iOjF9.c2lnMQ';
const JWT2 = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSIsIm4iOjJ9.c2lnMg';
const pub = { endpoint: 'https://api.zarpa.test/v1', projectId: 'p1', databaseId: 'main' };
const client = new Client().setEndpoint(pub.endpoint).setProject('p1');

function refused(fn: () => unknown, re: RegExp) {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ZarpaConfigError);
  expect((err as Error).message).toMatch(re);
}

describe('videos.playerUrl', () => {
  test('player_url_matches_engine_host_and_params', () => {
    expect(videos.playerUrl(client, 'v1', { playerHost: HOST })).toBe(`https://${HOST}/player/v1?project=p1`);
    const url = videos.playerUrl(client, 'clip.2024', {
      playerHost: HOST,
      start: '1m30s',
      autoplay: true,
      muted: true,
      loop: false,
      controls: false,
      color: '#FF6600',
    });
    const u = new URL(url);
    expect(`${u.origin}${u.pathname}`).toBe(`https://${HOST}/player/clip.2024`);
    expect([...u.searchParams]).toEqual([
      ['project', 'p1'],
      ['start', '1m30s'],
      ['autoplay', '1'],
      ['muted', '1'],
      ['loop', '0'],
      ['controls', '0'],
      ['color', 'ff6600'],
    ]);
    // Controls are on by default: `controls: true` adds nothing.
    expect(videos.playerUrl(client, 'v1', { playerHost: HOST, controls: true })).toBe(`https://${HOST}/player/v1?project=p1`);
    // The other start forms, a port, and a public config as the target.
    expect(new URL(videos.playerUrl(pub, 'v1', { playerHost: 'localhost:8443', start: 90 })).searchParams.get('start')).toBe('90');
    expect(new URL(videos.playerUrl(createBrowserClient(pub).client, 'v1', { playerHost: HOST, start: '1:02:03' })).searchParams.get('start')).toBe('1:02:03');
    expect(videos.playerUrl(pub, 'v1', { playerHost: HOST, color: 'abc' })).toContain('color=abc');
  });

  test('jwt_only_in_fragment', () => {
    const url = videos.playerUrl(client, 'v1', { playerHost: HOST, jwt: JWT1, autoplay: true });
    const u = new URL(url);
    expect(u.hash).toBe(`#jwt=${JWT1}`);
    expect(u.search).not.toContain(JWT1);
    expect(u.searchParams.has('jwt')).toBe(false);
    expect(url.indexOf('#')).toBeGreaterThan(url.indexOf('autoplay=1'));
    // A malformed JWT is refused without echoing it.
    const bad = 'not-a-jwt-value';
    let err: unknown;
    try {
      videos.playerUrl(client, 'v1', { playerHost: HOST, jwt: bad });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ZarpaConfigError);
    expect((err as Error).message).not.toContain(bad);
  });

  test('refuses a bad color', () => {
    for (const color of ['ff66', 'gggggg', '#12345', 'red', 'ff6600;x', '']) {
      refused(() => videos.playerUrl(client, 'v1', { playerHost: HOST, color }), /color/);
    }
  });

  test('refuses a bad start', () => {
    for (const start of ['1m30', '-5', '1:2:3:4', '90; x', '1:60', 'abc', '', -1, Number.NaN, Infinity] as const) {
      refused(() => videos.playerUrl(client, 'v1', { playerHost: HOST, start }), /start/);
    }
  });

  test('refuses a bad player host', () => {
    for (const playerHost of ['https://player.zarpa.test', 'player.zarpa.test/x', 'Player.Zarpa.Test', 'player.zarpa.test:0', 'player.zarpa.test:99999', 'a b', '', '-x.test', 'x..test', 'user@x.test']) {
      refused(() => videos.playerUrl(client, 'v1', { playerHost }), /playerHost/);
    }
    refused(() => videos.playerUrl(client, 'v1', undefined as never), /playerHost/);
  });

  test('refuses a bad video id or a client without a project', () => {
    for (const id of ['', '../x', '_x', 'a'.repeat(37), 'a/b', 'a b']) {
      refused(() => videos.playerUrl(client, id, { playerHost: HOST }), /videoId/);
    }
    refused(() => videos.playerUrl(new Client(), 'v1', { playerHost: HOST }), /project/);
    refused(() => videos.playerUrl(client, 'v1', { playerHost: HOST, autoplay: 'yes' as never }), /autoplay/);
  });
});

describe('videos.embedHtml', () => {
  test('embed_html_escapes_title_and_has_allow', () => {
    const html = videos.embedHtml(client, 'v1', {
      playerHost: HOST,
      title: `Tom & "Jerry" <script>alert('x')</script>`,
      width: 640,
      height: 360,
      muted: true,
    });
    expect(html).toBe(
      `<iframe src="https://${HOST}/player/v1?project=p1&#38;muted=1" ` +
        `title="Tom &#38; &#34;Jerry&#34; &#60;script&#62;alert(&#39;x&#39;)&#60;/script&#62;" width="640" height="360" ` +
        'allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowfullscreen loading="lazy" referrerpolicy="no-referrer"></iframe>',
    );
    expect(html).not.toContain('<script>');
    expect(videos.embedHtml(client, 'v1', { playerHost: HOST })).toContain('title="Video"');
    refused(() => videos.embedHtml(client, 'v1', { playerHost: HOST, width: '100%' as never }), /width/);
    refused(() => videos.embedHtml(client, 'v1', { playerHost: HOST, height: 0 }), /height/);
  });
});

describe('videos.attachJwt', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function account(...jwts: (string | Error)[]) {
    const queue = [...jwts];
    return {
      createJWT: vi.fn(async () => {
        const next = queue.length > 1 ? queue.shift()! : queue[0]!;
        if (next instanceof Error) throw next;
        return { jwt: next };
      }),
    };
  }

  test('attach_jwt_refreshes_before_expiry_and_stops_on_dispose', async () => {
    vi.useFakeTimers();
    const headers = new Map<string, string>();
    const player = { setHeader: (n: string, v: string) => headers.set(n, v), removeHeader: (n: string) => headers.delete(n) };
    const acct = account(JWT1, JWT2);
    const a = videos.attachJwt(player, acct);
    await a.ready;
    expect(headers.get(JWT_HEADER)).toBe(JWT1);
    expect(acct.createJWT).toHaveBeenCalledTimes(1);

    // 10 minutes in, well before the 15-minute expiry, a new JWT is in place.
    await vi.advanceTimersByTimeAsync(599_999);
    expect(acct.createJWT).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(acct.createJWT).toHaveBeenCalledTimes(2);
    expect(headers.get(JWT_HEADER)).toBe(JWT2);

    a.dispose();
    expect(headers.has(JWT_HEADER)).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(acct.createJWT).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('a failed refresh keeps the previous JWT and retries at the next tick', async () => {
    vi.useFakeTimers();
    const headers = new Map<string, string>();
    const errors: unknown[] = [];
    const acct = account(JWT1, new Error('offline'), JWT2);
    const a = videos.attachJwt({ setHeader: (n, v) => headers.set(n, v) }, acct, { refreshMs: 60_000, onError: (e) => errors.push(e) });
    await a.ready;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errors).toHaveLength(1);
    expect(headers.get(JWT_HEADER)).toBe(JWT1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(headers.get(JWT_HEADER)).toBe(JWT2);
    a.dispose();
  });

  test('the first failure rejects ready without an unhandled rejection', async () => {
    vi.useFakeTimers();
    const errors: unknown[] = [];
    const a = videos.attachJwt({ setHeader: () => {} }, account(new Error('no session')), { onError: (e) => errors.push(e) });
    await expect(a.ready).rejects.toThrow('no session');
    expect(errors).toHaveLength(1);
    a.dispose();
  });

  test('hls.js: installs xhrSetup, chains the previous one and restores it on dispose', async () => {
    const calls: string[] = [];
    const prev = (_xhr: XhrLike, url: string) => {
      calls.push(`prev ${url}`);
    };
    const hls = { config: { xhrSetup: prev } as { xhrSetup?: (xhr: XhrLike, url: string) => void | Promise<void> } };
    const a = videos.attachJwt(hls, account(JWT1), { origins: ['https://api.zarpa.test'] });
    await a.ready;
    expect(hls.config.xhrSetup).not.toBe(prev);

    const xhr = {
      readyState: 0,
      open: vi.fn(function (this: { readyState: number }) {
        this.readyState = 1;
      }),
      setRequestHeader: vi.fn(),
    };
    await hls.config.xhrSetup!(xhr, 'https://api.zarpa.test/v1/videos/v1/master.m3u8');
    expect(calls).toEqual(['prev https://api.zarpa.test/v1/videos/v1/master.m3u8']);
    expect(xhr.open).toHaveBeenCalledWith('GET', 'https://api.zarpa.test/v1/videos/v1/master.m3u8', true);
    expect(xhr.setRequestHeader).toHaveBeenCalledWith(JWT_HEADER, JWT1);

    a.dispose();
    expect(hls.config.xhrSetup).toBe(prev);

    // Without a previous hook, dispose removes ours.
    const bare = { config: {} as { xhrSetup?: (xhr: XhrLike, url: string) => void | Promise<void> } };
    const b = videos.attachJwt(bare, account(JWT1), { origins: ['https://api.zarpa.test'] });
    await b.ready;
    expect(typeof bare.config.xhrSetup).toBe('function');
    b.dispose();
    expect('xhrSetup' in bare.config).toBe(false);
  });

  test('shaka: registers a request filter and unregisters it on dispose', async () => {
    const filters = new Set<(type: number, request: { headers: Record<string, string>; uris?: string[] }) => void>();
    const engine = {
      registerRequestFilter: vi.fn((f) => filters.add(f)),
      unregisterRequestFilter: vi.fn((f) => filters.delete(f)),
    };
    const player = { getNetworkingEngine: () => engine };
    const a = videos.attachJwt(player, account(JWT1), { origins: ['https://api.zarpa.test'] });
    expect(filters.size).toBe(1);
    await a.ready;
    const request = { headers: {} as Record<string, string>, uris: ['https://api.zarpa.test/v1/videos/v1/master.m3u8'] };
    for (const f of filters) f(0, request);
    expect(request.headers[JWT_HEADER]).toBe(JWT1);

    a.dispose();
    expect(engine.unregisterRequestFilter).toHaveBeenCalledTimes(1);
    expect(filters.size).toBe(0);
  });

  test('the JWT goes only to the engine origin, never to other hosts the player fetches', async () => {
    // hls.js: the origin comes from the appwrite Account's client.
    const acct = { ...account(JWT1), client: { config: { endpoint: 'https://api.zarpa.test/v1' } } };
    const hls = { config: {} as { xhrSetup?: (xhr: XhrLike, url: string) => void | Promise<void> } };
    const a = videos.attachJwt(hls, acct);
    await a.ready;
    const xhr = () => ({ readyState: 1, open: vi.fn(), setRequestHeader: vi.fn() });
    const cdn = xhr();
    await hls.config.xhrSetup!(cdn, 'https://cdn.example/ads/segment.ts');
    expect(cdn.setRequestHeader).not.toHaveBeenCalled();
    const look = xhr();
    await hls.config.xhrSetup!(look, 'https://api.zarpa.test.evil.example/v1/videos/v1/master.m3u8');
    expect(look.setRequestHeader).not.toHaveBeenCalled();
    const ours = xhr();
    await hls.config.xhrSetup!(ours, 'https://api.zarpa.test/v1/videos/v1/master.m3u8');
    expect(ours.setRequestHeader).toHaveBeenCalledWith(JWT_HEADER, JWT1);
    a.dispose();

    // Shaka: the request's first URI decides.
    const filters: ((type: number, request: { headers: Record<string, string>; uris?: string[] }) => void)[] = [];
    const player = { getNetworkingEngine: () => ({ registerRequestFilter: (f: never) => filters.push(f), unregisterRequestFilter: () => {} }) };
    const b = videos.attachJwt(player, account(JWT1), { origins: ['https://api.zarpa.test'] });
    await b.ready;
    const other = { headers: {} as Record<string, string>, uris: ['https://analytics.example/beacon'] };
    filters[0]!(0, other);
    expect(other.headers[JWT_HEADER]).toBeUndefined();
    // Shaka retries and falls back through every URI: all must be the engine's.
    const mixed = { headers: {} as Record<string, string>, uris: ['https://api.zarpa.test/v1/videos/v1/master.m3u8', 'https://cdn.example/mirror.m3u8'] };
    filters[0]!(0, mixed);
    expect(mixed.headers[JWT_HEADER]).toBeUndefined();
    const none = { headers: {} as Record<string, string>, uris: [] as string[] };
    filters[0]!(0, none);
    expect(none.headers[JWT_HEADER]).toBeUndefined();
    const both = { headers: {} as Record<string, string>, uris: ['https://api.zarpa.test/a', 'https://api.zarpa.test/b'] };
    filters[0]!(0, both);
    expect(both.headers[JWT_HEADER]).toBe(JWT1);
    b.dispose();

    // A player that fetches URLs and no origin to limit the JWT to: refused.
    refused(() => videos.attachJwt({ config: {} }, account(JWT1)), /origin/);
    refused(() => videos.attachJwt(player, account(JWT1), { origins: ['javascript:alert(1)'] }), /origin/);
  });

  test('refuses a bad refreshMs or an unknown player', () => {
    for (const refreshMs of [9_999, 840_001, 1.5e4 + 0.5, Number.NaN]) {
      refused(() => videos.attachJwt({ setHeader: () => {} }, account(JWT1), { refreshMs }), /refreshMs/);
    }
    refused(() => videos.attachJwt({} as never, account(JWT1)), /player/);
    refused(() => videos.attachJwt({ getNetworkingEngine: () => null }, account(JWT1)), /networking engine/);
  });

  test('a createJWT answer that is not a JWT is an error that does not echo it', async () => {
    vi.useFakeTimers();
    const errors: Error[] = [];
    const a = videos.attachJwt({ setHeader: () => {} }, account('leaked value'), { onError: (e) => errors.push(e as Error) });
    await expect(a.ready).rejects.toThrow(/did not return a JWT/);
    expect(errors[0]!.message).not.toContain('leaked value');
    a.dispose();
  });
});
