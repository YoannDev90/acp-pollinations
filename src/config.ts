import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

import { DEFAULT_MEDIA_BASE_URL } from "./media.js";
import { stripTrailingSlashes } from "./net.js";
import {
  findSettingsFile,
  readSettingsFile,
  readSettingsFileAt,
} from "./settings-file.js";

/** Default Pollinations API base URL (OpenAI-compatible). */
export const DEFAULT_BASE_URL = "https://gen.pollinations.ai";

/** Default account/authorization host used by the native device login. */
export const DEFAULT_AUTH_BASE_URL = "https://enter.pollinations.ai";

/**
 * Publishable App Key shipped with the agent.
 *
 * A `pk_` key is public: it only attributes BYOP consent screens and traffic.
 * Users can override it, or set `POLLINATIONS_APP_KEY=none` to opt out.
 */
export const DEFAULT_APP_KEY = "pk_SensSW4pQOlUvr10";

/** Scopes requested by the device flow; generation itself needs none. */
export const DEFAULT_AUTH_SCOPE = "profile usage";

/** How prompt-cache markers are selected. */
export type PromptCachingMode = "auto" | "off" | "on";

/** Accepted values for {@link AgentConfig.promptCaching}. */
export const PROMPT_CACHING_VALUES: readonly PromptCachingMode[] = ["auto", "off", "on"];

/** Default coding model. Open to everyone, metered in pollen; supports tools. */
export const DEFAULT_MODEL = "z-ai/glm-5.3-flash";

/** Default ceiling on model requests inside a single prompt turn; `0` is unlimited. */
export const DEFAULT_MAX_TURN_REQUESTS = 0;

/**
 * Prompt tokens at or above which a session's transcript is summarised and
 * replaced. Chosen well under typical context windows, so a long session keeps
 * working instead of quietly paying for its whole history on every turn.
 */
export const DEFAULT_COMPACTION_THRESHOLD_TOKENS = 0;

/**
 * Session modes a session can start in, in the order clients list them.
 *
 * Owned here rather than in the agent so `default_mode` is validated against
 * the same ids the protocol advertises: a typo in the settings file degrades
 * to `build` instead of reaching a client as an unknown mode.
 */
export const MODE_VALUES = ["build", "plan", "ask"] as const;

/** Reasoning efforts a session can start at; see {@link MODE_VALUES}. */
export const REASONING_VALUES = ["none", "low", "medium", "high"] as const;

