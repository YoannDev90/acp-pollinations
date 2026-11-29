import { stripTrailingSlashes } from "./net.js";
import type { RequestPacer } from "./net.js";

/** Media families the native generation tools expose. */
export type MediaKind = "image" | "video" | "audio" | "3d";

/** One generation request against a media endpoint. */
export type MediaGenerationOptions = {
  kind: MediaKind;
  prompt: string;
  baseUrl: string;
  apiKey: string;
  model?: string;
  /** Extra provider parameters, already in their wire spelling. */
  query?: Record<string, string | number | boolean | undefined>;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Spaces generation starts for free accounts. */
  pace?: RequestPacer;
  /** Injected for tests. Defaults to a five-second poll. */
  sleep?: (ms: number) => Promise<void>;
  /** Ceiling on the whole job. Defaults to ten minutes. */
  timeoutMs?: number;
};

/** A finished generation, identified by its public media URL. */
export type MediaGenerationResult = {
  url: string;
  jobId: string | null;
  /** True when the provider answered from cache without creating a job. */
  cached: boolean;
};

/** A generation or job request the API refused. */
export class MediaError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "MediaError";
  }
}

const DEFAULT_JOB_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_MS = 5_000;
const MEDIA_PATHS: Record<MediaKind, string> = {
  image: "image",
  video: "video",
  audio: "audio",
  "3d": "3d",
};

/**
 * Generates media and waits for its public URL.
 *
 * Pollinations stores generated media and returns a `Link` enclosure. Async
 * jobs are used by default because video and 3D routinely outlive a request
 * timeout; an already cached result still answers synchronously.
 */
export async function generateMedia(
  options: MediaGenerationOptions,
): Promise<MediaGenerationResult> {
  const baseUrl = stripTrailingSlashes(options.baseUrl);
  const url = mediaUrl(baseUrl, options);
  const response = await request(url, options);
  if (response.response.status === 202) {
    return pollJob(baseUrl, response.payload, options);
  }
  if (response.response.ok) {
    const url = enclosureUrl(response.response) ?? urlFromPayload(response.payload);
    if (!url) {
      throw new MediaError(
        "The Pollinations media API returned no stored-file URL.",
        response.response.status,
        response.text,
      );
    }
    return { url, jobId: null, cached: true };
  }
  throw new MediaError(
    describeFailure(response.response.status, response.payload),
    response.response.status,
    response.text,
  );
}

function mediaUrl(baseUrl: string, options: MediaGenerationOptions): string {
  const params = new URLSearchParams();
  if (options.model) params.set("model", options.model);
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined) params.set(key, String(value));
  }
  const path = `${MEDIA_PATHS[options.kind]}/${encodeURIComponent(options.prompt)}`;
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return `${baseUrl}/${path}${suffix}`;
}

type MediaResponse = {
  response: Response;
  payload: Record<string, unknown> | null;
  text: string;
};

async function request(url: string, options: MediaGenerationOptions): Promise<MediaResponse> {
  await options.pace?.(options.signal);
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: "*/*",
        Prefer: "respond-async",
      },
      signal: options.signal ?? AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    return { response, payload: parseObject(text), text };
  } catch (error) {
    throw new MediaError(
      `Could not reach the Pollinations media API: ${(error as Error).message}`,
    );
  }
}

async function pollJob(
  baseUrl: string,
  created: Record<string, unknown> | null,
  options: MediaGenerationOptions,
): Promise<MediaGenerationResult> {
  const jobId = textOf(created, "id") ?? textOf(created, "job_id");
  if (!jobId) {
    throw new MediaError("The Pollinations media API accepted the job without an id.");
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);

  for (;;) {
    if (options.signal?.aborted) throw new MediaError("The media generation was cancelled.");
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new MediaError(`The media job ${jobId} did not finish in time.`, 202);
    }
    await sleep(Math.min(pollDelay(created), remaining));

    const status = await jobStatus(baseUrl, jobId, options);
    const state = textOf(status, "status");
    if (state === "succeeded") {
      const url = textOf(status, "result_url") ?? textOf(status, "url");
      return { url: url ?? (await resultUrl(baseUrl, jobId, options)), jobId, cached: false };
    }
    if (state === "failed") {
      throw new MediaError(describeFailure(200, status), 200);
    }
    created = status;
  }
}

