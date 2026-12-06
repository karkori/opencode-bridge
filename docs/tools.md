# MCP Tools & Panel

← Back to [README](../README.md)

## Model-visible tools

These seven tools are what the Antigravity agent sees. Every session-scoped call requires an explicit `session_id` (`ses_...`) — there is no implicit "last session".

| Tool                      | What it does                                                                                                                                   |
| :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------- |
| `opencode_list_models`    | Providers, allowed `provider/model` entries (with `#variant` effort options), OpenCode's default, pinned Bridge Defaults, and primary agents.  |
| `opencode_list_sessions`  | Active or recent sessions (filter by `cwd` / `search`) with id, title, status, model, and activity. Also the entrypoint of the OpenCode panel. |
| `opencode_create_session` | Creates a persistent session bound to a `cwd` (optional `title`, `model`, `agent`, `permission_mode`). Applies Bridge Defaults when omitted.   |
| `opencode_prompt`         | Sends a prompt to a session, optionally switching `model` (`provider/model[#variant]`) or `agent`. Streams via SSE; supports `wait: false`.    |
| `opencode_session_status` | Session status, recent clean messages, pending permissions, and compact diffs of modified files.                                               |
| `opencode_fork_session`   | Forks a session into a new `ses_...` without touching the original.                                                                            |
| `opencode_abort`          | Interrupts an in-flight execution.                                                                                                             |

### Long-running prompts

`opencode_prompt` waits up to `timeout_ms` (max `540000` ms). If the turn is still running when the budget expires, it returns `status: "running"` **without aborting OpenCode** — poll `opencode_session_status` or stop it with `opencode_abort`.

### Model IDs

Model IDs may contain several slashes and an optional effort variant, e.g. `provider/org/team/model#high`. Only the first `/` separates provider from model.

## App-only tools

Used exclusively by the panel UI and hidden from the model via `_meta.ui.visibility: ["app"]`.

| Tool                         | What it does                                                                                                                 |
| :--------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `opencode_set_defaults`      | Persists default model/effort, agent, permission mode, and prompt presets.                                                   |
| `opencode_summarize_session` | Generates a handoff summary via OpenCode's out-of-band `session.generate` — never runs `/compact` or appends to the session. |
| `opencode_manage_session`    | `rename`, `archive`, `unarchive`, `delete`, `reply_permission`, `reconnect`, `revert`, `cancel_job`, `export` (Markdown).    |
| `opencode_session_timeline`  | Cursor-paginated timeline (reasoning, tool calls, shell output, compaction) with secret redaction.                           |

## The OpenCode panel

Open it from the side pane (**Plugins › OpenCode** or **+**) or the left sidebar.

- **Sessions** — grouped into _Needs attention_, _Running_, _Today_, and _Earlier_, with workspace/status/text filters, pagination, and per-row quick actions. Click the **OpenCode** brand anywhere to return here.
- **Chat** — collapsible timeline of reasoning, tool calls, and shell output with safe Markdown rendering. The composer sends with `Enter` (`Shift+Enter` for a newline) and offers **Queue** / **Stop** while a turn runs. The `⋯` menu provides Fork, Abort, Attach ID, **Send summary to chat**, **Export to Markdown** (saved to `<cwd>/.opencode/exports/`), and Resume in OpenCode.
- **+ New** — pick workspace, model, agent, and permission mode, then create the session with or without a first prompt.
- **Settings (⚙)** — Bridge Defaults, prompt presets, usage & activity, and the models catalog.
