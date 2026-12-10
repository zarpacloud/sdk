# Changelog

## 0.3.0

- **One install.** `npm install @zarpa/sdk` is all an app needs: the clients and their types now ship inside the package, so there are no peer dependencies to add. Remove `appwrite` and `node-appwrite` from your app's dependencies once nothing else imports them.
- **Clients under Zarpa names.** `@zarpa/sdk` exports `Client`, `Account`, `Databases`, `Storage`, `Teams`, `Functions`, `ID`, `Query`, `Permission`, `Role`, `Models` and `ZarpaException`. `@zarpa/sdk/server` exports the server flavor of the same plus `Users`, `Messaging`, `Tokens` and `InputFile`.
- `AppwriteException` stays as a deprecated alias of `ZarpaException`.
- Third-party licenses of the bundled code are in `THIRD_PARTY_NOTICES`.
- Requests keep the headers the Zarpa API accepts today; nothing changes on the wire.

### Migrating from 0.2

Change imports from `appwrite` to `@zarpa/sdk` and from `node-appwrite` to `@zarpa/sdk/server`, then drop those two packages. Objects created by one entry work with the helpers of the same entry; mixing in clients from a separately installed SDK still works, since the helpers match clients by shape.
