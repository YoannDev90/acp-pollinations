import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_MEDIA_BASE_URL,
  MediaError,
  createEmbeddings,
  editImage,
  enclosureUrl,
  generateMedia,
  transcribeAudio,
  uploadMedia,
} from "../src/media.js";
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

const noSleep = async (): Promise<void> => {};

describe("generateMedia", () => {
  it("returns the enclosure URL from a cached response", async () => {
    const server = await fakeServer(() => ({
      headers: {
        Link: '<https://media.pollinations.ai/cat>; rel="enclosure"',
      },
      body: "binary",
    }));

    const result = await generateMedia({
      kind: "image",
      prompt: "a cat / space",
      model: "flux",
      baseUrl: `${server.baseUrl}/`,
      apiKey: "sk_test",
      query: { width: 512, height: undefined, transparent: true },
    });

    expect(result).toEqual({
      url: "https://media.pollinations.ai/cat",
      jobId: null,
      cached: true,
    });
    const request = server.requests[0]!;
    expect(request.url).toContain("/image/a%20cat%20%2F%20space?model=flux&width=512&transparent=true");
    expect(request.headers.authorization).toBe("Bearer sk_test");
    expect(request.headers.prefer).toBe("respond-async");
  });

  it("reads a JSON media URL when no Link header is present", async () => {
    const server = await fakeServer(() => ({
      json: { data: [{ url: "https://media.pollinations.ai/json" }] },
    }));
    await expect(
      generateMedia({
        kind: "video",
        prompt: "clip",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).resolves.toMatchObject({ url: "https://media.pollinations.ai/json", jobId: null });
  });

  it("accepts a top-level JSON URL", async () => {
    const server = await fakeServer(() => ({ json: { url: "https://media.pollinations.ai/top" } }));
    await expect(
      generateMedia({
        kind: "audio",
        prompt: "hello",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).resolves.toMatchObject({ url: "https://media.pollinations.ai/top" });
  });

  it("polls an async job until it succeeds", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) {
        return { status: 202, json: { id: "job-1", retry_after: "1" } };
      }
      if (request.url === "/v1/jobs/job-1") {
        const first = server.requests.filter((entry) => entry.url === "/v1/jobs/job-1").length === 1;
        return first
          ? { json: { status: "pending", retry_after: 0 } }
          : { json: { status: "succeeded", result_url: "https://media.pollinations.ai/job" } };
      }
      return { status: 404 };
    });
    const delays: number[] = [];

    const result = await generateMedia({
      kind: "image",
      prompt: "cat",
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      fetchImpl: fetch,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result).toEqual({
      url: "https://media.pollinations.ai/job",
      jobId: "job-1",
      cached: false,
    });
    expect(delays).toEqual([1_000, 1]);
  });

  it("downloads a completed job when the status has no result URL", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/video/")) return { status: 202, json: { job_id: "job-2" } };
      if (request.url === "/v1/jobs/job-2") return { json: { status: "succeeded" } };
      if (request.url === "/v1/jobs/job-2/result") {
        return { headers: { Link: '<https://media.pollinations.ai/downloaded>; rel="enclosure"' } };
      }
      return { status: 404 };
    });

    await expect(
      generateMedia({
        kind: "video",
        prompt: "clip",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).resolves.toMatchObject({ url: "https://media.pollinations.ai/downloaded", jobId: "job-2" });
  });

  it("uses the final response URL when the result endpoint redirects", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/3d/")) return { status: 202, json: { id: "job-3" } };
      if (request.url === "/v1/jobs/job-3") return { json: { status: "succeeded" } };
      if (request.url === "/v1/jobs/job-3/result") return { body: "model" };
      return { status: 404 };
    });

    await expect(
      generateMedia({
        kind: "3d",
        prompt: "cube",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow("without a public result URL");
  });

  it("reports a failed job", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) return { status: 202, json: { id: "job-4" } };
      return {
        json: { status: "failed", error: { code: "content_blocked", message: "blocked" } },
      };
    });

    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/content_blocked.*blocked/);
  });

  it("reports a job without an id", async () => {
    const server = await fakeServer(() => ({ status: 202, json: { status: "queued" } }));
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow("without an id");
  });

  it("stops polling when the deadline is already past", async () => {
    const server = await fakeServer(() => ({ status: 202, json: { id: "job-5" } }));
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        timeoutMs: 0,
      }),
    ).rejects.toThrow("did not finish in time");
  });

  it("stops polling when the caller aborts", async () => {
    const server = await fakeServer(() => ({ status: 202, json: { id: "job-6" } }));
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        signal: controller.signal,
      }),
    ).rejects.toThrow("Could not reach");
  });

  it("shapes an HTTP error with its code and message", async () => {
    const server = await fakeServer(() => ({
      status: 402,
      json: { error: { code: "INSUFFICIENT_BALANCE", message: "top up" } },
    }));
    const error = await generateMedia({
      kind: "image",
      prompt: "cat",
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      fetchImpl: fetch,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(MediaError);
    expect((error as MediaError).status).toBe(402);
    expect((error as MediaError).message).toContain("INSUFFICIENT_BALANCE");
    expect((error as MediaError).message).toContain("top up");
  });

  it("shapes a string error body", async () => {
    const server = await fakeServer(() => ({ status: 500, json: { error: "upstream down" } }));
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("upstream down");
  });


  it("waits with the real timer when no sleep is injected", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) return { status: 202, json: { id: "job-9", retry_after: "0.001" } };
      return { json: { status: "succeeded", result_url: "https://media.pollinations.ai/timer" } };
    });
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
      }),
    ).resolves.toMatchObject({ url: "https://media.pollinations.ai/timer" });
  });

  it("cancels after the async job was accepted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: "https://example.invalid",
        apiKey: "sk_test",
        signal: controller.signal,
        fetchImpl: async () => new Response(JSON.stringify({ id: "job-10" }), { status: 202 }),
      }),
    ).rejects.toThrow("cancelled");
  });

  it("uses a generic failure message when the job reports none", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) return { status: 202, json: { id: "job-11" } };
      return { json: { status: "failed" } };
    });
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/media request failed \(200\)/);
  });

  it("downloads with the default fetch and follows a redirect", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/video/")) return { status: 202, json: { id: "job-12", retry_after: "0.001" } };
      if (request.url === "/v1/jobs/job-12") return { json: { status: "succeeded" } };
      if (request.url === "/v1/jobs/job-12/result") {
        return { status: 302, headers: { Location: "/media/file" } };
      }
      if (request.url === "/media/file") return { body: "video" };
      return { status: 404 };
    });
    await expect(
      generateMedia({
        kind: "video",
        prompt: "clip",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
      }),
    ).resolves.toMatchObject({ url: `${server.baseUrl}/media/file` });
  });

  it("omits a missing detail from an HTTP error", async () => {
    const server = await fakeServer(() => ({ status: 500, json: {} }));
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow(/media request failed \(500\)\.$/);
  });

  it("reports an unreachable API", async () => {
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: "http://127.0.0.1:1",
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("Could not reach");
  });

  it("rejects a successful response without a media URL", async () => {
    const server = await fakeServer(() => ({ body: "binary" }));
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("no stored-file URL");
  });

  it("rejects an invalid job status", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) return { status: 202, json: { id: "job-7" } };
      return { body: "not json" };
    });
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow("invalid status");
  });

  it("reports a failed job-status request", async () => {
    const server = await fakeServer((request) => {
      if (request.url.startsWith("/image/")) return { status: 202, json: { id: "job-8" } };
      return { status: 500, json: { error: { code: "UPSTREAM", message: "down" } } };
    });
    await expect(
      generateMedia({
        kind: "image",
        prompt: "cat",
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        fetchImpl: fetch,
        sleep: noSleep,
      }),
    ).rejects.toThrow(/UPSTREAM.*down/);
  });
});

