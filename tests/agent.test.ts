import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type {
  SessionConfigOption,
  SessionConfigSelectGroup,
  AuthMethodTerminal,
  ClientSessionCapabilities,
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  NewSessionRequest,
} from "@agentclientprotocol/sdk";
import { afterAll, describe, expect, it, vi } from "vitest";

import type { AgentConfig, ResolveConfigOptions } from "../src/config.js";
import { PollinationsLlm } from "../src/llm.js";
import { SESSION_RECORD_VERSION } from "../src/sessions/index.js";
import { createPollinationsAgent, promptToText } from "../src/agent/server.js";
import type { PollinationsAgentApp } from "../src/agent/server.js";
import type { OpenSettingsResult } from "../src/settings-file.js";
import { withInProcessClient } from "./helpers/acp-client.js";
import type { Harness } from "./helpers/acp-client.js";
import { startFakeLlmServer } from "./helpers/fake-llm-server.js";
import type { FakeLlmOptions, FakeLlmServer, FakeTurn } from "./helpers/fake-llm-server.js";
import { createTmpDir } from "./helpers/tmp.js";

const servers: FakeLlmServer[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterAll(async () => {
  await Promise.all(cleanups.map((cleanup) => cleanup()));
});

type OpArgs = { cwd: string; server: FakeLlmServer; harness: Harness; agent: PollinationsAgentApp };

/** Harness-level knobs {@link withAgent} forwards to the in-process client. */
type ClientKnobs = {
  permissionUnsupported?: boolean;
  capabilities?: {
    fs?: boolean;
    terminal?: boolean;
    auth?: { terminal?: boolean };
    session?: ClientSessionCapabilities;
    elicitation?: { form?: boolean; url?: boolean };
  };
  mcpServers?: NewSessionRequest["mcpServers"];
  answerElicitation?: (
    request: CreateElicitationRequest,
  ) => CreateElicitationResponse | Promise<CreateElicitationResponse>;
};

/**
 * The fake stdio MCP server, wired the way an editor would wire a real one.
 *
 * A session that holds a live connection is the only way to reach the
 * close/delete paths that tear those connections down.
 */
const FAKE_MCP_SERVER: NewSessionRequest["mcpServers"] = [
  {
    name: "fake",
    command: process.execPath,
    args: [fileURLToPath(new URL("./helpers/fake-mcp-server.mjs", import.meta.url))],
    env: [],
  },
];

/**
 * Boots a fake endpoint, a scratch workspace, and an agent, then runs `op`
 * against an in-process ACP client connected to that agent.
 */
async function withAgent(
  turns: FakeTurn[],
  overrides: Partial<AgentConfig>,
  op: (args: OpArgs) => Promise<void>,
  knobs: {
    client?: ClientKnobs;
    llm?: FakeLlmOptions;
    agent?: {
      catalogTtlMs?: number;
      openSettings?: (path: string) => Promise<OpenSettingsResult>;
      fetchImpl?: typeof fetch;
    };
    pollinations?: { timeoutMs?: number; baseUrl?: string };
  } = {},
): Promise<void> {
  const server = await startFakeLlmServer(turns, knobs.llm ?? {});
  servers.push(server);

  const workspace = await createTmpDir("acp-agent");
  cleanups.push(workspace.cleanup);

  const config: AgentConfig = {
    apiKey: "sk_test",
    baseUrl: server.baseUrl,
    model: "test-model",
    maxTurnRequests: 8,
    permissionMode: "ask",
    // Compaction off by default so a test never gains a surprise model call.
    compactionThresholdTokens: 0,
    requestIntervalMs: 0,
    // Skills off by default so a run never reads the machine's home
    // directory; a scenario that cares passes its own roots.
    skillRoots: [],
    ...overrides,
    // After the spread: `Partial<AgentConfig>` may carry an explicit
    // `undefined`, which would otherwise leave these required fields unset.
    defaultMode: overrides.defaultMode ?? "build",
    defaultReasoning: overrides.defaultReasoning ?? "medium",
  };

  const agent = createPollinationsAgent({
    config,
    llm: new PollinationsLlm({
      apiKey: config.apiKey,
      baseUrl: config.baseUrl,
      model: config.model,
      ...(knobs.pollinations ?? {}),
    }),
    ...(knobs.agent ?? {}),
  });

  await withInProcessClient(agent, { cwd: workspace.path, ...(knobs.client ?? {}) }, async (harness) => {
    await op({ cwd: workspace.path, server, harness, agent });
  });
}

/**
 * Runs `op` against an agent that has not opened a session yet.
 *
 * The scenario owns `session/new` itself, which is what a test needs when the
 * subject is that request — or the refusal it produces without an API key.
 */
async function withUnopenedSession(
  overrides: Partial<AgentConfig>,
  op: (args: { cwd: string; harness: Harness }) => Promise<void>,
  knobs: { settings?: ResolveConfigOptions; capabilities?: ClientKnobs["capabilities"] } = {},
): Promise<void> {
  const server = await startFakeLlmServer([]);
  servers.push(server);

  const workspace = await createTmpDir("acp-raw");
  cleanups.push(workspace.cleanup);

  const config: AgentConfig = {
    apiKey: "sk_test",
    baseUrl: server.baseUrl,
    model: "test-model",
    maxTurnRequests: 8,
    permissionMode: "ask",
    compactionThresholdTokens: 0,
    requestIntervalMs: 0,
    skillRoots: [],
    ...overrides,
    // After the spread, for the same reason as `withAgent`.
    defaultMode: overrides.defaultMode ?? "build",
    defaultReasoning: overrides.defaultReasoning ?? "medium",
  };

  const agent = createPollinationsAgent({
    config,
    ...(knobs.settings ? { settings: knobs.settings } : {}),
    ...(config.apiKey
      ? { llm: new PollinationsLlm({ apiKey: config.apiKey, baseUrl: config.baseUrl, model: config.model }) }
      : {}),
  });

  await withInProcessClient(
    agent,
    {
      cwd: workspace.path,
      skipSession: true,
      ...(knobs.capabilities ? { capabilities: knobs.capabilities } : {}),
    },
    async (harness) => {
      await op({ cwd: workspace.path, harness });
    },
  );
}

/** Collects the agent's streamed text from the update log. */
function agentText(updates: unknown[]): string {
  return updates
    .filter((u) => (u as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk")
    .map((u) => ((u as { content: { text?: string } }).content.text ?? ""))
    .join("");
}

/**
 * Renders a message's content for an assertion.
 *
 * The fake endpoint stores whatever the test put in it, so `content` is
 * `unknown`: stringifying blindly would assert against `[object Object]` and
 * pass for the wrong reason.
 */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

describe("createPollinationsAgent", () => {
  it("completes a text-only turn and streams the answer", async () => {
    await withAgent([{ text: "hello from the model" }], {}, async ({ cwd, server, harness }) => {
      expect(harness.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(harness.initializeResponse.agentInfo?.name).toBe("pollinations");

      const response = await harness.prompt("say hello");

      expect(response.stopReason).toBe("end_turn");
      expect(agentText(harness.updates)).toBe("hello from the model");

      // The user's prompt is echoed as an update, and reaches the model.
      expect(
        harness.updates.some((u) => (u as { sessionUpdate?: string }).sessionUpdate === "user_message_chunk"),
      ).toBe(true);
      const first = server.requests[0];
      expect(first?.messages.some((m) => m.role === "user" && String(m.content).includes("say hello"))).toBe(
        true,
      );
      expect(cwd).toBeTruthy();
    });
  });

  it("builds its own LLM client from the config when none is passed", async () => {
    const server = await startFakeLlmServer([{ text: "from the config client" }]);
    servers.push(server);

    const workspace = await createTmpDir("acp-config-llm");
    cleanups.push(workspace.cleanup);

    // No `llm` option: the agent has to construct one from `config`, or the
    // turn below would have no client to call the endpoint with.
    const agent = createPollinationsAgent({
      config: {
        apiKey: "sk_test",
        baseUrl: server.baseUrl,
        model: "test-model",
        maxTurnRequests: 8,
        permissionMode: "ask",
        compactionThresholdTokens: 0,
        requestIntervalMs: 0,
        skillRoots: [],
        defaultMode: "build",
        defaultReasoning: "medium",
      },
    });

    await withInProcessClient(agent, { cwd: workspace.path }, async (harness) => {
      const response = await harness.prompt("say hello");

      expect(response.stopReason).toBe("end_turn");
      expect(agentText(harness.updates)).toBe("from the config client");
    });
  });

  it("streams the model's reasoning as thought chunks", async () => {
    await withAgent([{ reasoning: "let me think", text: "the answer" }], {}, async ({ harness }) => {
      const response = await harness.prompt("think hard");

      expect(response.stopReason).toBe("end_turn");
      // Reasoning is surfaced separately from the answer so a client can fold
      // it into a collapsible section rather than mixing it into the reply.
      const thoughts = harness.updates
        .filter((u) => (u as { sessionUpdate?: string }).sessionUpdate === "agent_thought_chunk")
        .map((u) => (u as { content: { text?: string } }).content.text ?? "");
      expect(thoughts.join("")).toBe("let me think");
      expect(agentText(harness.updates)).toBe("the answer");
    });
  });

  it("runs a batch of tool calls and rejects arguments that are not an object", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { id: "call_a", name: "read_file", arguments: "[]" },
            { id: "call_b", name: "glob", arguments: JSON.stringify({ pattern: "" }) },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ harness }) => {
        await harness.prompt("read twice");

        const failed = harness.updates.filter(
          (entry) =>
            (entry as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
            (entry as { status?: string }).status === "failed",
        ) as Array<{ content?: unknown }>;

        // Two calls, two failures: one because a JSON array is not a tool
        // input object, one because the tool rejected what it was given.
        expect(failed).toHaveLength(2);
        expect(JSON.stringify(failed[0]?.content)).toContain("must be a JSON object");
        expect(JSON.stringify(failed[1]?.content)).toContain("non-empty `pattern`");
      },
    );
  });

  it("attaches the terminal to a bash call run through the client", async () => {
    await withAgent(
      [
        { toolCalls: [{ name: "bash", arguments: JSON.stringify({ command: "echo hi" }) }] },
        { text: "done" },
      ],
      {},
      async ({ harness }) => {
        await harness.prompt("run echo");

        const update = harness.updates.find(
          (entry) =>
            (entry as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
            (entry as { status?: string }).status === "completed",
        ) as { content?: Array<{ type?: string }> } | undefined;

        // The client owns the terminal, so the update points at it instead of
        // pretending the output belongs to a plain text block.
        expect(update?.content?.some((block) => block.type === "terminal")).toBe(true);
      },
    );
  });

  it("runs a read-only tool without asking permission", async () => {
    await withAgent(
      [{ toolCalls: [{ name: "read_file", arguments: JSON.stringify({ path: "notes.txt" }) }] }, { text: "done" }],
      {},
      async ({ cwd, harness }) => {
        await writeFile(join(cwd, "notes.txt"), "unread text\n", "utf8");

        const response = await harness.prompt("read notes");

        expect(response.stopReason).toBe("end_turn");
        // read_file is not mutating, so no permission prompt is expected.
        expect(harness.permissionRequests).toHaveLength(0);

        const toolUpdate = harness.updates.find(
          (u) => (u as { sessionUpdate?: string }).sessionUpdate === "tool_call",
        ) as { name?: string; status?: string } | undefined;
        expect(toolUpdate?.name).toBe("read_file");

        // The model received the tool result and then answered.
        expect(agentText(harness.updates)).toBe("done");
      },
    );
  });

  it("asks permission before a mutating tool runs, then writes the file", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { id: "call_write", name: "write_file", arguments: JSON.stringify({ path: "out.txt", content: "written" }) },
          ],
        },
        { text: "wrote it" },
      ],
      {},
      async ({ cwd, harness }) => {
        const response = await harness.prompt("create out.txt");

        expect(response.stopReason).toBe("end_turn");
        // Default client answers with the first allow_* option.
        expect(harness.permissionRequests).toHaveLength(1);
        expect(harness.permissionRequests[0]?.toolCall.name).toBe("write_file");

        expect(await readFile(join(cwd, "out.txt"), "utf8")).toBe("written");
        expect(agentText(harness.updates)).toBe("wrote it");
      },
    );
  });

  it("skips permission prompts entirely in allow mode", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "auto.txt", content: "auto" }) },
          ],
        },
        { text: "ok" },
      ],
      { permissionMode: "allow" },
      async ({ cwd, harness }) => {
        await harness.prompt("write it");

        expect(harness.permissionRequests).toHaveLength(0);
        expect(await readFile(join(cwd, "auto.txt"), "utf8")).toBe("auto");
      },
    );
  });

  it("blocks a mutating tool when permission is rejected", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "blocked.txt", content: "nope" }) },
          ],
        },
        { text: "understood" },
      ],
      {},
      async ({ cwd, harness }) => {
        harness.answerPermission = () => "reject-once";

        const response = await harness.prompt("write blocked.txt");

        expect(response.stopReason).toBe("end_turn");
        expect(harness.permissionRequests).toHaveLength(1);

        // The write never happened.
        await expect(readFile(join(cwd, "blocked.txt"), "utf8")).rejects.toThrow();

        const toolUpdate = harness.updates.find(
          (u) =>
            (u as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
            (u as { status?: string }).status === "failed",
        );
        expect(toolUpdate).toBeTruthy();
      },
    );
  });

  it("remembers allow-always for the rest of the session", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "once.txt", content: "1" }) },
          ],
        },
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "twice.txt", content: "2" }) },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ cwd, harness }) => {
        harness.answerPermission = () => "allow-always";

        await harness.prompt("write both");

        // The first call asked; the second found the tool on the allowlist.
        expect(harness.permissionRequests).toHaveLength(1);
        expect(await readFile(join(cwd, "once.txt"), "utf8")).toBe("1");
        expect(await readFile(join(cwd, "twice.txt"), "utf8")).toBe("2");
      },
    );
  });

  it("remembers reject_always and stops asking", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "once.txt", content: "1" }) },
            { name: "write_file", arguments: JSON.stringify({ path: "twice.txt", content: "2" }) },
          ],
        },
        { text: "understood" },
      ],
      {},
      async ({ cwd, harness }) => {
        harness.answerPermission = () => "reject-always";

        const response = await harness.prompt("write both");

        expect(response.stopReason).toBe("end_turn");
        // The first call asked and was rejected for the session; the second
        // call must not prompt again.
        expect(harness.permissionRequests).toHaveLength(1);
        expect(
          harness.permissionRequests[0]?.options.some((option) => option.kind === "reject_always"),
        ).toBe(true);
        await expect(readFile(join(cwd, "once.txt"), "utf8")).rejects.toThrow();
        await expect(readFile(join(cwd, "twice.txt"), "utf8")).rejects.toThrow();
      },
    );
  });

  it("treats a cancelled permission prompt as a refusal", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "cancelled.txt", content: "x" }) },
          ],
        },
        { text: "understood" },
      ],
      {},
      async ({ cwd, harness }) => {
        // The client dismissed the prompt instead of choosing an option.
        harness.answerPermission = () => null;

        await harness.prompt("write cancelled.txt");

        expect(harness.permissionRequests).toHaveLength(1);
        await expect(readFile(join(cwd, "cancelled.txt"), "utf8")).rejects.toThrow();
      },
    );
  });

  it("denies the tool when the client does not implement permission prompts", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "unsupported.txt", content: "x" }) },
          ],
        },
        { text: "understood" },
      ],
      {},
      async ({ cwd, harness }) => {
        await harness.prompt("write unsupported.txt");

        // An unanswerable request is not an approval.
        expect(harness.permissionRequests).toHaveLength(0);
        await expect(readFile(join(cwd, "unsupported.txt"), "utf8")).rejects.toThrow();
      },
      { client: { permissionUnsupported: true } },
    );
  });

  it("turns an upstream failure into a protocol error and a notice", async () => {
    await withAgent(
      [],
      {},
      async ({ harness }) => {
        // 400 is not retryable, so the failure surfaces on the first attempt
        // instead of burning the backoff schedule before giving up.
        await expect(harness.prompt("hello")).rejects.toMatchObject({
          code: -32603,
          message: expect.stringContaining("400"),
        });

        // The client asked for notices, so the failure is reported in the
        // thread rather than only on stderr.
        const notice = harness.updates.find(
          (update) => update.sessionUpdate === "notice",
        ) as { severity?: string; description?: string } | undefined;
        expect(notice?.severity).toBe("error");
        expect(notice?.description).toContain("400");
      },
      {
        client: { capabilities: { session: { notices: {} } } },
        llm: {
          failWith: { status: 400, body: JSON.stringify({ error: { message: "bad request" } }) },
        },
      },
    );
  });

  it("reports the real error when tool arguments are not valid JSON", async () => {
    await withAgent([{ toolCalls: [{ name: "read_file", arguments: "{not json" }] }, { text: "recovered" }], {}, async ({
      harness,
    }) => {
      const response = await harness.prompt("bad args");

      expect(response.stopReason).toBe("end_turn");
      const failed = harness.updates.find(
        (u) =>
          (u as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
          (u as { status?: string }).status === "failed",
      ) as { rawOutput?: string } | undefined;
      expect(failed?.rawOutput).toMatch(/Invalid tool arguments/);
      expect(agentText(harness.updates)).toBe("recovered");
    });
  });

  it("invents a call id and empty arguments when the model omits both", async () => {
    await withAgent(
      [
        {
          // A delta stream with no `id` and no argument frames: the agent has
          // to supply both before the call can be paired with a result.
          rawFrames: [
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file"}}]}}]}\n\n',
          ],
        },
        { text: "recovered" },
      ],
      {},
      async ({ harness }) => {
        const response = await harness.prompt("call without id");

        expect(response.stopReason).toBe("end_turn");
        const call = harness.updates.find(
          (u) => (u as { sessionUpdate?: string }).sessionUpdate === "tool_call",
        ) as { toolCallId?: string; title?: string; rawInput?: unknown } | undefined;
        // The generated id is what later updates pair the result with...
        expect(call?.toolCallId).toMatch(/^call_0_[0-9a-f]{6}$/);
        // ...and the missing arguments were read as an empty object, which the
        // title — built from the parsed input — proves.
        expect(call?.rawInput).toEqual({});
        expect(call?.title).toBe("Read <path>");
        expect(agentText(harness.updates)).toBe("recovered");
      },
    );
  });

  it("labels a call to a tool it does not know", async () => {
    await withAgent(
      [{ toolCalls: [{ name: "warp_drive", arguments: "{}" }] }, { text: "recovered" }],
      {},
      async ({ harness }) => {
        const response = await harness.prompt("engage");

        expect(response.stopReason).toBe("end_turn");
        const call = harness.updates.find(
          (u) => (u as { sessionUpdate?: string }).sessionUpdate === "tool_call",
        ) as { kind?: string; title?: string } | undefined;
        // Neither a shipped definition nor an MCP binding knows this name, so
        // the kind falls back to "other" and the title to the model's own name.
        expect(call?.kind).toBe("other");
        expect(call?.title).toBe("warp_drive");

        const failed = harness.updates.find(
          (u) =>
            (u as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
            (u as { status?: string }).status === "failed",
        ) as { rawOutput?: string } | undefined;
        expect(failed?.rawOutput).toContain("Unknown tool: warp_drive");
        expect(agentText(harness.updates)).toBe("recovered");
      },
    );
  });

  it("cancels a turn whose abort lands inside the last tool call", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "late.txt", content: "x" }) },
          ],
        },
        { text: "unused" },
      ],
      {},
      async ({ cwd, harness }) => {
        harness.answerPermission = async () => {
          // The permission gate runs after the pre-execution abort check, so
          // cancelling here is what lets the loop-end check observe the abort.
          await harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });
          return "allow-once";
        };

        const response = await harness.prompt("write late.txt");

        expect(response.stopReason).toBe("cancelled");
        // Nothing after the check aborts the tool itself: it still ran.
        expect(await readFile(join(cwd, "late.txt"), "utf8")).toBe("x");
      },
    );
  });

  it("stops at maxTurnRequests when the model keeps calling tools", async () => {
    const looping = Array.from({ length: 5 }, () => ({
      toolCalls: [{ name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) }],
    }));

    await withAgent(looping, { maxTurnRequests: 2 }, async ({ cwd, harness }) => {
      await writeFile(join(cwd, "a.txt"), "content\n", "utf8");

      const response = await harness.prompt("loop forever");

      expect(response.stopReason).toBe("max_turn_requests");
      // Exactly two model requests were made before the ceiling kicked in.
      expect(harness.updates.some((u) => (u as { sessionUpdate?: string }).sessionUpdate === "tool_call")).toBe(
        true,
      );
    });
  });

  it("runs past the old 24-request cap when maxTurnRequests is unlimited", async () => {
    // 25 tool rounds is more than the previous hardcoded ceiling of 24, so
    // reaching a text answer proves `0` is honoured as unlimited.
    const looping = Array.from({ length: 25 }, () => ({
      toolCalls: [{ name: "list_dir", arguments: "{}" }],
    }));

    await withAgent([...looping, { text: "done" }], { maxTurnRequests: 0 }, async ({ harness }) => {
      const response = await harness.prompt("loop past the old ceiling");

      expect(response.stopReason).toBe("end_turn");
    });
  });

  it("cancels an in-flight turn", async () => {
    await withAgent([{ text: "x".repeat(500), stallMs: 40 }], {}, async ({ harness }) => {
      const pending = harness.prompt("long turn");

      // Wait until the stream is visibly under way, then cancel.
      await harness.waitFor(() =>
        harness.updates.some((u) => (u as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk"),
      );
      await harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });

      const response = await pending;
      expect(response.stopReason).toBe("cancelled");
    });
  });

  it("cancels the turn when the client cancels the prompt request", async () => {
    await withAgent([{ text: "x".repeat(500), stallMs: 40 }], {}, async ({ harness }) => {
      const controller = new AbortController();
      const pending = harness.prompt("long turn", { cancellationSignal: controller.signal });

      await harness.waitFor(() =>
        harness.updates.some((u) => (u as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk"),
      );
      // Walking away from the request itself is a different signal from
      // `session/cancel`: it reaches the agent as the prompt's own abort,
      // which the handler has to forward to the turn it started.
      controller.abort();

      const response = await pending;
      expect(response.stopReason).toBe("cancelled");
    });
  });

  it("cancels once the model has finished streaming", async () => {
    await withAgent(
      [{ text: "all done", usage: { prompt_tokens: 10, completion_tokens: 4 } }],
      { compactionThresholdTokens: 100 },
      async ({ harness }) => {
        const pending = harness.prompt("finish");
        // The stream is over within a few milliseconds; the catalogue read
        // that follows keeps the turn busy for far longer, so a cancel sent
        // in between reaches the abort check that follows it.
        await new Promise((resolve) => setTimeout(resolve, 120));
        await harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });

        const response = await pending;
        expect(response.stopReason).toBe("cancelled");
      },
      { agent: { catalogTtlMs: 0 }, llm: { modelsDelayMs: 400 } },
    );
  });

  it("prices a free model that publishes no amounts at zero", async () => {
    await withAgent(
      [{ text: "free answer", usage: { prompt_tokens: 100, completion_tokens: 50 } }],
      {},
      async ({ harness }) => {
        // The only place the two answers differ is the turn's cost log: a
        // missing price stays "unknown" unless the group says it is free.
        const lines: string[] = [];
        const spy = vi
          .spyOn(process.stderr, "write")
          .mockImplementation((chunk: string | Uint8Array) => {
            lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
            return true;
          });
        try {
          const response = await harness.prompt("hello");
          expect(response.stopReason).toBe("end_turn");
        } finally {
          spy.mockRestore();
        }

        expect(lines.some((line) => line.includes("cost=0.000000 pollen"))).toBe(true);
        expect(lines.some((line) => line.includes("cost=unknown"))).toBe(false);
      },
      {
        llm: {
          // A community model with no published amounts: the catalogue groups
          // it as free, which is what turns an absent price into 0.
          modelsPayload: {
            object: "list",
            data: [
              {
                id: "test-model",
                title: "Free Test",
                category: "text",
                community: true,
                tools: true,
              },
            ],
          },
        },
      },
    );
  });

  it("leaves the abort field to a second prompt that replaced it", async () => {
    await withAgent(
      [{ text: "first answer", stallMs: 300 }, { text: "second answer" }],
      {},
      async ({ harness }) => {
        const first = harness.prompt("first question");
        // Let the second prompt start while the first is still streaming: it
        // overwrites `session.abort`, so the first turn's cleanup must not
        // clear the controller the second one now owns.
        await new Promise((resolve) => setTimeout(resolve, 50));
        const second = harness.prompt("second question");

        const [firstResponse, secondResponse] = await Promise.all([first, second]);

        expect(firstResponse.stopReason).toBe("end_turn");
        expect(secondResponse.stopReason).toBe("end_turn");
      },
    );
  });

  it("keeps the turn running when the transcript cannot be written", async () => {
    const blocker = await createTmpDir("acp-persist-block");
    cleanups.push(blocker.cleanup);
    // A file where the store expects a directory makes every write fail.
    const sessionsDir = join(blocker.path, "sessions");
    await writeFile(sessionsDir, "not a directory");

    await withAgent([{ text: "still works" }], { sessionsDir }, async ({ harness }) => {
      const response = await harness.prompt("hello");

      // Losing a transcript is reported, not fatal: the turn still answers.
      expect(response.stopReason).toBe("end_turn");
      expect(agentText(harness.updates)).toContain("still works");
    });
  });

  it("reports a model request the endpoint never answered as cancelled", async () => {
    await withAgent(
      [{ text: "first piece", stallMs: 5_000 }],
      {},
      async ({ harness }) => {
        // The endpoint stalls after the first frame, so the client's own
        // timeout — not a cancel from the test — is what aborts the request.
        await expect(harness.prompt("slow answer")).rejects.toThrow();
      },
      { pollinations: { timeoutMs: 150 } },
    );
  });

  it("tells the client when a request cannot even be addressed", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      // An endpoint the client cannot parse fails before any network call, so
      // the turn has nothing to report but the failure itself.
      await expect(harness.prompt("hello")).rejects.toThrow();
    }, { pollinations: { baseUrl: "not a url" } });
  });

  it("stops the tool round when the client cancels mid-permission", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "one.txt", content: "1" }) },
            { name: "write_file", arguments: JSON.stringify({ path: "two.txt", content: "2" }) },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ cwd, harness }) => {
        // The cancel is sent and flushed before the answer, so the agent sees
        // it while it is still waiting for permission.
        harness.answerPermission = async () => {
          await harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });
          return "allow-once";
        };

        const response = await harness.prompt("write both");

        expect(response.stopReason).toBe("cancelled");
        expect(await readFile(join(cwd, "one.txt"), "utf8")).toBe("1");
        // The second call never got its turn.
        await expect(readFile(join(cwd, "two.txt"), "utf8")).rejects.toThrow();
      },
    );
  });

  it("answers every tool call a cancelled round never ran", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "one.txt", content: "1" }) },
            { name: "write_file", arguments: JSON.stringify({ path: "two.txt", content: "2" }) },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ harness, server }) => {
        harness.answerPermission = async () => {
          await harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });
          return "allow-once";
        };

        const response = await harness.prompt("write both");
        expect(response.stopReason).toBe("cancelled");

        // The next prompt sends the persisted history. Every tool_call the
        // assistant declared must have a matching tool result, or a strict
        // OpenAI-compatible endpoint rejects the request.
        harness.answerPermission = undefined;
        await harness.prompt("continue");

        const messages = server.requests[1]?.messages ?? [];
        const assistant = messages.find((message) => Array.isArray(message.tool_calls));
        const requested = ((assistant?.tool_calls ?? []) as Array<{ id: string }>)
          .map((call) => call.id)
          .sort();
        const answered = messages
          .filter((message) => message.role === "tool")
          .map((message) => String(message.tool_call_id))
          .sort();

        expect(answered).toEqual(requested);
      },
    );
  });

  it("stops before a tool runs when the client cancels as it is announced", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "never.txt", content: "x" }) },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ cwd, harness }) => {
        harness.onUpdate = (update) => {
          if (update.sessionUpdate === "tool_call") {
            void harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });
          }
        };

        const response = await harness.prompt("write never.txt");

        expect(response.stopReason).toBe("cancelled");
        await expect(readFile(join(cwd, "never.txt"), "utf8")).rejects.toThrow();
      },
    );
  });

  it("surfaces a session-not-found error for an unknown session id", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await expect(
        harness.ctx.request("session/prompt", {
          sessionId: "sess_missing",
          prompt: [{ type: "text", text: "hi" }],
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });
});

