# opencode-bridge

Official **Google Antigravity** plugin that connects Antigravity to your local **OpenCode 2.x** daemon via a lightweight **MCP v2** (`stdio`) server, the `/opencode` skill, and an interactive **Antigravity MCP App** panel.

Delegate coding tasks, code reviews, second opinions, and multi-turn engineering sessions to any model or provider configured in OpenCode — with explicit `session_id` continuity, persistent default model/effort controls, non-mutating AI context handoffs, and zero binary patching.

---

## Highlights

- **Zero-Config Discovery (macOS & Linux):** automatically detects your running OpenCode 2.x daemon via `$XDG_STATE_HOME/opencode/service.json` (fallback `~/.local/state/opencode/service.json`) with HTTP Basic auth, `/api/info` health probing, loopback normalization (`0.0.0.0` → `127.0.0.1`), and automatic rediscovery if the daemon restarts.
- **Explicit Multi-Turn Continuity (`ses_...`):** every prompt targets an explicit `session_id`, eliminating `--continue` / `-c` race conditions across parallel conversations.
- **Interactive Antigravity UI Panel (MCP App):** opens directly in Antigravity's side pane (`Plugins > OpenCode` / `+`) and full-page sidebar (`OpenCode`) with:
  - Live daemon health badge (`Connected v2.x` / `Disconnected`) with one-click **Reconnect**.
  - Workspace-grouped & filterable session list (with `cursor` pagination, **Load more…**, **Archived** toggle, live pulsing `running` status, USD cost & token/context usage).
  - Non-destructive session detail view with pending permission approval buttons (**Allow once** / **Reject**), syntax-colored file diffs (`+`/`-`/`@@`, zero `innerHTML`), per-message **Fork here**, safe **Revert**, live **Subagent Inspector**, **Rename / Archive / Delete**, and **Quick Prompt Presets** (`Cmd/Ctrl+Enter` to submit).
  - **Export session to Markdown** (preview, **Copy**, **Save `.md`** to `<cwd>/.opencode/exports/`) and **OpenCode Usage & Activity** card (sessions, tokens, cost, quotas).
  - Cascading **Provider → Model → Effort / Variant → Agent** selectors.
  - **Pinned Bridge Defaults:** pin a default model + effort level + agent + permission profile + custom prompt presets (`${PLUGIN_DATA}/preferences.json`, or shared via `OPENCODE_BRIDGE_DATA_DIR`) that Antigravity automatically uses for all new OpenCode sessions.
  - **Non-Mutating AI Context Handoff (`AI Summary → Chat`):** uses OpenCode's out-of-band `session.generate` API (with optional `focus` prompt) to distill a full OpenCode session into a concise orchestration brief for Antigravity without running `/compact` or altering OpenCode history.
  - Rich **+ New Session** workflow with recent-workspace picker, optional auto-generated title, and async `Create & Send Prompt` with live auto-refresh.
- **Headless Safety & Guardrails:** deterministic `PermissionRuleset` (`safe`, `readonly`, `auto`), instant resolution of runtime `permission.asked` / `form.created` events (never hangs headless runs), secret redaction on logs/errors, and optional wildcard model allowlists/blocklists.
- **Long-Task Resilience:** SSE event streaming (`session.idle`, `session.execution.*`, `permission.asked`) with periodic MCP progress keepalives and polling fallback. Exceeding `timeout_ms` returns `status: "running"` without aborting OpenCode.
- **Compact Single-File Packaging:** `esbuild` produces a self-contained `dist/plugin/` bundle (~2.2 MB total: `server.mjs` + `panel.html` + manifest/skill, **zero `node_modules`**).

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

Open **OpenCode** from the side pane menu (`Plugins > OpenCode` / `+`) or the left sidebar:

- **Sessions:** filter by workspace, status (`All` / `Running` / `Idle` / `Failed`), or text; toggle **Group by workspace**; click any session to inspect clean messages, expandable file diffs, send follow-up prompts, **Fork**, **Abort**, **Attach ID**, **AI Summary → Chat**, or **Resume in OpenCode**.
- **Models & Defaults:** pin the default **Provider / Model / Effort / Agent / Permission mode** used by Antigravity for all new sessions (auto-saves immediately), or launch a new session directly from any model card.
- **+ New Session:** pick a recent workspace (or custom path), leave title blank for OpenCode auto-titling, and click **Create & Send Prompt** or **Create Empty Session**.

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

### App-Only UI Tools (3, hidden from the LLM via `visibility: ["app"]`)

