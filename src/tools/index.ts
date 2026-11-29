import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  glob,
  open,
  readFile,
  readdir,
  stat,
  writeFile,
  mkdir,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type {
  AgentContext,
  ClientCapabilities,
  CreateElicitationRequest,
  ElicitationSchema,
  ToolKind,
} from "@agentclientprotocol/sdk";
import { methods } from "@agentclientprotocol/sdk";

import type { LlmToolDefinition } from "../llm.js";
import type { RequestPacer } from "../net.js";
import type { McpToolBinding } from "../mcp/index.js";
import { ToolError } from "../errors.js";
import { resolveInRoots } from "../paths.js";
import { findSkill, readSkillBody } from "../skills.js";
import type { Skill } from "../skills.js";
import { maskSecrets } from "../utils/maskSecrets.js";
import {
  createSandboxTool,
  deleteSandboxTool,
  deleteSiteTool,
  deploySiteTool,
  listSandboxesTool,
  listSitesTool,
  pauseSandboxTool,
  sandboxLogsTool,
  sandboxMetricsTool,
  setSandboxTimeoutTool,
} from "./hosting.js";
import {
  editImageTool,
  embeddingsTool,
  generate3dTool,
  generateAudioTool,
  generateImageTool,
  generateVideoTool,
  listMediaModelsTool,
  transcribeAudioTool,
  uploadMediaTool,
} from "./generation.js";

export { ToolError } from "../errors.js";

/**
 * The tools this agent ships.
 *
 * A closed set on purpose: each one is implemented in this file, the file
 * tools are confined to the session's roots — the skill tools deliberately
 * are not, because a skill lives outside the workspace — and the names are
 * wire-visible, so renaming one is a breaking change for clients that
 * pattern-match on them.
 */
export type ToolName =
  | "read_file"
  | "write_file"
  | "edit_file"
  | "list_dir"
  | "glob"
  | "grep"
  | "list_skills"
  | "read_skill"
  | "ask_user"
  | "bash"
  | "generate_image"
  | "edit_image"
  | "list_media_models"
  | "generate_video"
  | "generate_audio"
  | "generate_3d"
  | "transcribe_audio"
  | "create_embeddings"
  | "upload_media"
  | "deploy_site"
  | "list_sites"
  | "delete_site"
  | "create_sandbox"
  | "list_sandboxes"
  | "sandbox_logs"
  | "sandbox_metrics"
  | "pause_sandbox"
  | "set_sandbox_timeout"
  | "delete_sandbox";

/** A place in a file the client can open, to follow what the agent did. */
export type ToolLocation = { path: string; line?: number };

/**
 * What one tool call produced, in the shape the model reads back.
 *
 * Tools never throw across this boundary: a refusal, a denied permission, and
 * a genuine failure all arrive as `output` with `isError` set, so the model
 * gets a chance to correct itself instead of losing the turn.
 */
export type ToolExecutionResult = {
  /** Text handed back to the model as the tool result. */
  output: string;
  isError?: boolean;
  /** File locations the client can open ("follow the agent"). */
  locations?: ToolLocation[];
  /** Diff to render for write operations. */
  diff?: { path: string; oldText?: string | null; newText: string };
  /** Client terminal still rendering live output, when one was used. */
  terminalId?: string;
};

/**
 * Everything a tool call needs to run: where it may touch, what the client
 * can do, and whether the user has agreed yet.
 *
 * The `roots` and `approve` fields are the two safety rails — the first
 * confines the filesystem, the second keeps a mutating call from happening
 * without the client saying so.
 */
export type ToolContext = {
  sessionId: string;
  /** Session working directory; also the default root for relative paths. */
  cwd: string;
  /** Current session mode (build/plan/ask), when known. */
  mode?: string;
  /** Absolute paths the session may touch: `cwd` plus additional directories. */
  roots: string[];
  /** Pollinations key for native API tools; absent until authentication. */
  apiKey?: string;
  /** Pollinations API host used by native API tools. */
  apiBaseUrl?: string;
  /** Pollinations media upload host. */
  mediaBaseUrl?: string;
  /** Injected HTTP client, so tests never reach the network. */
  fetchImpl?: typeof fetch;
  /** Spaces request starts for free Pollinations accounts. */
  pace?: RequestPacer;
  client: AgentContext;
  clientCapabilities: ClientCapabilities | null;
  signal: AbortSignal;
  /**
   * MCP tool bindings available for this session, keyed by the (possibly
   * renamed) tool name exposed to the model.
   */
  mcpTools?: Map<string, McpToolBinding>;
  /**
   * Skills installed for this session, which is what `list_skills` and
   * `read_skill` resolve against — never the filesystem at large.
   */
  skills?: readonly Skill[];
  /**
   * Resolves whether a mutating tool may run. Returning `false` aborts the
   * tool call without failing the turn.
   */
  approve: (params: {
    name: string;
    kind: ToolKind;
    title: string;
    /** The parsed tool input, echoed back in the permission question. */
    rawInput: Record<string, unknown>;
  }) => Promise<boolean>;
};

/** A tool as stored in this module: the OpenAI schema plus agent metadata. */
export type ToolDefinition = Omit<LlmToolDefinition, "type"> & {
  kind: ToolKind;
  /** Mutating tools ask the client for permission first. */
  mutating: boolean;
  /** Human-readable one-liner used as the ACP `tool_call` title. */
  title: (input: Record<string, unknown>) => string;
};

const MAX_OUTPUT_CHARS = 20_000;
const MAX_MATCHES = 50;
const MAX_GLOB_RESULTS = 200;
const MAX_FILE_BYTES = 1_000_000;
/** Per-line cap for a skill description echoed back to the model. */
const MAX_SKILL_LINE_CHARS = 300;
/** How many names an unknown-skill error lists before it stops being useful. */
const MAX_LISTED_SKILLS = 50;
const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".cache",
  "coverage",
]);

