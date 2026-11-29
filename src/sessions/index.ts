import {
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import type { SessionUpdate } from "@agentclientprotocol/sdk";

import type { LlmContentPart, LlmMessage, LlmRole, LlmToolCall } from "../llm.js";
import { maskSecrets } from "../utils/maskSecrets.js";

/**
 * On-disk schema version, bumped for incompatible record changes.
 *
 * Additive optional fields keep older records readable and do not need a bump.
 * An unknown version is treated as "no such session" rather than migrated:
 * a coding agent's history is cheap to rebuild and expensive to get subtly
 * wrong, so a stale file should degrade to a fresh thread.
 */
export const SESSION_RECORD_VERSION = 1;

/** Sessions kept on disk; the oldest records are dropped past this count. */
export const MAX_PERSISTED_SESSIONS = 200;

/**
 * Session updates that make up the replayable conversation.
 *
 * Session state such as modes, options, usage, and notices is deliberately
 * excluded: only what the client would render as history is saved.
 */
const REPLAYABLE_UPDATE_KINDS = new Set<string>([
  "user_message_chunk",
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
  "compaction_update",
  "compaction_summary_chunk",
]);

export function isReplayableUpdate(update: SessionUpdate): boolean {
  return REPLAYABLE_UPDATE_KINDS.has(update.sessionUpdate);
}

/** A session as written to disk — everything needed to rebuild it. */
export type PersistedSession = {
  id: string;
  cwd: string;
  roots: string[];
  model: string;
  /** Human-readable title derived from the first prompt. */
  title?: string;
  /** Reasoning effort chosen through the ACP reasoning selector. */
  reasoningLevel?: string;
  /** Current session mode (build/plan/ask). */
  mode?: string;
  /** Whether automatic compaction is enabled; absent means the startup default. */
  compactionEnabled?: boolean;
  allowedTools: string[];
  /** Tools rejected for the rest of the session; see ACP `reject_always`. */
  deniedTools: string[];
  messageCounter: number;
  /**
   * Prompt tokens of the session's last model request.
   *
   * Recorded from the provider's own usage report rather than estimated, and
   * persisted so a reloaded session still knows how close it is to the
   * compaction threshold.
   */
  lastPromptTokens: number;
  history: LlmMessage[];
  /**
   * Updates to replay on `session/load`, in the order the client first saw
   * them. Absent on records written before the transcript was kept.
   */
  transcript?: SessionUpdate[];
};

/**
 * The persistence boundary: one JSON file per session, or no files at all.
 *
 * Readers degrade instead of throwing — a corrupt file reads as `null`, a
 * failed list reads as empty — because a session that cannot be read is
 * indistinguishable from one that never existed, and neither should fail a
 * request. `save` is the exception: it propagates a write failure so the
 * caller can report the lost transcript instead of pretending it landed.
 */
export type SessionStore = {
  /** Reads a record, or `null` when it is absent, corrupt, or unreadable. */
  load(id: string): Promise<PersistedSession | null>;
  /** Writes a record atomically. */
  save(record: PersistedSession): Promise<void>;
  /** Deletes a record, reporting whether one existed. */
  remove(id: string): Promise<boolean>;
  /**
   * Lists stored sessions, newest first, optionally narrowed to a workspace.
   *
   * The store is the source of truth: a session is written on creation and
   * after every turn, so what is on disk is what has ever existed.
   */
  list(options?: ListSessionsOptions): Promise<ListSessionsResult>;
};

/** Filters for {@link SessionStore.list}; all optional, all narrowing. */
export type ListSessionsOptions = {
  /** Only sessions whose workspace is this path, or one of its roots. */
  cwd?: string;
  /** Opaque token returned by a previous page. */
  cursor?: string;
  /** Page size. Defaults to `LIST_PAGE_SIZE`. */
  limit?: number;
};

/**
 * A stored session with its write time, which is what orders the listing.
 *
 * The timestamp comes from the file rather than the record: a session is
 * re-saved on every turn, so mtime tracks the last activity without another
 * field to keep in sync.
 */
export type StoredSession = PersistedSession & {
  /** ISO timestamp of the last write, which is what orders the listing. */
  updatedAt: string;
};

/**
 * One page of `session/list`.
 *
 * The cursor is opaque to the client even though it currently encodes an
 * offset: every call re-reads the directory and re-sorts by mtime, so a
 * position computed by the client could drift from the one the store would
 * hand back. Clients pass the token along; the encoding stays the store's to
 * change.
 */
export type ListSessionsResult = {
  sessions: StoredSession[];
  /** Present only when further pages remain. */
  nextCursor?: string;
};

/** Sessions returned by one `session/list` page. */
export const LIST_PAGE_SIZE = 50;

/**
 * Session ids that become filenames, so a hostile client cannot traverse out
 * of the store directory through `session/load`'s client-supplied `sessionId`.
 */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function isSafeId(id: unknown): id is string {
  return typeof id === "string" && ID_PATTERN.test(id);
}

/**
 * Builds a store backed by one JSON file per session under `dir`.
 *
 * Without a directory the store never touches disk, which is what the tests
 * want: they exercise the protocol without writing to the real home directory.
 *
 * Persistence is what makes `session/load` worth implementing. The client
 * restarts the agent process between editor sessions, so an in-memory
 * transcript cannot survive long enough for a reloaded thread to be useful.
 */
export function createSessionStore(dir?: string): SessionStore {
  if (!dir) {
    return {
      load: () => Promise.resolve(null),
      save: () => Promise.resolve(),
      remove: () => Promise.resolve(false),
      list: () => Promise.resolve({ sessions: [] }),
    };
  }

  const fileFor = (id: string) => join(dir, `${id}.json`);

  return {
    async load(id) {
      if (!isSafeId(id)) return null;
      try {
        return parseRecord(await readFile(fileFor(id), "utf8"));
      } catch {
        // Absent, unreadable, and malformed all mean "no such session".
        return null;
      }
    },

    async save(record) {
      if (!isSafeId(record.id)) return;

      await mkdir(dir, { recursive: true });

      // Mask any secrets before persisting the session transcript
      const maskedRecord = maskSecrets(record);

      // Write-then-rename, so a kill mid-save leaves the previous record
      // readable instead of leaving a truncated file behind.
      const target = fileFor(record.id);
      const temp = `${target}.tmp`;
      await writeFile(
        temp,
        JSON.stringify({ version: SESSION_RECORD_VERSION, ...maskedRecord }),
        "utf8",
      );
      await rename(temp, target);

      await prune(dir);
    },

    async remove(id) {
      if (!isSafeId(id)) return false;
      try {
        await unlink(fileFor(id));
        return true;
      } catch {
        return false;
      }
    },

    async list(options = {}) {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        return { sessions: [] };
      }

      const stored: StoredSession[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const path = join(dir, name);
        try {
          const [raw, stats] = await Promise.all([
            readFile(path, "utf8"),
            stat(path),
          ]);
          const record = parseRecord(raw);
          if (!record) continue;
          if (options.cwd && !belongsTo(record, options.cwd)) continue;
          stored.push({
            ...record,
            updatedAt: new Date(stats.mtimeMs).toISOString(),
          });
        } catch {
          // Removed or unreadable between `readdir` and the read: not listable.
        }
      }

      // Newest first, so the page a client asks for is the one it wants.
      stored.sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      );

      const offset = decodeCursor(options.cursor);
      const limit =
        options.limit && options.limit > 0 ? options.limit : LIST_PAGE_SIZE;
      const page = stored.slice(offset, offset + limit);
      const after = offset + page.length;

      return {
        sessions: page,
        ...(after < stored.length ? { nextCursor: String(after) } : {}),
      };
    },
  };
}

