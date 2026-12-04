# Changelog

All notable changes to `opencode-bridge` are documented in this file.

## [0.3.0] — 2026-12-04

### Added

- **Session Markdown Export:** `opencode_manage_session` (`action: "export"`, app-only) with preview card, **Copy**, **Save `.md`** to `<cwd>/.opencode/exports/opencode-<session_id>.md`, and **Close**.
- **OpenCode Usage & Activity:** sessions, prompts, tokens, USD cost and quotas in _Models & Defaults_ (`experimental.session.stats` + `experimental.usage.limits`).
- **Roadmap history:** `docs/roadmaps/`.

### Changed

- Further backend modularization (`src/opencode/{models,export}.ts`). Git branch indicator deferred.

## [0.2.0] — 2026-12-02

### Added

- **Modular Architecture (`src/opencode/*`, `ui/*`):** split monolithic `opencode-client.ts` and `ui/panel.ts` / `ui/api.ts` into focused modules (`waiter.ts`, `jobs.ts`, `handoff.ts`, `types.ts`, `ui/api/{client,models,sessions}.ts`, `ui/components/*`, `ui/views/*`).
- **App-Only Session Management (`opencode_manage_session`):** added `rename`, `archive` / `unarchive`, `delete` (with confirmation), `reply_permission` (`once` / `reject`), `reconnect` (forced daemon rediscovery), `revert` (`session.revert` stage + commit), and `cancel_job`.
- **Daemon Health, Pagination & Cost Visibility:** live `Connected v2.x` / `Disconnected` indicator + **Reconnect** button in topbar, `cursor` / `next_cursor` pagination with **Load more…** and **Archived** filter, full workspace catalog via `client.project.list()`, and USD cost + token usage + context window bar.
- **PRO Orchestration UI:** per-message **Fork here** (`before_message_id`), safe **Revert**, live **Subagent Inspector** (`current_activity`, elapsed time, inspect child session, stop job), **Quick Prompt Presets** (built-in + custom persisted in `preferences.json`), `Cmd/Ctrl+Enter` submit, syntax-colored diff viewer (`+`/`-`/`@@`, zero `innerHTML`), copy buttons, failed message error banners, and optional `focus` input for **AI Summary → Chat**.
- **UI Test Suite & Formatting:** added `happy-dom` unit tests in `tests/ui/` (`dom-and-state.test.ts`, `components-and-detail.test.ts`), Prettier (`format` / `format:check`), and expanded live E2E coverage in `tests/e2e/opencode-live.test.ts`.
- **Shared Data Dir & `SKILL.md` v2:** `OPENCODE_BRIDGE_DATA_DIR` for sharing `preferences.json` between Antigravity IDE and `agy` CLI, plus `SKILL.md` guidance for `include_diff: false`, `search`, and `denied_permissions`.

### Fixed

- **Hardening (P0/P1):** non-destructive DOM patching in `session-detail.ts` (preserves focus, unsaved drafts, and open diff `<details>`), cold-start retry in `listModels()`, non-idempotent `session.prompt` retry isolation, secret redaction in `formatCompactDiff` and `summarizeSession`, `readonly` mode inference from `SessionInfo.permissions` across restarts, `bgHandoffGraceMs` enforcement on SSE `session.idle`, child subagent `permission.asked` / `form.created` resolution, atomic `PreferencesStore` writes with `mtimeMs` cache invalidation, and `boot()` workspace resolution order.

## [0.1.0] — 2026-12-01

### Added

- Initial release of `opencode-bridge` for Google Antigravity (`@modelcontextprotocol/server` v2, `@opencode/client` v2, `@modelcontextprotocol/ext-apps`).
- Zero-config local OpenCode 2.x daemon discovery, explicit `ses_...` multi-turn sessions, 7 model-visible MCP tools, 2 app-only UI tools (`opencode_set_defaults`, `opencode_summarize_session`), headless `PermissionRuleset` (`safe` / `readonly` / `auto`), and self-contained `dist/plugin/` packaging.