/** Tool schemas and metadata advertised to the model. */
export const TOOL_DEFINITIONS: Record<ToolName, ToolDefinition> = {
  read_file: {
    kind: "read",
    mutating: false,
    title: (input) => `Read ${shortPath(input.path)}`,
    function: {
      name: "read_file",
      description:
        "Read a text file from the workspace. Use `line`/`limit` for large files; line numbers are 1-based.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or cwd-relative file path",
          },
          line: { type: "integer", description: "1-based line to start from" },
          limit: {
            type: "integer",
            description: "Maximum number of lines to return",
          },
        },
        required: ["path"],
      },
    },
  },
  write_file: {
    kind: "edit",
    mutating: true,
    title: (input) => `Write ${shortPath(input.path)}`,
    function: {
      name: "write_file",
      description:
        "Create or overwrite a text file with the given content. Creates parent directories as needed.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or cwd-relative file path",
          },
          content: {
            type: "string",
            description: "Full new content of the file",
          },
        },
        required: ["path", "content"],
      },
    },
  },
  edit_file: {
    kind: "edit",
    mutating: true,
    title: (input) => `Edit ${shortPath(input.path)}`,
    function: {
      name: "edit_file",
      description:
        "Replace an exact text snippet in a file. `old_text` must appear exactly once unless `replace_all` is true. Prefer this over write_file for small changes.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Absolute or cwd-relative file path",
          },
          old_text: { type: "string", description: "Exact text to replace" },
          new_text: { type: "string", description: "Replacement text" },
          replace_all: {
            type: "boolean",
            description: "Replace every occurrence",
          },
        },
        required: ["path", "old_text", "new_text"],
      },
    },
  },
  list_dir: {
    kind: "read",
    mutating: false,
    title: (input) => `List ${shortPath(input.path ?? ".")}`,
    function: {
      name: "list_dir",
      description:
        "List the entries of a directory, one per line, with / for directories.",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "Directory path; defaults to the workspace root",
          },
        },
      },
    },
  },
  glob: {
    kind: "search",
    mutating: false,
    title: (input) => `Find ${argText(input.pattern, "*")}`,
    function: {
      name: "glob",
      description:
        "Find files matching a glob pattern such as `**/*.ts` or `src/**/*.js`. Returns matching paths, one per line.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern" },
          path: {
            type: "string",
            description: "Directory to search; defaults to the workspace root",
          },
        },
        required: ["pattern"],
      },
    },
  },
  grep: {
    kind: "search",
    mutating: false,
    title: (input) => `Search for ${argText(input.pattern, "")}`,
    function: {
      name: "grep",
      description:
        "Search file contents with a regular expression. Returns `path:line: text` matches, one per line.",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Regular expression to search for",
          },
          path: {
            type: "string",
            description: "Directory to search; defaults to the workspace root",
          },
          include: {
            type: "string",
            description: "Only search files whose name matches this glob",
          },
          limit: {
            type: "integer",
            description: `Maximum matches to return (default ${MAX_MATCHES})`,
          },
        },
        required: ["pattern"],
      },
    },
  },
  list_skills: {
    kind: "read",
    mutating: false,
    title: () => "List skills",
    function: {
      name: "list_skills",
      description:
        "List the Agent Skills installed for this session, one per line with its name and what it does. Skills are instructions the user installed; load one with `read_skill` before following it.",
      parameters: { type: "object", properties: {} },
    },
  },
  read_skill: {
    kind: "read",
    mutating: false,
    title: (input) => `Read skill ${argText(input.name, "<name>")}`,
    function: {
      name: "read_skill",
      description:
        "Read the full instructions of an installed skill by name. Skills live outside the workspace, so this is the only way to load one.",
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Skill name, as listed by `list_skills`",
          },
        },
        required: ["name"],
      },
    },
  },
  ask_user: {
    kind: "other",
    mutating: false,
    title: (input) => `Ask ${truncate(argText(input.message, "the user"), 80)}`,
    function: {
      name: "ask_user",
      description:
        "Ask the user a structured question through the ACP client. Use it for a genuinely ambiguous choice instead of guessing. `fields` is a flat JSON Schema `properties` object with primitive types. Set `url` to ask the client to open an HTTP(S) page for an out-of-band step.",
      parameters: {
        type: "object",
        properties: {
          message: { type: "string", description: "Question or instruction shown to the user" },
          fields: {
            type: "object",
            description:
              "Flat JSON Schema properties, e.g. {\"strategy\":{\"type\":\"string\",\"enum\":[\"a\",\"b\"]}}",
          },
          url: {
            type: "string",
            description: "HTTP(S) URL for URL-mode elicitation instead of a form",
          },
        },
        required: ["message"],
      },
    },
  },
  bash: {
    kind: "execute",
    mutating: true,
    title: (input) => `Run ${truncate(argText(input.command, ""), 80)}`,
    function: {
      name: "bash",
      description:
        "Run a shell command in the workspace and return its output and exit code. Use it to build, test, and inspect the project.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to run" },
        },
        required: ["command"],
      },
    },
  },
  generate_image: {
    kind: "other",
    mutating: true,
    title: (input) => `Generate image ${truncate(argText(input.prompt, ""), 60)}`,
    function: {
      name: "generate_image",
      description:
        "Generate an image with Pollinations and return its public URL alongside the stored JPEG, PNG, or WebP. Use it for diagrams, icons, illustrations, and other project assets. Generation spends Pollen.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Image description" },
          model: { type: "string", description: "Image model id from the catalogue" },
          width: { type: "integer", description: "Output width in pixels" },
          height: { type: "integer", description: "Output height in pixels" },
          seed: { type: "integer", description: "Seed for a repeatable composition" },
          transparent: { type: "boolean", description: "Ask for a transparent background" },
        },
        required: ["prompt"],
      },
    },
  },
  edit_image: {
    kind: "other",
    mutating: true,
    title: (input) => `Edit image ${truncate(argText(input.prompt, ""), 60)}`,
    function: {
      name: "edit_image",
      description:
        "Edit one or more source images with Pollinations and return the stored result URL. Pass public URLs or data URIs; upload local files with upload_media first. Editing spends Pollen.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Desired edit" },
          image: {
            anyOf: [
              { type: "string", description: "Source image URL or data URI" },
              {
                type: "array",
                items: { type: "string" },
                description: "Source image URLs or data URIs",
              },
            ],
            description: "Source image(s)",
          },
          model: { type: "string", description: "Image editing model id from the catalogue" },
          size: { type: "string", description: "Output size as WIDTHxHEIGHT or auto" },
          quality: {
            type: "string",
            enum: ["standard", "hd", "low", "medium", "high", "auto"],
            description: "Output quality",
          },
          output_format: {
            type: "string",
            enum: ["png", "webp", "gif"],
            description: "Stored image format",
          },
          seed: { type: "integer", description: "Seed for a repeatable composition" },
          background: {
            type: "string",
            enum: ["auto", "opaque", "transparent"],
            description: "Background handling",
          },
        },
        required: ["prompt", "image"],
      },
    },
  },
  list_media_models: {
    kind: "read",
    mutating: false,
    title: (input) => `List ${argText(input.category, "media")} models`,
    function: {
      name: "list_media_models",
      description:
        "List the models available for one media family, with publisher, health, request count, and paid status. Read-only and free.",
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: ["image", "video", "audio", "3d", "embedding"],
            description: "Media family to list",
          },
        },
        required: ["category"],
      },
    },
  },
  generate_video: {
    kind: "other",
    mutating: true,
    title: (input) => `Generate video ${truncate(argText(input.prompt, ""), 60)}`,
    function: {
      name: "generate_video",
      description:
        "Generate an MP4 video with Pollinations. Video jobs take minutes, so the tool uses the async job API and returns the stored media URL. A first-frame image URL may guide the result.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "Video description or motion prompt" },
          model: { type: "string", description: "Video model id from the catalogue" },
          duration: { type: "integer", description: "Requested duration in seconds" },
          aspectRatio: { type: "string", description: "Aspect ratio such as 16:9 or 9:16" },
          image: { type: "string", description: "Public HTTPS URL of the first frame" },
          seed: { type: "integer", description: "Seed for a repeatable generation" },
        },
        required: ["prompt"],
      },
    },
  },
  generate_audio: {
    kind: "other",
    mutating: true,
    title: (input) => `Generate audio ${truncate(argText(input.text, ""), 60)}`,
    function: {
      name: "generate_audio",
      description:
        "Generate speech, music, or a sound effect with Pollinations. Returns the stored audio URL. Use `voice` for speech and `instrumental` for music.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Text to speak or a music description" },
          model: { type: "string", description: "Audio model id from the catalogue" },
          voice: { type: "string", description: "Voice name for speech models" },
          response_format: { type: "string", description: "mp3, wav, or opus when supported" },
          seconds: { type: "number", description: "Requested duration for music or effects" },
          instrumental: { type: "string", description: "Ask a music model for an instrumental" },
        },
        required: ["text"],
      },
    },
  },
  transcribe_audio: {
    kind: "other",
    mutating: true,
    title: (input) => `Transcribe ${shortPath(input.path)}`,
    function: {
      name: "transcribe_audio",
      description:
        "Transcribe an audio file from the workspace with Pollinations. Pass a workspace path and optionally a language hint. Returns plain text when the provider does.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Audio file inside the workspace" },
          model: { type: "string", description: "Transcription model id" },
          language: { type: "string", description: "ISO-639-1 language hint, such as fr" },
          prompt: { type: "string", description: "Optional style or vocabulary hint" },
          format: { type: "string", description: "json, text, srt, vtt, or verbose_json" },
        },
        required: ["path"],
      },
    },
  },
  create_embeddings: {
    kind: "other",
    mutating: true,
    title: () => "Create embeddings",
    function: {
      name: "create_embeddings",
      description:
        "Create embeddings for one string or an array of strings. Without `path`, returns the JSON response; with `path`, writes it inside the workspace.",
      parameters: {
        type: "object",
        properties: {
          input: {
            anyOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Text or list of texts to embed",
          },
          model: { type: "string", description: "Embedding model id" },
          dimensions: { type: "integer", description: "Requested vector dimensions" },
          path: { type: "string", description: "Optional workspace file for the JSON response" },
        },
        required: ["input"],
      },
    },
  },
  upload_media: {
    kind: "other",
    mutating: true,
    title: (input) => `Upload ${shortPath(input.path)}`,
    function: {
      name: "upload_media",
      description:
        "Upload a workspace file to media.pollinations.ai and return a public URL. `privacy` strips image metadata. The upload is public to anyone with the link and expires after 30 days.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File inside the workspace" },
          id: { type: "string", description: "Optional account-scoped media id" },
          tags: { type: "string", description: "Comma-separated gallery tags; publishing is public" },
          privacy: { type: "boolean", description: "Strip image metadata before storage" },
        },
        required: ["path"],
      },
    },
  },
  create_sandbox: {
    kind: "other",
    mutating: true,
    title: () => "Create sandbox",
    function: {
      name: "create_sandbox",
      description:
        "Create an E2B sandbox billed through Pollinations. The key needs account:machines. A non-prepaid account is limited to a 600 second timeout; idle sandboxes pause automatically.",
      parameters: {
        type: "object",
        properties: {
          templateID: { type: "string", description: "E2B template id; defaults to pollinations" },
          timeout: { type: "integer", description: "Lifetime in seconds" },
        },
      },
    },
  },
  list_sandboxes: {
    kind: "read",
    mutating: false,
    title: () => "List sandboxes",
    function: {
      name: "list_sandboxes",
      description: "List the E2B sandboxes leased by this account.",
      parameters: { type: "object", properties: {} },
    },
  },
  sandbox_logs: {
    kind: "read",
    mutating: false,
    title: (input) => `Logs for sandbox ${argText(input.id, "<id>")}`,
    function: {
      name: "sandbox_logs",
      description:
        "Read the raw log stream of one E2B sandbox. The key needs account:machines; long logs are truncated.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Sandbox id" } },
        required: ["id"],
      },
    },
  },
  sandbox_metrics: {
    kind: "read",
    mutating: false,
    title: (input) => `Metrics for sandbox ${argText(input.id, "<id>")}`,
    function: {
      name: "sandbox_metrics",
      description:
        "Read CPU, memory, and disk metrics for one E2B sandbox. The key needs account:machines.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Sandbox id" } },
        required: ["id"],
      },
    },
  },
  pause_sandbox: {
    kind: "other",
    mutating: true,
    title: (input) => `Pause sandbox ${argText(input.id, "<id>")}`,
    function: {
      name: "pause_sandbox",
      description:
        "Pause one E2B sandbox to stop its compute. It stays paused until the account resumes it; deletion still needs delete_sandbox.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Sandbox id" } },
        required: ["id"],
      },
    },
  },
  set_sandbox_timeout: {
    kind: "other",
    mutating: true,
    title: (input) => `Set timeout for sandbox ${argText(input.id, "<id>")}`,
    function: {
      name: "set_sandbox_timeout",
      description:
        "Extend or shorten one E2B sandbox lease. `timeout` is a positive integer number of seconds.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Sandbox id" },
          timeout: { type: "integer", minimum: 1, description: "Seconds from now" },
        },
        required: ["id", "timeout"],
      },
    },
  },
  delete_sandbox: {
    kind: "other",
    mutating: true,
    title: (input) => `Delete sandbox ${argText(input.id, "")}`,
    function: {
      name: "delete_sandbox",
      description: "Delete one E2B sandbox by id, stopping its billing.",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Sandbox id" } },
        required: ["id"],
      },
    },
  },
  deploy_site: {
    kind: "other",
    mutating: true,
    title: (input) => `Deploy site ${argText(input.name, "")}`,
    function: {
      name: "deploy_site",
      description:
        "Publish a directory as a static site at https://<name>.pollinations.app. Only inline files up to 5 MiB and 1000 files are accepted; .env, keys, credentials, .git, and node_modules are never uploaded.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Lowercase DNS label for the site" },
          directory: { type: "string", description: "Workspace directory to publish; defaults to the workspace root" },
        },
        required: ["name"],
      },
    },
  },
  list_sites: {
    kind: "read",
    mutating: false,
    title: () => "List published sites",
    function: {
      name: "list_sites",
      description: "List the static sites owned by the account, with their URLs and plan limits.",
      parameters: { type: "object", properties: {} },
    },
  },
  delete_site: {
    kind: "other",
    mutating: true,
    title: (input) => `Delete site ${argText(input.name, "")}`,
    function: {
      name: "delete_site",
      description: "Delete one published static site by name.",
      parameters: {
        type: "object",
        properties: { name: { type: "string", description: "Site name" } },
        required: ["name"],
      },
    },
  },
  generate_3d: {
    kind: "other",
    mutating: true,
    title: (input) => `Generate 3D ${truncate(argText(input.prompt, ""), 60)}`,
    function: {
      name: "generate_3d",
      description:
        "Generate a GLB 3D model with Pollinations. Many models need a reference image URL; Trellis ignores the text prompt and uses the image. 3D always spends paid balance, never Quest balance.",
      parameters: {
        type: "object",
        properties: {
          prompt: { type: "string", description: "3D object description" },
          model: { type: "string", description: "3D model id from the catalogue" },
          image: { type: "string", description: "Public HTTPS reference image URL" },
          resolution: { type: "string", description: "low, medium, or high for Trellis 2" },
          seed: { type: "integer", description: "Seed for a repeatable generation" },
        },
        required: ["prompt"],
      },
    },
  },
};

