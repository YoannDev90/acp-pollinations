import { generateMedia } from "../media.js";
import type { MediaKind } from "../media.js";
import type { ToolContext, ToolExecutionResult } from "./index.js";

/** Shared argument handling for the media tools. */
export function generationContext(
  name: string,
  ctx: ToolContext,
): { apiKey: string; baseUrl: string } | ToolExecutionResult {
  if (!ctx.apiKey) {
    return { output: `No Pollinations API key is loaded, so ${name} cannot run.`, isError: true };
  }
  return { apiKey: ctx.apiKey, baseUrl: ctx.apiBaseUrl ?? "https://gen.pollinations.ai" };
}

export function promptOf(input: Record<string, unknown>, field = "prompt"): string | null {
  const value = input[field];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

type MediaQuery = Record<string, string | number | boolean | undefined>;

export function mediaQuery(input: Record<string, unknown>): MediaQuery {
  const query: MediaQuery = {};
  for (const key of [
    "width",
    "height",
    "seed",
    "duration",
    "aspectRatio",
    "resolution",
    "voice",
    "response_format",
    "transparent",
    "instrumental",
    "seconds",
    "image",
  ]) {
    const value = input[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      query[key] = value;
    }
  }
  return query;
}

export async function runMediaTool(
  name: string,
  kind: MediaKind,
  field: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext(name, ctx);
  if ("output" in resolved) return resolved;
  const prompt = promptOf(input, field);
  if (!prompt) return { output: `${name} requires a non-empty \`${field}\`.`, isError: true };

  const model = typeof input.model === "string" && input.model.trim() ? input.model.trim() : undefined;
  const result = await generateMedia({
    kind,
    prompt,
    ...(model ? { model } : {}),
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    query: mediaQuery(input),
  });

  return {
    output:
      `Generated ${kind}: ${result.url}` +
      (result.jobId ? `\nJob: ${result.jobId}` : "\nServed from the media cache."),
  };
}

export function generateImageTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  return runMediaTool("generate_image", "image", "prompt", input, ctx);
}

export function generateVideoTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  return runMediaTool("generate_video", "video", "prompt", input, ctx);
}

export function generateAudioTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  return runMediaTool("generate_audio", "audio", "text", input, ctx);
}

export function generate3dTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  return runMediaTool("generate_3d", "3d", "prompt", input, ctx);
}
