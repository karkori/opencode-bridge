# opencode-bridge

Official **Google Antigravity** plugin that connects Antigravity to your local **OpenCode 2.x** daemon via a lightweight **MCP v2** (`stdio`) server, the `/opencode` skill, and an interactive **Antigravity MCP App** panel.

Delegate coding tasks, code reviews, second opinions, and multi-turn engineering sessions to any model or provider configured in OpenCode — with explicit `session_id` continuity, persistent default model/effort controls, non-mutating AI context handoffs, and zero binary patching.

---

## Highlights

- **Zero-Config Discovery (Windows, macOS & Linux):** automatically detects your running OpenCode 2.x daemon through OpenCode's `service.json` state file (`$XDG_STATE_HOME/opencode/service.json`, fallback `~/.local/state/opencode/service.json`, or the platform-native OpenCode service location on Windows) with HTTP Basic auth, `/api/info` health probing, loopback normalization (`0.0.0.0` → `127.0.0.1`), and automatic rediscovery if the daemon restarts.
- **Explicit Multi-Turn Continuity (`ses_...`):** every prompt targets an explicit `session_id`, eliminating `--continue` / `-c` race conditions across parallel conversations.
- **Interactive Antigravity UI Panel (MCP App):** opens directly in Antigravity's side pane (`Plugins > OpenCode` / `+`) and full-page sidebar (`OpenCode`) with:
  - Unified navigation: the clickable **OpenCode** brand returns home, the compact 1-line topbar hosts `+ New`, `⚙` Settings, and Refresh, and the Chat, Settings, and New Session views expose an explicit **← Back** header.
  - Simplified 2-line session list with **Needs attention / Running / Today / Earlier** sections, workspace grouping, a `Filters ▾` popover (workspace/status/text with active-count badge), `cursor` pagination, and per-row `⋯` quick actions.
  - **Chat-first session view** with sticky header + `⋯` overflow menu, **compact collapsible timeline** (reasoning thoughts, tool calls, shell output, compaction), safe Markdown rendering, non-destructive keyed polling, auto-scroll, and sticky bottom composer (`Enter` sends, `Shift+Enter` newline, `Queue` + `Stop` while running, pending permissions bar, collapsible subagents & diffs).
  - **Export session to Markdown** (sheet preview, **Copy**, **Save `.md`** to `<cwd>/.opencode/exports/`) from the chat `⋯` menu.
  - **Settings & Defaults:** consolidated Bridge Defaults (model/effort, agent, permission mode), prompt presets, Usage & Activity, and a collapsed-by-default **Models (N)** catalog; defaults persist asynchronously to `preferences.json` with OS-native paths (`%LOCALAPPDATA%\opencode-bridge` on Windows, `~/Library/Application Support/opencode-bridge` on macOS, `$XDG_STATE_HOME/opencode-bridge` on Linux) or a shared path via `OPENCODE_BRIDGE_DATA_DIR`.
  - Reusable **Model & Agent Picker** popovers with search, provider grouping, and an effort segmented selector.
  - **Non-Mutating AI Context Handoff (`Send summary to chat`):** uses OpenCode's out-of-band `session.generate` API (with optional `focus` prompt) to distill a full OpenCode session into a concise orchestration brief for Antigravity without running `/compact` or altering OpenCode history.
  - **Composer-first `+ New` workflow** with workspace/model/permission chips, preset suggestions, and optimistic transition into the chat view.
- **Durable, OS-native Bridge Defaults:** atomically written `preferences.json` (`fsync` + rename retries for Windows AV/indexer locks, `schema_version`, `0600`/`0700` permissions), with standalone runs using `%LOCALAPPDATA%\opencode-bridge` on Windows, `~/Library/Application Support/opencode-bridge` on macOS, or `$XDG_STATE_HOME/opencode-bridge` on Linux, plus non-destructive read-only migration from the pre-v0.5 state directory.
- **Headless Safety & Guardrails:** deterministic `PermissionRuleset` (`safe`, `readonly`, `auto`), instant resolution of runtime `permission.asked` / `form.created` events (never hangs headless runs), a unified secret registry (explicit secrets, URL userinfo, auth headers, `sk-`/`ghp_`/`AKIA`/JWT/PEM patterns), Windows destructive-command and sensitive-file-read blocking, `realpath`-based `OPENCODE_ALLOWED_ROOTS` containment, loopback-only discovery unless `OPENCODE_ALLOW_REMOTE=true` + HTTPS, and wildcard model allowlists/blocklists revalidated whenever `preferences.json` loads.
- **Long-Task Resilience:** SSE event streaming (`session.idle`, `session.execution.*`, `permission.asked`) with periodic MCP progress keepalives and polling fallback. Exceeding `timeout_ms` (max `540000` ms) returns `status: "running"` without aborting OpenCode.
- **Compact Single-File Packaging:** `esbuild` produces a self-contained `dist/plugin/` bundle (~2.4 MB total: `server.mjs` + `panel.html` + manifest/skill, **zero `node_modules`**).

