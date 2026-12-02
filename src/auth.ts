// OAuth2 sign-in with the engine's token flow (gap 1). Browser-safe.
//
// The token flow needs no cookie at all: the engine validates its callback
// by a server-signed state and lets each flow complete once, then sends the
// browser to `success?userId=&secret=&state=`. That URL is a bearer: anyone
// who finished a flow with their own provider account could send it to a
// victim and sign the victim in to the attacker's account (login CSRF). So
// the app keeps its own random `state` for every sign-in and exchanges the
// secret only when the state that comes back is the one it kept.
import { normalizeEndpoint } from './config.js';
import { clientKeyOf } from './client-key.js';
import { ZarpaConfigError, ZarpaError } from './errors.js';

/** Providers the engine serves in v1. Others answer `501 project_provider_unsupported`. */
export type OAuthProvider = 'google' | 'github' | 'microsoft';

/** Anything shaped like an `appwrite` or `node-appwrite` `Client` (headers optional). */
export interface OAuthClientLike {
  config: { endpoint: string; project: string };
  headers?: Record<string, string>;
}

export interface OAuthUrlOptions {
  /** Where the engine sends the browser after a sign-in; must be one of the project's platforms. */
  success: string;
  /** Where it sends the browser on a refusal (`?error=<json>`). Defaults to the engine's JSON error page. */
  failure?: string;
  /** Extra provider scopes (at most 50). */
  scopes?: string[];
  /**
   * Your own state (16–256 printable ASCII characters). Leave it out and a
   * random one is made. Either way keep the returned `state` until the
   * user comes back, and pass it to `completeOAuth`.
   */
  state?: string;
}

export interface OAuthStart {
  /** The engine's start URL: send the browser there (`location.assign(url)`) or redirect to it from your server. */
  url: string;
  /** The value to keep (an `HttpOnly` cookie or the server session; `sessionStorage` in a single-page app). */
  state: string;
}

/** The part of `appwrite` / `node-appwrite` `Account` used to finish a sign-in. */
export interface AccountLike {
  createSession(params: { userId: string; secret: string }): Promise<unknown>;
}

export interface CompleteOAuthOptions {
  /** The `state` kept when the sign-in started. Required: without it the return cannot be trusted. */
  state: string;
}

const PROVIDER_RE = /^[a-z0-9]{1,32}$/;
// The engine's rule for the app state: at most 256 printable ASCII characters.
// The SDK also asks for 16, so a hand-made state is not guessable.
const STATE_RE = /^[\x21-\x7e]{16,256}$/;
const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;
const SECRET_RE = /^[A-Za-z0-9]{1,512}$/;
// Query names the engine appends to `success` / `failure`.
const RESERVED = ['userId', 'secret', 'state', 'error'];

/** 32 random bytes, base64url (43 characters). */
export function newOAuthState(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Compares the state kept at the start with the one that came back, in time
 * that does not depend on where they differ. False for anything empty.
 */
export function checkOAuthState(expected: unknown, received: unknown): boolean {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  if (expected.length === 0 || expected.length !== received.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  return diff === 0;
}

function returnUrl(name: 'success' | 'failure', raw: unknown): string {
  let url: URL;
  try {
    url = new URL(String(raw));
  } catch {
    throw new ZarpaConfigError(`oauthUrl: ${name} must be an absolute URL of one of the project's platforms.`);
  }
  for (const k of RESERVED) {
    if (url.searchParams.has(k)) {
      throw new ZarpaConfigError(`oauthUrl: ${name} must not carry "${k}"; the engine adds it (pass your state as options.state).`);
    }
  }
  return String(raw);
}

/**
 * The engine's token-flow start URL for `provider`
 * (`GET /v1/account/tokens/oauth2/<provider>`), the same URL the Appwrite
 * SDK's `account.createOAuth2Token` builds, plus the publishable key
 * (`key=`) when the client carries one, and a state. Works in a browser
 * and on a server (redirect to `url`); nothing secret goes into it.
 */
export function oauthUrl(client: OAuthClientLike, provider: OAuthProvider | (string & {}), opts: OAuthUrlOptions): OAuthStart {
  if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) {
    throw new ZarpaConfigError('oauthUrl: provider must be a provider id such as "google", "github" or "microsoft".');
  }
  if (!opts || typeof opts !== 'object') throw new ZarpaConfigError('oauthUrl: options with a success URL are required.');
  const state = opts.state ?? newOAuthState();
  if (typeof state !== 'string' || !STATE_RE.test(state)) {
    throw new ZarpaConfigError('oauthUrl: state must be 16 to 256 printable ASCII characters without spaces.');
  }
  const endpoint = normalizeEndpoint(client.config.endpoint, 'endpoint');
  const url = new URL(`${endpoint}/account/tokens/oauth2/${encodeURIComponent(provider)}`);
  // Same order and names as the Appwrite SDK (its flatten gives scopes[0], scopes[1], ...).
  url.searchParams.append('success', returnUrl('success', opts.success));
  if (opts.failure !== undefined) url.searchParams.append('failure', returnUrl('failure', opts.failure));
  (opts.scopes ?? []).forEach((s, i) => {
    if (typeof s !== 'string' || s.length === 0) throw new ZarpaConfigError('oauthUrl: scopes must be non-empty strings.');
    url.searchParams.append(`scopes[${i}]`, s);
  });
  url.searchParams.append('state', state);
  url.searchParams.append('project', client.config.project);
  const key = clientKeyOf(client);
  // A browser cannot set headers on a navigation: the engine reads `key=` here.
  if (key) url.searchParams.append('key', key);
  return { url: url.toString(), state };
}

function paramsOf(input: string | URL | URLSearchParams): URLSearchParams {
  if (input instanceof URLSearchParams) return input;
  if (input instanceof URL) return input.searchParams;
  const s = String(input);
  // A full URL, or just its query (`location.search`).
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    try {
      return new URL(s).searchParams;
    } catch {
      // Node's TypeError keeps the whole string (secret included) in `input`: never rethrow it.
      throw new ZarpaError('Sign-in failed: the return URL is not a valid URL.', { status: 400, type: 'oauth_return_invalid' });
    }
  }
  return new URLSearchParams(s.startsWith('?') ? s.slice(1) : s);
}

