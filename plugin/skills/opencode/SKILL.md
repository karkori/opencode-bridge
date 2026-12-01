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
   * Always call the MCP tools (`opencode_list_models`, `opencode_list_sessions`, `opencode_create_session`, `opencode_prompt`, `opencode_session_status`, `opencode_fork_session`, `opencode_abort`) through `call_mcp_tool`.
   * **Do NOT** run `opencode ...` commands via `run_command` / terminal as a substitute. If the `opencode_*` MCP tools are not yet listed in `<mcp_servers>`, tell the user that the `opencode-bridge` MCP server is still initializing (retry on the next turn) or needs a refresh in **MCP Servers**.
2. **Always pass the active workspace `cwd`:**
   Pass the absolute path of the current workspace when calling `opencode_list_models`, `opencode_list_sessions`, or `opencode_create_session` so OpenCode loads the right repository and `AGENTS.md`.
3. **Respect the user's pinned Bridge Default & never guess exact model IDs:**
   * If the user did **not** specify a model, **omit `model`** when calling `opencode_create_session` so OpenCode Bridge automatically applies the user's pinned default model and effort level (configured in the OpenCode panel) or falls back to OpenCode's native default.
   * If the user asks for a specific model family or wants to pick a model, call `opencode_list_models` first to inspect exact `provider/model` IDs, available `#variant` effort levels, and any pinned `bridge_defaults`.
4. **Strict multi-turn continuity (`session_id`):**
   * Start a new task with `opencode_create_session` (omit `title` to let OpenCode auto-generate one, or pass a concise title in the user's language) and save the returned `session_id` (`ses_...`).
   * For all follow-up turns on the same task, **reuse that exact `session_id`** in `opencode_prompt`. Never create a brand-new session for every follow-up turn unless the user asks for a fresh session.
   * To resume an existing conversation, call `opencode_list_sessions` with `cwd` first to confirm the exact `session_id`.
   * To test an alternative approach without polluting the current session, call `opencode_fork_session` and continue on the forked `session_id`.
5. **Choose the right permission profile:**
   * For code reviews, analysis, questions, or second opinions that do not need shell execution or edits, pass `permission_mode: "readonly"` to `opencode_create_session`.
   * For implementation tasks **or** verification tasks that run builds/tests (`mvn`, `npm test`, `pytest`, etc.), omit `permission_mode` (uses `safe`, because `readonly` blocks `shell` and `execute`). If the user wants verification without code edits, instruct OpenCode explicitly not to modify files.
6. **Handle long-running tasks and background subagents gracefully:**
   * If `opencode_prompt` returns `status: "running"` (or `opencode_session_status` reports `status: "running"` / active background jobs), OpenCode is still working in the background (it was NOT aborted).
   * **Do NOT send a duplicate prompt** asking for status while OpenCode or its background subagents are still running. Instead, schedule a short wait (e.g. `schedule` for 20–45s) and call `opencode_session_status` with the same `session_id` to check progress, recent messages, and file diffs — or call `opencode_abort` if the user wants to stop it.
7. **Report clearly to the user:**
   After every delegation turn, summarize:
   * `session_id` (`ses_...`)
   * Model and agent used
   * Key result/answer from OpenCode
   * Modified files summary (if any) and any denied headless permissions (if any)

## Typical Workflow

1. Optional discovery: `opencode_list_models({ cwd })` or `opencode_list_sessions({ cwd })`.
2. Create or pick session: `opencode_create_session({ cwd, title?, model?, agent?, permission_mode? })` -> `ses_...`.
3. Send turn 1: `opencode_prompt({ session_id, prompt })`.
4. Follow-up turn N: `opencode_prompt({ session_id, prompt })` (same `session_id`; pass `model` or `agent` only if switching).
5. Inspect or branch: `opencode_session_status({ session_id })` / `opencode_fork_session({ session_id })` / `opencode_abort({ session_id })`.
