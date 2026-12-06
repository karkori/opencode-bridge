# Security Model

OpenCode sessions started through the bridge run **headless**: nobody is there to click "allow". The bridge therefore enforces a deterministic permission policy so runs never hang and never exceed what you allowed.

← Back to [README](../README.md)

## Permission modes

Set the global ceiling with `OPENCODE_PERMISSION_MODE`. Individual sessions can request a stricter mode via `permission_mode` on `opencode_create_session`, but can never escalate above the ceiling.

| Mode             | Allows                                                    | Always denies                                                                                                                        |
| :--------------- | :-------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------- |
| `readonly`       | Reading and analysis                                      | Everything `safe` denies, plus `edit`, `shell`, and `execute`.                                                                       |
| `safe` (default) | Workspace edits and tools                                 | Interactive `question` prompts, `browser`, `external_directory`, sensitive files. Unexpected `permission.asked` events are rejected. |
| `auto`           | Auto-approves (`once`) any non-prohibited runtime request | Sensitive files, interactive questions, destructive shell commands.                                                                  |

**Sensitive files:** `*.env`, `*.env.*` (except `*.env.example`), `*.pem`, `*.key`, and SSH keys.

**Destructive commands** blocked in `auto` include `rm -rf /` or `~`, `git push --force` (without `--with-lease`), `git reset --hard`, `mkfs`, `dd if=`, fork bombs, and their Windows equivalents: `del /f/s/q`, `rd /s` on a drive root, `format`, `diskpart`, `Remove-Item -Recurse -Force`, `Clear-Disk`, and `bcdedit`.

## Workspace containment

`OPENCODE_ALLOWED_ROOTS` restricts every `cwd` accepted by `opencode_list_models`, `opencode_list_sessions`, and `opencode_create_session`. Paths are `realpath`-canonicalized first, so symlinks cannot escape an allowed root.

## Network containment

- Discovery only accepts **loopback** hosts by default.
- `OPENCODE_ALLOW_REMOTE=true` enables non-loopback hosts, which must use `https://`.
- `OPENCODE_REMOTE_TLS_SHA256` optionally pins the server certificate before any credentials are sent.
- Credentials embedded in URLs are always stripped and redacted.

## Model policy

`OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS` accept `*` wildcards; the blocklist wins. The policy is re-validated whenever `preferences.json` is loaded, so a stale default can never bypass it.

## Secret handling

- Diagnostics are written to `stderr` only; `stdout` carries JSON-RPC exclusively.
- A unified redaction registry scrubs explicit secrets, URL userinfo, auth headers, and common token patterns (`sk-`, `ghp_`, `AKIA`, JWTs, PEM blocks) from logs, tool output, and exports.

## Reporting a vulnerability

Please open a private security advisory on GitHub instead of a public issue.
