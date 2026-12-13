# @zarpa/sdk

## What it is

The TypeScript SDK for [Zarpa](https://github.com/zarpacloud): the clients for the Zarpa API (`Client`, `Account`, `Databases`, `Storage`, `Teams`, `Functions`, `Users`, `Messaging`, …) plus helpers configured for a Zarpa project. Zarpa templates use it; any app on a Zarpa project can too. One package, nothing else to install.

On top of the clients it adds:

- config readers for the variables `zarpa init` writes to `.env.local`, including the publishable key;
- browser, server, session and guest clients built from that config;
- typed collections with safe paging (`listAll`, `listUpTo`);
- sign-in with Google, GitHub or Microsoft through the cookie-less OAuth2 token flow (`auth`);
- file links: file-token links and stateless signed URLs (`files`);
- organization and permission presets (`perm`) and column rules (`access`, server only);
- account deletion and data export for your users (`privacy`), and the project's side of it (`privacyAdmin`, server only);
- resend, bulk retry, SMS and WhatsApp (`messaging`, server only);
- your customers' own domains (`domains`) and host-to-tenant mapping for multi-tenant apps (`tenants`), server only;
- rooms for chat, cursors, lobbies and games (presence, messages, shared state, reconnect);
- video player links, an embed snippet and a JWT keeper for private playback (`videos`);
- `fixOf(err, { endpoint?, consoleUrl? })`: the next step the engine suggests for an error, ready to show;
- `userFromJwt` for server code;
- `search(client, { databaseId, collectionId, vector, filters?, limit? })`: similarity search over a vector attribute, closest first (`{ document, distance, score }`). You compute the query embedding; search by plain text is not available yet.

## Install and use

### Install

```sh
npm install @zarpa/sdk
```

That is the only install: the browser entry (`@zarpa/sdk`) and the server entry (`@zarpa/sdk/server`) ship their clients and types inside the package. The same works with pnpm, Bun and Yarn. The package has no install scripts, so it installs unchanged under npm 12's default `allowScripts` setting.

### Clients

Both entries export the Zarpa API clients and builders. Build them yourself or take them ready-made from `createBrowserClient` / `createServerClient`:

| Export | `@zarpa/sdk` | `@zarpa/sdk/server` |
| --- | --- | --- |
| `Client`, `Account`, `Databases`, `Storage`, `Teams`, `Functions` | yes | yes (server flavor, takes a key) |
| `Users`, `Messaging`, `Tokens`, `InputFile` | | yes |
| `ID`, `Query`, `Permission`, `Role`, `Models` (types) | yes | yes |
| `ZarpaException` (the error every client call throws: `code`, `type`, `response`) | yes | yes |

```ts
import { Client, Databases, ID, Query } from '@zarpa/sdk';

const client = new Client().setEndpoint('https://api.zarpa.run/v1').setProject('<projectId>');
const posts = await new Databases(client).listDocuments({ databaseId: 'main', collectionId: 'posts', queries: [Query.limit(20)] });
```

### Environment

| Variable | Where | Written by |
| --- | --- | --- |
| `NEXT_PUBLIC_ZARPA_ENDPOINT` | browser + server | `zarpa init` (your engine's URL, the hosted `https://api.zarpa.run/v1`, or `http://localhost:<port>/v1` for a local engine) |
| `NEXT_PUBLIC_ZARPA_PROJECT` | browser + server | `zarpa init` |
| `NEXT_PUBLIC_ZARPA_DATABASE` | browser + server | `zarpa init` |
| `NEXT_PUBLIC_ZARPA_CLIENT_KEY` | browser + server (optional) | `zarpa init` (a publishable key, `zpk_…`) |
| `SERVER_API_KEY` | server only | `zarpa init` (a secret key, `zk_…`) |

The endpoint must use `https`. Plain `http` is accepted only for `localhost`, `127.0.0.0/8` and `::1`. It is the API root: `https://host/v1`, or `https://host/<prefix>/v1` for an engine served under a path prefix. A bare host gets `/v1` added; any other path is refused.

`readServerConfig` still reads the server key's earlier name, `ZARPA_API_KEY`, when `SERVER_API_KEY` is not set. Rename it in `.env.local`: the engine reserves the `ZARPA_` prefix, so a deployed site cannot hold a variable with that name.

### Publishable key

A publishable key (`zpk_…`) is public by design. It identifies and rate-limits an app, and can be limited to the project's platforms (web hosts, Android package, iOS bundle). It never authenticates: a request that carries it is still a guest or the signed-in user. A secret key (`zk_…`) is the opposite: it acts as the server and must never reach a browser or an app bundle.

When `NEXT_PUBLIC_ZARPA_CLIENT_KEY` is set, `readPublicConfig` returns it as `clientKey`, and the SDK sends it as `X-Zarpa-Client-Key` (or `key=` where a header is impossible) on every guest and user request:

| Where | How it is sent |
| --- | --- |
| `createBrowserClient` | header on every request of the web client |
| `rooms.join` | `key=` on the WebSocket handshake (read from the client's headers) |
| `auth.oauthUrl` | `key=` on the OAuth2 start URL |
| `createGuestClient`, `userFromJwt`, `createSessionClient` (server) | header |
| `applyClientKey(client, cfg)` | header on any `Client` you build yourself |
| `createServerClient` | not sent: secret-key requests never need it, and it would spend the app's per-key rate limit on backend work |

Once the project turns `requireClientKey` on, a guest or user request without a valid publishable key gets `401 general_client_key_required`. That includes server-side rendering: an SSR page that reads as a visitor or as the signed-in user must use the guest client, `createSessionClient` or `applyClientKey`. File `view`/`download`/`preview` reads, OAuth2 callbacks and secret-key requests are exempt.

Secret keys are refused wherever the SDK expects a publishable one, with a message that says to rotate the key and never with the value: `readPublicConfig` (a `zk_`, `zfx_` or `zat_` value in `NEXT_PUBLIC_ZARPA_CLIENT_KEY`), `createBrowserClient`, `createGuestClient`, `createSessionClient`, `applyClientKey`, `rooms.join` and `auth.oauthUrl` (a secret in the client's `X-Zarpa-Client-Key` header). The reverse mistake is refused too: `readServerConfig` refuses a `zpk_` value in `SERVER_API_KEY`.

**Not covered:** the web `Client`'s own realtime (`client.subscribe`) builds its WebSocket URL itself and cannot carry `key=`. With `requireClientKey` on, its handshake is refused; rooms (`rooms.join`) are not affected.

### Browser

```ts
'use client';
import { collection, createBrowserClient, Query, readPublicConfig } from '@zarpa/sdk';

// Next.js inlines NEXT_PUBLIC_ variables only when they are written out literally.
const cfg = readPublicConfig({
  NEXT_PUBLIC_ZARPA_ENDPOINT: process.env.NEXT_PUBLIC_ZARPA_ENDPOINT,
  NEXT_PUBLIC_ZARPA_PROJECT: process.env.NEXT_PUBLIC_ZARPA_PROJECT,
  NEXT_PUBLIC_ZARPA_DATABASE: process.env.NEXT_PUBLIC_ZARPA_DATABASE,
  NEXT_PUBLIC_ZARPA_CLIENT_KEY: process.env.NEXT_PUBLIC_ZARPA_CLIENT_KEY, // optional
});
const { account, databases } = createBrowserClient(cfg);

type Link = { slug: string; target: string };
const links = collection<Link>(databases, cfg.databaseId, 'links');
const { documents } = await links.list([Query.orderDesc('$createdAt')]);
```

`readPublicConfig` throws `ZarpaConfigError` naming the variable that is missing or wrong.

### Server

```ts
import { collection, readPublicConfig } from '@zarpa/sdk';
import { createGuestClient, createServerClient, createSessionClient, readServerConfig, userFromJwt } from '@zarpa/sdk/server';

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

// Server-side rendering as the signed-in user: the session secret (the
// `a_session_<project>` cookie value) or a JWT, never a key. Sends the
// publishable key, so it keeps working with requireClientKey on.
const { account: me, databases: mine } = createSessionClient(readPublicConfig(process.env), { session: sessionSecret });
```

Never pass the `readServerConfig` result to a client component or a log. It keeps the key out of `JSON.stringify`, spreads, `structuredClone` and `console.log`, and as a React prop it serializes only the public fields (React also warns in development that it is not a plain object). Even so, hand client code `readPublicConfig(...)` instead. A spread or copied config has no key, so `createServerClient` refuses it.

The API key never reaches the browser:

- `"@zarpa/sdk"` (the browser entry) cannot import any server code; a test walks its import graph.
- Bundlers that build for the browser resolve `"@zarpa/sdk/server"` to a guard module that imports `server-only` and then throws, so server code never lands in a client bundle. Next.js's webpack build reports that import from client code as an error. With Turbopack and other bundlers, the guard throws when the client chunk loads.
- `readServerConfig` refuses to run when `NEXT_PUBLIC_SERVER_API_KEY` or `NEXT_PUBLIC_ZARPA_API_KEY` is set, because Next.js would ship it to every visitor.
- `createServerClient` throws when `window` exists.
- `createGuestClient` refuses a config with `apiKey` (such as the `readServerConfig` result). It has no raw client: only `databases.getDocument`/`listDocuments` (writes reject without a request; `collection()` works for reads) and `storage.getFile`/`getFileView`/`getFileDownload`/`fileViewUrl`/`fileDownloadUrl`. Every request is built at send time from an allowlist of five headers (`accept`, the project and response-format headers, the publishable key's `x-zarpa-client-key` and the app identity's `x-zarpa-app`, neither of which is a credential), so no key, JWT, session, impersonation, cookie, `X-Fallback-Cookies` or `Authorization` header can ever be sent. Its endpoint and project are fixed when it is created, redirects are never followed, and the returned objects are frozen. A cached guest client therefore cannot become authenticated.
- `createSessionClient` refuses a config with `apiKey`: a user request must never carry the key. Its result is frozen.
- `createServerClient`'s result is frozen.
- `createBrowserClient`, `createServerClient`, `createGuestClient` and `userFromJwt` check the endpoint again (https unless loopback), even for a hand-built config.
- `userFromJwt` sends only the project id and the user's JWT, never the key. It returns null for a malformed token without calling the engine, and its errors never include the token.

**Apps with a server on Zarpa.** The engine sets `ZARPA_APP_IDENTITY` in the app's environment. When it is set, `createServerClient`, `createSessionClient`, `createGuestClient` and `userFromJwt` send it as `x-zarpa-app`, so the engine knows the calls are the app's own and does not count all its visitors as one address against the per-address traffic limits. It grants nothing: each request keeps its own key, session, JWT or guest role. It is read only in the server entry, never in browser builds. With another client, send it yourself: `client.addHeader('x-zarpa-app', process.env.ZARPA_APP_IDENTITY)`.

`"@zarpa/sdk/server"` needs the Node.js runtime: its clients do not run on the Edge runtime, and Edge builds resolve the browser guard. Test files that import it should use Vitest's `node` environment: a browser-like environment may resolve the guard instead.

### Typed collections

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

The Zarpa API serves the `Databases` document routes, which the client marks `@deprecated` in favor of `TablesDB`. Editors may show those calls struck through. A `TablesDB`-shaped helper will follow when the Zarpa API serves those routes.

`ID`, `Query`, `Permission`, `Role` and `Models` come from the same package.

### The RPC API (one endpoint, the action in the body)

`rpc(client)` talks to `POST /api/rpc`. Filters are Odoo-style domains: `[field, operator, value]` terms ANDed, with the prefix operators `&`, `|` and `!`.

```ts
import { rpc } from '@zarpa/sdk';

const api = rpc(client, { database: 'shop' });
const { records, total } = await api.search<Order>('orders', {
  filter: ['|', ['status', '=', 'paid'], ['total', '>', 100]],
  fields: ['status', 'total'],
  order: 'total desc',
  limit: 50,
  total: true,
});
// Several calls in one transaction: all or nothing.
await api.batch([api.op.create('orders', { title: 'Mug' }), api.op.update('orders', 'o1', { paid: true })], { atomic: true });
```

Operators: `=`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `like`, `ilike`, `not like`, `not ilike`, `=like`, `=ilike`, `contains`, `not contains`. A batch holds up to 20 calls; an atomic batch cannot run a function (`run`). Permissions are the same as for the other APIs.

### Sign in with Google, GitHub or Microsoft (OAuth2)

The Zarpa API serves OAuth2 routes for Google, GitHub and Microsoft (others answer `501`). Use the **token flow**: it needs no cookie at all, so it works across domains, in apps and from a server. The engine validates its callback with a server-signed state, lets each flow complete once, and sends the browser to your `success` URL with `?userId=&secret=&state=`; the secret is good once, for 60 seconds.

That return URL is a bearer: someone could finish a sign-in with their own provider account and send the URL to a victim, whose app would then sign the victim in to the attacker's account (login CSRF). So keep your own random `state` for every sign-in and exchange the secret only when the state that comes back is the one you kept. `auth.oauthUrl` makes the state; `auth.completeOAuth` checks it before anything else.

```ts
'use client';
import { auth, createBrowserClient, readPublicConfig } from '@zarpa/sdk';

const { client, account } = createBrowserClient(readPublicConfig({ /* NEXT_PUBLIC_ZARPA_* as above */ }));

// 1. On the sign-in button.
const { url, state } = auth.oauthUrl(client, 'google', {
  success: `${location.origin}/auth/done`,   // a page of one of the project's platforms
  failure: `${location.origin}/auth/failed`, // optional; gets ?error=<json>&state=
});
sessionStorage.setItem('oauth-state', state);
location.assign(url);

// 2. On /auth/done (and /auth/failed).
try {
  await auth.completeOAuth(account, location.search, { state: sessionStorage.getItem('oauth-state') ?? '' });
} finally {
  sessionStorage.removeItem('oauth-state');
  history.replaceState(null, '', location.pathname); // drop the one-time secret from the address bar
}
```

| Call | What it does |
| --- | --- |
| `auth.oauthUrl(client, provider, { success, failure?, scopes?, state? })` | Returns `{ url, state }`. `url` is the engine's `/v1/account/tokens/oauth2/<provider>` start URL, the same one `account.createOAuth2Token` builds, plus `key=` when the client carries a publishable key. Without `state` a random one (32 bytes) is made; your own must be 16 to 256 printable ASCII characters. `success`/`failure` must not carry `userId`, `secret`, `state` or `error` (the engine adds them). |
| `auth.completeOAuth(account, returned, { state })` | The kept `state` must be 16 to 256 printable ASCII characters. `returned` is the return page's URL, its `location.search` or its `URLSearchParams`. Refuses a return whose state is not the one kept (`ZarpaError`, type `oauth_state_mismatch`, no request), turns an engine refusal (`?error=`) into a `ZarpaError` with its `status` and `type` (`project_provider_disabled`, `user_oauth2_unauthorized`, …), then calls `account.createSession({ userId, secret })` and returns the session. Errors never contain the secret. |
| `auth.checkOAuthState(expected, received)` | The comparison `completeOAuth` uses (length and content, not short-circuiting), for apps that exchange the secret themselves. |

**From a server (SSR).** Start: generate the URL in a route handler, keep `state` in an `HttpOnly` cookie of your app (or the server session) and redirect to `url`. Finish: in the `success` route call `auth.completeOAuth(new Account(new Client().setEndpoint(…).setProject(…)), request.url, { state: cookieState })` with a `@zarpa/sdk/server` client without a key; set the returned session's `secret` as your session cookie and use `createSessionClient` from then on.

Linking (owner decision): a provider sign-in whose verified email matches an existing user signs in to that user. See the engine's console API docs for the pre-registration risk this implies. Provider access and refresh tokens are never stored (`providerAccessToken` is always `""`).

### File links

Two ways to let someone open one private file without a session. Both are bearer links: whoever holds one reads that file, so send them only to who should see it. File reads never need the publishable key.

| | File token | Signed URL |
| --- | --- | --- |
| Created with | `Tokens.createFileToken` from `@zarpa/sdk/server` (key with `tokens.write`) | `files.signedUrl` (server, key with `tokens.write`) |
| Stored | one row per token (list, change expiry, delete) | nothing |
| Expiry | optional, any future date | 60 s to 7 days |
| Revoke | delete that token | `files.revokeSignedUrls`: every signed link of the file at once |

```ts
// Server: create a token, hand its secret to the page.
import { createServerClient, files, readServerConfig, Tokens } from '@zarpa/sdk/server';

const { client } = createServerClient(readServerConfig(process.env));
const token = await new Tokens(client).createFileToken({ bucketId: 'invoices', fileId, expire: inOneDay });

// Or sign a link without storing anything (expiresIn in seconds; preview params need mode 'preview').
const { url, expire } = await files.signedUrl(client, { bucketId: 'avatars', fileId, mode: 'preview', width: 256, expiresIn: 3600 });
await files.revokeSignedUrls(client, { bucketId: 'avatars', fileId }); // kills every signed link of that file

// Browser (or server): turn a token secret into a link for <img src> or a download.
import { files as links } from '@zarpa/sdk';
const src = links.tokenUrl(cfg, { bucketId: 'invoices', fileId, token: token.secret, mode: 'download' });
```

`files.tokenUrl(clientOrConfig, { bucketId, fileId, token, mode?, width?, height?, gravity?, quality?, output? })` builds `<endpoint>/storage/buckets/<b>/files/<f>/<mode>?project=…&token=…` without a request. `files.signedUrl` and `files.revokeSignedUrls` are exported only from `@zarpa/sdk/server`. When the engine runs without a public endpoint it answers a path; `signedUrl` resolves it on the endpoint's origin.

### Organizations and permissions

An organization is a team. Groups inside it are roles of that team (`team:acme/sales`) or child teams. Tenant data is a collection with `documentSecurity` on whose documents carry the team's permissions, and whose collection permissions do **not** include `read("users")` (that would let every signed-in user read every tenant). `perm` builds those strings; they are byte for byte what `Permission.read(Role.team(...))` produces.

```ts
import { perm } from '@zarpa/sdk';

perm.org('acme');
// ['read("team:acme")', 'update("team:acme/owner")', 'delete("team:acme/owner")']
perm.org('acme', { read: ['sales', 'support'], write: 'admin' });
// ['read("team:acme/sales")', 'read("team:acme/support")', 'update("team:acme/admin")', 'delete("team:acme/admin")']
perm.owner(userId);   // read, update and delete for user:<id>
perm.publicRead();    // ['read("any")']: only for data meant to be public

await deals.create(data, { permissions: perm.merge(perm.org('acme', { write: 'sales' }), perm.owner(userId)) });
```

| Call | Returns |
| --- | --- |
| `perm.org(teamId, { read?, write? })` | `read` (default `true`) and `write` (default `'owner'`) take `true` (every member: `team:<id>`), a role name or a list of them (`team:<id>/<role>`), or `false`. `write` grants `update` and `delete`. |
| `perm.owner(userId)` | `read`, `update`, `delete` for `user:<id>` |
| `perm.publicRead()` | `read("any")` |
| `perm.merge(...lists)` | One list, in order, without repeats |

Ids and role names are checked against the engine's rules (an id: letters, digits, `.`, `-`, `_`, up to 36; a team role: up to 32), so nothing can be injected into a permission string. Membership of a child team gives the plain parent role (`team:acme`), never a parent sub-role: share organization-wide documents with a role such as `team:acme/staff` when sub-team members should not read them automatically.

#### Column rules (server)

A column rule decides who may read or write one attribute of the rows a role already reaches. A caller without a matching entry does not get the attribute (it is omitted, never `null`), cannot filter, sort or search on it (the error is the unknown-attribute one), and gets `401` when it writes it. Keys bypass every rule.

```ts
import { access, createServerClient, readServerConfig } from '@zarpa/sdk/server';

const rules = access(createServerClient(readServerConfig(process.env))); // key with attributes.read / attributes.write
await rules.set({ databaseId: 'shop', collectionId: 'customers' }, {
  phone: { read: ['team:acme/support', access.updaters], write: ['team:acme/support'] },
  email: { read: [access.updaters], write: [access.updaters] }, // only whoever may update the row
  notes: { read: [], write: [] },                               // server keys only
});
await rules.get({ databaseId: 'shop', collectionId: 'customers' }); // { phone: { read, write }, … }
```

| Call | What it does |
| --- | --- |
| `access(client).set(target, { <attribute>: { read?, write? } })` | One `PUT /v1/zarpa/databases/<db>/collections/<c>/attributes/<key>/access` per attribute, in order. Each rule replaces that attribute's whole rule, so `read` and `write` are both required: `null` means inherit, `[]` server keys only. A missing list or an unknown field (`raed`) is refused before the first request, never turned into "inherit". Not atomic: when one fails, the error names it and the ones already set. |
| `access(client).get(target)` | Every attribute's rule (`GET …/access`). |
| `target` | `{ databaseId, collectionId }`, or `{ databaseId, tableId }` for the tablesDB routes. |
| `access.updaters` / `access.deleters` | The per-row tokens `$update` / `$delete`: whoever may update / delete that row. They work in reads and writes, but never let a caller query the attribute. |

Entries are roles (`any`, `users`, `user:<id>`, `team:<id>[/<role>]`, `member:<id>`, `label:<name>`) or the two tokens; the engine refuses anything else with `400`. `access` is exported only from `@zarpa/sdk/server`. A rule change reaches other replicas within 5 seconds.

### Custom domains for multi-tenant apps (server)

An app that serves many customers (a store builder, a SaaS with one domain per tenant) connects its customers' domains by API and finds the tenant of each request from its host. Both helpers are exported only from `@zarpa/sdk/server`; `domains` needs a project API key with only `domains.write` (`domains.read` for read-only use). That key manages domains and nothing else: it can never deploy or delete a site.

```ts
import { createServerClient, domains, readServerConfig, tenants } from '@zarpa/sdk/server';

// A project API key with only domains.write (an app's server key cannot hold it).
const api = domains(createServerClient(readServerConfig({ ...process.env, SERVER_API_KEY: process.env.DOMAINS_API_KEY })));

// One customer connects tienda.cliente.com: show them `d.records`.
const d = await api.add(siteId, 'tienda.cliente.com');

// A migration: one result per name, in order, 100 names per request.
const results = await api.addMany(siteId, ['a.com', { domain: 'b.com', strict: true }]);
```

| Call | What it does |
|---|---|
| `domains(client).add(siteId, domain, { strict?, isTarget? })` | Connects one name (`*.tiendas.com` for a wildcard) and returns it with the DNS `records` to show the customer (and `alternativeRecords` for DNS providers that flatten or proxy CNAME records). |
| `domains(client).addMany(siteId, items)` | Many names: 100 per request, one `{ domain, result, data, error }` per name in the order given (an answer for another name counts as `error`); `result` is `created`, `exists`, `invalid`, `limit` (plan limit) or `error`. A bad name does not stop the rest. If a whole request fails, it throws `DomainsBatchError` with the `results` of the names already sent. |
| `domains(client).list({ siteId?, status?, search?, domain?, wildcard?, limit?, cursor? })` | One page (`limit` 1–500, 100 by default): `{ total, domains, nextCursor }`; pass `nextCursor` back as `cursor` until it is `null`. `domain` is exactly one name (any case, `*.tiendas.com` too): the way to find one domain among thousands; `search` matches part of a name (at most 100 characters). |
| `domains(client).get / verify / remove(siteId, domain)` | Read one, check its DNS now (at most once a minute), disconnect it (immediate with a server key). |
| `domains(client).events({ after?, limit? })` | What happened to the project's domains, oldest first, kept 30 days: `{ events: [{ $id, type, at, reason, domain }], nextAfter }`. Store the last `$id` and pass it as `after` next time. |
| `domains(client).hosts.add(wildcardId, names)` | Registers tenant names under a verified wildcard (`tienda1.tiendas.com` under `*.tiendas.com`), 100 per request: `{ added, existing }`. A registered name is always served and never ages out; register each tenant when you create it. Errors keep the engine's `status` and `type`: `409` `domain_not_verified` until the wildcard verifies, `429` past the names your plan allows today, `503` while that wildcard's names are being updated (try again in a few seconds). |
| `domains(client).hosts.list(wildcardId, { limit?, cursor? })` / `hosts.remove(wildcardId, host)` | The remembered names by name (`source` `api` or `learned`), and forgetting one when its tenant is deleted. |

`strict: true` makes a name prove itself with its own record even when the site has a brand target; use it for a name that moves from one of your customers to another. `isTarget: true` marks a domain of yours (`sites.miapp.com`) as that brand target: your customers' domains on the same site may then point to it with one CNAME, so they see your brand and never have to change their DNS if you move.

**Being told when a domain works.** A function subscribed to `sites.*.domains.*` receives the domain plus `event` (`domain.created`, `domain.verified`, `domain.failing`, `domain.failed`, `domain.removed`) and `eventId` (typed `DomainFunctionEvent`); the same event may arrive twice, so skip an `eventId` you already handled. Write the status to your tenant's document and your dashboard gets it in real time through that document's permissions. A backend without functions reads `events()` every minute instead.

**Which tenant is this request for?**

```ts
const resolver = tenants.createResolver({
  appHosts: ['app.miapp.com'],          // your own dashboard: never looked up
  baseDomains: ['miapp.store'],         // tienda1.miapp.store -> label "tienda1"
  lookup: async (host) =>               // your database: the tenant or null
    host.kind === 'subdomain' ? findBySlug(host.label) : findVerifiedDomain(host.host),
  // findVerifiedDomain: the tenant whose own domain this is AND that Zarpa verified
  // (status kept from the domain events); never a tenant matched on the name alone.
});

const r = await resolver.resolve(request);
if (!r) { /* no such tenant: answer 404 */ }
else if (r.tenant === null) { /* one of appHosts: your own app */ }
else { /* r.tenant, r.host.kind is 'subdomain' or 'custom' */ }
```

| Call | What it does |
|---|---|
| `tenants.hostOf(request)` | The visitor's host from `Host`: lowercase, without port or trailing dot; `null` for an IP address or anything that is not a host name. On Zarpa the engine sets `Host` to the real host and replaces what the client sent; `X-Forwarded-Host` is never read, because a visitor could set it to another tenant's domain. Takes a `Request`, `Headers` or anything with `headers` (Node's `IncomingMessage` too). |
| `tenants.createResolver({ appHosts, baseDomains?, lookup, ttlMs?, max? })` | Sorts each host into `app`, `subdomain` (one level under a base domain; `a.b.miapp.store` and the base domain itself count as `custom`: put the base in `appHosts` if your app answers there) or `custom`, and calls `lookup` for the last two. Answers, misses included, are kept `ttlMs` (60 s) for up to `max` (1 000) hosts; a `lookup` that throws is not kept, and requests for the same host at the same time share one lookup. `resolver.forget(host)` drops one host, a lookup in flight included (all without an argument). |

`www.cliente.com` and `cliente.com` are two names: connect both if the customer uses both. With a wildcard (`*.miapp.store`), every store under it shares one certificate; the engine already keeps each store's cookies to its own host. Register each store's name with `hosts.add` when you create the store: a name Zarpa has never seen counts against the half of `wildcard_hosts_day` that strangers share, so a flood of random names cannot hold your new stores back.

```ts
const [wildcard] = (await api.list({ domain: '*.miapp.store' })).domains;
await api.hosts.add(wildcard.$id, ['tienda1.miapp.store']);   // on store creation
await api.hosts.remove(wildcard.$id, 'tienda1.miapp.store');  // on store deletion
```

### Let users delete their account and download their data

Privacy laws (LGPD, GDPR, LOPDP, CCPA) give your users the right to delete their account and to get a copy of their data. `privacy` gives your app both, browser-safe, as the signed-in user:

```ts
import { privacy, ReauthRequiredError } from '@zarpa/sdk';

try {
  await privacy.deleteAccount(client, { password }); // password only when the session is not recent
} catch (err) {
  if (err instanceof ReauthRequiredError) askForPasswordOrSignInAgain(); // OAuth-only accounts sign in again
  else throw err;
}

const data = await privacy.exportData(client); // every page joined: profile, sessions, teams, documents, file list
```

| Call | What it does |
|---|---|
| `privacy.deleteAccount(client, { password? })` | `DELETE /v1/account`. With the project's grace period (7 days by default) the account is locked and every session closed; until the date the user can take it back. With no grace period it is deleted now. A session older than the project's limit (15 minutes by default) needs `password`, or `ReauthRequiredError` is thrown. The password goes once in the request body and is never kept or put in an error. |
| `privacy.exportData(client)` / `privacy.exportPage(client, cursor?)` | `GET /v1/account/export`: profile and preferences, sessions, sign-in methods, team memberships, documents of the collections the project declared, and the files the user uploaded (as a list with download links, not the content). Same recent-session rule. |
| `privacy.restoreAccount(config, { email, password })` | Takes back a deletion during the grace period. Needs no session (pass `readPublicConfig(...)`) and opens none: sign in afterwards. |
| `privacy.isDeletionPending(err)` | True for the sign-in error of an account that waits to be deleted: offer `restoreAccount`. |

The clients have no method for this: use `privacy.deleteAccount`. From any other language, send the request yourself with the user's session; it gets the same grace period:

```http
DELETE /v1/account
X-Appwrite-Project: <projectId>
X-Appwrite-Session: <the user's session>   (or X-Appwrite-JWT: <jwt>)
Content-Type: application/json

{"password": "…"}                          (only when the sign-in is older than the project allows)
```

The key-only side is `privacyAdmin(client)` in `@zarpa/sdk/server`: `pending()` (users waiting for their date, `users.read`), `restoreUser(userId)` (`users.write`), `exportUser(userId)` (`users.read`, for a request that came by email), `erasures()` and `verifyErasure(userId)` (the deletion records: a hash of the id, when, and how many rows of each kind; never an email or a name).

### Messages: resend, retry, SMS and WhatsApp (server)

`messaging(client)` from `@zarpa/sdk/server` covers what the official SDK does not. It needs a project key with `messages.write` (`providers.read` / `providers.write` for the settings).

```ts
import { createServerClient, messaging, readServerConfig } from '@zarpa/sdk/server';

const m = messaging(createServerClient(readServerConfig(process.env)));

const copy = await m.resend(messageId);                 // a new message linked to the original
const report = await m.retryFailed({ ids: failedIds }); // 100 per request, one result per id, in order
await m.sendSms({ content: 'Tu código es 123456', phones: ['+593991234567'] });
await m.sendWhatsapp({ phones: ['+593991234567'], template: { name: 'pedido_listo', language: 'es', params: ['Ana'] } });
const why = await m.explainSuppression('ana@example.com'); // why, since when, which message
```

| Call | What it does |
|---|---|
| `resend(messageId, { only?, newMessageId? })` | Sends the message again as a new one (`resendOf` points to the original). `only: 'failed'` (the default when the original failed) goes only to who did not get it. It counts toward the daily cap and respects the pause and suppressions like any send; suppressed recipients come back in `skipped`. The body must still be kept: the project keeps it 7 days by default (`bodyDays`). |
| `retryFailed({ ids } \| { filter })` | By ids: one `{ messageId, result, newMessageId, reason }` per id, in the order given. By filter (`channel`, `since`, `until`): the 100 oldest failed messages, and `more` says whether others are left. A message has at most one retry in progress, so a double click never sends twice. If a later request fails as a whole, `RetryBatchError.results` holds the ones already handled. |
| `sendSms({ content, users?, phones?, messageId?, scheduledAt? })` | SMS with the project's own Twilio, Vonage or Telnyx account. Numbers in international format (`+593…`); a bad number is refused before any request. SMS and WhatsApp come with paid plans. |
| `sendWhatsapp({ users?, phones?, template? \| text? })` | WhatsApp Cloud API with your own Meta number. Templates by name and language; free text only to numbers that wrote to you in the last 24 hours. |
| `explainSuppression(address, { channel? })` | `{ suppressed, reason, since, messageId }` for an address or number. |
| `settings()` / `updateSettings({ bodyDays?, sms?: { dailyCap }, whatsapp?: { dailyCap } })` | How long bodies are kept for resending (0–30 days; 0 removes them at delivery) and the daily spend cap per channel, up to your plan's. |

`e164(raw)` normalizes a number the same way the engine does (`null` when it is not one).

### Scheduled jobs that run once (server)

An app can run in more than one container at a time: while a new deployment starts, or when Zarpa adds a container under load. A `Bun.cron` job would then fire in each of them. `cron` claims every run from the engine first, so only one container runs it:

```ts
import { cron, claimRun } from '@zarpa/sdk/server';

// Bun 1.3.11 or later (Bun.cron). Every 15 minutes, in one container.
cron('*/15 * * * *', 'renew-subscriptions', async () => {
  await renewDueSubscriptions();
});

// Your own scheduler (Node): claim, then run.
if (await claimRun('daily-report')) await sendDailyReport();
```

A claim is `(name, minute)`; the first container to claim it runs the job. When the claim itself fails, `cron` skips that run (the safe choice for charges) and calls `onError`. Outside Zarpa (no `ZARPA_APP_IDENTITY`) every claim is `true`.

### Rooms

A room is a small live group: broadcast and direct messages, presence, and a small shared state with versions. Use it for chat, cursors, lobbies and turn-based or cooperative games.

Nobody can join a room until a rule covers it. Rules are created with an API key that has `rooms.write` (from a server route, a function or the console) through `POST /v1/zarpa/rooms` with `{roomId, permissions, maxMembers?, stateWriters?, graceSeconds?}`. `roomId` is an exact id or a prefix pattern such as `match-*`. `read("<role>")` lets a role join, receive and `track`; `update("<role>")` lets it `send` and write state.

```ts
'use client';
import { createBrowserClient, readPublicConfig, rooms, ZarpaRoomError } from '@zarpa/sdk';

const { client } = createBrowserClient(readPublicConfig({ /* NEXT_PUBLIC_ZARPA_* as above */ }));

// Tic-tac-toe on a rule `ttt-*` with read("users") and update("users").
type Msg = { kind: 'cursor'; x: number; y: number } | { kind: 'emoji'; emoji: string };
type Board = { cells: (string | null)[]; turn: string };

const room = await rooms.join<Msg, Board>(client, 'ttt-42', { meta: { name: 'Ana' } });
room.self.memberId;              // 'm_…' (kept across a reconnect inside the grace window)
room.members();                  // [{ memberId, userId, meta, joinedAt }, …]
room.state();                    // { version, data: Board }

room.on('presence', (members, { joins, leaves, updates }) => renderPlayers(members));
room.on('state', ({ data }, change) => renderBoard(data)); // change.by: a memberId, 'server' or 'resync'
room.on('message', (msg, from) => ('server' in from ? showNotice(msg) : showFrom(from.memberId, msg)));
room.on('status', (status, reason) => setBanner(status, reason)); // 'reconnecting' | 'connected' | 'left'

async function play(cell: number) {
  const { version, data } = room.state();
  if (data.turn !== room.self.memberId || data.cells[cell]) return;
  const cells = [...data.cells];
  cells[cell] = room.self.memberId;
  const others = room.members().filter((m) => m.memberId !== room.self.memberId);
  try {
    // Compare-and-set: refused with 4409 when someone moved first.
    await room.setState({ cells, turn: others[0]?.memberId ?? room.self.memberId }, { ifVersion: version });
  } catch (e) {
    if (e instanceof ZarpaRoomError && e.code === 4409) return; // the newer state arrives as a 'state' event
    throw e;
  }
}

// Cursors: volatile frames are dropped for a slow receiver (and while offline) instead of queued.
window.addEventListener('pointermove', (e) => void room.send({ kind: 'cursor', x: e.clientX, y: e.clientY }, { volatile: true }));
await room.send({ kind: 'emoji', emoji: 'gg' }); // reliable: resolves on the engine's ack

await room.leave();
```

| Call | What it does |
| --- | --- |
| `rooms.join<M, S>(client, roomId, { meta?, ticket?, WebSocket?, timeoutMs?, maxQueue?, connection? })` | Joins and resolves with the members and the state. `client` is any `Client` from either entry (or `{ config: { endpoint, project, jwt?, session? } }`). |
| `room.send(message, { to?, echo?, volatile? })` | To every other member, to one member (`to`), or to yourself too (`echo`). Resolves on the engine's ack; a volatile send resolves at once. |
| `room.track(meta)` | Replaces your presence `meta` (at most 1 KiB). |
| `room.setState(patch, { ifVersion? })` / `room.deleteState(keys, { ifVersion? })` | Resolve with the new version. State is last-writer-wins per key; `ifVersion` makes the change compare-and-set. |
| `room.canSend` / `room.canWriteState` | The rule's `update` passes. `canWriteState` turns false once the engine refuses a state write because the rule has `stateWriters: "server"`. |
| `room.on('message' \| 'presence' \| 'state' \| 'status' \| 'error', cb)` | Returns an unsubscribe function. `error` gets refusals that answer no pending call (a rate limit on a volatile send). |
| `room.leave()` / `rooms.leaveAll()` | Leave one room, or every room (call it on sign-out). The socket closes with its last room. |

Errors are `ZarpaRoomError` with the engine's `code`: `1003` malformed, `1013` room busy (retry), `4403` not allowed (or a resume secret that is not yours), `4405` state written by the server only (`stateWriters: "server"`; `canWriteState` turns false), `4412` join the room first (the room ends for this client), `4404` no rule or no such member, `4409` state conflict (with `version`), `4413` too large, `4429` room full or rate exceeded. The SDK's own codes are negative (`RoomErrorCode`): `TIMEOUT` (no answer in 10 s), `DISCONNECTED` (the connection dropped while the call was in flight; it may or may not have been applied), `QUEUE_FULL`, `LEFT`, and for games `QUEUE_TIMEOUT` and `CANCELLED`. A policy close (1008: session ended, plan without rooms, flood) rejects with code `1008` and the engine's reason.

**Connection.** Rooms joined with the same endpoint, project and credential share one WebSocket at `<endpoint>/zarpa/rooms/ws?project=…` (`&jwt=…` with `client.setJWT`, `&key=…` when the client carries a publishable key). A signed-in browser sends its session (`config.session`, else the `cookieFallback` entry, like the web `Client`) right after `connected` and before any join; the engine refuses a switch to another user while the socket is in a room, so a new join with a different credential gets its own socket. Each socket is pinned to the user the engine reported on its first connection: if a reconnect comes back as another user or as a guest (the app signed out, or switched users, while the socket was down), every room on it ends with `status('left', 'user-changed')` or `status('left', 'signed-out')` instead of re-joining. No join, resume secret or old presence `meta` is sent, and queued calls reject with `LEFT`. A refreshed JWT for the same user keeps resuming. Pass `{ connection: 'bot-2' }` to force a separate socket (several guest bots in one process). Node 22+, Bun and browsers have a global `WebSocket`; on older Node pass `{ WebSocket }` from the `ws` package, or `rooms.join` throws `ZarpaConfigError`.

**Reconnecting.** After a drop (any close but 1008) the SDK reconnects with backoff 1 s, 2 s, 5 s, 10 s, then every 30 s (±20 % jitter), emits `status('reconnecting')`, re-joins every room with its last `meta`, and emits `status('connected')`. Inside the rule's grace window (`graceSeconds`, 30 s by default) the re-join resumes the same member: same `memberId`, and the others see a presence update instead of a leave and a join. The resume secret rotates on every join; the SDK keeps only the newest, in memory, and never writes it to storage. After the window the engine answers with a new member. Members and state are replaced from the engine's snapshot, and listeners get one `presence` and one `state` event (`by: 'resync'`) for what changed. Calls made while offline wait in a queue (256 by default, `maxQueue`) and go out after the re-join; their timeout starts when they are sent. Messages sent while you were away are not replayed: after `status('connected')`, re-read anything else the page shows and re-seed state you own.

**Leaving.** `status('left', reason)` ends the room for this client: `left` (you called `leave`), `user-changed` or `signed-out` (see Connection), `kicked`, `forbidden` (your roles no longer pass the rule), `full`, `closed` (the rule was deleted or the server closed the room), `resumed` (another connection took your member), `evicted`, or the engine's reason after a 1008. Later calls reject with `LEFT`.

**State is ephemeral.** It lives in the engine's memory while the room has members, and for the grace window after the last one leaves. Persist anything that must survive in a collection.

#### Server authority

A referee function or a match server acts on a live room with a key that has `rooms.write` (`rooms.read` for `live`), including a function's dynamic key:

```ts
import { createServerClient, readServerConfig, rooms } from '@zarpa/sdk/server';

const referee = rooms.server(createServerClient(readServerConfig(process.env)));
const { members, version } = await referee.live('ttt-42');
await referee.send('ttt-42', { notice: 'Ana wins' });          // members see from: { server: true }
await referee.setState('ttt-42', { set: { winner: 'Ana' }, ifVersion: version }); // by: 'server'; 4409 when stale
await referee.kick('ttt-42', members[0]!.memberId);            // left{kicked}; that user cannot rejoin for 60 s
await referee.close('ttt-42');                                  // every member gets left{closed}
```

A rule with `stateWriters: "server"` lets only these helpers write state; members still `send`. `rooms.server` is exported only from `@zarpa/sdk/server`. The engine serves rooms on one replica; elsewhere these routes answer 503.

Breaking change from the old stub: `on('presence')` now receives `RoomMember[]` (and the change), not member id strings.

### Multiplayer games (authoritative rooms)

A game room's rule has `authority: "worker"`. The game logic runs in your project's room worker, written with `@zarpa/sdk/game`. Players only send intents (`input`). The engine checks every input against the rule's `inputSchema` (fields, `seq`, cooldowns, speed) before the worker sees it. Each member gets only the entities it may see: other players' `private` fields never leave the server, and with an AOI radius neither do entities outside the member's view.

**The worker** (`rooms/match.ts`, deployed with `zarpa deploy`):

```ts
import { defineGame, s, aoi, validate } from '@zarpa/sdk/game';

export default defineGame({
  // Becomes the rule's inputSchema (exactly the engine's format): game.inputSchema.
  inputs: {
    move: { fields: { x: s.number({ min: -500, max: 500 }), y: s.number({ min: -500, max: 500 }) }, move: { x: 'x', y: 'y', maxSpeed: 8 } },
    play: { fields: { card: s.string({ enum: ['giant', 'archer'] }) }, cooldownMs: 500 },
  },
  setup: () => ({ deck: ['giant', 'archer', 'giant'] }), // per-room, server-only state
  onJoin(ctx, player) {
    // player.ticket is the grant your server or the matchmaker put in the ticket (trusted); player.meta is the client's (untrusted).
    const hand = ctx.state.deck.splice(0, 2);
    ctx.entity(player.memberId).set({
      owner: player.memberId,
      observer: true,                                // this member's viewpoint for the AOI
      public: { x: 0, y: 0, cards: hand.length, team: player.ticket?.team ?? 0 },
      private: { hand },                             // only the owner ever receives it
    });
  },
  onInput: {
    move(ctx, input, player) {
      ctx.entity(player.memberId).set({ public: { x: input.x, y: input.y } });
    },
    play(ctx, input, player) {
      const me = ctx.entity(player.memberId).get();
      if (!me || !(me.private.hand as string[]).includes(input.card)) return; // never trust the client
      const near = aoi.within(aoi.points(ctx.entities), me.public.x as number, me.public.y as number, 10);
      ctx.send({ played: input.card, near: near.length });
    },
  },
  onTick(ctx, { n, dt }) {
    /* simulation step; ctx.score('elo', userId, points) and ctx.lobby({ meta, open }) as needed */
  },
});
```

- Changes made during one handler leave as one update and are applied whole or not at all. `ctx` throws a `GameError` at the call site for anything the engine would refuse, so one bad call cannot silently drop the rest: an invalid entity id, a field starting with `$`, `x`/`y` beyond ±1e9, a bad owner, or a score with oversized metadata.
- Inputs that fail the schema, and inputs from members the game does not know, never reach your handlers. Handlers that throw are logged by the runner with their name only; pass `onError(error, { handler, roomId })` to see the error.
- `validate.speed`, `validate.cooldown(ms)`, `validate.clampStep`, `clamp`, `inRange`, `isFiniteNumber` and `aoi.within` / `aoi.nearest` / `aoi.points` cover the rules the engine cannot know.
- The module uses no Node APIs and no keys, so a client can import its types: `type Input = NonNullable<typeof game.Input>`.

**The client:**

```ts
import { game } from '@zarpa/sdk';
import type worker from '../rooms/match'; // types only
type Input = NonNullable<typeof worker.Input>;

// Matchmaking: skill, team and room are decided by the engine.
const q = game.queue(client, 'duel', { region: 'eu' });
const { room, ticket } = await q.promise;           // rejects with QUEUE_TIMEOUT, or CANCELLED after q.cancel()

const match = await game.join<Input>(client, room, {
  ticket,
  // Optional prediction: re-applies your unacknowledged inputs on a copy of the world.
  predict: (entities, input, self) => {
    const me = entities.get(self);
    if (me && input.t === 'move') entities.set(self, { ...me, x: input.x, y: input.y });
  },
});
match.on('change', () => render(match.predicted()));  // entities: Map<id, frozen fields>; `$owner` is the owner's memberId
match.on('rejected', ({ seq, code, message }) => undo(seq)); // 4422: failed the rule's checks; it never reached the game
match.on('message', (data, from) => toast(data));     // from: { server: true } for the worker's ctx.send
match.on('paused', () => showSpinner());              // the worker is slow or restarting
match.on('left', (reason) => backToMenu(reason));     // kicked, closed, or the room is gone after a reconnect
match.input({ t: 'move', x: 3, y: 4 });               // returns its seq, or null while reconnecting (inputs are never queued)
```

| Call | What it does |
| --- | --- |
| `game.join<I, M>(client, roomId, { ticket?, meta?, predict?, WebSocket?, timeoutMs?, connection?, maxPending? })` | Joins a game room. It rejects with `1003` when the rule is not `authority: "worker"`. The ticket is sent with the first join only, and never logged or shown. |
| `match.entities` / `match.predicted()` / `match.pending()` | The authoritative world merged from the engine's deltas, the same world with pending inputs re-applied, and the inputs not yet acknowledged (`seq > match.ack`). |
| `match.tick`, `match.ack`, `match.paused`, `match.tickHz`, `match.sendHz`, `match.self`, `match.members()` | Room clock and rates, the last accepted `seq`, and presence. |
| `match.on('world' \| 'change' \| 'message' \| 'paused' \| 'resumed' \| 'rejected' \| 'left' \| 'status' \| 'presence' \| 'error', cb)` | Returns an unsubscribe function. |
| `game.queue(client, queueId, { region?, party? })` | `{ promise, status, cancel() }`. It queues again by itself after a reconnect. |
| `game.lobbies(client, { prefix? })` | Live rooms of listed rules you may read: `{ room, members, maxMembers, open, meta }[]`. |
| `game.watchBoard(client, boardId, cb, { onError? })` | Calls `cb({ board, season, top })` now and whenever the top changes; returns the unsubscribe. |
| `game.leaderboard(client, boardId, { limit?, offset?, season? })` / `game.rank(client, boardId, userId, { around? })` | Leaderboard reads (REST). |

**Reconnecting.** A match reconnects like any room and resumes the same member inside the grace window. `seq` keeps growing across reconnects, as the engine requires. After every join answer the next `world` frame is the full visible state, and the SDK replaces the world with it instead of merging. Its `change` event has `full: true` and lists the entities that disappeared. A new member after the grace window starts with no pending inputs. If the room is gone, or the rule needs a ticket again, the match ends with `left`; queue again.

**Server helpers** (`@zarpa/sdk/server`, key with `rooms.write`):

```ts
import { createParty, createServerClient, issueRoomTicket, readServerConfig, submitScore } from '@zarpa/sdk/server';
const admin = createServerClient(readServerConfig(process.env));
const { ticket } = await issueRoomTicket(admin, 'table-7', { userId: user.$id, grant: { seat: 2 }, ttlSeconds: 60 }); // single use
await submitScore(admin, 'elo', { userId: user.$id, score: 1520, metadata: { wins: 3 } });
const { partyId } = await createParty(admin, { queue: 'duel', userIds: [a.$id, b.$id] }); // each member queues with { party: partyId }
```

Users and guests can never issue tickets, write scores or decide their skill or team: those come from your server, the worker or the matchmaker.

### Errors with a fix

Many engine errors carry a `fix`: what to do next (run a command, edit a file, set a variable, wait for an approval, open the console, upgrade the plan, retry later or sign in again). `fixOf` reads it from whatever a `catch` gives you.

```ts
import { fixOf } from '@zarpa/sdk';

try {
  await databases.createDocument({ databaseId, collectionId: 'posts', documentId: ID.unique(), data });
} catch (err) {
  const fix = fixOf(err, { endpoint: client.config.endpoint }); // null when the error has none
  if (fix?.kind === 'retry_after') await sleep((fix.retryAfter ?? 1) * 1000);
  else if (fix) showToast(fix.summary);
  else throw err;
}
```

A fix is `{ id, kind, summary, command?, file?, names?, url?, approvalId?, retryAfter? }`. `kind` is one of `run`, `edit_file`, `set_variable`, `wait_approval`, `console`, `upgrade_plan`, `retry_after` and `relogin`. `fixOf` takes a `ZarpaException` from either entry (matched by shape, so an error from another client works too), any object with the raw `response`, or a `ZarpaError` that wraps one. A fix that does not match that shape exactly is `null`, never half a fix; unknown fields are dropped. Content that is unsafe to act on is dropped and the rest kept: a `url` that is not on the exact origin of `endpoint` or `consoleUrl` (with neither, no URL is kept; plain http only on localhost), a `file` that is not a relative path inside the project, a `command` that is not a plain `zarpa …` command. Show `command` to the person; never run it unseen.

### Videos

Videos are served by the Zarpa API's videos routes; the SDK adds three helpers for playing them, all browser-safe.

```ts
import { videos } from '@zarpa/sdk';

// The hosted player. playerHost is your deployment's player host: the engine does not announce it.
const url = videos.playerUrl(client, videoId, { playerHost: 'player.zarpa.app', start: '1m30s', muted: true, autoplay: true, color: 'ff6600' });
// https://player.zarpa.app/player/<videoId>?project=<project>&start=1m30s&autoplay=1&muted=1&color=ff6600

// A private video: the JWT goes only in the fragment (#jwt=…), never in the query string.
const { jwt } = await account.createJWT();
const privateUrl = videos.playerUrl(client, videoId, { playerHost: 'player.zarpa.app', jwt });

// An <iframe> for a page (title escaped, lazy, no referrer).
const html = videos.embedHtml(client, videoId, { playerHost: 'player.zarpa.app', title: 'Launch demo', width: 640, height: 360 });

// Your own player (hls.js, Shaka, or anything with setHeader): a fresh JWT on every request.
const hls = new Hls();
const keeper = videos.attachJwt(hls, account); // new JWT every 10 minutes; a JWT lives 15
await keeper.ready;
hls.loadSource(masterUrl);
// later
keeper.dispose();
```

- `playerUrl` options: `start` (seconds, `90`, `1m30s` or `1:02:03`), `autoplay`, `muted`, `loop`, `controls` (on by default), `color` (3 or 6 hex digits), `jwt`. Anything else in those fields is refused with `ZarpaConfigError`. Browsers autoplay only muted videos.
- A JWT in a link or an embed lets whoever holds it play as that user until it expires. `embedHtml` with a `jwt` puts it in the page's HTML: everyone who sees the page gets it. Embed public videos that way; for a private video, build the URL in the viewer's own browser with their own JWT.
- `attachJwt(player, account, { refreshMs?, onError?, origins? })` sends the user's JWT header through hls.js `config.xhrSetup` (chained after yours), a Shaka request filter, or `player.setHeader`. With hls.js and Shaka the JWT goes only to `origins` (for Shaka, every URI of a request, retries and fallbacks included, must be one of them) (default: the origin of the account's client endpoint), never to a CDN, ad or analytics host the player also fetches; a player with only `setHeader` cannot tell hosts apart, so use it only with a player that fetches from the engine alone. `refreshMs` goes from 10 000 to 840 000 (default 600 000). A failed refresh keeps the previous JWT, calls `onError` and tries again at the next tick. `dispose()` stops refreshing and removes the hook. Attach before loading the source.

### Coming later

This stub has its final types, but for now every call rejects with `ZarpaUnavailableError`. Its `feature` field is `'search'`.

- `search<T>(client, { databaseId, collectionId, query, limit?, filters? })` returns `{ document, score }[]`. It arrives with the engine's full-text search.

## Test locally

Node 20 or later. From a clone of this repository:

```sh
npm install
npm run check      # type-check, then every unit test (vitest)
npm run build      # dist/
npm pack           # builds, then checks the export map (scripts/verify-exports.mjs) and writes zarpa-sdk-0.3.0.tgz
```

`npm run pack-smoke` goes further: it packs, installs only the tarball in a temporary folder, type-checks Next.js- and Vite-style fixtures and imports both entries.

`npm run build` bundles the clients into `dist/` (esbuild for the code, rollup-plugin-dts for the types) and writes [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES) with the licenses of the bundled packages.

`test/live.test.ts` runs against a real engine when `ZARPA_LIVE_ENDPOINT`, `ZARPA_LIVE_PROJECT`, `ZARPA_LIVE_DATABASE` and `ZARPA_LIVE_API_KEY` are set. `ZARPA_LIVE_COLLECTION`, `ZARPA_LIVE_DEMO_EMAIL`/`ZARPA_LIVE_DEMO_PASSWORD` and `ZARPA_LIVE_ROOM_RULE` (a room id; the test creates a guest rule for it with the key and deletes it after) turn on the optional cases. The newer helpers have their own switches: `ZARPA_LIVE_CLIENT_KEY` (a publishable key; add `ZARPA_LIVE_REQUIRE_CLIENT_KEY=1` when the project has `requireClientKey` on), `ZARPA_LIVE_OAUTH_SUCCESS` (a URL on one of the project's platforms), `ZARPA_LIVE_FILES=1` and `ZARPA_LIVE_ACCESS=1` (each creates a bucket or a database and deletes it after).

## Compatible with Appwrite

The Zarpa API speaks the Appwrite protocol. Apps already using the official Appwrite SDKs (Flutter, Python, Kotlin, Swift, …) can point them at `https://api.zarpa.run/v1` and keep working. To bring an Appwrite project's data and users over, run `zarpa import appwrite`. Code moving to `@zarpa/sdk` can keep catching `AppwriteException`: it is a deprecated alias of `ZarpaException`.

## License

MIT. See [LICENSE](LICENSE). The bundled third-party code keeps its own licenses: see [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## Links

- This repository: [github.com/zarpacloud/sdk](https://github.com/zarpacloud/sdk) (issues welcome).
- The command-line tool: [github.com/zarpacloud/cli](https://github.com/zarpacloud/cli).
- App templates that use this package: [github.com/zarpacloud/templates](https://github.com/zarpacloud/templates).
- Skills and guides for coding agents: [github.com/zarpacloud/skills](https://github.com/zarpacloud/skills).
- Everything else: [github.com/zarpacloud](https://github.com/zarpacloud).
