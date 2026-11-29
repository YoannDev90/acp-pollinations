import { afterEach, describe, expect, it } from "vitest";

import {
  fetchMediaCatalog,
  formatMediaCatalog,
  parseMediaCategory,
} from "../src/media-catalog.js";
import type { MediaCatalogReport, MediaModel } from "../src/media-catalog.js";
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

function model(id: string): MediaModel {
  return {
    id,
    title: id,
    publisher: null,
    aliases: [],
    community: false,
    paidOnly: false,
    health: null,
    successRate: null,
    requests: 0,
    description: null,
  };
}

describe("media catalog", () => {
  it("parses, sorts, and formats a catalogue", async () => {
    const payload = [
      {
        name: "official-b",
        title: "Official B",
        publisher: "Publisher",
        aliases: ["b", 3],
        community: false,
        paid_only: false,
        health: { status: "healthy", success_rate: 99.94, requests: "10" },
        description: "first",
      },
      {
        name: "official-a",
        title: "Official A",
        community: false,
        paid_only: true,
      },
      {
        name: "id-only",
        title: "   ",
        publisher: "  ",
        community: false,
        health: null,
        aliases: "not-a-list",
      },
      {
        name: "bad-numbers",
        title: "Bad numbers",
        community: false,
        health: { status: "", success_rate: "", requests: "many" },
      },
      {
        name: "community-b",
        title: "Community B",
        community: true,
        health: { success_rate: 80, requests: 5 },
      },
      {
        name: "community-a",
        title: "Community A",
        community: true,
        health: { status: "degraded" },
      },
      { name: "" },
      "junk",
      null,
    ];
    const server = await serverWith(JSON.stringify(payload));

    const report = await fetchMediaCatalog("image", {
      baseUrl: `${server.baseUrl}/`,
      apiKey: "sk_test",
      fetchImpl: fetch,
    });

    expect(report.errors).toEqual([]);
    expect(report.models.map((entry) => entry.id)).toEqual([
      "official-b",
      "bad-numbers",
      "id-only",
      "official-a",
      "community-b",
      "community-a",
    ]);
    expect(server.requests[0]!.url).toBe("/image/models");
    expect(server.requests[0]!.headers.authorization).toBe("Bearer sk_test");
    expect(formatMediaCatalog(report)).toBe(
      "Image models (6):\n" +
        "- Official B (official-b) · Publisher · official · healthy 99.9% · 10 req\n" +
        "- Bad numbers (bad-numbers) · official\n" +
        "- id-only · official\n" +
        "- Official A (official-a) · official · paid\n" +
        "- Community B (community-b) · community · 80.0% · 5 req\n" +
        "- Community A (community-a) · community · degraded",
    );
  });

  it("accepts the embeddings spelling without a key", async () => {
    const server = await serverWith('[{"name":"embed-a"}]');
    const report = await fetchMediaCatalog("embedding", {
      baseUrl: server.baseUrl,
      fetchImpl: fetch,
    });
    expect(server.requests[0]!.url).toBe("/embeddings/models");
    expect(server.requests[0]!.headers.authorization).toBeUndefined();
    expect(report.models[0]).toMatchObject({ id: "embed-a", title: "embed-a" });
  });

  it("reports network, JSON, HTTP, and shape failures", async () => {
    const network = await fetchMediaCatalog("image", {
      baseUrl: "http://127.0.0.1:1",
    });
    expect(network.errors[0]).toContain("Could not reach the image model catalogue");

    const invalid = await serverWith("not-json");
    expect((await fetchMediaCatalog("image", { baseUrl: invalid.baseUrl, fetchImpl: fetch })).errors[0]).toContain(
      "invalid JSON",
    );

    const errorObject = await serverWith('{"error":{"message":"forbidden"}}', 403);
    expect(
      (await fetchMediaCatalog("image", { baseUrl: errorObject.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model catalogue request failed (403): forbidden");

    const bodyMessage = await serverWith('{"message":"upstream"}', 500);
    expect(
      (await fetchMediaCatalog("video", { baseUrl: bodyMessage.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model catalogue request failed (500): upstream");

    const stringError = await serverWith('{"error":"down"}', 500);
    expect(
      (await fetchMediaCatalog("audio", { baseUrl: stringError.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model catalogue request failed (500): down");

    const noMessage = await serverWith("{}", 500);
    expect(
      (await fetchMediaCatalog("3d", { baseUrl: noMessage.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model catalogue request failed (500).");

    const notList = await serverWith('{"models":[]}');
    expect(
      (await fetchMediaCatalog("image", { baseUrl: notList.baseUrl, fetchImpl: fetch })).errors[0],
    ).toBe("The model catalogue did not return a list.");
  });

  it("formats empty, truncated, and noted catalogues", () => {
    const empty: MediaCatalogReport = {
      category: "image",
      models: [],
      errors: ["catalogue unavailable"],
    };
    expect(formatMediaCatalog(empty)).toBe(
      "No image models are available.\nNote: catalogue unavailable",
    );

    const many: MediaCatalogReport = {
      category: "audio",
      models: Array.from({ length: 26 }, (_, index) => model(`m${index}`)),
      errors: ["partial result"],
    };
    const text = formatMediaCatalog(many);
    expect(text).toContain("Audio models (26):");
    expect(text).toContain("… and 1 more");
    expect(text).toContain("Note: partial result");
  });

  it("normalises media category aliases", () => {
    expect(parseMediaCategory(" Images ")).toBe("image");
    expect(parseMediaCategory("img")).toBe("image");
    expect(parseMediaCategory("videos")).toBe("video");
    expect(parseMediaCategory("audio")).toBe("audio");
    expect(parseMediaCategory("3D")).toBe("3d");
    expect(parseMediaCategory("embeddings")).toBe("embedding");
    expect(parseMediaCategory("text")).toBeNull();
  });
});
