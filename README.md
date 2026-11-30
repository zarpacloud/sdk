# @zarpa/sdk

Thin TypeScript helpers over the official `appwrite` and `node-appwrite` SDKs, configured for a [Zarpa](https://github.com/OmeniusCorp) endpoint. Zarpa templates use it; any app on a Zarpa project can too.

It adds four things and wraps nothing else:

- config readers for the variables `zarpa init` writes to `.env.local`;
- browser and server clients built from that config;
- typed collections with safe paging (`listAll`);
- `userFromJwt` for server code, plus typed stubs for rooms and search, which are still on the way.

## Install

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

The endpoint must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.0/8` and `::1`.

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
import { collection } from '@zarpa/sdk';
import { createServerClient, readServerConfig, userFromJwt } from '@zarpa/sdk/server';

const cfg = readServerConfig(process.env);
const { databases, users } = createServerClient(cfg);

// In a route handler: the browser sends `await account.createJWT()`.
const user = await userFromJwt(cfg, jwtFromRequest); // null when the token is invalid or expired
```

The API key never reaches the browser:

- `"@zarpa/sdk"` (the browser entry) cannot import any server code; a test walks its import graph.
- Bundlers that build for the browser resolve `"@zarpa/sdk/server"` to a guard module that imports `server-only`. Next.js reports that import from client code as an error; other bundlers throw when the module loads.
- `readServerConfig` refuses to run when `NEXT_PUBLIC_ZARPA_API_KEY` is set, because Next.js would ship it to every visitor.
- `createServerClient` throws when `window` exists.
- `userFromJwt` sends only the project id and the user's JWT, never the key.

`"@zarpa/sdk/server"` needs the Node.js runtime: `node-appwrite` does not run on the Edge runtime. Test files that import it should use Vitest's `node` environment: a browser-like environment may resolve the guard instead.

## Typed collections

`collection<T>(databases, databaseId, collectionId)` works with the `Databases` service from either SDK. Every method uses object-style parameters.

| Method | Returns |
| --- | --- |
| `get(id)` | `Doc<T>` |
| `list(queries?)` | `{ total, documents: Doc<T>[] }` |
| `listAll(queries?, { pageSize = 500, max = 5000 })` | `Doc<T>[]` |
| `create(data, { id?, permissions? })` | `Doc<T>` (id defaults to `ID.unique()`) |
| `update(id, patch)` | `Doc<T>` |
| `remove(id)` | `void` |

`Doc<T>` is `T & Models.Document`. `listAll` pages with `cursorAfter` and stops only on an empty page or at `max`. A short page is not the end: the engine caps `limit()` per plan. Do not pass `limit`, `offset` or cursor queries to `listAll`.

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