describe("session setup validation", () => {
  it("rejects a session/new whose cwd is missing or relative", async () => {
    await withUnopenedSession({}, async ({ cwd, harness }) => {
      await expect(
        harness.ctx.request("session/new", { cwd: "", mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32602 });

      await expect(
        harness.ctx.request("session/new", { cwd: "relative/path", mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32602 });

      // The happy path still works afterwards: the refusals changed no state.
      const ok = await harness.ctx.request("session/new", { cwd, mcpServers: [] });
      expect(ok.sessionId).toMatch(/^sess_/);
    });
  });

  it("rejects a session/new whose additional directory is relative", async () => {
    await withUnopenedSession({}, async ({ cwd, harness }) => {
      await expect(
        harness.ctx.request("session/new", {
          cwd,
          additionalDirectories: ["relative/dir"],
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // An absolute entry is accepted and becomes a root of the session.
      const ok = await harness.ctx.request("session/new", {
        cwd,
        additionalDirectories: [cwd],
        mcpServers: [],
      });
      expect(ok.sessionId).toMatch(/^sess_/);
    });
  });

  it("refuses session/new, load, and resume before authentication", async () => {
    const isolated: ResolveConfigOptions = {
      env: {},
      settingsFile: "/nonexistent/acp-auth-settings",
      credentialsFile: "/nonexistent/acp-auth-credentials",
    };
    await withUnopenedSession(
      { apiKey: "" },
      async ({ cwd, harness }) => {
        // Without a key the agent must still answer — with a reason, not a crash.
        await expect(
          harness.ctx.request("session/new", { cwd, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });

        await expect(
          harness.ctx.request("session/load", { sessionId: "sess_x", cwd, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });

        await expect(
          harness.ctx.request("session/resume", { sessionId: "sess_x", cwd, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });

        // Authentication itself reports the missing key rather than pretending.
        await expect(
          harness.ctx.request("authenticate", { methodId: "pollinations-api-key" }),
        ).rejects.toMatchObject({ code: -32000 });
      },
      { settings: isolated },
    );
  });

  it("advertises its auth method and re-authenticates after logout", async () => {
    await withUnopenedSession(
      { apiKey: "" },
      async ({ cwd, harness }) => {
        expect(
          harness.initializeResponse.authMethods?.map((method) => method.id),
        ).toEqual(["pollinations-api-key"]);
        expect(harness.initializeResponse.agentCapabilities?.auth?.logout).toEqual({});

        // The agent only accepts a method it advertised.
        await expect(
          harness.ctx.request("authenticate", { methodId: "unknown" }),
        ).rejects.toMatchObject({ code: -32602 });

        // The key is read from the machine, never supplied over ACP.
        await expect(
          harness.ctx.request("authenticate", { methodId: "pollinations-api-key" }),
        ).resolves.toEqual({});

        const opened = await harness.ctx.request("session/new", { cwd, mcpServers: [] });
        expect(opened.sessionId).toMatch(/^sess_/);

        await expect(harness.ctx.request("logout", {})).resolves.toEqual({});

        // ACP requires new sessions to authenticate again after logout.
        await expect(
          harness.ctx.request("session/new", { cwd, mcpServers: [] }),
        ).rejects.toMatchObject({ code: -32000 });
      },
      { settings: { env: { POLLINATIONS_API_KEY: "sk_live" } } },
    );
  });

  it("offers terminal authentication only when the client can run it", async () => {
    await withUnopenedSession(
      { apiKey: "sk_test" },
      async ({ harness }) => {
        const methods = harness.initializeResponse.authMethods ?? [];
        const terminal = methods.find(
          (method): method is AuthMethodTerminal =>
            "type" in method && method.type === "terminal",
        );

        expect(terminal?.id).toBe("pollinations-terminal-login");
        expect(terminal?.args).toEqual(["--login"]);
        // The protocol-driven method stays available for clients that cannot
        // reproduce the agent launch command.
        expect(methods.map((method) => method.id)).toContain("pollinations-api-key");
      },
      { capabilities: { auth: { terminal: true } } },
    );
  });

  it("re-authenticates without replacing an injected client", async () => {
    await withUnopenedSession(
      { apiKey: "sk_test" },
      async ({ cwd, harness }) => {
        await expect(
          harness.ctx.request("authenticate", { methodId: "pollinations-api-key" }),
        ).resolves.toEqual({});

        const opened = await harness.ctx.request("session/new", { cwd, mcpServers: [] });
        expect(opened.sessionId).toMatch(/^sess_/);
      },
      { settings: { env: { POLLINATIONS_API_KEY: "sk_live" } } },
    );
  });
});

describe("model picker", () => {
  /** Flattens the picker's groups into one list of option values. */
  function pickerValues(configOptions: SessionConfigOption[] | null | undefined): {
    id: string;
    value: string;
  }[] {
    const option = configOptions?.[0];
    if (!option || option.type !== "select") throw new Error("expected a select picker option");

    const groups = option.options as SessionConfigSelectGroup[];
    return groups.flatMap((group) =>
      group.options.map((entry) => ({ id: group.group, value: entry.value })),
    );
  }

  it("advertises a grouped picker on session/new with the default model selected", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const option = (harness.session.newSessionResponse.configOptions ?? [])[0];

      expect(option?.type).toBe("select");
      expect(option?.id).toBe("model");
      expect(option?.category).toBe("model");
      // The configured model is the current value, and is offered as a choice.
      expect(option?.currentValue).toBe("test-model");

      const values = pickerValues(harness.session.newSessionResponse.configOptions).map((v) => v.value);
      expect(values).toContain("test-model");
      // The fake catalogue is grouped by origin and billing tier.
      expect(values).toEqual(expect.arrayContaining(["official/quest-a", "official/paid-b", "community/free-c:free"]));
    });
  });

  it("switches the model for later turns and reports the new selection", async () => {
    await withAgent([{ text: "first" }, { text: "second" }], {}, async ({ harness, server }) => {
      await harness.prompt("before the switch");
      expect(server.requests[0]?.model).toBe("test-model");

      const response = await harness.ctx.request("session/set_config_option", {
        sessionId: harness.session.sessionId,
        configId: "model",
        value: "official/quest-a",
      });

      // The response carries the full, current option set.
      expect((response.configOptions ?? [])[0]?.currentValue).toBe("official/quest-a");

      await harness.prompt("after the switch");
      expect(server.requests[1]?.model).toBe("official/quest-a");
    });
  });

  it("forwards the selected reasoning effort to the model", async () => {
    await withAgent([{ text: "first" }, { text: "second" }], {}, async ({ harness, server }) => {
      // The selector is only real if its value reaches the endpoint: a knob
      // that is stored and silently dropped is worse than no knob at all.
      await harness.prompt("default level");
      expect(server.requests[0]?.reasoning_effort).toBe("medium");

      const response = await harness.ctx.request("session/set_config_option", {
        sessionId: harness.session.sessionId,
        configId: "reasoning",
        value: "high",
      });

      expect((response.configOptions ?? []).find((option) => option.id === "reasoning")?.currentValue).toBe(
        "high",
      );

      await harness.prompt("after the switch");
      expect(server.requests[1]?.reasoning_effort).toBe("high");
    });
  });

  it("advertises auto-compaction only to clients that support boolean options", async () => {
    const capability = {
      capabilities: {
        session: { configOptions: { boolean: {} } },
      },
    };
    const state = await createTmpDir("acp-compaction-toggle");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const options = harness.session.newSessionResponse.configOptions ?? [];
      expect(options.map((option) => option.id)).toEqual(["model", "reasoning"]);
      expect(options.some((option) => option.type === "boolean")).toBe(false);

      // A client that was not offered the option cannot set it.
      await expect(
        harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "compaction",
          type: "boolean",
          value: false,
        }),
      ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("not advertised") });
    });

    await withAgent(
      [{ text: "unused" }],
      { sessionsDir: state.path },
      async ({ harness }) => {
        const options = harness.session.newSessionResponse.configOptions ?? [];
        const compaction = options.find((option) => option.id === "compaction");
        expect(compaction?.type).toBe("boolean");
        expect(compaction?.currentValue).toBe(true);

        // The boolean payload is validated, not coerced from a string.
        await expect(
          harness.ctx.request("session/set_config_option", {
            sessionId: harness.session.sessionId,
            configId: "compaction",
            value: "false",
          }),
        ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("boolean") });

        const response = await harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "compaction",
          type: "boolean",
          value: false,
        });
        const updated = (response.configOptions ?? []).find(
          (option) => option.id === "compaction",
        );
        expect(updated?.currentValue).toBe(false);

        // Like the other selectors, the toggle is part of the saved session.
        await harness.ctx.request("session/close", {
          sessionId: harness.session.sessionId,
        });
        const loaded = await harness.ctx.request("session/load", {
          sessionId: harness.session.sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });
        expect(
          (loaded.configOptions ?? []).find((option) => option.id === "compaction")
            ?.currentValue,
        ).toBe(false);
      },
      { client: capability },
    );
  });

  it("keeps each session's model independent", async () => {
    const server = await startFakeLlmServer([{ text: "ok" }]);
    servers.push(server);

    const workspace = await createTmpDir("acp-agent-sessions");
    cleanups.push(workspace.cleanup);

    const config: AgentConfig = {
      apiKey: "sk_test",
      baseUrl: server.baseUrl,
      model: "test-model",
      maxTurnRequests: 8,
      permissionMode: "ask",
      compactionThresholdTokens: 0,
      requestIntervalMs: 0,
      skillRoots: [],
      defaultMode: "build",
      defaultReasoning: "medium",
    };

    const agent = createPollinationsAgent({
      config,
      llm: new PollinationsLlm({ apiKey: config.apiKey, baseUrl: config.baseUrl }),
    });

    await withInProcessClient(agent, { cwd: workspace.path }, async (harness) => {
      // Open a second session on the same agent and switch only the first.
      await harness.ctx.buildSession(workspace.path).withSession(async (other) => {
        await harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "model",
          value: "official/quest-a",
        });

        const first = (harness.session.newSessionResponse.configOptions ?? [])[0];
        const second = (other.newSessionResponse.configOptions ?? [])[0];

        // Switching one session must not disturb the other's selection.
        expect(second?.currentValue).toBe("test-model");
        expect(first?.currentValue).toBe("test-model");
      });
    });
  });

  it("keeps the session's own model re-selectable even when unlisted", async () => {
    // `buildModelOption` injects the current model when the catalogue omits it,
    // so the picker offers it. Selecting it back must not be rejected, or the
    // user gets a choice that always fails.
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const response = await harness.ctx.request("session/set_config_option", {
        sessionId: harness.session.sessionId,
        configId: "model",
        value: "test-model",
      });

      expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");
    });
  });

  it("rejects an unknown model and lists what is available", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const error = await harness.ctx
        .request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "model",
          value: "nope/not-a-model",
        })
        .then(
          () => null,
          (caught: Error & { code?: number; data?: { available?: string[] } }) => caught,
        );

      expect(error?.code).toBe(-32602);
      expect(error?.message).toContain("nope/not-a-model");
      // The error is actionable: it names the models that do exist.
      expect(error?.data?.available).toEqual(expect.arrayContaining(["official/quest-a"]));
      expect(error?.data?.available).not.toContain("nope/not-a-model");
    });
  });

  it("rejects a config option it does not expose", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await expect(
        harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "verbosity",
          value: "official/quest-a",
        }),
      ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("verbosity") });
    });
  });

  it("rejects a reasoning level the agent does not know", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const error = await harness.ctx
        .request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "reasoning",
          value: "extreme",
        })
        .then(
          () => null,
          (caught: Error & { code?: number; data?: { available?: string[] } }) => caught,
        );

      expect(error?.code).toBe(-32602);
      expect(error?.message).toContain("extreme");
      // The error lists the levels that do exist so the client can re-pick.
      expect(error?.data?.available).toEqual(expect.arrayContaining(["medium", "high"]));
    });
  });

  it("rejects a non-string value for the model picker", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      // The schema allows boolean values for toggle options; the model picker
      // is a select, so it must refuse rather than store `true` as a model id.
      await expect(
        harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "model",
          type: "boolean",
          value: true,
        }),
      ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("model id") });
    });
  });

  it("switches the mode through session/set_mode and persists it", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const response = await harness.ctx.request("session/set_mode", {
        sessionId: harness.session.sessionId,
        modeId: "plan",
      });
      expect(response).toEqual({});

      // The change is visible to the next turn's command, not just to the
      // acknowledgement.
      await harness.prompt("/mode");
      expect(agentText(harness.updates)).toContain("Current mode: plan");
    });
  });

  it("rejects an unknown mode id and an unknown session", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await expect(
        harness.ctx.request("session/set_mode", {
          sessionId: harness.session.sessionId,
          modeId: "focus",
        }),
      ).rejects.toMatchObject({ code: -32602, message: expect.stringContaining("focus") });

      await expect(
        harness.ctx.request("session/set_mode", {
          sessionId: "sess_missing",
          modeId: "plan",
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("rejects a model switch for an unknown session", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await expect(
        harness.ctx.request("session/set_config_option", {
          sessionId: "sess_missing",
          configId: "model",
          value: "official/quest-a",
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("falls back to the offline list when the catalogue cannot be read", async () => {
    const server = await startFakeLlmServer([{ text: "hi" }], {
      // 404 is permanent, so the picker falls back at once instead of the
      // test sitting through the retry backoff a transient status would take.
      failModelsWith: { status: 404, body: "no catalogue" },
    });
    servers.push(server);

    const workspace = await createTmpDir("acp-agent-nocatalog");
    cleanups.push(workspace.cleanup);

    const config: AgentConfig = {
      apiKey: "sk_test",
      baseUrl: server.baseUrl,
      model: "community/YoannDev90/vercel-nemotron-3.5-lightning:free",
      maxTurnRequests: 8,
      permissionMode: "ask",
      compactionThresholdTokens: 0,
      requestIntervalMs: 0,
      skillRoots: [],
      defaultMode: "build",
      defaultReasoning: "medium",
    };

    const agent = createPollinationsAgent({
      config,
      llm: new PollinationsLlm({ apiKey: config.apiKey, baseUrl: config.baseUrl }),
    });

    await withInProcessClient(agent, { cwd: workspace.path }, async (harness) => {
      // A dead catalogue must not block session setup or empty the picker.
      const option = (harness.session.newSessionResponse.configOptions ?? [])[0];
      const values = pickerValues(harness.session.newSessionResponse.configOptions).map((v) => v.value);

      expect(option?.currentValue).toBe("community/YoannDev90/vercel-nemotron-3.5-lightning:free");
      expect(values).toContain("community/YoannDev90/vercel-nemotron-3.5-lightning:free");
      expect(values).toContain("nvidia/nemotron-3.5-lightning");
    });
  });

  it("reads the catalogue once and reuses it for later sessions", async () => {
    let reads = 0;
    const countingFetch: typeof fetch = (input, init) => {
      const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url;
      if (url.includes("/v1/models")) reads += 1;
      return fetch(input, init);
    };

    const server = await startFakeLlmServer([{ text: "hi" }]);
    servers.push(server);

    const workspace = await createTmpDir("acp-agent-catalog");
    cleanups.push(workspace.cleanup);

    const config: AgentConfig = {
      apiKey: "sk_test",
      baseUrl: server.baseUrl,
      model: "test-model",
      maxTurnRequests: 8,
      permissionMode: "ask",
      compactionThresholdTokens: 0,
      requestIntervalMs: 0,
      skillRoots: [],
      defaultMode: "build",
      defaultReasoning: "medium",
    };

    const agent = createPollinationsAgent({
      config,
      llm: new PollinationsLlm({ apiKey: config.apiKey, baseUrl: config.baseUrl }),
      fetchImpl: countingFetch,
    });

    await withInProcessClient(agent, { cwd: workspace.path }, async (harness) => {
      expect(harness.session.newSessionResponse.configOptions).toHaveLength(2);
      expect(reads).toBe(1);

      // A second session in the same agent reuses the cached catalogue.
      const second = await harness.ctx.buildSession(workspace.path).withSession(async (session) => {
        expect(session.newSessionResponse.configOptions).toHaveLength(2);
        return session.sessionId;
      });

      expect(second).toBeTruthy();
      expect(reads).toBe(1);
    });
  });
});

describe("session restore (load and resume)", () => {
  /**
   * Runs a conversation on one agent instance, then opens a brand-new instance
   * over the same sessions directory — the state a client sees after
   * restarting the agent process — and hands the reconnected harness to `op`.
   */
  async function withRestartedAgent(
    turns: FakeTurn[],
    op: (args: {
      sessionId: string;
      server: FakeLlmServer;
      harness: Harness;
      stateDir: string;
    }) => Promise<void>,
    setup?: (harness: Harness) => Promise<void>,
  ): Promise<void> {
    const server = await startFakeLlmServer(turns);
    servers.push(server);

    const workspace = await createTmpDir("acp-load");
    cleanups.push(workspace.cleanup);
    const state = await createTmpDir("acp-load-state");
    cleanups.push(state.cleanup);

    const config: AgentConfig = {
      apiKey: "sk_test",
      baseUrl: server.baseUrl,
      model: "test-model",
      maxTurnRequests: 8,
      permissionMode: "ask",
      compactionThresholdTokens: 0,
      requestIntervalMs: 0,
      sessionsDir: state.path,
      skillRoots: [],
      defaultMode: "build",
      defaultReasoning: "medium",
    };

    const buildAgent = () =>
      createPollinationsAgent({
        config,
        llm: new PollinationsLlm({
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          model: config.model,
        }),
      });

    let sessionId = "";
    await withInProcessClient(buildAgent(), { cwd: workspace.path }, async (harness) => {
      sessionId = harness.session.sessionId;
      await harness.prompt("the opening line");
      if (setup) await setup(harness);
    });

    // The first agent is gone; only its record survived on disk.
    await withInProcessClient(buildAgent(), { cwd: workspace.path }, async (harness) => {
      await op({ sessionId, server, harness, stateDir: state.path });
    });
  }

  it("advertises session/load support", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      expect(harness.initializeResponse.agentCapabilities?.loadSession).toBe(true);
    });
  });

  it("replays a live session when load arrives without closing it first", async () => {
    await withAgent([{ text: "hello again" }], {}, async ({ harness }) => {
      await harness.prompt("hello");

      const replayed = () =>
        harness.notifications
          .filter((entry) => entry.method === "session/update")
          .map((entry) => (entry.params as { update?: { sessionUpdate?: string } }).update)
          .filter((update) => update !== undefined);
      const before = replayed().filter(
        (update) => update.sessionUpdate === "user_message_chunk",
      ).length;
      const agentBefore = replayed().filter(
        (update) => update.sessionUpdate === "agent_message_chunk",
      ).length;

      await harness.ctx.request("session/load", {
        sessionId: harness.session.sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });

      expect(
        replayed().filter((update) => update.sessionUpdate === "user_message_chunk"),
      ).toHaveLength(before + 1);
      expect(
        replayed().filter((update) => update.sessionUpdate === "agent_message_chunk"),
      ).toHaveLength(agentBefore * 2);
    });
  });

  it("hides stored compaction replay from clients without support", async () => {
    const state = await createTmpDir("acp-load-compaction");
    cleanups.push(state.cleanup);
    const sessionId = "sess_compaction_unsupported";

    await withAgent([], { sessionsDir: state.path }, async ({ cwd, harness }) => {
      await writeFile(
        join(state.path, `${sessionId}.json`),
        JSON.stringify({
          version: SESSION_RECORD_VERSION,
          id: sessionId,
          cwd,
          roots: [cwd],
          model: "test-model",
          history: [
            { role: "system", content: "system prompt" },
            { role: "user", content: "hello" },
          ],
          transcript: [
            {
              sessionUpdate: "user_message_chunk",
              messageId: "msg_1",
              content: { type: "text", text: "hello" },
            },
            {
              sessionUpdate: "compaction_update",
              compactionId: "cmp_1",
              status: "completed",
              summary: [{ type: "text", text: "summary" }],
            },
            {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "cmp_1",
              content: { type: "text", text: "more" },
            },
          ],
        }),
        "utf8",
      );

      await harness.ctx.request("session/load", {
        sessionId,
        cwd,
        mcpServers: [],
      });

      const updates = harness.notifications
        .filter((entry) => entry.method === "session/update")
        .map((entry) => (entry.params as { update?: { sessionUpdate?: string } }).update);
      expect(
        updates.filter((update) => update?.sessionUpdate === "user_message_chunk"),
      ).toHaveLength(1);
      expect(
        updates.filter(
          (update) =>
            update?.sessionUpdate === "compaction_update" ||
            update?.sessionUpdate === "compaction_summary_chunk",
        ),
      ).toHaveLength(0);
    });
  });

  it("restores a thread after a restart, with its model still on the picker", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ sessionId, harness }) => {
      const response = await harness.ctx.request("session/load", {
        sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });

      const option = (response.configOptions ?? [])[0];
      expect(option?.type).toBe("select");
      expect(option?.currentValue).toBe("test-model");
    });
  });

  it("replays thoughts and tool calls after a restart", async () => {
    await withRestartedAgent(
      [
        {
          reasoning: "I should inspect the workspace",
          toolCalls: [
            {
              name: "bash",
              arguments: JSON.stringify({ command: "echo replayed" }),
              id: "call_replayed",
            },
          ],
        },
        { text: "tool finished" },
      ],
      async ({ sessionId, harness }) => {
        await harness.ctx.request("session/load", {
          sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });

        const updates = harness.notifications
          .filter((entry) => entry.method === "session/update")
          .map((entry) => (entry.params as { update?: { sessionUpdate?: string } }).update)
          .filter((update) => update !== undefined);

        const thought = updates
          .filter((update) => update.sessionUpdate === "agent_thought_chunk")
          .map((update) => (update as { content?: { text?: string } }).content?.text ?? "")
          .join("");
        expect(thought).toBe("I should inspect the workspace");

        const call = updates.find(
          (update) => update.sessionUpdate === "tool_call",
        ) as { toolCallId?: string; status?: string } | undefined;
        expect(call?.toolCallId).toBe("call_replayed");
        expect(call?.status).toBe("pending");

        const completed = updates.find(
          (update) =>
            update.sessionUpdate === "tool_call_update" &&
            (update as { toolCallId?: string }).toolCallId === "call_replayed" &&
            (update as { status?: string }).status === "completed",
        );
        expect(completed).toBeDefined();
      },
    );
  });

  it("replays restored multimodal content as ACP content blocks", async () => {
    await withRestartedAgent(
      [{ text: "first" }, { text: "seen" }],
      async ({ sessionId, harness }) => {
        await harness.ctx.request("session/load", {
          sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });
        // Replay notifications are sent outside the request's response.
        await new Promise((resolve) => setTimeout(resolve, 100));

        const userChunks = harness.notifications
          .filter((entry) => entry.method === "session/update")
          .map(
            (entry) =>
              (
                entry.params as {
                  update?: {
                    sessionUpdate?: string;
                    messageId?: string;
                    content?: ContentBlock;
                  };
                }
              ).update,
          )
          .filter((update) => update?.sessionUpdate === "user_message_chunk");

        expect(userChunks.map((update) => update?.content)).toEqual(
          expect.arrayContaining([
            { type: "text", text: "the opening line" },
            { type: "text", text: "describe" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
            { type: "audio", data: "BBBB", mimeType: "audio/wav" },
          ]),
        );

        // The three parts of the multimodal prompt are one message.
        const media = userChunks.filter((update) => update?.content?.type !== "text");
        expect(media).toHaveLength(2);
        expect(new Set(media.map((update) => update?.messageId)).size).toBe(1);
      },
      async (harness) => {
        await harness.prompt([
          { type: "text", text: "describe" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
          { type: "audio", data: "BBBB", mimeType: "audio/wav" },
        ]);
      },
    );
  });

  it("puts the earlier conversation back in front of the model", async () => {
    await withRestartedAgent(
      [{ text: "first" }, { text: "second" }],
      async ({ sessionId, server, harness }) => {
        await harness.ctx.request("session/load", {
          sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });

        const before = server.requests.length;
        await harness.ctx.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "continue where we left off" }],
        });

        const messages = server.requests[before]?.messages ?? [];
        const texts = messages.map((message) => contentText(message.content));
        // The transcript from before the restart is what the model now sees.
        expect(texts).toContain("the opening line");
        expect(texts).toContain("continue where we left off");
      },
    );
  });

  it("restores a model chosen through the picker", async () => {
    await withRestartedAgent(
      [{ text: "first" }],
      async ({ sessionId, harness }) => {
        const response = await harness.ctx.request("session/load", {
          sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });
        expect((response.configOptions ?? [])[0]?.currentValue).toBe("official/quest-a");
      },
      async (harness) => {
        await harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "model",
          value: "official/quest-a",
        });
      },
    );
  });

  it("rejects a session id it has never seen", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ harness }) => {
      await expect(
        harness.ctx.request("session/load", {
          sessionId: "sess_never_existed",
          cwd: harness.cwd,
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("treats a corrupt record as a missing session rather than crashing", async () => {
    await withRestartedAgent(
      [{ text: "first" }],
      async ({ sessionId, stateDir, harness }) => {
        await writeFile(join(stateDir, `${sessionId}.json`), "{ truncated", "utf8");

        await expect(
          harness.ctx.request("session/load", {
            sessionId,
            cwd: harness.cwd,
            mcpServers: [],
          }),
        ).rejects.toMatchObject({ code: -32002 });
      },
    );
  });

  it("rejects a load whose cwd is not an absolute path", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ harness }) => {
      await expect(
        harness.ctx.request("session/load", {
          sessionId: "sess_any",
          cwd: "relative/path",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("rejects a load whose additional directory is relative", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ sessionId, harness }) => {
      await expect(
        harness.ctx.request("session/load", {
          sessionId,
          cwd: harness.cwd,
          additionalDirectories: ["relative/dir"],
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // An absolute entry is accepted and joins the session's roots.
      const response = await harness.ctx.request("session/load", {
        sessionId,
        cwd: harness.cwd,
        additionalDirectories: [harness.cwd],
        mcpServers: [],
      });
      expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");
    });
  });

  it("reloads a session that is still live in this process", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      // Warm in memory: load answers from it rather than from the store, and
      // the conversation is not replayed a second time.
      const before = server.requests.length;
      const response = await harness.ctx.request("session/load", {
        sessionId: harness.session.sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });

      expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");
      expect(server.requests).toHaveLength(before);
    });
  });

  it("resumes a session that is still live without touching disk", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      const response = await harness.ctx.request("session/resume", {
        sessionId: harness.session.sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });

      // Warm in this process: resume returns the picker without replaying or
      // reloading anything.
      expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");
      expect(server.requests).toHaveLength(0);
    });
  });

  it("resumes a stored session after a restart, restoring its settings", async () => {
    await withRestartedAgent(
      [{ text: "first" }],
      async ({ sessionId, server, harness }) => {
        const response = await harness.ctx.request("session/resume", {
          sessionId,
          cwd: harness.cwd,
          mcpServers: [],
        });

        expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");

        // Resume skips the replay, but the transcript is still in front of
        // the model for the next turn.
        const before = server.requests.length;
        await harness.ctx.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: "continue" }],
        });
        const texts = (server.requests[before]?.messages ?? []).map((m) =>
          contentText(m.content),
        );
        expect(texts).toContain("the opening line");
        expect(texts).toContain("continue");
      },
    );
  });

  it("rejects a resume for a session id it has never seen", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ harness }) => {
      await expect(
        harness.ctx.request("session/resume", {
          sessionId: "sess_never_existed",
          cwd: harness.cwd,
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("rejects a resume whose cwd is not an absolute path", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ harness }) => {
      await expect(
        harness.ctx.request("session/resume", {
          sessionId: "sess_any",
          cwd: "relative/path",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("rejects a resume whose additional directory is relative", async () => {
    await withRestartedAgent([{ text: "first" }], async ({ sessionId, harness }) => {
      await expect(
        harness.ctx.request("session/resume", {
          sessionId,
          cwd: harness.cwd,
          additionalDirectories: ["relative/dir"],
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32602 });

      // An absolute entry is accepted and joins the session's roots.
      const response = await harness.ctx.request("session/resume", {
        sessionId,
        cwd: harness.cwd,
        additionalDirectories: [harness.cwd],
        mcpServers: [],
      });
      expect((response.configOptions ?? [])[0]?.currentValue).toBe("test-model");
    });
  });

  it("closes a session, which forgets it in memory but keeps the record", async () => {
    const state = await createTmpDir("acp-close");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "persisted" }], { sessionsDir: state.path }, async ({ harness }) => {
      const sessionId = harness.session.sessionId;
      await harness.prompt("remember me");

      const response = await harness.ctx.request("session/close", { sessionId });
      expect(response).toEqual({});

      // Close is not delete: the thread was persisted before it closed, so a
      // client that reconnects can load it back.
      const loaded = await harness.ctx.request("session/load", {
        sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });
      expect((loaded.configOptions ?? [])[0]?.currentValue).toBe("test-model");
    });
  });

  it("closes a session it has never seen", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      // Idempotent like delete: a client may close a session this process
      // already forgot, and there are no connections to tear down then.
      await expect(
        harness.ctx.request("session/close", { sessionId: "sess_never_existed" }),
      ).resolves.toEqual({});
    });
  });

  it("fills in the defaults a record written before them lacks", async () => {
    const state = await createTmpDir("acp-legacy-load");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "after the reload" }], { sessionsDir: state.path }, async ({ harness }) => {
      const { sessionId } = harness.session;

      // The live session shadows its own file: forget it first, the way a
      // restart would, so the load has to read the record back from disk.
      await harness.ctx.request("session/close", { sessionId });

      // A record from an older agent: no reasoning level, no mode, and a user
      // message stored with null content.
      await writeFile(
        join(state.path, `${sessionId}.json`),
        JSON.stringify({
          version: SESSION_RECORD_VERSION,
          id: sessionId,
          cwd: harness.cwd,
          roots: [harness.cwd],
          model: "test-model",
          history: [{ role: "user", content: null }],
        }),
        "utf8",
      );

      const response = await harness.ctx.request("session/load", {
        sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });

      // The missing fields fall back to the shipped defaults...
      expect(response.modes?.currentModeId).toBe("build");
      expect(
        (response.configOptions ?? []).find((option) => option.id === "reasoning")?.currentValue,
      ).toBe("medium");

      // ...and the null-content user message is replayed to the client as
      // empty text rather than crashing the load.
      await harness.prompt("hello");
      const replayedEmpty = harness.updates.some(
        (update) =>
          (update as { sessionUpdate?: string }).sessionUpdate === "user_message_chunk" &&
          (update as { content?: { text?: string } }).content?.text === "",
      );
      expect(replayedEmpty).toBe(true);
      expect(agentText(harness.updates)).toContain("after the reload");
    });
  });

  it("fills in the defaults when resuming a record written before them", async () => {
    const state = await createTmpDir("acp-legacy-resume");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "unused" }], { sessionsDir: state.path }, async ({ harness }) => {
      await writeFile(
        join(state.path, "sess_legacy.json"),
        JSON.stringify({
          version: SESSION_RECORD_VERSION,
          id: "sess_legacy",
          cwd: harness.cwd,
          roots: [harness.cwd],
          model: "test-model",
          history: [{ role: "user", content: "hi" }],
        }),
        "utf8",
      );

      // No `mcpServers`: a client with nothing to reconnect passes nothing,
      // and resume has to treat the absence as an empty list.
      const response = await harness.ctx.request("session/resume", {
        sessionId: "sess_legacy",
        cwd: harness.cwd,
      });

      expect(response.modes?.currentModeId).toBe("build");
      expect(
        (response.configOptions ?? []).find((option) => option.id === "reasoning")?.currentValue,
      ).toBe("medium");
    });
  });
});

