# Changelog

All notable changes to `opencode-bridge` are documented in this file.

## [1.4.0] — 2026-12-06

### Added

- **Release Automation (Phase 15.4):** added `.github/workflows/release.yml` to run full verification + V8 coverage, package `dist/plugin/` into `.tar.gz` and `.zip`, generate `SHA256SUMS.txt`, attest build provenance via `actions/attest-build-provenance`, and publish GitHub Releases on `v*` tags.
- **Live SSE Hub Wiring (Phase 15.3):** integrated `SseEventHub` into `OpenCodeBridgeService` (`subscribeLiveEvents`, `getLiveProjection`, live enrichment in `getSessionStatus`, automatic reset on daemon rediscovery and `close()`).
- **Tests:** added `tests/unit/fs-atomic.test.ts`, `tests/unit/phase15-tls-wiring.test.ts`, and `tests/unit/phase15-sse-hub-wiring.test.ts`.

### Changed

- **Unified Atomic Storage (Phase 15.1):** migrated `src/preferences.ts`, `src/telemetry.ts`, and `src/live-status.ts` to the shared `src/fs-atomic.ts` writer (`O_EXCL` + `O_NOFOLLOW` + `fstat` + Windows rename retries), eliminating 3× duplicated atomic-write code.
- **End-to-End TLS Pinning & CA Wiring (Phase 15.2):** wired `createPinnedTlsFetch` and `OPENCODE_REMOTE_CA_FILE` into `src/discovery.ts` (`probeServerInfo` + `DiscoveredEndpoint.fetch`) and `src/opencode/discovery-manager.ts` (`OpenCode.make({ fetch })`) so every remote HTTPS/SSE call enforces the pin/CA.

## [1.3.0] — 2026-12-06

### Added

- **Multiplexed SSE Event Hub (Phase 14 Wave 2 — Track D):** added ref-counted `SseEventHub` (`src/opencode/sse-hub.ts`) sharing a single `client.event.subscribe` stream across N listeners with live in-memory `SessionLiveProjection` tracking (`status`, `costUsd`, `activeJobCount`, `pendingPermissionCount`, `lastSeq`), error isolation, and exponential backoff reconnection.
- **TLS Pinning + Corporate CA Support (Phase 14 Wave 2 — Track E):** added `OPENCODE_REMOTE_CA_FILE` (`src/config.ts`, `.env.example`), `loadCaPemFile`, `ca` support in `verifyTlsCertificatePin`, and `createPinnedTlsFetch` with host:port pin caching (`src/discovery.ts`).
- **UI Inbox/Forms Indicators, Turn Shortcuts & `watch --ndjson` (Phase 14 Wave 2 — Track F):** rendered `Queue: N` and `Forms: N` pills in `ui/views/chat/header.ts`, added `Alt+ArrowUp` / `Alt+ArrowDown` turn navigation (`jumpChatTurn`) in `ui/views/chat/index.ts`, and added redacted `--ndjson` streaming to `src/watch.ts`.
- **Tests:** added 23 tests across `tests/unit/phase14-sse-hub.test.ts`, `tests/unit/phase14-tls-ca.test.ts`, `tests/unit/phase14-watch-ndjson.test.ts`, and `tests/ui/phase14-inbox-and-shortcuts.test.ts` (47 test files, 427 tests passing).

## [1.2.0] — 2026-12-06

### Added

- **Cost & Timeout Guardrail Parity (Phase 14 Track A):**
  - Added `--max-cost-usd` and `--timeout-ms` flags to `opencode-bridge watch` (`src/watch.ts`).
  - Added optional `max_cost_usd` enforcement to `opencode_session_status({ wait_ms })` (`src/tools/session-status.ts`, `src/opencode-client.ts`, `src/opencode/types.ts`, `src/opencode/waiter.ts`).
  - Rolled up descendant child subagent session spend into `SessionSupervisor` budget enforcement (`src/opencode/supervisor.ts`).
