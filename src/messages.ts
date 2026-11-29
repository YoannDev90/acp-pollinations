import { resolve } from "node:path";

import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk";
import type { LlmContentPart, LlmMessage } from "./llm.js";
import { maskSecrets } from "./utils/maskSecrets.js";
import { renderSkillsIndex } from "./skills.js";
import type { Skill } from "./skills.js";

/** Renders the prompt's content blocks as one text message for the model. */
export function promptToText(blocks: ContentBlock[]): string {
  const parts: string[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(maskSecrets(block.text));
        break;
      case "resource": {
        const resourceText =
          "text" in block.resource
            ? maskSecrets(block.resource.text)
            : "(binary resource)";
        parts.push(`--- ${block.resource.uri} ---\n${resourceText}`);
        break;
      }
      case "resource_link":
        parts.push(`--- ${block.uri} (${block.name}) ---`);
        break;
      case "image":
        parts.push(`[image ${block.mimeType}]`);
        break;
      case "audio":
        parts.push(`[audio ${block.mimeType}]`);
        break;
      default:
        parts.push(`[${(block as { type: string }).type} content is not supported by this agent]`);
    }
  }

  return maskSecrets(parts.join("\n\n").trim() || "(empty prompt)");
}

/**
 * Renders ACP prompt blocks as the model message content.
 *
 * Text-only prompts stay a plain string so the wire format is unchanged for
 * the common case. Any image or audio block switches the message to an ordered
 * part list, which is what the provider's multimodal input expects.
 *
 * `textOverride` replaces the prompt's textual content while keeping attached
 * media — a `/skill-name` invocation rewrites the instructions, not the image
 * the user attached to them.
 */
export function promptToModelContent(
  blocks: ContentBlock[],
  textOverride?: string,
): string | LlmContentPart[] {
  const parts: LlmContentPart[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case "text":
        if (block.text) parts.push({ type: "text", text: maskSecrets(block.text) });
        break;
      case "resource":
        parts.push({
          type: "text",
          text: maskSecrets(
            `--- ${block.resource.uri} ---\n` +
              ("text" in block.resource ? block.resource.text : "(binary resource)"),
          ),
        });
        break;
      case "resource_link":
        parts.push({ type: "text", text: `--- ${block.uri} (${block.name}) ---` });
        break;
      case "image": {
        const part = imagePart(block.data, block.mimeType);
        parts.push(part ?? { type: "text", text: `[image ${block.mimeType} is not supported]` });
        break;
      }
      case "audio": {
        const part = audioPart(block.data, block.mimeType);
        parts.push(part ?? { type: "text", text: `[audio ${block.mimeType} is not supported]` });
        break;
      }
      default:
        parts.push({ type: "text", text: `[${(block as { type: string }).type} content is not supported by this agent]` });
    }
  }

  if (textOverride !== undefined) {
    const media = parts.filter((part) => part.type !== "text");
    return media.length ? [{ type: "text", text: textOverride }, ...media] : textOverride;
  }

  if (parts.every((part): part is { type: "text"; text: string } => part.type === "text")) {
    return parts.map((part) => part.text).join("\n\n").trim() || "(empty prompt)";
  }
  return parts;
}

/** Maps an ACP image block to the provider's inline data-URL shape. */
function imagePart(data: string, mimeType: string): LlmContentPart | null {
  if (!mimeType.toLowerCase().startsWith("image/")) return null;
  return { type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } };
}

/** Maps an ACP audio block to the provider's `input_audio` shape. */
function audioPart(data: string, mimeType: string): LlmContentPart | null {
  const mime = mimeType.toLowerCase();
  const format = mime === "audio/wav" || mime === "audio/x-wav" || mime === "audio/wave"
    ? "wav"
    : mime === "audio/mpeg" || mime === "audio/mp3"
      ? "mp3"
      : null;
  return format ? { type: "input_audio", input_audio: { data, format } } : null;
}

/**
 * Turns a persisted transcript message back into ACP content blocks.
 *
 * `session/load` has to replay the conversation in the same shape the client
 * originally saw. Inline media lives in provider-shaped parts, so it is
 * decoded back to ACP image/audio blocks; a corrupt part degrades to a text
 * placeholder rather than dropping the message.
 */
export function historyContentBlocks(message: LlmMessage): ContentBlock[] {
  if (message.content === null) return [{ type: "text", text: "" }];
  if (typeof message.content === "string") {
    return [{ type: "text", text: message.content }];
  }

  return message.content.map((part): ContentBlock => {
    if (part.type === "text") return { type: "text", text: part.text };

    if (part.type === "image_url") {
      const image = parseDataUrl(part.image_url.url);
      return image
        ? { type: "image", data: image.data, mimeType: image.mimeType }
        : { type: "text", text: "[image]" };
    }

    const mimeType = audioMimeType(part.input_audio.format);
    return mimeType
      ? { type: "audio", data: part.input_audio.data, mimeType }
      : { type: "text", text: "[audio]" };
  });
}