function pollDelay(payload: Record<string, unknown> | null): number {
  const retry = numberOf(payload, "retry_after") ?? numberOf(payload, "retryAfter");
  if (retry !== null) return Math.max(1, retry * 1_000);
  return DEFAULT_POLL_MS;
}

async function jobStatus(
  baseUrl: string,
  jobId: string,
  options: MediaGenerationOptions,
): Promise<Record<string, unknown>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      Accept: "application/json",
    },
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  const payload = parseObject(text);
  if (!response.ok) {
    throw new MediaError(
      describeFailure(response.status, payload),
      response.status,
      text,
    );
  }
  if (!payload) throw new MediaError(`The media job ${jobId} returned an invalid status.`);
  return payload;
}

async function resultUrl(
  baseUrl: string,
  jobId: string,
  options: MediaGenerationOptions,
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(`${baseUrl}/v1/jobs/${encodeURIComponent(jobId)}/result`, {
    method: "GET",
    headers: { Authorization: `Bearer ${options.apiKey}`, Accept: "*/*" },
    signal: options.signal ?? AbortSignal.timeout(30_000),
  });
  const link = enclosureUrl(response);
  if (link) return link;
  if (response.url && !response.url.includes(`/v1/jobs/${jobId}/result`)) return response.url;
  throw new MediaError(
    `The media job ${jobId} finished without a public result URL.`,
    response.status,
  );
}

/** Extracts the stored-file URL Pollinations advertises in its `Link` header. */
export function enclosureUrl(response: Response): string | null {
  const header = response.headers.get("link");
  if (!header) return null;
  const match = /<([^>]+)>\s*;\s*rel="?enclosure"?/i.exec(header);
  return match?.[1] ?? null;
}

function urlFromPayload(payload: Record<string, unknown> | null): string | null {
  const entries: unknown = payload?.data;
  const data = Array.isArray(entries) ? (entries[0] as unknown) : undefined;
  const entry = objectOf(data);
  return textOf(entry, "url") ?? textOf(payload, "url");
}

function describeFailure(
  status: number,
  payload: Record<string, unknown> | null,
): string {
  const error = objectOf(payload?.error);
  const message = textOf(error, "message") ?? textOf(payload, "message");
  const code = textOf(error, "code") ?? textOf(payload, "code");
  const detail = message ?? (typeof payload?.error === "string" ? payload.error : null);
  const prefix = `Pollinations media request failed (${status}${code ? ` ${code}` : ""})`;
  return detail ? `${prefix}: ${detail}` : `${prefix}.`;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return objectOf(parsed);
  } catch {
    return null;
  }
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(payload: Record<string, unknown> | null, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberOf(payload: Record<string, unknown> | null, key: string): number | null {
  const value = payload?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

/** Default upload host; generation and account APIs live on another host. */
export const DEFAULT_MEDIA_BASE_URL = "https://media.pollinations.ai";

export type TranscribeOptions = {
  baseUrl: string;
  apiKey: string;
  data: Uint8Array;
  mimeType: string;
  filename: string;
  model?: string;
  language?: string;
  prompt?: string;
  format?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pace?: RequestPacer;
};

/** Transcribes a local audio file through the OpenAI-compatible endpoint. */
export async function transcribeAudio(
  options: TranscribeOptions,
): Promise<Record<string, unknown>> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(options.data)], { type: options.mimeType }), options.filename);
  if (options.model) form.set("model", options.model);
  if (options.language) form.set("language", options.language);
  if (options.prompt) form.set("prompt", options.prompt);
  if (options.format) form.set("response_format", options.format);
  return postForm(`${stripTrailingSlashes(options.baseUrl)}/v1/audio/transcriptions`, form, options);
}