- **First-Class CLI & Diagnostics (Phase 14 Track B):**
  - Added `run --session-id <ses_...>` to resume an existing session and `run --ndjson` for redacted newline-delimited JSON progress streaming (`src/run-cli.ts`).
  - Added `panel_integrity` SHA-256 verification and `doctor --fix` data-dir remediation (`src/doctor.ts`).
- **Pro Workspace UI Productivity (Phase 14 Track C):**
  - Added live file filter search input and **"Copy all patches"** button in `ui/components/diff-drawer.ts`.
  - Added **Cache hit ratio** efficiency display in `ui/components/quota-cockpit.ts`.
  - Added **"Save as template"** action in `ui/views/new-session.ts` persisting the current workspace/model/agent/permission setup via `saveDefaults`.
- **Tests:** added `tests/unit/phase14-cost-parity.test.ts`, `tests/unit/phase14-cli-doctor.test.ts`, and `tests/ui/phase14-productivity.test.ts` (43 test files, 404 tests passing; V8 coverage 75.88% stmts / 64.43% branches / 72.07% funcs / 78.72% lines).

## [1.1.0] — 2026-12-06

### Added

- **V8 Coverage Gate in CI:** installed `@vitest/coverage-v8`, added `npm run test:coverage`, and enabled threshold enforcement (`lines/functions/statements >= 70%`, `branches >= 60%`) on `ubuntu-latest` / Node 22 in `.github/workflows/ci.yml`.
- **New unit test suites closing blind spots:** `tests/unit/workspace-extras.test.ts`, `tests/unit/worktrees.test.ts`, `tests/unit/tools-status-and-list.test.ts`, and `tests/unit/cli-doctor-run-tls.test.ts` (including ephemeral `node:tls` certificate pin verification and HTTP SSE doctor probe).
- **Shared atomic FS helper (`src/fs-atomic.ts`):** exclusive `"wx"` / `O_NOFOLLOW` + `fstat` atomic file writer with Windows rename retries.

### Changed