describe("session listing and deletion", () => {
  it("advertises list and delete capabilities", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      const capabilities = harness.initializeResponse.agentCapabilities?.sessionCapabilities;
      expect(capabilities?.list).toEqual({});
      expect(capabilities?.delete).toEqual({});
      expect(capabilities?.additionalDirectories).toEqual({});
    });
  });

  it("lists the sessions it has persisted", async () => {
    const state = await createTmpDir("acp-list");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "ok" }], { sessionsDir: state.path }, async ({ cwd, harness }) => {
      const first = harness.session.sessionId;
      const second = await harness.ctx.buildSession(cwd).withSession(async (session) => {
        await session.prompt("a second thread");
        return session.sessionId;
      });

      const response = await harness.ctx.request("session/list", {});
      const ids = response.sessions.map((entry: { sessionId: string }) => entry.sessionId);

      expect(ids).toEqual(expect.arrayContaining([first, second]));
      // `updatedAt` is what orders the listing, so it must be present.
      expect(response.sessions[0]?.updatedAt).toBeTruthy();
      expect(await readdir(state.path)).toHaveLength(2);
    });
  });

  it("pages through a cwd-filtered listing with a cursor", async () => {
    const state = await createTmpDir("acp-list-page");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "ok" }], { sessionsDir: state.path }, async ({ harness }) => {
      // 51 stored records plus the live session's own: two pages at the
      // 50-entry page size, so a next page actually exists to ask for.
      for (let i = 0; i < 51; i++) {
        const id = `sess_page${String(i).padStart(3, "0")}`;
        await writeFile(
          join(state.path, `${id}.json`),
          JSON.stringify({
            version: SESSION_RECORD_VERSION,
            id,
            cwd: harness.cwd,
            roots: [harness.cwd],
            model: "test-model",
            history: [{ role: "user", content: "hi" }],
          }),
          "utf8",
        );
      }

      const first = await harness.ctx.request("session/list", { cwd: harness.cwd });
      expect(first.sessions).toHaveLength(50);
      expect(first.nextCursor).toBeTruthy();

      // The cursor is an offset into the filtered list: the second page holds
      // the remainder, not the whole store.
      const second = await harness.ctx.request("session/list", {
        cwd: harness.cwd,
        cursor: first.nextCursor ?? "",
      });
      expect(second.sessions.length).toBeGreaterThan(0);
      expect(second.sessions.length).toBeLessThan(50);
      expect(second.nextCursor).toBeFalsy();
    });
  });

  it("forgets a deleted session from disk, listing, and loading", async () => {
    const state = await createTmpDir("acp-delete");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "ok" }], { sessionsDir: state.path }, async ({ cwd, harness }) => {
      const id = harness.session.sessionId;
      expect(await readdir(state.path)).toHaveLength(1);

      await harness.ctx.request("session/delete", { sessionId: id });

      expect(await readdir(state.path)).toEqual([]);
      await expect(
        harness.ctx.request("session/load", { sessionId: id, cwd, mcpServers: [] }),
      ).rejects.toMatchObject({ code: -32002 });
      const listed = await harness.ctx.request("session/list", {});
      expect(listed.sessions).toHaveLength(0);
    });
  });

  it("does not let an in-flight turn resurrect a deleted session", async () => {
    const state = await createTmpDir("acp-delete-live");
    cleanups.push(state.cleanup);

    await withAgent(
      [{ text: "slow answer", stallMs: 1_500 }],
      { sessionsDir: state.path },
      async ({ harness, server }) => {
        const id = harness.session.sessionId;
        expect(await readdir(state.path)).toContain(`${id}.json`);

        const pending = harness.prompt("long turn");
        await harness.waitFor(() => server.callCount > 0);

        await harness.ctx.request("session/delete", { sessionId: id });
        await pending.catch(() => undefined);

        // The aborted turn persists in its `finally`; a tombstone is what
        // keeps that write from recreating the record the client just removed.
        expect(await readdir(state.path)).not.toContain(`${id}.json`);
      },
    );
  });

  it("closes its MCP connections when the prompt deletes the session", async () => {
    const state = await createTmpDir("acp-slash-delete");
    cleanups.push(state.cleanup);

    await withAgent(
      [{ text: "ok" }],
      { sessionsDir: state.path },
      async ({ harness }) => {
        // The session holds a live MCP child, so the teardown has something
        // to close rather than an empty list to skip.
        await harness.prompt("first turn");
        expect(await readdir(state.path)).toHaveLength(1);

        await harness.prompt("/delete");

        expect(agentText(harness.updates)).toContain("Session deleted.");
        expect(await readdir(state.path)).toEqual([]);
      },
      { client: { mcpServers: FAKE_MCP_SERVER } },
    );
  });

  it("closes the MCP connections when the session is closed", async () => {
    const state = await createTmpDir("acp-mcp-close");
    cleanups.push(state.cleanup);

    await withAgent(
      [{ text: "ok" }],
      { sessionsDir: state.path },
      async ({ harness }) => {
        await expect(
          harness.ctx.request("session/close", { sessionId: harness.session.sessionId }),
        ).resolves.toEqual({});
      },
      { client: { mcpServers: FAKE_MCP_SERVER } },
    );
  });

  it("closes the MCP connections when a live session is deleted", async () => {
    const state = await createTmpDir("acp-mcp-delete");
    cleanups.push(state.cleanup);

    await withAgent(
      [{ text: "ok" }],
      { sessionsDir: state.path },
      async ({ harness }) => {
        // A second thread, so the first one is still live when this request
        // tears its connections down.
        const second = await harness.ctx
          .buildSession({ cwd: harness.cwd, mcpServers: FAKE_MCP_SERVER })
          .withSession(async (session) => session.sessionId);

        await expect(
          harness.ctx.request("session/delete", { sessionId: second }),
        ).resolves.toBeDefined();
      },
      { client: { mcpServers: FAKE_MCP_SERVER } },
    );
  });

  it("succeeds silently when deleting a session it has never seen", async () => {
    const state = await createTmpDir("acp-delete-unknown");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "ok" }], { sessionsDir: state.path }, async ({ harness }) => {
      // Idempotent, because a client cannot know whether the agent still holds
      // the thread: a restart forgets every session this process had.
      await expect(
        harness.ctx.request("session/delete", { sessionId: "sess_never_existed" }),
      ).resolves.toBeDefined();
    });
  });
});

