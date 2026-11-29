import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentContext } from "@agentclientprotocol/sdk";

import { MAX_SITE_BYTES, MAX_SITE_FILES, collectSiteFiles } from "../src/tools/hosting.js";
import { TOOL_DEFINITIONS, executeTool } from "../src/tools/index.js";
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
  const tmp = await createTmpDir("acp-hosting");
  cleanups.push(tmp.cleanup);
  return {
    path: tmp.path,
    ctx: {
      sessionId: "sess_test",
      cwd: tmp.path,
      roots: [tmp.path],
      client: {} as AgentContext,
      clientCapabilities: null,
      signal: new AbortController().signal,
      approve: async () => true,
      apiKey: "sk_test",
      apiBaseUrl: "https://gen.pollinations.ai",
    },
  };
}

const site = {
  name: "demo",
  url: "https://demo.pollinations.app",
  createdAt: "2026-01-01",
  publishedAt: "2026-01-02",
  blocked: false,
};

describe("deploy_site", () => {
  it("publishes text and binary files while skipping secrets", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "index.html"), "<h1>Hello</h1>");
    await writeFile(join(space.path, "logo.png"), Buffer.from([1, 2]));
    await writeFile(join(space.path, ".env"), "SECRET=1");
    await writeFile(join(space.path, ".env.local"), "SECRET=2");
    await writeFile(join(space.path, "key.pem"), "key");
    await mkdir(join(space.path, "node_modules"));
    await writeFile(join(space.path, "node_modules", "x.js"), "module");
    await symlink(join(space.path, "index.html"), join(space.path, "linked.html"));
    const server = await startFakeApiServer(() => ({ json: site }));
    servers.push(server);

    let paced = 0;
    const result = await executeTool(
      "deploy_site",
      { name: "demo" },
      {
        ...space.ctx,
        apiBaseUrl: server.baseUrl,
        fetchImpl: fetch,
        pace: () => {
          paced += 1;
          return Promise.resolve();
        },
      },
    );
    expect(paced).toBe(1);
    expect(result.isError).toBeFalsy();
    expect(result.output).toContain("https://demo.pollinations.app");
    expect(result.output).toContain("Skipped 5");
    const body = JSON.parse(server.requests[0]!.body.toString()) as {
      files: Array<{ file: string; data: string; encoding?: string }>;
    };
    expect(body.files.find((file) => file.file === "index.html")?.data).toBe("<h1>Hello</h1>");
    expect(body.files.find((file) => file.file === "logo.png")).toMatchObject({
      data: Buffer.from([1, 2]).toString("base64"),
      encoding: "base64",
    });
    expect(body.files.map((file) => file.file)).not.toContain(".env");
  });

  it("publishes without a skip notice when nothing was skipped", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "index.txt"), "clean");
    const server = await startFakeApiServer(() => ({ json: site }));
    servers.push(server);
    const result = await executeTool(
      "deploy_site",
      { name: "demo" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toBe("Published demo: https://demo.pollinations.app");
  });

  it("rejects an invalid site name", async () => {
    const space = await workspace();
    for (const name of ["", "Bad", "-bad", "bad-"]) {
      const result = await executeTool("deploy_site", { name }, space.ctx);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("lowercase DNS label");
    }
  });

  it("rejects an empty or secret-only directory", async () => {
    const space = await workspace();
    await writeFile(join(space.path, ".env"), "SECRET=1");
    const result = await executeTool("deploy_site", { name: "demo", directory: "." }, space.ctx);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("No deployable files");
  });

  it("enforces the inline size limit", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "big.bin"), Buffer.alloc(MAX_SITE_BYTES + 1));
    const result = await executeTool("deploy_site", { name: "demo" }, space.ctx);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("5 MiB");
  });

  it("enforces the file-count limit", async () => {
    const space = await workspace();
    for (let index = 0; index <= MAX_SITE_FILES; index += 1) {
      await writeFile(join(space.path, `f${index}.txt`), "x");
    }
    const result = await executeTool("deploy_site", { name: "demo" }, space.ctx);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("more than 1000 files");
  });

  it("collects an empty directory", async () => {
    const space = await workspace();
    await expect(collectSiteFiles(space.path)).resolves.toEqual({ files: [], skipped: 0 });
  });

  it("requires a key", async () => {
    const space = await workspace();
    const result = await executeTool(
      "deploy_site",
      { name: "demo" },
      { ...space.ctx, apiKey: undefined },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("No Pollinations API key");
  });

  it("surfaces a publish failure", async () => {
    const space = await workspace();
    await writeFile(join(space.path, "index.html"), "hi");
    const server = await startFakeApiServer(() => ({ status: 409, json: { error: "taken" } }));
    servers.push(server);
    const result = await executeTool(
      "deploy_site",
      { name: "demo" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("taken");
  });
});

describe("list_sites", () => {
  it("explains an empty account", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ json: { data: [], limits: null } }));
    servers.push(server);
    const result = await executeTool(
      "list_sites",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("No sites");
  });

  it("prints sites, blocked state and limits", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({
      json: {
        data: [site, { ...site, name: "blocked", blocked: true }],
        limits: { sites: 5 },
      },
    }));
    servers.push(server);
    const result = await executeTool(
      "list_sites",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("demo: https://demo.pollinations.app");
    expect(result.output).toContain("(blocked)");
    expect(result.output).toContain("Limits:");
  });

  it("prints sites without limits", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ json: { data: [site], limits: null } }));
    servers.push(server);
    const result = await executeTool(
      "list_sites",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).not.toContain("Limits:");
  });

  it("has a title and requires a key", async () => {
    const space = await workspace();
    expect(TOOL_DEFINITIONS.list_sites.title({})).toBe("List published sites");
    const result = await executeTool("list_sites", {}, { ...space.ctx, apiKey: undefined });
    expect(result.isError).toBe(true);
  });
});