/** Resolved runtime configuration for the agent. */
export type AgentConfig = {
  /** Pollinations secret key (`sk_...`). */
  apiKey: string;
  /** API base URL, without a trailing slash. */
  baseUrl: string;
  /** Model ID used for every request in a session. */
  model: string;
  /**
   * Additional compatible models tried by Pollinations when the primary
   * model hits a retryable upstream failure. At most three entries.
   */
  modelFallbacks?: string[];
  /** How stable-prefix prompt caching is selected; `auto` by default. */
  promptCaching?: PromptCachingMode;
  /** Account/authorization host for the native device login. */
  authBaseUrl?: string;
  /** Publishable App Key sent as the device-flow `client_id`. */
  appKey?: string;
  /** Scopes requested during the device flow. */
  authScope?: string;
  /** Credentials file written by the native device login. */
  credentialsFile?: string;
  /** Upload host for generated and user media. */
  mediaBaseUrl?: string;
  /** Hosted MCP preset ids, resolved against the public catalogue. */
  mcpPresets?: string[];
  /** Minimum delay between Pollinations request starts, in milliseconds. */
  requestIntervalMs: number;
  /** Maximum number of model requests within one prompt turn. */
  maxTurnRequests: number;
  /**
   * Directory holding persisted sessions, so `session/load` can restore a
   * thread after the agent process restarts. Omit to keep sessions in memory
   * only, which is what tests do.
   */
  sessionsDir?: string;
  /**
   * Prompt tokens at or above which the transcript is summarised and replaced.
   * `0` selects auto (85% of the model's context window); a negative value
   * disables compaction.
   */
  compactionThresholdTokens: number;
  /**
   * `ask` prompts the client before mutating the workspace, `allow` skips
   * permission requests entirely (useful for CI and demos).
   */
  permissionMode: "ask" | "allow";
  /**
   * Mode a new session starts in. Validated against {@link MODE_VALUES} when
   * the settings are resolved, so an unknown value in the file becomes
   * `build` rather than a mode no client knows.
   */
  defaultMode: (typeof MODE_VALUES)[number];
  /** Reasoning effort a new session starts at; see {@link defaultMode}. */
  defaultReasoning: (typeof REASONING_VALUES)[number];
  /**
   * MCP servers configured in the settings file, in addition to whatever the
   * client passes to `session/new`.
   *
   * Entries stay unvalidated here — `connectMcpServers` is what decides which
   * shapes are usable — so a bad entry costs one session its tools rather
   * than the whole configuration.
   */
  mcpServers?: Array<Record<string, unknown>>;
  /**
   * The editable settings file: the first candidate that parses under the
   * home directory, or the path `/config` creates one at.
   *
   * `undefined` only for a configuration assembled by hand, where there is no
   * home directory to derive a path from.
   */
  settingsFile?: string;
  /**
   * Directories searched for Agent Skills, each holding `<skill>/SKILL.md`.
   *
   * `undefined` uses the defaults — the session's own roots plus the user's
   * home — and an empty list disables skill discovery entirely, which is what
   * a test or a locked-down deployment wants.
   */
  skillRoots?: string[];
};

/**
 * Overrides for `resolveConfig` and `resolveApiKey`.
 *
 * Both default to the real process environment and the real home directory;
 * tests pass `env` so a key or a home path never has to be present on the
 * machine running them.
 */
export type ResolveConfigOptions = {
  /** Environment to read. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Explicit credentials file, defaults to `$POLLINATIONS_HOME/credentials.json`. */
  credentialsFile?: string;
  /**
   * Settings file already resolved, so a caller that knows the path — the
   * agent does, from {@link AgentConfig} — reads exactly that file instead of
   * re-probing a home directory that may have gained another candidate since.
   *
   * `undefined` keeps the home probe; a caller with no home to probe (a test
   * with a hand-built config) leaves it unset *and* skips the read entirely.
   */
  settingsFile?: string;
};

/**
 * The agent's home directory: `POLLINATIONS_HOME`, else `~/.pollinations`.
 *
 * One definition, because every reader — credentials, settings, sessions,
 * logs — has to agree on it, and a divergence would make a file that exists
 * invisible to the code that is supposed to read it.
 */
function homeDir(env: NodeJS.ProcessEnv): string {
  return env.POLLINATIONS_HOME?.trim() || join(homedir(), ".pollinations");
}

/**
 * The settings record a resolution should read: the file already named, or
 * the first candidate under the home directory.
 *
 * One definition so the key, the session defaults, and `/config` cannot end
 * up describing three different files.
 */
async function settingsRecord(
  options: ResolveConfigOptions,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  if (options.settingsFile !== undefined)
    return readSettingsFileAt(options.settingsFile);
  return readSettingsFile(homeDir(env));
}

/**
 * Reads a Pollinations API key.
 *
 * Order: `POLLINATIONS_API_KEY`, then the config file, then the native login's
 * credentials file. Returns an empty string when no source yields a key, so
 * callers can decide how to report the problem — the agent starts without one
 * and fails at `session/new`, rather than dying at boot.
 */
