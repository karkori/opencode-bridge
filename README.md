# opencode-bridge

Official **Google Antigravity** plugin that connects Antigravity to your local **OpenCode 2.x** daemon via a lightweight **MCP v2** (`stdio`) server and the `/opencode` skill.

Delegate tasks, code reviews, and multi-turn engineering sessions to any model or provider configured in OpenCode — without patching Antigravity binaries, duplicating credentials, or losing conversation context.

---

## Architecture

```text
Google Antigravity (Chat / Agent)
  ├── Skill: /opencode (plugin/skills/opencode/SKILL.md)
  └── MCP Client (stdio, JSON-RPC over stdout)
        └── opencode-bridge (dist/plugin/dist/server.mjs — single-file ESM bundle)
              ├── Zero-Config Discovery ($XDG_STATE_HOME/opencode/service.json)
              ├── Headless Security & Model Policy (allow/block, safe/readonly/auto)
              └── @opencode/client (HTTP + SSE)
                    └── Local OpenCode 2.x Background Service
```

### Key design properties
* **Zero-Config by default (macOS & Linux):** auto-discovers the active OpenCode 2.x background daemon via `$XDG_STATE_HOME/opencode/service.json` (fallback `~/.local/state/opencode/service.json`) with HTTP Basic auth and loopback normalization.
* **Explicit `session_id` continuity:** never relies on implicit "last session" flags (`--continue`/`-c`). Every turn requires an explicit `ses_...` ID so parallel conversations never collide.
* **Workspace-agnostic:** passes the active `cwd` dynamically per operation/session so OpenCode loads the right repository and `AGENTS.md`.
* **Long-task resilient:** uses OpenCode 2.x SSE events (`session.idle`, `session.execution.*`, `permission.asked`) with periodic MCP progress notifications and polling fallback. If a task exceeds `timeout_ms`, OpenCode is **not** aborted — the tool returns `status: "running"` so you can check `opencode_session_status` or stop it with `opencode_abort`.
* **Context-efficient:** returns compact summaries (final assistant response, `session_id`, model/agent, tools used, and bounded file diffs) instead of dumping raw tool traces into Antigravity's context window.
* **Built-in Antigravity MCP App UI:** exposes an interactive side-pane and sidebar panel (`OpenCode`, `ui://opencode-bridge/panel.html`) to browse sessions, inspect messages/diffs, send prompts, fork/abort sessions, and explore available models directly from the UI.
* **Official v2 stack:** TypeScript (`strict: true`), ESM, Node.js >= 20, `@modelcontextprotocol/server`, `@opencode/client`, and `zod`.

---

## Quick Start (New Machine — macOS / Linux)

### Prerequisites
* **Node.js >= 20**
* **OpenCode 2.x** running locally (OpenCode Desktop or `opencode service start`)
* **Google Antigravity CLI** (`agy`)

### Install in 3 commands

```bash
git clone <your-repo-url> opencode-bridge && cd opencode-bridge
npm ci && npm run build
agy plugin install ./dist/plugin
```

