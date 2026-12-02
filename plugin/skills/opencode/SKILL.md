---
name: opencode
description: >-
  Delegate tasks, second opinions, and multi-turn coding sessions to local OpenCode 2.x models
  and providers via the opencode-bridge MCP server. Use when the user invokes /opencode or asks
  to run a prompt, review, or task through OpenCode, list OpenCode models, or manage OpenCode
  sessions.
---

# OpenCode Bridge (`/opencode`)

Use the `opencode-bridge` MCP tools (exposed by the `opencode-bridge_opencode-bridge` MCP server) to delegate work to the user's local OpenCode 2.x daemon while preserving explicit multi-turn session context.

## Core Rules

1. **Always use the MCP tools — NEVER fall back to the `opencode` CLI via shell:**
   - Always call the MCP tools (`opencode_list_models`, `opencode_list_sessions`, `opencode_create_session`, `opencode_prompt`, `opencode_session_status`, `opencode_fork_session`, `opencode_abort`) through `call_mcp_tool`.
   - **Do NOT** run `opencode ...` commands via `run_command` / terminal as a substitute. If the `opencode_*` MCP tools are not yet listed in `<mcp_servers>`, tell the user that the `opencode-bridge` MCP server is still initializing (retry on the next turn) or needs a refresh in **MCP Servers**.
2. **Pass the right target `cwd`:**
   - Pass the absolute path of the active workspace when calling `opencode_list_models`, `opencode_list_sessions`, or `opencode_create_session` so OpenCode loads the right repository and `AGENTS.md`.
   - If the active workspace is a multi-repo container (e.g., `workspace/repos/<service>`) and the user's request targets a single service/repository inside it, pass that **specific repository directory** as `cwd` so OpenCode inherits its exact toolchain, `.tool-versions`, and git root.
3. **Respect the user's pinned Bridge Default & never guess exact model IDs:**
   - If the user did **not** specify a model, **omit `model`** when calling `opencode_create_session` so OpenCode Bridge automatically applies the user's pinned default model and effort level (configured in the OpenCode panel) or falls back to OpenCode's native default.
   - If the user asks for a specific model family or wants to pick a model, call `opencode_list_models` first to inspect exact `provider/model` IDs, available `#variant` effort levels, and any pinned `bridge_defaults`.
4. **Strict multi-turn continuity (`session_id`):**
   - Start a new task with `opencode_create_session` (omit `title` to let OpenCode auto-generate one, or pass a concise title in the user's language) and save the returned `session_id` (`ses_...`).
   - For all follow-up turns on the same task, **reuse that exact `session_id`** in `opencode_prompt`. Never create a brand-new session for every follow-up turn unless the user asks for a fresh session.
   - To resume an existing conversation, call `opencode_list_sessions` with `cwd` first to confirm the exact `session_id`.
   - To test an alternative approach without polluting the current session, call `opencode_fork_session` and continue on the forked `session_id`.
5. **Choose the right permission profile:**
   - For code reviews, analysis, questions, or second opinions that do not need shell execution or edits, pass `permission_mode: "readonly"` to `opencode_create_session`.
   - For implementation tasks **or** verification tasks that run builds/tests (`mvn`, `npm test`, `pytest`, etc.), omit `permission_mode` (uses `safe`, because `readonly` blocks `shell` and `execute`). If the user wants verification without code edits, instruct OpenCode explicitly not to modify files.
6. **Handle long-running tasks cleanly — NO chat spam:**
   - `opencode_prompt` listens in real time (SSE) and **returns immediately the moment OpenCode finishes** — `timeout_ms` is only an upper ceiling (default 5 min), never a fixed delay. For builds, test suites, or deep tasks, omit `timeout_ms` (or pass up to `480000`) so the task finishes cleanly in a single turn.
   - If `opencode_prompt` still returns `status: "running"`, **do NOT spam the user with repeated short `schedule` timers** ("still running, checking again in 30s…") and **do NOT send a duplicate prompt**.
   - Instead, call `opencode_session_status({ session_id, wait_ms: 240000 })` to wait silently for completion (it also returns immediately the instant OpenCode finishes). Inspect `active_background_jobs` (`elapsed_seconds` and `current_activity`) — if a subagent looks genuinely stuck (e.g., looping or sleeping abnormally), inform the user clearly with that diagnostic and offer to abort (`opencode_abort`, which automatically cascades to child subagents and background jobs).
7. **Keep context lean & handle denied permissions:**
   - For read-only reviews, Q&A, or analysis in a repository that already has unrelated local changes, pass `include_diff: false` to `opencode_prompt` and `opencode_session_status` to avoid flooding Antigravity's context window.
   - If an existing session is not in the first 10 results of `opencode_list_sessions`, pass `search` and/or `limit: 40` (or `cursor`) instead of creating a duplicate session.
   - If `denied_permissions` is non-empty in a response, explain clearly to the user which action was blocked by headless guardrails (`safe` / `readonly`) and suggest either adjusting the prompt or approving it in the OpenCode panel.
8. **Report clearly to the user:**
   After every delegation turn, summarize:
   - `session_id` (`ses_...`)
   - Model and agent used
   - Key result/answer from OpenCode
   - Modified files summary (if any) and any denied headless permissions (if any)

## Typical Workflow

1. Optional discovery: `opencode_list_models({ cwd })` or `opencode_list_sessions({ cwd })`.
2. Create or pick session: `opencode_create_session({ cwd, title?, model?, agent?, permission_mode? })` -> `ses_...`.
3. Send turn 1: `opencode_prompt({ session_id, prompt })`.
4. Follow-up turn N: `opencode_prompt({ session_id, prompt })` (same `session_id`; pass `model` or `agent` only if switching).
5. Inspect or branch: `opencode_session_status({ session_id })` / `opencode_fork_session({ session_id })` / `opencode_abort({ session_id })`.
