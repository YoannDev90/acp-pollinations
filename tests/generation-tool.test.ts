import { afterEach, describe, expect, it } from "vitest";

import type { AgentContext } from "@agentclientprotocol/sdk";

import { TOOL_DEFINITIONS, executeTool } from "../src/tools/index.js";
import { generationContext } from "../src/tools/generation.js";
import type { ToolContext } from "../src/tools/index.js";
import { startFakeApiServer } from "./helpers/fake-api-server.js";
import type { FakeApiServer } from "./helpers/fake-api-server.js";

const servers: FakeApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function context(overrides: Partial<ToolContext> = {}): Promise<ToolContext> {
  return {
    sessionId: "sess_test",
    cwd: "/tmp",
    roots: ["/tmp"],
    client: {} as AgentContext,
    clientCapabilities: null,
    signal: new AbortController().signal,
    approve: async () => true,
    apiKey: "sk_test",
    apiBaseUrl: "https://gen.pollinations.ai",
    ...overrides,
  };
}

describe("generate_image", () => {
  it("advertises a permission-gated tool", () => {
    const definition = TOOL_DEFINITIONS.generate_image;
    expect(definition.mutating).toBe(true);
    expect(definition.title({ prompt: "a cat" })).toBe("Generate image a cat");
  });

  it("requires a key", async () => {
    const result = await executeTool("generate_image", { prompt: "cat" }, await context({ apiKey: undefined }));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("No Pollinations API key");
  });

  it("defaults the API host when a hand-built context omits it", async () => {
    const base = await context({ apiBaseUrl: undefined });
    expect(generationContext("x", base)).toEqual({
      apiKey: "sk_test",
      baseUrl: "https://gen.pollinations.ai",
    });
  });

  it("requires a prompt", async () => {
    const result = await executeTool("generate_image", { prompt: " " }, await context());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("non-empty `prompt`");
  });

  it("returns the generated media URL", async () => {
    const server = await startFakeApiServer(() => ({
      headers: { Link: '<https://media.pollinations.ai/cat>; rel="enclosure"' },
      body: "binary",
    }));
    servers.push(server);
    const result = await executeTool(
      "generate_image",
      { prompt: "cat", model: "flux", width: 512, seed: 7, transparent: true },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("https://media.pollinations.ai/cat");
    expect(server.requests[0]!.url).toContain("model=flux");
    expect(server.requests[0]!.url).toContain("width=512");
    expect(server.requests[0]!.url).toContain("seed=7");
    expect(server.requests[0]!.url).toContain("transparent=true");
  });

  it("reports an async job id", async () => {
    const server = await startFakeApiServer((request) => {
      if (request.url.startsWith("/image/")) {
        return { status: 202, json: { id: "job-tool", retry_after: "0.001" } };
      }
      return { json: { status: "succeeded", result_url: "https://media.pollinations.ai/async" } };
    });
    servers.push(server);
    const result = await executeTool(
      "generate_image",
      { prompt: "cat" },
      await context({ apiBaseUrl: server.baseUrl }),
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("Job: job-tool");
  });

  it("reports a provider failure", async () => {
    const server = await startFakeApiServer(() => ({
      status: 402,
      json: { error: { code: "INSUFFICIENT_BALANCE", message: "top up" } },
    }));
    servers.push(server);
    const result = await executeTool(
      "generate_image",
      { prompt: "cat" },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("INSUFFICIENT_BALANCE");
  });
});