- **Cleaner MCP tool prefix (`opencode-bridge_mcp`):** shortened the MCP server key in `plugin/mcp_config.json` from `"opencode-bridge"` to `"mcp"` (`mcp_opencode-bridge_mcp_<tool>`, 24-char prefix), eliminating the `agy plugin validate --strict` (v1.5.25) tool-name length warning (0 warnings).
- **Telemetry & secret registry wiring:** activated `SecretRegistry` in `OpenCodeBridgeService` and connected `recordSseFallback()` and `recordTimeout()` in `SessionSupervisor`.
- **UI perf, a11y & CSS:** replaced `JSON.stringify(b)` in `ui/views/chat/timeline.ts` with a lightweight structural signature, upgraded `ui/components/overlay.ts` to a LIFO stack (`closeTopOverlay`), guarded `Enter` against IME `isComposing` in `ui/components/command-palette.ts`, restored focus and added failure feedback in `ui/dom.ts` clipboard fallback, and added `--z-*` layering tokens in `ui/panel.css`.
- **Tooling & docs:** added `no-restricted-imports` (Invariant #8) and `no-console` for `ui/` in `eslint.config.mjs`, enabled `forceConsistentCasingInFileNames` in `tsconfig.ui.json`, completed `.env.example`, updated `README.md` / `AGENTS.md` / `CLAUDE.md`, and repaired UTF-8 mojibake in `docs/roadmaps/005-event-driven-async-watch.md`.

### Fixed

- **Worktree `start_command` policy action:** fixed `src/opencode/worktrees.ts` to evaluate `start_command` under `action: "bash"` (matching `EXEC_ACTIONS` in `src/security.ts`) so non-destructive commands succeed in `auto` mode while destructive/secret-reading commands remain blocked.

## [1.0.1] — 2026-12-06

### Security

- **Worktree & shell hardening:** enforced `permissionMode` (`readonly` blocked), strict git branch validation (`assertValidGitBranchName`), `start_command` policy evaluation, `allowedRoots` checks, and `worktree.list` membership checks before removal (`src/opencode/worktrees.ts`, `src/security.ts`).
- **Prompt attachment & export/import hardening:** rejected non-`file:` URI schemes (anti-SSRF), blocked sensitive paths and out-of-root attachments, fixed Windows drive-letter regex (`src/opencode/waiter.ts`); blocked `save_to_file` in `readonly`, prevented file-level symlink overwrite via `lstat` + `O_NOFOLLOW`, made `importSessionTransfer` redaction depth fail-closed, stripped prototype-pollution keys, and enforced `buildSessionPermissions` on imported sessions (`src/opencode/export.ts`).
- **Discovery, integrity & redaction:** added `redirect: "error"` and malformed `service.json` guards in `src/discovery.ts`; made `verifyPanelHtmlIntegrity` fail-closed when `"panel.html"` is missing from `integrity.json` (`src/ui-resource.ts`); introduced `redactObjectStrings` pre-serialization so `Set-Cookie` values never corrupt JSON CLI output (`src/secrets.ts`, `src/watch.ts`, `src/run-cli.ts`, `src/doctor.ts`); stripped Unicode bidi overrides in `src/live-status.ts`; switched `.github/actions/opencode-delegate/action.yml` to a cryptographic heredoc delimiter.

### Fixed

- **Engine & Supervisor:** unblocked `delivery: "steer"` while a blocking `wait: true` prompt is waiting (`src/opencode-client.ts`); wired `abortSettleMs`, worktree rollback on `session.create` failure, `readonly` guards on `replyPermission("once")` and `revertSession(files: true)`, and `promptQueue` serialization for `runSessionCommand`; fixed cost-budget settlement races, `depth > 0` cascade aborts, `timeline` metadata preservation, `AggregateError`/`ENETUNREACH` connection detection, `telemetry` `toString`/`EBUSY` safety, dash-prefixed `--prompt` in `run-cli.ts`, and `autoStart: false` in `doctor.ts`.
- **MCP App UI:** cleared composer textarea after submit, transitioned to `chat` on empty session creation, stopped closing the active chat when deleting a different session, expanded `sessionDetailSignature`, split `head`/`older` timeline request generations, propagated `false` errors in `diff-drawer` / `quota-cockpit`, and wrapped `boot()` in `try/catch`.
- **Docs & Skill:** corrected `attachments` input schema in `plugin/skills/opencode/SKILL.md`, added `docs/DEEP_AUDIT_REPORT_v1.0.0.md` and `docs/roadmaps/006-v1.0.1-hardening-and-v1.1-evolution.md`.

## [1.0.0] — 2026-12-06

### Added

- **Fase 11 — Pro Workspace UI:** the panel now uses a dual-mode `.workspace-layout` container query — a persistent sessions rail plus a readable centred chat column at ≥780px, and the original compact single column in the Antigravity side pane. A `Ctrl/Cmd+K` command palette jumps between sessions, workspaces, models, presets, session templates and quick actions (_New_, _Fork_, _Abort_, _Export_, _Compact_, _Settings_, _Health_).
- **Diff Review Drawer:** files grouped by directory with `+N/-M` counts, textContent-only patch rendering, _Copy patch_, and an explicit preview + confirmation step before reverting.
- **Transcript Navigator (`F9`):** in-session search and _Tools_/_Diffs_/_Errors_ filters with a turn minimap that jumps to the matching message.
- **Context & Quota Cockpit:** token/cache breakdown, context-window gauge, rolling/weekly/monthly quota meters, and an explicit `/compact` quick action.
- **Subagent Explorer:** non-destructive breadcrumb navigation across child sessions without leaving the parent chat.
- **Session templates:** `opencode_set_defaults({ session_templates })` persists reusable `workspace + model + agent + permission_mode` presets in `preferences.json`; invalid or policy-blocked models are dropped on load. Templates appear in Settings and as pills in `+ New`.
- **`opencode-bridge doctor [--json]`:** read-only diagnostics for Node, data-dir writability, daemon discovery, OpenCode 2.x version and the SSE stream, plus an app-only `opencode_manage_session({ action: "health" })` action that renders the same redacted report in Settings.
- **`opencode-bridge run [--json]`:** headless one-shot delegation with `--cwd`, `--prompt`/`--prompt-file`, `--model`, `--agent`, `--permission-mode`, `--max-cost-usd`, `--timeout-ms`, `--worktree`, `--no-diff` and an official GitHub Action (`opencode-delegate`).
- **Platform hardening:** multi-daemon failover (`OPENCODE_REMOTE_URLS`), optional SHA-256 certificate pinning (`OPENCODE_REMOTE_TLS_SHA256`), `dist/integrity.json` verified by `src/ui-resource.ts` at runtime, and strictly opt-in local telemetry (`OPENCODE_TELEMETRY_ENABLED`, default `false`) recording aggregate tool/error/timeout/SSE-fallback counters only.

### Changed

- `defineBridgeTool` records sanitized telemetry counters when (and only when) the store is enabled, with no disk I/O while disabled.
- `src/index.ts` branches `doctor` and `run` before `serveStdio()`; `watch` and pure MCP stdio mode are unchanged.

## [0.6.0] — 2026-12-06

### Added

- **Fase 9 — `DiscoveryManager` (`src/opencode/discovery-manager.ts`):** endpoint discovery and client lifetime are centralized with single-flight rediscovery (N concurrent callers that hit a restarted daemon share one `discoverOpenCodeEndpoint` call), generation-tagged clients and active-operation refcounts so a stale operation can never invalidate a client installed by a newer discovery, plus clean `knownSecrets` bookkeeping.
- **Structured connection classification:** `isConnectionError` now walks nested `cause` chains (up to depth 4) matching `error.code` / `cause.code` against `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `EAI_AGAIN`, `ENOTFOUND` and the `UND_ERR_*` transport codes, falling back to conservative message checks only when no code exists.
- **Per-session prompt serialization (`src/opencode/session-queue.ts`):** `SessionOperationQueue` serializes same-`session_id` prompts strictly FIFO (no clobbered `switchModel`/`switchAgent` pre-flight or crossed waiters) while different sessions stay fully parallel; drained keys are removed automatically.
- **`watch --quiet` / `-q`:** suppresses per-step `[watch]` milestone lines on `stderr` while still updating `live-status.json` and printing the final redacted summary on `stdout`. Default milestone output is unchanged.
- **Fase 10 — advanced `opencode_prompt`:** optional `request_id` (`SessionPromptInput.id` for idempotent retries), `delivery: "steer" | "queue"`, structured `attachments` (`files` as `file://` URIs, `skills`, `agents`) and `max_cost_usd`. The cost guardrail warns at 80% and preventive cascade-aborts the session tree at 100%, returning `cost_limit_exceeded: true`.
- **Fase 10 — complete status/abort surface:** `opencode_session_status` now reports queued inbox items, pending forms, grandchild subagent permissions, agent TODOs and a workspace VCS snapshot; `opencode_abort` cancels queued inbox items and pending forms across the session tree before interrupting.
- **Fase 10 — Git worktree isolation:** `opencode_create_session({ worktree })` creates a worktree first and binds the session to it, plus new app-only `worktree_list`, `worktree_create`, `worktree_remove` and `move_session` actions in `opencode_manage_session` for conflict-free parallel sessions.
- **Fase 10 — app-only workspace UX actions:** `list_commands`, `list_skills`, `find_files`, `run_command`, `import` (`session.import`) and `mark_viewed` power slash/`@file` autocomplete, read receipts and session transfer without expanding the 7 model-visible tools.
- **Fase 10 — UI workflow upgrades:** unread badges (`time.viewed`), agent TODO popover + VCS chip, per-turn cost/token badges, "Retry with model…" (fork + replay through a `opencode:retry-turn` event) and `/command` + `@file` keyboard autocomplete with a Steer/Queue delivery toggle.
- **Fase 10 — Handoff & Export 2.0:** `opencode_summarize_session` prefers a bounded read-only `session.context` transcript with `experimental.generate.text` (explicit model + abort budget), falling back to `session.generate` and then a compact transcript; `session.import` performs deep redaction of transfer payloads.

### Changed

- **Backend decomposition:** `formatters.ts` is now a thin barrel over `truncation.ts`, `diff-formatter.ts` and `session-presenter.ts`; the 11 MCP tools share `defineBridgeTool` (`src/tools/helpers.ts`) with `destructiveHint: true` correctly set on `abort` and `manage-session`.
- **Catalog and I/O efficiency:** `listModelsCatalog` uses a short TTL cache keyed by client/cwd/filters and the model allow/block policy (invalidated on rediscovery/reconnect), `jobs.ts` loads child activities with bounded parallelism while consuming `experimental.job.updated`, `handoff.ts` runs under an `AbortSignal` timeout, and `timeline.ts` enforces a byte budget and skips empty pages.
- **UI accessibility and performance (WCAG AA):** keyboard-navigable session cards, focus traps with restoration for popover/sheet/overflow menus, `aria-live` timeline/toasts, visible focus rings and reduced-motion support; O(n) memoized Markdown rendering, smart polling with `document.hidden` pause + exponential backoff, and selective topbar/banner/timeline patching that distinguishes historical prepends from new appends.

## [0.5.1] — 2026-12-05

### Added

- **Roadmap 005 — event-driven async watch:** `SessionSupervisor` state machine (`connecting → watching → handoff_grace → settled`) with a single `settleOnce` terminal transition, shared SSE subscription with watchdog/backoff and durable `session.log` replay, plus a deterministic Tier-1 milestone engine (`planning → editing → testing → verifying`) with 45 s cooldown and zero LLM cost.
- **Non-blocking `server.mjs watch` CLI:** enqueue with `opencode_prompt({ wait: false })`, run `node dist/server.mjs watch <ses_id...> [--all | --any] [--json] [--data-dir=…] [--permission-mode=safe|readonly]` as an Antigravity background task, and wake the conversation with a redacted final summary — no 600 s MCP cap and no polling. Handles `SIGINT`/`SIGTERM` cleanly (`130`) across Windows, macOS and Linux.
- **`live-status.json` + `PreInvocation` hook:** atomic, TTL-capped and fully redacted per-session snapshots written by `watch`/the supervisor and read synchronously (<10 ms) by the bundled `pre-invocation-hook.mjs`, which injects a concise 1–3 line `systemMessage` only while at least one session is actively `running` and stays silent (`{}`) once all sessions have settled.
- **Passive live progress in the panel and tools:** `opencode_session_status` / `opencode_list_sessions` expose `live_phase` and `latest_milestone` for running sessions from the local snapshot (zero extra daemon calls), and the UI shows the live milestone bar in the session list and chat header.
- **`SKILL.md` v3:** documents when to use blocking prompts, non-blocking `watch` mode, and the `opencode_session_status({ wait_ms })` fallback.
- **Windows CI LF normalisation:** `.gitattributes` enforces `eol=lf` at checkout so Prettier's `format:check` passes on `windows-latest`.

### Changed

- **`SKILL.md` v3.1 — session hygiene:** one coherent task per session — reuse the exact `session_id` for direct follow-ups, start a fresh session for unrelated tasks or parallel tracks, and always pass `--data-dir` to `watch` so the hook reads the same live snapshot.
- **GitNexus git hooks docs:** `docs/gitnexus.md` documents `post-commit`, `post-merge`, `post-checkout` and `post-rewrite` hooks for event-driven incremental reindexing, including new-clone setup.

### Fixed

- **Node 20 runtime:** a guarded `Promise.withResolvers` polyfill (`src/polyfills.ts`) loads before `@opencode/client`, so `watch`/SSE works on Node 20 as well as Node 22/24.
- **Windows CI 8.3 paths:** `tests/unit/security.test.ts` uses `realpathSync.native`, so short temp paths (`RUNNER~1` vs `runneradmin`) match canonical paths on `windows-latest`.
- **Watch hint & stale live entries:** `opencode_prompt({ wait: false })` returns a ready-to-run `watch` command with the resolved `--data-dir`, and `opencode_session_status` / `opencode_list_sessions` auto-reconcile `live-status.json` entries left `running` after the daemon settled.
- **GitGuardian synthetic fixture hygiene:** secret-shaped test tokens are assembled dynamically instead of being committed as contiguous literals.
- **Build packaging:** `scripts/build-plugin.mjs` now bundles and verifies `dist/pre-invocation-hook.mjs` and validates `hooks.json` as part of `npm run check`.

## [0.5.0] — 2026-12-05

### Added

- **Unified secret registry (`src/secrets.ts`):** explicit secrets (including short, JSON-escaped, URL- and form-encoded variants), URL userinfo, Basic/Bearer headers, `x-api-key`/`cookie`/`set-cookie`, and common credential shapes (`sk-`, `ghp_`, `github_pat_`, `AKIA`/`ASIA`, Slack, JWT, PEM blocks) are redacted across discovery, logs, diffs, timelines, handoffs, exports and the permission waiter.
- **Workspace containment (`OPENCODE_ALLOWED_ROOTS`):** every `cwd` accepted by `opencode_list_models`, `opencode_list_sessions` and `opencode_create_session` is canonicalized with `realpath` and must resolve inside a configured root; symlinks cannot escape containment.
- **Remote discovery policy (`OPENCODE_ALLOW_REMOTE`):** loopback-only by default; non-loopback hosts require explicit opt-in and `https://`. URL userinfo is stripped before logging or headers, `service.json` reads are size-capped and validated with a real `/api/info` probe.
- **OS-native durable defaults:** `%LOCALAPPDATA%\opencode-bridge` on Windows, `~/Library/Application Support/opencode-bridge` on macOS, and `$XDG_STATE_HOME/opencode-bridge` on Linux (standalone runs), with non-destructive migration from `~/.local/state/opencode-bridge`.
- **Multi-OS CI:** GitHub Actions matrix (`windows-latest`, `macos-latest`, `ubuntu-latest` × Node 20/22/24) runs typecheck, lint, format check, build, unit/UI/stdio smoke tests, version/artifact checks and optional `agy plugin validate --strict`.
- **Critical-path coverage:** `waiter.ts` edge cases, `handoff.ts`, `export.ts`, `jobs.ts`, `models.ts`, `ui-resource.ts`, `ui/api/*` polling/races, the navigation router, and expanded bundled stdio smoke assertions.

### Changed

- **Headless hardening (`src/security.ts`):** one canonical action vocabulary (`bash`, `write`, `patch`, `**`) shared by the permission ruleset, `readonly` inference and the runtime evaluator; sensitive-file read detection (`cat .env`, `printenv`, `curl -d @.env`, `.npmrc`, `.aws/credentials`, `.git-credentials`) and Windows destructive-command blocking (`del /f/s/q`, `rd /s`, `format`, `diskpart`, `Remove-Item -Recurse -Force`, `Clear-Disk`, `bcdedit`).
- **Atomic preferences writes:** temp file + `fsync` + rename with `EPERM`/`EBUSY` backoff, temporary cleanup on failure, `schema_version`, `0600`/`0700` modes and mtime caching.
- **Strict TS/ESLint:** UI tsconfig aligned with Node (`exactOptionalPropertyTypes`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`), `no-floating-promises`, `no-restricted-properties` banning `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`, and opt-in coverage thresholds (70% lines/functions/statements, 60% branches).
- **Export & panel safety:** export filenames sanitized, `.opencode/exports` checked with `realpath` against symlink escapes, full cursor pagination fallback, bounded Markdown preview; the panel resource declares empty CSP domains, caps HTML at 5 MB, rejects symlinks and falls back safely.
- **Persisted model policy:** `default_model` is revalidated against `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS` when `preferences.json` loads and dropped with a warning if no longer permitted.
- **Release versioning:** `0.5.0` is injected from `package.json` into `server.mjs` and `panel.html`; `plugin/plugin.json` and `package-lock.json` stay in sync.

### Fixed

- **Windows first-class hardening:** drive-letter case comparison, NTFS alternate data stream rejection, UNC rejection, long-path-safe `realpath` handling, `%LOCALAPPDATA%` state resolution, and clean stdio shutdown using `process.exitCode` instead of relying on POSIX `SIGTERM` semantics.
- **Discovery/export robustness:** stale `service.json` registrations are never reported as running, malformed/oversized JSON is ignored, and export pagination no longer silently truncates a transcript at one page.

## [0.4.0] — 2026-12-05

### Added

- **App-only Timeline API (`opencode_session_timeline`):** `src/opencode/timeline.ts` preserves reasoning blocks, tool call status/duration/output, shell output, and compaction summaries with secret redaction and cursor pagination.
- **Chat-first Session View & Foundation Components:** safe zero-`innerHTML` Markdown renderer, keyed DOM reconciliation (no flicker on 2.5s polling), collapsible reasoning & tool steps per turn, sticky header + `⋯` overflow menu, sticky bottom composer (`Enter` sends, `Shift+Enter` newline, `Queue` + `Stop` while running), optimistic user bubble, toast notices, and export/confirm sheets.
- **Reusable Model & Agent Picker Popovers:** searchable provider-grouped model picker with inline effort selector, replacing the 4-select grids across chat, new session, and settings.

### Changed

- **Navigation & Topbar:** replaced the 3-tab bar with route navigation (`list | chat | new | settings`), a clickable **OpenCode** brand home, explicit **← Back** headers in Chat/Settings/New, and a 1-line topbar (`+ New`, `⚙`, Refresh).
- **Composer-first New Session:** prompt-first layout with workspace/model/permission chips and optimistic transition into chat.
- **Simplified Sessions List:** 2-line rows with `Needs attention / Running / Today / Earlier` sections, `Filters ▾` popover with active count badge, and per-row `⋯` quick actions.
- **Consolidated Settings View:** unified Defaults, Prompt presets, Usage & activity, and a collapsed-by-default compact `Models (N)` catalog.
- **Single-source versioning (`0.4.0`):** `package.json` is the canonical version and `esbuild` injects it into `server.mjs` and `panel.html`; the build fails if `plugin/plugin.json` drifts. The bundled stdio smoke test now exercises `initialize`, `tools/list`, and `resources/read` against the real compiled panel.
- **Timeout alignment:** `OPENCODE_PROMPT_TIMEOUT_MS` and `opencode_prompt.timeout_ms` cap at `540000` ms to stay inside `plugin/mcp_config.json`'s `timeoutSeconds: 600` host limit; `parsePositiveInt` rejects partial numbers and permission/log enums are case-insensitive.
- **Docs sync:** README and AGENTS describe the v0.4 Chat-first navigation, 4 app-only tools (including `opencode_session_timeline` and `export`), the 540s timeout ceiling, and Windows/macOS/Linux support.

### Fixed

- **Waiter reliability (`src/opencode/waiter.ts`):** permission replies are retried on transient failures instead of being marked handled prematurely; execution errors always pass through `redactSecrets`; enqueue failures clean up SSE subscriptions and timers.
- **Models catalog (`Providers (0)`):** `provider.list` cold-start retries plus provider synthesis from `models[].provider` keep provider groups populated when the daemon returns a partial catalog.
- **UI races:** request-generation tokens in session detail/list/search/timeline prevent stale responses from overwriting newer state or clearing loading flags; per-session state isolates drafts and diff expansions.
- **`app.ontoolresult` guard:** unrelated MCP tool results no longer wipe `state.sessions`, and `app.ontoolinput` no longer forces a full re-render that steals composer focus.
- **Build hygiene:** `npm run check` builds `dist/plugin/` before running tests (clean-clone safe), and the build refuses empty/small UI bundles while the smoke test rejects the fallback placeholder `panel.html`.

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