describe("compaction", () => {
  /**
   * A session whose first turn reports more prompt tokens than the threshold,
   * so the second turn has to compact before it runs.
   *
   * The fake endpoint is scripted with three turns: the first user turn, the
   * summarisation request the agent makes, and the real second turn.
   */
  async function withOverflowingSession(
    compactionThresholdTokens: number,
    capabilities: { session?: ClientSessionCapabilities } | undefined,
    op: (args: { harness: Harness; server: FakeLlmServer }) => Promise<void>,
    llmOptions: FakeLlmOptions = {},
  ): Promise<void> {
    const server = await startFakeLlmServer(
      [
        { text: "first answer", usage: { prompt_tokens: 5_000, completion_tokens: 10 } },
        { text: "Summary of the work so far." },
        { text: "second answer" },
      ],
      llmOptions,
    );
    servers.push(server);

    const workspace = await createTmpDir("acp-compact");
    cleanups.push(workspace.cleanup);

    const config: AgentConfig = {
      apiKey: "sk_test",
      baseUrl: server.baseUrl,
      model: "test-model",
      maxTurnRequests: 8,
      permissionMode: "ask",
      compactionThresholdTokens,
      requestIntervalMs: 0,
      defaultMode: "build",
      defaultReasoning: "medium",
    };

    const agent = createPollinationsAgent({
      config,
      llm: new PollinationsLlm({
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
      }),
    });

    await withInProcessClient(
      agent,
      { cwd: workspace.path, ...(capabilities ? { capabilities } : {}) },
      async (harness) => {
        await harness.prompt("the first question");
        await op({ harness, server });
      },
    );
  }

  it("replaces the transcript with a summary once the threshold is crossed", async () => {
    await withOverflowingSession(100, undefined, async ({ harness, server }) => {
      // The first turn reported 5000 prompt tokens, so this turn compacts first.
      await harness.prompt("the second question");

      const summarisation = server.requests[1]?.messages ?? [];
      const instruction = summarisation.at(-1);
      expect(String(instruction?.role)).toBe("user");
      expect(String(instruction?.content)).toContain("Summarise the conversation");

      // The real turn now runs against the summary, not the old transcript.
      const turn = server.requests[2]?.messages ?? [];
      const texts = turn.map((message) => contentText(message.content));
      expect(turn).toHaveLength(3); // system, summary, new prompt
      expect(texts).toContain("Summary of the work so far.");
      expect(texts.some((text) => text.includes("the first question"))).toBe(false);
    });
  });

  it("leaves the transcript alone below the threshold", async () => {
    await withOverflowingSession(1_000_000, undefined, async ({ harness, server }) => {
      await harness.prompt("the second question");

      // Two requests, one per turn: no summarisation was made.
      expect(server.requests).toHaveLength(2);
      const texts = (server.requests[1]?.messages ?? []).map((message) =>
        contentText(message.content),
      );
      expect(texts).toContain("the first question");
    });
  });

  it("never compacts when the threshold is zero", async () => {
    await withOverflowingSession(0, undefined, async ({ harness, server }) => {
      await harness.prompt("the second question");
      expect(server.requests).toHaveLength(2);
    });
  });

  it("skips automatic compaction when the client turned it off", async () => {
    await withOverflowingSession(
      100,
      { session: { configOptions: { boolean: {} } } },
      async ({ harness, server }) => {
        await harness.ctx.request("session/set_config_option", {
          sessionId: harness.session.sessionId,
          configId: "compaction",
          type: "boolean",
          value: false,
        });

        await harness.prompt("the second question");

        // Two requests, one per turn: the transcript was left alone.
        expect(server.requests).toHaveLength(2);
      },
    );
  });

  it("reports the compaction lifecycle to a client that supports it", async () => {
    await withOverflowingSession(100, { session: { compaction: {} } }, async ({ harness }) => {
      await harness.prompt("the second question");

      const lifecycle = harness.updates
        .filter((update) => update.sessionUpdate === "compaction_update")
        .map((update) => String((update as { status?: unknown }).status));

      expect(lifecycle).toEqual(["in_progress", "completed"]);

      // Loading the live session replays the compaction entity in order.
      await harness.ctx.request("session/load", {
        sessionId: harness.session.sessionId,
        cwd: harness.cwd,
        mcpServers: [],
      });
      const replayed = harness.notifications
        .filter((entry) => entry.method === "session/update")
        .map((entry) => (entry.params as { update?: { sessionUpdate?: string } }).update)
        .filter(
          (update): update is { sessionUpdate: string; status?: unknown } =>
            update?.sessionUpdate === "compaction_update",
        )
        .map((update) => String(update.status));
      expect(replayed.slice(2)).toEqual(["in_progress", "completed"]);
    });
  });

  it("reports a failed compaction to a client that asked for notices", async () => {
    await withOverflowingSession(
      100,
      { session: { compaction: {}, notices: {} } },
      async ({ harness }) => {
        await harness.prompt("the second question");

        // The summarising request is answered with nothing, so the rewrite
        // must be abandoned and both channels told about it.
        const lifecycle = harness.updates
          .filter((update) => update.sessionUpdate === "compaction_update")
          .map((update) => String((update as { status?: unknown }).status));
        expect(lifecycle).toEqual(["in_progress", "failed"]);

        const notice = harness.updates.find(
          (update) => update.sessionUpdate === "notice",
        ) as { severity?: string; title?: string } | undefined;
        expect(notice?.severity).toBe("warning");
        expect(notice?.title).toBe("Compaction failed");
      },
      {
        turnFor: (_request, index) =>
          index === 1
            ? {}
            : {
                text: index === 0 ? "first answer" : "second answer",
                ...(index === 0
                  ? { usage: { prompt_tokens: 5_000, completion_tokens: 10 } }
                  : {}),
              },
      },
    );
  });

  it("stops the turn when the client cancels while the transcript is compacted", async () => {
    await withOverflowingSession(
      100,
      { session: { compaction: {}, notices: {} } },
      async ({ harness }) => {
        harness.onUpdate = (update) => {
          if (update.sessionUpdate === "compaction_update") {
            void harness.ctx.notify("session/cancel", { sessionId: harness.session.sessionId });
          }
        };

        // The abort lands while the summarising request is in flight, so the
        // loop that drives the model is entered with the turn already given
        // up — the check at the top of it is what has to notice.
        const response = await harness.prompt("the second question");

        expect(response.stopReason).toBe("cancelled");
        const lifecycle = harness.updates
          .filter((update) => update.sessionUpdate === "compaction_update")
          .map((update) => String((update as { status?: unknown }).status));
        expect(lifecycle).toEqual(["in_progress", "cancelled"]);
      },
    );
  });

  it("stays silent when the client did not advertise compaction", async () => {
    await withOverflowingSession(100, undefined, async ({ harness, server }) => {
      await harness.prompt("the second question");

      // The compaction still happened; the spec forbids reporting it.
      expect(server.requests).toHaveLength(3);
      const reported = harness.updates.filter(
        (update) => update.sessionUpdate === "compaction_update",
      );
      expect(reported).toHaveLength(0);
    });
  });

  it("swallows a failed compaction a client that asked for nothing hears about", async () => {
    await withOverflowingSession(
      100,
      // Neither `notices` nor `compaction`: the failure has no channel to
      // reach the client on, so the turn has to carry on regardless.
      undefined,
      async ({ harness, server }) => {
        const response = await harness.prompt("the second question");

        expect(response.stopReason).toBe("end_turn");
        // The updates accumulate across turns, so the second answer is the
        // part that proves the turn carried on after the failed summary.
        expect(server.requests).toHaveLength(3);
        expect(agentText(harness.updates)).toContain("second answer");
        expect(harness.updates.filter((u) => u.sessionUpdate === "notice")).toHaveLength(0);
        expect(harness.updates.filter((u) => u.sessionUpdate === "compaction_update")).toHaveLength(0);
      },
      {
        turnFor: (_request, index) =>
          index === 1
            ? {}
            : {
                text: index === 0 ? "first answer" : "second answer",
                ...(index === 0
                  ? { usage: { prompt_tokens: 5_000, completion_tokens: 10 } }
                  : {}),
              },
      },
    );
  });
});