export async function resolveApiKey(
  options: ResolveConfigOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;

  const fromEnv = env.POLLINATIONS_API_KEY?.trim();
  if (fromEnv) return fromEnv;

  const home = homeDir(env);

  // Config file (editable) takes precedence over the credentials file.
  // `api_key` is the documented spelling; `apiKey` and `pollinations_api_key`
  // are kept because released configurations already use them.
  const configFile = await settingsRecord(options, env);
  const fromConfig =
    configFile.api_key ?? configFile.apiKey ?? configFile.pollinations_api_key;
  if (typeof fromConfig === "string" && fromConfig.trim())
    return fromConfig.trim();

  const credentialsFile =
    options.credentialsFile ?? join(home, "credentials.json");

  try {
    const parsed: unknown = JSON.parse(await readFile(credentialsFile, "utf8"));
    if (typeof parsed === "object" && parsed !== null) {
      const apiKey = (parsed as { apiKey?: unknown }).apiKey;
      if (typeof apiKey === "string" && apiKey.trim()) return apiKey.trim();
    }
  } catch {
    // Missing or unreadable credentials are not fatal here; the caller reports.
  }

  return "";
}

/**
 * First of `candidates` that is a string or a number, rendered as text.
 *
 * The config file is `Record<string, unknown>`, so a value could be anything.
 * Stringifying blindly would turn a typo'd object into `"[object Object]"` and
 * hand `parseInt` a `NaN` it has to recover from; non-scalars are skipped
 * instead, which leaves the caller on its default.
 */
function scalarOption(...candidates: unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" || typeof candidate === "number") {
      return String(candidate);
    }
  }
  return undefined;
}

/**
 * Skill roots pinned by the operator, or `undefined` for the defaults.
 *
 * The environment wins over the config file, and a present-but-empty value
 * means "discover nothing" rather than "fall back": turning skills off has to
 * be possible without unsetting everything else.
 */
function skillRootsOption(
  env: NodeJS.ProcessEnv,
  configFile: Record<string, unknown>,
): string[] | undefined {
  const fromEnv = env.ACP_SKILL_ROOTS;
  if (fromEnv !== undefined) return splitRoots(fromEnv);

  const raw = configFile.skill_roots ?? configFile.skillRoots;
  if (typeof raw === "string") return splitRoots(raw);
  if (Array.isArray(raw)) {
    const roots: string[] = [];
    for (const candidate of raw as unknown[]) {
      if (typeof candidate === "string" && candidate.trim())
        roots.push(candidate.trim());
    }
    return roots;
  }
  return undefined;
}

/** Splits a path-list on the platform delimiter, dropping empty entries. */
function splitRoots(value: string): string[] {
  return value
    .split(delimiter)
    .map((root) => root.trim())
    .filter(Boolean);
}

/** A known session mode, or `build` when the configured value is not one. */
function pickMode(value: string): (typeof MODE_VALUES)[number] {
  for (const mode of MODE_VALUES) if (mode === value) return mode;
  return "build";
}

/** A known reasoning effort, or `medium` when the configured value is not one. */
function pickReasoning(value: string): (typeof REASONING_VALUES)[number] {
  for (const level of REASONING_VALUES) if (level === value) return level;
  return "medium";
}

/**
 * MCP servers listed in the settings file, or `undefined` when there are none.
 *
 * Non-object entries are dropped here so the count in the startup log is the
 * number `connectMcpServers` will actually attempt: a string in a list of
 * servers is a typo, and skipping it later would only hide it.
 */
function mcpServersOption(
  configFile: Record<string, unknown>,
): Array<Record<string, unknown>> | undefined {
  const raw = configFile.mcp_servers ?? configFile.mcpServers;
  if (!Array.isArray(raw)) return undefined;
  const servers = (raw as unknown[]).filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
  return servers.length > 0 ? servers : undefined;
}

/**
 * A comma-separated model list, with duplicates and blanks removed.
 *
 * The API accepts at most four ids in one request, so the caller keeps three
 * fallbacks after the primary.
 */
function modelListOption(
  env: NodeJS.ProcessEnv,
  configFile: Record<string, unknown>,
): string[] | undefined {
  const fromEnv = env.POLLINATIONS_MODEL_FALLBACKS;
  const raw =
    fromEnv !== undefined
      ? fromEnv
      : scalarOption(configFile.model_fallbacks, configFile.modelFallbacks);
  if (raw === undefined) return undefined;

  const seen = new Set<string>();
  const models: string[] = [];
  for (const entry of raw.split(",")) {
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    if (models.length === 3) break;
  }
  return models;
}

