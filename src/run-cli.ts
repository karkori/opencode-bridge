/**
 * `opencode-bridge run` — headless, one-shot delegation to a local OpenCode 2.x
 * daemon.
 *
 * The command deliberately goes through `OpenCodeBridgeService` (rather than a
 * bespoke HTTP client) so model allow/block lists, allowed roots, headless
 * permission rules and prompt waiting behave exactly like the MCP tools.
 *
 * stdout carries only the redacted summary; every diagnostic goes to stderr.
 */
import "./polyfills.js";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { type BridgeConfig, type PermissionMode, loadConfig, redactSecrets } from "./config.js";
import type { CompactDiffSummary, DeniedPermissionRecord } from "./formatters.js";
import { LiveStatusStore } from "./live-status.js";
import { type Logger, createLogger } from "./logger.js";
import { OpenCodeBridgeService } from "./opencode-client.js";
import { redactObjectStrings } from "./secrets.js";
import type {
  AbortSessionParams,
  AbortSessionResult,
  CreateSessionParams,
  CreateSessionResult,
  PromptProgressHooks,
  PromptSessionParams,
  PromptSessionResult,
  SessionStatusParams,
  SessionStatusResult,
} from "./opencode/types.js";
import { resolveDefaultDataDir } from "./preferences.js";
import {
  assertValidSessionId,
  formatModelRef,
  parseModelSpec,
  resolveAndValidateCwd,
} from "./security.js";

export interface RunCliOptions {
  readonly cwd: string;
  readonly prompt?: string;
  readonly promptFile?: string;
  readonly sessionId?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permissionMode?: "safe" | "readonly";
  readonly maxCostUsd?: number;
  readonly timeoutMs?: number;
  readonly dataDir?: string;
  readonly worktree: boolean;
  readonly json: boolean;
  readonly ndjson: boolean;
  readonly includeDiff: boolean;
}

export interface RunCliDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: BridgeConfig;
  readonly backend?: RunCliBackend;
  readonly logger?: Logger;
  readonly dataDir?: string;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly readFile?: (path: string) => Promise<string>;
  readonly now?: () => number;
  /** Disable process signal listeners in library/unit-test contexts. Default: true. */
  readonly registerSignalHandlers?: boolean;
}

/** Minimal backend surface required by the headless command. */
export interface RunCliBackend {
  createSession(params: CreateSessionParams): Promise<CreateSessionResult>;
  promptSession(
    params: PromptSessionParams,
    hooks?: PromptProgressHooks,
  ): Promise<PromptSessionResult>;
  getSessionStatus?(
    params: SessionStatusParams,
    hooks?: PromptProgressHooks,
  ): Promise<SessionStatusResult>;
  abortSession?(params: AbortSessionParams): Promise<AbortSessionResult>;
  getActiveSecrets?(): readonly (string | undefined)[];
  close?(): void;
}

export type RunCliFinalStatus =
  "completed" | "failed" | "interrupted" | "timed_out" | "cost_limit_exceeded";

export interface HeadlessRunSummary {
  readonly status: RunCliFinalStatus;
  readonly duration_ms: number;
  readonly cwd: string;
  readonly session_id?: string;
  readonly title?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode?: PermissionMode;
  readonly response?: string;
  readonly response_truncated?: boolean;
  readonly tools_used?: readonly string[];
  readonly diff?: CompactDiffSummary;
  readonly denied_permissions?: readonly DeniedPermissionRecord[];
  readonly cost_usd?: number;
  readonly cost_limit_exceeded?: boolean;
  readonly worktree_directory?: string;
  readonly note?: string;
  readonly error?: string;
}

export class RunCliArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunCliArgumentError";
  }
}

export const RUN_USAGE = [
  "Usage: opencode-bridge run --cwd=<path> (--prompt=<text> | --prompt-file=<path>) [options]",
  "",
  "Options:",
  "  --session-id=<ses_...>   Resume an existing session instead of creating one.",
  "  --ndjson                 Stream redacted newline-delimited JSON events to stdout.",
  "  --json                   Print the final summary as a single JSON object.",
  "  --model=<provider/model[#variant]>",
  "  --agent=<name>",
  "  --permission-mode=<safe|readonly>",
  "  --worktree               Create a Git worktree for the session (not valid with --session-id).",
  "  --no-diff                Omit the bounded diff from the summary.",
  "  --max-cost-usd=<usd>",
  "  --timeout-ms=<ms>",
  "  --data-dir=<path>",
  "  --help, -h               Show this help.",
].join("\n");

