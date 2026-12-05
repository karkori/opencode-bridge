/**
 * Ultra-fast Antigravity `PreInvocation` hook.
 *
 * Contract (stdout JSON):
 * - `{}` when no session is actively running.
 * - `{ "injectSteps": [{ "systemMessage": { "systemMessage": "..." } }] }` otherwise.
 *
 * The hook deliberately imports only the lightweight synchronous reader and
 * never touches the OpenCode daemon, an HTTP client or the MCP SDK. Any failure
 * is fail-open: it prints `{}` so a hook can never block the user's chat turn.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatLiveStatusSystemMessage,
  readLiveStatusSync,
  resolveLiveStatusDataDir,
} from "../live-status.js";

const STDIN_DRAIN_TIMEOUT_MS = 50;

export interface PreInvocationInjectStep {
  systemMessage: {
    systemMessage: string;
  };
}

export interface PreInvocationOutput {
  injectSteps?: PreInvocationInjectStep[];
}

export interface BuildPreInvocationOptions {
  readonly nowMs?: number;
}

export interface RunPreInvocationCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: NodeJS.WritableStream;
}

/**
 * Pure builder shared by the CLI entrypoint and unit tests.
 * Returns `{}` immediately when the snapshot has no actively running session,
 * including when it only holds completed/failed/interrupted entries.
 */
export function buildPreInvocationOutput(
  dataDir: string,
  options: BuildPreInvocationOptions = {},
): PreInvocationOutput {
  const snapshot = readLiveStatusSync(dataDir, {
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  const hasRunningSession = Object.values(snapshot.sessions).some(
    (entry) => entry.status === "running",
  );
  if (!hasRunningSession) return {};
  const message = formatLiveStatusSystemMessage(snapshot, {
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
  });
  if (message === undefined) return {};
  return { injectSteps: [{ systemMessage: { systemMessage: message } }] };
}

/**
 * Consumes (and ignores) stdin without ever blocking the hook for long.
 * The hook contract is driven by the environment, not by stdin content, but
 * draining avoids EPIPE noise from hosts that pipe an invocation payload.
 */
function consumeStdin(stdin: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolveDrain) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        stdin.removeListener("data", onData);
        stdin.removeListener("end", finish);
        stdin.removeListener("error", finish);
        stdin.removeListener("close", finish);
        stdin.pause();
      } catch {
        // Best-effort cleanup only; the hook must never throw.
      }
      resolveDrain();
    };

    const onData = (): void => {
      // Payload content is intentionally ignored; stop reading immediately.
      finish();
    };

    try {
      if ((stdin as { readonly isTTY?: boolean }).isTTY === true) {
        finish();
        return;
      }
      if ((stdin as { readonly readableEnded?: boolean }).readableEnded === true) {
        finish();
        return;
      }
      stdin.setEncoding("utf8");
      stdin.on("data", onData);
      stdin.once("end", finish);
      stdin.once("error", finish);
      stdin.once("close", finish);
      timer = setTimeout(finish, STDIN_DRAIN_TIMEOUT_MS);
      stdin.resume();
    } catch {
      finish();
    }
  });
}

function writeJson(stdout: NodeJS.WritableStream, output: PreInvocationOutput): void {
  try {
    stdout.write(`${JSON.stringify(output)}\n`);
  } catch {
    // Nothing left to do; failing open is more important than reporting.
  }
}

/**
 * CLI runner used by `dist/pre-invocation-hook.mjs`.
 * Always writes one compact JSON line and never rejects.
 */
export async function runPreInvocationCli(options: RunPreInvocationCliOptions = {}): Promise<void> {
  const stdout = options.stdout ?? process.stdout;
  try {
    const stdin = options.stdin ?? process.stdin;
    await consumeStdin(stdin);
    const dataDir = resolveLiveStatusDataDir(options.env ?? process.env);
    writeJson(stdout, buildPreInvocationOutput(dataDir));
  } catch {
    // Fail-open: an unexpected error must not break Antigravity's turn.
    writeJson(stdout, {});
  }
}

function normalizeRealPath(value: string): string {
  try {
    return realpathSync(value);
  } catch {
    return resolve(value);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (typeof entry !== "string" || entry.length === 0) return false;
  try {
    const modulePath = normalizeRealPath(fileURLToPath(import.meta.url));
    const entryPath = normalizeRealPath(entry);
    return process.platform === "win32"
      ? modulePath.toLowerCase() === entryPath.toLowerCase()
      : modulePath === entryPath;
  } catch {
    return false;
  }
}

// Auto-execute only when run directly (source via tsx or bundled .mjs), never
// when imported by tests, the MCP server, or a library consumer.
if (isMainModule()) {
  void runPreInvocationCli();
}