/** Hosted MCP presets; an empty value disables them, absent keeps none. */
function mcpPresetOption(
  env: NodeJS.ProcessEnv,
  configFile: Record<string, unknown>,
): string[] | undefined {
  const raw =
    env.POLLINATIONS_MCP_PRESETS !== undefined
      ? env.POLLINATIONS_MCP_PRESETS
      : scalarOption(configFile.mcp_presets, configFile.mcpPresets);
  if (raw === undefined) return undefined;
  const seen = new Set<string>();
  const presets: string[] = [];
  for (const entry of raw.split(",")) {
    const id = entry.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    presets.push(id);
  }
  return presets;
}

/** The publishable App Key, with an explicit `none` opt-out. */
function appKeyOption(
  env: NodeJS.ProcessEnv,
  configFile: Record<string, unknown>,
): string | undefined {
  const raw =
    env.POLLINATIONS_APP_KEY ??
    scalarOption(configFile.app_key, configFile.appKey);
  if (raw === undefined) return DEFAULT_APP_KEY;

  const value = raw.trim();
  if (!value || value === "none" || value === "off") return undefined;
  return value;
}

/** A configured auth string, falling back to its default. */
function authStringOption(
  env: NodeJS.ProcessEnv,
  configFile: Record<string, unknown>,
  envName: string,
  keys: readonly string[],
  fallback: string,
): string {
  const raw =
    env[envName] ??
    scalarOption(...keys.map((key) => configFile[key]));
  return raw?.trim() || fallback;
}

/** A known prompt-caching mode, or `auto` when the configured value is not one. */
function pickPromptCaching(value: string): PromptCachingMode {
  for (const mode of PROMPT_CACHING_VALUES) if (mode === value) return mode;
  return "auto";
}

