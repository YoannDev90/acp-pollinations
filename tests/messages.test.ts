import { describe, expect, it } from "vitest";

import type { ContentBlock } from "@agentclientprotocol/sdk";

import {
  historyContentBlocks,
  historyReplayUpdates,
  promptToModelContent,
  promptToText,
  rebaseHistory,
  systemMessage,
} from "../src/messages.js";
import type { LlmMessage } from "../src/llm.js";

describe("systemMessage", () => {
  it("names the workspace it was built for", () => {
    expect(systemMessage("/workspace").content).toContain("/workspace");
  });

  it("appends the index of the skills installed for the session", () => {
    const message = systemMessage("/workspace", [
      { name: "alpha", description: "Does things.", path: "/a/SKILL.md" },
    ]);

    expect(message.content).toContain("Skills installed for this session");
    expect(message.content).toContain("`alpha`: Does things.");
  });

  it("leaves the index out when no skill is installed", () => {
    expect(systemMessage("/workspace", []).content).not.toContain("read_skill");
  });
});

describe("historyContentBlocks", () => {
  it("renders a string message and an empty message", () => {
    expect(historyContentBlocks({ role: "user", content: "hello" })).toEqual([
      { type: "text", text: "hello" },
    ]);
    expect(historyContentBlocks({ role: "user", content: null })).toEqual([
      { type: "text", text: "" },
    ]);
  });

  it("decodes inline image and audio parts back to ACP blocks", () => {
    expect(
      historyContentBlocks({
        role: "user",
        content: [
          { type: "text", text: "describe" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AAAA" },
          },
          { type: "input_audio", input_audio: { data: "BBBB", format: "wav" } },
          { type: "input_audio", input_audio: { data: "CCCC", format: "mp3" } },
        ],
      }),
    ).toEqual([
      { type: "text", text: "describe" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "audio", data: "BBBB", mimeType: "audio/wav" },
      { type: "audio", data: "CCCC", mimeType: "audio/mpeg" },
    ]);
  });

  it("labels malformed persisted media instead of dropping it", () => {
    expect(
      historyContentBlocks({
        role: "user",
        content: [
          { type: "image_url", image_url: { url: "https://example.test/a.png" } },
          { type: "input_audio", input_audio: { data: "AAAA", format: "flac" } },
        ],
      }),
    ).toEqual([
      { type: "text", text: "[image]" },
      { type: "text", text: "[audio]" },
    ]);
  });
});

describe("historyReplayUpdates", () => {
  it("recovers messages, thoughts, and tool calls from an old transcript", () => {
    const history: LlmMessage[] = [
      { role: "system", content: "system prompt" },
      { role: "user", content: "hello" },
      { role: "tool", content: "orphan" },
      { role: "tool", content: [{ type: "text", text: "array" }], tool_call_id: "call_array" },
      {
        role: "assistant",
        content: null,
        reasoning_content: "thinking",
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "bash", arguments: '{"command":"ls"}' },
          },
          {
            id: "call_2",
            type: "function",
            function: { name: "bash", arguments: '["ls"]' },
          },
          {
            id: "call_3",
            type: "function",
            function: { name: "bash", arguments: "not json" },
          },
          {
            id: "call_4",
            type: "function",
            function: { name: "bash", arguments: "null" },
          },
        ],
      },
      { role: "tool", content: "file.ts", tool_call_id: "call_1" },
      { role: "assistant", content: "done" },
    ];

    const updates = historyReplayUpdates(history);

    expect(updates).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        messageId: "replay_1",
        content: { type: "text", text: "hello" },
      },
      {
        sessionUpdate: "agent_thought_chunk",
        messageId: "replay_2",
        content: { type: "text", text: "thinking" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_1",
        title: "Call bash",
        name: "bash",
        kind: "other",
        status: "pending",
        rawInput: { command: "ls" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        status: "completed",
        content: [
          { type: "content", content: { type: "text", text: "file.ts" } },
        ],
        rawOutput: "file.ts",
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_2",
        title: "Call bash",
        name: "bash",
        kind: "other",
        status: "pending",
        rawInput: {},
      },
      { sessionUpdate: "tool_call_update", toolCallId: "call_2", status: "failed" },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_3",
        title: "Call bash",
        name: "bash",
        kind: "other",
        status: "pending",
        rawInput: {},
      },
      { sessionUpdate: "tool_call_update", toolCallId: "call_3", status: "failed" },
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_4",
        title: "Call bash",
        name: "bash",
        kind: "other",
        status: "pending",
        rawInput: {},
      },
      { sessionUpdate: "tool_call_update", toolCallId: "call_4", status: "failed" },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "replay_3",
        content: { type: "text", text: "done" },
      },
    ]);
  });
});

describe("promptToText", () => {
  const unsupported = { type: "future", value: 1 } as unknown as ContentBlock;

  it("renders every supported block and labels unknown ones", () => {
    expect(
      promptToText([
        { type: "text", text: "hello" },
        { type: "resource", resource: { uri: "file:///a.txt", text: "body" } },
        { type: "resource", resource: { uri: "file:///b.bin", blob: "AA==" } },
        { type: "resource_link", uri: "file:///c.md", name: "notes" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "audio", data: "BBBB", mimeType: "audio/wav" },
        unsupported,
      ]),
    ).toBe(
      [
        "hello",
        "--- file:///a.txt ---\nbody",
        "--- file:///b.bin ---\n(binary resource)",
        "--- file:///c.md (notes) ---",
        "[image image/png]",
        "[audio audio/wav]",
        "[future content is not supported by this agent]",
      ].join("\n\n"),
    );
  });
});

