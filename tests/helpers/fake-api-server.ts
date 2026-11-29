import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeRequest = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

export type FakeResponse = {
  status?: number;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  /** Sent as JSON when `body` is omitted. */
  json?: unknown;
};

export type FakeApiServer = {
  baseUrl: string;
  requests: FakeRequest[];
  close: () => Promise<void>;
};

/** Starts a local HTTP server whose routes are supplied by the test. */
export async function startFakeApiServer(
  handler: (request: FakeRequest) => FakeResponse | Promise<FakeResponse>,
): Promise<FakeApiServer> {
  const requests: FakeRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request: FakeRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(request);
      Promise.resolve(handler(request))
        .then((answer) => {
          res.writeHead(answer.status ?? 200, {
            "Content-Type": "application/json",
            ...answer.headers,
          });
          const body =
            answer.body ??
            (answer.json === undefined ? "" : JSON.stringify(answer.json));
          res.end(body);
        })
        .catch((error: unknown) => {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end(error instanceof Error ? error.message : String(error));
        });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