/** Pure resolution of environment-driven fields, given an already-resolved key. */
export function resolveEnvConfig(
  env: NodeJS.ProcessEnv,
  apiKey: string,
  configFile: Record<string, unknown> = {},
): AgentConfig {
  const permissionMode =
    (env.ACP_PERMISSION_MODE?.trim() ||
      (typeof configFile.permission_mode === "string"
        ? configFile.permission_mode.trim()
        : "") ||
      (typeof configFile.permissionMode === "string"
        ? configFile.permissionMode.trim()
        : "")) === "allow"
      ? "allow"
      : "ask";

  const maxTurnRequests = Number.parseInt(
    env.ACP_MAX_TURN_REQUESTS ??
      scalarOption(configFile.max_turn_requests, configFile.maxTurnRequests) ??
      "0",
    10,
  );
  const compactionTokens = Number.parseInt(
    env.ACP_COMPACTION_THRESHOLD_TOKENS ??
      scalarOption(
        configFile.compaction_threshold_tokens,
        configFile.compactionThresholdTokens,
      ) ??
      "",
    10,
  );
  const requestInterval = Number.parseInt(
    env.POLLINATIONS_REQUEST_INTERVAL_MS ??
      scalarOption(configFile.request_interval_ms, configFile.requestIntervalMs) ??
      "0",
    10,
  );
  const home = homeDir(env);

  const skillRoots = skillRootsOption(env, configFile);
  const mcpServers = mcpServersOption(configFile);

  const defaultMode = pickMode(
    env.ACP_DEFAULT_MODE?.trim() ||
      scalarOption(configFile.default_mode, configFile.defaultMode) ||
      "",
  );
  const defaultReasoning = pickReasoning(
    env.ACP_DEFAULT_REASONING?.trim() ||
      scalarOption(configFile.default_reasoning, configFile.defaultReasoning) ||
      "",
  );

  const baseUrl =
    env.POLLINATIONS_BASE_URL?.trim() ||
    (typeof configFile.base_url === "string"
      ? configFile.base_url.trim()
      : "") ||
    (typeof configFile.baseUrl === "string" ? configFile.baseUrl.trim() : "") ||
    DEFAULT_BASE_URL;

  const modelFallbacks = modelListOption(env, configFile);
  const promptCaching = pickPromptCaching(
    env.POLLINATIONS_PROMPT_CACHING?.trim() ||
      scalarOption(configFile.prompt_caching, configFile.promptCaching) ||
      "",
  );
  const authBaseUrl = authStringOption(
    env,
    configFile,
    "POLLINATIONS_AUTH_BASE_URL",
    ["auth_base_url", "authBaseUrl"],
    DEFAULT_AUTH_BASE_URL,
  );
  const appKey = appKeyOption(env, configFile);
  const authScope = authStringOption(
    env,
    configFile,
    "POLLINATIONS_AUTH_SCOPE",
    ["auth_scope", "authScope"],
    DEFAULT_AUTH_SCOPE,
  );
  const mcpPresets = mcpPresetOption(env, configFile);
  const mediaBaseUrl = authStringOption(
    env,
    configFile,
    "POLLINATIONS_MEDIA_BASE_URL",
    ["media_base_url", "mediaBaseUrl"],
    DEFAULT_MEDIA_BASE_URL,
  );

  const model =
    env.POLLINATIONS_MODEL?.trim() ||
    (typeof configFile.model === "string" ? configFile.model.trim() : "") ||
    DEFAULT_MODEL;

  return {
    apiKey,
    baseUrl: stripTrailingSlashes(baseUrl),
    model,
    ...(modelFallbacks !== undefined ? { modelFallbacks } : {}),
    promptCaching,
    authBaseUrl: stripTrailingSlashes(authBaseUrl),
    ...(appKey !== undefined ? { appKey } : {}),
    authScope,
    mediaBaseUrl: stripTrailingSlashes(mediaBaseUrl),
    ...(mcpPresets !== undefined ? { mcpPresets } : {}),
    requestIntervalMs:
      Number.isFinite(requestInterval) && requestInterval >= 0 ? requestInterval : 0,
    credentialsFile: join(home, "credentials.json"),
    maxTurnRequests:
      Number.isFinite(maxTurnRequests) && maxTurnRequests >= 0
        ? maxTurnRequests
        : DEFAULT_MAX_TURN_REQUESTS,
    sessionsDir: join(home, "sessions"),
    // Any finite value is honoured: `0` means auto, and any negative value
    // disables compaction. Only an unparseable value falls back to the default.
    compactionThresholdTokens: Number.isFinite(compactionTokens)
      ? compactionTokens
      : DEFAULT_COMPACTION_THRESHOLD_TOKENS,
    permissionMode,
    defaultMode,
    defaultReasoning,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(skillRoots !== undefined ? { skillRoots } : {}),
  };
}

/** Resolves the full agent configuration from the environment. */
export async function resolveConfig(
  options: ResolveConfigOptions = {},
): Promise<AgentConfig> {
  const env = options.env ?? process.env;
  const home = homeDir(env);
  const configFile = await settingsRecord(options, env);
  const apiKey = await resolveApiKey(options);
  const config = resolveEnvConfig(env, apiKey, configFile);
  // Resolved, never created: starting the agent must not write to the disk,
  // and `/config` is the one that materialises the file when it is missing.
  config.settingsFile = options.settingsFile ?? (await findSettingsFile(home));

  process.stderr.write(
    `Pollinations: config baseUrl=${config.baseUrl} model=${config.model} ` +
      `fallbacks=${config.modelFallbacks?.length ?? 0} promptCaching=${config.promptCaching} ` +
      `authBaseUrl=${config.authBaseUrl} appKey=${config.appKey ? "configured" : "none"} ` +
      `maxTurnRequests=${config.maxTurnRequests} compactionThreshold=${config.compactionThresholdTokens} ` +
      `permissionMode=${config.permissionMode} sessionsDir=${config.sessionsDir} ` +
      `defaultMode=${config.defaultMode} defaultReasoning=${config.defaultReasoning} ` +
      `settingsFile=${config.settingsFile} mcpServers=${config.mcpServers?.length ?? 0} ` +
      `skillRoots=${
        config.skillRoots === undefined
          ? "auto"
          : config.skillRoots.length === 0
            ? "off"
            : config.skillRoots.join(delimiter)
      } ` +
      `apiKey=${config.apiKey ? "present" : "missing"}\n`,
  );

  return config;
}