/** One OpenAI-compatible image edit. */
export type EditImageOptions = {
  baseUrl: string;
  apiKey: string;
  prompt: string;
  /** Public URL, data URI, or OpenAI `{ image_url }` entries. */
  image: string | string[];
  model?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  seed?: number;
  background?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pace?: RequestPacer;
};

/** Edits one or more source images and returns the stored result URL. */
export async function editImage(options: EditImageOptions): Promise<string> {
  const body: Record<string, unknown> = {
    prompt: options.prompt,
    image: Array.isArray(options.image)
      ? options.image.map((image_url) => ({ image_url }))
      : options.image,
    response_format: "url",
  };
  if (options.model) body.model = options.model;
  if (options.size) body.size = options.size;
  if (options.quality) body.quality = options.quality;
  if (options.outputFormat) body.output_format = options.outputFormat;
  if (options.seed !== undefined) body.seed = options.seed;
  if (options.background) body.background = options.background;

  const payload = await postJson(
    `${stripTrailingSlashes(options.baseUrl)}/v1/images/edits`,
    body,
    options,
  );
  const url = urlFromPayload(payload);
  if (!url) throw new MediaError("The Pollinations image edit returned no stored-file URL.");
  return url;
}

export type EmbeddingOptions = {
  baseUrl: string;
  apiKey: string;
  input: string | string[];
  model?: string;
  dimensions?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pace?: RequestPacer;
};

/** Creates text or multimodal embeddings. */
export async function createEmbeddings(
  options: EmbeddingOptions,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { input: options.input };
  if (options.model) body.model = options.model;
  if (options.dimensions !== undefined) body.dimensions = options.dimensions;
  return postJson(`${stripTrailingSlashes(options.baseUrl)}/v1/embeddings`, body, options);
}

export type UploadOptions = {
  baseUrl: string;
  apiKey: string;
  data: Uint8Array;
  mimeType: string;
  filename: string;
  id?: string;
  tags?: string;
  /** `privacy` strips image metadata before storage. */
  safe?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pace?: RequestPacer;
};

/** Uploads one local file and returns its public media URL. */
export async function uploadMedia(
  options: UploadOptions,
): Promise<{ id: string; url: string }> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(options.data)], { type: options.mimeType }), options.filename);
  if (options.id) form.set("id", options.id);
  if (options.tags) form.set("tags", options.tags);
  if (options.safe) form.set("safe", options.safe);
  const payload = await postForm(
    `${stripTrailingSlashes(options.baseUrl)}/upload`,
    form,
    options,
  );
  const id = textOf(payload, "id");
  const url = textOf(payload, "url");
  if (!id || !url) {
    throw new MediaError("The Pollinations media upload returned no id or URL.");
  }
  return { id, url };
}

type ApiOptions = {
  apiKey: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  pace?: RequestPacer;
};

async function postForm(
  url: string,
  form: FormData,
  options: ApiOptions,
): Promise<Record<string, unknown>> {
  return apiJson(url, { method: "POST", body: form }, options);
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  options: ApiOptions,
): Promise<Record<string, unknown>> {
  return apiJson(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    options,
  );
}

async function apiJson(
  url: string,
  init: RequestInit,
  options: ApiOptions,
): Promise<Record<string, unknown>> {
  await options.pace?.(options.signal);
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: { Authorization: `Bearer ${options.apiKey}`, Accept: "application/json", ...init.headers },
      signal: options.signal ?? AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new MediaError(
      `Could not reach the Pollinations API: ${(error as Error).message}`,
    );
  }
  const text = await response.text();
  const payload = parseObject(text);
  if (!response.ok) {
    throw new MediaError(describeFailure(response.status, payload), response.status, text);
  }
  if (!payload) throw new MediaError("The Pollinations API returned an invalid JSON response.");
  return payload;
}
