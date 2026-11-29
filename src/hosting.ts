import { stripTrailingSlashes } from "./net.js";
import type { RequestPacer } from "./net.js";

/** One published static site. */
export type Site = {
  name: string;
  url: string;
  createdAt: string;
  publishedAt: string | null;
  blocked: boolean;
};

/** One file of an inline site deployment. */
export type SiteFile = {
  file: string;
  data: string;
  encoding?: "utf-8" | "base64";
};

export type HostingOptions = {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  /** Spaces request starts for free accounts. */
  pace?: RequestPacer;
};

/** A hosting or sandbox request the API refused. */
export class HostingError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "HostingError";
  }
}

/** Lists the account's sites together with the plan limits. */
export async function listSites(
  options: HostingOptions,
): Promise<{ sites: Site[]; limits: Record<string, unknown> | null }> {
  const payload = objectOf(await hostingRequest("/account/sites", {}, options));
  const data: unknown = payload?.data;
  return {
    sites: (Array.isArray(data) ? data : []).filter(isSite),
    limits: objectOf(payload?.limits),
  };
}

/** Publishes a site from inline files, creating it when it does not exist yet. */
export async function publishSite(
  name: string,
  files: SiteFile[],
  options: HostingOptions,
): Promise<Site> {
  const payload = await hostingRequest(`/account/sites/${encodeURIComponent(name)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ files }),
  }, options);
  if (!isSite(payload)) {
    throw new HostingError("The Pollinations site API returned an invalid site.");
  }
  return payload;
}

/** Deletes one owned site. */
export async function deleteSite(name: string, options: HostingOptions): Promise<void> {
  await hostingRequest(`/account/sites/${encodeURIComponent(name)}`, { method: "DELETE" }, options);
}

/** Lists every sandbox leased by the account. */
export async function listSandboxes(options: HostingOptions): Promise<unknown> {
  return hostingRequest("/alpha/e2b/v2/sandboxes", {}, options);
}

export type CreateSandboxOptions = HostingOptions & {
  templateID?: string;
  timeout?: number;
};

/** Creates one E2B sandbox through Pollinations billing. */
export async function createSandbox(
  options: CreateSandboxOptions,
): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = { templateID: options.templateID ?? "pollinations" };
  if (options.timeout !== undefined) body.timeout = options.timeout;
  const payload = await hostingRequest("/alpha/e2b/v2/sandboxes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, options);
  const sandbox = objectOf(payload);
  if (!sandbox) throw new HostingError("The Pollinations sandbox API returned an invalid sandbox.");
  return sandbox;
}

/** Deletes one sandbox. */
export async function deleteSandbox(id: string, options: HostingOptions): Promise<void> {
  await hostingRequest(`/alpha/e2b/v2/sandboxes/${encodeURIComponent(id)}`, { method: "DELETE" }, options);
}

/** Reads the raw log stream of one sandbox. */
export async function getSandboxLogs(id: string, options: HostingOptions): Promise<string> {
  return hostingText(
    `/alpha/e2b/sandboxes/${encodeURIComponent(id)}/logs`,
    { method: "GET", headers: { Accept: "text/plain" } },
    options,
  );
}

/** Reads the E2B metrics payload for one sandbox. */
export async function getSandboxMetrics(id: string, options: HostingOptions): Promise<string> {
  return hostingText(
    `/alpha/e2b/sandboxes/${encodeURIComponent(id)}/metrics`,
    { method: "GET" },
    options,
  );
}

/** Pauses one sandbox, stopping its compute until it is resumed. */
export async function pauseSandbox(id: string, options: HostingOptions): Promise<void> {
  await hostingText(
    `/alpha/e2b/sandboxes/${encodeURIComponent(id)}/pause`,
    { method: "POST" },
    options,
  );
}

/** Extends one sandbox lease to `timeout` seconds from now. */
export async function setSandboxTimeout(
  id: string,
  timeout: number,
  options: HostingOptions,
): Promise<void> {
  await hostingText(
    `/alpha/e2b/sandboxes/${encodeURIComponent(id)}/timeout`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeout }),
    },
    options,
  );
}

type HostingResponse = { response: Response; text: string };

async function hostingFetch(
  path: string,
  init: RequestInit,
  options: HostingOptions,
): Promise<HostingResponse> {
  await options.pace?.(options.signal);
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${stripTrailingSlashes(options.baseUrl)}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        Accept: "application/json",
        ...init.headers,
      },
      signal: options.signal ?? AbortSignal.timeout(30_000),
    });
    return { response, text: await response.text() };
  } catch (error) {
    throw new HostingError(`Could not reach the Pollinations hosting API: ${(error as Error).message}`);
  }
}

async function hostingRequest(
  path: string,
  init: RequestInit,
  options: HostingOptions,
): Promise<unknown> {
  const { response, text } = await hostingFetch(path, init, options);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new HostingError("The Pollinations hosting API returned an invalid JSON response.");
  }
  if (payload === null) {
    throw new HostingError("The Pollinations hosting API returned an invalid JSON response.");
  }
  if (!response.ok) {
    throw new HostingError(
      hostingFailure(response.status, objectOf(payload)),
      response.status,
      text,
    );
  }
  return payload;
}

async function hostingText(
  path: string,
  init: RequestInit,
  options: HostingOptions,
): Promise<string> {
  const { response, text } = await hostingFetch(path, init, options);
  if (!response.ok) {
    throw new HostingError(
      hostingFailure(response.status, parseObject(text)),
      response.status,
      text,
    );
  }
  return text;
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    return objectOf(JSON.parse(text));
  } catch {
    return null;
  }
}

function hostingFailure(status: number, payload: Record<string, unknown> | null): string {
  const error = objectOf(payload?.error);
  const message =
    textOf(error, "message") ??
    textOf(payload, "message") ??
    (typeof payload?.error === "string" ? payload.error : null);
  const code = textOf(error, "code") ?? textOf(payload, "code");
  const fixUrl = textOf(error, "fixUrl") ?? textOf(payload, "fixUrl");
  const prefix = `Pollinations hosting request failed (${status}${code ? ` ${code}` : ""})`;
  const guidance =
    status === 403
      ? " The key needs the account:machines scope; run `--login` again with it."
      : "";
  const fix = fixUrl ? ` Fix: ${fixUrl}` : "";
  return `${prefix}${message ? `: ${message}` : ""}.${guidance}${fix}`;
}

function isSite(value: unknown): value is Site {
  const site = objectOf(value);
  return (
    textOf(site, "name") !== null &&
    textOf(site, "url") !== null &&
    textOf(site, "createdAt") !== null &&
    (typeof site?.publishedAt === "string" || site?.publishedAt === null) &&
    typeof site?.blocked === "boolean"
  );
}

function objectOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function textOf(payload: Record<string, unknown> | null | undefined, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
