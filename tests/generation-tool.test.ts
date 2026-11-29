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

describe("media generation tools", () => {
  const cases: Array<{
    name: "generate_video" | "generate_audio" | "generate_3d";
    input: Record<string, unknown>;
    path: string;
    field: string;
    query: string[];
  }> = [
    {
      name: "generate_video",
      input: { prompt: "a river", model: "veo", duration: 4, aspectRatio: "16:9", image: "https://example.com/a.png", seed: 3 },
      path: "/video/",
      field: "prompt",
      query: ["model=veo", "duration=4", "aspectRatio=16%3A9", "image=https%3A%2F%2Fexample.com%2Fa.png", "seed=3"],
    },
    {
      name: "generate_audio",
      input: { text: "hello", voice: "nova", response_format: "mp3", seconds: 2, instrumental: "true" },
      path: "/audio/",
      field: "text",
      query: ["voice=nova", "response_format=mp3", "seconds=2", "instrumental=true"],
    },
    {
      name: "generate_3d",
      input: { prompt: "a cube", model: "trellis", resolution: "high", image: "https://example.com/a.png", seed: 9 },
      path: "/3d/",
      field: "prompt",
      query: ["model=trellis", "resolution=high", "image=https%3A%2F%2Fexample.com%2Fa.png", "seed=9"],
    },
  ];

  for (const entry of cases) {
    it(`${entry.name} generates through its own route`, async () => {
      const server = await startFakeApiServer(() => ({
        headers: { Link: `<https://media.pollinations.ai/${entry.name}>; rel="enclosure"` },
      }));
      servers.push(server);
      const result = await executeTool(
        entry.name,
        entry.input,
        await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
      );
      expect(result.isError).toBeFalsy();
      expect(result.output).toContain(`https://media.pollinations.ai/${entry.name}`);
      expect(server.requests[0]!.url).toContain(entry.path);
      for (const fragment of entry.query) expect(server.requests[0]!.url).toContain(fragment);
      expect(TOOL_DEFINITIONS[entry.name].mutating).toBe(true);
    });

    it(`${entry.name} requires ${entry.field}`, async () => {
      const result = await executeTool(entry.name, { [entry.field]: " " }, await context());
      expect(result.isError).toBe(true);
      expect(result.output).toContain(`non-empty \`${entry.field}\``);
    });
  }

  it("titles the media tools from their input", () => {
    expect(TOOL_DEFINITIONS.generate_video.title({ prompt: "clip" })).toBe("Generate video clip");
    expect(TOOL_DEFINITIONS.generate_audio.title({ text: "hello" })).toBe("Generate audio hello");
    expect(TOOL_DEFINITIONS.generate_3d.title({ prompt: "cube" })).toBe("Generate 3D cube");
  });
});