`npm run build` bundles the MCP server and its dependencies into a single ~1.5 MB ESM file inside `dist/plugin/` (no `node_modules` copied into Antigravity's plugin folder).

Verify the bundle at any time:

```bash
npm run validate:plugin
```

---

## MCP Tools (7)

| Tool | Purpose |
| :--- | :--- |
| `opencode_list_models` | List available providers, allowed `provider/model` entries (with variants), default model, and primary agents for a `cwd`. |
| `opencode_list_sessions` | List active or recent sessions (filterable by `cwd` and `search`) with `session_id`, title, status, model, and last activity. |
| `opencode_create_session` | Create a persistent session bound to `cwd` and `title` (optional `model`, `agent`, `permission_mode`), returning `ses_...`. |
| `opencode_prompt` | Send a prompt to an explicit `session_id`, optionally switching `model` (`provider/model[#variant]`) or `agent`, with SSE wait + timeout resilience. |
| `opencode_session_status` | Inspect session status, recent clean messages, pending permissions, and compact modified-file diff. |
| `opencode_fork_session` | Fork an existing session into a new `ses_...` without altering the original context. |
| `opencode_abort` | Interrupt an in-flight execution on an explicit `session_id`. |

---

## Using `/opencode` in Antigravity

Invoke the bundled skill with `/opencode` or natural language:

* `/opencode list the available models for this repo`
* `/opencode review src/ in a read-only session using github-copilot/gemini-4-neon#high`
* `Continue that OpenCode session and propose a unit test for the edge case it found`

The skill instructs Antigravity to pass the active workspace `cwd`, reuse the same `session_id` across follow-up turns, and report `session_id`, model, and file diff summaries clearly.

---

## Optional Environment Variables

No configuration file is required for local usage. All overrides are optional (see [`.env.example`](./.env.example)):

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENCODE_BASE_URL` | *(auto-discovered)* | Override OpenCode server URL (e.g. remote server). |
| `OPENCODE_USERNAME` | `opencode` | HTTP Basic auth username when using `OPENCODE_BASE_URL`. |
| `OPENCODE_PASSWORD` | *(from `service.json`)* | HTTP Basic auth password when using `OPENCODE_BASE_URL`. |
| `OPENCODE_SERVICE_FILE` | `$XDG_STATE_HOME/opencode/service.json` | Custom path to OpenCode's service state file. |
| `OPENCODE_AUTO_START` | `false` | Set `true` to auto-start `opencode serve --service` if no daemon is running. |
| `OPENCODE_ALLOWED_MODELS` | *(all)* | Comma-separated allowlist with `*` wildcards (e.g. `github-copilot/*,opencode-go/deepseek-*`). |
| `OPENCODE_BLOCKED_MODELS` | *(none)* | Comma-separated blocklist with `*` wildcards (takes precedence over allowlist). |
| `OPENCODE_PERMISSION_MODE` | `safe` | Headless permission policy: `safe`, `readonly`, or `auto`. |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `180000` | Wait budget per `opencode_prompt` call (ms). Does not abort OpenCode when reached. |
| `OPENCODE_MAX_DIFF_CHARS` | `12000` | Maximum characters returned in compact session diffs. |
| `OPENCODE_MAX_MESSAGE_CHARS` | `8000` | Maximum characters per assistant/user message excerpt. |
| `OPENCODE_LOG_LEVEL` | `info` | Diagnostic log level written strictly to `stderr` (`error` \| `warn` \| `info` \| `debug`). |

### Headless Permission Modes
* **`safe` (default):** blocks interactive `question` prompts, `browser`, `external_directory`, and sensitive files (`*.env`, `*.env.*` except `*.env.example`, `*.pem`, `*.key`, SSH keys). Any unexpected runtime `permission.asked` event is rejected immediately so headless calls never hang.
* **`readonly`:** additionally denies `edit`, `shell`, and `execute`. Can also be requested per session on `opencode_create_session` (sessions can never escalate above `OPENCODE_PERMISSION_MODE`).
* **`auto`:** auto-approves (`once`) non-prohibited runtime requests while still blocking sensitive files, interactive questions, and destructive shell commands.

---

## Development & Verification

```bash
npm run typecheck         # TypeScript strict check
npm run lint              # ESLint (type-checked)
npm test                  # Unit + in-memory MCP v2 + bundled stdio tests
npm run build             # Build single-file bundle & dist/plugin/
npm run validate:plugin   # agy plugin validate ./dist/plugin --strict
npm run check             # Run all of the above in sequence

npm run test:e2e          # Live multi-turn E2E test against local OpenCode 2.x
npm run inspect           # Interactive inspection with @modelcontextprotocol/inspector
```

---

## Troubleshooting

* **`No running OpenCode 2.x background service was found`:** open OpenCode Desktop or run `opencode service start`, verify with `opencode service status`, or set `OPENCODE_AUTO_START=true`.
* **Task takes longer than 3 minutes:** `opencode_prompt` returns `status: "running"` without cancelling OpenCode. Call `opencode_session_status` with the same `session_id` to retrieve the result once finished, or increase `OPENCODE_PROMPT_TIMEOUT_MS`.
* **Model rejected by policy:** inspect `opencode_list_models` and check `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS`.
* **Rebuilding after local edits:** re-run `npm run build && agy plugin install ./dist/plugin`, then restart the `opencode-bridge` MCP server in Antigravity's **MCP Servers** panel.

---

## License

[MIT](./LICENSE)
