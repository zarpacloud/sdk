// Video helpers. Browser-safe: links to the hosted player, an embed snippet,
// and a JWT keeper for apps that play private videos with their own player.
//
// Private playback sends the user's JWT as `X-Appwrite-JWT`. The hosted
// player reads it from the URL fragment (`#jwt=`), which browsers never send
// to a server, and removes it from the address bar at once; the JWT never
// goes in the query string, where logs, proxies and `Referer` would see it.
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** A client (`config.project`) or a public config (`projectId`). */
export type VideoTargetLike = { config: { project: string; endpoint?: string } } | { projectId: string };

export interface PlayerUrlOptions {
  /**
   * The hosted player's host name (for example `player.zarpa.app`): a
   * deployment setting the engine does not announce, so it is required.
   * Host only: no scheme, no path; an optional `:port`.
   */
  playerHost: string;
  /** Where playback starts: seconds, or `90`, `1m30s`, `1:02:03`. */
  start?: number | string;
  /** Browsers only autoplay muted videos; pair it with `muted: true`. */
  autoplay?: boolean;
  muted?: boolean;
  loop?: boolean;
  /** On by default; `false` hides the controls. */
  controls?: boolean;
  /** Accent colour: 3 or 6 hex digits, with or without a leading `#`. */
  color?: string;
  /**
   * A JWT for a private video (`account.createJWT()`). It goes only in the
   * URL fragment. Whoever holds the link plays as that user until the JWT
   * expires (15 minutes), so never put it in a page served to others.
   */
  jwt?: string;
}

export interface EmbedHtmlOptions extends PlayerUrlOptions {
  /** The iframe's accessible title. Default `Video`. */
  title?: string;
  /** Pixels (whole number). */
  width?: number;
  /** Pixels (whole number). */
  height?: number;
}

/** The parts of an `XMLHttpRequest` the hls.js hook uses. */
export interface XhrLike {
  readonly readyState: number;
  open(method: string, url: string, async?: boolean): void;
  setRequestHeader(name: string, value: string): void;
}

/** Any player that takes a request header by name. */
export interface HeaderPlayerLike {
  setHeader(name: string, value: string): void;
  /** Called on `dispose()` when present. */
  removeHeader?(name: string): void;
}

/** An hls.js instance (`new Hls()`): the hook goes in `config.xhrSetup`. */
export interface HlsLike {
  config: {
    // Method syntax on purpose: hls.js declares the first argument as XMLHttpRequest.
    xhrSetup?(xhr: XhrLike, url: string): void | Promise<void>;
  };
}

/** A shaka.Player: the hook is a request filter on its networking engine. */
export interface ShakaLike {
  getNetworkingEngine(): ShakaNetworkingEngineLike | null;
}

export interface ShakaNetworkingEngineLike {
  registerRequestFilter(filter: ShakaRequestFilter): void;
  unregisterRequestFilter(filter: ShakaRequestFilter): void;
}

export type ShakaRequestFilter = (type: number, request: { headers: Record<string, string>; uris?: string[] }) => void;

export type JwtPlayerLike = HeaderPlayerLike | HlsLike | ShakaLike;

/** The part of `appwrite` `Account` used to get a JWT (its `client` gives the engine origin). */
export interface JwtAccountLike {
  createJWT(): Promise<{ jwt: string }>;
  client?: { config?: { endpoint?: string } };
}

export interface AttachJwtOptions {
  /** How often to fetch a new JWT, in ms. Default 600 000 (10 min; a JWT lives 15). From 10 000 to 840 000. */
  refreshMs?: number;
  /** Called when getting a JWT fails. The previous JWT stays in use and the next tick tries again. */
  onError?: (err: unknown) => void;
  /**
   * Origins that receive the JWT (`https://api.example.com`). Default: the
   * origin of the account's client endpoint. hls.js and Shaka requests to
   * any other host (a CDN, ads, analytics) never get it. A player with only
   * `setHeader` cannot tell hosts apart: use it only with a player that
   * fetches from the engine alone.
   */
  origins?: string[];
}