const MAX_TIMEOUT_MS = 86_400_000; // 24 hours
const VALUE_FLAGS = new Set([
  "--cwd",
  "--prompt",
  "--prompt-file",
  "--session-id",
  "--model",
  "--agent",
  "--permission-mode",
  "--max-cost-usd",
  "--timeout-ms",
  "--data-dir",
]);

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function writeStdoutLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): { readonly value: string; readonly nextIndex: number } {
  if (inlineValue !== undefined) {
    const trimmed = inlineValue.trim();
    if (trimmed.length === 0) {
      throw new RunCliArgumentError(
        `Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`,
      );
    }
    return { value: trimmed, nextIndex: index };
  }
  const candidate = argv[index + 1];
  const allowLeadingDash = flag === "--prompt";
  if (
    candidate === undefined ||
    candidate.trim().length === 0 ||
    (!allowLeadingDash && candidate.startsWith("-"))
  ) {
    throw new RunCliArgumentError(
      `Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`,
    );
  }
  return { value: candidate.trim(), nextIndex: index + 1 };
}

function parsePositiveNumber(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RunCliArgumentError(`${flag} must be a positive number.`);
  }
  return value;
}

function parseTimeoutMs(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new RunCliArgumentError(
      `--timeout-ms must be a positive integer (1..${MAX_TIMEOUT_MS}).`,
    );
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new RunCliArgumentError(
      `--timeout-ms must be a positive integer (1..${MAX_TIMEOUT_MS}).`,
    );
  }
  return value;
}

function normalizeModelSpec(raw: string): string {
  try {
    return formatModelRef(parseModelSpec(raw)) ?? raw;
  } catch (error) {
    throw new RunCliArgumentError(errorMessage(error));
  }
}

function expandDataDirPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return resolve(homedir());
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * Parses `run` arguments into a validated options object.
 * Throws {@link RunCliArgumentError} for every user-facing syntax problem.
 */
export function parseRunCliArgs(argv: readonly string[]): RunCliOptions {
  let cwd: string | undefined;
  let prompt: string | undefined;
  let promptFile: string | undefined;
  let sessionId: string | undefined;
  let model: string | undefined;
  let agent: string | undefined;
  let permissionMode: "safe" | "readonly" | undefined;
  let maxCostUsd: number | undefined;
  let timeoutMs: number | undefined;
  let dataDir: string | undefined;
  let worktree = false;
  let json = false;
  let ndjson = false;
  let includeDiff = true;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;

    if (raw === "--worktree") {
      worktree = true;
      continue;
    }
    if (raw === "--json") {
      json = true;
      continue;
    }
    if (raw === "--ndjson") {
      ndjson = true;
      continue;
    }
    if (raw === "--no-diff") {
      includeDiff = false;
      continue;
    }

    const equalsIndex = raw.indexOf("=");
    const flag = equalsIndex >= 0 ? raw.slice(0, equalsIndex) : raw;
    const inlineValue = equalsIndex >= 0 ? raw.slice(equalsIndex + 1) : undefined;

    if (!VALUE_FLAGS.has(flag)) {
      if (raw.startsWith("-")) {
        throw new RunCliArgumentError(`Unknown run option "${raw}".`);
      }
      throw new RunCliArgumentError(`Unexpected argument "${raw}".`);
    }

    const parsed = readFlagValue(argv, index, flag, inlineValue);
    index = parsed.nextIndex;

    switch (flag) {
      case "--cwd":
        cwd = parsed.value;
        break;
      case "--prompt":
        prompt = parsed.value;
        break;
      case "--prompt-file":
        promptFile = parsed.value;
        break;
      case "--session-id":
        try {
          sessionId = assertValidSessionId(parsed.value);
        } catch (error) {
          throw new RunCliArgumentError(errorMessage(error));
        }
        break;
      case "--model":
        model = normalizeModelSpec(parsed.value);
        break;
      case "--agent":
        agent = parsed.value;
        break;
      case "--permission-mode": {
        const normalized = parsed.value.toLowerCase();
        if (normalized !== "safe" && normalized !== "readonly") {
          throw new RunCliArgumentError(
            `Invalid --permission-mode "${parsed.value}". Expected "safe" or "readonly".`,
          );
        }
        permissionMode = normalized;
        break;
      }
      case "--max-cost-usd":
        maxCostUsd = parsePositiveNumber(parsed.value, "--max-cost-usd");
        break;
      case "--timeout-ms":
        timeoutMs = parseTimeoutMs(parsed.value);
        break;
      case "--data-dir":
        dataDir = parsed.value;
        break;
      default:
        throw new RunCliArgumentError(`Unknown run option "${flag}".`);
    }
  }

  if (cwd === undefined) {
    throw new RunCliArgumentError("run requires an explicit workspace directory: --cwd=<path>.");
  }
  if (prompt !== undefined && promptFile !== undefined) {
    throw new RunCliArgumentError("Use either --prompt or --prompt-file, not both.");
  }
  if (prompt === undefined && promptFile === undefined) {
    throw new RunCliArgumentError("run requires --prompt=<text> or --prompt-file=<path>.");
  }
  if (sessionId !== undefined && worktree) {
    throw new RunCliArgumentError(
      "--session-id cannot be combined with --worktree; resume an existing session or create a new worktree, not both.",
    );
  }
  if (json && ndjson) {
    throw new RunCliArgumentError(
      "--json and --ndjson are mutually exclusive; choose one output format.",
    );
  }

  return {
    cwd,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(promptFile !== undefined ? { promptFile } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    worktree,
    json,
    ndjson,
    includeDiff,
  };
}