---

## Architecture

```text
Google Antigravity (Chat, Side Pane & Sidebar)
  ├── Skill: /opencode (plugin/skills/opencode/SKILL.md)
  ├── Interactive UI Panel: ui://opencode-bridge/panel.html (@modelcontextprotocol/ext-apps)
  └── MCP v2 Client (JSON-RPC over stdio)
        └── opencode-bridge (dist/plugin/dist/server.mjs)
              ├── Zero-Config Discovery (@opencode/client/service + service.json)
              ├── Persistent Bridge Defaults (${PLUGIN_DATA}/preferences.json)
              ├── Security & Headless Permission Guardrails (safe / readonly / auto)
              └── @opencode/client (HTTP + SSE)
                    └── Local OpenCode 2.x Background Service
```

---

## Quick Start

### Prerequisites

- **Node.js >= 20**
- **OpenCode 2.x** running locally (OpenCode Desktop or `opencode service start`)
- **Google Antigravity CLI** (`agy`)

### Install Globally (3 commands)

```bash
git clone https://github.com/karkori/opencode-bridge.git && cd opencode-bridge
npm ci && npm run build
agy plugin install ./dist/plugin
```

Verify the packaged plugin at any time:

```bash
npm run validate:plugin
```

---

## Using `opencode-bridge`

### 1. From Antigravity Chat (`/opencode` or natural language)

- `/opencode list available models for this workspace`
- `/opencode review src/opencode-client.ts in readonly mode`
- `Continue that OpenCode session and propose unit tests for the timeout edge cases`
- `Fork that OpenCode session to try an alternative approach`

When you do not specify a model in chat, `opencode_create_session` automatically applies your **pinned Bridge Default** (configured in the **OpenCode** panel) or falls back to OpenCode's native default.

### 2. From the Interactive **OpenCode** Panel

Open **OpenCode** from the side pane menu (`Plugins > OpenCode` / `+`) or the left sidebar. The panel is Chat-first with one unified navigation model:

- **Home / Sessions:** click the **OpenCode** brand at any time to return home. Sessions are grouped into **Needs attention / Running / Today / Earlier** sections, with a **Filters ▾** popover (workspace, status `All` / `Running` / `Idle` / `Failed`, and text search), `cursor` pagination (**Load more…**), and per-row `⋯` quick actions. Open a row to enter Chat, or use `+ New` to compose a new session.
- **Chat:** `← Back` returns to Sessions. The sticky header exposes the `⋯` overflow menu (Fork, Abort, Attach ID, AI Summary → Chat, Export to Markdown, Resume in OpenCode), while the composer supports `Enter` to send, `Shift+Enter` for a newline, and **Queue** / **Stop** while a turn is running.
- **+ New (composer-first):** choose workspace, model, agent, and permission chips, optionally add a title, then **Create & Send Prompt** or **Create Empty Session** and transition optimistically into Chat.
- **Settings (⚙):** `← Back` returns to the previous view. Manage **Bridge Defaults** (model/effort, agent, permission mode), prompt presets, Usage & Activity, and the compact **Models (N)** catalog. Defaults save asynchronously to `${PLUGIN_DATA}/preferences.json` (or `OPENCODE_BRIDGE_DATA_DIR`).

---

## MCP Tools

### Model-Visible Tools (7)

| Tool                      | Purpose                                                                                                                                                                                              |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode_list_models`    | List available providers, allowed `provider/model` entries (with `#variant` effort options), OpenCode default, pinned `bridge_defaults`, and primary agents for a `cwd`.                             |
| `opencode_list_sessions`  | List active or recent sessions (filterable by `cwd` and `search`) with `session_id`, title, status, model, and activity. Also serves as the Antigravity UI panel entrypoint (`aux_pane` + `global`). |
| `opencode_create_session` | Create a persistent session bound to `cwd` (optional `title`, `model`, `agent`, `permission_mode`), returning `ses_...`. Applies pinned Bridge Defaults when omitted.                                |
| `opencode_prompt`         | Send a prompt to an explicit `session_id` (`ses_...`), optionally switching `model` (`provider/model[#variant]`) or `agent`, with SSE wait + timeout resilience (`wait: false` supported).           |
| `opencode_session_status` | Inspect session status, recent clean messages, pending permissions, and compact modified-file diffs.                                                                                                 |
| `opencode_fork_session`   | Fork an existing session into a new `ses_...` without altering the original context.                                                                                                                 |
| `opencode_abort`          | Interrupt an in-flight execution on an explicit `session_id`.                                                                                                                                        |

