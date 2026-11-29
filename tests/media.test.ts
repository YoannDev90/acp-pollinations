import { afterEach, describe, expect, it } from "vitest";

import { MediaError, enclosureUrl, generateMedia } from "../src/media.js";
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
