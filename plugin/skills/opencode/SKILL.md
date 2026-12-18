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

> **SKILL v3.2 — non-blocking, event-driven, parallel workflow.** Long or parallel runs no longer need to block the conversation. Enqueue with `wait: false`, copy the exact `watch` command from the returned `note` (including `--data-dir`), start it as an Antigravity background task, end your turn, and let the watcher wake this conversation with the final summary.
>
> **New in v3.2:** `watch --quiet` for compact-only output, parallel fan-out and `/opencode compare`, steering vs. queueing (`delivery: "steer" | "queue"`) with idempotent `request_id` retries, structured attachments (`files`, `skills`, `agents`), `max_cost_usd` cost guardrails, and per-track Git worktree isolation.

## Core Rules

1. **Always use the MCP tools — NEVER fall back to the `opencode` CLI via shell:**
   - Always call the MCP tools (`opencode_list_models`, `opencode_list_sessions`, `opencode_create_session`, `opencode_prompt`, `opencode_session_status`, `opencode_fork_session`, `opencode_abort`) through `call_mcp_tool`.
   - **Do NOT** run `opencode ...` commands via `run_command` / terminal as a substitute. If the `opencode_*` MCP tools are not yet listed in `<mcp_servers>`, tell the user that the `opencode-bridge` MCP server is still initializing (retry on the next turn) or needs a refresh in **MCP Servers**.
   - The one legitimate shell process is the bridge's **own** event watcher, `node "<PLUGIN_ROOT>/dist/server.mjs" watch …` (see Rule 6). It is part of `opencode-bridge`, **not** the `opencode` CLI: sessions are still created and prompts are still sent strictly through the MCP tools.
2. **Pass the right target `cwd`:**
   - Pass the absolute path of the active workspace when calling `opencode_list_models`, `opencode_list_sessions`, or `opencode_create_session` so OpenCode loads the right repository and `AGENTS.md`.
   - If the active workspace is a multi-repo container (e.g., `workspace/repos/<service>`) and the user's request targets a single service/repository inside it, pass that **specific repository directory** as `cwd` so OpenCode inherits its exact toolchain, `.tool-versions`, and git root.
3. **Respect the user's pinned Bridge Default & NEVER switch models silently:**
   - If the user did **not** specify a model, **omit `model`** when calling `opencode_create_session` so OpenCode Bridge automatically applies the user's pinned default model and effort level (configured in the OpenCode panel) or falls back to OpenCode's native default.
   - If the user asks for a specific model family or wants to pick a model, call `opencode_list_models` first to inspect exact `provider/model` IDs, available `#variant` effort levels, and any pinned `bridge_defaults`.
   - **NEVER switch models or providers on your own after an error:** if `bridge_defaults`, OpenCode's default model, or the requested model fails for **any** reason (e.g. tool-name length limit like `` `name` must be at most 64 characters ``, quota/rate limit, provider error, or unavailability), **STOP immediately**, report the exact error and `session_id` to the user, and **ask the user** how they want to proceed before using any other model or provider.
   - **NEVER launch silent probe/test prompts** (e.g. `"Reply OK"`, `"Test"`) against paid or quota-limited models to probe which model works without explicit user authorization.
