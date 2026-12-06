# Standalone CLI & CI

Besides the MCP server, the compiled bundle `dist/plugin/dist/server.mjs` exposes three subcommands that work without Antigravity.

← Back to [README](../README.md)

## `doctor`

```bash
node dist/plugin/dist/server.mjs doctor [--json]
```

Read-only diagnostics: Node.js version, data-dir writability, daemon discovery, OpenCode 2.x version, the SSE `/api/event` stream, and bundled hooks.

## `run`

```bash
node dist/plugin/dist/server.mjs run \
  --cwd . \
  --prompt "Add unit tests for src/security.ts" \
  --permission-mode safe \
  --max-cost-usd 0.50 \
  --json
```

Headless one-shot delegation. Options: `--cwd`, `--prompt` / `--prompt-file`, `--model`, `--agent`, `--permission-mode readonly|safe|auto`, `--max-cost-usd`, `--timeout-ms`, `--worktree`, `--no-diff`, `--session-id`, `--data-dir`, `--json` / `--ndjson`.

| Exit code | Meaning                       |
| :-------- | :---------------------------- |
| `0`       | Completed                     |
| `1`       | Failed, aborted, or timed out |
| `2`       | Usage error                   |

## `watch`

```bash
node dist/plugin/dist/server.mjs watch ses_abc123 [--any | --all] [--json]
```

Event-driven SSE supervisor for one or more background sessions. Streams redacted milestones and updates `live-status.json`, which the plugin's `PreInvocation` hook uses to surface progress in Antigravity.

## GitHub Action

`run` is wrapped by the composite action [`.github/actions/opencode-delegate`](../.github/actions/opencode-delegate/action.yml):

```yaml
- uses: ./.github/actions/opencode-delegate
  with:
    prompt: "Review this pull request for security issues"
    permission_mode: readonly
    max_cost_usd: "1.00"
    opencode_password: ${{ secrets.OPENCODE_PASSWORD }}
```

Inputs: `prompt` (required), `cwd`, `model`, `agent`, `permission_mode` (`safe` or `readonly`), `allowed_models`, `blocked_models`, `max_cost_usd`, `timeout_ms`, `opencode_base_url`, `opencode_password`. Outputs: `status` and `result_json` (redacted).
