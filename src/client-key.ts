// Publishable keys (gap 8, `zpk_…`): public by design, they identify and
// rate-limit an app but never authenticate. Browser-safe. A secret key
// (`zk_…`) presented where a publishable one belongs is refused here, before
// any request, because the place it was put is one a browser can read.
import { CLIENT_KEY_HEADER, checkClientKey, type ZarpaPublicConfig } from './config.js';

/** Anything with Appwrite's mutable `headers` map (`appwrite` and `node-appwrite` `Client`). */
export interface HeadersClientLike {
  headers: Record<string, string>;
}

/**
 * Makes `client` send the publishable key (`X-Zarpa-Client-Key`) on every
 * request. Use it on a client you build yourself (an SSR session client, a
 * React Native client); `createBrowserClient`, `createSessionClient`, the
 * guest client and `userFromJwt` already do it. Refuses a secret key.
 */
export function applyClientKey<C extends HeadersClientLike>(client: C, key: string | Pick<ZarpaPublicConfig, 'clientKey'>): C {
  const value = typeof key === 'string' ? key : key.clientKey;
  if (value === undefined) return client;
  client.headers[CLIENT_KEY_HEADER] = checkClientKey(value, 'clientKey');
  return client;
}

/**
 * The publishable key a client carries in its headers (any letter case), or
 * `undefined`. Throws when the header holds anything but a publishable key,
 * so a secret key never ends up in a URL (rooms, OAuth starts).
 */
export function clientKeyOf(client: { headers?: Record<string, string> | undefined }): string | undefined {
  const headers = client.headers;
  if (!headers || typeof headers !== 'object') return undefined;
  const wanted = CLIENT_KEY_HEADER.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === wanted && value) return checkClientKey(value, CLIENT_KEY_HEADER);
  }
  return undefined;
}
