import { afterEach, describe, expect, it } from "vitest";

import { fetchModelStatus, formatModelStatus } from "../src/model-status.js";
import type { ModelStatus, ModelStatusReport } from "../src/model-status.js";
import { startFakeApiServer } from "./helpers/fake-api-server.js";
import type { FakeApiServer } from "./helpers/fake-api-server.js";

const servers: FakeApiServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serverWith(body: string, status = 200): Promise<FakeApiServer> {
  const server = await startFakeApiServer(() => ({
    status,
    headers: { "content-type": "application/json" },
    body,
  }));
  servers.push(server);
  return server;
}

function entry(overrides: Partial<ModelStatus> = {}): ModelStatus {
  return {
    model: "model-a",
    eventType: "generate.text",
    provider: "provider",
    requests: 1,
    successes: 1,
    errors: 0,
    successRate: 100,
    p95Ms: 10,
    lastRequest: "2026-01-01 00:00:00",
    ...overrides,
  };
}

describe("model status", () => {
  it("parses rollups, falls back to provider rows, and sorts by errors", async () => {
    const payload = {
      meta: [{ name: "model" }],
      data: [
        {
          model: "a",
          event_type: "generate.text",
          provider: "p1",
          is_rollup: 1,
          total_requests: 10,
          status_2xx: 8,
          errors_4xx: 1,
          errors_402: 1,
          errors_5xx: 0,
          latency_p95_ms: 120.4,
          last_request_at: "2026-01-01 00:00:00",
        },
        {
          model: "a",
          event_type: "generate.text",
          provider: "p2",
          is_rollup: 0,
          total_requests: 50,
          status_2xx: 50,
        },
        {
          model: "b",
          event_type: "generate.image",
          is_rollup: false,
          total_requests: 5,
          status_2xx: 5,
        },
        {
          model: "b",
          event_type: "generate.image",
          is_rollup: true,
          total_requests: 3,
          status_2xx: 0,
          errors_5xx: 3,
          latency_p95_ms: 10,
        },
        {
          model: "c",
          is_rollup: 0,
          latency_p95_ms: "bad",
        },
        {
          model: "d",
          event_type: "generate.text",
          is_rollup: true,
          total_requests: "10",
          status_2xx: "10",
          errors_4xx: "1",
          errors_402: "1",
          errors_5xx: "",
          latency_p95_ms: "50",
          last_request_at: "   ",
        },
        { model: "" },
        "junk",
        null,
      ],
    };
    const server = await serverWith(JSON.stringify(payload));

    const report = await fetchModelStatus({
      baseUrl: `${server.baseUrl}/`,
      apiKey: "sk_test",
      fetchImpl: fetch,
      minutes: 30,
    });

    expect(server.requests[0]!.url).toBe("/models/status?minutes=30");
    expect(server.requests[0]!.headers.authorization).toBe("Bearer sk_test");
    expect(report.errors).toEqual([]);
    expect(report.models.map((model) => [model.model, model.requests, model.errors])).toEqual([
      ["b", 3, 3],
      ["a", 10, 2],
      ["d", 10, 2],
      ["c", 0, 0],
    ]);
    expect(formatModelStatus(report)).toBe(
      "Model health (last 30 min, 4 models):\n" +
        "- b [generate.image] · 3 req · 0.0% ok · 3 err · p95 10 ms\n" +
        "- a [generate.text] · 10 req · 80.0% ok · 2 err · p95 120 ms\n" +
        "- d [generate.text] · 10 req · 100.0% ok · 2 err · p95 50 ms\n" +
        "- c · 0 req · no success data · 0 err",
    );
  });

  it("accepts no key and clamps the window", async () => {
    const server = await serverWith('{"data":[]}');
    const options = { baseUrl: server.baseUrl, fetchImpl: fetch };
    await fetchModelStatus(options);
    await fetchModelStatus({ ...options, minutes: Number.NaN });
    await fetchModelStatus({ ...options, minutes: 0 });
    await fetchModelStatus({ ...options, minutes: 20_000 });
    await fetchModelStatus({ ...options, minutes: 90.9 });
    expect(server.requests.map((request) => request.url)).toEqual([
      "/models/status?minutes=60",
      "/models/status?minutes=60",
      "/models/status?minutes=1",
      "/models/status?minutes=10080",
      "/models/status?minutes=90",
    ]);
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("reports network, JSON, HTTP, and shape failures", async () => {
    const network = await fetchModelStatus({ baseUrl: "http://127.0.0.1:1" });
    expect(network.errors[0]).toContain("Could not reach the model status endpoint");

    const invalid = await serverWith("not-json");
    expect((await fetchModelStatus({ baseUrl: invalid.baseUrl, fetchImpl: fetch })).errors[0]).toBe(
      "The model status endpoint returned an invalid JSON response.",
    );

    const errorObject = await serverWith('{"error":{"message":"forbidden"}}', 403);
    expect(
      (await fetchModelStatus({ baseUrl: errorObject.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model status request failed (403): forbidden");

    const bodyMessage = await serverWith('{"message":"upstream"}', 500);
    expect(
      (await fetchModelStatus({ baseUrl: bodyMessage.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model status request failed (500): upstream");

    const stringError = await serverWith('{"error":"down"}', 500);
    expect(
      (await fetchModelStatus({ baseUrl: stringError.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model status request failed (500): down");

    const noMessage = await serverWith("{}", 500);
    expect(
      (await fetchModelStatus({ baseUrl: noMessage.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model status request failed (500).");

    const noData = await serverWith('{"meta":[]}');
    expect(
      (await fetchModelStatus({ baseUrl: noData.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model status endpoint did not return a data list.");
  });

  it("formats empty, singular, and truncated reports", () => {
    const empty: ModelStatusReport = {
      minutes: 60,
      models: [],
      errors: ["status unavailable"],
    };
    expect(formatModelStatus(empty)).toBe(
      "Model health (last 60 min): no traffic reported.\nNote: status unavailable",
    );

    const singular = formatModelStatus({ minutes: 5, models: [entry()], errors: [] });
    expect(singular).toContain("1 model)");
    expect(singular).toContain("- model-a [generate.text] · 1 req · 100.0% ok · 0 err · p95 10 ms");

    const many: ModelStatusReport = {
      minutes: 15,
      models: Array.from({ length: 13 }, (_, index) =>
        entry({ model: `m${index}`, errors: 13 - index }),
      ),
      errors: [],
    };
    const text = formatModelStatus(many);
    expect(text).toContain("13 models");
    expect(text).toContain("… and 1 more");
  });
});