function resolveFinalStatus(
  result: PromptSessionResult | undefined,
  failure: string | undefined,
  receivedSignal: NodeJS.Signals | undefined,
): RunCliFinalStatus {
  if (receivedSignal !== undefined) return "interrupted";
  if (failure !== undefined) return "failed";
  if (result === undefined) return "failed";
  if (result.cost_limit_exceeded === true) return "cost_limit_exceeded";
  switch (result.status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "running":
      return "timed_out";
    case "interrupted":
    case "cancelled":
      return "interrupted";
    default:
      return "failed";
  }
}

/** Compact, redaction-ready text rendering of a headless run summary. */
export function formatHeadlessRunSummary(summary: HeadlessRunSummary): string {
  const lines: string[] = [
    `[run] ${summary.status}${summary.session_id !== undefined ? ` · ${summary.session_id}` : ""} · ${(summary.duration_ms / 1000).toFixed(1)}s`,
    `Cwd: ${summary.cwd}`,
  ];
  if (summary.title !== undefined) {
    lines.push(`Title: ${summary.title}`);
  }
  if (summary.model !== undefined || summary.agent !== undefined) {
    lines.push(`Model: ${summary.model ?? "(default)"} | Agent: ${summary.agent ?? "(default)"}`);
  }
  if (summary.permission_mode !== undefined) {
    lines.push(`Permission mode: ${summary.permission_mode}`);
  }
  if (summary.response !== undefined) {
    lines.push(
      `Response: ${summary.response}${summary.response_truncated === true ? " [truncated]" : ""}`,
    );
  }
  if (summary.tools_used !== undefined && summary.tools_used.length > 0) {
    lines.push(`Tools: ${summary.tools_used.join(", ")}`);
  }
  if (summary.cost_usd !== undefined) {
    lines.push(`Cost: $${summary.cost_usd.toFixed(2)}`);
  }
  if (summary.diff !== undefined && summary.diff.files_changed > 0) {
    lines.push(
      `Diff: ${summary.diff.files_changed} file(s) changed (+${summary.diff.total_additions}/-${summary.diff.total_deletions})${summary.diff.truncated ? " [truncated]" : ""}`,
    );
    for (const file of summary.diff.files) {
      const patchNote = file.truncated === true ? " [patch truncated]" : "";
      lines.push(
        `- [${file.status}] ${file.file} (+${file.additions}/-${file.deletions})${patchNote}`,
      );
    }
  } else if (summary.diff !== undefined) {
    lines.push("Diff: no file changes");
  }
  if (summary.denied_permissions !== undefined && summary.denied_permissions.length > 0) {
    lines.push(
      `Denied permissions: ${summary.denied_permissions
        .map((record) => `${record.action}(${record.resources.join(",")}) — ${record.reason}`)
        .join("; ")}`,
    );
  }
  if (summary.worktree_directory !== undefined) {
    lines.push(`Worktree: ${summary.worktree_directory}`);
  }
  if (summary.note !== undefined) {
    lines.push(`Note: ${summary.note}`);
  }
  if (summary.error !== undefined) {
    lines.push(`Error: ${summary.error}`);
  }
  return lines.join("\n");
}

/**
 * Runs a single headless prompt and prints a redacted summary.
 *
 * Exit codes: `0` completed, `1` failed/interrupted/timed out/cost limit,
 * `2` invalid CLI arguments or invalid cwd/prompt file.
 */