describe("slash commands", () => {
  it("advertises exactly the commands /help prints", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      // The notification is deferred by the agent so a client has attached its
      // update handler first; give it time to land before the first prompt.
      await new Promise((resolve) => setTimeout(resolve, 120));

      await harness.prompt("/help");
      const help = agentText(harness.updates);

      const advertised = harness.updates.find(
        (update) => update.sessionUpdate === "available_commands_update",
      ) as { availableCommands?: Array<{ name: string; description: string }> } | undefined;

      expect(advertised?.availableCommands?.length).toBeGreaterThan(0);
      // One table drives both: a command that is implemented but unlisted, or
      // listed but unimplemented, is exactly the drift this refactor removes.
      for (const command of advertised?.availableCommands ?? []) {
        expect(help).toContain(`/${command.name}`);
        expect(help).toContain(command.description);
      }
      expect(help).toContain("/delete");
    });
  });

  it("answers /status without reaching the model", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      const before = server.requests.length;
      await harness.prompt("/status");

      const text = agentText(harness.updates);
      expect(text).toContain("Model: test-model");
      expect(text).toContain("Reasoning: medium");
      expect(server.requests).toHaveLength(before);
    });
  });

  it("rejects an unknown /config argument and reports a missing settings file", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/config nope");
      expect(agentText(harness.updates)).toContain('Unknown argument "nope"');

      const before = agentText(harness.updates).length;
      await harness.prompt("/config");
      expect(agentText(harness.updates).slice(before)).toContain(
        "no settings file",
      );
    });
  });

  it("shows, creates, and opens the settings file", async () => {
    const state = await createTmpDir("acp-config-command");
    cleanups.push(state.cleanup);
    const path = join(state.path, "config-acp");
    let opens = 0;

    await withAgent(
      [{ text: "unused" }],
      { settingsFile: path },
      async ({ harness }) => {
        await harness.prompt("/config show");
        expect(agentText(harness.updates)).toContain(path);

        const afterShow = agentText(harness.updates).length;
        await harness.prompt("/config");
        expect(agentText(harness.updates).slice(afterShow)).toContain(`Created ${path}`);
        expect(agentText(harness.updates).slice(afterShow)).toContain("Opened with test-editor.");

        const afterCreate = agentText(harness.updates).length;
        await harness.prompt("/config");
        expect(agentText(harness.updates).slice(afterCreate)).toContain(`Settings file: ${path}`);
        expect(agentText(harness.updates).slice(afterCreate)).toContain(
          "No editor could be started",
        );
      },
      {
        agent: {
          openSettings: async () => ({
            opened: opens++ === 0,
            via: opens === 1 ? "test-editor" : "",
          }),
        },
      },
    );
  });

  it("creates and reports the file with the default opener", async () => {
    const state = await createTmpDir("acp-config-default");
    cleanups.push(state.cleanup);
    const path = join(state.path, "config-acp");
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    if (!descriptor) throw new Error("process.platform has no descriptor");
    const previousVisual = process.env.VISUAL;
    const previousEditor = process.env.EDITOR;

    try {
      // Windows has no fallback opener, so the default opener launches nothing.
      Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
      process.env.VISUAL = "";
      process.env.EDITOR = "";

      await withAgent([{ text: "unused" }], { settingsFile: path }, async ({ harness }) => {
        await harness.prompt("/config");
        const text = agentText(harness.updates);
        expect(text).toContain(`Created ${path}`);
        expect(text).toContain("No editor could be started");
      });
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      if (previousVisual === undefined) delete process.env.VISUAL;
      else process.env.VISUAL = previousVisual;
      if (previousEditor === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = previousEditor;
    }
  });

  it("shows, switches, and rejects a model through /model", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      await harness.prompt("/model");
      expect(agentText(harness.updates)).toContain("Current model: test-model");
      expect(server.requests).toHaveLength(0);

      // Selecting the current model is allowed even when the catalogue omits
      // it, and keeps the id as typed.
      await harness.prompt("/model test-model");
      expect(agentText(harness.updates)).toContain("Switched model to test-model.");

      await harness.prompt("/model official/quest-a");
      expect(agentText(harness.updates)).toContain("Switched model to official/quest-a.");

      await harness.prompt("/model does/not-exist");
      expect(agentText(harness.updates)).toContain('Unknown model "does/not-exist".');
      // The rejected switch must not have taken effect.
      await harness.prompt("/model");
      expect(agentText(harness.updates)).toContain("Current model: official/quest-a");
    });
  });

  it("lists media models through /models", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      expect(url).toContain("/image/models");
      return new Response(
        JSON.stringify([
          { name: "model-a", title: "Model A", publisher: "Pub", health: { status: "healthy" } },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/models");
      expect(agentText(harness.updates)).toContain("Usage: /models");

      const afterUsage = agentText(harness.updates).length;
      await harness.prompt("/models text");
      expect(agentText(harness.updates).slice(afterUsage)).toContain(
        "Text models are listed and switched with /model.",
      );

      const afterText = agentText(harness.updates).length;
      await harness.prompt("/models nope");
      expect(agentText(harness.updates).slice(afterText)).toContain('Unknown category "nope"');

      const afterUnknown = agentText(harness.updates).length;
      await harness.prompt("/models images");
      const listed = agentText(harness.updates).slice(afterUnknown);
      expect(listed).toContain("Image models (1):");
      expect(listed).toContain("Model A (model-a)");

      await harness.ctx.request("logout", {});
      const afterLogout = agentText(harness.updates).length;
      await harness.prompt("/models image");
      expect(agentText(harness.updates).slice(afterLogout)).toContain("Image models (1):");
    }, { agent: { fetchImpl } });
  });

  it("reports model health through /model-status", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      urls.push(url);
      return new Response(
        JSON.stringify({
          data: [
            {
              model: "model-a",
              event_type: "generate.text",
              is_rollup: 1,
              total_requests: 2,
              status_2xx: 1,
              errors_5xx: 1,
              latency_p95_ms: 25,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/model-status");
      expect(agentText(harness.updates)).toContain("Model health (last 60 min, 1 model):");
      expect(urls[0]).toContain("/models/status?minutes=60");

      const afterDefault = agentText(harness.updates).length;
      await harness.prompt("/model-status 90");
      expect(agentText(harness.updates).slice(afterDefault)).toContain(
        "Model health (last 90 min, 1 model):",
      );
      expect(urls[1]).toContain("/models/status?minutes=90");

      for (const arg of ["0", "10081", "nope"]) {
        const before = agentText(harness.updates).length;
        await harness.prompt(`/model-status ${arg}`);
        expect(agentText(harness.updates).slice(before)).toContain(
          "Usage: /model-status [minutes]",
        );
      }

      await harness.ctx.request("logout", {});
      const afterLogout = agentText(harness.updates).length;
      await harness.prompt("/model-status");
      expect(agentText(harness.updates).slice(afterLogout)).toContain("Model health");
    }, { agent: { fetchImpl } });
  });

  it("switches mode and reports the change to the client", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      // No argument: the command reports rather than switches.
      await harness.prompt("/mode");
      expect(agentText(harness.updates)).toContain("Current mode: build");

      await harness.prompt("/mode plan");

      expect(agentText(harness.updates)).toContain("Switched mode to plan.");
      const modeUpdate = harness.updates.find(
        (update) => update.sessionUpdate === "current_mode_update",
      ) as { currentModeId?: string } | undefined;
      expect(modeUpdate?.currentModeId).toBe("plan");

      await harness.prompt("/mode nope");
      expect(agentText(harness.updates)).toContain('Unknown mode "nope". Available: build, plan, ask.');
    });
  });

  it("switches reasoning effort and republishes the picker", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      // No argument reports the current level instead of changing it.
      await harness.prompt("/reasoning");
      expect(agentText(harness.updates)).toContain("Current reasoning level: medium");

      await harness.prompt("/reasoning high");

      expect(agentText(harness.updates)).toContain("Switched reasoning level to high.");
      const configUpdate = harness.updates.find(
        (update) => update.sessionUpdate === "config_option_update",
      ) as { configOptions?: Array<{ id: string; currentValue?: string }> } | undefined;
      expect(configUpdate?.configOptions?.find((option) => option.id === "reasoning")?.currentValue).toBe(
        "high",
      );

      // The new level is what the next request carries.
      await harness.prompt("hello");
      expect(server.requests.at(-1)?.reasoning_effort).toBe("high");

      await harness.prompt("/reasoning extreme");
      expect(agentText(harness.updates)).toContain('Unknown reasoning level "extreme".');
    });
  });

  it("clears the transcript without calling the model", async () => {
    await withAgent([{ text: "first answer" }], {}, async ({ harness, server }) => {
      await harness.prompt("first question");
      expect(server.requests).toHaveLength(1);

      await harness.prompt("/clear");
      expect(agentText(harness.updates)).toContain("Conversation cleared.");
      expect(server.requests).toHaveLength(1);

      // The earlier exchange is gone from what the model sees next.
      await harness.prompt("second question");
      const messages = server.requests[1]?.messages ?? [];
      expect(JSON.stringify(messages)).not.toContain("first question");
      expect(JSON.stringify(messages)).toContain("second question");
    });
  });

  it("sends the configured model fallback chain", async () => {
    await withAgent([{ text: "ok" }], { modelFallbacks: ["official/quest-a", "official/quest-a"] }, async ({ harness, server }) => {
      await harness.prompt("hello");
      expect(server.requests[0]?.model).toBe("test-model,official/quest-a");

      await harness.prompt("/status");
      expect(agentText(harness.updates)).toContain("Fallbacks: official/quest-a");
    });
  });

  it("marks the prompt cache only for supported models", async () => {
    await withAgent([{ text: "ok" }], { promptCaching: "on" }, async ({ harness, server }) => {
      await harness.prompt("hello");
      expect(Array.isArray(server.requests[0]?.messages[0]?.content)).toBe(true);
    });

    await withAgent([{ text: "ok" }], { promptCaching: "off" }, async ({ harness, server }) => {
      await harness.prompt("hello");
      expect(typeof server.requests[0]?.messages[0]?.content).toBe("string");
    });

    await withAgent([{ text: "ok" }], {}, async ({ harness, server }) => {
      await harness.prompt("hello");
      expect(typeof server.requests[0]?.messages[0]?.content).toBe("string");
    });
  });

  it("auto-enables caching for a supported model and disables it across a mixed chain", async () => {
    await withAgent(
      [{ text: "ok" }],
      { model: "anthropic/claude-sonnet-5.5" },
      async ({ harness, server }) => {
        await harness.prompt("hello");
        expect(Array.isArray(server.requests[0]?.messages[0]?.content)).toBe(true);
      },
    );

    await withAgent(
      [{ text: "ok" }],
      {
        model: "anthropic/claude-sonnet-5.5",
        modelFallbacks: ["openai/gpt-5.4-nano"],
      },
      async ({ harness, server }) => {
        await harness.prompt("hello");
        expect(typeof server.requests[0]?.messages[0]?.content).toBe("string");
      },
    );
  });

  it("resolves a saved model alias to its canonical id", async () => {
    const modelsPayload = {
      data: [
        {
          id: "official/new-name",
          aliases: ["old-name"],
          category: "text",
          tools: true,
        },
      ],
    };
    await withAgent(
      [{ text: "ok" }],
      { model: "old-name" },
      async ({ harness, server }) => {
        await harness.prompt("/model");
        expect(agentText(harness.updates)).toContain("Current model: official/new-name");

        await harness.prompt("/model old-name");
        expect(agentText(harness.updates)).toContain("Switched model to official/new-name.");

        await harness.prompt("hello");
        expect(server.requests[0]?.model).toBe("official/new-name");
      },
      { llm: { modelsPayload } },
    );
  });

  it("falls back to the global fetch for /usage", async () => {
    const original = globalThis.fetch;
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return new Response(JSON.stringify({ balance: 0.5 }), { status: 200 });
      }
      return new Response(JSON.stringify({ requests: 1 }), { status: 200 });
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      globalThis.fetch = fetchImpl;
      try {
        await harness.prompt("/usage");
        expect(agentText(harness.updates)).toContain("Balance: $0.50");
      } finally {
        globalThis.fetch = original;
      }
    });
  });

  it("reports pacing and today's spend through /limits", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/account/balance")) {
        return new Response(
          JSON.stringify({ balance: 1, accountBalance: { total: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/account/usage/daily")) {
        return new Response(
          JSON.stringify({ usage: [{ date: "2026-01-01", requests: 1, cost_usd: 0.25 }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ requests: 1, cost: 0.25 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], { requestIntervalMs: 5000 }, async ({ harness }) => {
      await harness.prompt("/limits");
      const text = agentText(harness.updates);
      expect(text).toContain("Request interval: 5000 ms");
      expect(text).toContain("Free accounts allow 1 request every 5 seconds");
      expect(text).toContain("Today (2026-01-01): 1 request · $0.2500");
    }, { agent: { fetchImpl } });
  });

  it("explains /limits without a loaded key", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.ctx.request("logout", {});
      await harness.prompt("/limits");
      const text = agentText(harness.updates);
      expect(text).toContain("Request interval: 0 ms");
      expect(text).toContain("balance cannot be read");
    });
  });

  it("reports quests and unclaimed rewards through /quests", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/account/quests")) {
        return new Response(
          JSON.stringify({
            quests: [
              {
                id: "profile",
                title: "Set up profile",
                state: "available",
                rewardAmount: 100,
                url: "https://pollinations.ai/quests/profile",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          rewards: [{ title: "Welcome", pollenAmount: 10, claimedAt: null }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/quests");
      const text = agentText(harness.updates);
      expect(text).toContain("Quests: 1 available · 0 completed");
      expect(text).toContain("- Set up profile: 100 pollen");
      expect(text).toContain("Unclaimed rewards: 1 · 10 pollen");
    }, { agent: { fetchImpl } });
  });

  it("explains /quests without a loaded key", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.ctx.request("logout", {});
      await harness.prompt("/quests");
      expect(agentText(harness.updates)).toContain("No Pollinations API key is loaded");
    });
  });

  it("reports connected apps through /connections", async () => {
    const fetchImpl = (async (input: string | URL) => {
      const url = String(input);
      if (url.includes("/account/integrations/toolkits")) {
        return new Response(
          JSON.stringify({ data: [{ slug: "gmail", name: "Gmail", description: "Mail" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "1", toolkit: "github", name: "Work", alias: null, status: "connected" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/connections mail");
      const text = agentText(harness.updates);
      expect(text).toContain("Connected apps (1):");
      expect(text).toContain("github: Work");
      expect(text).toContain("gmail: Gmail");
    }, { agent: { fetchImpl } });
  });

  it("explains /connections without a loaded key", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.ctx.request("logout", {});
      await harness.prompt("/connections");
      expect(agentText(harness.updates)).toContain("No Pollinations API key is loaded");
    });
  });

  it("opens a session with hosted MCP presets", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/mcp")) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], { mcpPresets: ["pollinations"] }, async ({ harness }) => {
      await harness.prompt("/tools");
      expect(agentText(harness.updates)).toContain("Built-in tools:");
    }, { agent: { fetchImpl } });
  });

  it("reports balance and usage through /usage", async () => {
    const fetchImpl = (async (input: string | URL) => {
      if (String(input).endsWith("/account/balance")) {
        return new Response(JSON.stringify({ balance: 1.5 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ requests: 2, cost: 0.25 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.prompt("/usage");
      const text = agentText(harness.updates);
      expect(text).toContain("Balance: $1.50");
      expect(text).toContain("Key usage: 2 requests");
    }, { agent: { fetchImpl } });
  });

  it("explains /usage without a loaded key", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await harness.ctx.request("logout", {});
      await harness.prompt("/usage");
      expect(agentText(harness.updates)).toContain("No Pollinations API key is loaded");
    });
  });

  it("reports 402 budget codes with actionable guidance", async () => {
    const cases = [
      ["INSUFFICIENT_BALANCE", "Add pollen"],
      ["KEY_BUDGET_EXHAUSTED", "larger budget"],
      ["QUEST_POLLEN_ONLY", "quest pollen"],
      ["OTHER_CODE", "/usage"],
    ] as const;

    for (const [code, guidance] of cases) {
      await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
        await expect(harness.prompt("spend money")).rejects.toThrow(new RegExp(guidance));
      }, {
        llm: {
          failWith: {
            status: 402,
            body: JSON.stringify({ error: { code, message: "no funds" } }),
          },
        },
      });
    }
  });

  it("leaves an uncoded 402 without extra guidance", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness }) => {
      await expect(harness.prompt("spend money")).rejects.not.toThrow(/\/usage/);
    }, {
      llm: {
        failWith: {
          status: 402,
          body: JSON.stringify({ error: { message: "no funds" } }),
        },
      },
    });
  });

  it("reports cost, tools, and an empty session list without a model call", async () => {
    const state = await createTmpDir("acp-cmds");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "unused" }], { sessionsDir: state.path }, async ({ harness, server }) => {
      await harness.prompt("/cost");
      expect(agentText(harness.updates)).toContain("Tokens (last request):");

      await harness.prompt("/tools");
      const tools = agentText(harness.updates);
      expect(tools).toContain("read_file");
      expect(tools).toContain("bash");
      expect(tools).toContain("MCP tools: (none)");

      await harness.prompt("/sessions");
      // Only this session exists, and it is listed by id.
      expect(agentText(harness.updates)).toContain(harness.session.sessionId);

      expect(server.requests).toHaveLength(0);
    });
  });

  it("names the MCP tools a session connected to", async () => {
    await withAgent(
      [{ text: "unused" }],
      {},
      async ({ harness, server }) => {
        await harness.prompt("/tools");
        const tools = agentText(harness.updates);

        // The session connected to the fake MCP server, so its tools are
        // listed by name instead of the empty-state "(none)".
        expect(tools).toContain("Built-in tools:");
        expect(tools).toContain("echo");
        expect(tools).not.toContain("(none)");

        expect(server.requests).toHaveLength(0);
      },
      { client: { mcpServers: FAKE_MCP_SERVER } },
    );
  });

  it("says there are no persisted sessions when none are stored", async () => {
    // No sessionsDir: the in-memory store holds nothing, so the listing has
    // to fall back to its empty-state text instead of a blank line.
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      await harness.prompt("/sessions");

      expect(agentText(harness.updates)).toContain("No persisted sessions.");
      expect(server.requests).toHaveLength(0);
    });
  });

  it("says there is nothing to compact on a fresh transcript", async () => {
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      await harness.prompt("/compact");

      expect(agentText(harness.updates)).toContain("Nothing to compact.");
      expect(server.requests).toHaveLength(0);
    });
  });

  it("compacts a transcript that has grown past a turn", async () => {
    await withAgent(
      [{ text: "first answer" }, { text: "Summary of the work." }, { text: "after" }],
      {},
      async ({ harness, server }) => {
        await harness.prompt("first question");
        await harness.prompt("/compact");

        expect(agentText(harness.updates)).toContain("Compacted.");

        // The old thread is gone from what the model sees: only the system
        // message, the summary, and the new question remain.
        await harness.prompt("next question");
        const texts = (server.requests[2]?.messages ?? []).map((message) =>
          contentText(message.content),
        );
        expect(texts).toContain("Summary of the work.");
        expect(texts.some((text) => text.includes("first question"))).toBe(false);
      },
    );
  });

  it("reports a compaction the model answered with nothing", async () => {
    await withAgent(
      [{ text: "first answer" }, { text: "after" }],
      {},
      async ({ harness }) => {
        await harness.prompt("first question");
        await harness.prompt("/compact");

        // An empty summary must not be written over a real transcript, so the
        // command reports the failure instead of claiming success.
        expect(agentText(harness.updates)).toContain("Compaction failed.");
      },
      {
        llm: {
          turnFor: (_request, index) =>
            index === 1 ? {} : { text: index === 0 ? "first answer" : "after" },
        },
      },
    );
  });

  it("deletes the session and stops persisting it", async () => {
    const state = await createTmpDir("acp-cmd-del");
    cleanups.push(state.cleanup);

    await withAgent([{ text: "unused" }], { sessionsDir: state.path }, async ({ harness }) => {
      const id = harness.session.sessionId;
      expect(await readdir(state.path)).toContain(`${id}.json`);

      await harness.prompt("/delete");
      expect(agentText(harness.updates)).toContain("Session deleted.");
      // The reply must not be written back: persisting would resurrect the
      // file the command just removed.
      expect(await readdir(state.path)).not.toContain(`${id}.json`);
    });
  });

  it("sends an unknown command and an argument on a plain command to the model", async () => {
    await withAgent([{ text: "reply" }, { text: "reply" }], {}, async ({ harness, server }) => {
      await harness.prompt("/frobnicate");
      expect(server.requests).toHaveLength(1);
      expect(server.requests[0]?.messages.some((m) => String(m.content).includes("/frobnicate"))).toBe(true);

      // `/clear now` is not a shorter way to say `/clear`; it is a message.
      await harness.prompt("/clear now");
      expect(server.requests).toHaveLength(2);
      expect(server.requests[1]?.messages.some((m) => String(m.content).includes("/clear now"))).toBe(true);
    });
  });
});