### App-Only UI Tools (4, hidden from the LLM via `visibility: ["app"]`)

| Tool                         | Purpose                                                                                                                                                                              |
| :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode_set_defaults`      | Persist default model/effort, agent, permission profile, and custom prompt presets in `${PLUGIN_DATA}/preferences.json`.                                                             |
| `opencode_summarize_session` | Generate a custom, non-mutating AI handoff summary via OpenCode's `session.generate` endpoint for Antigravity orchestration.                                                         |
| `opencode_manage_session`    | Discriminated UI session actions: `rename`, `archive`, `unarchive`, `delete`, `reply_permission`, `reconnect`, `revert`, `cancel_job`, and `export` (Markdown preview / Save `.md`). |
| `opencode_session_timeline`  | Cursor-paginated chat timeline with reasoning, tool calls, shell output, compaction summaries, and secret redaction for the Chat view.                                               |

---

## Optional Environment Variables

Zero configuration is required for local Windows, macOS, or Linux usage. All overrides are optional (see [`.env.example`](./.env.example)):

| Variable                     | Default                                 | Description                                                                                                                                                                                        |
| :--------------------------- | :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_BASE_URL`          | _(auto-discovered)_                     | Override OpenCode server URL (e.g. remote server).                                                                                                                                                 |
| `OPENCODE_USERNAME`          | `opencode`                              | HTTP Basic auth username when using `OPENCODE_BASE_URL`.                                                                                                                                           |
| `OPENCODE_PASSWORD`          | _(from `service.json`)_                 | HTTP Basic auth password when using `OPENCODE_BASE_URL`.                                                                                                                                           |
| `OPENCODE_SERVICE_FILE`      | `$XDG_STATE_HOME/opencode/service.json` | Custom path to OpenCode's service state file.                                                                                                                                                      |
| `OPENCODE_BRIDGE_DATA_DIR`   | `--data-dir` / OS-native (see below)    | Directory for persistent `preferences.json` (overrides `--data-dir=${PLUGIN_DATA}` so IDE and `agy` CLI can share defaults).                                                                       |
| `OPENCODE_AUTO_START`        | `false`                                 | Set `true` to auto-start `opencode serve --service` if no daemon is active.                                                                                                                        |
| `OPENCODE_ALLOWED_MODELS`    | _(all)_                                 | Comma-separated allowlist with `*` wildcards (e.g. `github-copilot/*,opencode-go/deepseek-*`).                                                                                                     |
| `OPENCODE_BLOCKED_MODELS`    | _(none)_                                | Comma-separated blocklist with `*` wildcards (takes precedence over allowlist).                                                                                                                    |
| `OPENCODE_PERMISSION_MODE`   | `safe`                                  | Headless permission ceiling: `safe`, `readonly`, or `auto` (case-insensitive).                                                                                                                     |
| `OPENCODE_ALLOWED_ROOTS`     | _(empty)_                               | Comma-separated absolute workspace roots; every `cwd` is `realpath`-canonicalized and must stay inside one of them.                                                                                |
| `OPENCODE_ALLOW_REMOTE`      | `false`                                 | Allow non-loopback OpenCode hosts. Remote hosts must use `https://`; URLs/userinfo are stripped and redacted.                                                                                      |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `300000`                                | Max wait budget per `opencode_prompt` call (ms, allowed range `5000`–`540000` to stay within the host's 600s MCP timeout). Returns immediately on completion; never aborts OpenCode on expiration. |
| `OPENCODE_MAX_DIFF_CHARS`    | `12000`                                 | Maximum characters returned in compact session diffs.                                                                                                                                              |
| `OPENCODE_MAX_MESSAGE_CHARS` | `8000`                                  | Maximum characters per message excerpt / summary.                                                                                                                                                  |
| `OPENCODE_LOG_LEVEL`         | `info`                                  | Diagnostic log level written strictly to `stderr` (`error` \| `warn` \| `info` \| `debug`, case-insensitive).                                                                                      |
| `OPENCODE_REMOTE_URLS`       | _(empty)_                               | Comma-separated failover OpenCode URLs (non-loopback requires `OPENCODE_ALLOW_REMOTE=true` + `https://`).                                                                                          |
| `OPENCODE_REMOTE_TLS_SHA256` | _(empty)_                               | Optional 64-hex SHA-256 certificate pin verified before sending credentials over `https://`.                                                                                                       |
| `OPENCODE_TELEMETRY_ENABLED` | `false`                                 | Opt-in local aggregate telemetry counters (`telemetry.json`); zero disk I/O while `false`.                                                                                                         |

**Persistent defaults location:** the Antigravity plugin passes `--data-dir=${PLUGIN_DATA}`; standalone runs without `--data-dir` use OS-native state directories — `%LOCALAPPDATA%\opencode-bridge\` on Windows, `~/Library/Application Support/opencode-bridge/` on macOS, and `$XDG_STATE_HOME/opencode-bridge/` (fallback `~/.local/state/opencode-bridge/`) on Linux. `OPENCODE_BRIDGE_DATA_DIR` (or `--data-dir`) overrides both, and the pre-v0.5 directory is read once and migrated non-destructively.

### Standalone CLI & CI (`doctor`, `run`, `watch`, GitHub Action)

The compiled bundle (`dist/plugin/dist/server.mjs`) also exposes three non-MCP subcommands:

- **`doctor [--json]`:** read-only diagnostics for Node.js, data-dir writability, daemon discovery, OpenCode 2.x version, SSE `/api/event` stream, and bundled hooks.
- **`run [--cwd <dir>] [--prompt <text> | --prompt-file <file>] [--worktree] [--permission-mode readonly|safe|auto] [--max-cost-usd <n>] [--json]`:** headless one-shot delegation with deterministic exit codes (`0` completed, `1` failed/aborted/timed out, `2` usage error). Also wrapped by `.github/actions/opencode-delegate/action.yml`.
- **`watch <ses_...> [--any | --all] [--json]`:** event-driven SSE supervisor for background sessions, updating `live-status.json` for the Antigravity `PreInvocation` hook.

### Headless Permission Modes

- **`safe` (default):** allows workspace edits and tools while denying interactive `question` prompts, `browser`, `external_directory`, and sensitive files (`*.env`, `*.env.*` except `*.env.example`, `*.pem`, `*.key`, SSH keys). Any unexpected runtime `permission.asked` event is rejected immediately so headless sessions never hang.
- **`readonly`:** additionally denies `edit`, `shell`, and `execute`. Can be requested per session on `opencode_create_session` (sessions can never escalate above `OPENCODE_PERMISSION_MODE`).
- **`auto`:** auto-approves (`once`) non-prohibited runtime requests while still blocking sensitive files, interactive questions, and destructive shell commands (including Windows `del /f/s/q`, `rd /s`, `format`, `diskpart`, `Remove-Item -Recurse -Force`, and `Clear-Disk`).

### Workspace & Network Containment

- **`OPENCODE_ALLOWED_ROOTS`** applies `realpath` containment to every `cwd` accepted by `opencode_list_models`, `opencode_list_sessions`, and `opencode_create_session`; symlinks are resolved before the check so they cannot escape an allowed root.
- **`OPENCODE_ALLOW_REMOTE`** defaults to `false`, so discovery only accepts loopback hosts. When enabled, non-loopback OpenCode servers must use `https://`. URL-embedded credentials are always removed and redacted.

---

## Development & Verification

```bash
npm run typecheck         # TypeScript strict check (Node server + browser UI)
npm run lint              # Type-checked ESLint across src, scripts, tests, ui
npm run format:check      # Prettier formatting check across the repository
npm run build             # Build self-contained dist/plugin/ (server.mjs + panel.html)
npm test                  # Unit + in-memory MCP v2 + bundled stdio smoke + happy-dom UI tests
npm run test:coverage     # Same with V8 coverage thresholds enforced
npm run validate:plugin   # Official agy plugin validate ./dist/plugin --strict
npm run check             # Run all of the above in order (build before test)

npm run test:e2e          # Live multi-turn E2E test against local OpenCode 2.x
npm run inspect           # Inspect tools & resources with @modelcontextprotocol/inspector
```

See [AGENTS.md](./AGENTS.md) for architecture notes, security invariants, and contributor guidelines.

---

## Troubleshooting

- **`No running OpenCode 2.x background service was found`:** open OpenCode Desktop or run `opencode service start`, verify with `opencode service status`, or set `OPENCODE_AUTO_START=true`.
- **Long-running prompts in chat:** `opencode_prompt` returns `status: "running"` without cancelling OpenCode when `timeout_ms` elapses (the maximum accepted value is `540000` ms, inside Antigravity's 600s MCP call timeout). Call `opencode_session_status` with the same `session_id` to inspect progress/output or `opencode_abort` to stop it.
- **Model rejected by policy:** run `opencode_list_models` and check `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS`.
- **Changes not reflected in Antigravity UI:** run `npm run build && agy plugin install ./dist/plugin`, refresh `opencode-bridge_mcp` in **MCP Servers**, and close/reopen the **OpenCode** panel tab.

---

## License

[MIT](./LICENSE)