export interface JwtAttachment {
  /** Settles after the first JWT: resolves once it is installed, rejects when getting it failed (later ticks keep trying). */
  ready: Promise<void>;
  /** Stops refreshing and removes the hook from the player. */
  dispose(): void;
}

/** The header the engine reads on private playback requests. */
export const JWT_HEADER = 'X-Appwrite-JWT';

// Appwrite ids: letters, digits, period, hyphen, underscore; max 36; no leading special char.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
// Lowercase DNS labels joined by dots, optional :port.
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::(\d{1,5}))?$/;
// The start forms the player parses: seconds, `1h2m3s` units, or `m:ss` / `h:mm:ss`.
const START_RES = [/^\d{1,6}(?:\.\d{1,3})?$/, /^(?=\d)(?:\d{1,3}h)?(?:\d{1,4}m)?(?:\d{1,6}s)?$/, /^(?:\d{1,3}:)?\d{1,4}:[0-5]\d$/];
const COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
// Three base64url segments, as the engine issues JWTs.
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const FLAGS = ['autoplay', 'muted', 'loop'] as const;
const MIN_REFRESH = 10_000;
const MAX_REFRESH = 840_000;

/** The origins `attachJwt` may send the JWT to: `origins`, else the account client's endpoint origin. */
function jwtOrigins(origins: string[] | undefined, account: JwtAccountLike): Set<string> {
  const raw = origins ?? (account?.client?.config?.endpoint ? [account.client.config.endpoint] : []);
  const out = new Set<string>();
  for (const o of raw) {
    let u: URL | undefined;
    try {
      u = new URL(o);
    } catch {
      u = undefined;
    }
    const local = u && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
    if (!u || !(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.username || u.password) {
      throw new ZarpaConfigError('videos.attachJwt: each origin must be an https URL (http only on localhost).');
    }
    out.add(u.origin);
  }
  if (out.size === 0) {
    throw new ZarpaConfigError(
      'videos.attachJwt: no origin to send the JWT to: pass origins (the engine origin) or an account whose client has an endpoint.',
    );
  }
  return out;
}

function projectOf(target: VideoTargetLike): string {
  const project = target && typeof target === 'object' ? ('config' in target ? target.config?.project : target.projectId) : undefined;
  if (typeof project !== 'string' || !ID_RE.test(project)) {
    throw new ZarpaConfigError('videos: the client has no valid project id (set it with client.setProject).');
  }
  return project;
}

function hostOf(raw: unknown): string {
  const m = typeof raw === 'string' && raw.length <= 253 ? HOST_RE.exec(raw) : null;
  const port = m?.[1];
  if (!m || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    throw new ZarpaConfigError('videos: playerHost must be a lowercase host name with an optional :port (for example player.zarpa.app), without https:// or a path.');
  }
  return raw as string;
}

function startOf(v: number | string): string {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0 || v > 1e7) throw new ZarpaConfigError('videos: start must be a non-negative number of seconds.');
    return String(v);
  }
  if (typeof v !== 'string' || !START_RES.some((re) => re.test(v))) {
    throw new ZarpaConfigError('videos: start must be seconds, or a time like 90, 1m30s or 1:02:03.');
  }
  return v;
}

function colorOf(v: unknown): string {
  const c = typeof v === 'string' && v.startsWith('#') ? v.slice(1) : v;
  if (typeof c !== 'string' || !COLOR_RE.test(c)) {
    throw new ZarpaConfigError('videos: color must be 3 or 6 hex digits (for example ff6600).');
  }
  return c.toLowerCase();
}

function flagOf(name: string, v: unknown): string {
  if (typeof v !== 'boolean') throw new ZarpaConfigError(`videos: ${name} must be true or false.`);
  return v ? '1' : '0';
}

function isJwt(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 4096 && JWT_RE.test(v);
}

/**
 * The hosted player's URL for one video:
 * `https://<playerHost>/player/<videoId>?project=<project>&…`. No request is
 * made. A `jwt` goes only in the fragment (`#jwt=`), never in the query.
 */
