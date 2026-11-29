# ACP v1 coverage

Status of this agent against the [Agent Client Protocol v1](https://agentclientprotocol.com/protocol/v1/overview.md).

Legend: ✅ implemented, ❌ not implemented (optional in most cases).

## Core lifecycle

| Feature | Status | Notes |
|---|---|---|
| `initialize` / version negotiation | ✅ | `PROTOCOL_VERSION`, capability exchange |
| `authenticate` | ✅ | reloads the key from the machine; no secret crosses ACP |
| `logout` | ✅ | blocks new sessions until `authenticate` |
| Terminal auth method | ✅ | native device login, offered only to clients advertising `auth.terminal` |
| `session/new` | ✅ | `cwd`, `additionalDirectories`, `mcpServers` |
| `session/load` | ✅ | restores history and replays messages, thoughts, tool calls, plans, and compaction events |
| `session/resume` | ✅ | restores context without replay |
| `session/list` | ✅ | paged, filterable by `cwd` |
| `session/delete` | ✅ | aborts the turn and removes the file |
| `session/close` | ✅ | cancels work and frees resources |
| `session/prompt` | ✅ | tool loop, `maxTurnRequests` ceiling |
| Prompt content blocks | ✅ | text, inline image, WAV/MP3 audio |
| `session/cancel` | ✅ | aborts in-flight work |

## Configuration and modes

| Feature | Status | Notes |
|---|---|---|
| `session/set_mode` | ✅ | Build / Plan / Ask; Plan disables mutations |
| `session/set_config_option` | ✅ | model, reasoning, auto-compaction |
| Model picker (`configOptions`) | ✅ | grouped by origin and billing tier; canonical ids and aliases |
| Reasoning selector | ✅ | `thought_level` category |
| Auto-compaction toggle | ✅ | `boolean`; only when the client advertises support |
| `config_option_update` notification | ✅ | sent on every change |
| `available_commands_update` | ✅ | advertises `/help` |
| `session_info_update` | ✅ | auto title from first prompt |

## Session updates (`session/update`)

| `sessionUpdate` value | Status | Notes |
|---|---|---|
| `user_message_chunk` | ✅ | |
| `agent_message_chunk` | ✅ | |
| `agent_thought_chunk` | ✅ | |
| `tool_call` | ✅ | with `name`, `kind`, `rawInput` |
| `tool_call_update` | ✅ | with diff / terminal content |
| `plan` | ✅ | single entry per turn |
| `available_commands_update` | ✅ | |
| `current_mode_update` | ✅ | |
| `config_option_update` | ✅ | |
| `session_info_update` | ✅ | |
| `usage_update` | ✅ | `used` / `size` / `cost` (USD) |
| `notice` | ✅ | errors and compaction failures |
| `compaction_update` / `compaction_summary_chunk` | ✅ | when client advertises support |

## Tools

| Tool | Status | Kind | Mutating |
|---|---|---|---|
| `read_file` | ✅ | read | no |
| `write_file` | ✅ | edit | yes |
| `edit_file` | ✅ | edit | yes |
| `list_dir` | ✅ | read | no |
| `glob` | ✅ | search | no |
| `grep` | ✅ | search | no |
| `list_skills` | ✅ | read | no |
| `read_skill` | ✅ | read | no |
| `ask_user` | ✅ | other | no |
| `bash` | ✅ | execute | yes |
| `generate_image` | ✅ | other | yes |
| `edit_image` | ✅ | other | yes |
| `list_media_models` | ✅ | read | no |
| `generate_video` | ✅ | other | yes |
| `generate_audio` | ✅ | other | yes |
| `generate_3d` | ✅ | other | yes |
| `transcribe_audio` | ✅ | other | yes |
| `create_embeddings` | ✅ | other | yes |
| `upload_media` | ✅ | other | yes |
| `deploy_site` | ✅ | other | yes |
| `list_sites` | ✅ | read | no |
| `delete_site` | ✅ | other | yes |
| `create_sandbox` | ✅ | other | yes |
| `list_sandboxes` | ✅ | read | no |
| `sandbox_logs` | ✅ | read | no |
| `sandbox_metrics` | ✅ | read | no |
| `pause_sandbox` | ✅ | other | yes |
| `set_sandbox_timeout` | ✅ | other | yes |
| `delete_sandbox` | ✅ | other | yes |

File and shell tools are confined to the session workspace root set (symlinks resolved).

## Client capabilities used

| Capability | Status | Notes |
|---|---|---|
| `fs.readTextFile` / `writeTextFile` | ✅ | falls back to local disk |
| `terminal/*` | ✅ | falls back to local spawn |
| `session.compaction` | ✅ | gates compaction lifecycle updates |
| `session.configOptions.boolean` | ✅ | gates the auto-compaction toggle |
| `session.notices` | ✅ | gates notice updates |
| `auth.terminal` | ✅ | gates the terminal authentication method |
| `elicitation.form` / `elicitation.url` | ✅ | `ask_user`; no mode downgrade |

## Permissions

| Feature | Status | Notes |
|---|---|---|
| `session/request_permission` | ✅ | |
| `allow_once` / `allow_always` / `reject_once` / `reject_always` | ✅ | remembered per session |
| `ask` / `allow` permission modes | ✅ | via `ACP_PERMISSION_MODE` |

## MCP

| Transport | Status | Notes |
|---|---|---|
| stdio | ✅ | tools exposed to the model |
| HTTP | ✅ | JSON-RPC over HTTP |
| SSE | ✅ | `mcpCapabilities.sse = true` |

## Other features

| Feature | Status | Notes |
|---|---|---|
| Context compaction | ✅ | threshold from provider usage report |
| Session persistence | ✅ | atomic writes, validated on read |
| Session listing / deletion | ✅ | |
| Context usage + cost reporting | ✅ | `usage_update` |
| Account balance and usage | ✅ | `/usage` reads `/account/balance`, `/account/usage`, `/account/key/usage`, and `/account/usage/daily` |
| Quests and rewards | ✅ | `/quests` reads `/account/quests` and `/account/quests/rewards` |
| Media model catalogues | ✅ | `/models` and `list_media_models` read `/image/models`, `/video/models`, `/audio/models`, `/3d/models`, and `/embeddings/models` |
| Model health | ✅ | `/model-status` reads `/models/status` over a 1–10080 minute window |
| Sandbox lifecycle | ✅ | `sandbox_logs`, `sandbox_metrics`, `pause_sandbox`, and `set_sandbox_timeout` alongside create/list/delete |
| Request pacing | ✅ | `POLLINATIONS_REQUEST_INTERVAL_MS` spaces chat, media, hosting, and sandbox requests; `/limits` reports it |
| Native BYOP device login | ✅ | `--login`; app-key attribution, atomic `0600` credentials |
| Model fallback chains | ✅ | up to four compatible models per request |
| Prompt caching | ✅ | `cache_control` on the stable system prefix when supported |
| `402` budget errors | ✅ | Pollinations error code plus actionable guidance |
| Slash commands | ✅ | `/help`, `/usage`, `/limits`, `/quests`, `/connections`, and the rest handled locally and advertised |
| Elicitation | ✅ | `ask_user` tool; form and URL modes |
| Authentication methods | ✅ | `pollinations-api-key`, plus terminal login on request; key stays local |
| Additional workspace roots | ✅ | `sessionCapabilities.additionalDirectories` advertised |
| `session/close` / `session/resume` | ✅ | |

Last updated against the ACP v1 documentation exported in `docs/acp-v1/`.