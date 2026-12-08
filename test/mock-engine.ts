// A loopback stand-in for the engine: records each request and answers with
// what the test's handler returns (200 `{}` by default).
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export type Handler = (s: Seen) => [number, unknown] | undefined;

export async function engine(handler: Handler = () => undefined) {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const s = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      seen.push(s);
      const [status, v] = handler(s) ?? [200, {}];
      if (status === 204) {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v));
    });
  });
  await new Promise<void>((d) => srv.listen(0, '127.0.0.1', d));
  const { port } = srv.address() as AddressInfo;
  return { endpoint: `http://127.0.0.1:${port}/v1`, seen, close: () => new Promise<void>((d) => srv.close(() => d())) };
}

/** An engine error body, as the engine sends it. */
export const refusal = (code: number, type: string, message: string, fix?: unknown) => [code, { message, code, type, version: '1', ...(fix ? { fix } : {}) }] as [number, unknown];