/** Canonicalises a path so filtering does not depend on spelling. */
function canonicalPath(value: string): string {
  try {
    return realpathSync(resolve(value));
  } catch {
    return resolve(value);
  }
}

/** Whether a session belongs to the workspace the client asked about. */
function belongsTo(record: PersistedSession, cwd: string): boolean {
  const target = canonicalPath(cwd);
  if (canonicalPath(record.cwd) === target) return true;
  return record.roots.some((root) => canonicalPath(root) === target);
}

/** Cursors are plain offsets; anything unparseable starts at the first page. */
function decodeCursor(cursor?: string | null): number {
  const offset = Number.parseInt(cursor ?? "", 10);
  return Number.isFinite(offset) && offset > 0 ? offset : 0;
}

/** Drops the oldest records once the directory holds more than the cap. */
async function prune(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }

  const records = names.filter((name) => name.endsWith(".json"));
  if (records.length <= MAX_PERSISTED_SESSIONS) return;

  const oldestFirst: Array<{ name: string; mtime: number }> = [];
  for (const name of records) {
    try {
      oldestFirst.push({ name, mtime: (await stat(join(dir, name))).mtimeMs });
    } catch {
      // Removed under us; there is nothing left to drop.
    }
  }
  oldestFirst.sort((left, right) => left.mtime - right.mtime);

  const excess = oldestFirst.slice(0, records.length - MAX_PERSISTED_SESSIONS);
  await Promise.all(
    excess.map(async ({ name }) => {
      try {
        await unlink(join(dir, name));
      } catch {
        // Another writer may have removed it first.
      }
    }),
  );
}

/* ------------------------------------------------------------------ *
 * Parsing
 *
 * Records are read back from disk, so every field is checked rather than
 * cast: a corrupt file must degrade to a missing session, never to a
 * malformed transcript reaching the model.
 * ------------------------------------------------------------------ */

