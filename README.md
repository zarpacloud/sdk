# @zarpa/sdk

Thin TypeScript helpers over the official `appwrite` and `node-appwrite` SDKs, configured for a [Zarpa](https://github.com/OmeniusCorp) endpoint. Zarpa templates use it; any app on a Zarpa project can too.

It adds four things and wraps nothing else:

- config readers for the variables `zarpa init` writes to `.env.local`;
- browser and server clients built from that config;
- typed collections with safe paging (`listAll`, `listUpTo`);
- `userFromJwt` for server code, plus typed stubs for rooms and search, which are still on the way.

## Install

The package is not on npm yet. Until it is, build a tarball from this repository and install that file:

```sh
npm pack                                   # in this repository: writes zarpa-sdk-0.1.0.tgz
npm install /path/to/zarpa-sdk-0.1.0.tgz appwrite@29.3.1
```

Once it is published:

```sh
npm install @zarpa/sdk appwrite@29.3.1
npm install node-appwrite@32.1.0   # only if you use "@zarpa/sdk/server"
```

## Environment

| Variable | Where | Written by |
| --- | --- | --- |
| `NEXT_PUBLIC_ZARPA_ENDPOINT` | browser + server | `zarpa init` (`https://api.zarpa.run/v1`, or `http://localhost:<port>/v1` in dev) |
| `NEXT_PUBLIC_ZARPA_PROJECT` | browser + server | `zarpa init` |
| `NEXT_PUBLIC_ZARPA_DATABASE` | browser + server | `zarpa init` |
| `ZARPA_API_KEY` | server only | `zarpa init` |

The endpoint must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.0/8` and `::1`. It is the API root: `https://host/v1`, or `https://host/<prefix>/v1` for an engine served under a path prefix. A bare host gets `/v1` added; any other path is refused.

## Browser

```ts
'use client';
import { collection, createBrowserClient, Query, readPublicConfig } from '@zarpa/sdk';

// Next.js inlines NEXT_PUBLIC_ variables only when they are written out literally.
const cfg = readPublicConfig({
  NEXT_PUBLIC_ZARPA_ENDPOINT: process.env.NEXT_PUBLIC_ZARPA_ENDPOINT,
  NEXT_PUBLIC_ZARPA_PROJECT: process.env.NEXT_PUBLIC_ZARPA_PROJECT,
  NEXT_PUBLIC_ZARPA_DATABASE: process.env.NEXT_PUBLIC_ZARPA_DATABASE,
});
const { account, databases } = createBrowserClient(cfg);

type Link = { slug: string; target: string };
const links = collection<Link>(databases, cfg.databaseId, 'links');
const { documents } = await links.list([Query.orderDesc('$createdAt')]);
```

`readPublicConfig` throws `ZarpaConfigError` naming the variable that is missing or wrong.

## Server

```ts
import { collection, readPublicConfig } from '@zarpa/sdk';
import { createGuestClient, createServerClient, readServerConfig, userFromJwt } from '@zarpa/sdk/server';

const server = readServerConfig(process.env); // keep it in server code only
const { databases, users, teams } = createServerClient(server); // teams needs teams.* in serverKey.scopes

// Public pages (catalog, blog, sitemap): read as an anonymous visitor, so the
// engine's permissions hide drafts and private rows. No key, no session.
const guest = createGuestClient(readPublicConfig(process.env));
const posts = await guest.databases.listDocuments({ databaseId: db, collectionId: 'posts' });
const cover = guest.storage.fileViewUrl({ bucketId: 'covers', fileId }); // for <img src>, public files only

// In a route handler: the browser sends `await account.createJWT()`.
// userFromJwt needs only the public config.
const user = await userFromJwt(readPublicConfig(process.env), jwtFromRequest); // null when invalid, expired or malformed
const isAdmin = user?.labels.includes('admin') ?? false; // labels are set only with a server key
```

Never pass the `readServerConfig` result to a client component or a log. It keeps the key out of `JSON.stringify`, spreads, `structuredClone` and `console.log`, and as a React prop it serializes only the public fields (React also warns in development that it is not a plain object). Even so, hand client code `readPublicConfig(...)` instead. A spread or copied config has no key, so `createServerClient` refuses it.

The API key never reaches the browser:

- `"@zarpa/sdk"` (the browser entry) cannot import any server code; a test walks its import graph.
- Bundlers that build for the browser resolve `"@zarpa/sdk/server"` to a guard module that imports `server-only` and then throws, so server code never lands in a client bundle. Next.js's webpack build reports that import from client code as an error. With Turbopack and other bundlers, the guard throws when the client chunk loads.
- `readServerConfig` refuses to run when `NEXT_PUBLIC_ZARPA_API_KEY` is set, because Next.js would ship it to every visitor.
- `createServerClient` throws when `window` exists.
- `createGuestClient` refuses a config with `apiKey` (such as the `readServerConfig` result). It has no raw client: only `databases.getDocument`/`listDocuments` (writes reject without a request; `collection()` works for reads) and `storage.getFile`/`getFileView`/`getFileDownload`/`fileViewUrl`/`fileDownloadUrl`. Every request is built at send time from an allowlist of three headers (`accept`, `x-appwrite-project`, `x-appwrite-response-format`), so no key, JWT, session, impersonation, cookie, `X-Fallback-Cookies` or `Authorization` header can ever be sent. Its endpoint and project are fixed when it is created, redirects are never followed, and the returned objects are frozen. A cached guest client therefore cannot become authenticated.
- `createServerClient`'s result is frozen.
- `createBrowserClient`, `createServerClient`, `createGuestClient` and `userFromJwt` check the endpoint again (https unless loopback), even for a hand-built config.
- `userFromJwt` sends only the project id and the user's JWT, never the key. It returns null for a malformed token without calling the engine, and its errors never include the token.

`"@zarpa/sdk/server"` needs the Node.js runtime: `node-appwrite` does not run on the Edge runtime, and Edge builds resolve the browser guard. Test files that import it should use Vitest's `node` environment: a browser-like environment may resolve the guard instead.

## Typed collections

`collection<T>(databases, databaseId, collectionId)` works with the `Databases` service from either SDK. Every method uses object-style parameters.

| Method | Returns |
| --- | --- |
| `get(id)` | `Doc<T>` |
| `list(queries?)` | `{ total, documents: Doc<T>[] }` |
| `listAll(queries?, { pageSize = 500, max = 5000 })` | `Doc<T>[]`; throws `ZarpaError` when more than `max` match |
| `listUpTo(queries, max, { pageSize = 500 })` | `{ documents: Doc<T>[], truncated }` |
| `create(data, { id?, permissions? })` | `Doc<T>` (id defaults to `ID.unique()`) |
| `update(id, patch)` | `Doc<T>` |
| `remove(id)` | `void` |

`Doc<T>` is `T & Models.Document`. `listAll` and `listUpTo` page with `cursorAfter` and stop only on an empty page or at `max`. A short page is not the end: the engine caps `limit()` per plan. Do not pass `limit`, `offset` or cursor queries to them.

Neither returns a partial list silently. When more than `max` documents match, `listAll` throws: narrow the query, raise `max`, or pass `max: Infinity` to read everything. To show a capped list (the newest 1000 links, with a "partial" note), use `listUpTo`, which returns at most `max` documents plus `truncated: true` when more matched.

`T` is not validated at runtime; keep it in sync with the collection's attributes in `zarpa.json`.

The Zarpa engine serves the Appwrite `Databases` document routes, which `appwrite` marks `@deprecated` in favor of `TablesDB`. Editors may show those calls struck through. A `TablesDB`-shaped helper will follow when the engine serves those routes.

`ID`, `Query`, `Permission`, `Role` and `Models` are re-exported from `appwrite`.

## Coming later

These stubs have their final types, but for now every call rejects with `ZarpaUnavailableError`. Its `feature` field is `'rooms'` or `'search'`.

- `rooms.join<M>(client, roomId, { presence? })` returns a `Room<M>` with `send`, `on('message' | 'presence')` and `leave`. It arrives with the engine's realtime rooms (E3).
- `search<T>(client, { databaseId, collectionId, query, limit?, filters? })` returns `{ document, score }[]`. It arrives with the engine's search (E4).

## Development

```sh
npm install
npm run check      # tsc --noEmit + vitest
npm run build      # dist/
npm pack           # builds, then verifies the export map (scripts/verify-exports.mjs)
```

`test/live.test.ts` runs against a real engine when `ZARPA_LIVE_ENDPOINT`, `ZARPA_LIVE_PROJECT`, `ZARPA_LIVE_DATABASE` and `ZARPA_LIVE_API_KEY` are set. `ZARPA_LIVE_COLLECTION` and `ZARPA_LIVE_DEMO_EMAIL`/`ZARPA_LIVE_DEMO_PASSWORD` turn on the optional cases.

## License

MIT. See [LICENSE](LICENSE).
