import type { McpServerConfig } from "./index.js";

/** One entry of the public hosted MCP catalogue. */
export type McpPreset = {
  id: string;
  name: string;
  description?: string;
  url: string;
  alpha?: boolean;
};

export type McpPresetOptions = {
  baseUrl: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
};

/**
 * Resolves preset ids against the hosted catalogue.
 *
 * A catalogue outage must not disconnect a session, so an unreachable or
 * malformed catalogue falls back to the documented `/mcp/<id>` URL shape.
 * An unknown id then costs one failed MCP handshake, which the regular MCP
 * path already degrades to "no tools from that server".
 */
export async function resolveMcpPresets(
  ids: readonly string[],
  options: McpPresetOptions,
): Promise<McpServerConfig[]> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const catalogue = await fetchCatalogue(options);
  const byId = new Map(catalogue.map((preset) => [preset.id, preset]));

  return unique.map((id) => {
    const preset = byId.get(id);
    return {
      type: "http",
      name: `pollinations-${id}`,
      url: preset?.url ?? `${options.baseUrl.replace(/\/+$/, "")}/mcp/${id}`,
      ...(options.apiKey ? { headers: { Authorization: `Bearer ${options.apiKey}` } } : {}),
    };
  });
}

async function fetchCatalogue(options: McpPresetOptions): Promise<McpPreset[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/, "")}/mcp`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: options.signal ?? AbortSignal.timeout(5_000),
    });
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    const data =
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as { data?: unknown }).data
        : null;
    return Array.isArray(data) ? data.filter(isPreset) : [];
  } catch {
    return [];
  }
}

function isPreset(value: unknown): value is McpPreset {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === "string" &&
    typeof entry.name === "string" &&
    typeof entry.url === "string"
  );
}
