import { readFile, writeFile } from "node:fs/promises";
import { basename, extname } from "node:path";

import {
  DEFAULT_MEDIA_BASE_URL,
  createEmbeddings,
  editImage,
  generateMedia,
  transcribeAudio,
  uploadMedia,
} from "../media.js";
import type { MediaKind } from "../media.js";
import { fetchMediaCatalog, formatMediaCatalog, parseMediaCategory } from "../media-catalog.js";
import { resolveInRoots } from "../paths.js";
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
    pace: ctx.pace,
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

export async function editImageTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("edit_image", ctx);
  if ("output" in resolved) return resolved;
  const prompt = promptOf(input, "prompt");
  if (!prompt) return { output: "edit_image requires a non-empty `prompt`.", isError: true };
  const image = editImageInput(input.image);
  if (!image) {
    return {
      output: "edit_image requires `image` as a URL, a data URI, or an array of them.",
      isError: true,
    };
  }

  const url = await editImage({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    prompt,
    image,
    ...(stringOf(input.model) ? { model: stringOf(input.model) as string } : {}),
    ...(stringOf(input.size) ? { size: stringOf(input.size) as string } : {}),
    ...(stringOf(input.quality) ? { quality: stringOf(input.quality) as string } : {}),
    ...(stringOf(input.output_format)
      ? { outputFormat: stringOf(input.output_format) as string }
      : {}),
    ...(typeof input.seed === "number" ? { seed: input.seed } : {}),
    ...(stringOf(input.background) ? { background: stringOf(input.background) as string } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Edited image: ${url}` };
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

export async function transcribeAudioTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("transcribe_audio", ctx);
  if ("output" in resolved) return resolved;
  const path = await resolveInRoots(input.path, ctx);
  const data = await readFile(path);
  const payload = await transcribeAudio({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    data,
    mimeType: mimeOf(path),
    filename: basename(path),
    ...(stringOf(input.model) ? { model: stringOf(input.model) as string } : {}),
    ...(stringOf(input.language) ? { language: stringOf(input.language) as string } : {}),
    ...(stringOf(input.prompt) ? { prompt: stringOf(input.prompt) as string } : {}),
    ...(stringOf(input.format) ? { format: stringOf(input.format) as string } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: transcriptText(payload), }

;
}

export async function embeddingsTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("create_embeddings", ctx);
  if ("output" in resolved) return resolved;
  const values = embeddingInput(input.input);
  if (!values) {
    return { output: "create_embeddings requires `input` as a string or an array of strings.", isError: true };
  }
  const dimensions = typeof input.dimensions === "number" ? input.dimensions : undefined;
  const model = stringOf(input.model);
  const payload = await createEmbeddings({
    baseUrl: resolved.baseUrl,
    apiKey: resolved.apiKey,
    input: values,
    ...(model ? { model } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  const json = JSON.stringify(payload, null, 2);
  const path = stringOf(input.path);
  if (path) {
    const target = await resolveInRoots(path, ctx);
    await writeFile(target, `${json}\n`, "utf8");
    return { output: `Wrote embeddings to ${target}.`, locations: [{ path: target }] };
  }
  return { output: clipText(json) };
}

export async function uploadMediaTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const resolved = generationContext("upload_media", ctx);
  if ("output" in resolved) return resolved;
  const path = await resolveInRoots(input.path, ctx);
  const data = await readFile(path);
  const result = await uploadMedia({
    baseUrl: mediaBase(ctx),
    apiKey: resolved.apiKey,
    data,
    mimeType: mimeOf(path),
    filename: basename(path),
    ...(stringOf(input.id) ? { id: stringOf(input.id) as string } : {}),
    ...(stringOf(input.tags) ? { tags: stringOf(input.tags) as string } : {}),
    ...(input.privacy === true ? { safe: "privacy" } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
    pace: ctx.pace,
  });
  return { output: `Uploaded ${result.url}\nId: ${result.id}` };
}

export function mediaBase(ctx: ToolContext): string {
  return ctx.mediaBaseUrl ?? DEFAULT_MEDIA_BASE_URL;
}

function embeddingInput(value: unknown): string | string[] | null {
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) {
    return value;
  }
  return null;
}

function transcriptText(payload: Record<string, unknown>): string {
  return typeof payload.text === "string" ? payload.text : clipText(JSON.stringify(payload, null, 2));
}

/** Lists the models a media family exposes, without spending Pollen. */
export async function listMediaModelsTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const category = typeof input.category === "string" ? parseMediaCategory(input.category) : null;
  if (!category) {
    return {
      output: "list_media_models requires `category`: image, video, audio, 3d, or embedding.",
      isError: true,
    };
  }
  const report = await fetchMediaCatalog(category, {
    baseUrl: ctx.apiBaseUrl ?? "https://gen.pollinations.ai",
    ...(ctx.apiKey ? { apiKey: ctx.apiKey } : {}),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal,
  });
  return {
    output: formatMediaCatalog(report),
    ...(report.models.length === 0 && report.errors.length > 0 ? { isError: true } : {}),
  };
}

function clipText(value: string, max = 20_000): string {
  return value.length <= max ? value : `${value.slice(0, max)}\n… output truncated`;
}

function editImageInput(value: unknown): string | string[] | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")) {
    return value;
  }
  return null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function mimeOf(path: string): string {
  const extension = extname(path).toLowerCase();
  const types: Record<string, string> = {
    ".mp3": "audio/mpeg",
    ".mpga": "audio/mpeg",
    ".mpeg": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".mp4": "video/mp4",
    ".webm": "audio/webm",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".glb": "model/gltf-binary",
    ".json": "application/json",
    ".txt": "text/plain",
  };
  return types[extension] ?? "application/octet-stream";
}