function parseRecord(raw: string): PersistedSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;

  const record = parsed as Record<string, unknown>;
  if (record.version !== SESSION_RECORD_VERSION) return null;
  if (!isSafeId(record.id)) return null;
  if (typeof record.cwd !== "string" || record.cwd.length === 0) return null;
  if (typeof record.model !== "string" || record.model.length === 0)
    return null;

  const roots = parseStringArray(record.roots);
  if (!roots || roots.length === 0) return null;

  const history = parseHistory(record.history);
  if (!history) return null;

  return {
    id: record.id,
    cwd: record.cwd,
    roots,
    model: record.model,
    title:
      typeof record.title === "string" && record.title.length > 0
        ? record.title
        : undefined,
    reasoningLevel:
      typeof record.reasoningLevel === "string" &&
      record.reasoningLevel.length > 0
        ? record.reasoningLevel
        : undefined,
    mode:
      typeof record.mode === "string" && record.mode.length > 0
        ? record.mode
        : undefined,
    compactionEnabled:
      typeof record.compactionEnabled === "boolean" ? record.compactionEnabled : undefined,
    allowedTools: parseStringArray(record.allowedTools) ?? [],
    deniedTools: parseStringArray(record.deniedTools) ?? [],
    messageCounter:
      typeof record.messageCounter === "number" &&
      Number.isFinite(record.messageCounter)
        ? Math.max(0, Math.trunc(record.messageCounter))
        : 0,
    // Optional, so records written before it existed still load.
    lastPromptTokens:
      typeof record.lastPromptTokens === "number" &&
      Number.isFinite(record.lastPromptTokens)
        ? Math.max(0, Math.trunc(record.lastPromptTokens))
        : 0,
    history,
    transcript: parseTranscript(record.transcript),
  };
}

/**
 * Keeps transcript entries this agent wrote, dropping anything else.
 *
 * A record may come from an older version or a partial write. An unusable
 * transcript falls back to history reconstruction, while a single bad entry is
 * skipped so the rest of the conversation still replays.
 */
function parseTranscript(value: unknown): SessionUpdate[] | undefined {
  if (!Array.isArray(value)) return undefined;

  const transcript: SessionUpdate[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) continue;
    const kind = (entry as { sessionUpdate?: unknown }).sessionUpdate;
    if (typeof kind !== "string" || !REPLAYABLE_UPDATE_KINDS.has(kind)) continue;
    transcript.push(entry as SessionUpdate);
  }
  return transcript;
}

function parseStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    items.push(entry);
  }
  return items;
}

const LLM_ROLES = new Set(["system", "user", "assistant", "tool"]);

function parseHistory(value: unknown): LlmMessage[] | null {
  if (!Array.isArray(value)) return null;

  const messages: LlmMessage[] = [];
  for (const entry of value) {
    const message = parseMessage(entry);
    if (!message) return null;
    messages.push(message);
  }
  return messages;
}

function parseMessage(value: unknown): LlmMessage | null {
  if (typeof value !== "object" || value === null) return null;

  const raw = value as Record<string, unknown>;
  if (typeof raw.role !== "string" || !LLM_ROLES.has(raw.role)) return null;
  const content = parseContent(raw.content);
  if (content === undefined) return null;

  const message: LlmMessage = {
    role: raw.role as LlmRole,
    content,
  };

  if (raw.tool_calls !== undefined) {
    if (!Array.isArray(raw.tool_calls)) return null;
    const calls: LlmToolCall[] = [];
    for (const entry of raw.tool_calls) {
      const call = parseToolCall(entry);
      if (!call) return null;
      calls.push(call);
    }
    if (calls.length > 0) message.tool_calls = calls;
  }

  if (raw.tool_call_id !== undefined) {
    if (typeof raw.tool_call_id !== "string") return null;
    message.tool_call_id = raw.tool_call_id;
  }

  if (raw.reasoning_content !== undefined) {
    if (
      raw.reasoning_content !== null &&
      typeof raw.reasoning_content !== "string"
    )
      return null;
    message.reasoning_content = raw.reasoning_content;
  }

  return message;
}

/** Validates persisted content, including multimodal parts. */
function parseContent(
  value: unknown,
): string | LlmContentPart[] | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;

  const parts: LlmContentPart[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const part = entry as Record<string, unknown>;

    if (part.type === "text") {
      if (typeof part.text !== "string") return undefined;
      parts.push({ type: "text", text: part.text });
      continue;
    }
    if (part.type === "image_url") {
      const image = part.image_url as Record<string, unknown> | null | undefined;
      if (typeof image?.url !== "string") return undefined;
      parts.push({ type: "image_url", image_url: { url: image.url } });
      continue;
    }
    if (part.type === "input_audio") {
      const audio = part.input_audio as Record<string, unknown> | null | undefined;
      if (typeof audio?.data !== "string" || typeof audio?.format !== "string") return undefined;
      parts.push({
        type: "input_audio",
        input_audio: { data: audio.data, format: audio.format },
      });
      continue;
    }
    return undefined;
  }

  return parts.length > 0 ? parts : undefined;
}

function parseToolCall(value: unknown): LlmToolCall | null {
  if (typeof value !== "object" || value === null) return null;

  const raw = value as Record<string, unknown>;
  const fn = raw.function as Record<string, unknown> | null | undefined;
  if (
    typeof raw.id !== "string" ||
    typeof fn?.name !== "string" ||
    typeof fn.arguments !== "string"
  ) {
    return null;
  }

  return {
    id: raw.id,
    type: "function",
    function: { name: fn.name, arguments: fn.arguments },
  };
}
