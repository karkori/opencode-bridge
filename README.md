<div align="center">

<img src="plugin/assets/logo.svg" alt="OpenCode Bridge" width="88" />

# OpenCode Bridge

**Delegate work from Google Antigravity to any model you have in OpenCode — without leaving the chat.**

[![CI](https://github.com/karkori/opencode-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/karkori/opencode-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![OpenCode 2.x](https://img.shields.io/badge/OpenCode-2.x-black)
![MCP v2](https://img.shields.io/badge/MCP-v2-6E56CF)

</div>

---

OpenCode Bridge is a native [Google Antigravity](https://antigravity.google) plugin that connects Antigravity to your local [OpenCode 2.x](https://opencode.ai) daemon. Antigravity's agent can then hand off coding tasks, reviews, and second opinions to whatever providers and models you've configured in OpenCode, and keep long, multi-turn sessions going across conversations.

## Why

- **Use every model you already pay for.** Copilot, DeepSeek, local models, anything OpenCode supports — straight from Antigravity.
- **Real sessions, not one-shot calls.** Each conversation targets an explicit `ses_...` id, so you can continue, fork, or resume it later from Antigravity or OpenCode.
- **Safe by default.** Headless runs follow a strict permission policy, never touch secrets, and can't hang waiting for an approval.
- **Zero config.** The daemon is discovered and authenticated automatically on Windows, macOS, and Linux.

## Features

|                          |                                                                                                     |
| :----------------------- | :-------------------------------------------------------------------------------------------------- |
| 💬 **`/opencode` skill** | Ask in natural language; the agent picks the right tool.                                            |
| 🖥️ **OpenCode panel**    | Browse sessions, chat, queue prompts, review diffs, and manage defaults in Antigravity's side pane. |
| 🔁 **Context handoff**   | Summarize an OpenCode session back into Antigravity without modifying its history.                  |
| ⏱️ **Long tasks**        | SSE streaming with progress keepalives; timeouts return `running` instead of killing the job.       |
| 🛡️ **Guardrails**        | `readonly` / `safe` / `auto` modes, workspace roots, model allow/block lists, secret redaction.     |
| 🤖 **CLI & CI**          | `doctor`, `run`, and `watch` subcommands plus a GitHub Action for headless delegation.              |

## Quick start

**Requirements:** Node.js 20+, OpenCode 2.x running locally (OpenCode Desktop or `opencode service start`), and the Antigravity CLI (`agy`).

```bash
git clone https://github.com/karkori/opencode-bridge.git
cd opencode-bridge
npm ci && npm run build
agy plugin install ./dist/plugin
```

Then refresh the `opencode-bridge_mcp` server under **MCP Servers** in Antigravity (or restart it).

> [!TIP]
> Prebuilt bundles are attached to every [GitHub Release](https://github.com/karkori/opencode-bridge/releases). Extract the archive and run `agy plugin install ./plugin`.

Check that everything is wired up:

```bash
node dist/plugin/dist/server.mjs doctor
```

## Usage

### From the chat

```text
/opencode list the models available for this workspace
/opencode review src/opencode-client.ts in readonly mode
Continue that OpenCode session and add tests for the timeout edge cases
Fork that session and try an alternative approach
```

If you don't name a model, the session uses your pinned **Bridge Default** (set in the panel) or OpenCode's own default.

### From the panel

Open **OpenCode** from the side pane (**Plugins › OpenCode**) or the left sidebar to list sessions, chat with them, start new ones, and set your default model, agent, and permission mode.

## Documentation

| Guide                                    | Contents                                                    |
| :--------------------------------------- | :---------------------------------------------------------- |
| [Tools & panel](./docs/tools.md)         | The 7 MCP tools, app-only tools, and the panel views.       |
| [Configuration](./docs/configuration.md) | Daemon discovery, environment variables, Bridge Defaults.   |
| [Security](./docs/security.md)           | Permission modes, workspace/network containment, redaction. |
| [CLI & CI](./docs/cli.md)                | `doctor`, `run`, `watch`, and the GitHub Action.            |
| [Changelog](./CHANGELOG.md)              | Release history.                                            |

## How it works

```mermaid
flowchart LR
  A["Antigravity<br/>chat · panel"] -- "MCP (stdio)" --> B["opencode-bridge"]
  B -- "HTTP + SSE" --> C["OpenCode 2.x daemon"]
  C --> D["Your providers & models"]
```

The bridge is a single self-contained bundle (no `node_modules`): an MCP v2 server, the `/opencode` skill, and an MCP App panel. It talks to OpenCode through the official `@opencode/client`.

## Terms of Service & compliance

`opencode-bridge` is designed to operate strictly within Google Antigravity's official extension model:

- **One-way delegation from inside Antigravity:** The plugin runs inside the official Google Antigravity client via the standard Antigravity Plugin and MCP v2 specifications. It does **not** expose Antigravity quotas or models to external harnesses (it is the opposite of unofficial auth proxies that route Google subscriptions into third-party agents).
- **Zero Google credential handling:** The bridge never reads, extracts, or forwards Google OAuth tokens, never patches the Antigravity binary, and never wraps `agy` in an external agent loop. It only communicates with your configured OpenCode daemon.
- **Third-party provider terms & privacy:** You are responsible for complying with the terms of service and data-retention policies of any plan or provider you connect through OpenCode (e.g., OpenCode Go, API keys, or free-tier models). Avoid sending proprietary code to models or accounts whose privacy settings do not match your workspace policy.

## Troubleshooting

<details>
<summary><b>"No running OpenCode 2.x background service was found"</b></summary>

Open OpenCode Desktop or run `opencode service start`, then check with `opencode service status`. Alternatively set `OPENCODE_AUTO_START=true`.

</details>

<details>
<summary><b>A prompt returned <code>status: "running"</code></b></summary>

The turn took longer than `timeout_ms` (max 540 s). OpenCode keeps working — check progress with `opencode_session_status` or stop it with `opencode_abort`.

</details>

<details>
<summary><b>"Model rejected by policy"</b></summary>

Run `opencode_list_models` and review `OPENCODE_ALLOWED_MODELS` / `OPENCODE_BLOCKED_MODELS`.

</details>

<details>
<summary><b>Changes don't show up in Antigravity</b></summary>

Rebuild and reinstall (`npm run build && agy plugin install ./dist/plugin`), refresh `opencode-bridge_mcp` in **MCP Servers**, and reopen the **OpenCode** panel tab.

</details>

## Contributing

```bash
npm ci
npm run check      # typecheck · lint · format · build · tests · plugin validation
npm run test:e2e   # live tests against a running OpenCode 2.x daemon
npm run inspect    # explore tools with the MCP Inspector
```

Read [AGENTS.md](./AGENTS.md) for architecture notes and the project's invariants before opening a pull request.

## License

[MIT](./LICENSE)

<sub>OpenCode Bridge is an independent project and is not affiliated with or endorsed by Google or OpenCode.</sub>