/** The OpenAI tool definitions sent to the model. */
export const LLM_TOOLS: LlmToolDefinition[] = Object.values(
  TOOL_DEFINITIONS,
).map(({ function: fn }) => ({ type: "function", function: fn }));

/**
 * Runs one tool call on behalf of the model.
 *
 * Never throws: failures come back as `isError` results so the model can
 * recover instead of losing the turn.
 */
export async function executeTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const binding = ctx.mcpTools?.get(name);
  if (binding) {
    if (binding.mutating && ctx.mode === "plan") {
      return {
        output: "Plan mode: mutating tools are disabled.",
        isError: true,
      };
    }
    if (binding.mutating) {
      const approved = await ctx.approve({
        name,
        kind: binding.kind,
        title: binding.title(input),
        rawInput: input,
      });
      if (!approved)
        return { output: "The user rejected this operation.", isError: true };
    }
    try {
      return await binding.call(input);
    } catch (error) {
      return {
        output: error instanceof Error ? error.message : String(error),
        isError: true,
      };
    }
  }

  const definition = TOOL_DEFINITIONS[name as ToolName];
  if (!definition) return { output: `Unknown tool: ${name}`, isError: true };

  if (definition.mutating && ctx.mode === "plan") {
    return { output: "Plan mode: mutating tools are disabled.", isError: true };
  }

  if (definition.mutating) {
    const approved = await ctx.approve({
      name,
      kind: definition.kind,
      title: definition.title(input),
      rawInput: input,
    });
    if (!approved)
      return { output: "The user rejected this operation.", isError: true };
  }

  try {
    switch (name as ToolName) {
      case "read_file":
        return await readFileTool(input, ctx);
      case "write_file":
        return await writeFileTool(input, ctx);
      case "edit_file":
        return await editFileTool(input, ctx);
      case "list_dir":
        return await listDirTool(input, ctx);
      case "glob":
        return await globTool(input, ctx);
      case "grep":
        return await grepTool(input, ctx);
      case "list_skills":
        return listSkillsTool(ctx);
      case "read_skill":
        return await readSkillTool(input, ctx);
      case "ask_user":
        return await askUserTool(input, ctx);
      case "bash":
        return await bashTool(input, ctx);
      case "generate_image":
        return await generateImageTool(input, ctx);
      case "edit_image":
        return await editImageTool(input, ctx);
      case "list_media_models":
        return await listMediaModelsTool(input, ctx);
      case "generate_video":
        return await generateVideoTool(input, ctx);
      case "generate_audio":
        return await generateAudioTool(input, ctx);
      case "generate_3d":
        return await generate3dTool(input, ctx);
      case "transcribe_audio":
        return await transcribeAudioTool(input, ctx);
      case "create_embeddings":
        return await embeddingsTool(input, ctx);
      case "upload_media":
        return await uploadMediaTool(input, ctx);
      case "deploy_site":
        return await deploySiteTool(input, ctx);
      case "list_sites":
        return await listSitesTool(input, ctx);
      case "delete_site":
        return await deleteSiteTool(input, ctx);
      case "create_sandbox":
        return await createSandboxTool(input, ctx);
      case "list_sandboxes":
        return await listSandboxesTool(input, ctx);
      case "sandbox_logs":
        return await sandboxLogsTool(input, ctx);
      case "sandbox_metrics":
        return await sandboxMetricsTool(input, ctx);
      case "pause_sandbox":
        return await pauseSandboxTool(input, ctx);
      case "set_sandbox_timeout":
        return await setSandboxTimeoutTool(input, ctx);
      case "delete_sandbox":
        return await deleteSandboxTool(input, ctx);
      default:
        return { output: `Unknown tool: ${name}`, isError: true };
    }
  } catch (error) {
    return {
      output: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */

function shortPath(path: unknown): string {
  return typeof path === "string" && path ? truncate(path, 60) : "<path>";
}

/**
 * Renders a tool argument for a title.
 *
 * Arguments arrive as `unknown` — the model decides what to send — so a
 * non-scalar falls back to `fallback` rather than printing
 * `[object Object]` into the client's tool-call list.
 */
function argText(value: unknown, fallback: string): string {
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : fallback;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function clip(value: string): string {
  return value.length <= MAX_OUTPUT_CHARS
    ? value
    : `${value.slice(0, MAX_OUTPUT_CHARS)}\n… output truncated (${value.length} characters total)`;
}

/* ------------------------------------------------------------------ *
 * Skills
 * ------------------------------------------------------------------ */

/**
 * Lists the skills the session discovered.
 *
 * The index in the system prompt is budgeted, so a long tail of skills is
 * only reachable from here; the model should never have to guess a name it
 * cannot see.
 */
function listSkillsTool(ctx: ToolContext): ToolExecutionResult {
  const skills = ctx.skills ?? [];
  if (skills.length === 0) {
    return { output: "No skills are installed for this session." };
  }

  const lines = skills.map(
    (skill) =>
      `${skill.name}\t${truncate(skill.description || `Skill ${skill.name}`, MAX_SKILL_LINE_CHARS)}`,
  );
  return { output: lines.join("\n") };
}

/**
 * Loads one skill's instructions.
 *
 * Skills are resolved against the discovered set rather than the filesystem,
 * so the tool cannot be pointed at an arbitrary path outside the workspace —
 * it reads exactly the files `discoverSkills` already vetted.
 */
async function readSkillTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const name = argText(input.name, "").trim();
  if (!name) return { output: "read_skill requires a `name`.", isError: true };

  const skills = ctx.skills ?? [];
  const skill = findSkill(skills, name);
  if (!skill) {
    const available = skills
      .slice(0, MAX_LISTED_SKILLS)
      .map((entry) => entry.name)
      .join(", ");
    return {
      output: skills.length
        ? `Unknown skill "${name}". Available: ${available}`
        : `Unknown skill "${name}". No skills are installed for this session.`,
      isError: true,
    };
  }

  try {
    return {
      output: await readSkillBody(skill),
      locations: [{ path: skill.path }],
    };
  } catch (error) {
    return {
      output: `Could not read skill "${skill.name}": ${
        /* v8 ignore next -- readSkillBody only rejects with an Error */
        error instanceof Error ? error.message : String(error)
      }`,
      isError: true,
    };
  }
}

/* ------------------------------------------------------------------ *
 * File tools
 * ------------------------------------------------------------------ */

async function readFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const path = await resolveInRoots(input.path, ctx);
  const line = typeof input.line === "number" ? input.line : undefined;
  const limit = typeof input.limit === "number" ? input.limit : undefined;

  // Prefer the client's filesystem so unsaved editor buffers are visible.
  let content: string;
  if (ctx.clientCapabilities?.fs?.readTextFile) {
    const response = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId: ctx.sessionId,
      path,
      ...(line !== undefined ? { line } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    content = response.content;
  } else {
    content = await readLocalFile(path);
    content = applyLineWindow(content, line, limit);
  }

  return {
    output: clip(content),
    locations: [{ path, ...(line !== undefined ? { line } : {}) }],
  };
}

async function readLocalFile(path: string): Promise<string> {
  try {
    const stats = await stat(path);
    if (stats.size > MAX_FILE_BYTES) {
      throw new ToolError(`${path} is too large to read (${stats.size} bytes)`);
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ToolError(`File not found: ${path}`);
    if (code === "EISDIR")
      throw new ToolError(`${path} is a directory, use list_dir instead`);
    throw error;
  }
}

function applyLineWindow(
  content: string,
  line?: number,
  limit?: number,
): string {
  if (line === undefined && limit === undefined) return content;
  const lines = content.split("\n");
  const start = Math.max(0, (line ?? 1) - 1);
  const end = limit === undefined ? lines.length : start + limit;
  return lines.slice(start, end).join("\n");
}

async function writeFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const path = await resolveInRoots(input.path, ctx);
  const content = typeof input.content === "string" ? input.content : null;
  if (content === null) throw new ToolError("A string `content` is required");

  const oldText = await readIfExists(path);

  if (ctx.clientCapabilities?.fs?.writeTextFile) {
    await ctx.client.request(methods.client.fs.writeTextFile, {
      sessionId: ctx.sessionId,
      path,
      content,
    });
  } else {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }

  return {
    output:
      oldText === null
        ? `Created ${path} (${content.length} bytes)`
        : `Updated ${path} (${content.length} bytes)`,
    locations: [{ path }],
    diff: { path, oldText, newText: content },
  };
}

async function editFileTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const path = await resolveInRoots(input.path, ctx);
  const oldText = typeof input.old_text === "string" ? input.old_text : null;
  const newText = typeof input.new_text === "string" ? input.new_text : null;
  const replaceAll = input.replace_all === true;

  if (oldText === null || newText === null) {
    throw new ToolError("`old_text` and `new_text` must both be strings");
  }
  if (oldText === "") throw new ToolError("`old_text` must not be empty");

  let current: string;
  if (ctx.clientCapabilities?.fs?.readTextFile) {
    const response = await ctx.client.request(methods.client.fs.readTextFile, {
      sessionId: ctx.sessionId,
      path,
    });
    current = response.content;
  } else {
    current = await readLocalFile(path);
  }
  const occurrences = current.split(oldText).length - 1;
  if (occurrences === 0)
    throw new ToolError(
      `\`${truncate(oldText, 80)}\` was not found in ${path}`,
    );
  if (occurrences > 1 && !replaceAll) {
    throw new ToolError(
      `\`${truncate(oldText, 80)}\` appears ${occurrences} times in ${path}; add more surrounding context or set replace_all`,
    );
  }

  // A replacement function, not a replacement string: the latter expands
  // `$&`, `$1`, `$'` and `$$`, so editing in a template literal or a shell
  // snippet would silently rewrite the text the model asked to insert.
  const updated = replaceAll
    ? current.split(oldText).join(newText)
    : current.replace(oldText, () => newText);

  if (ctx.clientCapabilities?.fs?.writeTextFile) {
    await ctx.client.request(methods.client.fs.writeTextFile, {
      sessionId: ctx.sessionId,
      path,
      content: updated,
    });
  } else {
    await writeFile(path, updated, "utf8");
  }

  return {
    output: `Replaced ${replaceAll ? occurrences : 1} occurrence(s) in ${path}`,
    locations: [{ path }],
    diff: { path, oldText: current, newText: updated },
  };
}

async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Search tools
 * ------------------------------------------------------------------ */

async function listDirTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const path =
    input.path === undefined
      ? resolve(ctx.cwd)
      : await resolveInRoots(input.path, ctx);

  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new ToolError(`Directory not found: ${path}`);
    if (code === "ENOTDIR") throw new ToolError(`${path} is not a directory`);
    throw error;
  }

  const lines = entries
    .sort(
      (a, b) =>
        Number(b.isDirectory()) - Number(a.isDirectory()) ||
        a.name.localeCompare(b.name),
    )
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));

  return {
    output: lines.length ? clip(lines.join("\n")) : "(empty directory)",
    locations: [{ path }],
  };
}