/**
 * The session-scoped settings a new session should start from, re-read from
 * the settings file.
 *
 * The file is the user's: editing it has to reach the next session without a
 * restart, so `session/new` asks again instead of trusting the startup
 * snapshot. A home with no readable settings keeps the startup values — that
 * is also what a corrupt file degrades to, since both look like "nothing to
 * read" and neither may fail a session that is only opening.
 */
export async function resolveSessionDefaults(
  base: AgentConfig,
  options: ResolveConfigOptions = {},
): Promise<
  Pick<AgentConfig, "model" | "defaultMode" | "defaultReasoning" | "mcpServers">
> {
  const path = options.settingsFile ?? base.settingsFile;
  // No resolved file means there is no file layer to apply. A configuration
  // assembled by hand has no home directory behind it, and probing the real
  // one from a test would let a developer's own `config-acp` decide what a
  // session starts with.
  if (path === undefined) return sessionDefaultsOf(base);

  const configFile = await readSettingsFileAt(path);
  if (Object.keys(configFile).length === 0) return sessionDefaultsOf(base);

  return sessionDefaultsOf(
    resolveEnvConfig(options.env ?? process.env, base.apiKey, configFile),
  );
}

/** The four settings a session opens with; the rest are fixed for the process. */
function sessionDefaultsOf(
  config: AgentConfig,
): Pick<
  AgentConfig,
  "model" | "defaultMode" | "defaultReasoning" | "mcpServers"
> {
  return {
    model: config.model,
    defaultMode: config.defaultMode,
    defaultReasoning: config.defaultReasoning,
    ...(config.mcpServers !== undefined
      ? { mcpServers: config.mcpServers }
      : {}),
  };
}

/**
 * One line per setting: the effective value and where it comes from.
 *
 * `/settings` prints these so a user can tell an environment override from a
 * file value from a default *before* editing anything — the point of showing
 * the file is knowing which key will actually change behaviour. The key never
 * appears: a transcript is persisted, and "present" is all anyone needs.
 */