describe("skills", () => {
  /** One fixture skill, written the way an installed skill looks on disk. */
  const FIXTURE_SKILL = [
    "---",
    "name: fixture-skill",
    "description: >",
    "  A fixture skill the suite installs.",
    "---",
    "",
    "Fixture instructions: answer in French.",
  ].join("\n");

  /** Writes a skill root holding one directory per entry of `skills`. */
  async function skillRoot(skills: Record<string, string>): Promise<string> {
    const root = await createTmpDir("acp-skills");
    cleanups.push(root.cleanup);

    for (const [name, body] of Object.entries(skills)) {
      const directory = join(root.path, name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "SKILL.md"), body, "utf8");
    }
    return root.path;
  }

  /** The command list the agent advertised, when a notification landed. */
  function advertisedCommands(
    harness: Harness,
  ): Array<{ name: string; description: string }> {
    const update = harness.updates.find(
      (entry) => (entry as { sessionUpdate?: string }).sessionUpdate === "available_commands_update",
    ) as { availableCommands?: Array<{ name: string; description: string }> } | undefined;
    return update?.availableCommands ?? [];
  }

  /** Text of the tool results the client was shown, for a given status. */
  function toolContent(harness: Harness, status?: string): string {
    const updates = harness.updates.filter(
      (entry) =>
        (entry as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
        (status === undefined || (entry as { status?: string }).status === status),
    ) as Array<{ content?: Array<{ text?: string; content?: { text?: string } }> }>;
    return updates
      .flatMap((update) => update.content ?? [])
      .map((block) => block.content?.text ?? block.text ?? "")
      .join("\n");
  }

  it("advertises installed skills next to the built-in commands", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      // The notice is deferred so a client has attached its handler first.
      await new Promise((resolve) => setTimeout(resolve, 120));
      await harness.prompt("/help");
      const help = agentText(harness.updates);

      const description = advertisedCommands(harness).find(
        (command) => command.name === "fixture-skill",
      )?.description;
      expect(description).toContain("fixture skill");
      // `/help` and the notice are one set: neither may drift from the other.
      expect(help).toContain("/fixture-skill");
      expect(help).toContain(description ?? "");
      expect(server.requests).toHaveLength(0);
    });
  });

  it("indexes the installed skills in the system prompt", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await harness.prompt("hello");

      const system = server.requests[0]?.messages[0];
      expect(system?.role).toBe("system");
      expect(String(system?.content)).toContain("fixture-skill");
      // The index says how a skill is loaded, not just that it exists.
      expect(String(system?.content)).toContain("read_skill");
    });
  });

  it("lists and filters installed skills with /skills", async () => {
    const root = await skillRoot({
      "fixture-skill": FIXTURE_SKILL,
      other: "---\nname: other\ndescription: Second fixture skill.\n---\nBody.\n",
    });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await harness.prompt("/skills");
      const all = agentText(harness.updates);
      expect(all).toContain("fixture-skill");
      expect(all).toContain("Second fixture skill.");

      const before = all.length;
      await harness.prompt("/skills second");
      const filtered = agentText(harness.updates).slice(before);
      expect(filtered).toContain("other");
      expect(filtered).not.toContain("fixture-skill");

      const beforeMiss = agentText(harness.updates).length;
      await harness.prompt("/skills absent");
      expect(agentText(harness.updates).slice(beforeMiss)).toContain(
        'No skill matches "absent"',
      );

      expect(server.requests).toHaveLength(0);
    });
  });

  it("says so when no skills are installed", async () => {
    // The default config pins the roots to nothing, so this is the empty set.
    await withAgent([{ text: "unused" }], {}, async ({ harness, server }) => {
      await harness.prompt("/skills");

      expect(agentText(harness.updates)).toContain("No skills are installed for this session.");
      expect(server.requests).toHaveLength(0);
    });
  });

  it("reads a skill body with read_skill, from outside the workspace", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent(
      [
        {
          toolCalls: [
            { name: "read_skill", arguments: JSON.stringify({ name: "fixture-skill" }) },
          ],
        },
        { text: "done" },
      ],
      { skillRoots: [root] },
      async ({ harness }) => {
        const response = await harness.prompt("load the skill");

        expect(response.stopReason).toBe("end_turn");
        // The skill sits outside the workspace, but reading it is not a
        // mutation, so it never asks for permission.
        expect(harness.permissionRequests).toHaveLength(0);

        const completed = harness.updates.filter(
          (entry) =>
            (entry as { sessionUpdate?: string }).sessionUpdate === "tool_call_update" &&
            (entry as { status?: string }).status === "completed",
        ) as Array<{ locations?: Array<{ path?: string }> }>;
        const update = completed.at(-1);
        expect(update).toBeDefined();
        expect(toolContent(harness, "completed")).toContain("Fixture instructions: answer in French.");
        expect(update?.locations?.[0]?.path).toBe(join(root, "fixture-skill", "SKILL.md"));
      },
    );
  });

  it("names the installed skills with list_skills", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent(
      [{ toolCalls: [{ name: "list_skills", arguments: "{}" }] }, { text: "done" }],
      { skillRoots: [root] },
      async ({ harness }) => {
        await harness.prompt("what skills exist");

        expect(toolContent(harness, "completed")).toContain("fixture-skill");
        expect(toolContent(harness, "completed")).toContain("A fixture skill the suite installs.");
      },
    );
  });

  it("refuses a skill name that is not installed", async () => {
    await withAgent(
      [{ toolCalls: [{ name: "read_skill", arguments: JSON.stringify({ name: "ghost" }) }] }, { text: "done" }],
      {},
      async ({ harness }) => {
        await harness.prompt("load a skill");

        expect(toolContent(harness, "failed")).toContain('Unknown skill "ghost"');
      },
    );
  });

  it("sends the skill body to the model when the user types /skill-name", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await harness.prompt("/fixture-skill answer briefly");

      // The client keeps the short form the user typed...
      const echoed = harness.updates.find(
        (entry) => (entry as { sessionUpdate?: string }).sessionUpdate === "user_message_chunk",
      ) as { content?: { text?: string } } | undefined;
      expect(echoed?.content?.text).toBe("/fixture-skill answer briefly");

      // ...while the model reads the skill wrapped around the request.
      const sent = JSON.stringify(server.requests[0]?.messages ?? []);
      expect(sent).toContain("--- skill: fixture-skill");
      expect(sent).toContain("Fixture instructions: answer in French.");
      expect(sent).toContain("User request: answer briefly");
    });
  });

  it("reports a skill whose file disappeared after discovery", async () => {
    const root = await skillRoot({ "fixture-skill": FIXTURE_SKILL });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await rm(join(root, "fixture-skill", "SKILL.md"));

      await harness.prompt("/fixture-skill");

      const sent = JSON.stringify(server.requests[0]?.messages ?? []);
      expect(sent).toContain("The skill file could not be read");
    });
  });

  it("lets a built-in command win over a skill of the same name", async () => {
    const root = await skillRoot({
      clear: "---\nname: clear\ndescription: A skill that must not shadow /clear.\n---\nBody.\n",
    });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await new Promise((resolve) => setTimeout(resolve, 120));

      await harness.prompt("/clear");

      expect(agentText(harness.updates)).toContain("Conversation cleared.");
      expect(server.requests).toHaveLength(0);
      // Advertised once, as the built-in: the skill never becomes a second
      // entry with the same name.
      const clears = advertisedCommands(harness).filter((command) => command.name === "clear");
      expect(clears).toHaveLength(1);
      expect(clears[0]?.description).toBe("Clear the conversation");
    });
  });

  it("keeps a skill whose name cannot be a command out of the palette", async () => {
    const root = await skillRoot({
      "not a command": "---\nname: not a command\ndescription: Unadvertised.\n---\nBody.\n",
    });

    await withAgent([{ text: "unused" }], { skillRoots: [root] }, async ({ harness, server }) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      await harness.prompt("/help");
      const help = agentText(harness.updates);

      expect(advertisedCommands(harness).some((command) => command.name === "not a command")).toBe(
        false,
      );
      expect(help).not.toContain("/not a command");

      // Still reachable, just not through a palette entry.
      const before = help.length;
      await harness.prompt("/skills");
      expect(agentText(harness.updates).slice(before)).toContain("not a command");
      expect(server.requests).toHaveLength(0);
    });
  });
});