async function globTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const pattern = typeof input.pattern === "string" ? input.pattern.trim() : "";
  if (!pattern) throw new ToolError("A non-empty `pattern` is required");

  const root =
    input.path === undefined
      ? resolve(ctx.cwd)
      : await resolveInRoots(input.path, ctx);
  const matches: string[] = [];

  // `fs.promises.glob` walks the tree for us; `exclude` keeps vendored and
  // build directories out of the results.
  for await (const candidate of glob(pattern, {
    cwd: root,
    exclude: shouldSkipPath,
  })) {
    if (matches.length >= MAX_GLOB_RESULTS) break;
    matches.push(resolve(root, candidate));
  }

  return {
    output: matches.length
      ? clip(matches.join("\n"))
      : `No files matched \`${pattern}\``,
    locations: matches.slice(0, 20).map((path) => ({ path })),
  };
}

async function grepTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const pattern = typeof input.pattern === "string" ? input.pattern : "";
  if (!pattern) throw new ToolError("A non-empty `pattern` is required");

  let expression: RegExp;
  try {
    expression = new RegExp(pattern, "g");
  } catch (error) {
    throw new ToolError(
      `Invalid regular expression: ${(error as Error).message}`,
    );
  }

  const root =
    input.path === undefined
      ? resolve(ctx.cwd)
      : await resolveInRoots(input.path, ctx);
  const include =
    typeof input.include === "string" && input.include
      ? globToRegExp(input.include)
      : null;
  const limit =
    typeof input.limit === "number" && input.limit > 0
      ? Math.min(input.limit, 200)
      : MAX_MATCHES;

  const matches: string[] = [];
  const locations: ToolLocation[] = [];
  let truncated = false;

  outer: for await (const candidate of glob("**/*", {
    cwd: root,
    exclude: shouldSkipPath,
  })) {
    const path = resolve(root, candidate);
    if (include && !include.test(candidate)) continue;

    const content = await readTextIfSafe(path);
    if (content === null) continue;

    const lines = content.split("\n");
    // Iterating entries keeps `line` typed as a string, so no undefined
    // guard is needed the way an indexed read would require one.
    for (const [index, line] of lines.entries()) {
      expression.lastIndex = 0;
      if (!expression.test(line)) continue;

      matches.push(`${path}:${index + 1}: ${truncate(line.trim(), 200)}`);
      // One location per matching line, so the client can jump to each hit.
      if (locations.length < 20) locations.push({ path, line: index + 1 });
      if (matches.length >= limit) {
        truncated = true;
        break outer;
      }
    }
  }

  return {
    output: matches.length
      ? clip(matches.join("\n")) + (truncated ? "\n… match limit reached" : "")
      : `No matches for \`${pattern}\``,
    ...(locations.length ? { locations } : {}),
  };
}

