import { ZarpaConfigError } from './errors.js';

/** Variables written by `zarpa init` that are safe to ship to the browser. */
export const PUBLIC_ENV = {
  endpoint: 'NEXT_PUBLIC_ZARPA_ENDPOINT',
  projectId: 'NEXT_PUBLIC_ZARPA_PROJECT',
  databaseId: 'NEXT_PUBLIC_ZARPA_DATABASE',
} as const;

export type EnvLike = Record<string, string | undefined>;

export interface ZarpaPublicConfig {
  /** Appwrite-style endpoint, always `<base>/v1` with no trailing slash. */
  endpoint: string;
  projectId: string;
  databaseId: string;
}

// Appwrite ids: letters, digits, period, hyphen, underscore; max 36; no leading special char.
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/;

/**
 * Reads the public config from an env-like object.
 *
 * In a Next.js client component pass the variables one by one
 * (`{ NEXT_PUBLIC_ZARPA_ENDPOINT: process.env.NEXT_PUBLIC_ZARPA_ENDPOINT, ... }`):
 * Next.js only inlines `process.env.NEXT_PUBLIC_*` when it is written literally,
 * so a bare `process.env` is empty in the browser.
 */
export function readPublicConfig(env: EnvLike): ZarpaPublicConfig {
  const endpoint = normalizeEndpoint(required(env, PUBLIC_ENV.endpoint), PUBLIC_ENV.endpoint);
  const projectId = requiredId(env, PUBLIC_ENV.projectId);
  const databaseId = requiredId(env, PUBLIC_ENV.databaseId);
  return { endpoint, projectId, databaseId };
}

/** Returns the trimmed value or throws naming the variable. */
export function required(env: EnvLike, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new ZarpaConfigError(`${name} is not set. Run \`zarpa init\` or add it to .env.local.`);
  }
  return value;
}

function requiredId(env: EnvLike, name: string): string {
  const value = required(env, name);
  if (!ID_RE.test(value)) {
    throw new ZarpaConfigError(`${name} is not a valid id (letters, digits, '.', '-', '_'; up to 36 characters).`);
  }
  return value;
}

/**
 * Normalizes an endpoint to `<origin>[/<prefix>]/v1`. Plain `http` is allowed only for
 * loopback hosts: anywhere else sessions, JWTs and keys would travel in clear text.
 */
export function normalizeEndpoint(raw: string, name: string = PUBLIC_ENV.endpoint): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ZarpaConfigError(`${name} is not a URL (expected something like https://api.zarpa.run/v1).`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ZarpaConfigError(`${name} must use https.`);
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new ZarpaConfigError(`${name} must use https; plain http is only allowed for localhost.`);
  }
  if (url.username || url.password) {
    throw new ZarpaConfigError(`${name} must not contain credentials.`);
  }
  if (url.search || url.hash) {
    throw new ZarpaConfigError(`${name} must not contain a query or fragment.`);
  }
  // `zarpa init` writes `<engine base>/v1`, and an engine may sit under a
  // path prefix (`https://host/zarpa/v1`): any path ending in `/v1` is the
  // API root. A bare host gets `/v1`; any other path (a route under the
  // root, a typo) is refused rather than guessed.
  const path = url.pathname.replace(/\/+$/, '');
  if (path === '') return `${url.origin}/v1`;
  if (!/^(\/[^/]+)*\/v1$/.test(path)) {
    throw new ZarpaConfigError(
      `${name} must point at the API root, ending in /v1 (for example https://api.zarpa.run/v1).`,
    );
  }
  return `${url.origin}${path}`;
}

/** True for `localhost`, `127.0.0.0/8` and `::1`. `URL` has already canonicalized the host. */
export function isLoopback(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}