export function playerUrl(target: VideoTargetLike, videoId: string, opts: PlayerUrlOptions): string {
  if (!opts || typeof opts !== 'object') throw new ZarpaConfigError('videos: options with playerHost are required.');
  const host = hostOf(opts.playerHost);
  if (typeof videoId !== 'string' || !ID_RE.test(videoId)) {
    throw new ZarpaConfigError("videos: videoId is not a valid id (letters, digits, '.', '-', '_'; up to 36 characters).");
  }
  const url = new URL(`https://${host}/player/${encodeURIComponent(videoId)}`);
  url.searchParams.append('project', projectOf(target));
  if (opts.start !== undefined) url.searchParams.append('start', startOf(opts.start));
  for (const k of FLAGS) {
    if (opts[k] !== undefined) url.searchParams.append(k, flagOf(k, opts[k]));
  }
  // Controls are on unless turned off.
  if (opts.controls !== undefined && flagOf('controls', opts.controls) === '0') url.searchParams.append('controls', '0');
  if (opts.color !== undefined) url.searchParams.append('color', colorOf(opts.color));
  if (opts.jwt !== undefined) {
    // Never echo the value: it is a credential.
    if (!isJwt(opts.jwt)) throw new ZarpaConfigError('videos: jwt must be a JWT (the `jwt` of account.createJWT()).');
    url.hash = `jwt=${encodeURIComponent(opts.jwt)}`;
  }
  return url.toString();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function sizeOf(name: string, v: unknown): string {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10_000) {
    throw new ZarpaConfigError(`videos: ${name} must be a whole number of pixels from 1 to 10000.`);
  }
  return String(v);
}

/**
 * An `<iframe>` that embeds the hosted player. A `jwt` here ends up in the
 * page's HTML: anyone who sees that page can play the video as that user
 * until the JWT expires. Embed public videos this way, or build the iframe
 * in the viewer's own browser for private ones.
 */
export function embedHtml(target: VideoTargetLike, videoId: string, opts: EmbedHtmlOptions): string {
  const src = playerUrl(target, videoId, opts);
  const title = opts.title === undefined ? 'Video' : opts.title;
  if (typeof title !== 'string') throw new ZarpaConfigError('videos: title must be a string.');
  const attrs = [`src="${escapeHtml(src)}"`, `title="${escapeHtml(title)}"`];
  if (opts.width !== undefined) attrs.push(`width="${sizeOf('width', opts.width)}"`);
  if (opts.height !== undefined) attrs.push(`height="${sizeOf('height', opts.height)}"`);
  attrs.push(
    'allow="autoplay; fullscreen; picture-in-picture; encrypted-media"',
    'allowfullscreen',
    'loading="lazy"',
    'referrerpolicy="no-referrer"',
  );
  return `<iframe ${attrs.join(' ')}></iframe>`;
}

function isShaka(p: unknown): p is ShakaLike {
  return typeof (p as ShakaLike | null)?.getNetworkingEngine === 'function';
}

function isHls(p: unknown): p is HlsLike {
  const config = (p as HlsLike | null)?.config;
  return typeof config === 'object' && config !== null;
}

function isHeaderPlayer(p: unknown): p is HeaderPlayerLike {
  return typeof (p as HeaderPlayerLike | null)?.setHeader === 'function';
}

/**
 * Keeps a fresh JWT on every request of your own player, for private
 * videos: an hls.js instance (`config.xhrSetup`), a shaka.Player (a request
 * filter) or anything with `setHeader(name, value)`. Gets a JWT at once,
 * then a new one every `refreshMs`. A failed refresh keeps the previous JWT
 * and tries again at the next tick. Attach before loading the source so the
 * first manifest request carries the JWT (`await ready`).
 */
