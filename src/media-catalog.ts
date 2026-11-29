import { stripTrailingSlashes } from "./net.js";

/** Media families with a public model catalogue. */
export type MediaCategory = "image" | "video" | "audio" | "3d" | "embedding";

export const MEDIA_CATEGORIES: readonly MediaCategory[] = [
  "image",
  "video",
  "audio",
  "3d",
  "embedding",
];

const CATALOG_PATHS: Record<MediaCategory, string> = {
  image: "image",
  video: "video",
  audio: "audio",
  "3d": "3d",
  embedding: "embeddings",
};

const CATEGORY_LABELS: Record<MediaCategory, string> = {
  image: "Image",
  video: "Video",
  audio: "Audio",
  "3d": "3D",
  embedding: "Embedding",
};

/** One model from a media catalogue. */
export type MediaModel = {
  id: string;
  title: string;
  publisher: string | null;
  aliases: string[];
  community: boolean;
  paidOnly: boolean;
  health: string | null;
  successRate: number | null;
  requests: number;
  description: string | null;
};

export type MediaCatalogOptions = {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export type MediaCatalogReport = {
  category: MediaCategory;
  models: MediaModel[];
  errors: string[];
};

/** Reads one media model catalogue, degrading failures to notes. */
export async function fetchMediaCatalog(
  category: MediaCategory,
  options: MediaCatalogOptions,
): Promise<MediaCatalogReport> {
  const url = `${stripTrailingSlashes(options.baseUrl)}/${CATALOG_PATHS[category]}/models`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const errors: string[] = [];
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        ...(options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : {}),
      },
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch (error) {
    return {
      category,
      models: [],
      errors: [`Could not reach the ${CATEGORY_LABELS[category].toLowerCase()} model catalogue: ${(error as Error).message}`],
    };
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    errors.push("The model catalogue returned an invalid JSON response.");
    return { category, models: [], errors };
  }
  if (!response.ok) {
    errors.push(describeCatalogFailure(response.status, payload));
    return { category, models: [], errors };
  }
  if (!Array.isArray(payload)) {
    errors.push("The model catalogue did not return a list.");
    return { category, models: [], errors };
  }

  return { category, models: parseMediaModels(payload), errors };
}

/** Renders a catalogue as the compact text `/models` and the tool return. */
export function formatMediaCatalog(report: MediaCatalogReport): string {
  const label = CATEGORY_LABELS[report.category];
  if (report.models.length === 0) {
    return [`No ${label.toLowerCase()} models are available.`, ...notes(report.errors)].join("\n");
  }

  const lines = [`${label} models (${report.models.length}):`];
  for (const model of report.models.slice(0, 25)) {
    const name = model.title === model.id ? model.id : `${model.title} (${model.id})`;
    const details = [
      model.publisher,
      model.community ? "community" : "official",
      healthOf(model),
      model.requests > 0 ? `${model.requests} req` : null,
      model.paidOnly ? "paid" : null,
    ].filter((value): value is string => value !== null);
    lines.push(`- ${name} · ${details.join(" · ")}`);
  }
  if (report.models.length > 25) {
    lines.push(`… and ${report.models.length - 25} more`);
  }
  return [...lines, ...notes(report.errors)].join("\n");
}

/** Accepts the spellings a user is likely to type for a media family. */
export function parseMediaCategory(value: string): MediaCategory | null {
  const normalized = value.trim().toLowerCase();
  const aliases: Record<string, MediaCategory> = {
    image: "image",
    images: "image",
    img: "image",
    video: "video",
    videos: "video",
    audio: "audio",
    "3d": "3d",
    embedding: "embedding",
    embeddings: "embedding",
  };
  return aliases[normalized] ?? null;
}

function parseMediaModels(entries: unknown[]): MediaModel[] {
  const models: MediaModel[] = [];
  for (const entry of entries) {
    const item = objectOf(entry);
    const id = textOf(item?.name);
    if (!id) continue;
    const health = objectOf(item?.health);
    models.push({
      id,
      title: textOf(item?.title) ?? id,
      publisher: textOf(item?.publisher),
      aliases: stringList(item?.aliases),
      community: item?.community === true,
      paidOnly: item?.paid_only === true,
      health: textOf(health?.status),
      successRate: numberOf(health?.success_rate),
      requests: numberOf(health?.requests) ?? 0,
      description: textOf(item?.description),
    });
  }
  return models.sort(
    (left, right) =>
      Number(left.community) - Number(right.community) ||
      right.requests - left.requests ||
      left.id.localeCompare(right.id),
  );
}

function healthOf(model: MediaModel): string | null {
  if (!model.health) {
    return model.successRate === null ? null : `${model.successRate.toFixed(1)}%`;
  }
  return model.successRate === null
    ? model.health
    : `${model.health} ${model.successRate.toFixed(1)}%`;
}

function describeCatalogFailure(status: number, payload: unknown): string {
  const body = objectOf(payload);
  const error = objectOf(body?.error);
  const message =
    textOf(error?.message) ??
    textOf(body?.message) ??
    (typeof body?.error === "string" ? body.error : null);
  const prefix = `The model catalogue request failed (${status})`;
  return message ? `${prefix}: ${message}` : `${prefix}.`;
}

function notes(errors: readonly string[]): string[] {
  return errors.map((error) => `Note: ${error}`);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function numberOf(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