function engineError(raw: string): ZarpaError {
  let body: { message?: unknown; type?: unknown; code?: unknown } = {};
  try {
    body = JSON.parse(raw) as typeof body;
  } catch {
    // Not JSON: a generic refusal.
  }
  const opts: { status?: number; type?: string } = {};
  if (typeof body.code === 'number') opts.status = body.code;
  if (typeof body.type === 'string') opts.type = body.type;
  const message = typeof body.message === 'string' ? body.message : 'The sign-in was refused.';
  return new ZarpaError(`Sign-in failed: ${message}`, opts);
}

/**
 * Finishes a token-flow sign-in on the page `success` (or `failure`) led to.
 * `returned` is that page's URL, its query (`location.search`) or its
 * `URLSearchParams`. Checks the state first; then turns an engine refusal
 * (`?error=`) into a `ZarpaError`; then exchanges `userId` and `secret` for
 * a session with `account.createSession` and returns what it returns.
 *
 * In a browser pass the `appwrite` `Account` (the session lands in the
 * client as usual). On a server pass a `node-appwrite` `Account` of a client
 * without a key: the returned session's `secret` is what you set as the
 * session cookie. Errors never contain the secret; remove it from the
 * address bar afterwards (`history.replaceState`).
 */
export async function completeOAuth<S = unknown>(
  account: AccountLike | { account: AccountLike },
  returned: string | URL | URLSearchParams,
  opts: CompleteOAuthOptions,
): Promise<S> {
  if (!opts || typeof opts.state !== 'string' || opts.state.length === 0) {
    throw new ZarpaConfigError('completeOAuth: pass { state }, the value oauthUrl returned when this sign-in started.');
  }
  // Same bounds as oauthUrl: a short kept state could be guessed.
  if (!STATE_RE.test(opts.state)) {
    throw new ZarpaConfigError('completeOAuth: the kept state must be 16 to 256 printable ASCII characters without spaces (use the one oauthUrl returned).');
  }
  const params = paramsOf(returned);
  if (!checkOAuthState(opts.state, params.get('state'))) {
    // Not this app's sign-in (a forwarded link, another tab, an old URL): never exchange it.
    throw new ZarpaError('Sign-in failed: this return does not belong to a sign-in started here. Start the sign-in again.', {
      status: 401,
      type: 'oauth_state_mismatch',
    });
  }
  const error = params.get('error');
  if (error !== null) throw engineError(error);
  const userId = params.get('userId') ?? '';
  const secret = params.get('secret') ?? '';
  if (!USER_ID_RE.test(userId) || !SECRET_RE.test(secret)) {
    throw new ZarpaError('Sign-in failed: the return carries no valid userId and secret.', { status: 400, type: 'oauth_return_invalid' });
  }
  const acc = 'createSession' in account ? account : account.account;
  return (await acc.createSession({ userId, secret })) as S;
}

export const auth = Object.freeze({ oauthUrl, completeOAuth, checkOAuthState, newOAuthState });