export function attachJwt(player: JwtPlayerLike, account: JwtAccountLike, opts: AttachJwtOptions = {}): JwtAttachment {
  const refreshMs = opts.refreshMs ?? 600_000;
  if (!Number.isInteger(refreshMs) || refreshMs < MIN_REFRESH || refreshMs > MAX_REFRESH) {
    throw new ZarpaConfigError(`videos.attachJwt: refreshMs must be a whole number of ms from ${MIN_REFRESH} to ${MAX_REFRESH}.`);
  }
  if (typeof account?.createJWT !== 'function') {
    throw new ZarpaConfigError('videos.attachJwt: account must have createJWT() (an appwrite Account).');
  }
  const onError = opts.onError;
  // Set for players that fetch URLs (hls.js, Shaka), once the player is known to be usable.
  let allowed = new Set<string>();
  const sendsTo = (url: string | undefined): boolean => {
    if (typeof url !== 'string') return false;
    try {
      return allowed.has(new URL(url).origin);
    } catch {
      return false;
    }
  };

  let current: string | undefined;
  let disposed = false;
  let inflight = false;
  let push: (jwt: string) => void = () => {};
  let detach: () => void = () => {};

  if (isShaka(player)) {
    const engine = player.getNetworkingEngine();
    if (!engine) throw new ZarpaConfigError('videos.attachJwt: the shaka player has no networking engine (was it destroyed?).');
    allowed = jwtOrigins(opts.origins, account);
    const filter: ShakaRequestFilter = (_type, request) => {
      // Shaka retries and falls back through every URI of a request: each must be the engine's.
      const uris = request.uris ?? [];
      if (current && uris.length > 0 && uris.every((u) => sendsTo(u))) request.headers[JWT_HEADER] = current;
    };
    engine.registerRequestFilter(filter);
    detach = () => engine.unregisterRequestFilter(filter);
  } else if (isHls(player)) {
    allowed = jwtOrigins(opts.origins, account);
    const config = player.config;
    const prev = config.xhrSetup;
    const setup = function (this: unknown, xhr: XhrLike, url: string): void | Promise<void> {
      const apply = () => {
        // hls.js opens the request itself only when xhrSetup did not.
        if (xhr.readyState === 0) xhr.open('GET', url, true);
        if (current && sendsTo(url)) xhr.setRequestHeader(JWT_HEADER, current);
      };
      const r = prev ? prev.call(config, xhr, url) : undefined;
      if (r && typeof (r as Promise<void>).then === 'function') return (r as Promise<void>).then(apply);
      apply();
    };
    config.xhrSetup = setup;
    detach = () => {
      // Restore only if nobody replaced the hook since.
      if (config.xhrSetup === setup) {
        if (prev) config.xhrSetup = prev;
        else delete config.xhrSetup;
      }
    };
  } else if (isHeaderPlayer(player)) {
    push = (jwt) => player.setHeader(JWT_HEADER, jwt);
    detach = () => player.removeHeader?.(JWT_HEADER);
  } else {
    throw new ZarpaConfigError('videos.attachJwt: player must be an hls.js instance, a shaka.Player or have setHeader(name, value).');
  }

  const report = (err: unknown) => {
    try {
      onError?.(err);
    } catch {
      // A throwing onError must not break the refresh loop.
    }
  };

  const fetchJwt = async (): Promise<void> => {
    const res = await account.createJWT();
    const jwt = res?.jwt;
    // Never echo the value.
    if (!isJwt(jwt)) throw new ZarpaError('videos.attachJwt: createJWT() did not return a JWT.');
    if (disposed) return;
    current = jwt;
    push(jwt);
  };

  const ready = fetchJwt();
  // `ready` is handed to the caller; this keeps an ignored rejection from being reported as unhandled.
  ready.catch(report);

  const timer = setInterval(() => {
    if (disposed || inflight) return;
    inflight = true;
    fetchJwt()
      .catch(report)
      .finally(() => {
        inflight = false;
      });
  }, refreshMs);

  return {
    ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(timer);
      current = undefined;
      detach();
    },
  };
}

export const videos = Object.freeze({ playerUrl, embedHtml, attachJwt });
