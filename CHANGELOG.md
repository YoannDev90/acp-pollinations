# Changelog

Notable changes to this project, newest first.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
how versions are chosen and releases are cut is in
[CONTRIBUTING.md](CONTRIBUTING.md#versioning-and-releases). Feature-by-feature
protocol status lives in [COVERAGE.md](COVERAGE.md) rather than here.

## [2.0.3]

## [2.0.1]

### Added

- placeholder for 2.0.1 release

## [2.0.2]

### Added

- placeholder for 2.0.2 release

## [Unreleased]

Nothing has been published to npm yet, so every entry below ships for the
first time in 1.0.0.

### Added

- **Native Pollinations Pay / BYOP login** — `--login` runs the device
  authorization flow directly, credits traffic through a publishable app key,
  requests only `profile` and `usage`, and stores the returned user key
  atomically with mode `0600`. The external `polli` CLI is no longer needed.
- **Account-aware usage** — `/usage` reports the key balance, account-wide
  balance, and `/account/usage` with a `/account/key/usage` fallback. `401`,
  `403`, `402`, and network failures become readable guidance instead of
  opaque errors.
- **Model resilience** — configurable fallback chains (primary plus up to three
  aliases or model ids), canonical id resolution for saved sessions, and
  ephemeral prompt caching on Claude, Gemini Flash-Lite, and Nova models with a
  one-shot retry when a provider rejects the marker.
- **ACP v1 agent over stdio** — `initialize`, the full session lifecycle,
  streamed prompt turns, tool calls with permission requests, session modes,
  `configOptions` pickers, `usage_update`, compaction reporting, and the
  client-side filesystem and terminal handlers. The itemised list is in
  [COVERAGE.md](COVERAGE.md).
- **Model picker** built from the live `/v1/models` catalogue and grouped by
  origin and price tier, with an offline fallback when the catalogue cannot be
  read.
- **Tools** to read and edit files, glob and grep the workspace, and run shell
  commands — every path confined to the session's workspace roots.
- **Agent Skills**: `~/.agents/skills`, `~/.claude/skills`, and the workspace
  equivalents are scanned at session start, summarised into the system prompt,
  and readable through `list_skills` / `read_skill`. Every installed skill is
  also advertised as an ACP slash command, so `/skill-name` runs it with its
  body in front of the request.
- **MCP servers** over stdio, HTTP, and SSE, their tools merged into the
  picker and the permission flow.
- **Full session replay** — each record keeps the replayable ACP transcript
  beside the model context, so `session/load` restores messages, thoughts,
  tool calls, plans, and compaction events in their original order, including
  multimodal prompts and sessions that are still live. Records from older
  versions fall back to reconstructing what their history still carries.
- **Session persistence** under `$POLLINATIONS_HOME/sessions`, reloadable
  across restarts through `session/load` and `session/list`.
- **Graceful shutdown**: SIGINT and SIGTERM abort in-flight turns, close MCP
  children, and write every transcript back before the process leaves.
- **Retries with exponential backoff** on the chat stream and on the model
  catalogue, honouring `Retry-After`, each attempt with its own timeout.
- **Diagnostics** mirrored to `$POLLINATIONS_HOME/logs` and rotated at 2 MiB
  with three kept generations.
- **Library entry point**: `createPollinationsAgent`, `resolveConfig`, the LLM
  client, the catalogue helpers, and the tool definitions are importable from
  `acp-pollinations`.
- **CI on Node 22 and 24**: typecheck, type-aware lint, tests with coverage
  thresholds, `npm audit --audit-level=high`, and a separate acp-tck
  conformance job.
- **Publish workflow** on a `v*` tag: refuses to start unless the tag,
  `package.json`, `AGENT_VERSION`, and the changelog section agree, then runs
  the checks and publishes with npm provenance.

### Fixed

- The local `bash` tool no longer waits on a process the command left
  behind. The command now runs in its own process group — dash, the
  `/bin/sh` of Debian, Ubuntu, and the CI runners, forks its last command
  instead of exec'ing it — so a session abort kills the shell and the work
  together, and a backgrounded descendant holding the output pipes cannot
  pin the tool call open until it exits alone.

### Security

- Base URL normalisation no longer uses the trailing-slash regex
  `/\/+$/`: the value comes from the environment or a config file, so an
  uncontrolled run of slashes could make the pattern backtrack quadratically.
  The three call sites now share `stripTrailingSlashes`, a linear scan, which
  clears the three open CodeQL `js/polynomial-redos` alerts.
- `minimatch` is pinned to `^11.0.1` through an npm `overrides` entry, moving
  every transitive copy (eslint, `@eslint/config-array`,
  `@typescript-eslint/typescript-estree`) past GHSA-g3hv-75wg-m249
  (globparts amplification). No patched release exists in the ranges those
  packages declare; v11 keeps the `Minimatch` class, `.match()`, and the
  options shape they use, so behaviour is unchanged.
- Workspace confinement checks every path lexically and again after `realpath`
  so a symlink cannot escape the session roots; client-supplied session ids
  are validated before they reach a filename; mutating tools require a client
  permission grant unless the operator set `ACP_PERMISSION_MODE=allow`. The
  trust model is documented in [SECURITY.md](SECURITY.md).
