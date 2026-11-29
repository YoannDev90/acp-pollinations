import { afterEach, describe, expect, it } from "vitest";

import {
  HostingError,
  createSandbox,
  deleteSandbox,
  deleteSite,
  getSandboxLogs,
  getSandboxMetrics,
  listSandboxes,
  listSites,
  pauseSandbox,
  publishSite,
  setSandboxTimeout,
} from "../src/hosting.js";
import { startFakeApiServer } from "./helpers/fake-api-server.js";
import type { FakeApiServer } from "./helpers/fake-api-server.js";

const servers: FakeApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function fakeServer(
  handler: Parameters<typeof startFakeApiServer>[0],
): Promise<FakeApiServer> {
  const server = await startFakeApiServer(handler);
  servers.push(server);
  return server;
}

const site = {
  name: "demo",
  url: "https://demo.pollinations.app",
  createdAt: "2026-01-01",
  publishedAt: null,
  blocked: false,
};

describe("sites", () => {
  it("lists valid sites and limits", async () => {
    const server = await fakeServer(() => ({
      json: { data: [site, { name: "broken" }], limits: { sites: 5 } },
    }));
    await expect(
      listSites({ baseUrl: `${server.baseUrl}/`, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toEqual({ sites: [site], limits: { sites: 5 } });
    expect(server.requests[0]!.headers.authorization).toBe("Bearer sk_test");
  });

  it("paces the listing request", async () => {
    const server = await fakeServer(() => ({ json: { data: [site] } }));
    let paced = 0;
    await listSites({
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      fetchImpl: fetch,
      pace: () => {
        paced += 1;
        return Promise.resolve();
      },
    });
    expect(paced).toBe(1);
  });

  it("survives a listing without data or limits", async () => {
    const server = await fakeServer(() => ({ json: {} }));
    await expect(
      listSites({ baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toEqual({ sites: [], limits: null });
  });

  it("publishes inline files", async () => {
    const server = await fakeServer(() => ({ json: site }));
    await expect(
      publishSite(
        "demo",
        [{ file: "index.html", data: "<h1>Hi</h1>" }],
        { baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch },
      ),
    ).resolves.toEqual(site);
    const request = server.requests[0]!;
    expect(request.method).toBe("PUT");
    expect(request.url).toBe("/account/sites/demo");
    expect(JSON.parse(request.body.toString())).toEqual({
      files: [{ file: "index.html", data: "<h1>Hi</h1>" }],
    });
  });

  it("rejects an invalid publish response", async () => {
    const server = await fakeServer(() => ({ json: { name: "demo" } }));
    await expect(
      publishSite("demo", [{ file: "index.html", data: "x" }], {
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("invalid site");
  });

  it("deletes a site", async () => {
    const server = await fakeServer(() => ({ json: { name: "demo" } }));
    await expect(
      deleteSite("demo", { baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toBeUndefined();
    expect(server.requests[0]!.method).toBe("DELETE");
  });

  it("explains a missing machines scope and a fix URL", async () => {
    const server = await fakeServer(() => ({
      status: 403,
      json: { error: { code: "FORBIDDEN", message: "no scope", fixUrl: "https://fix" } },
    }));
    const error = await listSites({
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      fetchImpl: fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HostingError);
    expect((error as HostingError).message).toContain("account:machines");
    expect((error as HostingError).message).toContain("https://fix");
  });

  it("rejects a null payload and an error without a message", async () => {
    const nullBody = await fakeServer(() => ({ body: "null" }));
    await expect(
      listSites({ baseUrl: nullBody.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).rejects.toThrow("invalid JSON");

    const noMessage = await fakeServer(() => ({ status: 500, json: {} }));
    await expect(
      listSites({ baseUrl: noMessage.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).rejects.toThrow(/hosting request failed \(500\)\.$/);
  });

  it("shapes a string error and an invalid body", async () => {
    const stringError = await fakeServer(() => ({ status: 500, json: { error: "down" } }));
    await expect(
      listSites({ baseUrl: stringError.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).rejects.toThrow("down");

    const invalid = await fakeServer(() => ({ body: "not-json" }));
    await expect(
      listSites({ baseUrl: invalid.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).rejects.toThrow("invalid JSON");
  });

  it("reports an unreachable host", async () => {
    await expect(
      listSites({ baseUrl: "http://127.0.0.1:1", apiKey: "sk_test" }),
    ).rejects.toThrow("Could not reach");
  });
});

describe("sandboxes", () => {
  it("creates with defaults", async () => {
    const server = await fakeServer(() => ({ status: 201, json: { sandboxID: "sbx_1" } }));
    await expect(
      createSandbox({ baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toEqual({ sandboxID: "sbx_1" });
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({ templateID: "pollinations" });
  });

  it("creates with a custom template and timeout", async () => {
    const server = await fakeServer(() => ({ status: 201, json: { sandboxID: "sbx_2" } }));
    await expect(
      createSandbox({
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        templateID: "base",
        timeout: 900,
        fetchImpl: fetch,
      }),
    ).resolves.toEqual({ sandboxID: "sbx_2" });
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({
      templateID: "base",
      timeout: 900,
    });
  });

  it("rejects an invalid create response", async () => {
    const server = await fakeServer(() => ({ status: 201, json: ["nope"] }));
    await expect(
      createSandbox({ baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).rejects.toThrow("invalid sandbox");
  });

  it("reads logs and metrics, pauses, and extends a lease", async () => {
    const server = await fakeServer((request) => {
      if (request.url.endsWith("/logs")) return { body: "line one\nline two\n" };
      if (request.url.endsWith("/metrics")) return { body: '{"cpu":0.5}' };
      return { body: "" };
    });
    const options = { baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch };

    await expect(getSandboxLogs("sbx_1", options)).resolves.toBe("line one\nline two\n");
    await expect(getSandboxMetrics("sbx_1", options)).resolves.toBe('{"cpu":0.5}');
    await expect(pauseSandbox("sbx_1", options)).resolves.toBeUndefined();
    await expect(setSandboxTimeout("sbx_1", 900, options)).resolves.toBeUndefined();

    expect(server.requests.map((request) => [request.method, request.url])).toEqual([
      ["GET", "/alpha/e2b/sandboxes/sbx_1/logs"],
      ["GET", "/alpha/e2b/sandboxes/sbx_1/metrics"],
      ["POST", "/alpha/e2b/sandboxes/sbx_1/pause"],
      ["POST", "/alpha/e2b/sandboxes/sbx_1/timeout"],
    ]);
    expect(JSON.parse(server.requests[3]!.body.toString())).toEqual({ timeout: 900 });
    expect(server.requests[0]!.headers.accept).toBe("text/plain");
  });

  it("keeps text failures readable", async () => {
    const forbidden = await fakeServer(() => ({
      status: 403,
      json: { error: { message: "no machines" } },
    }));
    await expect(
      getSandboxLogs("sbx_1", {
        baseUrl: forbidden.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/account:machines/);

    const down = await fakeServer(() => ({ status: 500, body: "upstream down" }));
    await expect(
      getSandboxMetrics("sbx_1", {
        baseUrl: down.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/hosting request failed \(500\)\./);
  });

  it("lists and deletes sandboxes", async () => {
    const server = await fakeServer((request) =>
      request.method === "DELETE"
        ? { json: { ok: true } }
        : { json: [{ sandboxID: "sbx_1" }] },
    );
    await expect(
      listSandboxes({ baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toEqual([{ sandboxID: "sbx_1" }]);
    await expect(
      deleteSandbox("sbx_1", { baseUrl: server.baseUrl, apiKey: "sk_test", fetchImpl: fetch }),
    ).resolves.toBeUndefined();
    expect(server.requests[1]!.url).toBe("/alpha/e2b/v2/sandboxes/sbx_1");
  });
});