export async function describeSettings(
  options: ResolveConfigOptions = {},
): Promise<string[]> {
  const env = options.env ?? process.env;
  const file = await settingsRecord(options, env);
  const config = resolveEnvConfig(env, await resolveApiKey(options), file);

  const rows: ReadonlyArray<{
    label: string;
    value: string;
    /** Environment variable that overrides the file, when there is one. */
    variable?: string;
    /** Settings-file keys that satisfy the setting, in spelling order. */
    keys: readonly string[];
    /** An empty variable still counts as an override (skill roots). */
    emptyOverrides?: boolean;
  }> = [
    {
      label: "api_key",
      value: config.apiKey ? "present" : "missing",
      variable: "POLLINATIONS_API_KEY",
      keys: ["api_key", "apiKey", "pollinations_api_key"],
    },
    {
      label: "model",
      value: config.model,
      variable: "POLLINATIONS_MODEL",
      keys: ["model"],
    },
    {
      label: "base_url",
      value: config.baseUrl,
      variable: "POLLINATIONS_BASE_URL",
      keys: ["base_url", "baseUrl"],
    },
    {
      label: "model_fallbacks",
      value: config.modelFallbacks?.length
        ? config.modelFallbacks.join(", ")
        : "none",
      variable: "POLLINATIONS_MODEL_FALLBACKS",
      keys: ["model_fallbacks", "modelFallbacks"],
      emptyOverrides: true,
    },
    {
      label: "prompt_caching",
      // resolveEnvConfig always fills this in; the assertion keeps the row a string.
      value: config.promptCaching as PromptCachingMode,
      variable: "POLLINATIONS_PROMPT_CACHING",
      keys: ["prompt_caching", "promptCaching"],
    },
    {
      label: "auth_base_url",
      value: config.authBaseUrl as string,
      variable: "POLLINATIONS_AUTH_BASE_URL",
      keys: ["auth_base_url", "authBaseUrl"],
    },
    {
      label: "app_key",
      value: config.appKey ?? "none",
      variable: "POLLINATIONS_APP_KEY",
      keys: ["app_key", "appKey"],
      emptyOverrides: true,
    },
    {
      label: "auth_scope",
      value: config.authScope as string,
      variable: "POLLINATIONS_AUTH_SCOPE",
      keys: ["auth_scope", "authScope"],
    },
    {
      label: "media_base_url",
      value: config.mediaBaseUrl as string,
      variable: "POLLINATIONS_MEDIA_BASE_URL",
      keys: ["media_base_url", "mediaBaseUrl"],
    },
    {
      label: "permission_mode",
      value: config.permissionMode,
      variable: "ACP_PERMISSION_MODE",
      keys: ["permission_mode", "permissionMode"],
    },
    {
      label: "max_turn_requests",
      value: String(config.maxTurnRequests),
      variable: "ACP_MAX_TURN_REQUESTS",
      keys: ["max_turn_requests", "maxTurnRequests"],
    },
    {
      label: "compaction_threshold_tokens",
      value: String(config.compactionThresholdTokens),
      variable: "ACP_COMPACTION_THRESHOLD_TOKENS",
      keys: ["compaction_threshold_tokens", "compactionThresholdTokens"],
    },
    {
      label: "default_mode",
      value: config.defaultMode,
      variable: "ACP_DEFAULT_MODE",
      keys: ["default_mode", "defaultMode"],
    },
    {
      label: "default_reasoning",
      value: config.defaultReasoning,
      variable: "ACP_DEFAULT_REASONING",
      keys: ["default_reasoning", "defaultReasoning"],
    },
    {
      label: "skill_roots",
      value:
        config.skillRoots === undefined
          ? "auto"
          : config.skillRoots.length === 0
            ? "off"
            : config.skillRoots.join(delimiter),
      variable: "ACP_SKILL_ROOTS",
      keys: ["skill_roots", "skillRoots"],
      emptyOverrides: true,
    },
    {
      label: "request_interval_ms",
      value: String(config.requestIntervalMs),
      variable: "POLLINATIONS_REQUEST_INTERVAL_MS",
      keys: ["request_interval_ms", "requestIntervalMs"],
    },
    {
      label: "mcp_presets",
      value: config.mcpPresets?.length ? config.mcpPresets.join(", ") : "none",
      variable: "POLLINATIONS_MCP_PRESETS",
      keys: ["mcp_presets", "mcpPresets"],
      emptyOverrides: true,
    },
    {
      label: "mcp_servers",
      value: `${config.mcpServers?.length ?? 0} configured`,
      keys: ["mcp_servers", "mcpServers"],
    },
  ];

  return rows.map((row) => {
    const source = settingSource(row, env, file);
    return `${row.label.padEnd(28)} ${row.value}  [${source}]`;
  });
}

/** `env: NAME`, `file`, or `default` — the layer the value was taken from. */
function settingSource(
  row: { variable?: string; keys: readonly string[]; emptyOverrides?: boolean },
  env: NodeJS.ProcessEnv,
  file: Record<string, unknown>,
): string {
  const raw = row.variable === undefined ? undefined : env[row.variable];
  const fromEnv =
    row.variable !== undefined &&
    (row.emptyOverrides ? raw !== undefined : Boolean(raw?.trim()));
  if (fromEnv && row.variable !== undefined) return `env: ${row.variable}`;
  if (row.keys.some((key) => file[key] !== undefined)) return "file";
  return "default";
}