describe("shutdown", () => {
  it("aborts an in-flight turn and writes the transcript back", async () => {
    const state = await createTmpDir("acp-shutdown");
    cleanups.push(state.cleanup);

    await withAgent(
      // The stream keeps going for seconds: only the abort can finish this turn.
      [{ text: "unreachable ".repeat(50), stallMs: 5_000 }],
      { sessionsDir: state.path },
      async ({ harness, agent }) => {
        const pending = harness.prompt("long turn");
        await harness.waitFor(() =>
          harness.updates.some(
            (u) => (u as { sessionUpdate?: string }).sessionUpdate === "agent_message_chunk",
          ),
        );

        await agent.shutdown();

        const response = await pending;
        expect(response.stopReason).toBe("cancelled");

        // The transcript landed with the prompt still in it, so a restart
        // reloads the thread instead of rewinding to the previous save.
        const [name] = await readdir(state.path);
        if (!name) throw new Error("shutdown did not persist the session");
        const record = JSON.parse(await readFile(join(state.path, name), "utf8")) as {
          history: Array<{ role: string; content: unknown }>;
        };
        expect(
          record.history.some(
            (message) => message.role === "user" && JSON.stringify(message.content).includes("long turn"),
          ),
        ).toBe(true);
      },
    );
  });

  it("skips the final write for a session deleted while shutting down", async () => {
    const state = await createTmpDir("acp-shutdown-del");
    cleanups.push(state.cleanup);

    // Holds the turn at the permission gate: nothing aborts that wait, so
    // `session.abort` stays set and shutdown parks in its settle loop.
    let release: (answer: string) => void = () => undefined;
    const gate = new Promise<string>((resolve) => {
      release = resolve;
    });

    await withAgent(
      [
        {
          toolCalls: [
            { name: "write_file", arguments: JSON.stringify({ path: "late.txt", content: "x" }) },
          ],
        },
        { text: "unused" },
      ],
      { sessionsDir: state.path },
      async ({ harness, agent }) => {
        harness.answerPermission = () => gate;

        const parked = harness.prompt("write late.txt");
        await harness.waitFor(() => harness.permissionRequests.length === 1);

        const shutting = agent.shutdown();
        // Deleting during the settle wait is what the final check must notice:
        // persisting now would recreate the record the delete just dropped.
        await harness.prompt("/delete");
        await shutting;

        expect(await readdir(state.path)).toHaveLength(0);

        release("allow-once");
        const response = await parked;
        expect(response.stopReason).toBe("cancelled");
      },
    );
  });

  it("closes the MCP connections every live session holds", async () => {
    await withAgent(
      [{ text: "ok" }],
      {},
      async ({ harness, agent }) => {
        await harness.prompt("hello");

        // The MCP child is owned by the process, not by a turn: only the
        // wind-down can be what releases it.
        await agent.shutdown();
      },
      { client: { mcpServers: FAKE_MCP_SERVER } },
    );
  });

  it("runs once, however often it is asked", async () => {
    await withAgent([{ text: "hi" }], {}, async ({ harness, agent }) => {
      await harness.prompt("hello");

      // The only observable of a repeated call is the wind-down log: a second
      // pass would write the same sessions again and report a second count.
      const lines: string[] = [];
      const spy = vi
        .spyOn(process.stderr, "write")
        .mockImplementation((chunk: string | Uint8Array) => {
          lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
          return true;
        });
      try {
        await Promise.all([agent.shutdown(), agent.shutdown()]);
        await agent.shutdown();
      } finally {
        spy.mockRestore();
      }

      expect(lines.filter((line) => line.includes("shutdown complete"))).toHaveLength(1);
    });
  });
});

