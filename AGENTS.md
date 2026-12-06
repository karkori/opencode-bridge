# AGENTS.md — `opencode-bridge`

Guidelines for AI coding agents and human contributors working on this repository.

## Project Overview

`opencode-bridge` is an official **Google Antigravity** plugin (`plugin.json` + `mcp_config.json` + `SKILL.md` + MCP App UI) that bridges Antigravity to a local **OpenCode 2.x** daemon using:

- **MCP SDK v2:** `@modelcontextprotocol/server` (`McpServer`, `registerTool`, `registerResource`, `serveStdio`)
- **OpenCode 2.x Client:** `@opencode/client` (`OpenCode.make`, `@opencode/client/service`)
- **MCP Apps SDK:** `@modelcontextprotocol/ext-apps` (self-contained HTML panel bundled via `esbuild`)
- **Validation:** `zod` v4 + strict TypeScript (`strict: true`, `exactOptionalPropertyTypes: true`, `noUncheckedIndexedAccess: true`)

## Repository Layout

- `src/` — MCP v2 server (Node.js >= 20, ESM):
  - `config.ts` — optional env overrides, Zod validation, `redactSecrets()`
  - `logger.ts` — structured `stderr`-only logger with automatic secret redaction
  - `discovery.ts` — Zero-Config OpenCode 2.x daemon discovery (`$XDG_STATE_HOME/opencode/service.json`, loopback normalization, `/api/info` probe)
  - `security.ts` — `ses_...` & `cwd` validation, multi-slash `provider/model[#variant]` parser, model allow/block globs, headless `PermissionRuleset` & runtime `permission.asked` evaluation
  - `preferences.ts` — atomic persistent Bridge Defaults store (`preferences.json` inside `--data-dir=${PLUGIN_DATA}`)
  - `opencode-client.ts` + `opencode/` — typed `@opencode/client` facade (`types.ts`, `models.ts`, `waiter.ts`, `jobs.ts`, `handoff.ts`, `export.ts`, `timeline.ts`)
  - `formatters.ts` — compact message & bounded diff formatting, running-state detection (`activeMap` + `time.busy > time.idle`)
  - `ui-resource.ts` — serves `ui://opencode-bridge/panel.html` (`text/html;profile=mcp-app`)
  - `tools/` — 7 model-visible MCP tools + 4 app-only UI tools (`visibility: ["app"]`: `opencode_set_defaults`, `opencode_summarize_session`, `opencode_manage_session`, `opencode_session_timeline`)
  - `server.ts` / `index.ts` — `createBridgeServer()` factory and `stdio` entrypoint with graceful signal shutdown
- `ui/` — Browser MCP App UI with route navigation (`list | chat | new | settings`) (`panel.ts`, `api/`, `components/{markdown,popover,overflow-menu,sheet,toast,keyed-list,collapsible,model-picker,prompt-presets,subagent-inspector}.ts`, `views/{sessions-list,new-session,settings-view}.ts`, `views/chat/{header,timeline,composer,index}.ts`, `state.ts`, `dom.ts`, `panel.css`, type-checked via `tsconfig.ui.json`)
- `plugin/` — Versioned Antigravity plugin manifest, `mcp_config.json`, `assets/logo.svg`, and `skills/opencode/SKILL.md`
- `scripts/build-plugin.mjs` — `esbuild` packager generating the self-contained `dist/plugin/` bundle (no `node_modules`)
- `tests/unit/` — Vitest unit, in-memory MCP protocol, and bundled `stdio` smoke tests
- `tests/ui/` — Vitest + `happy-dom` unit tests for UI helpers, components, and non-destructive DOM patching
- `tests/e2e/` — Live multi-turn & session-management E2E tests against a running local OpenCode 2.x daemon

## Non-Negotiable Invariants

1. **Never write non-JSON-RPC output to `stdout`:** all diagnostic logging must go exclusively to `stderr` via `src/logger.ts`.
2. **Never leak secrets:** passwords, Basic/Bearer headers, and tokens from `service.json` or env vars must never appear in logs, tool outputs, or committed files.
3. **Never hardcode user paths or credentials:** keep the repo 100% portable across Windows, macOS, and Linux. Use `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` in `plugin/mcp_config.json`.
4. **Always require explicit `session_id` (`ses_...`):** never introduce implicit "last session" (`--continue` / `-c`) behavior.
5. **Preserve the 7-tool LLM surface:** keep model-visible tools focused and bounded at 7 (`opencode_list_models`, `opencode_list_sessions`, `opencode_create_session`, `opencode_prompt`, `opencode_session_status`, `opencode_fork_session`, `opencode_abort`). Any UI-only helper tool must declare `_meta: { ui: { visibility: ["app"] } }`.
6. **Keep OpenCode sessions non-mutated during handoff:** `opencode_summarize_session` uses `client.session.generate` (out-of-band) and must never invoke `/compact` or append messages to the session.
7. **Respect OpenCode 2.x API realities:**
   - Model IDs can contain multiple slashes and an optional `#variant` (e.g., `provider/org/team/model#high`) — split only on the first `/`.
   - `session.prompt` is asynchronous (`SessionInboxUser`); subscribe to SSE _before_ enqueuing and handle `permission.asked` / `form.created` so headless runs never hang.
   - UI iframe calls via `app.callServerTool` default to a 60s timeout — always enqueue UI prompts with `wait: false` and poll `opencode_session_status`.
   - Avoid `innerHTML` with untrusted content in `ui/panel.ts`; build DOM nodes safely via `textContent`.
