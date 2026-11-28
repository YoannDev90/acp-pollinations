# Feature roadmap

## Priority candidates

### Pollinations Pay onboarding

`polli auth login` is the current path to a user key. A native device flow would
remove that dependency and fit an editor-launched agent better:

- Request a device code from `/api/device/code`, show
  `verification_uri_complete` and `user_code`, then poll `/api/device/token`.
- Send an optional App Key (`pk_...`) as `client_id` to attribute traffic and
  support developer earnings.
- Request only the scopes the agent needs (`profile` and `usage`); generation
  needs no scope. Keep `keys` and `machines` out of the default consent.
- Store the returned `sk_...` in the existing protected credential store, show
  its budget and expiry with `/status`, and start a fresh flow after a `401`.
- Read `/api/device/userinfo` for the account name and `/account/balance` for
  the remaining budget.

### Account-aware cost controls

- Add `/usage` for `/account/usage`, `/account/key/usage`, and `/account/balance`.
- Warn through `notice` before the key budget or balance is exhausted; explain
  `402` responses with the exact Pollinations error code.
- Add caller-selected model fallback chains (up to four compatible models) to
  survive an unhealthy upstream without changing the ACP model picker.
- Use `cache_control` on the stable system prompt and tool prefix for Gemini,
  Claude, and Nova models, where the catalogue advertises cache support.
- Filter or label models through `/models/status` and `reliability` so the
  picker does not present a model that is currently failing.

### Pollinations-native tools

The agent currently edits code; Pollinations can also produce the assets a
project needs:

- `generate_image`, `generate_video`, `generate_audio`, `generate_3d`,
  `transcribe_audio`, and `embed` tools backed by the matching endpoints.
- `upload_media` through `POST https://media.pollinations.ai/upload`, returning
  a public URL the model can put in HTML, Markdown, or a diff.
- Async media jobs (`Prefer: respond-async`, `/v1/jobs/{id}`) so long video
  work reports progress through `tool_call_update` instead of blocking a turn.
- A `deploy_site` tool for static previews at `<name>.pollinations.app`, gated
  by the `machines` permission and an explicit user confirmation.

### Catalogue compatibility

Pollinations moved model IDs to `publisher/model` and keeps aliases for old
names. Restoring a saved model should match canonical IDs and aliases, and the
picker should show `publisher` rather than assuming the old `brand` field.
Community and agent entries need the same treatment.

### Hosted MCP presets

Adding a hosted Pollinations MCP server currently means hand-writing its URL
and bearer key. A `/mcp` command could install named presets from
`GET https://gen.pollinations.ai/mcp` (Pollinations, Exa, FFmpeg, Packages,
Research, Computer, Machines) and inject the current key without exposing it in
the transcript. Machines would need an explicit permission prompt.

### Input and backend modernization

- Read `resource` and `resource_link` prompt blocks as PDFs or text instead of
  flattening every resource to a text placeholder.
- Accept video prompt blocks for models that advertise video input.
- Evaluate the stateless Responses API for semantic reasoning, token usage, and
  function-tool events that map more directly to ACP updates than Chat SSE.

### Multimodal prompt follow-ups

Inline image and audio prompt blocks are supported, including persistence and
compaction stripping. Remaining work:

- Reject oversized attachments before they reach the provider.
- Detect models that do not accept a given modality and explain the mismatch.
- Support remote image URLs only when explicitly allowed by the client or
  configuration; today only inline `data` is forwarded.
- Add focused tests for model capability mismatches.

### Git integration

Expose safe, read-oriented Git capabilities before adding mutating operations.

- Add tools or commands for status, diff, log, branch, and changed files.
- Keep all repository paths confined to the session workspace roots.
- Return structured output where possible, with bounded output sizes.
- Detect repositories and report a useful error outside a Git worktree.
- Add permission checks for mutating operations such as commit, checkout,
  reset, and push.
- Consider a dedicated Git tool instead of making every Git operation go
  through the generic shell tool.

## Agent safety and reliability

- Add command allowlists and CPU/memory limits for shell execution. Timeouts
  and output caps already exist.
- Add configurable model fallback when a provider or model is unavailable.
- Add per-session token, request, time, and cost budgets.
- Add health reporting for Pollinations and connected MCP servers.
- Add session snapshots with restore points before risky operations.
- Add secret masking in prompts, shell output, diagnostics, and persisted
  transcripts.

## MCP and skills

- Add `/mcp`, `/mcp-add`, and `/mcp-remove` commands. Server definitions are
  already persisted in the settings file.
- Reconnect failed MCP servers and expose their health state.
- Support enabling and disabling skills per session.
- Detect skill changes without restarting the agent.
- Validate skill metadata and report duplicate or conflicting skills.
- Expose which skills were loaded or invoked during a turn.
- Add project profiles for repository-specific rules, commands, models, and
  skills.

## Session and client experience

- Add session search, tags, favorites, rename, and export/import.
- Add `/retry`, `/undo`, `/rename`, `/export`, and `/health` commands.
- Add configurable session retention and cleanup.
- Add interoperability tests against real ACP clients; the TCK already runs in
  CI.
- Add a diagnostic command or report showing effective configuration, client
  capabilities, model, MCP servers, and active skills.

## Observability

- Track tool duration, retry counts, model latency, and error categories.
- Add configurable log levels.
- Provide per-session and per-model usage summaries.
- Optionally export telemetry through JSON or OpenTelemetry.

## Editing and validation

- Add structured editing with unified patch application, before/after
  previews, and per-file rollback.
- Add an automatic validation loop that runs tests, lint, and build after
  changes, then feeds failures back to the model.
- Add a code review mode that emits structured ACP comments for a diff.

## Context and model efficiency

- Add semantic or symbol-based workspace indexing to avoid rereading files.
- Cache files, Git results, and analyses already loaded during a session.
- Route simple tasks to a fast model and complex reasoning or edits to a more
  capable model.
- Add automated evaluations with reproducible scenarios measuring quality,
  cost, latency, and success rate.

## Repository workflows

- Add monorepo detection with package-aware commands and per-project limits.
- Support selecting or creating an isolated Git worktree per session.
- Add a degraded offline mode for navigation, Git, and other local operations
  without a remote model.

## Extensibility

- Add an extension API for third-party tools, commands, and model providers.

## Remote and multimodal expansion

- Support additional multimodal content types when ACP and Pollinations
  capabilities permit them.
- Consider a secure remote transport with authentication and workspace
  isolation.
- Add project hooks before and after prompts or tool calls.
