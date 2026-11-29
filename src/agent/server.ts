import { randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  methods,
} from "@agentclientprotocol/sdk";
import type {
  AgentApp,
  AgentContext,
  AuthMethod,
  ClientCapabilities,
  ContentBlock,
  SessionConfigOption,
  PromptResponse,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk";

import type { AgentConfig, ResolveConfigOptions } from "../config.js";
import {
  MODE_VALUES,
  REASONING_VALUES,
  describeSettings,
  resolveApiKey,
  resolveSessionDefaults,
} from "../config.js";
import { ensureSettingsFile, openSettingsFile } from "../settings-file.js";
import type { OpenSettingsResult } from "../settings-file.js";
import { LlmError, PollinationsLlm, pollinationsErrorCode } from "../llm.js";
import type { LlmMessage, LlmToolCall } from "../llm.js";
import {
  FALLBACK_MODELS,
  MODEL_CONFIG_ID,
  MODEL_CATALOG_TTL_MS,
  buildModelOption,
  canonicalModelId,
  fetchModelCatalog,
  isKnownModel,
  modelRequestId,
  supportsPromptCaching,
} from "../models.js";
import type { CatalogModel } from "../models.js";
import {
  MEDIA_CATEGORIES,
  fetchMediaCatalog,
  formatMediaCatalog,
  parseMediaCategory,
} from "../media-catalog.js";
import { fetchModelStatus, formatModelStatus } from "../model-status.js";
import {
  fetchAccountReport,
  fetchConnections,
  fetchQuestReport,
  formatAccountReport,
  formatQuestReport,
  formatConnections,
} from "../account.js";
import { createSessionStore } from "../sessions/index.js";
import type { PersistedSession } from "../sessions/index.js";
import {
  LLM_TOOLS,
  TOOL_DEFINITIONS,
  ToolError,
  executeTool,
} from "../tools/index.js";
import {
  historyReplayUpdates,
  promptToModelContent,
  promptToText,
  rebaseHistory,
  systemMessage,
} from "../messages.js";
import {
  defaultSkillRoots,
  discoverSkills,
  findSkill,
  isSkillCommandName,
  readSkillBody,
  renderSkillInvocation,
  skillCommandDescription,
} from "../skills.js";
import type { Skill } from "../skills.js";
import { shouldCompact, summarizeTranscript } from "../compaction.js";
import { connectionKey, createNotifier } from "../connection.js";
import type { SessionState } from "./session-state.js";
import { isReplayableUpdate } from "../sessions/index.js";
import { createSessionState } from "./session-state.js";
import type {
  ToolContext,
  ToolExecutionResult,
  ToolName,
} from "../tools/index.js";
import { connectMcpServers, mergeMcpBindings } from "../mcp/index.js";
import type { McpServerConfig } from "../mcp/index.js";
import { resolveMcpPresets } from "../mcp/presets.js";
import { createRequestPacer } from "../net.js";

/** ACP machine name for the agent, stable across releases: clients key on it. */
export const AGENT_NAME = "pollinations";
/** Human-readable title shown in client UIs and in every log line. */
export const AGENT_TITLE = "Pollinations";
/**
 * Version reported in `initialize` and the startup banner.
 *
 * Bumped together with `version` in `package.json` — see the versioning
 * policy in CONTRIBUTING.md; nothing checks the pair automatically.
 */
export const AGENT_VERSION = "2.0.3";

export { promptToText } from "../messages.js";

/** Config option id for the reasoning/thought-level selector. */
const REASONING_CONFIG_ID = "reasoning";

/** Config option id for the per-session automatic-compaction toggle. */
const COMPACTION_CONFIG_ID = "compaction";

/**
 * The single ACP authentication method this agent advertises.
 *
 * Typed as an `agent` method (the ACP default): the client asks the agent to
 * authenticate, and the agent reloads the key from the machine. The secret
 * never crosses the ACP connection.
 */
const AUTH_METHOD_ID = "pollinations-api-key";

/** Terminal method id; the client runs the agent with `--login` itself. */
const TERMINAL_AUTH_METHOD_ID = "pollinations-terminal-login";

/**
 * How long `shutdown()` waits for an aborted turn to unwind before writing
 * the transcript itself, in milliseconds.
 *
 * The turn's own `finally` writes the same file, and the store writes through
 * one shared temp path, so the two must not overlap. A turn that ignores the
 * abort for longer than this is persisted anyway: a possibly stale transcript
 * beats a wind-down that never finishes.
 */
const TURN_SETTLE_MS = 1_000;

const REASONING_TEXT: Record<(typeof REASONING_VALUES)[number], string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
};

/**
 * Display names for every effort `config.ts` accepts.
 *
 * Built from the validated ids rather than listed twice, so a level added to
 * the settings file is advertised here without a second edit to forget.
 */
const REASONING_LEVELS: ReadonlyArray<{ value: string; name: string }> =
  REASONING_VALUES.map((value) => ({ value, name: REASONING_TEXT[value] }));

const MODE_TEXT: Record<
  (typeof MODE_VALUES)[number],
  { name: string; description: string }
> = {
  build: { name: "Build", description: "Implement changes" },
  plan: { name: "Plan", description: "Plan without editing" },
  ask: { name: "Ask", description: "Answer questions" },
};

/** The modes a session can run in; see {@link REASONING_LEVELS}. */
const AVAILABLE_MODES: ReadonlyArray<{
  id: string;
  name: string;
  description: string;
}> = MODE_VALUES.map((id) => ({ id, ...MODE_TEXT[id] }));

/** What a slash command is handed when it runs. */
type SlashCommandContext = {
  session: SessionState;
  notify: Notifier;
  /** The single token after the command's name; empty when there is none. */
  arg: string;
  /** Aborted when the client cancels; `/compact` streams its summary under it. */
  signal: AbortSignal;
};

/** One entry of the slash-command table. */
type SlashCommand = {
  /** Shown by `/help` and in the `available_commands_update` notice. */
  description: string;
  /** Whether a token after the name belongs to this command at all. */
  takesArg: boolean;
  /** Produces the text sent back as the assistant's turn. */
  run: (context: SlashCommandContext) => string | Promise<string>;
};

/**
 * What {@link createPollinationsAgent} needs to run.
 *
 * Only `config` is required; the rest exist so tests can drive the agent
 * against a fake endpoint without touching the network, and so the catalogue
 * cache can be shortened to nothing.
 */
export type CreatePollinationsAgentOptions = {
  config: AgentConfig;
  /** Injected LLM, for tests. Defaults to a real Pollinations client. */
  llm?: PollinationsLlm;
  /** Injected `fetch`, used to read the model catalogue. Defaults to global. */
  fetchImpl?: typeof fetch;
  /**
   * How long a fetched model catalogue is reused. `0` refetches every time,
   * which is what the tests want.
   */
  catalogTtlMs?: number;
  /**
   * Overrides for reading the settings file, for tests.
   *
   * Defaults to the process environment and the real home directory, which
   * is what a deployed agent wants and what a test must not get: without
   * this, a developer's own `config-acp` would silently decide the model and
   * mode of every session a test opens.
   */
  settings?: ResolveConfigOptions;
  /**
   * Injected settings-file opener, for tests.
   *
   * Defaults to {@link openSettingsFile}, which would otherwise hand a real
   * editor (or `xdg-open`) a window on the machine running the test.
   */
  openSettings?: (path: string) => Promise<OpenSettingsResult>;
};

/**
 * The agent app plus the hook the entry point needs when the process goes away.
 *
 * `AgentApp` only knows about the protocol connection; it has no notion of
 * "the operating system is asking me to stop". `shutdown` is that notion:
 * abort in-flight turns, close MCP children, write the transcripts back.
 */
export type PollinationsAgentApp = AgentApp & { shutdown(): Promise<void> };

/**
 * Builds the ACP coding agent.
 *
 * The returned app speaks ACP v1 over any SDK stream (stdio in production,
 * in-process in tests) and drives Pollinations chat completions with a tool
 * loop over the session workspace.
 */