describe("delete_site", () => {
  it("requires a name", async () => {
    const space = await workspace();
    const result = await executeTool("delete_site", {}, space.ctx);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("requires `name`");
  });

  it("deletes the site", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ json: { name: "demo" } }));
    servers.push(server);
    const result = await executeTool(
      "delete_site",
      { name: "demo" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toBe("Deleted site demo.");
  });

  it("requires a key", async () => {
    const space = await workspace();
    const result = await executeTool(
      "delete_site",
      { name: "demo" },
      { ...space.ctx, apiKey: undefined },
    );
    expect(result.isError).toBe(true);
  });
});

describe("sandboxes", () => {
  it("creates with a custom template and timeout", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({
      status: 201,
      json: { sandboxID: "sbx_1", templateID: "base" },
    }));
    servers.push(server);
    const result = await executeTool(
      "create_sandbox",
      { templateID: "base", timeout: 900 },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("sbx_1");
    expect(JSON.parse(server.requests[0]!.body.toString())).toEqual({
      templateID: "base",
      timeout: 900,
    });
    expect(TOOL_DEFINITIONS.create_sandbox.title({})).toBe("Create sandbox");
  });

  it("creates with the defaults", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ status: 201, json: { sandboxID: "sbx_2" } }));
    servers.push(server);
    const result = await executeTool(
      "create_sandbox",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("sbx_2");
  });

  it("lists sandboxes and truncates a large answer", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({
      json: [{ sandboxID: "sbx_1", padding: "x".repeat(30_000) }],
    }));
    servers.push(server);
    const result = await executeTool(
      "list_sandboxes",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toContain("output truncated");
    expect(result.output.length).toBeLessThan(20_100);
    expect(TOOL_DEFINITIONS.list_sandboxes.title({})).toBe("List sandboxes");
  });

  it("reads sandbox logs and metrics", async () => {
    const space = await workspace();
    const server = await startFakeApiServer((request) => ({
      body: request.url.endsWith("/logs") ? "boot\nready\n" : '{"cpu":0.5}',
    }));
    servers.push(server);
    const ctx = { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch };

    const logs = await executeTool("sandbox_logs", { id: "sbx_1" }, ctx);
    expect(logs.output).toBe("boot\nready");
    expect(TOOL_DEFINITIONS.sandbox_logs.title({ id: "sbx_1" })).toBe("Logs for sandbox sbx_1");

    const metrics = await executeTool("sandbox_metrics", { id: "sbx_1" }, ctx);
    expect(metrics.output).toBe('{"cpu":0.5}');
    expect(TOOL_DEFINITIONS.sandbox_metrics.title({})).toBe("Metrics for sandbox <id>");
  });

  it("reports empty sandbox logs and metrics", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ body: "  " }));
    servers.push(server);
    const ctx = { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch };

    expect((await executeTool("sandbox_logs", { id: "sbx_1" }, ctx)).output).toBe("(no logs)");
    expect((await executeTool("sandbox_metrics", { id: "sbx_1" }, ctx)).output).toBe("(no metrics)");
  });

  it("pauses a sandbox and extends its timeout", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ body: "" }));
    servers.push(server);
    const ctx = { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch };

    const paused = await executeTool("pause_sandbox", { id: "sbx_1" }, ctx);
    expect(paused.output).toBe("Paused sandbox sbx_1.");
    expect(TOOL_DEFINITIONS.pause_sandbox.title({ id: "sbx_1" })).toBe("Pause sandbox sbx_1");

    const extended = await executeTool(
      "set_sandbox_timeout",
      { id: "sbx_1", timeout: 900 },
      ctx,
    );
    expect(extended.output).toBe("Set sandbox sbx_1 timeout to 900 seconds.");
    expect(JSON.parse(server.requests[1]!.body.toString())).toEqual({ timeout: 900 });
    expect(TOOL_DEFINITIONS.set_sandbox_timeout.title({})).toBe("Set timeout for sandbox <id>");
  });

  it("requires ids and a positive timeout", async () => {
    const space = await workspace();
    for (const [name, input] of [
      ["sandbox_logs", {}],
      ["sandbox_metrics", {}],
      ["pause_sandbox", {}],
      ["set_sandbox_timeout", {}],
      ["set_sandbox_timeout", { id: "sbx_1" }],
      ["set_sandbox_timeout", { id: "sbx_1", timeout: 0 }],
      ["set_sandbox_timeout", { id: "sbx_1", timeout: 1.5 }],
      ["set_sandbox_timeout", { id: "sbx_1", timeout: "60" }],
    ] as const) {
      const result = await executeTool(name, input, space.ctx);
      expect(result.isError).toBe(true);
    }
  });

  it("requires an id before deleting", async () => {
    const space = await workspace();
    const result = await executeTool("delete_sandbox", {}, space.ctx);
    expect(result.isError).toBe(true);
    expect(result.output).toContain("requires `id`");
  });

  it("deletes a sandbox", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({ json: { ok: true } }));
    servers.push(server);
    const result = await executeTool(
      "delete_sandbox",
      { id: "sbx_1" },
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.output).toBe("Deleted sandbox sbx_1.");
    expect(TOOL_DEFINITIONS.delete_sandbox.title({ id: "sbx_1" })).toBe("Delete sandbox sbx_1");
  });

  it("requires a key for every sandbox tool", async () => {
    const space = await workspace();
    for (const [name, input] of [
      ["create_sandbox", {}],
      ["list_sandboxes", {}],
      ["sandbox_logs", { id: "sbx_1" }],
      ["sandbox_metrics", { id: "sbx_1" }],
      ["pause_sandbox", { id: "sbx_1" }],
      ["set_sandbox_timeout", { id: "sbx_1", timeout: 60 }],
      ["delete_sandbox", { id: "sbx_1" }],
    ] as const) {
      const result = await executeTool(name, input, { ...space.ctx, apiKey: undefined });
      expect(result.isError).toBe(true);
    }
  });

  it("surfaces a sandbox permission error", async () => {
    const space = await workspace();
    const server = await startFakeApiServer(() => ({
      status: 403,
      json: { error: { code: "FORBIDDEN", message: "need scope" } },
    }));
    servers.push(server);
    const result = await executeTool(
      "create_sandbox",
      {},
      { ...space.ctx, apiBaseUrl: server.baseUrl, fetchImpl: fetch },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("account:machines");
  });
});