async function readTextIfSafe(path: string): Promise<string | null> {
  try {
    const stats = await stat(path);
    if (!stats.isFile() || stats.size > MAX_FILE_BYTES) return null;

    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(Math.min(1024, stats.size));
      await handle.read(buffer, 0, buffer.length, 0);
      if (buffer.includes(0)) return null; // binary
    } finally {
      await handle.close();
    }

    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * `fs.promises.glob` exclude callback: keeps vendored, build, and VCS
 * directories out of both `glob` and `grep` results.
 */
function shouldSkipPath(fileName: string): boolean {
  return fileName
    .split(/[\\/]/)
    .some((segment) => SKIP_DIRECTORIES.has(segment));
}

/** Translates a glob pattern into an anchored regular expression. */
export function globToRegExp(pattern: string): RegExp {
  let source = "";
  let index = 0;

  while (index < pattern.length) {
    const char = pattern[index] as string;

    if (char === "*") {
      if (pattern[index + 1] === "*") {
        // `**/` matches zero or more directories; bare `**` matches anything.
        if (pattern[index + 2] === "/") {
          source += "(?:[^/]+/)*";
          index += 3;
        } else {
          source += ".*";
          index += 2;
        }
        continue;
      }
      source += "[^/]*";
      index += 1;
      continue;
    }

    if (char === "?") {
      source += "[^/]";
      index += 1;
      continue;
    }

    if (char === "{") {
      const end = pattern.indexOf("}", index);
      if (end !== -1) {
        const alternatives = pattern.slice(index + 1, end).split(",");
        source += `(?:${alternatives.map((alt) => alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
        index = end + 1;
        continue;
      }
    }

    source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }

  return new RegExp(`^${source}$`);
}

/* ------------------------------------------------------------------ *
 * Shell
 * ------------------------------------------------------------------ */

const BASH_TIMEOUT_MS = 120_000;

/**
 * Asks the user through ACP elicitation.
 *
 * Form mode is the default. URL mode is an out-of-band hand-off: the client
 * shows the target and asks for consent, and the agent never sees credentials
 * or page content. ACP lets the agent decide when a URL elicitation is done;
 * this agent marks it complete once the client has accepted the hand-off,
 * because it cannot observe the external flow.
 */
async function askUserTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message) throw new ToolError("A non-empty `message` is required");

  const capabilities = ctx.clientCapabilities?.elicitation;
  const url = input.url === undefined ? undefined : urlFrom(input.url);

  if (url !== undefined) {
    if (!capabilities?.url) {
      throw new ToolError(
        "This client does not support URL elicitation; ask the user in plain text instead.",
      );
    }

    const elicitationId = `elicit_${randomBytes(8).toString("hex")}`;
    const request: CreateElicitationRequest = {
      sessionId: ctx.sessionId,
      mode: "url",
      elicitationId,
      url,
      message,
    };
    const response = await ctx.client.request(methods.client.elicitation.create, request, {
      cancellationSignal: ctx.signal,
    });

    if (response.action === "decline") return { output: "The user declined to open the URL." };
    if (response.action === "cancel") return { output: "The user cancelled the request." };
    if (response.action !== "accept") {
      return { output: `Unsupported elicitation action: ${response.action}`, isError: true };
    }

    try {
      await ctx.client.notify(methods.client.elicitation.complete, { elicitationId });
    } catch {
      // The consent already happened; a client that vanished cannot be told.
    }
    return { output: `The user consented to open ${url}.` };
  }

  if (!capabilities?.form) {
    throw new ToolError(
      "This client does not support form elicitation; ask the user in plain text instead.",
    );
  }

  const fields = elicitationFields(input.fields);
  const requestedSchema = {
    type: "object",
    properties: fields ?? {
      answer: { type: "string", title: "Answer" },
    },
    ...(fields ? {} : { required: ["answer"] }),
  } as ElicitationSchema;

  const response = await ctx.client.request(
    methods.client.elicitation.create,
    {
      sessionId: ctx.sessionId,
      mode: "form",
      message,
      requestedSchema,
    },
    { cancellationSignal: ctx.signal },
  );

  if (response.action === "decline") return { output: "The user declined to answer." };
  if (response.action === "cancel") return { output: "The user cancelled the question." };
  if (response.action !== "accept") {
    return { output: `Unsupported elicitation action: ${response.action}`, isError: true };
  }
  return {
    output: truncate(
      `The user submitted:\n${JSON.stringify(response.content ?? {}, null, 2)}`,
      MAX_OUTPUT_CHARS,
    ),
  };
}

/** Validates the flat, primitive-only property map ACP form mode accepts. */
function elicitationFields(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ToolError("`fields` must be an object mapping field names to JSON Schemas");
  }

  const primitiveTypes = new Set(["string", "number", "integer", "boolean", "array"]);
  const entries = Object.entries(value);
  for (const [name, schema] of entries) {
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
      throw new ToolError(`Field "${name}" must be a JSON Schema object`);
    }
    const type = (schema as { type?: unknown }).type;
    if (typeof type !== "string" || !primitiveTypes.has(type)) {
      throw new ToolError(
        `Field "${name}" must use a primitive JSON Schema type (string, number, integer, boolean, array)`,
      );
    }
  }
  return entries.length > 0 ? (value as Record<string, unknown>) : undefined;
}

/** Accepts only absolute HTTP(S) URLs; other schemes are not a user consent flow. */
function urlFrom(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolError("`url` must be a non-empty HTTP(S) URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ToolError("`url` must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError("`url` must use http or https");
  }
  return parsed.toString();
}

async function bashTool(
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolExecutionResult> {
  const command = typeof input.command === "string" ? input.command.trim() : "";
  if (!command) throw new ToolError("A non-empty `command` is required");
  const safeCommand = maskSecrets(command);

  process.stderr.write(
    `Pollinations: bash session=${ctx.sessionId} command=${truncate(safeCommand, 120)}\n`,
  );

  const run = ctx.clientCapabilities?.terminal
    ? runViaClientTerminal
    : runLocally;

  const result = await run(command, ctx);

  const status =
    result.exitCode === 0
      ? "succeeded"
      : `failed with exit code ${result.exitCode}`;
  return {
    output: clip(`$ ${safeCommand}\n${result.output}\n[command ${status}]`.trim()),
    isError: result.exitCode !== 0,
    ...(result.terminalId ? { terminalId: result.terminalId } : {}),
  };
}

type CommandResult = {
  output: string;
  exitCode: number | null;
  terminalId?: string;
};

/** Executes through the client's `terminal/*` methods, when advertised. */
async function runViaClientTerminal(
  command: string,
  ctx: ToolContext,
): Promise<CommandResult> {
  const handle = await ctx.client.createTerminal({
    sessionId: ctx.sessionId,
    command: "/bin/sh",
    args: ["-c", command],
    cwd: ctx.cwd,
  });

  try {
    /* v8 ignore start -- the whole handler runs only when the 120s ceiling
       elapses, which no test waits out */
    const killTimer = setTimeout(() => {
      void handle.kill().catch(() => undefined);
    }, BASH_TIMEOUT_MS);
    /* v8 ignore stop */

    try {
      const exit = await handle.waitForExit();
      const output = await handle.currentOutput();
      // Mask any secrets that may have appeared in the command output
      const maskedOutput = maskSecrets(output.output);
      return {
        output: maskedOutput,
        exitCode: exit.exitCode ?? null,
        terminalId: handle.id,
      };
    } finally {
      clearTimeout(killTimer);
    }
  } finally {
    await handle.release().catch(() => undefined);
  }
}

/** Fallback for clients without the `terminal` capability. */
function runLocally(command: string, ctx: ToolContext): Promise<CommandResult> {
  return new Promise((resolvePromise) => {
    // Do not hand the Pollinations secret (or any other credential) to the
    // child: a prompt-injected command must not be able to exfiltrate it.
    const env = { ...process.env };
    delete env.POLLINATIONS_API_KEY;
    const child = spawn("/bin/sh", ["-c", command], {
      cwd: ctx.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, because the shell is only a wrapper: dash —
      // the `/bin/sh` of Debian and Ubuntu, and so of the CI runners — forks
      // the last command instead of exec'ing it, so a signal aimed at the
      // shell would leave the real work running behind a dead wrapper.
      detached: true,
    });

    let output = "";
    const collect = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > MAX_OUTPUT_CHARS * 2)
        output = output.slice(-MAX_OUTPUT_CHARS);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    const killTree = (): void => {
      // `pid` stays undefined only when the spawn itself failed, which the
      // `error` handler below settles before anything else can signal —
      // unless a session abort lands in that same tick.
      /* v8 ignore next */
      if (child.pid === undefined) return;
      try {
        // A negative pid signals the whole group the child leads, shell and
        // command alike.
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone: nothing left to signal.
      }
    };

    /* v8 ignore start -- the same 120s ceiling: this kill runs only if a
       command outlives it, and no test waits that long */
    const timer = setTimeout(killTree, BASH_TIMEOUT_MS);
    /* v8 ignore stop */
    const onAbort = () => killTree();
    ctx.signal.addEventListener("abort", onAbort, { once: true });

    child.on("exit", () => {
      // The shell is gone, but a backgrounded descendant still holds the
      // output pipes, and `close` — which is what settles this promise —
      // waits for every stream to end. Reaping the group here is what stops
      // such a process from pinning the tool call until it exits alone.
      killTree();
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      // Mask any secrets that may have appeared in the command output
      const maskedOutput = maskSecrets(output);
      resolvePromise({ output: maskedOutput, exitCode: code });
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
      resolvePromise({ output: `${output}${error.message}`, exitCode: null });
    });
  });
}