| Tool                         | Purpose                                                                                                                                    |
| :--------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode_set_defaults`      | Persist default model/effort, agent, permission profile, and custom prompt presets in `${PLUGIN_DATA}/preferences.json`.                   |
| `opencode_summarize_session` | Generate a custom, non-mutating AI handoff summary via OpenCode's `session.generate` endpoint for Antigravity orchestration.               |
| `opencode_manage_session`    | Discriminated UI session actions: `rename`, `archive`, `unarchive`, `delete`, `reply_permission`, `reconnect`, `revert`, and `cancel_job`. |

---

## Optional Environment Variables

Zero configuration is required for local macOS/Linux usage. All overrides are optional (see [`.env.example`](./.env.example)):

| Variable                     | Default                                          | Description                                                                                                                  |
| :--------------------------- | :----------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_BASE_URL`          | _(auto-discovered)_                              | Override OpenCode server URL (e.g. remote server).                                                                           |
| `OPENCODE_USERNAME`          | `opencode`                                       | HTTP Basic auth username when using `OPENCODE_BASE_URL`.                                                                     |
| `OPENCODE_PASSWORD`          | _(from `service.json`)_                          | HTTP Basic auth password when using `OPENCODE_BASE_URL`.                                                                     |
| `OPENCODE_SERVICE_FILE`      | `$XDG_STATE_HOME/opencode/service.json`          | Custom path to OpenCode's service state file.                                                                                |
| `OPENCODE_BRIDGE_DATA_DIR`   | `--data-dir` / `$XDG_STATE_HOME/opencode-bridge` | Directory for persistent `preferences.json` (overrides `--data-dir=${PLUGIN_DATA}` so IDE and `agy` CLI can share defaults). |
| `OPENCODE_AUTO_START`        | `false`                                          | Set `true` to auto-start `opencode serve --service` if no daemon is active.                                                  |
| `OPENCODE_ALLOWED_MODELS`    | _(all)_                                          | Comma-separated allowlist with `*` wildcards (e.g. `github-copilot/*,opencode-go/deepseek-*`).                               |
| `OPENCODE_BLOCKED_MODELS`    | _(none)_                                         | Comma-separated blocklist with `*` wildcards (takes precedence over allowlist).                                              |
| `OPENCODE_PERMISSION_MODE`   | `safe`                                           | Headless permission ceiling: `safe`, `readonly`, or `auto`.                                                                  |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `300000`                                         | Max wait budget per `opencode_prompt` call (ms). Returns immediately on completion; never aborts OpenCode on expiration.     |
| `OPENCODE_MAX_DIFF_CHARS`    | `12000`                                          | Maximum characters returned in compact session diffs.                                                                        |
| `OPENCODE_MAX_MESSAGE_CHARS` | `8000`                                           | Maximum characters per message excerpt / summary.                                                                            |
| `OPENCODE_LOG_LEVEL`         | `info`                                           | Diagnostic log level written strictly to `stderr` (`error` \| `warn` \| `info` \| `debug`).                                  |

### Headless Permission Modes

- **`safe` (default):** allows workspace edits and tools while denying interactive `question` prompts, `browser`, `external_directory`, and sensitive files (`*.env`, `*.env.*` except `*.env.example`, `*.pem`, `*.key`, SSH keys). Any unexpected runtime `permission.asked` event is rejected immediately so headless sessions never hang.
- **`readonly`:** additionally denies `edit`, `shell`, and `execute`. Can be requested per session on `opencode_create_session` (sessions can never escalate above `OPENCODE_PERMISSION_MODE`).
- **`auto`:** auto-approves (`once`) non-prohibited runtime requests while still blocking sensitive files, interactive questions, and destructive shell commands.

---

## Development & Verification

```bash
npm run typecheck         # TypeScript strict check (Node server + browser UI)
npm run lint              # Type-checked ESLint across src, scripts, tests, ui
npm test                  # Unit + in-memory MCP v2 + bundled stdio + happy-dom UI tests
npm run format:check      # Prettier formatting check across the repository
npm run build             # Build self-contained dist/plugin/ (server.mjs + panel.html)
npm run validate:plugin   # Official agy plugin validate ./dist/plugin --strict
npm run check             # Run all of the above in sequence

npm run test:e2e          # Live multi-turn E2E test against local OpenCode 2.x
npm run inspect           # Inspect tools & resources with @modelcontextprotocol/inspector
```

See [AGENTS.md](./AGENTS.md) for architecture notes, security invariants, and contributor guidelines.

---

## Troubleshooting

- **`No running OpenCode 2.x background service was found`:** open OpenCode Desktop or run `opencode service start`, verify with `opencode service status`, or set `OPENCODE_AUTO_START=true`.
- **Long-running prompts in chat:** `opencode_prompt` returns `status: "running"` without cancelling OpenCode when `timeout_ms` elapses. Call `opencode_session_status` with the same `session_id` to inspect progress/output or `opencode_abort` to stop it.
- **Model rejected by policy:** run `opencode_list_models` and check `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS`.
- **Changes not reflected in Antigravity UI:** run `npm run build && agy plugin install ./dist/plugin`, refresh `opencode-bridge_opencode-bridge` in **MCP Servers**, and close/reopen the **OpenCode** panel tab.

---

## License

[MIT](./LICENSE)
