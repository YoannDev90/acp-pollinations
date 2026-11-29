# Feature roadmap

## Delivered

### Pollinations Pay onboarding

- Native `--login` device flow against `/api/device/code` and
  `/api/device/token`, with `verification_uri_complete` and `user_code` shown
  in the terminal.
- Publishable App Key (`pk_...`) sent as `client_id` for attribution, with
  `POLLINATIONS_APP_KEY=none` to opt out.
- Default scopes are `profile` and `usage`; `keys` and `machines` stay out of
  the consent request.
- The returned `sk_...` is stored atomically in `credentials.json` with mode
  `0600` and never crosses ACP.

### Account-aware cost controls

- `/usage` covers `/account/balance`, `/account/usage`, and
  `/account/key/usage`, including the key's own budget.
- `402` responses name `INSUFFICIENT_BALANCE`, `KEY_BUDGET_EXHAUSTED`, or
  `QUEST_POLLEN_ONLY` and suggest a remedy.
- Caller-selected fallback chains send the primary plus up to three compatible
  models without changing the ACP picker.
- Ephemeral `cache_control` on the stable system prompt for supported Claude,
  Gemini Flash-Lite, and Nova models, with a retry when a provider refuses it.
- Saved model ids resolve canonical names and catalogue aliases; the picker
  shows the publisher when the catalogue provides one.

### Pollinations-native media and hosting

- `generate_image`, `edit_image`, `generate_video`, `generate_audio`,
  `generate_3d`, `transcribe_audio`, `create_embeddings`, and `upload_media`.
- Async media jobs (`Prefer: respond-async`, `/v1/jobs/{id}`) with bounded
  polling for long video work.
- `deploy_site` plus site listing and deletion, gated by `machines`.
- Sandbox create/list/delete, then logs, metrics, pause, and lease extension.
- `/models` media catalogues and `list_media_models`; `/model-status` reads the
  public model-health feed.

## Priority candidates

### Media production follow-ups

- Speech generation, timestamps for captions, voice changing, voice isolation,
  and stem separation.
- An OpenAI-compatible `/v1/images/generations` adapter if interop needs it;
  the native `/image/{prompt}` tool already covers generation.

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
