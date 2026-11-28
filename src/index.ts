// ACP coding agent backed by Pollinations.
//
// The ACP wire protocol (JSON-RPC framing, method dispatch, schema validation,
// error mapping, terminal handles) comes from `@agentclientprotocol/sdk`;
// everything exported here is the Pollinations-specific agent behaviour.

export {
  AGENT_NAME,
  AGENT_TITLE,
  AGENT_VERSION,
  createPollinationsAgent,
  promptToText,
} from "./agent/server.js";
export type { CreatePollinationsAgentOptions, PollinationsAgentApp } from "./agent/server.js";

export {
  DEFAULT_APP_KEY,
  DEFAULT_AUTH_BASE_URL,
  DEFAULT_AUTH_SCOPE,
  DEFAULT_BASE_URL,
  DEFAULT_COMPACTION_THRESHOLD_TOKENS,
  DEFAULT_MAX_TURN_REQUESTS,
  DEFAULT_MODEL,
  resolveApiKey,
  resolveConfig,
  resolveEnvConfig,
} from "./config.js";
export type { AgentConfig, ResolveConfigOptions } from "./config.js";

export { runDeviceLogin } from "./login.js";
export type { DeviceLoginOptions } from "./login.js";
export { fetchAccountReport, formatAccountReport } from "./account.js";
export type { AccountBalance, AccountReport, AccountReportOptions, UsageSummary } from "./account.js";

export { installFileLogger } from "./logger.js";
export { LlmError, PollinationsLlm } from "./llm.js";
export type {
  LlmChatParams,
  LlmChunk,
  LlmContentPart,
  LlmMessage,
  LlmRole,
  LlmToolCall,
  LlmToolDefinition,
  LlmUsage,
  PollinationsLlmOptions,
} from "./llm.js";

export { createSseParser } from "./sse.js";
export type { SseEvent } from "./sse.js";

export {
  SKILL_FILE_NAME,
  defaultSkillRoots,
  discoverSkills,
  findSkill,
  isSkillCommandName,
  parseSkillMetadata,
  readSkillBody,
  renderSkillInvocation,
  renderSkillsIndex,
  skillCommandDescription,
  stripFrontmatter,
} from "./skills.js";
export type { Skill } from "./skills.js";

export {
  FALLBACK_MODELS,
  MODEL_CATALOG_TTL_MS,
  MODEL_CONFIG_ID,
  MODEL_GROUP_ORDER,
  buildModelOption,
  canonicalModelId,
  classifyTier,
  fetchModelCatalog,
  inferGroup,
  isKnownModel,
  modelRequestId,
  parseModelCatalog,
  supportsPromptCaching,
} from "./models.js";
export type { CatalogModel, FetchModelCatalogOptions, ModelGroup, PricingTier } from "./models.js";

export { LLM_TOOLS, TOOL_DEFINITIONS, ToolError, executeTool, globToRegExp } from "./tools/index.js";
export {
  connectMcpServer,
  connectMcpServers,
  isStdioMcpServer,
  mergeMcpBindings,
  normalizeMcpServer,
} from "./mcp/index.js";
export type { McpConnection, McpServerConfig, McpTool, McpToolBinding } from "./mcp/index.js";
export type {
  ToolContext,
  ToolDefinition,
  ToolExecutionResult,
  ToolLocation,
  ToolName,
} from "./tools/index.js";

export {
  LIST_PAGE_SIZE,
  MAX_PERSISTED_SESSIONS,
  SESSION_RECORD_VERSION,
  createSessionStore,
} from "./sessions/index.js";
export type {
  ListSessionsOptions,
  ListSessionsResult,
  PersistedSession,
  SessionStore,
  StoredSession,
} from "./sessions/index.js";

// Re-exported for consumers that build ACP messages against the same schema.
export { PROTOCOL_VERSION, methods } from "@agentclientprotocol/sdk";
