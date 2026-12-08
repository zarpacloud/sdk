// Bundlers that build for the browser resolve "@zarpa/sdk/server" here instead
// of server.js (see "exports" in package.json), so server code and anything it
// touches never lands in a client bundle. Next.js turns the `server-only` import
// into a build error; other bundlers get the runtime throws below.
import 'server-only';

throw new Error('@zarpa/sdk/server is server-only. Import it from Node.js server code (route handlers, server components, scripts), never from client code or the Edge runtime (use the Node.js runtime there).');