export async function runHeadlessCommand(
  argv: readonly string[],
  options: RunCliDeps = {},
): Promise<number> {
  const writeOut = options.stdout ?? writeStdoutLine;
  const writeErr = options.stderr ?? writeStderrLine;
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const startupSecrets = (): (string | undefined)[] => [
    env["OPENCODE_PASSWORD"],
    options.config?.password,
  ];

  if (argv.includes("--help") || argv.includes("-h")) {
    writeOut(RUN_USAGE);
    return 0;
  }

  let parsed: RunCliOptions;
  try {
    parsed = parseRunCliArgs(argv);
  } catch (error) {
    writeErr(`[run] error: ${redactSecrets(errorMessage(error), startupSecrets())}`);
    return 2;
  }

  let config: BridgeConfig;
  try {
    config = options.config ?? loadConfig(env);
  } catch (error) {
    writeErr(`[run] error: ${redactSecrets(errorMessage(error), startupSecrets())}`);
    return 1;
  }

  const secrets = new Set<string>();
  const envPassword = env["OPENCODE_PASSWORD"];
  if (envPassword !== undefined && envPassword.length > 0) secrets.add(envPassword);
  if (config.password !== undefined && config.password.length > 0) secrets.add(config.password);
  const getSecrets = (): readonly (string | undefined)[] => [...secrets];

  const logger =
    options.logger ??
    createLogger({
      level: config.logLevel,
      getSecrets,
      write: (line) => {
        writeErr(line);
      },
    });

  let cwd: string;
  try {
    cwd = await resolveAndValidateCwd(parsed.cwd, { allowedRoots: config.allowedRoots });
  } catch (error) {
    writeErr(`[run] error: ${redactSecrets(errorMessage(error), getSecrets())}`);
    return 2;
  }

  const readPromptFile = options.readFile ?? ((path: string) => readFile(path, "utf8"));
  let promptText = parsed.prompt;
  if (parsed.promptFile !== undefined) {
    try {
      promptText = await readPromptFile(parsed.promptFile);
    } catch (error) {
      writeErr(
        `[run] error: Could not read --prompt-file ${parsed.promptFile}: ${redactSecrets(
          errorMessage(error),
          getSecrets(),
        )}`,
      );
      return 2;
    }
  }
  if (promptText === undefined || promptText.trim().length === 0) {
    writeErr("[run] error: prompt must be non-empty.");
    return 2;
  }

  const selectedDataDir = options.dataDir ?? parsed.dataDir;
  const dataDir =
    selectedDataDir !== undefined && selectedDataDir.trim().length > 0
      ? expandDataDirPath(selectedDataDir)
      : resolve(resolveDefaultDataDir(env));
  const effectiveTimeoutMs = parsed.timeoutMs ?? config.promptTimeoutMs;
  const startedAt = now();

  const controller = new AbortController();
  let receivedSignal: NodeJS.Signals | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (receivedSignal !== undefined) return;
    receivedSignal = signal;
    writeErr(`[run] received ${signal}; aborting the session`);
    controller.abort();
  };

  const registerSignals = options.registerSignalHandlers ?? true;
  if (registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  let backend: RunCliBackend | undefined = options.backend;
  let created: CreateSessionResult | undefined;
  let sessionId: string | undefined = parsed.sessionId;
  let result: PromptSessionResult | undefined;
  let failure: string | undefined;
  let costUsd: number | undefined;
  let status: RunCliFinalStatus = "failed";

  const currentSecrets = (): readonly (string | undefined)[] => {
    const merged = new Set<string>(secrets);
    try {
      for (const secret of backend?.getActiveSecrets?.() ?? []) {
        if (secret !== undefined && secret.length > 0) merged.add(secret);
      }
    } catch {
      // Best-effort only.
    }
    return [...merged];
  };

  try {
    try {
      if (backend === undefined) {
        const liveStatus = new LiveStatusStore(dataDir);
        backend = new OpenCodeBridgeService(config, logger, undefined, { liveStatus });
      }
      try {
        for (const secret of backend.getActiveSecrets?.() ?? []) {
          if (secret !== undefined && secret.length > 0) secrets.add(secret);
        }
      } catch {
        // Discovery secrets are best-effort; never fail the run over them.
      }

      if (sessionId === undefined) {
        created = await backend.createSession({
          cwd,
          ...(parsed.model !== undefined ? { model: parsed.model } : {}),
          ...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
          ...(parsed.permissionMode !== undefined
            ? { permission_mode: parsed.permissionMode }
            : {}),
          ...(parsed.worktree ? { worktree: true } : {}),
        });
        sessionId = created.session_id;
      }

      if (parsed.ndjson) {
        writeOut(
          JSON.stringify(
            redactObjectStrings(
              { type: "started", session_id: sessionId, cwd: created?.cwd ?? cwd },
              currentSecrets(),
            ),
          ),
        );
      }

      if (!controller.signal.aborted) {
        const promptHooks: PromptProgressHooks = parsed.ndjson
          ? {
              signal: controller.signal,
              onProgress: (step, message) => {
                writeOut(
                  JSON.stringify(
                    redactObjectStrings({ type: "progress", step, message }, currentSecrets()),
                  ),
                );
              },
            }
          : { signal: controller.signal };

        result = await backend.promptSession(
          {
            session_id: sessionId,
            prompt: promptText,
            wait: true,
            include_diff: parsed.includeDiff,
            ...(parsed.timeoutMs !== undefined ? { timeout_ms: parsed.timeoutMs } : {}),
            ...(parsed.model !== undefined ? { model: parsed.model } : {}),
            ...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
            ...(parsed.maxCostUsd !== undefined ? { max_cost_usd: parsed.maxCostUsd } : {}),
          },
          promptHooks,
        );
      }
    } catch (error) {
      failure = redactSecrets(errorMessage(error), getSecrets());
    }

    // A timeout, a signal or a thrown prompt error can leave work running in
    // the daemon. Headless runs must not leak that work into CI.
    const sessionToAbort =
      sessionId !== undefined &&
      result?.cost_limit_exceeded !== true &&
      (receivedSignal !== undefined ||
        result === undefined ||
        result.status === "running" ||
        result.status === "cancelled" ||
        result.status === "interrupted")
        ? sessionId
        : undefined;

    if (sessionToAbort !== undefined) {
      try {
        await backend?.abortSession?.({ session_id: sessionToAbort });
      } catch (error) {
        logger.warn("Failed to abort the headless OpenCode session", {
          session_id: sessionToAbort,
          error: redactSecrets(errorMessage(error), getSecrets()),
        });
      }
    }

    status = resolveFinalStatus(result, failure, receivedSignal);

    if (sessionId !== undefined) {
      try {
        const statusInfo = await backend?.getSessionStatus?.({
          session_id: sessionId,
          messages_limit: 1,
          include_diff: false,
        });
        const reportedCost = statusInfo?.cost_usd;
        if (typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost > 0) {
          costUsd = reportedCost;
        }
      } catch {
        // Cost reporting is optional and must never fail a run.
      }
    }

    const model = result?.model ?? created?.model;
    const agent = result?.agent ?? created?.agent;
    const errorText =
      failure ??
      result?.error ??
      (status === "timed_out"
        ? `Timed out after ${effectiveTimeoutMs} ms; the session was aborted.`
        : status === "interrupted" && receivedSignal !== undefined
          ? `Interrupted by ${receivedSignal}; the session was aborted.`
          : undefined);

    const summary: HeadlessRunSummary = {
      status,
      duration_ms: Math.max(0, Math.round(now() - startedAt)),
      cwd: created?.cwd ?? cwd,
      ...(sessionId !== undefined ? { session_id: sessionId } : {}),
      ...(created !== undefined
        ? {
            title: created.title,
            permission_mode: created.permission_mode,
          }
        : {}),
      ...(model !== undefined ? { model } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(result?.response !== undefined ? { response: result.response } : {}),
      ...(result?.response_truncated !== undefined
        ? { response_truncated: result.response_truncated }
        : {}),
      ...(result?.tools_used !== undefined ? { tools_used: result.tools_used } : {}),
      ...(result?.diff !== undefined ? { diff: result.diff } : {}),
      ...(result?.denied_permissions !== undefined
        ? { denied_permissions: result.denied_permissions }
        : {}),
      ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
      ...(result?.cost_limit_exceeded === true ? { cost_limit_exceeded: true } : {}),
      ...(created?.worktree_directory !== undefined
        ? { worktree_directory: created.worktree_directory }
        : {}),
      ...(status === "completed" && result?.note !== undefined ? { note: result.note } : {}),
      ...(errorText !== undefined ? { error: errorText } : {}),
    };

    const finalSecrets = currentSecrets();
    const redactedSummary = redactObjectStrings(summary, finalSecrets);
    const output = parsed.ndjson
      ? JSON.stringify({ type: "result", ...redactedSummary })
      : parsed.json
        ? JSON.stringify(redactedSummary)
        : redactSecrets(formatHeadlessRunSummary(summary), finalSecrets);
    try {
      writeOut(output);
    } catch (error) {
      logger.error("Failed to write the headless run summary", {
        error: redactSecrets(errorMessage(error), finalSecrets),
      });
      return 1;
    }

    return status === "completed" ? 0 : 1;
  } finally {
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    if (backend !== undefined) {
      try {
        backend.close?.();
      } catch (error) {
        logger.warn("Failed to close the OpenCode backend cleanly", {
          error: redactSecrets(errorMessage(error), getSecrets()),
        });
      }
    }
  }
}