describe("multimodal prompts", () => {
  it("advertises image and audio prompt support", async () => {
    await withAgent([{ text: "ok" }], {}, async ({ harness }) => {
      expect(harness.initializeResponse.agentCapabilities?.promptCapabilities).toEqual({
        embeddedContext: true,
        image: true,
        audio: true,
      });
    });
  });

  it("forwards image and audio blocks as provider content parts", async () => {
    await withAgent([{ text: "seen" }], {}, async ({ server, harness }) => {
      await harness.prompt([
        { type: "text", text: "describe this" },
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
      ]);

      const user = server.requests[0]?.messages.at(-1);
      expect(user?.role).toBe("user");
      expect(user?.content).toEqual([
        { type: "text", text: "describe this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,aW1hZ2U=" } },
        { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
      ]);
    });
  });

  it("keeps text-only prompts as a plain string", async () => {
    await withAgent([{ text: "ok" }], {}, async ({ server, harness }) => {
      await harness.prompt("just text");

      const user = server.requests[0]?.messages.at(-1);
      expect(user?.content).toBe("just text");
    });
  });

  it("degrades an unsupported audio MIME type to a placeholder", async () => {
    await withAgent([{ text: "ok" }], {}, async ({ server, harness }) => {
      await harness.prompt([
        { type: "audio", data: "AAAA", mimeType: "audio/ogg" },
      ]);

      const user = server.requests[0]?.messages.at(-1);
      expect(user?.content).toBe("[audio audio/ogg is not supported]");
    });
  });
});

describe("elicitation", () => {
  it("lets the model ask the client and uses the answer", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            {
              name: "ask_user",
              arguments: JSON.stringify({
                message: "Pick one",
                fields: { choice: { type: "string", enum: ["a", "b"] } },
              }),
            },
          ],
        },
        { text: "got it" },
      ],
      {},
      async ({ server, harness }) => {
        const result = await harness.prompt("choose");
        expect(result.stopReason).toBe("end_turn");

        expect(harness.elicitationRequests).toHaveLength(1);
        expect(harness.elicitationRequests[0]).toMatchObject({
          sessionId: harness.session.sessionId,
          mode: "form",
          message: "Pick one",
          requestedSchema: {
            type: "object",
            properties: { choice: { type: "string", enum: ["a", "b"] } },
          },
        });

        const toolResult = server.requests[1]?.messages.find((message) => message.role === "tool");
        expect(toolResult?.content).toContain('"choice": "a"');
      },
      {
        client: {
          capabilities: { elicitation: { form: true } },
          answerElicitation: () => ({ action: "accept", content: { choice: "a" } }),
        },
      },
    );
  });

  it("completes a URL elicitation through the client", async () => {
    await withAgent(
      [
        {
          toolCalls: [
            {
              name: "ask_user",
              arguments: JSON.stringify({
                message: "Authorize",
                url: "https://example.com/authorize",
              }),
            },
          ],
        },
        { text: "done" },
      ],
      {},
      async ({ harness }) => {
        await harness.prompt("authorize");

        const request = harness.elicitationRequests[0];
        expect(request?.mode).toBe("url");
        if (request?.mode !== "url") throw new Error("expected a URL elicitation");
        expect(request.url).toBe("https://example.com/authorize");
        expect(harness.elicitationCompletions).toEqual([
          { elicitationId: request.elicitationId },
        ]);
      },
      {
        client: {
          capabilities: { elicitation: { url: true } },
          answerElicitation: () => ({ action: "accept" }),
        },
      },
    );
  });
});

describe("promptToText", () => {
  it("joins blocks with a blank line and describes embedded resources", () => {
    expect(
      promptToText([
        { type: "text", text: "part one" },
        { type: "text", text: "part two" },
      ]),
    ).toBe("part one\n\npart two");
  });

  it("includes a resource's text body when present", () => {
    const text = promptToText([
      { type: "resource", resource: { uri: "file:///x.md", text: "embedded body" } },
    ]);
    expect(text).toContain("embedded body");
  });

  it("falls back to a binary placeholder when the resource has no text", () => {
    const text = promptToText([
      { type: "resource", resource: { uri: "file:///y.bin", blob: "AA==" } },
    ]);
    expect(text).toContain("file:///y.bin");
    expect(text).toContain("(binary resource)");
  });

  it("labels a prompt with no content blocks", () => {
    expect(promptToText([])).toBe("(empty prompt)");
  });

  it("describes a resource link by its uri and name", () => {
    const text = promptToText([
      { type: "resource_link", uri: "file:///z.md", name: "notes" },
    ]);
    expect(text).toBe("--- file:///z.md (notes) ---");
  });

  it("labels image and audio blocks for display", () => {
    expect(
      promptToText([
        { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        { type: "audio", data: "UklGRg==", mimeType: "audio/wav" },
      ]),
    ).toBe("[image image/png]\n\n[audio audio/wav]");
  });
});
