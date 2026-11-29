import { readFile, readdir } from "node:fs/promises";
import { extname, join, relative } from "node:path";

import {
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
} from "../hosting.js";
import type { SiteFile } from "../hosting.js";
import { resolveInRoots } from "../paths.js";
import { generationContext } from "./generation.js";
import type { ToolContext, ToolExecutionResult } from "./index.js";

/** Inline deployments are capped at 5 MiB by the site API. */
export const MAX_SITE_BYTES = 5 * 1024 * 1024;
export const MAX_SITE_FILES = 1_000;

const TEXT_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".css",
  ".js",
  ".mjs",
  ".cjs",
  ".json",
  ".map",
  ".svg",
  ".txt",
  ".md",
  ".xml",
  ".webmanifest",
  ".csv",
]);

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
]);

const SECRET_NAMES = new Set([
  ".env",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "secrets.json",
  "id_rsa",
  "id_ed25519",
]);

const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks"]);

export async function deploySiteTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("deploy_site", ctx);
  if ("output" in resolved) return resolved;
  const name = textOf(input.name);
  if (!name || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    return {
      output:
        "deploy_site requires `name` as a lowercase DNS label (letters, digits, hyphens, 63 characters at most).",
      isError: true,
    };
  }
  const root = await resolveInRoots(input.directory ?? ".", ctx);
  const collected = await collectSiteFiles(root);
  if (collected.files.length === 0) {
    return { output: `No deployable files found under ${root}.`, isError: true };
  }

  const site = await publishSite(name, collected.files, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  const skipped =
    collected.skipped > 0 ? `\nSkipped ${collected.skipped} secret or transient file(s).` : "";
  return { output: `Published ${site.name}: ${site.url}${skipped}` };
}

export async function collectSiteFiles(
  root: string,
): Promise<{ files: SiteFile[]; skipped: number }> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: SiteFile[] = [];
  let skipped = 0;
  let totalBytes = 0;

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      skipped += 1;
      continue;
    }
    if (!entry.isFile()) continue;
    const relativePath = relative(root, join(entry.parentPath, entry.name)).split("\\").join("/");
    if (isSkippedPath(relativePath)) {
      skipped += 1;
      continue;
    }
    const data = await readFile(join(root, relativePath));
    totalBytes += data.byteLength;
    if (totalBytes > MAX_SITE_BYTES) {
      throw new Error(
        `The site is larger than the ${MAX_SITE_BYTES / (1024 * 1024)} MiB inline deployment limit.`,
      );
    }
    if (files.length >= MAX_SITE_FILES) {
      throw new Error(`The site has more than ${MAX_SITE_FILES} files.`);
    }
    const text = TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase());
    files.push({
      file: relativePath,
      data: text ? data.toString("utf8") : data.toString("base64"),
      ...(text ? {} : { encoding: "base64" as const }),
    });
  }

  return { files, skipped };
}

function isSkippedPath(path: string): boolean {
  const segments = path.split("/");
  if (segments.some((segment) => SKIPPED_DIRECTORIES.has(segment))) return true;
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (SECRET_NAMES.has(name) || name.startsWith(".env.")) return true;
  return SECRET_EXTENSIONS.has(extname(name).toLowerCase());
}

export async function listSitesTool(
  _input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("list_sites", ctx);
  if ("output" in resolved) return resolved;
  const result = await listSites({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  if (result.sites.length === 0) return { output: "No sites are published on this account." };
  const limits = result.limits ? `\nLimits: ${JSON.stringify(result.limits)}` : "";
  return {
    output: result.sites
      .map((site) => `${site.name}: ${site.url}${site.blocked ? " (blocked)" : ""}`)
      .join("\n") + limits,
  };
}

export async function deleteSiteTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("delete_site", ctx);
  if ("output" in resolved) return resolved;
  const name = textOf(input.name);
  if (!name) return { output: "delete_site requires `name`.", isError: true };
  await deleteSite(name, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Deleted site ${name}.` };
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function createSandboxTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("create_sandbox", ctx);
  if ("output" in resolved) return resolved;
  const timeout = typeof input.timeout === "number" ? input.timeout : undefined;
  const templateID = textOf(input.templateID);
  const sandbox = await createSandbox({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    ...(templateID ? { templateID } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: clipText(JSON.stringify(sandbox, null, 2)) };
}

export async function listSandboxesTool(
  _input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("list_sandboxes", ctx);
  if ("output" in resolved) return resolved;
  const sandboxes = await listSandboxes({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: clipText(JSON.stringify(sandboxes, null, 2)) };
}

export async function deleteSandboxTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("delete_sandbox", ctx);
  if ("output" in resolved) return resolved;
  const id = textOf(input.id);
  if (!id) return { output: "delete_sandbox requires `id`.", isError: true };
  await deleteSandbox(id, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Deleted sandbox ${id}.` };
}

export async function sandboxLogsTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("sandbox_logs", ctx);
  if ("output" in resolved) return resolved;
  const id = textOf(input.id);
  if (!id) return { output: "sandbox_logs requires `id`.", isError: true };
  const logs = await getSandboxLogs(id, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: clipText(logs.trim() || "(no logs)") };
}

export async function sandboxMetricsTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("sandbox_metrics", ctx);
  if ("output" in resolved) return resolved;
  const id = textOf(input.id);
  if (!id) return { output: "sandbox_metrics requires `id`.", isError: true };
  const metrics = await getSandboxMetrics(id, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: clipText(metrics.trim() || "(no metrics)") };
}

export async function pauseSandboxTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("pause_sandbox", ctx);
  if ("output" in resolved) return resolved;
  const id = textOf(input.id);
  if (!id) return { output: "pause_sandbox requires `id`.", isError: true };
  await pauseSandbox(id, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Paused sandbox ${id}.` };
}

export async function setSandboxTimeoutTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("set_sandbox_timeout", ctx);
  if ("output" in resolved) return resolved;
  const id = textOf(input.id);
  if (!id) return { output: "set_sandbox_timeout requires `id`.", isError: true };
  const timeout = input.timeout;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0) {
    return {
      output: "set_sandbox_timeout requires `timeout` as a positive integer number of seconds.",
      isError: true,
    };
  }
  await setSandboxTimeout(id, timeout, {
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Set sandbox ${id} timeout to ${timeout} seconds.` };
}

function clipText(value: string, max = 20_000): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n… output truncated`;
}
