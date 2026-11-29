import { stripTrailingSlashes } from "./net.js";

/** A model health window, in minutes, accepted by `/models/status`. */
export type ModelStatusOptions = {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Rolling window, 1 to 10080 minutes. Defaults to 60. */
  minutes?: number;
  timeoutMs?: number;
};

/** One model's aggregate health for the requested window. */
export type ModelStatus = {
  model: string;
  eventType: string;
  provider: string;
  requests: number;
  successes: number;
  errors: number;
  successRate: number | null;
  p95Ms: number | null;
  lastRequest: string | null;
};

export type ModelStatusReport = {
  minutes: number;
  models: ModelStatus[];
  errors: string[];
};

/** Reads `/models/status` and keeps failures as notes the caller can show. */
export async function fetchModelStatus(
  options: ModelStatusOptions,
): Promise<ModelStatusReport> {
  const minutes = clampMinutes(options.minutes);
  const url = `${stripTrailingSlashes(options.baseUrl)}/models/status?minutes=${minutes}`;
  const fetchImpl = options.fetchImpl ?? fetch;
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
      minutes,
      models: [],
      errors: [`Could not reach the model status endpoint: ${(error as Error).message}`],
    };
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return {
      minutes,
      models: [],
      errors: ["The model status endpoint returned an invalid JSON response."],
    };
  }
  if (!response.ok) {
    return {
      minutes,
      models: [],
      errors: [describeStatusFailure(response.status, payload)],
    };
  }

  const data = objectOf(payload)?.data;
  if (!Array.isArray(data)) {
    return {
      minutes,
      models: [],
      errors: ["The model status endpoint did not return a data list."],
    };
  }
  return { minutes, models: parseModelStatuses(data), errors: [] };
}

/** Renders the busiest and least healthy models for the status command. */
export function formatModelStatus(report: ModelStatusReport): string {
  if (report.models.length === 0) {
    return [
      `Model health (last ${report.minutes} min): no traffic reported.`,
      ...notes(report.errors),
    ].join("\n");
  }

  const lines = [
    `Model health (last ${report.minutes} min, ${report.models.length} model${report.models.length === 1 ? "" : "s"}):`,
  ];
  for (const model of report.models.slice(0, 12)) {
    const event = model.eventType === "unknown" ? "" : ` [${model.eventType}]`;
    const rate =
      model.successRate === null ? "no success data" : `${model.successRate.toFixed(1)}% ok`;
    const latency = model.p95Ms === null ? "" : ` · p95 ${Math.round(model.p95Ms)} ms`;
    lines.push(
      `- ${model.model}${event} · ${model.requests} req · ${rate} · ${model.errors} err${latency}`,
    );
  }
  if (report.models.length > 12) {
    lines.push(`… and ${report.models.length - 12} more`);
  }
  return [...lines, ...notes(report.errors)].join("\n");
}

function parseModelStatuses(entries: unknown[]): ModelStatus[] {
  const byModel = new Map<
    string,
    { row: Record<string, unknown>; rollup: boolean; model: string }
  >();
  for (const entry of entries) {
    const row = objectOf(entry);
    const model = textOf(row?.model);
    if (!row || !model) continue;
    const eventType = textOf(row.event_type) ?? "unknown";
    const key = `${model}\u0000${eventType}`;
    const rollup = row.is_rollup === 1 || row.is_rollup === true;
    const previous = byModel.get(key);
    // The endpoint returns a rollup row and provider rows for the same model;
    // keeping the rollup prevents double-counting the traffic.
    if (!previous || (rollup && !previous.rollup)) {
      byModel.set(key, { row, rollup, model });
    }
  }

  return [...byModel.values()]
    .map(({ row, model }) => {
      const requests = numberOf(row.total_requests) ?? 0;
      const successes = numberOf(row.status_2xx) ?? 0;
      const errors =
        (numberOf(row.errors_4xx) ?? 0) +
        (numberOf(row.errors_402) ?? 0) +
        (numberOf(row.errors_5xx) ?? 0);
      return {
        model,
        eventType: textOf(row.event_type) ?? "unknown",
        provider: textOf(row.provider) ?? "",
        requests,
        successes,
        errors,
        successRate: requests > 0 ? (successes / requests) * 100 : null,
        p95Ms: numberOf(row.latency_p95_ms),
        lastRequest: textOf(row.last_request_at),
      };
    })
    .sort(
      (left, right) =>
        right.errors - left.errors ||
        right.requests - left.requests ||
        left.model.localeCompare(right.model),
    );
}

function clampMinutes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 60;
  return Math.max(1, Math.min(10_080, Math.trunc(value)));
}

function describeStatusFailure(status: number, payload: unknown): string {
  const body = objectOf(payload);
  const error = objectOf(body?.error);
  const message =
    textOf(error?.message) ??
    textOf(body?.message) ??
    (typeof body?.error === "string" ? body.error : null);
  const prefix = `The model status request failed (${status})`;
  return message ? `${prefix}: ${message}` : `${prefix}.`;
}

function notes(errors: readonly string[]): string[] {
  return errors.map((error) => `Note: ${error}`);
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
