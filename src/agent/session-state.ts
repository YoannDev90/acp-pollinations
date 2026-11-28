import type { SessionUpdate } from "@agentclientprotocol/sdk";

import type { LlmMessage } from "../llm.js";
import type { McpConnection, McpToolBinding } from "../mcp/index.js";
import type { Skill } from "../skills.js";
import type { ToolName } from "../tools/index.js";

export type SessionState = {
  id: string;
  cwd: string;
  roots: string[];
  history: LlmMessage[];
  /** Conversation updates to replay on `session/load`, in receive order. */
  transcript: SessionUpdate[];
  model: string;
  title?: string;
  reasoningLevel: string;
  mode: string;
  /** Whether automatic transcript compaction may run for this session. */
  compactionEnabled: boolean;
  /** Whether the client accepts `type: "boolean"` config options. */
  supportsBooleanConfig: boolean;
  deleted?: boolean;
  allowedTools: Set<ToolName>;
  /** Tools the user rejected for the rest of the session; see `reject_always`. */
  deniedTools: Set<ToolName>;
  abort: AbortController | null;
  messageCounter: number;
  lastPromptTokens: number;
  costSoFar: number;
  mcpConnections: McpConnection[];
  mcpTools: Map<string, McpToolBinding>;
  mcpToolDefinitions: import("../llm.js").LlmToolDefinition[];
  /** Skills discovered when the session was opened; see `src/skills.ts`. */
  skills: Skill[];
};

export function createSessionState(params: {
  id: string;
  cwd: string;
  roots: string[];
  model: string;
  /** Mode the session opens in; `build` when the caller has no preference. */
  mode?: string;
  /** Reasoning effort the session opens at; `medium` by default. */
  reasoningLevel?: string;
  /** Automatic compaction is on unless the settings disable it. */
  compactionEnabled?: boolean;
  /** Set from the client capabilities that opened this session. */
  supportsBooleanConfig?: boolean;
  history?: LlmMessage[];
  transcript?: SessionUpdate[];
  skills?: Skill[];
}): SessionState {
  return {
    id: params.id,
    cwd: params.cwd,
    roots: params.roots,
    history: params.history ?? [],
    transcript: params.transcript ?? [],
    model: params.model,
    title: undefined,
    reasoningLevel: params.reasoningLevel ?? "medium",
    mode: params.mode ?? "build",
    compactionEnabled: params.compactionEnabled ?? true,
    supportsBooleanConfig: params.supportsBooleanConfig ?? false,
    deleted: false,
    allowedTools: new Set(),
    deniedTools: new Set(),
    abort: null,
    messageCounter: 0,
    lastPromptTokens: 0,
    costSoFar: 0,
    mcpConnections: [],
    mcpTools: new Map(),
    mcpToolDefinitions: [],
    skills: params.skills ?? [],
  };
}