import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentContext } from "@agentclientprotocol/sdk";

import { TOOL_DEFINITIONS, executeTool } from "../src/tools/index.js";
import { generationContext, mediaBase } from "../src/tools/generation.js";
import type { ToolContext } from "../src/tools/index.js";
import { startFakeApiServer } from "./helpers/fake-api-server.js";
import type { FakeApiServer } from "./helpers/fake-api-server.js";
import { createTmpDir } from "./helpers/tmp.js";

const servers: FakeApiServer[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function workspace(): Promise<{ path: string; ctx: ToolContext }> {
  const tmp = await createTmpDir("acp-generation");
  cleanups.push(tmp.cleanup);
  return { path: tmp.path, ctx: await context({ cwd: tmp.path, roots: [tmp.path] }) };
}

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
    let paced = 0;
    const result = await executeTool(
      "generate_image",
      { prompt: "cat", model: "flux", width: 512, seed: 7, transparent: true },
      await context({
        apiBaseUrl: server.baseUrl,
        fetchImpl: fetch,
        pace: () => {
          paced += 1;
          return Promise.resolve();
        },
      }),
    );
    expect(paced).toBe(1);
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

describe("edit_image", () => {
  it("advertises a permission-gated tool", () => {
    const definition = TOOL_DEFINITIONS.edit_image;
    expect(definition.mutating).toBe(true);
    expect(definition.title({ prompt: "add a hat" })).toBe("Edit image add a hat");
  });

  it("requires a key", async () => {
    const result = await executeTool(
      "edit_image",
      { prompt: "edit", image: "https://x.test/a.png" },
      await context({ apiKey: undefined }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("No Pollinations API key");
  });

  it("requires a prompt and a source image", async () => {
    const noPrompt = await executeTool("edit_image", { image: "https://x.test/a.png" }, await context());
    expect(noPrompt.isError).toBe(true);
    expect(noPrompt.output).toContain("non-empty `prompt`");

    const noImage = await executeTool("edit_image", { prompt: "edit" }, await context());
    expect(noImage.isError).toBe(true);
    expect(noImage.output).toContain("requires `image`");
  });

  it("edits one image with the endpoint defaults", async () => {
    const server = await startFakeApiServer(() => ({
      json: { url: "https://media.pollinations.ai/edited" },
    }));
    servers.push(server);
    const result = await executeTool(
      "edit_image",
      { prompt: "add a hat", image: " https://example.test/cat.png " },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({
      prompt: "add a hat",
      image: "https://example.test/cat.png",
      response_format: "url",
    });
  });

  it("edits several images and returns the stored URL", async () => {
    const server = await startFakeApiServer(() => ({
      json: { data: [{ url: "https://media.pollinations.ai/edited" }] },
    }));
    servers.push(server);
    let paced = 0;
    const result = await executeTool(
      "edit_image",
      {
        prompt: "blend them",
        image: ["https://example.test/a.png", "https://example.test/b.png"],
        model: "openai/gpt-image-1-mini",
        size: "1024x1024",
        quality: "high",
        output_format: "png",
        seed: 9,
        background: "opaque",
      },
      await context({
        apiBaseUrl: server.baseUrl,
        fetchImpl: fetch,
        pace: () => {
          paced += 1;
          return Promise.resolve();
        },
      }),
    );

    expect(paced).toBe(1);
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("https://media.pollinations.ai/edited");
    expect(server.requests[0]!.url).toBe("/v1/images/edits");
    expect(JSON.parse(server.requests[0]!.body.toString())).toMatchObject({
      prompt: "blend them",
      image: [
        { image_url: "https://example.test/a.png" },
        { image_url: "https://example.test/b.png" },
      ],
      model: "openai/gpt-image-1-mini",
      size: "1024x1024",
      quality: "high",
      output_format: "png",
      seed: 9,
      background: "opaque",
    });
  });
});

describe("list_media_models", () => {
  it("lists a media catalogue without a key", async () => {
    const server = await startFakeApiServer(() => ({
      json: [
        { name: "model-a", title: "Model A", publisher: "Pub", health: { status: "healthy" } },
      ],
    }));
    servers.push(server);
    const result = await executeTool(
      "list_media_models",
      { category: "images" },
      await context({ apiKey: undefined, apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.isError).toBeUndefined();
    expect(result.output).toContain("Image models (1):");
    expect(result.output).toContain("Model A (model-a)");
    expect(server.requests[0]!.url).toBe("/image/models");
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
    expect(TOOL_DEFINITIONS.list_media_models.title({ category: "image" })).toBe("List image models");
  });

  it("requires a known category", async () => {
    for (const category of ["text", 42]) {
      const result = await executeTool(
        "list_media_models",
        { category },
        await context(),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain("requires `category`");
    }
  });

  it("defaults to the public API host", async () => {
    let requested = "";
    const fetchImpl = (async (input: string | URL) => {
      requested = String(input);
      return new Response("[]", { status: 200 });
    }) as typeof fetch;
    const result = await executeTool(
      "list_media_models",
      { category: "image" },
      await context({ apiBaseUrl: undefined, fetchImpl }),
    );
    expect(result.isError).toBeUndefined();
    expect(requested).toBe("https://gen.pollinations.ai/image/models");
    expect(result.output).toBe("No image models are available.");
  });

  it("surfaces a catalogue failure", async () => {
    const server = await startFakeApiServer(() => ({
      status: 500,
      json: { error: { message: "down" } },
    }));
    servers.push(server);
    const result = await executeTool(
      "list_media_models",
      { category: "video" },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Note: The model catalogue request failed (500): down");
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

describe("native API tool guards", () => {
  it("requires a key before any native media request", async () => {
    for (const [name, input] of [
      ["transcribe_audio", { path: "a.wav" }],
      ["create_embeddings", { input: "a" }],
      ["upload_media", { path: "a.png" }],
    ] as const) {
      const result = await executeTool(name, input, await context({ apiKey: undefined }));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("No Pollinations API key");
    }
  });
});

describe("transcribe_audio", () => {
  it("transcribes a workspace file", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "clip.wav"), Buffer.from([1, 2, 3]));
    const server = await startFakeApiServer(() => ({ json: { text: "bonjour" } }));
    servers.push(server);
    const result = await executeTool(
      "transcribe_audio",
      { path: "clip.wav", model: "whisper", language: "fr", prompt: "names", format: "text" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toBe("bonjour");
    expect(server.requests[0]!.body.toString()).toContain("clip.wav");
  });

  it("returns the JSON payload when the provider has no plain text", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "clip.mp3"), Buffer.from([1]));
    const server = await startFakeApiServer(() => ({ json: { segments: [] } }));
    servers.push(server);
    const result = await executeTool(
      "transcribe_audio",
      { path: "clip.mp3" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("segments");
  });
});

describe("create_embeddings", () => {
  it("returns a compact JSON response", async () => {
    const server = await startFakeApiServer(() => ({ json: { data: [{ embedding: [1, 2] }] } }));
    servers.push(server);
    const result = await executeTool(
      "create_embeddings",
      { input: "hello", model: "embed", dimensions: 2 },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.output).toContain("embedding");
    const body = JSON.parse(server.requests[0]!.body.toString()) as Record<string, unknown>;
    expect(body).toEqual({ input: "hello", model: "embed", dimensions: 2 });
  });

  it("writes a requested file", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ json: { data: [] } }));
    servers.push(server);
    const result = await executeTool(
      "create_embeddings",
      { input: ["a", "b"], path: "vectors.json" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("vectors.json");
    expect(JSON.parse(await (await import("node:fs/promises")).readFile(join(space.path, "vectors.json"), "utf8"))).toEqual({ data: [] });
  });

  it("rejects invalid input shapes", async () => {
    for (const input of ["", [], [1]]) {
      const result = await executeTool("create_embeddings", { input }, await context());
      expect(result.isError).toBe(true);
      expect(result.output).toContain("array of strings");
    }
  });

  it("truncates a very large response", async () => {
    const server = await startFakeApiServer(() => ({ json: { big: "x".repeat(30_000) } }));
    servers.push(server);
    const result = await executeTool(
      "create_embeddings",
      { input: "hello" },
      await context({ apiBaseUrl: server.baseUrl, fetchImpl: fetch }),
    );
    expect(result.output).toContain("output truncated");
    expect(result.output.length).toBeLessThan(20_100);
  });
});

describe("upload_media", () => {
  it("uploads a workspace file", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "cat.png"), Buffer.from([1]));
    const server = await startFakeApiServer(() => ({
      json: { id: "acct/cat", url: "https://media.pollinations.ai/acct/cat" },
    }));
    servers.push(server);
    const result = await executeTool(
      "upload_media",
      { path: "cat.png", id: "cat", tags: "pets", privacy: true },
      { ...space.ctx, mediaBaseUrl: server.baseUrl, apiBaseUrl: "https://gen.pollinations.ai", fetchImpl: fetch },
    );
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("https://media.pollinations.ai/acct/cat");
    expect(server.requests[0]!.url).toBe("/upload");
    const body = server.requests[0]!.body.toString();
    expect(body).toContain("privacy");
    expect(body).toContain("pets");
  });

  it("uses the public upload host by default", () => {
    expect(mediaBase({} as ToolContext)).toBe("https://media.pollinations.ai");
  });

  it("sends an unknown file type as a binary upload", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "asset.bin"), Buffer.from([1]));
    const server = await startFakeApiServer(() => ({ json: { id: "x", url: "https://media/x" } }));
    servers.push(server);
    const result = await executeTool(
      "upload_media",
      { path: "asset.bin" },
      { ...space.ctx, mediaBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.isError).toBeFalsy();
  });
});