describe("promptToModelContent", () => {
  const unsupported = { type: "future", value: 1 } as unknown as ContentBlock;

  it("maps text, resources, links, and supported media to model parts", () => {
    expect(
      promptToModelContent([
        { type: "text", text: "hello" },
        { type: "text", text: "" },
        { type: "resource", resource: { uri: "file:///a.txt", text: "body" } },
        { type: "resource", resource: { uri: "file:///b.bin", blob: "AA==" } },
        { type: "resource_link", uri: "file:///c.md", name: "notes" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "image", data: "AAAA", mimeType: "text/plain" },
        { type: "audio", data: "BBBB", mimeType: "audio/wav" },
        { type: "audio", data: "BBBB", mimeType: "audio/x-wav" },
        { type: "audio", data: "BBBB", mimeType: "audio/wave" },
        { type: "audio", data: "BBBB", mimeType: "audio/mpeg" },
        { type: "audio", data: "BBBB", mimeType: "audio/mp3" },
        { type: "audio", data: "BBBB", mimeType: "audio/ogg" },
        unsupported,
      ]),
    ).toEqual([
      { type: "text", text: "hello" },
      { type: "text", text: "--- file:///a.txt ---\nbody" },
      { type: "text", text: "--- file:///b.bin ---\n(binary resource)" },
      { type: "text", text: "--- file:///c.md (notes) ---" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "text", text: "[image text/plain is not supported]" },
      { type: "input_audio", input_audio: { data: "BBBB", format: "wav" } },
      { type: "input_audio", input_audio: { data: "BBBB", format: "wav" } },
      { type: "input_audio", input_audio: { data: "BBBB", format: "wav" } },
      { type: "input_audio", input_audio: { data: "BBBB", format: "mp3" } },
      { type: "input_audio", input_audio: { data: "BBBB", format: "mp3" } },
      { type: "text", text: "[audio audio/ogg is not supported]" },
      { type: "text", text: "[future content is not supported by this agent]" },
    ]);
  });

  it("keeps a text-only prompt a plain string and labels an empty one", () => {
    expect(promptToModelContent([{ type: "text", text: "just text" }])).toBe("just text");
    expect(promptToModelContent([])).toBe("(empty prompt)");
  });

  it("keeps attached media when a text override replaces the prompt text", () => {
    expect(
      promptToModelContent(
        [
          { type: "text", text: "original" },
          { type: "image", data: "AAAA", mimeType: "image/png" },
        ],
        "rewritten",
      ),
    ).toEqual([
      { type: "text", text: "rewritten" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ]);
    expect(
      promptToModelContent([{ type: "text", text: "original" }], "rewritten"),
    ).toBe("rewritten");
  });
});

describe("rebaseHistory", () => {
  const assistant: LlmMessage = { role: "assistant", content: "hello" };

  it("keeps a history whose system prompt already matches the cwd", () => {
    const history: LlmMessage[] = [systemMessage("/workspace"), assistant];

    expect(rebaseHistory(history, "/workspace", "/workspace")[0]?.content).toBe(
      history[0]?.content,
    );
  });

  it("replaces a stale system prompt when the session moved workspace", () => {
    const history: LlmMessage[] = [systemMessage("/old"), assistant];
    const rebased = rebaseHistory(history, "/new", "/old");

    expect(rebased).toHaveLength(2);
    expect(rebased[0]?.content).toContain("/new");
    // The assistant turn survives: only the preamble is regenerated.
    expect(rebased[1]?.content).toBe("hello");
  });

  it("prepends a system prompt to a history that has none", () => {
    const rebased = rebaseHistory([assistant], "/workspace", "/workspace");

    expect(rebased).toHaveLength(2);
    expect(rebased[0]?.role).toBe("system");
    expect(rebased[1]?.content).toBe("hello");
  });

  it("carries the current skill index into a rebuilt system prompt", () => {
    const history: LlmMessage[] = [systemMessage("/old"), assistant];
    const rebased = rebaseHistory(history, "/new", "/old", [
      { name: "alpha", description: "Does things.", path: "/a" },
    ]);

    expect(rebased[0]?.content).toContain("`alpha`: Does things.");
  });

  it("backfills reasoning on older assistant turns that predate it", () => {
    // Reasoning models reject a transcript where an earlier assistant message
    // has no `reasoning_content`, so persisted sessions must be repaired.
    const rebased = rebaseHistory([assistant], "/workspace", "/other");

    expect(rebased.at(-1)?.reasoning_content).toBe("");
    // A message that already carries reasoning is left untouched.
    const reasoned: LlmMessage = { ...assistant, reasoning_content: "thought" };
    expect(rebaseHistory([reasoned], "/workspace", "/workspace").at(-1)).toEqual(reasoned);
  });
});
