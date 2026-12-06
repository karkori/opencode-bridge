# Configuration

`opencode-bridge` works with **zero configuration** on Windows, macOS, and Linux: it discovers your local OpenCode 2.x daemon automatically. Everything below is optional.

← Back to [README](../README.md)

## Daemon discovery

On startup the bridge looks for OpenCode's service state file and authenticates with the credentials it contains:

1. `OPENCODE_BASE_URL` (+ `OPENCODE_USERNAME` / `OPENCODE_PASSWORD`), if set.
2. `OPENCODE_SERVICE_FILE`, if set.
3. `$XDG_STATE_HOME/opencode/service.json` (fallback `~/.local/state/opencode/service.json`), or the platform-native OpenCode service location on Windows.

The daemon is health-checked via `/api/info`, `0.0.0.0` is normalized to `127.0.0.1`, and the bridge rediscovers the daemon automatically if it restarts. Set `OPENCODE_AUTO_START=true` to start `opencode serve --service` when no daemon is running.

## Environment variables

A commented template lives in [`.env.example`](../.env.example).

### Connection

| Variable                     | Default                                 | Description                                                                                      |
| :--------------------------- | :-------------------------------------- | :----------------------------------------------------------------------------------------------- |
| `OPENCODE_BASE_URL`          | _(auto-discovered)_                     | Explicit OpenCode server URL.                                                                    |
| `OPENCODE_USERNAME`          | `opencode`                              | HTTP Basic username when using `OPENCODE_BASE_URL`.                                              |
| `OPENCODE_PASSWORD`          | _(from `service.json`)_                 | HTTP Basic password when using `OPENCODE_BASE_URL`.                                              |
| `OPENCODE_SERVICE_FILE`      | `$XDG_STATE_HOME/opencode/service.json` | Custom path to OpenCode's service state file.                                                    |
| `OPENCODE_AUTO_START`        | `false`                                 | Auto-start `opencode serve --service` if no daemon is active.                                    |
| `OPENCODE_ALLOW_REMOTE`      | `false`                                 | Allow non-loopback hosts. Remote hosts must use `https://`. See [Security](./security.md).       |
| `OPENCODE_REMOTE_URLS`       | _(empty)_                               | Comma-separated failover URLs (non-loopback requires `OPENCODE_ALLOW_REMOTE=true` + `https://`). |
| `OPENCODE_REMOTE_TLS_SHA256` | _(empty)_                               | Optional 64-hex SHA-256 certificate pin, verified before credentials are sent over `https://`.   |

### Models & permissions

| Variable                   | Default   | Description                                                                                   |
| :------------------------- | :-------- | :-------------------------------------------------------------------------------------------- |
| `OPENCODE_ALLOWED_MODELS`  | _(all)_   | Comma-separated allowlist with `*` wildcards, e.g. `github-copilot/*,opencode-go/deepseek-*`. |
| `OPENCODE_BLOCKED_MODELS`  | _(none)_  | Comma-separated blocklist with `*` wildcards. Takes precedence over the allowlist.            |
| `OPENCODE_PERMISSION_MODE` | `safe`    | Headless permission ceiling: `safe`, `readonly`, or `auto`. See [Security](./security.md).    |
| `OPENCODE_ALLOWED_ROOTS`   | _(empty)_ | Comma-separated absolute workspace roots. Every `cwd` must resolve inside one of them.        |

### Limits, logging & telemetry

| Variable                     | Default  | Description                                                                                                                     |
| :--------------------------- | :------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCODE_PROMPT_TIMEOUT_MS` | `300000` | Max wait per `opencode_prompt` call (`5000`–`540000` ms, inside the host's 600 s MCP timeout). Never aborts OpenCode on expiry. |
| `OPENCODE_MAX_DIFF_CHARS`    | `12000`  | Max characters returned in compact session diffs.                                                                               |
| `OPENCODE_MAX_MESSAGE_CHARS` | `8000`   | Max characters per message excerpt / summary.                                                                                   |
| `OPENCODE_LOG_LEVEL`         | `info`   | `error` \| `warn` \| `info` \| `debug`. Logs go to `stderr` only.                                                               |
| `OPENCODE_TELEMETRY_ENABLED` | `false`  | Opt-in local aggregate counters in `telemetry.json`. Zero disk I/O while disabled.                                              |

### Data directory

| Variable                   | Default                       | Description                                                                                     |
| :------------------------- | :---------------------------- | :---------------------------------------------------------------------------------------------- |
| `OPENCODE_BRIDGE_DATA_DIR` | `--data-dir` / OS-native path | Where `preferences.json` is stored. Use it to share defaults between the IDE and the `agy` CLI. |

## Bridge Defaults (`preferences.json`)

Defaults set in the panel's **Settings** view (model/effort, agent, permission mode, prompt presets) are persisted atomically to `preferences.json`. Resolution order:

1. `OPENCODE_BRIDGE_DATA_DIR` (a leading `~` is expanded)
2. `--data-dir` — the Antigravity plugin passes `--data-dir=${PLUGIN_DATA}`
3. OS-native state directory for standalone runs:

| OS      | Path                                                                            |
| :------ | :------------------------------------------------------------------------------ |
| Windows | `%LOCALAPPDATA%\opencode-bridge\`                                               |
| macOS   | `~/Library/Application Support/opencode-bridge/`                                |
| Linux   | `$XDG_STATE_HOME/opencode-bridge/` (fallback `~/.local/state/opencode-bridge/`) |

Writes use `fsync` + rename (with retries for Windows AV/indexer locks) and `0600`/`0700` permissions. The pre-v0.5 state directory is read once and migrated non-destructively.