/**
 * Rebuilds replay updates for records written before the transcript existed.
 *
 * Newer sessions replay their saved transcript directly. This fallback keeps
 * old records useful by recovering everything the model transcript still
 * carries: messages, media, reasoning, and tool calls.
 */
export function historyReplayUpdates(history: LlmMessage[]): SessionUpdate[] {
  const outputs = new Map<string, string>();
  for (const message of history) {
    if (
      message.role === "tool" &&
      typeof message.tool_call_id === "string" &&
      typeof message.content === "string"
    ) {
      outputs.set(message.tool_call_id, message.content);
    }
  }

  const updates: SessionUpdate[] = [];
  let counter = 0;

  for (const message of history) {
    if (message.role === "user") {
      const messageId = `replay_${(counter += 1)}`;
      for (const content of historyContentBlocks(message)) {
        updates.push({ sessionUpdate: "user_message_chunk", messageId, content });
      }
      continue;
    }
    if (message.role !== "assistant") continue;

    const messageId = `replay_${(counter += 1)}`;
    if (message.reasoning_content) {
      updates.push({
        sessionUpdate: "agent_thought_chunk",
        messageId,
        content: { type: "text", text: message.reasoning_content },
      });
    }
    if (message.content) {
      for (const content of historyContentBlocks(message)) {
        updates.push({ sessionUpdate: "agent_message_chunk", messageId, content });
      }
    }

    for (const call of message.tool_calls ?? []) {
      const output = outputs.get(call.id);
      updates.push({
        sessionUpdate: "tool_call",
        toolCallId: call.id,
        title: `Call ${call.function.name}`,
        name: call.function.name,
        kind: "other",
        status: "pending",
        rawInput: toolCallInput(call.function.arguments),
      });
      updates.push({
        sessionUpdate: "tool_call_update",
        toolCallId: call.id,
        status: output === undefined ? "failed" : "completed",
        ...(output === undefined
          ? {}
          : {
              content: [
                {
                  type: "content" as const,
                  content: { type: "text" as const, text: output },
                },
              ],
              rawOutput: output,
            }),
      });
    }
  }

  return updates;
}

/** Tool arguments are model-authored JSON; replay only what parses as an object. */
function toolCallInput(argumentsText: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argumentsText);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed call is still worth showing; its input is simply empty.
  }
  return {};
}

/** Splits a `data:<mime>;base64,<payload>` URL, or returns `null` for anything else. */
function parseDataUrl(url: string): { mimeType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return match ? { mimeType: match[1]!, data: match[2]! } : null;
}

/** ACP MIME type for the provider's compact audio format name. */
function audioMimeType(format: string): string | null {
  if (format === "wav") return "audio/wav";
  if (format === "mp3") return "audio/mpeg";
  return null;
}

export function systemMessage(cwd: string, skills: readonly Skill[] = []): LlmMessage {
  const skillIndex = renderSkillsIndex(skills);
  return {
    role: "system",
    content: [
      "You are Pollinations, a coding agent running inside the user's editor over the Agent Client Protocol.",
      `The session workspace is \`${cwd}\`. Every path you touch must stay inside it.`,
      "",
      "How to work:",
      "- Explore before you edit: list the directory or read a file instead of guessing its contents.",
      "- Prefer `edit_file` for small changes and `write_file` for new or fully rewritten files.",
      "- Use `bash` to build, lint, and test; check the exit code before claiming success.",
      "- Use `ask_user` for a genuinely ambiguous choice when the client supports elicitation.",
      "- Keep answers short and in the user's language. Use Markdown for anything longer than two sentences.",
      "- Never invent file paths, APIs, or results you did not observe.",
      ...(skillIndex ? ["", skillIndex] : []),
    ].join("\n"),
  };
}

export function rebaseHistory(
  history: LlmMessage[],
  cwd: string,
  previousCwd: string,
  skills: readonly Skill[] = [],
): LlmMessage[] {
  const hasSystem = history[0]?.role === "system";
  const rebased =
    hasSystem && resolve(previousCwd) === resolve(cwd)
      ? history
      : [
          systemMessage(cwd, skills),
          ...(hasSystem ? history.slice(1) : history),
        ];
  // Reasoning models require `reasoning_content` on every earlier assistant
  // message. Older persisted sessions may lack it, so backfill an empty value.
  return rebased.map((message) =>
    message.role === "assistant" && message.reasoning_content === undefined
      ? { ...message, reasoning_content: "" }
      : message,
  );
}