export function createPollinationsAgent(
  options: CreatePollinationsAgentOptions,
): PollinationsAgentApp {
  const { config } = options;
  // The LLM client requires a key, but `session/new` rejects before any request
  // is made when one is missing, so the agent can still answer `initialize` and
  // report a useful error instead of dying at startup.
  // Rebuilt by `authenticate` when the key was missing at startup; `logout`
  // keeps it so already-running sessions are not cut off mid-turn.
  const pace = createRequestPacer(config.requestIntervalMs);
  let llm: PollinationsLlm | null =
    options.llm ??
    (config.apiKey
      ? new PollinationsLlm({
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          model: config.model,
          pace,
        })
      : null);

  const sessions = new Map<string, SessionState>();
  // Starts false when the key is missing so `session/new` reports the same
  // auth-required error until the client calls `authenticate`.
  let authenticated = Boolean(config.apiKey);
  const clientCapabilities = new Map<string, ClientCapabilities | null>();
  const store = createSessionStore(config.sessionsDir);

  const catalogTtlMs = options.catalogTtlMs ?? MODEL_CATALOG_TTL_MS;
  let catalog: { at: number; models: CatalogModel[] } | null = null;

  /**
   * Model catalogue backing the picker, refreshed at most every `catalogTtlMs`.
   *
   * A catalogue failure is not fatal: the agent falls back to a small offline
   * list so `session/new` still returns a usable picker, and the session keeps
   * whatever model it already had.
   */
  async function modelCatalog(): Promise<CatalogModel[]> {
    const now = Date.now();
    if (catalog && now - catalog.at < catalogTtlMs) return catalog.models;

    try {
      const models = await fetchModelCatalog({
        baseUrl: config.baseUrl,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      catalog = { at: now, models };
      return models;
    } catch (error) {
      process.stderr.write(
        `${AGENT_TITLE}: model catalogue unavailable (${(error as Error).message}); ` +
          `offering the offline list\n`,
      );
      // Cache the fallback too, so a dead endpoint is not retried per session.
      const models = catalog?.models ?? [...FALLBACK_MODELS];
      catalog = { at: now, models };
      return models;
    }
  }

  /* ---------------------------------------------------------------- *
   * Settings
   * ---------------------------------------------------------------- */

  /** Opens the settings file; see {@link CreatePollinationsAgentOptions}. */
  const openSettings: (path: string) => Promise<OpenSettingsResult> =
    options.openSettings ?? ((path) => openSettingsFile(path));

  /**
   * Session-scoped settings for the session about to open, re-read from the
   * settings file.
   *
   * Editing the file has to reach the next session without a restart — that
   * is what makes the file worth editing — so `session/new` asks again
   * instead of trusting the startup snapshot. A home with no readable
   * settings, or one that turned corrupt since boot, keeps the values the
   * agent started with rather than failing a session over a file.
   */
  async function sessionDefaults(): Promise<
    Pick<
      AgentConfig,
      "model" | "defaultMode" | "defaultReasoning" | "mcpServers"
    >
  > {
    try {
      return await resolveSessionDefaults(config, settingsOptions());
    } catch (error) {
      /* v8 ignore start -- reading a settings file degrades to {} instead of throwing */
      process.stderr.write(
        `${AGENT_TITLE}: settings could not be re-read ` +
          `(${error instanceof Error ? error.message : String(error)}); keeping the startup values\n`,
      );
      return config;
      /* v8 ignore stop */
    }
  }

  /**
   * Whether this model request should carry a prompt-cache marker.
   *
   * `auto` only enables it when the whole fallback chain supports the field,
   * because Pollinations may route to any of those models.
   */
  function promptCachingFor(model: string): boolean {
    const mode = config.promptCaching ?? "auto";
    if (mode === "off") return false;
    if (mode === "on") return true;
    return [model, ...(config.modelFallbacks ?? [])].every(supportsPromptCaching);
  }

  /**
   * Settings reader bound to the file this configuration resolved at startup.
   *
   * The config's own path wins: it is the file the process actually probed,
   * so a session and `/config` cannot drift onto a different candidate than
   * the one the startup log named. The injection point is for tests, which
   * have no home directory to derive a path from.
   */
  function settingsOptions(): ResolveConfigOptions {
    const injected = options.settings ?? {};
    return config.settingsFile !== undefined
      ? { ...injected, settingsFile: config.settingsFile }
      : injected;
  }

  /* ---------------------------------------------------------------- *
   * Skills
   * ---------------------------------------------------------------- */

  /**
   * Skills visible to a session.
   *
   * Pinned roots replace the defaults rather than adding to them, so a
   * deployment that sets `skillRoots` gets exactly what it named — including
   * nothing at all. Discovery runs per session because the workspace roots
   * only exist once the client has opened one.
   */
  async function skillsForSession(roots: readonly string[]): Promise<Skill[]> {
    const scan = config.skillRoots ?? defaultSkillRoots(roots);
    const skills = await discoverSkills(scan);
    process.stderr.write(
      `${AGENT_TITLE}: skills discovered=${skills.length} roots=${scan.length}\n`,
    );
    return skills;
  }

  /**
   * Whether this connection may receive boolean config options.
   *
   * The capability is per connection, so it is captured on the session when it
   * opens and every later option payload follows that decision.
   */
  function clientSupportsBooleanConfig(ctx: { client: AgentContext }): boolean {
    const capabilities = clientCapabilities.get(connectionKey(ctx.client));
    return Boolean(capabilities?.session?.configOptions?.boolean);
  }

  /** Records conversation updates before forwarding them to the client. */
  function recordingNotifier(session: SessionState, notify: Notifier): Notifier {
    return async (update) => {
      if (isReplayableUpdate(update)) session.transcript.push(update);
      await notify(update);
    };
  }

  /** Replays the conversation, hiding compaction events from clients without support. */
  async function replayTranscript(
    session: SessionState,
    notify: Notifier,
    capabilities: ClientCapabilities | null,
  ): Promise<void> {
    for (const update of session.transcript) {
      const isCompaction =
        update.sessionUpdate === "compaction_update" ||
        update.sessionUpdate === "compaction_summary_chunk";
      if (isCompaction && !capabilities?.session?.compaction) continue;
      await notify(update);
    }
  }

  /* ---------------------------------------------------------------- *
   * Slash commands
   * ---------------------------------------------------------------- */

  /**
   * Every slash command, in one table.
   *
   * `/help`, the `available_commands_update` notification, and the dispatch in
   * the prompt handler are all derived from this, so a command cannot be
   * advertised without being implemented, or implemented without being
   * advertised. Handlers return the reply text; the plumbing around them —
   * replaying the user's prompt, echoing the answer, persisting — is shared
   * instead of being copied into every branch.
   */
  const mcpPresetServers = async (): Promise<McpServerConfig[]> => {
    if (!config.mcpPresets?.length) return [];
    return resolveMcpPresets(config.mcpPresets, {
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      fetchImpl: options.fetchImpl,
    });
  };

  const SLASH_COMMANDS: Record<string, SlashCommand> = {
    help: {
      description: "Show available commands",
      takesArg: true,
      run: ({ session }) => {
        const commands = Object.entries(SLASH_COMMANDS)
          .map(
            ([name, command]) => `- /${name.padEnd(10)}${command.description}`,
          )
          .join("\n");
        // Skills are advertised next to the table, so they are listed next to
        // it too: what the client shows and what `/help` prints stay the same
        // set, which is the drift this section exists to prevent.
        const skills = advertisedSkills(session.skills)
          .map(
            (skill) =>
              `- /${skill.name.padEnd(10)}${skillCommandDescription(skill)}`,
          )
          .join("\n");
        return (
          "Available commands:\n" +
          commands +
          (skills ? `\n\nSkills:\n${skills}` : "")
        );
      },
    },
    status: {
      description: "Show session status",
      takesArg: true,
      run: ({ session }) =>
        `Session: ${session.id}\n` +
        `Model: ${session.model}\n` +
        `Mode: ${session.mode}\n` +
        `Reasoning: ${session.reasoningLevel}\n` +
        `Fallbacks: ${
          config.modelFallbacks?.length
            ? config.modelFallbacks.join(", ")
            : "none"
        }\n` +
        `Prompt caching: ${config.promptCaching ?? "auto"}\n` +
        `Last prompt tokens: ${session.lastPromptTokens}\n` +
        `Cost so far: ${session.costSoFar.toFixed(6)} pollen`,
    },
    config: {
      description: "Show or open the settings file",
      takesArg: true,
      run: async ({ arg }) => {
        if (arg && arg !== "show") {
          return (
            `Unknown argument "${arg}". Use \`/config\` to open the settings file, ` +
            `or \`/config show\` to list the values in effect.`
          );
        }
        // A hand-assembled configuration has no home directory behind it, so
        // there is no file to describe or open; saying so beats guessing a
        // path the agent never read.
        if (!config.settingsFile) {
          return "This configuration has no settings file; there is nothing to show or open.";
        }

        const rows = await describeSettings(settingsOptions());

        if (arg === "show") {
          return [...rows, "", `Settings file: ${config.settingsFile}`].join(
            "\n",
          );
        }

        const { created } = await ensureSettingsFile(
          config.settingsFile,
          config,
        );
        const opened = await openSettings(config.settingsFile);
        return [
          ...rows,
          "",
          created
            ? `Created ${config.settingsFile}`
            : `Settings file: ${config.settingsFile}`,
          opened.opened
            ? `Opened with ${opened.via}.`
            : "No editor could be started; edit the file by hand.",
        ].join("\n");
      },
    },
    model: {
      description: "Show or switch the model",
      takesArg: true,
      run: async ({ session, arg }) => {
        if (!arg) return `Current model: ${session.model}`;
        const models = await modelCatalog();
        const canonical = canonicalModelId(models, arg);
        if (!canonical && arg !== session.model) {
          return `Unknown model "${arg}".`;
        }
        session.model = canonical ?? arg;
        return `Switched model to ${session.model}.`;
      },
    },
    models: {
      description: "List media models by category",
      takesArg: true,
      run: async ({ arg }) => {
        if (!arg) {
          return `Usage: /models ${MEDIA_CATEGORIES.join("|")}. Text models are managed by /model.`;
        }
        if (arg.trim().toLowerCase() === "text") {
          return "Text models are listed and switched with /model.";
        }
        const category = parseMediaCategory(arg);
        if (!category) {
          return `Unknown category "${arg}". Available: ${MEDIA_CATEGORIES.join(", ")}.`;
        }
        const report = await fetchMediaCatalog(category, {
          baseUrl: config.baseUrl,
          ...(config.apiKey ? { apiKey: config.apiKey } : {}),
          fetchImpl: options.fetchImpl,
        });
        return formatMediaCatalog(report);
      },
    },
    mode: {
      description: "Show or switch Build/Plan/Ask",
      takesArg: true,
      run: async ({ session, notify, arg }) => {
        if (!arg) return `Current mode: ${session.mode}`;
        if (!AVAILABLE_MODES.some((mode) => mode.id === arg)) {
          return `Unknown mode "${arg}". Available: ${AVAILABLE_MODES.map((mode) => mode.id).join(", ")}.`;
        }
        session.mode = arg;
        await notify({
          sessionUpdate: "current_mode_update",
          currentModeId: arg,
        });
        return `Switched mode to ${session.mode}.`;
      },
    },
    reasoning: {
      description: "Show or set reasoning effort",
      takesArg: true,
      run: async ({ session, notify, arg }) => {
        if (!arg) return `Current reasoning level: ${session.reasoningLevel}`;
        if (!REASONING_LEVELS.some((level) => level.value === arg)) {
          return `Unknown reasoning level "${arg}". Available: ${REASONING_LEVELS.map((level) => level.value).join(", ")}.`;
        }
        session.reasoningLevel = arg;
        const models = await modelCatalog();
        await notify({
          sessionUpdate: "config_option_update",
          configOptions: buildConfigOptions(session, models),
        });
        return `Switched reasoning level to ${session.reasoningLevel}.`;
      },
    },
    clear: {
      description: "Clear the conversation",
      takesArg: false,
      run: ({ session }) => {
        session.history = [systemMessage(session.cwd, session.skills)];
        session.transcript = [];
        session.lastPromptTokens = 0;
        session.costSoFar = 0;
        session.title = undefined;
        return "Conversation cleared.";
      },
    },
    cost: {
      description: "Show token usage and cost",
      takesArg: false,
      run: ({ session }) =>
        `Tokens (last request): ${session.lastPromptTokens}\nCost so far: ${session.costSoFar.toFixed(6)} USD`,
    },
    usage: {
      description: "Show Pollinations balance and usage",
      takesArg: false,
      run: async () => {
        if (!config.apiKey) {
          return "No Pollinations API key is loaded. Log in first, then run `/usage` again.";
        }
        const report = await fetchAccountReport({
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          fetchImpl: options.fetchImpl,
        });
        return formatAccountReport(report);
      },
    },
    limits: {
      description: "Show request pacing, balance and today's spend",
      takesArg: false,
      run: async () => {
        const interval = config.requestIntervalMs;
        const lines = [
          `Request interval: ${interval} ms`,
          "Free accounts allow 1 request every 5 seconds; set POLLINATIONS_REQUEST_INTERVAL_MS=5000 to stay under it.",
        ];
        if (!config.apiKey) {
          lines.push("No Pollinations API key is loaded, so the balance cannot be read.");
          return lines.join("\n");
        }
        const report = await fetchAccountReport({
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          fetchImpl: options.fetchImpl,
        });
        lines.push(formatAccountReport(report));
        return lines.join("\n");
      },
    },
    "model-status": {
      description: "Show model health from /models/status",
      takesArg: true,
      run: async ({ arg }) => {
        const minutes = arg ? Number(arg) : 60;
        if (arg && (!Number.isInteger(minutes) || minutes < 1 || minutes > 10_080)) {
          return "Usage: /model-status [minutes], where minutes is an integer from 1 to 10080.";
        }
        const report = await fetchModelStatus({
          baseUrl: config.baseUrl,
          ...(config.apiKey ? { apiKey: config.apiKey } : {}),
          fetchImpl: options.fetchImpl,
          minutes,
        });
        return formatModelStatus(report);
      },
    },
    quests: {
      description: "Show Pollinations quests and earned rewards",
      takesArg: false,
      run: async () => {
        if (!config.apiKey) {
          return "No Pollinations API key is loaded. Log in first, then run `/quests` again.";
        }
        const report = await fetchQuestReport({
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          fetchImpl: options.fetchImpl,
        });
        return formatQuestReport(report);
      },
    },
    connections: {
      description: "Show connected apps and searchable toolkits",
      takesArg: true,
      run: async ({ arg }) => {
        if (!config.apiKey) {
          return "No Pollinations API key is loaded. Log in first, then run `/connections` again.";
        }
        const report = await fetchConnections({
          baseUrl: config.baseUrl,
          apiKey: config.apiKey,
          fetchImpl: options.fetchImpl,
          search: arg,
        });
        return formatConnections(report);
      },
    },
    tools: {
      description: "List available tools",
      takesArg: false,
      run: ({ session }) => {
        const mcp = [...session.mcpTools.keys()];
        return (
          `Built-in tools: ${Object.keys(TOOL_DEFINITIONS).join(", ")}\n` +
          `MCP tools: ${mcp.length ? mcp.join(", ") : "(none)"}`
        );
      },
    },
    skills: {
      description: "List installed skills",
      takesArg: true,
      run: ({ session, arg }) => {
        if (session.skills.length === 0)
          return "No skills are installed for this session.";
        const needle = arg.trim().toLowerCase();
        const matches = needle
          ? session.skills.filter(
              (skill) =>
                skill.name.toLowerCase().includes(needle) ||
                skill.description.toLowerCase().includes(needle),
            )
          : session.skills;
        if (matches.length === 0) {
          return `No skill matches "${arg}" (${session.skills.length} installed).`;
        }
        return matches
          .map((skill) => `${skill.name}\t${skillCommandDescription(skill)}`)
          .join("\n");
      },
    },
    compact: {
      description: "Compact the context",
      takesArg: false,
      run: async ({ session, signal }) => {
        if (session.history.length < 3) return "Nothing to compact.";
        const summary = await summarizeTranscript({
          history: session.history,
          model: session.model,
          llm: llm as PollinationsLlm,
          signal,
        });
        if (summary) {
          session.history = [
            session.history[0] as LlmMessage,
            { role: "assistant", content: summary },
          ];
          session.lastPromptTokens = 0;
        }
        return summary ? "Compacted." : "Compaction failed.";
      },
    },
    sessions: {
      description: "List persisted sessions",
      takesArg: false,
      run: async ({ session }) => {
        const { sessions: page } = await store.list({ cwd: session.cwd });
        return page.length
          ? page.map((entry) => `${entry.id}  ${entry.updatedAt}`).join("\n")
          : "No persisted sessions.";
      },
    },
    delete: {
      description: "Delete this session",
      takesArg: false,
      run: async ({ session }) => {
        await store.remove(session.id);
        for (const connection of session.mcpConnections) connection.close();
        session.deleted = true;
        sessions.delete(session.id);
        return "Session deleted.";
      },
    },
  };

  /**
   * Skills safe to present as commands.
   *
   * A name the table already owns loses to the built-in — `/clear` must keep
   * clearing — and a name a client's palette cannot echo back is left to the
   * model, which reaches it through `list_skills` instead.
   */
  const advertisedSkills = (skills: readonly Skill[]): Skill[] =>
    skills.filter(
      (skill) => !SLASH_COMMANDS[skill.name] && isSkillCommandName(skill.name),
    );

  /** Command list advertised to the client: the table above, plus the skills. */
  function availableCommandsFor(
    skills: readonly Skill[],
  ): Array<{ name: string; description: string }> {
    const commands = Object.entries(SLASH_COMMANDS).map(([name, command]) => ({
      name,
      description: command.description,
    }));
    for (const skill of advertisedSkills(skills)) {
      commands.push({
        name: skill.name,
        description: skillCommandDescription(skill),
      });
    }
    return commands;
  }

  /**
   * Expands a leading `/skill-name` into the text the model should read.
   *
   * Returns `null` when the first token is not a skill, so an unknown slash
   * command keeps reaching the model as the plain message it has always been.
   * The built-in table wins over a skill of the same name, which is what
   * keeps `/clear` clearing rather than loading instructions.
   */
  async function expandSkillInvocation(
    text: string,
    skills: readonly Skill[],
  ): Promise<string | null> {
    const [head, ...rest] = text.split(/\s+/);
    if (!head?.startsWith("/")) return null;

    const name = head.slice(1);
    if (!name || SLASH_COMMANDS[name]) return null;

    const skill = findSkill(skills, name);
    if (!skill) return null;

    let body: string;
    try {
      body = await readSkillBody(skill);
    } catch (error) {
      body = `The skill file could not be read: ${(error as Error).message}`;
    }
    return renderSkillInvocation(skill, body, rest.join(" "));
  }

  const app = agent({ name: AGENT_NAME });

  /* ---------------------------------------------------------------- *
   * Lifecycle
   * ---------------------------------------------------------------- */

  app.onRequest(methods.agent.initialize, (ctx) => {
    // The SDK's schema defaults `clientCapabilities` at runtime, so the
    // `null` fallback is a type-level guard the parser already discharged.
    /* v8 ignore next */
    const clientCapabilitiesValue = ctx.params.clientCapabilities ?? null;
    clientCapabilities.set(connectionKey(ctx.client), clientCapabilitiesValue);

    const authMethods: AuthMethod[] = [
      {
        id: AUTH_METHOD_ID,
        name: "Pollinations API key",
        description:
          "Reload the key from POLLINATIONS_API_KEY, the settings file, or the saved login.",
      },
    ];
    // The client can only run the terminal flow when it can reproduce this
    // agent's launch command, so the method is offered only on request.
    if (clientCapabilitiesValue?.auth?.terminal) {
      authMethods.push({
        id: TERMINAL_AUTH_METHOD_ID,
        name: "Log in from the terminal",
        description:
          "Runs the native Pollinations device login in an interactive terminal.",
        type: "terminal",
        args: ["--login"],
      });
    }

    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        auth: { logout: {} },
        loadSession: true,
        promptCapabilities: { embeddedContext: true, image: true, audio: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: {
          list: {},
          delete: {},
          close: {},
          resume: {},
          additionalDirectories: {},
        },
      },
      authMethods,
      agentInfo: {
        name: AGENT_NAME,
        title: AGENT_TITLE,
        version: AGENT_VERSION,
      },
    };
  });

  // The key is reloaded from the machine, never accepted over the wire: an ACP
  // client cannot hand the agent a secret, and a prompt-injected turn cannot
  // replace it either.
  app.onRequest(methods.agent.authenticate, async (ctx) => {
    if (ctx.params.methodId !== AUTH_METHOD_ID) {
      throw RequestError.invalidParams(
        { methodId: ctx.params.methodId },
        `Unknown authentication method "${ctx.params.methodId}".`,
      );
    }

    const apiKey = await resolveApiKey(options.settings);
    if (!apiKey) {
      throw new RequestError(
        -32000,
        "No Pollinations API key found. Set POLLINATIONS_API_KEY, add `api_key` to the settings file, or log in with the terminal method.",
      );
    }

    config.apiKey = apiKey;
    // An injected client (tests, embedding) keeps working with its own
    // transport; only a keyless agent has to build the real client now.
    if (!options.llm) {
      llm = new PollinationsLlm({
        apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        pace,
      });
    }
    authenticated = true;
    process.stderr.write(`${AGENT_TITLE}: authenticated method=${AUTH_METHOD_ID}\n`);
    return {};
  });

  app.onRequest(methods.agent.logout, () => {
    // Existing sessions keep the client they were opened with; ACP only
    // requires *new* sessions to authenticate again.
    authenticated = false;
    config.apiKey = "";
    process.stderr.write(`${AGENT_TITLE}: logged out\n`);
    return {};
  });

  app.onRequest(methods.agent.session.new, async (ctx) => {
    const { cwd } = ctx.params;
    if (typeof cwd !== "string" || cwd.length === 0) {
      throw RequestError.invalidParams(
        { cwd },
        "`cwd` is required and must be an absolute path",
      );
    }
    if (!isAbsolute(cwd)) {
      throw RequestError.invalidParams(
        { cwd },
        "`cwd` must be an absolute path",
      );
    }
    if (!authenticated) {
      throw new RequestError(
        -32000,
        "No Pollinations API key configured. Set POLLINATIONS_API_KEY or use the terminal login.",
      );
    }

    const roots = [resolve(cwd)];
    for (const directory of ctx.params.additionalDirectories ?? []) {
      if (!isAbsolute(directory)) {
        throw RequestError.invalidParams(
          { additionalDirectories: directory },
          "`additionalDirectories` entries must be absolute paths",
        );
      }
      roots.push(resolve(directory));
    }

    const sessionId = `sess_${randomBytes(9).toString("hex")}`;
    const defaults = await sessionDefaults();
    const models = await modelCatalog();
    const model = canonicalModelId(models, defaults.model) ?? defaults.model;
    const skills = await skillsForSession(roots);
    const session = createSessionState({
      id: sessionId,
      cwd: roots[0] as string,
      roots,
      model,
      mode: defaults.defaultMode,
      reasoningLevel: defaults.defaultReasoning,
      compactionEnabled: config.compactionThresholdTokens >= 0,
      supportsBooleanConfig: clientSupportsBooleanConfig(ctx),
      history: [systemMessage(roots[0] as string, skills)],
      skills,
    });
    sessions.set(sessionId, session);

    // Presets first, then settings-file servers, then the client: the last
    // entry wins a name collision, which is what makes an override possible.
    const configuredServers = [
      ...(await mcpPresetServers()),
      ...(defaults.mcpServers ?? []),
      ...ctx.params.mcpServers,
    ];

    process.stderr.write(
      `${AGENT_TITLE}: session/new id=${sessionId} cwd=${roots[0]} model=${model} ` +
        `mode=${session.mode} reasoning=${session.reasoningLevel} ` +
        `mcpServers=${configuredServers.length}\n`,
    );

    // Connect to the MCP servers from the settings file and the client. A
    // failure here degrades to "no tools from that server" rather than
    // failing session setup.
    const connections = await connectMcpServers(configuredServers);

    const notify = createNotifier(ctx.client, sessionId);
    const commands = availableCommandsFor(skills);
    // Defer so the client has attached its session-update handler before the
    // notification arrives (some clients drop early notifications).
    setTimeout(() => {
      void notify({
        sessionUpdate: "available_commands_update",
        availableCommands: commands,
      });
    }, 50);
    session.mcpConnections = connections;
    const merged = mergeMcpBindings(connections);
    session.mcpTools = merged.bindings;
    session.mcpToolDefinitions = merged.definitions;

    await persist(session);

    // The picker is what lets the client switch models mid-session.
    return {
      sessionId,
      modes: {
        currentModeId: session.mode,
        availableModes: [...AVAILABLE_MODES],
      },
      configOptions: buildConfigOptions(session, models),
    };
  });

  /**
   * Restores a session the client stored before the agent process restarted.
   *
   * The transcript itself is the client's to render — `LoadSessionResponse`
   * carries no messages — so what matters here is putting the conversation
   * history back in front of the model, which only a persistent store can do
   * across a restart.
   */
  app.onRequest(methods.agent.session.load, async (ctx) => {
    const { sessionId, cwd } = ctx.params;
    if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
      throw RequestError.invalidParams(
        { cwd },
        "`cwd` must be an absolute path",
      );
    }
    if (!authenticated) {
      throw new RequestError(
        -32000,
        "No Pollinations API key configured. Set POLLINATIONS_API_KEY or use the terminal login.",
      );
    }

    // A warm session still has to replay: the caller may be a fresh client
    // connection that has never rendered this conversation.
    const live = sessions.get(sessionId);
    if (live) {
      /* v8 ignore next */
      const capabilities = clientCapabilities.get(connectionKey(ctx.client)) ?? null;
      const notify = createNotifier(ctx.client, sessionId);
      const commands = availableCommandsFor(live.skills);
      setTimeout(() => {
        void notify({
          sessionUpdate: "available_commands_update",
          availableCommands: commands,
        });
      }, 50);
      await replayTranscript(live, notify, capabilities);
      return {
        modes: {
          currentModeId: live.mode,
          availableModes: [...AVAILABLE_MODES],
        },
        configOptions: buildConfigOptions(live, await modelCatalog()),
      };
    }

    const stored = await store.load(sessionId);
    if (!stored) throw RequestError.sessionNotFound(sessionId);

    const loadedRoots = [resolve(cwd)];
    for (const directory of ctx.params.additionalDirectories ?? []) {
      if (!isAbsolute(directory)) {
        throw RequestError.invalidParams(
          { additionalDirectories: directory },
          "`additionalDirectories` entries must be absolute paths",
        );
      }
      loadedRoots.push(resolve(directory));
    }

    const root = loadedRoots[0] as string;
    const skills = await skillsForSession(loadedRoots);
    const history = rebaseHistory(stored.history, root, stored.cwd, skills);
    const session = createSessionState({
      id: sessionId,
      cwd: root,
      roots: loadedRoots,
      model: canonicalModelId(await modelCatalog(), stored.model) ?? stored.model,
      compactionEnabled:
        stored.compactionEnabled ?? config.compactionThresholdTokens >= 0,
      supportsBooleanConfig: clientSupportsBooleanConfig(ctx),
      history,
      transcript: stored.transcript ?? historyReplayUpdates(history),
      skills,
    });
    session.title = stored.title;
    session.reasoningLevel = stored.reasoningLevel ?? "medium";
    session.mode = stored.mode ?? "build";
    session.allowedTools = new Set(stored.allowedTools as ToolName[]);
    session.deniedTools = new Set(stored.deniedTools as ToolName[]);
    session.messageCounter = stored.messageCounter;
    session.lastPromptTokens = stored.lastPromptTokens;
    sessions.set(sessionId, session);

    process.stderr.write(
      `${AGENT_TITLE}: session/load id=${sessionId} cwd=${root} ` +
        `restoredMessages=${session.history.length} model=${session.model}\n`,
    );

    const connections = await connectMcpServers([
      ...(await mcpPresetServers()),
      ...ctx.params.mcpServers,
    ]);
    session.mcpConnections = connections;
    const merged = mergeMcpBindings(connections);
    session.mcpTools = merged.bindings;
    session.mcpToolDefinitions = merged.definitions;

    // Replay the restored transcript so the client can render the thread again.
    /* v8 ignore next */
    const capabilities = clientCapabilities.get(connectionKey(ctx.client)) ?? null;
    const notify = createNotifier(ctx.client, sessionId);
    // A restored session never saw `session/new` in this process, so the
    // command list — skills included — has to be advertised again here.
    const commands = availableCommandsFor(session.skills);
    setTimeout(() => {
      void notify({
        sessionUpdate: "available_commands_update",
        availableCommands: commands,
      });
    }, 50);
    await replayTranscript(session, notify, capabilities);

    return {
      modes: {
        currentModeId: session.mode,
        availableModes: [...AVAILABLE_MODES],
      },
      configOptions: buildConfigOptions(session, await modelCatalog()),
    };
  });

  /* ---------------------------------------------------------------- *
   * Session resume (restore without replay)
   * ---------------------------------------------------------------- */
  app.onRequest(methods.agent.session.resume, async (ctx) => {
    const { sessionId, cwd } = ctx.params;
    if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
      throw RequestError.invalidParams(
        { cwd },
        "`cwd` must be an absolute path",
      );
    }
    if (!authenticated) {
      throw new RequestError(
        -32000,
        "No Pollinations API key configured. Set POLLINATIONS_API_KEY or use the terminal login.",
      );
    }

    const live = sessions.get(sessionId);
    if (live) {
      return {
        modes: {
          currentModeId: live.mode,
          availableModes: [...AVAILABLE_MODES],
        },
        configOptions: buildConfigOptions(live, await modelCatalog()),
      };
    }

    const stored = await store.load(sessionId);
    if (!stored) throw RequestError.sessionNotFound(sessionId);

    const loadedRoots = [resolve(cwd)];
    for (const directory of ctx.params.additionalDirectories ?? []) {
      if (!isAbsolute(directory)) {
        throw RequestError.invalidParams(
          { additionalDirectories: directory },
          "`additionalDirectories` entries must be absolute paths",
        );
      }
      loadedRoots.push(resolve(directory));
    }

    const root = loadedRoots[0] as string;
    const skills = await skillsForSession(loadedRoots);
    const history = rebaseHistory(stored.history, root, stored.cwd, skills);
    const session = createSessionState({
      id: sessionId,
      cwd: root,
      roots: loadedRoots,
      model: canonicalModelId(await modelCatalog(), stored.model) ?? stored.model,
      compactionEnabled:
        stored.compactionEnabled ?? config.compactionThresholdTokens >= 0,
      supportsBooleanConfig: clientSupportsBooleanConfig(ctx),
      history,
      transcript: stored.transcript ?? historyReplayUpdates(history),
      skills,
    });
    session.title = stored.title;
    session.reasoningLevel = stored.reasoningLevel ?? "medium";
    session.mode = stored.mode ?? "build";
    session.allowedTools = new Set(stored.allowedTools as ToolName[]);
    session.deniedTools = new Set(stored.deniedTools as ToolName[]);
    session.messageCounter = stored.messageCounter;
    session.lastPromptTokens = stored.lastPromptTokens;
    sessions.set(sessionId, session);

    // Same as `session/load`: the client only learns the command list — and
    // with it the installed skills — when somebody advertises it.
    const notify = createNotifier(ctx.client, sessionId);
    const commands = availableCommandsFor(session.skills);
    setTimeout(() => {
      void notify({
        sessionUpdate: "available_commands_update",
        availableCommands: commands,
      });
    }, 50);

    const connections = await connectMcpServers([
      ...(await mcpPresetServers()),
      ...(ctx.params.mcpServers ?? []),
    ]);
    session.mcpConnections = connections;
    const merged = mergeMcpBindings(connections);
    session.mcpTools = merged.bindings;
    session.mcpToolDefinitions = merged.definitions;

    process.stderr.write(
      `${AGENT_TITLE}: session/resume id=${sessionId} cwd=${root} restoredMessages=${session.history.length}\n`,
    );

    return {
      modes: {
        currentModeId: session.mode,
        availableModes: [...AVAILABLE_MODES],
      },
      configOptions: buildConfigOptions(session, await modelCatalog()),
    };
  });

  /* ---------------------------------------------------------------- *
   * Session listing and deletion
   * ---------------------------------------------------------------- */

  app.onRequest(methods.agent.session.list, async (ctx) => {
    const { sessions: page, nextCursor } = await store.list({
      ...(ctx.params.cwd ? { cwd: ctx.params.cwd } : {}),
      ...(ctx.params.cursor ? { cursor: ctx.params.cursor } : {}),
    });

    process.stderr.write(
      `${AGENT_TITLE}: session/list cwd=${ctx.params.cwd ?? "*"} returned=${page.length} ` +
        `nextCursor=${nextCursor ?? "none"}\n`,
    );

    return {
      sessions: page.map((record) => ({
        sessionId: record.id,
        cwd: record.cwd,
        additionalDirectories: record.roots.slice(1),
        updatedAt: record.updatedAt,
      })),
      ...(nextCursor ? { nextCursor } : {}),
    };
  });

  app.onRequest(methods.agent.session.close, (ctx) => {
    const { sessionId } = ctx.params;
    const live = sessions.get(sessionId);
    live?.abort?.abort();
    for (const connection of live?.mcpConnections ?? []) connection.close();
    sessions.delete(sessionId);
    process.stderr.write(`${AGENT_TITLE}: session/close id=${sessionId}\n`);
    return {};
  });

  app.onRequest(methods.agent.session.delete, async (ctx) => {
    const { sessionId } = ctx.params;
    process.stderr.write(`${AGENT_TITLE}: session/delete id=${sessionId}\n`);
    const live = sessions.get(sessionId);

    // Tombstone and abort before removing. The turn's `finally` persists, and
    // a concurrent write would otherwise recreate the record just deleted.
    if (live) {
      live.deleted = true;
      live.abort?.abort();
      for (const connection of live.mcpConnections) connection.close();
    }

    // Deleting a session this agent never created succeeds silently. A client
    // clearing its own bookkeeping cannot know whether the agent still holds
    // the thread — a restart forgets every session this process had — so
    // making it tell the two cases apart would demand bookkeeping it has no
    // way to do. `remove` reports whether anything was actually deleted, and
    // the answer only changes the response if we chose to use it.
    await store.remove(sessionId);

    sessions.delete(sessionId);
    return {};
  });

  /* ---------------------------------------------------------------- *
   * Model picker
   * ---------------------------------------------------------------- */

  app.onRequest(methods.agent.session.setConfigOption, async (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw RequestError.sessionNotFound(ctx.params.sessionId);

    const { configId, value } = ctx.params;

    if (configId === MODEL_CONFIG_ID) {
      if (typeof value !== "string" || value.length === 0) {
        throw RequestError.invalidParams(
          { configId, value },
          `"${MODEL_CONFIG_ID}" takes a model id string.`,
        );
      }

      const models = await modelCatalog();
      if (!isKnownModel(models, value) && value !== session.model) {
        throw RequestError.invalidParams(
          { configId, value, available: models.map((model) => model.id) },
          `Unknown model "${value}". Pick one of the ${models.length} models offered by "${MODEL_CONFIG_ID}".`,
        );
      }

      session.model = canonicalModelId(models, value) ?? value;
      await persist(session);
      const configOptions = buildConfigOptions(session, models);
      const notify = createNotifier(ctx.client, session.id);
      await notify({ sessionUpdate: "config_option_update", configOptions });
      return { configOptions };
    }

    if (configId === REASONING_CONFIG_ID) {
      if (
        typeof value !== "string" ||
        !REASONING_LEVELS.some((level) => level.value === value)
      ) {
        throw RequestError.invalidParams(
          {
            configId,
            value,
            available: REASONING_LEVELS.map((level) => level.value),
          },
          `Unknown reasoning level "${value}".`,
        );
      }

      session.reasoningLevel = value;
      await persist(session);
      const models = await modelCatalog();
      const configOptions = buildConfigOptions(session, models);
      const notify = createNotifier(ctx.client, session.id);
      await notify({ sessionUpdate: "config_option_update", configOptions });
      return { configOptions };
    }

    if (configId === COMPACTION_CONFIG_ID) {
      if (!session.supportsBooleanConfig) {
        throw RequestError.invalidParams(
          { configId, value },
          `"${COMPACTION_CONFIG_ID}" was not advertised to this client.`,
        );
      }
      const type = "type" in ctx.params ? ctx.params.type : undefined;
      if (type !== "boolean" || typeof value !== "boolean") {
        throw RequestError.invalidParams(
          { configId, type, value },
          `"${COMPACTION_CONFIG_ID}" takes a boolean.`,
        );
      }

      session.compactionEnabled = value;
      await persist(session);
      const configOptions = buildConfigOptions(session, await modelCatalog());
      const notify = createNotifier(ctx.client, session.id);
      await notify({ sessionUpdate: "config_option_update", configOptions });
      return { configOptions };
    }

    throw RequestError.invalidParams(
      { configId, value },
      `Unknown config option "${configId}".`,
    );
  });

  app.onRequest(methods.agent.session.setMode, async (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw RequestError.sessionNotFound(ctx.params.sessionId);

    const modeId = ctx.params.modeId;
    if (!AVAILABLE_MODES.some((mode) => mode.id === modeId)) {
      throw RequestError.invalidParams(
        { modeId },
        `Unknown mode "${modeId}". Available: ${AVAILABLE_MODES.map((mode) => mode.id).join(", ")}.`,
      );
    }

    session.mode = modeId;
    await persist(session);

    const notify = createNotifier(ctx.client, session.id);
    await notify({
      sessionUpdate: "current_mode_update",
      currentModeId: modeId,
    });

    return {};
  });

  app.onNotification(methods.agent.session.cancel, (ctx) => {
    sessions.get(ctx.params.sessionId)?.abort?.abort();
  });

  /* ---------------------------------------------------------------- *
   * Prompt turn
   * ---------------------------------------------------------------- */

  app.onRequest(methods.agent.session.prompt, async (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw RequestError.sessionNotFound(ctx.params.sessionId);

    const abort = new AbortController();
    const forwardAbort = () => abort.abort();
    ctx.signal.addEventListener("abort", forwardAbort, { once: true });
    session.abort = abort;

    // The SDK's initialization gate rejects every non-`initialize` request
    // until `initialize` has run, and that handler always populates this map,
    // so the entry is always there by the time a prompt arrives.
    /* v8 ignore next */
    const capabilities =
      clientCapabilities.get(connectionKey(ctx.client)) ?? null;
    const notify = recordingNotifier(
      session,
      createNotifier(ctx.client, session.id),
    );

    try {
      process.stderr.write(
        `${AGENT_TITLE}: prompt start session=${session.id} model=${session.model}\n`,
      );

      // Handle slash commands locally so they work even when the client does not
      // render the `available_commands_update` notification.
      const promptText = promptToText(ctx.params.prompt).trim();

      // Slash commands resolve against the table, so what `/help` lists and what
      // `available_commands_update` advertises is what actually runs. An unknown
      // `/foo`, or a command given an argument it does not take, still reaches
      // the model as a plain message would.
      const matched = matchSlashCommand(promptText, SLASH_COMMANDS);

      if (matched) {
        await replayUserPrompt(ctx.params.prompt, notify, session);
        const text = await matched.handler.run({
          session,
          notify,
          arg: matched.arg,
          signal: abort.signal,
        });
        await replyCommand(session, notify, text);
        return { stopReason: "end_turn" };
      }

      // Compact before the user's turn, not after it: the expensive request is
      // the one about to happen, so trimming first is what actually pays off.
      await maybeCompact(session, notify, abort.signal, capabilities);

      // `/skill-name` is a normal turn that opens with the skill's body: the
      // client keeps rendering what the user typed, the model reads the
      // expanded form. Anything that is not a skill passes through untouched.
      const skillText = await expandSkillInvocation(promptText, session.skills);
      await replayUserPrompt(
        ctx.params.prompt,
        notify,
        session,
        skillText ?? undefined,
      );

      await notify({
        sessionUpdate: "plan",
        entries: [
          {
            content: "Handle the user request",
            priority: "medium",
            status: "in_progress",
          },
        ],
      });

      if (!session.title) {
        const firstText = promptToText(ctx.params.prompt);
        // `promptToText` trims and never returns an empty string, so the first
        // line is always there to take as the title.
        session.title = firstText.split("\n")[0]?.slice(0, 80);
        await notify({
          sessionUpdate: "session_info_update",
          title: session.title,
        });
      }

      let stopReason: PromptResponse["stopReason"] = "max_turn_requests";

      // `maxTurnRequests === 0` is the documented "unlimited" setting: the
      // loop keeps going until the model answers or the client cancels.
      for (
        let request = 0;
        config.maxTurnRequests === 0 || request < config.maxTurnRequests;
        request += 1
      ) {
        if (abort.signal.aborted) return { stopReason: "cancelled" };

        const outcome = await runModelRequest(session, notify, abort.signal);
        if (outcome.kind === "cancelled") return { stopReason: "cancelled" };
        if (outcome.kind === "text") {
          stopReason = "end_turn";
          break;
        }

        const results = await runToolCalls(
          outcome.calls,
          session,
          notify,
          abort.signal,
          capabilities,
          ctx.client,
        );
        if (results === "cancelled") return { stopReason: "cancelled" };
      }

      // Every exit from the loop above checks the signal first, and nothing
      // between the last of those checks and here can await, so a cancel can
      // never be observed only here; the guard stays for a future refactor
      // that adds such a gap.
      /* v8 ignore next */
      if (abort.signal.aborted) return { stopReason: "cancelled" };

      await notify({
        sessionUpdate: "plan",
        entries: [
          {
            content: "Handle the user request",
            priority: "medium",
            status: "completed",
          },
        ],
      });

      return { stopReason };
    } catch (error) {
      process.stderr.write(
        `${AGENT_TITLE}: prompt error session=${session.id}: ${(error as Error).message}\n`,
      );

      await notify({
        sessionUpdate: "plan",
        entries: [
          {
            content: "Handle the user request",
            priority: "medium",
            status: "in_progress",
          },
        ],
      });
      if (capabilities?.session?.notices) {
        await notify({
          sessionUpdate: "notice",
          severity: "error",
          title: "Turn failed",
          description: (error as Error).message,
        });
      }
      if (abort.signal.aborted) return { stopReason: "cancelled" };
      throw toRequestError(error);
    } finally {
      process.stderr.write(
        `${AGENT_TITLE}: prompt finished session=${session.id}\n`,
      );
      // Persist after every turn, including cancelled and failed ones, so a
      // restart never rewinds a thread to an earlier point.
      await persist(session);
      ctx.signal.removeEventListener("abort", forwardAbort);
      // Released after the write, not before: `shutdown()` reads this field to
      // know a turn is still running, and it must not start its own write over
      // the same session file while this one is still landing.
      if (session.abort === abort) session.abort = null;
    }
  });

  /**
   * Winds the agent down so the process can exit: every in-flight turn is
   * aborted, every MCP child is closed, and each live transcript is written
   * back first — an editor restarting mid-turn should not rewind the thread
   * to its previous save.
   *
   * Memoised, so a signal arriving while a shutdown is already running joins
   * that one instead of starting a second pass over the same sessions.
   */
  let shutdownRun: Promise<void> | null = null;
  function shutdown(): Promise<void> {
    shutdownRun ??= (async () => {
      const live = [...sessions.values()];
      await Promise.all(
        live.map(async (session) => {
          session.abort?.abort();
          for (const connection of session.mcpConnections) connection.close();
          // The aborted turn persists the same file from its own `finally`.
          // Wait for it to let go of `session.abort` first, so the two writes
          // never run over the shared temp file at the same time.
          const deadline = Date.now() + TURN_SETTLE_MS;
          while (session.abort && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          await persist(session);
        }),
      );
      process.stderr.write(
        `${AGENT_TITLE}: shutdown complete (${live.length} session(s))\n`,
      );
    })();
    return shutdownRun;
  }

  return Object.assign(app, { shutdown });

  /* ---------------------------------------------------------------- *
   * Turn internals
   * ---------------------------------------------------------------- */

  /**
   * Sends a slash command's reply as the assistant's turn.
   *
   * Every command answered the same way — one chunk to the client, the same
   * text recorded in the transcript, the session written back — and copied
   * that block eleven times. `/delete` has already removed the session, so
   * the write is skipped rather than recreating the file it just dropped.
   */
  async function replyCommand(
    session: SessionState,
    notify: Notifier,
    text: string,
  ): Promise<void> {
    const messageId = nextMessageId(session);
    await notify({
      sessionUpdate: "agent_message_chunk",
      messageId,
      content: { type: "text", text },
    });
    session.history.push({
      role: "assistant",
      content: text,
      reasoning_content: "",
    });
    await persist(session);
  }

  /**
   * Writes a session back to disk.
   *
   * A failure is reported rather than thrown: losing a transcript is bad, but
   * failing a live turn because a cache write did not land is worse.
   */
  async function persist(session: SessionState): Promise<void> {
    // A deleted session carries a tombstone. A turn that lost the race with
    // `session/delete` must not write the record back.
    if (session.deleted) return;

    const record: PersistedSession = {
      id: session.id,
      cwd: session.cwd,
      roots: session.roots,
      model: session.model,
      title: session.title,
      reasoningLevel: session.reasoningLevel,
      mode: session.mode,
      compactionEnabled: session.compactionEnabled,
      allowedTools: [...session.allowedTools],
      deniedTools: [...session.deniedTools],
      messageCounter: session.messageCounter,
      lastPromptTokens: session.lastPromptTokens,
      history: session.history,
      transcript: session.transcript,
    };

    try {
      await store.save(record);
    } catch (error) {
      process.stderr.write(
        `${AGENT_TITLE}: could not persist session ${session.id}: ${(error as Error).message}\n`,
      );
    }
  }

  /**
   * Summarises a transcript that has grown past the configured threshold.
   *
   * The replacement keeps the session's system message and adds one assistant
   * message holding the summary. Assistant rather than user so role
   * alternation stays natural for the turn that follows.
   *
   * A failure is never fatal: the turn proceeds with the full history, which
   * is slower but correct.
   */
  async function maybeCompact(
    session: SessionState,
    notify: Notifier,
    signal: AbortSignal,
    capabilities: ClientCapabilities | null,
  ): Promise<void> {
    if (!session.compactionEnabled) return;

    let threshold = config.compactionThresholdTokens;
    if (threshold <= 0) {
      // Auto, including a session that re-enabled compaction after the
      // settings disabled it: use 85% of the model's context window.
      const models = await modelCatalog();
      const info = models.find((model) => model.id === session.model);
      const contextWindow = info?.contextLength ?? 128_000;
      threshold = Math.floor(contextWindow * 0.85);
    }

    // Below the threshold there is no conversation worth summarising, and a
    // provider reporting an implausible count must not cost a wasted request.
    if (
      !shouldCompact({
        threshold,
        lastPromptTokens: session.lastPromptTokens,
        historyLength: session.history.length,
      })
    ) {
      return;
    }

    process.stderr.write(
      `${AGENT_TITLE}: compacting session=${session.id} lastPromptTokens=${session.lastPromptTokens} ` +
        `threshold=${threshold}\n`,
    );

    // The spec forbids these updates unless the client asked for them.
    const reportable = Boolean(capabilities?.session?.compaction);
    const compactionId = `comp_${session.id}_${session.messageCounter}`;

    if (reportable) {
      await notify({
        sessionUpdate: "compaction_update",
        compactionId,
        status: "in_progress",
      });
    }

    try {
      const summary = await summarizeTranscript({
        history: session.history,
        model: session.model,
        llm: llm as import("../llm.js").PollinationsLlm,
        signal,
      });
      if (signal.aborted || !summary)
        throw new Error("compaction produced no summary");

      session.history = [
        session.history[0] as LlmMessage,
        { role: "assistant", content: summary, reasoning_content: "" },
      ];
      session.lastPromptTokens = 0;
      await persist(session);

      if (reportable) {
        await notify({
          sessionUpdate: "compaction_update",
          compactionId,
          status: "completed",
          summary: [{ type: "text", text: summary }],
        });
      }
    } catch (error) {
      process.stderr.write(
        `${AGENT_TITLE}: compaction failed session=${session.id}: ${(error as Error).message}\n`,
      );
      if (capabilities?.session?.notices) {
        await notify({
          sessionUpdate: "notice",
          severity: "warning",
          title: "Compaction failed",
          description: (error as Error).message,
        });
      }
      if (reportable) {
        await notify({
          sessionUpdate: "compaction_update",
          compactionId,
          status: signal.aborted ? "cancelled" : "failed",
          ...(signal.aborted ? {} : { error: (error as Error).message }),
        });
      }
      // Resetting to 0 stops a failed compaction from being retried on every
      // subsequent turn; the current turn's usage report re-arms the threshold.
      session.lastPromptTokens = 0;
    }
  }

  /**
   * Echoes the user's prompt to the client and records it for the model.
   *
   * `modelText` replaces what goes into the transcript when a turn was
   * expanded — a `/skill-name` invocation carries the skill's body for the
   * model while the client keeps showing the short form the user typed.
   */
  async function replayUserPrompt(
    prompt: ContentBlock[],
    notify: Notifier,
    session: SessionState,
    modelText?: string,
  ): Promise<void> {
    const messageId = nextMessageId(session);
    session.history.push({
      role: "user",
      content: promptToModelContent(prompt, modelText),
    });

    // Echo the blocks as sent, not their flattened text: `session/load` has to
    // put the same media back in front of the client later.
    for (const content of prompt) {
      await notify({
        sessionUpdate: "user_message_chunk",
        messageId,
        content,
      });
    }
  }

  type ModelOutcome =
    | { kind: "text" }
    | { kind: "cancelled" }
    | { kind: "tools"; calls: Array<{ index: number; call: LlmToolCall }> };

  /** One streaming model request; forwards deltas as ACP session updates. */
  async function runModelRequest(
    session: SessionState,
    notify: Notifier,
    signal: AbortSignal,
  ): Promise<ModelOutcome> {
    const messageId = nextMessageId(session);
    let text = "";
    let reasoning = "";

    const pendingCalls = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();
    const tools = [...LLM_TOOLS, ...session.mcpToolDefinitions];
    const iterator = (llm as PollinationsLlm).chat({
      messages: session.history,
      tools,
      model: modelRequestId(session.model, config.modelFallbacks),
      // The ACP reasoning selector only reaches the model through here.
      // Compaction deliberately leaves it out: summarising is a cheap request
      // and reasoning would multiply its cost and latency for no gain.
      reasoningEffort: session.reasoningLevel,
      promptCaching: promptCachingFor(session.model),
      signal,
    });

    let step = await iterator.next();
    while (!step.done) {
      const chunk = step.value;

      if (chunk.reasoning) {
        reasoning += chunk.reasoning;
        await notify({
          sessionUpdate: "agent_thought_chunk",
          messageId,
          content: { type: "text", text: chunk.reasoning },
        });
      }
      if (chunk.text) {
        text += chunk.text;
        await notify({
          sessionUpdate: "agent_message_chunk",
          messageId,
          content: { type: "text", text: chunk.text },
        });
      }
      for (const delta of chunk.toolCalls ?? []) {
        const accumulated = pendingCalls.get(delta.index) ?? {
          id: "",
          name: "",
          arguments: "",
        };
        if (delta.id) accumulated.id = delta.id;
        if (delta.name) accumulated.name = delta.name;
        if (delta.arguments) accumulated.arguments += delta.arguments;
        pendingCalls.set(delta.index, accumulated);
      }

      step = await iterator.next();
    }
    const usage = step.value;

    // The provider's own token count is what decides when to compact, so the
    // threshold is measured rather than estimated. `chat` always resolves with
    // a usage object (zeros when the provider reports none), so there is no
    // "no usage" case to guard against below.
    if (usage.promptTokens) session.lastPromptTokens = usage.promptTokens;

    const models = await modelCatalog();
    const info = models.find((model) => model.id === session.model);
    // Free models publish no price (or an explicit 0/0): their cost is 0.
    // Only genuinely unstated prices on non-free models stay "unknown".
    const promptPrice =
      info?.promptPrice ?? (info?.group.endsWith("-free") ? 0 : null);
    const completionPrice =
      info?.completionPrice ?? (info?.group.endsWith("-free") ? 0 : null);
    const incrementalCost =
      promptPrice !== null && completionPrice !== null
        ? usage.promptTokens * promptPrice +
          usage.completionTokens * completionPrice
        : null;
    if (incrementalCost !== null) session.costSoFar += incrementalCost;

    process.stderr.write(
      `${AGENT_TITLE}: usage session=${session.id} model=${session.model} ` +
        `prompt=${usage.promptTokens} completion=${usage.completionTokens} ` +
        `cost=${incrementalCost === null ? "unknown" : incrementalCost.toFixed(6)} pollen ` +
        `(session total ${session.costSoFar.toFixed(6)})\n`,
    );

    // Report context usage and cumulative cost to clients that render them.
    process.stderr.write(
      `${AGENT_TITLE}: sending usage_update session=${session.id} used=${usage.promptTokens} ` +
        `size=${info?.contextLength ?? 0} cost=${session.costSoFar.toFixed(6)}\n`,
    );

    await notify({
      sessionUpdate: "usage_update",
      used: usage.promptTokens,
      size: info?.contextLength ?? 128_000,
      cost: { amount: session.costSoFar, currency: "USD" },
    });

    process.stderr.write(
      `${AGENT_TITLE}: model request session=${session.id} model=${session.model} ` +
        `toolCalls=${pendingCalls.size} promptTokens=${usage.promptTokens}\n`,
    );

    if (signal.aborted) return { kind: "cancelled" };

    const calls = [...pendingCalls.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, value]) => ({
        index,
        call: {
          id: value.id || `call_${index}_${randomBytes(3).toString("hex")}`,
          type: "function" as const,
          function: { name: value.name, arguments: value.arguments || "{}" },
        },
      }));

    const assistantMessage: LlmMessage = {
      role: "assistant",
      content: text || null,
    };
    assistantMessage.reasoning_content = reasoning;
    if (calls.length > 0)
      assistantMessage.tool_calls = calls.map(({ call }) => call);
    session.history.push(assistantMessage);

    if (calls.length === 0) return { kind: "text" };
    return { kind: "tools", calls };
  }

  /** Executes every tool call the model asked for, in order. */
  async function runToolCalls(
    calls: Array<{ index: number; call: LlmToolCall }>,
    session: SessionState,
    notify: Notifier,
    signal: AbortSignal,
    capabilities: ClientCapabilities | null,
    client: AgentContext,
  ): Promise<"ok" | "cancelled"> {
    for (const [position, { call }] of calls.entries()) {
      if (signal.aborted) {
        recordCancelledToolResults(session, calls.slice(position));
        return "cancelled";
      }

      const definition = TOOL_DEFINITIONS[call.function.name as ToolName];
      const mcpBinding = session.mcpTools.get(call.function.name);
      const kind: ToolKind = mcpBinding?.kind ?? definition?.kind ?? "other";

      let input: Record<string, unknown> = {};
      let parseError: string | null = null;
      try {
        // `calls` is built with `arguments || "{}"` upstream, so there is no
        // empty string left to fall back on here.
        const parsed: unknown = JSON.parse(call.function.arguments);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed)
        ) {
          input = parsed as Record<string, unknown>;
        } else {
          parseError = "Tool arguments must be a JSON object";
        }
      } catch (error) {
        parseError = `Invalid tool arguments: ${(error as Error).message}`;
      }

      const title = parseError
        ? `Call ${call.function.name}`
        : (mcpBinding?.title(input) ??
          definition?.title(input) ??
          call.function.name);

      await notify({
        sessionUpdate: "tool_call",
        toolCallId: call.id,
        title,
        name: call.function.name,
        kind,
        status: "pending",
        rawInput: input,
      });

      let result: ToolExecutionResult;
      if (parseError) {
        result = { output: parseError, isError: true };
      } else {
        await notify({
          sessionUpdate: "tool_call_update",
          toolCallId: call.id,
          status: "in_progress",
        });

        if (signal.aborted) {
          await notify({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            status: "failed",
          });
          recordCancelledToolResults(session, calls.slice(position));
          return "cancelled";
        }

        // The permission gate lives in `executeTool`, which knows which tools
        // are mutating; `approve` routes its question back to the client.
        const toolContext: ToolContext = {
          sessionId: session.id,
          cwd: session.cwd,
          roots: session.roots,
          mode: session.mode,
          skills: session.skills,
          client,
          clientCapabilities: capabilities,
          signal,
          mcpTools: session.mcpTools,
          apiKey: config.apiKey,
          apiBaseUrl: config.baseUrl,
          mediaBaseUrl: config.mediaBaseUrl,
          fetchImpl: options.fetchImpl,
          pace,
          approve: ({ name, kind, title, rawInput }) =>
            requestPermission({
              client,
              session,
              toolCallId: call.id,
              title,
              name,
              kind,
              input: rawInput,
            }),
        };
        result = await executeTool(call.function.name, input, toolContext);
      }

      process.stderr.write(
        `${AGENT_TITLE}: tool ${call.function.name} session=${session.id} ` +
          `status=${result.isError ? "failed" : "completed"}\n`,
      );

      await notify({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        status: result.isError ? "failed" : "completed",
        content: toToolCallContent(result),
        ...(result.locations ? { locations: result.locations } : {}),
        rawOutput: result.output,
      });

      session.history.push({
        role: "tool",
        tool_call_id: call.id,
        content: result.output,
      });
    }

    return signal.aborted ? "cancelled" : "ok";
  }

  /** Asks the client for permission on a mutating tool call. */
  async function requestPermission(params: {
    client: AgentContext;
    session: SessionState;
    toolCallId: string;
    title: string;
    name: string;
    kind: ToolKind;
    input: Record<string, unknown>;
  }): Promise<boolean> {
    const { session, name } = params;
    if (config.permissionMode === "allow") return true;
    if (session.deniedTools.has(name as ToolName)) return false;
    if (session.allowedTools.has(name as ToolName)) return true;

    try {
      const response = await params.client.request(
        methods.client.session.requestPermission,
        {
          sessionId: session.id,
          toolCall: {
            toolCallId: params.toolCallId,
            title: params.title,
            name: params.name,
            kind: params.kind,
            status: "pending",
            rawInput: params.input,
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            {
              optionId: "allow-always",
              name: `Allow ${name} for this session`,
              kind: "allow_always",
            },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            {
              optionId: "reject-always",
              name: `Reject ${name} for this session`,
              kind: "reject_always",
            },
          ],
        },
      );

      if (response.outcome.outcome !== "selected") return false;
      const optionId = response.outcome.optionId;
      if (optionId === "allow-always") {
        session.allowedTools.add(name as ToolName);
        session.deniedTools.delete(name as ToolName);
        return true;
      }
      if (optionId === "reject-always") {
        session.deniedTools.add(name as ToolName);
        session.allowedTools.delete(name as ToolName);
        return false;
      }
      return ["allow-once", "allow-always"].includes(optionId);
    } catch {
      // A client that does not implement the method cannot grant permission.
      return false;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

type Notifier = ReturnType<typeof createNotifier>;

/**
 * Resolves a prompt against the slash-command table.
 *
 * Returns `null` for anything that is not a command the table knows, so an
 * unknown `/foo` reaches the model as a plain message. A command that takes
 * no argument only matches when nothing follows its name: `/clear now` is a
 * message for the model, not a silent `/clear`.
 */
function matchSlashCommand(
  text: string,
  commands: Record<string, SlashCommand>,
): { handler: SlashCommand; arg: string } | null {
  if (!text.startsWith("/")) return null;

  const [name, ...rest] = text.split(/\s+/);
  // `startsWith("/")` means the split always yields a first token, so the
  // name needs no undefined fallback before the leading slash comes off.
  const handler = commands[(name as string).slice(1)];
  if (!handler) return null;

  const arg = rest.join(" ");
  if (arg && !handler.takesArg) return null;

  return { handler, arg };
}

function nextMessageId(session: SessionState): string {
  session.messageCounter += 1;
  return `msg_${session.id}_${session.messageCounter}`;
}

/**
 * Answers tool calls a cancelled turn never ran.
 *
 * The assistant message that requested them is already in the transcript, and
 * an OpenAI-style transcript needs one `tool` message per `tool_call_id`.
 * Leaving a call unanswered would make the next prompt's history invalid.
 */
function recordCancelledToolResults(
  session: SessionState,
  calls: Array<{ call: LlmToolCall }>,
): void {
  for (const { call } of calls) {
    session.history.push({
      role: "tool",
      tool_call_id: call.id,
      content: "Cancelled before execution.",
    });
  }
}

function toToolCallContent(result: ToolExecutionResult): ToolCallContent[] {
  const content: ToolCallContent[] = [];

  if (result.diff) {
    content.push({
      type: "diff",
      path: result.diff.path,
      oldText: result.diff.oldText ?? null,
      newText: result.diff.newText,
    });
  }
  if (result.terminalId)
    content.push({ type: "terminal", terminalId: result.terminalId });
  content.push({
    type: "content",
    content: { type: "text", text: result.output },
  });

  return content;
}

function buildReasoningOption(current: string): SessionConfigOption {
  return {
    type: "select",
    id: REASONING_CONFIG_ID,
    name: "Reasoning",
    description: "Reasoning effort used by the model",
    category: "thought_level",
    currentValue: current,
    options: REASONING_LEVELS.map((level) => ({
      value: level.value,
      name: level.name,
    })),
  };
}

/** The complete option set for a session, gated by the client's capabilities. */
function buildConfigOptions(
  session: SessionState,
  models: readonly CatalogModel[],
): SessionConfigOption[] {
  const options = [
    buildModelOption(models, session.model),
    buildReasoningOption(session.reasoningLevel),
  ];
  if (session.supportsBooleanConfig) {
    options.push({
      type: "boolean",
      id: COMPACTION_CONFIG_ID,
      name: "Auto-compaction",
      description: "Summarise the transcript when it nears the context limit",
      currentValue: session.compactionEnabled,
    });
  }
  return options;
}

/** Actionable text for the 402 codes Pollinations publishes. */
function budgetGuidance(code: string | null): string | null {
  if (code === "INSUFFICIENT_BALANCE") {
    return "Add pollen to the account, or switch to a free or quest model";
  }
  if (code === "KEY_BUDGET_EXHAUSTED") {
    return "Create a key with a larger budget, then log in again";
  }
  if (code === "QUEST_POLLEN_ONLY") {
    return "This model only accepts quest pollen; switch to a paid model or earn pollen";
  }
  return code ? "Run /usage to inspect the balance and recent usage" : null;
}

function toRequestError(error: unknown): RequestError {
  // Nothing inside the prompt handler throws a `RequestError` today: the
  // session lookup that does runs before the turn is entered. Kept so a call
  // site that starts throwing one keeps its code instead of being wrapped.
  /* v8 ignore next */
  if (error instanceof RequestError) return error;
  if (error instanceof LlmError) {
    const code = pollinationsErrorCode(error.body);
    const guidance = error.status === 402 ? budgetGuidance(code) : null;
    const data = {
      status: error.status,
      ...(code ? { code } : {}),
    };
    return RequestError.internalError(
      data,
      guidance ? `${error.message}. ${guidance}` : error.message,
    );
  }
  // Tools convert their own failures into error results, and the permission
  // gate swallows a client that refuses to answer, so no `ToolError` escapes
  // into this funnel either; the branch is the contract if that changes.
  /* v8 ignore next */
  if (error instanceof ToolError)
    return RequestError.internalError(undefined, error.message);
  if (error instanceof Error && error.name === "AbortError") {
    return RequestError.requestCancelled();
  }
  // Everything that can reject inside the prompt handler throws an `Error`
  // subclass (ToolError, RequestError, or the abort's DOMException, which the
  // check above already matched), so there is no non-`Error` to stringify.
  /* v8 ignore next */
  return RequestError.internalError(
    undefined,
    error instanceof Error ? error.message : String(error),
  );
}