describe("enclosureUrl", () => {
  it("ignores a missing or unrelated Link header", () => {
    expect(enclosureUrl(new Response(""))).toBeNull();
    expect(
      enclosureUrl(new Response("", { headers: { Link: "<https://x>; rel=next" } })),
    ).toBeNull();
  });
});

describe("editImage", () => {
  it("posts one source image and returns the stored URL", async () => {
    const server = await fakeServer(() => ({
      json: { data: [{ url: "https://media.pollinations.ai/edited" }] },
    }));
    await expect(
      editImage({
        baseUrl: `${server.baseUrl}/`,
        apiKey: "sk_test",
        prompt: "add a hat",
        image: "https://example.test/cat.png",
        model: "openai/gpt-image-1-mini",
        size: "1024x1024",
        quality: "high",
        outputFormat: "webp",
        seed: 7,
        background: "transparent",
        pace: () => Promise.resolve(),
      }),
    ).resolves.toBe("https://media.pollinations.ai/edited");

    expect(server.requests[0]!.method).toBe("POST");
    expect(server.requests[0]!.url).toBe("/v1/images/edits");
    expect(server.requests[0]!.headers.authorization).toBe("Bearer sk_test");
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({
      prompt: "add a hat",
      image: "https://example.test/cat.png",
      response_format: "url",
      model: "openai/gpt-image-1-mini",
      size: "1024x1024",
      quality: "high",
      output_format: "webp",
      seed: 7,
      background: "transparent",
    });
  });

  it("wraps several source images in the OpenAI shape", async () => {
    const server = await fakeServer(() => ({
      json: { url: "https://media.pollinations.ai/edited" },
    }));
    await editImage({
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      prompt: "blend",
      image: ["https://example.test/a.png", "data:image/png;base64,AA=="],
      fetchImpl: fetch,
    });
    expect(JSON.parse(server.requests[0]!.body.toString()).image).toEqual([
      { image_url: "https://example.test/a.png" },
      { image_url: "data:image/png;base64,AA==" },
    ]);
  });

  it("rejects a response without a URL", async () => {
    const server = await fakeServer(() => ({ json: { data: [] } }));
    await expect(
      editImage({
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        prompt: "edit",
        image: "https://example.test/cat.png",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("no stored-file URL");
  });
});

describe("transcribeAudio", () => {
  it("uploads a multipart file and returns the transcript", async () => {
    const server = await fakeServer(() => ({ json: { text: "bonjour" } }));
    const payload = await transcribeAudio({
      baseUrl: `${server.baseUrl}/`,
      apiKey: "sk_test",
      data: new Uint8Array([1, 2, 3]),
      mimeType: "audio/wav",
      filename: "clip.wav",
      model: "whisper",
      language: "fr",
      prompt: "names",
      format: "text",
      fetchImpl: fetch,
    });
    expect(payload).toEqual({ text: "bonjour" });
    const request = server.requests[0]!;
    expect(request.url).toBe("/v1/audio/transcriptions");
    expect(request.headers.authorization).toBe("Bearer sk_test");
    expect(request.headers["content-type"]).toContain("multipart/form-data");
    expect(request.body.toString()).toContain("whisper");
    expect(request.body.toString()).toContain("clip.wav");
  });

  it("uses the default fetch and surfaces provider errors", async () => {
    const server = await fakeServer(() => ({
      status: 400,
      json: { error: { code: "BAD_REQUEST", message: "bad audio" } },
    }));
    await expect(
      transcribeAudio({
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        data: new Uint8Array(),
        mimeType: "audio/mpeg",
        filename: "clip.mp3",
      }),
    ).rejects.toThrow("bad audio");
  });
});

describe("createEmbeddings", () => {
  it("posts the model, dimensions and input", async () => {
    const server = await fakeServer(() => ({
      json: { data: [{ embedding: [0.1, 0.2] }], model: "embed" },
    }));
    await expect(
      createEmbeddings({
        baseUrl: server.baseUrl,
        apiKey: "sk_test",
        input: ["a", "b"],
        model: "embed",
        dimensions: 2,
        fetchImpl: fetch,
      }),
    ).resolves.toMatchObject({ model: "embed" });
    const body = JSON.parse(server.requests[0]!.body.toString()) as Record<string, unknown>;
    expect(body).toEqual({ input: ["a", "b"], model: "embed", dimensions: 2 });
    expect(server.requests[0]!.headers["content-type"]).toBe("application/json");
  });

  it("rejects an invalid JSON response", async () => {
    const server = await fakeServer(() => ({ body: "not json" }));
    await expect(
      createEmbeddings({ baseUrl: server.baseUrl, apiKey: "sk_test", input: "a", fetchImpl: fetch }),
    ).rejects.toThrow("invalid JSON");
  });
});

describe("uploadMedia", () => {
  it("uploads with every optional field", async () => {
    const server = await fakeServer(() => ({
      json: { id: "acct/cat", url: "https://media.pollinations.ai/acct/cat" },
    }));
    await expect(
      uploadMedia({
        baseUrl: `${server.baseUrl}/`,
        apiKey: "sk_test",
        data: new Uint8Array([9]),
        mimeType: "image/png",
        filename: "cat.png",
        id: "cat",
        tags: "pets",
        safe: "privacy",
        fetchImpl: fetch,
      }),
    ).resolves.toEqual({ id: "acct/cat", url: "https://media.pollinations.ai/acct/cat" });
    const body = server.requests[0]!.body.toString();
    expect(body).toContain('name="id"');
    expect(body).toContain("privacy");
    expect(body).toContain("pets");
  });

  it("requires both an id and a URL", async () => {
    const onlyId = await fakeServer(() => ({ json: { id: "x" } }));
    await expect(
      uploadMedia({
        baseUrl: onlyId.baseUrl,
        apiKey: "sk_test",
        data: new Uint8Array(),
        mimeType: "text/plain",
        filename: "a.txt",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("no id or URL");

    const onlyUrl = await fakeServer(() => ({ json: { url: "https://media.pollinations.ai/x" } }));
    await expect(
      uploadMedia({
        baseUrl: onlyUrl.baseUrl,
        apiKey: "sk_test",
        data: new Uint8Array(),
        mimeType: "text/plain",
        filename: "a.txt",
        fetchImpl: fetch,
      }),
    ).rejects.toThrow("no id or URL");
  });

  it("reports an unreachable upload host", async () => {
    await expect(
      uploadMedia({
        baseUrl: "http://127.0.0.1:1",
        apiKey: "sk_test",
        data: new Uint8Array(),
        mimeType: "text/plain",
        filename: "a.txt",
      }),
    ).rejects.toThrow("Could not reach");
  });

  it("publishes the default upload host", () => {
    expect(DEFAULT_MEDIA_BASE_URL).toBe("https://media.pollinations.ai");
  });
});

  it("paces the generation request", async () => {
    const server = await fakeServer(() => ({
      headers: { Link: '<https://media.pollinations.ai/cat>; rel="enclosure"' },
      body: "binary",
    }));
    let paced = 0;
    await generateMedia({
      kind: "image",
      prompt: "a cat",
      baseUrl: server.baseUrl,
      apiKey: "sk_test",
      pace: () => {
        paced += 1;
        return Promise.resolve();
      },
    });
    expect(paced).toBe(1);
  });

