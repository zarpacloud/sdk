# Changelog

## Unreleased

- **`search(client, req)`** is no longer a stub: similarity search over a vector attribute (`POST /v1/zarpa/search`) with your own query embedding (`vector`), optional `attribute`, `metric` (`cosine`, `dot`, `euclidean`), `filters` and `limit` (1–100). Hits are `{ document, distance, score }`, closest first. A request with only `query` (plain text) still rejects with `ZarpaUnavailableError('search')`. `SearchHit` gains `distance`; `scoreOf` is exported.
- Needs a Zarpa engine with vector attributes (engine PR #45).
- **Security:** `fixOf` keeps a `run` command through npx only as `npx @zarpa/cli …` (or a plain `zarpa …`). `npx zarpa …` is dropped: the unscoped npm name `zarpa` is not Zarpa's, so showing it could lead someone to run another party's package.

## 0.4.0

- **`messaging(client).sendEmail(input)`** (server entry) sends mail through the project's own providers in Zarpa:
  - `users` and `emails`, including addresses of people without an account;
  - `cc` and `bcc`, as addresses or user ids. A mail with copies goes out once, with `To` and `Cc` shown and `Bcc` hidden;
  - `providerId` picks one of the project's mail providers; without it, the mail goes through the project's default provider;
  - `replyToEmail`, `replyToName`, `scheduledAt` and `html`.
- `Message` types `providerId`, `cc`, `bcc` and `recipients[].kind` (`to`, `cc` or `bcc`, on mail with copies). `EmailInput` is exported from `@zarpa/sdk/server`.
- Needs a Zarpa engine with project mail providers (engine PR #34). Older engines answer `501` to `cc`/`bcc`.

## 0.3.0

- **One install.** `npm install @zarpa/sdk` is all an app needs: the clients and their types now ship inside the package, so there are no peer dependencies to add. Remove `appwrite` and `node-appwrite` from your app's dependencies once nothing else imports them.
- **Clients under Zarpa names.** `@zarpa/sdk` exports `Client`, `Account`, `Databases`, `Storage`, `Teams`, `Functions`, `ID`, `Query`, `Permission`, `Role`, `Models` and `ZarpaException`. `@zarpa/sdk/server` exports the server flavor of the same plus `Users`, `Messaging`, `Tokens` and `InputFile`.
- `AppwriteException` stays as a deprecated alias of `ZarpaException`.
- Third-party licenses of the bundled code are in `THIRD_PARTY_NOTICES`.
- Requests keep the headers the Zarpa API accepts today; nothing changes on the wire.

### Migrating from 0.2

Change imports from `appwrite` to `@zarpa/sdk` and from `node-appwrite` to `@zarpa/sdk/server`, then drop those two packages. Objects created by one entry work with the helpers of the same entry; mixing in clients from a separately installed SDK still works, since the helpers match clients by shape.