4. **Strict session scoping & context hygiene (`session_id`):**
   - Start a new task with `opencode_create_session` (omit `title` to let OpenCode auto-generate one, or pass a concise title in the user's language) and save the returned `session_id` (`ses_...`).
   - For direct follow-up turns on the **same task**, **reuse that exact `session_id`** in `opencode_prompt` — e.g., fixing a lint/test failure in that same change, answering a clarification, or iterating on the same module. Never create a brand-new session for every follow-up turn unless the user asks for a fresh session.
   - **One coherent task = one session.** Start a **fresh** session (`opencode_create_session`) whenever you switch to a distinct or unrelated task (e.g., CI fixes, a separate bugfix, a docs update, a new feature), or after a heavy multi-file implementation session has already finished its main goal.
   - Never pile unrelated tasks into a single long-lived session: bloated context windows degrade quality, raise latency/cost, and eventually hit context limits. For parallel independent tracks, always create separate sessions (one per track). If those parallel tracks also **edit the same repository**, pass `worktree` on `opencode_create_session` so each session gets an isolated Git worktree (see _Parallel Orchestration_).
   - To resume an existing conversation, call `opencode_list_sessions` with `cwd` first to confirm the exact `session_id`.
   - To test an alternative approach without polluting the current session, call `opencode_fork_session` and continue on the forked `session_id`.
5. **Choose the right permission profile:**
   - For code reviews, analysis, questions, or second opinions that do not need shell execution or edits, pass `permission_mode: "readonly"` to `opencode_create_session`.
   - For implementation tasks **or** verification tasks that run builds/tests (`mvn`, `npm test`, `pytest`, etc.), omit `permission_mode` (uses `safe`, because `readonly` blocks `shell` and `execute`). If the user wants verification without code edits, instruct OpenCode explicitly not to modify files.
   - In non-blocking mode the `watch` process keeps resolving headless `permission.asked` / `form.created` events for the whole run, so the same permission profiles apply without a human in the loop.
6. **Handle every task with the right execution mode — NO chat spam:**
   - **Short tasks (< 1 min):** call `opencode_prompt({ session_id, prompt })` normally (`wait: true`, the default). It listens over SSE and returns the moment OpenCode finishes; `timeout_ms` is only an upper ceiling, never a fixed delay.
   - **Long-running or parallel tasks — Recommended Non-Blocking Mode:**
     1. Enqueue one or more sessions with `opencode_prompt({ session_id, prompt, wait: false })`. Each call returns immediately; one `session_id` per call, and multiple sessions can run in parallel. **The returned `note` already contains the exact ready-to-run `watch` command, including the correct `--data-dir`** — copy it verbatim.
     2. Immediately start the bridge's bundled CLI watcher as an Antigravity background task:
        - Use `run_command` with `WaitMsBeforeAsync: 500` and `IsDaemon: false` so control returns to the chat in ~0.5 s.
        - Command: `node "<PLUGIN_ROOT>/dist/server.mjs" watch <ses_id...> [--all | --any] [--quiet] --data-dir="<PLUGIN_DATA>"`
        - Locate `"<PLUGIN_ROOT>/dist/server.mjs"`:
          - Installed plugin (default): `~/.gemini/config/plugins/opencode-bridge/dist/server.mjs`
          - Developing inside this repository: `./dist/plugin/dist/server.mjs` (run `npm.cmd run build` first on Windows / `npm run build` elsewhere)
        - **ALWAYS pass `--data-dir="<PLUGIN_DATA>"`** exactly as returned in the `opencode_prompt({ wait: false })` note (the same path used by `mcp_config.json`; installed default: `~/.gemini/antigravity/plugin_data/opencode-bridge`). Without it, `watch` falls back to `%LOCALAPPDATA%\opencode-bridge` (Windows) or `~/.local/state/opencode-bridge` (Linux), so `live-status.json` diverges and a stale `"running"` entry can survive up to 30 minutes even after the watcher finishes. The command works identically on Windows, macOS, and Linux; quote the paths.
        - With multiple sessions, `--all` wakes when every session settles; `--any` wakes on the first terminal event.
        - Add `--quiet` (alias `-q`) to suppress the verbose step milestones on `stderr` when you only want the compact final summary on `stdout`.
     3. End your turn immediately after starting the watcher, so the user is 100% free to keep chatting while OpenCode works. If the user sends a message while sessions are running, the lightweight `PreInvocation` hook passively injects live progress from `live-status.json` — no polling needed.
     4. When the watcher finishes, Antigravity wakes this conversation automatically with the final redacted summary; then report per Rule 8.
   - **Why the watcher is superior for long runs:** 0 polling, 0 tokens burned while waiting, no 600 s MCP call cap, 1-line redacted Tier-1 milestones streamed into the **Background Tasks** log, headless permissions resolved automatically, and an automatic wake-up of the main conversation with the final redacted summary the instant OpenCode finishes.
   - **Fallback when shell execution is restricted:** call `opencode_session_status({ session_id, wait_ms: 240000 })` and wait silently. It also returns immediately when OpenCode finishes.
   - In every mode: **do NOT spam the user with repeated short `schedule` timers** ("still running, checking again in 30s…") and **do NOT send a duplicate prompt**. Inspect `active_background_jobs` (`elapsed_seconds` and `current_activity`) when diagnosing; if a subagent looks genuinely stuck (e.g., looping or sleeping abnormally), inform the user clearly with that diagnostic and offer to abort (`opencode_abort`, which automatically cascades to child subagents and background jobs).
7. **Keep context lean & handle denied permissions:**
   - For read-only reviews, Q&A, or analysis in a repository that already has unrelated local changes, pass `include_diff: false` to `opencode_prompt` and `opencode_session_status` to avoid flooding Antigravity's context window.
   - If an existing session is not in the first 10 results of `opencode_list_sessions`, pass `search` and/or `limit: 40` (or `cursor`) instead of creating a duplicate session.
   - If `denied_permissions` is non-empty in a response, explain clearly to the user which action was blocked by headless guardrails (`safe` / `readonly`) and suggest either adjusting the prompt or approving it in the OpenCode panel.
8. **Report clearly to the user:**
   After every delegation turn, summarize:
   - `session_id` (`ses_...`)
   - Model and agent used
   - Key result/answer from OpenCode
   - Modified files summary (if any), `cost_usd` / tokens when `opencode_session_status` or the timeline reports them, and any denied headless permissions (if any)

## Execution Modes at a Glance

| Situation                                            | Mode                       | Call                                                                           |
| ---------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------ |
| Question, review, small edit, expected under ~1 min  | Blocking (default)         | `opencode_prompt({ session_id, prompt })`                                      |
| Build/test suite, deep task, or several sessions     | Non-blocking (recommended) | `opencode_prompt({ session_id, prompt, wait: false })` + `watch` in background |
| Independent tracks, or comparing models/approaches   | Parallel fan-out           | One session per track + `wait: false` + `watch <ses…> --all --quiet`           |
| Mid-run correction to an active turn                 | Steering                   | `opencode_prompt({ session_id, prompt, delivery: "steer" })`                   |
| Hard spend ceiling for the run                       | Cost guardrail             | add `max_cost_usd` to `opencode_prompt`                                        |
| Shell / background tasks unavailable in this session | Silent wait (fallback)     | `opencode_session_status({ session_id, wait_ms: 240000 })`                     |

## Non-Blocking Mode — Step by Step

1. **Enqueue** each session without waiting:

   ```text
   opencode_prompt({ session_id: "ses_...", prompt: "…", wait: false })
   ```

   The response `note` includes the exact watcher command with the live
   `--data-dir` path. Copy it verbatim instead of reconstructing it.

2. **Start the watcher** as a background task via `run_command`
   (`WaitMsBeforeAsync: 500`, `IsDaemon: false`):

   ```text
   node "<PLUGIN_ROOT>/dist/server.mjs" watch <ses_id...> [--all | --any] [--quiet] --data-dir="<PLUGIN_DATA>"
   ```

   - `--data-dir` is **mandatory** for correct live status: it must match the
     `mcp_config.json` value (`${PLUGIN_DATA}`). Do not omit it.
   - `--quiet` / `-q` keeps only the compact final summary on `stdout` and drops the
     verbose step milestones on `stderr`. Use it when the Background Tasks log should
     stay terse, or when several watchers run side by side.
   - Installed plugin root: `~/.gemini/config/plugins/opencode-bridge` → watcher at
     `~/.gemini/config/plugins/opencode-bridge/dist/server.mjs`.
   - Installed data dir (Antigravity): `~/.gemini/antigravity/plugin_data/opencode-bridge`.
   - Repository development: build with `npm.cmd run build` (Windows) or `npm run build`
     (macOS/Linux) and use `./dist/plugin/dist/server.mjs`.
   - The watcher is part of `opencode-bridge`. It is **not** the `opencode` CLI and never
     creates sessions or sends prompts.

3. **End your turn immediately.** The user keeps chatting freely; the `PreInvocation` hook
   surfaces live progress from `live-status.json` if a new message arrives mid-run.

4. **When woken up** by the background task, use the watcher's final redacted summary. For
   structured details (modified files, denied permissions, cost), call
   `opencode_session_status({ session_id })` — once, not in a polling loop — and report per
   Rule 8.

## Parallel Orchestration (v3.2)

### Fan-out: one session per independent track

When a request decomposes into independent units of work (per-module refactors, per-service
fixes, several candidate approaches), never serialize them inside a single session context:

1. `opencode_create_session` **once per track** (one per repository/module, or one per model).
2. `opencode_prompt({ session_id, prompt, wait: false })` for each — every call returns a
   `session_id` plus its own ready-to-run `watch` command.
3. Watch them all with a **single** watcher instead of one per session:

   ```text
   node "<PLUGIN_ROOT>/dist/server.mjs" watch <ses_1> <ses_2> <ses_3> --all --quiet --data-dir="<PLUGIN_DATA>"
   ```

   `--all` waits for every session; `--any` wakes on the first terminal event (useful for
   racing models).

> **Hard guardrail on parallel fan-out:** **NEVER** re-launch multiple parallel sessions after a failure or with a substitute model without explicit user approval. On paid or quota-limited providers (`opencode-go`, `anthropic`, `openai`, `openrouter`, etc.), never fan out in parallel unless the user explicitly approved the exact model and session count (and pass `max_cost_usd` when budgeting or fanning out).

### `/opencode compare`

Use this when the user asks to compare models, approaches, or implementations. Create one
read-only session per candidate with the **same** `cwd` and prompt but a different `model`,
enqueue all with `wait: false`, and watch with `--all --quiet`. When woken, report a compact
side-by-side table (model, verdict, files touched, `cost_usd`, tokens) using
`opencode_session_status` once per session, then recommend one option. Never merge multiple
candidates into one session — independent contexts are what makes the comparison valid.

### Steering vs. queueing

`opencode_prompt` accepts `delivery`:

- **`delivery: "queue"`** (default behaviour) appends the prompt to the session inbox. The
  model picks it up after the current turn finishes. Use it for ordinary follow-ups on an
  idle session.
- **`delivery: "steer"`** injects the prompt into an **actively running** turn, redirecting
  the model mid-flight (e.g. "stop editing `foo.ts`, the interface moved to `bar.ts`", or
  "skip the migration, just fix the type error"). The running generation sees it and adjusts
  instead of finishing the wrong plan first.

Use `steer` **only** when a session is genuinely running and the correction must not wait. If
the session is idle, `steer` and `queue` are equivalent — send a normal prompt.

### Idempotent retries (`request_id`) and attachments

- Pass `request_id` on `opencode_prompt` when the call may be retried (network hiccup,
  Antigravity timeout, duplicate tool call). The daemon deduplicates on that ID, so a retry
  with the **same** `request_id` never posts the prompt twice. Generate a fresh ID per
  _logical_ prompt and reuse it verbatim on retries.
- Attach structured context via `attachments` instead of stuffing it into the prompt text:
  - `attachments.files`: `string[]` (local workspace paths or `file://` URIs) — pin exact files so OpenCode does not have to search for them.
  - `attachments.skills`: `string[]` (skill IDs) — activate specific OpenCode skills for this turn.
  - `attachments.agents`: `string[]` (agent names) — mention subagents explicitly (e.g. `explore`, `review`).

Keep the prompt itself short and intent-focused when attachments already carry the context.

### Cost guardrails (`max_cost_usd`)

Pass `max_cost_usd` to `opencode_prompt` to bound spend on a single run:

- The bridge raises an **early alert** as spend approaches the ceiling, so you can warn the
  user while the session is still doing useful work.
- If the ceiling would be exceeded, the bridge **auto-aborts** the run preventively rather
  than waiting for the model to finish, then reports the abort and the amount spent.

Use it for expensive models, fan-out comparisons, or when the user explicitly caps budget.
Never silently pick a cheap model instead of reporting a cost limit the user set.

### Git worktree isolation

When several sessions will **edit the same repository in parallel**, pass `worktree` on
`opencode_create_session` so each session runs in its own Git worktree/branch:

- The bridge creates (or reuses) an isolated worktree and starts the session there, so two
  agents never fight over the same working tree, index, or build output.
- The returned session `cwd` points at the worktree — report it so the user knows where the
  changes live.
- Results then need an explicit merge/review step; never assume the main worktree already
  contains the change.
- Parallel **read-only** work (reviews, `/opencode compare`, Q&A) does not need a worktree.

## Typical Workflow

1. Optional discovery: `opencode_list_models({ cwd })` or `opencode_list_sessions({ cwd })`.
2. Create or pick session: `opencode_create_session({ cwd, title?, model?, agent?, permission_mode?, worktree? })` -> `ses_...`.
   Pass `worktree` only when this session will edit a repo that other sessions are also editing in parallel.
3. **Pick the execution mode:**
   - Short task: `opencode_prompt({ session_id, prompt, max_cost_usd? })` and report the result in the same turn.
   - Long or parallel task: `opencode_prompt({ session_id, prompt, wait: false, max_cost_usd? })`, copy the
     exact `watch` command from its `note` (always with `--data-dir="<PLUGIN_DATA>"`, add `--quiet` for
     terse output) and start it as a background task, then end the turn. Report when the watcher wakes the conversation.
   - Fan-out or `/opencode compare`: repeat steps 2–3 per track/model, then a single
     `watch <ses_1> <ses_2> … --all --quiet --data-dir="<PLUGIN_DATA>"`.
   - Shell restricted: `opencode_session_status({ session_id, wait_ms: 240000 })` and report.
4. Follow-up turn N: `opencode_prompt({ session_id, prompt })` (same `session_id`; pass `model` or `agent` only if switching).
   Use `delivery: "steer"` to redirect a turn that is still running, and reuse the same `request_id` when retrying a prompt.
5. Inspect or branch: `opencode_session_status({ session_id })` / `opencode_fork_session({ session_id })` / `opencode_abort({ session_id })`.