8. **Avoid deprecated v1 packages:** never introduce `@modelcontextprotocol/sdk` or `@opencode-ai/sdk`.

## Commands & Verification Gate

Always run the full check suite before committing:

```bash
npm run check            # typecheck (Node + UI) + eslint + format:check + build + unit/UI tests + agy plugin validate --strict
```

Additional commands:

```bash
npm run typecheck        # tsc --noEmit && tsc -p tsconfig.ui.json --noEmit
npm run lint             # eslint src scripts tests ui
npm test                 # vitest run tests/unit tests/ui
npm run test:coverage    # vitest run --coverage tests/unit tests/ui (enforces V8 thresholds)
npm run test:e2e         # vitest run tests/e2e (requires running local OpenCode 2.x daemon)
npm run build            # builds dist/plugin/ (server.mjs + panel.html + plugin assets)
npm run validate:plugin  # agy plugin validate ./dist/plugin --strict
npm run inspect          # launch @modelcontextprotocol/inspector against the built bundle
```

## Local Plugin Reinstall & Reload

After modifying code, plugin manifests, skills, or UI assets:

```bash
npm run check
agy plugin install ./dist/plugin
```

Then restart/refresh the `opencode-bridge_mcp` MCP server in Antigravity (via **MCP Servers** or `RefreshMcpServers`), and reopen the **OpenCode** panel tab to pick up updated `panel.html` assets.

<!-- gitnexus:start -->

## GitNexus — Code Intelligence

This project is indexed by GitNexus as **opencode-bridge** (2509 symbols, 7318 relationships, 219 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only`. No `.gitnexus/run.cjs`? Bootstrap with `npx`, `bunx`, or `pnpm dlx`; e.g. `bunx gitnexus@latest analyze` (#1939).
> On query/context/impact/cypher object results, read staleness.status and branch/lastCommit. Re-analyze only for behind or diverged — current is clone HEAD, not main.

### Always Do

- **MUST run impact before code/config/test edits.** Use `impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`; report callers/processes/risk. Never substitute grep for graph analysis. Docs-only exempt.
- **MUST analyze changes before commit.** Run `detect_changes({scope: "all"})` or `node .gitnexus/run.cjs detect-changes --scope all --repo .`. `partial: true` or `truncated: true` is not a clean check — a zero means unseen, not unaffected; re-run it. For regression review, fetch target branch "main" from its remote; compute its merge base with the reviewed HEAD and pass that SHA to `detect_changes({scope: "compare", base_ref: "<merge-base SHA>"})` or `node .gitnexus/run.cjs detect-changes --scope compare --base-ref "<merge-base SHA>" --repo .`.
- MUST warn on HIGH/CRITICAL `risk` pre-edit; never use `riskSharedAxes` to waive a HIGH/CRITICAL `risk` warning. Compare File/symbol: MCP File omits axes; Graph-RAG expands File.
- **MUST treat `risk: UNKNOWN` as unresolved, not as low.** An empty caller set is not evidence the symbol is unused — it can also mean the callers are not resolvable by the index (plain-object property access, dynamic dispatch, cross-language calls). `impact` pairs `UNKNOWN` with a `riskNote` saying so. Confirm with a text search before treating the symbol as safe to change or delete; do not proceed on the strength of a zero.
- **MUST use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, or `impact` for blast radius, on read-only callers, dependencies, imports, or execution flow.** Graph first; text search only for empty/`UNKNOWN`/literals.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (source→sink flows; needs `analyze --pdg`).

### Never Do

- NEVER edit code/config/tests without MCP/CLI impact.
- NEVER ignore HIGH or CRITICAL risk warnings from impact analysis, and never read `UNKNOWN` as an all-clear — it means the walk could not answer, which is the one verdict that requires confirming by other means.
- NEVER rename symbols with find-and-replace — use `rename` with `dry_run: true`, review semantic spans and coverage, then apply with `dry_run: false` and its `plan_token`.
- NEVER commit before MCP/CLI graph change analysis.

### Resources

| Resource                                         | Use for                                  |
| ------------------------------------------------ | ---------------------------------------- |
| `gitnexus://repo/opencode-bridge/context`        | Codebase overview, check index freshness |
| `gitnexus://repo/opencode-bridge/clusters`       | All functional areas                     |
| `gitnexus://repo/opencode-bridge/processes`      | All execution flows                      |
| `gitnexus://repo/opencode-bridge/process/{name}` | Step-by-step execution trace             |

### CLI

| Task                                         | Read this skill file                               |
| -------------------------------------------- | -------------------------------------------------- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md`       |
| Blast radius / "What breaks if I change X?"  | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?"             | `.claude/skills/gitnexus-debugging/SKILL.md`       |
| Rename / extract / split / refactor          | `.claude/skills/gitnexus-refactoring/SKILL.md`     |
| Tools, resources, schema reference           | `.claude/skills/gitnexus-guide/SKILL.md`           |
| Index, status, clean, wiki CLI commands      | `.claude/skills/gitnexus-cli/SKILL.md`             |

<!-- gitnexus:end -->

## GitNexus environment (Windows)

- GitNexus is pinned to `1.6.13-rc.260` (LadybugDB `0.22.0`) because the Windows FTS/VECTOR extensions for the `0.18.x` core are no longer published.
- Do not downgrade to `1.6.12` or run `gitnexus update` / `npx gitnexus@latest` until `1.6.13` is stable.
- OpenSSL 3 DLLs live in `%USERPROFILE%\.lbdb\openssl3` and must be on `PATH`.
- Setup, verification, and troubleshooting: [`docs/gitnexus.md`](docs/gitnexus.md).
