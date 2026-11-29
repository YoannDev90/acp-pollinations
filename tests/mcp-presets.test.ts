import { afterEach, describe, expect, it } from "vitest";

import { resolveMcpPresets } from "../src/mcp/presets.js";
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

describe("resolveMcpPresets", () => {
  it("returns nothing when no preset is selected", async () => {
    await expect(
      resolveMcpPresets([], { baseUrl: "https://gen.test" }),
    ).resolves.toEqual([]);
  });

  it("resolves catalogue URLs and authenticates the hosted servers", async () => {
    const server = await fakeServer(() => ({
      json: {
        data: [
          { id: "pollinations", name: "Pollinations", url: "https://gen.test/mcp/pollinations" },
          { id: "composio", name: "Connectors", url: "https://gen.test/mcp/composio" },
          { id: "broken" },
        ],
      },
    }));
    const serversConfig = await resolveMcpPresets(
      ["pollinations", "composio", "missing", "pollinations"],
      { baseUrl: `${server.baseUrl}/`, apiKey: "sk_test", fetchImpl: fetch },
    );
    expect(serversConfig).toEqual([
      {
        type: "http",
        name: "pollinations-pollinations",
        url: "https://gen.test/mcp/pollinations",
        headers: { Authorization: "Bearer sk_test" },
      },
      {
        type: "http",
        name: "pollinations-composio",
        url: "https://gen.test/mcp/composio",
        headers: { Authorization: "Bearer sk_test" },
      },
      {
        type: "http",
        name: "pollinations-missing",
        url: `${server.baseUrl}/mcp/missing`,
        headers: { Authorization: "Bearer sk_test" },
      },
    ]);
  });

  it("tolerates non-object catalogue bodies and entries", async () => {
    const arrayBody = await fakeServer(() => ({ json: [] }));
    await expect(
      resolveMcpPresets(["pollinations"], { baseUrl: arrayBody.baseUrl, fetchImpl: fetch }),
    ).resolves.toMatchObject([{ url: `${arrayBody.baseUrl}/mcp/pollinations` }]);

    const missingData = await fakeServer(() => ({ json: { data: "not-a-list" } }));
    await expect(
      resolveMcpPresets(["pollinations"], { baseUrl: missingData.baseUrl, fetchImpl: fetch }),
    ).resolves.toMatchObject([{ url: `${missingData.baseUrl}/mcp/pollinations` }]);
  });

  it("filters non-object catalogue entries", async () => {
    const server = await fakeServer(() => ({
      json: {
        data: [
          null,
          [],
          "nope",
          { id: "composio", name: "Connectors", url: "https://gen.test/mcp/composio" },
        ],
      },
    }));
    await expect(
      resolveMcpPresets(["composio"], { baseUrl: server.baseUrl, fetchImpl: fetch }),
    ).resolves.toMatchObject([{ url: "https://gen.test/mcp/composio" }]);
  });

  it("omits the authorization header without a key", async () => {
    const server = await fakeServer(() => ({ json: { data: [] } }));
    const [config] = await resolveMcpPresets(["pollinations"], {
      baseUrl: server.baseUrl,
      fetchImpl: fetch,
    });
    expect(config).not.toHaveProperty("headers");
  });

  it("falls back to the documented URL when the catalogue fails", async () => {
    const failing = await fakeServer(() => ({ status: 500, json: { error: "down" } }));
    await expect(
      resolveMcpPresets(["composio"], {
        baseUrl: failing.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).resolves.toEqual([
      {
        type: "http",
        name: "pollinations-composio",
        url: `${failing.baseUrl}/mcp/composio`,
        headers: { Authorization: "Bearer sk_test" },
      },
    ]);

    const throwing = (async () => {
      throw new Error("offline");
    }) as typeof fetch;
    await expect(
      resolveMcpPresets(["machines"], {
        baseUrl: "https://gen.test",
        fetchImpl: throwing,
      }),
    ).resolves.toMatchObject([{ url: "https://gen.test/mcp/machines" }]);
  });

  it("uses the global fetch by default", async () => {
    const server = await fakeServer(() => ({ json: { data: [] } }));
    await expect(
      resolveMcpPresets(["exa"], { baseUrl: server.baseUrl }),
    ).resolves.toMatchObject([{ url: `${server.baseUrl}/mcp/exa` }]);
  });
});
