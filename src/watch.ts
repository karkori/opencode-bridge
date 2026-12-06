import "./polyfills.js";
import type {
  FileDiffInfo,
  OpenCodeClient,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client";
import { OpenCode } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, loadConfig, redactSecrets } from "./config.js";
import { discoverOpenCodeEndpoint } from "./discovery.js";
import { redactObjectStrings } from "./secrets.js";
import {
  type CompactDiffSummary,
  type DeniedPermissionRecord,
  deriveSessionState,
  extractAssistantContent,
  formatCompactDiff,
  truncateText,
} from "./formatters.js";
import {
  type LiveSessionEntry,
  type LiveSessionStatus,
  LiveStatusStore,
  resolveLiveStatusDataDir,
} from "./live-status.js";
import { type Logger, createLogger } from "./logger.js";
import type { MilestonePhase, MilestoneSnapshot } from "./opencode/milestones.js";
import {
  type SupervisedSessionOutcome,
  type SuperviseSessionsResult,
  superviseSessions,
} from "./opencode/supervisor.js";
import {
  assertValidSessionId,
  formatModelRef,
  inferSessionPermissionMode,
  resolveAndValidateCwd,
  resolveEffectivePermissionMode,
} from "./security.js";

/**
 * Non-blocking `server.mjs watch` subcommand.
 *
 * It never touches MCP stdio: milestones go to `stderr`, and the final
 * redacted summary goes to `stdout` so Antigravity can wake the conversation
 * with the watcher's output. `--json` prints that summary as one JSON object;
 * `--ndjson` instead streams one redacted JSON record per milestone plus a
 * final `{ type: "result", ... }` record. The supervisor runs without a
 * `waitMs` cap.
 */

export type WatchMode = "all" | "any";
export type WatchPermissionMode = "safe" | "readonly";
export type WatchFinalStatus = "completed" | "failed" | "interrupted";

export interface WatchCommandOptions {
  readonly sessionIDs: readonly string[];
  readonly mode: WatchMode;
  readonly json: boolean;
  /** Stream redacted newline-delimited JSON milestones/result instead of a single summary. */
  readonly ndjson?: boolean;
  readonly dataDir?: string;
  readonly cwd?: string;
  readonly permissionMode?: WatchPermissionMode;
  /** Optional USD ceiling forwarded to the supervisor (`--max-cost-usd`). */
  readonly maxCostUsd?: number;
  /** Optional overall wait cap in ms forwarded to the supervisor (`--timeout-ms`). */
  readonly timeoutMs?: number;
  /** Suppress per-step `[watch]` milestone lines on stderr (live-status still updates). */
  readonly quiet?: boolean;
}

export interface WatchCommandDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly config?: BridgeConfig;
  readonly client?: OpenCodeClient;
  readonly dataDir?: string;
  readonly liveStatus?: LiveStatusStore;
  readonly logger?: Logger;
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly now?: () => number;
  readonly pollIntervalMs?: number;
  readonly bgHandoffGraceMs?: number;
  readonly supervise?: typeof superviseSessions;
  /** Disable process signal listeners in library/unit-test contexts. Default: true. */
  readonly registerSignalHandlers?: boolean;
}

export interface WatchSessionSummary {
  readonly session_id: string;
  readonly title: string;
  readonly status: WatchFinalStatus;
  readonly model?: string;
  readonly agent?: string;
  readonly response?: string;
  readonly response_truncated?: boolean;
  readonly tools_used?: readonly string[];
  readonly cost_usd?: number;
  readonly cost_limit_exceeded?: boolean;
  readonly timed_out?: boolean;
  readonly denied_permissions?: readonly DeniedPermissionRecord[];
  readonly error?: string;
  readonly diff: CompactDiffSummary;
}

export interface WatchSummary {
  readonly mode: WatchMode;
  readonly status: WatchFinalStatus;
  readonly timed_out?: boolean;
  readonly cost_limit_exceeded?: boolean;
  readonly sessions: readonly WatchSessionSummary[];
}

export const WATCH_USAGE = [
  "Usage: opencode-bridge watch <ses_...> [<ses_...> ...] [options]",
  "",
  "Options:",
  "  --all                    Wait until every watched session settles (default).",
  "  --any                    Wait until any watched session settles.",
  "  --json                   Print the final summary as a single JSON object.",
  "  --ndjson                 Stream redacted newline-delimited JSON events to stdout.",
  "                           Mutually exclusive with --json.",
  "  --quiet, -q              Suppress per-step [watch] milestone lines on stderr.",
  "  --permission-mode=<safe|readonly>",
  "  --max-cost-usd=<usd>",
  "  --timeout-ms=<ms>",
  "  --data-dir=<path>",
  "  --cwd=<path>",
  "  --help, -h               Show this help.",
].join("\n");

export class WatchArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchArgumentError";
  }
}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  readonly: 0,
  safe: 1,
  auto: 2,
};

const DEFAULT_WATCH_POLL_INTERVAL_MS = 3_000;
const DEFAULT_WATCH_HANDOFF_GRACE_MS = 8_000;

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function parsePositiveCost(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new WatchArgumentError(`${flag} must be a positive number.`);
  }
  return value;
}

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new WatchArgumentError(`${flag} must be a positive integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WatchArgumentError(`${flag} must be a positive integer.`);
  }
  return value;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function capPermissionMode(base: PermissionMode, cap: PermissionMode): PermissionMode {
  return PERMISSION_RANK[base] <= PERMISSION_RANK[cap] ? base : cap;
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
      throw new WatchArgumentError(
        `Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`,
      );
    }
    return { value: trimmed, nextIndex: index };
  }
  const candidate = argv[index + 1];
  if (candidate === undefined || candidate.trim().length === 0 || candidate.startsWith("-")) {
    throw new WatchArgumentError(
      `Missing value for ${flag}. Pass ${flag} <value> or ${flag}=<value>.`,
    );
  }
  return { value: candidate.trim(), nextIndex: index + 1 };
}

/**
 * Parses the `watch` arguments into a validated options object.
 * Throws {@link WatchArgumentError} for every user-facing syntax problem.
 */
export function parseWatchArgs(argv: readonly string[]): WatchCommandOptions {
  const sessionIDs: string[] = [];
  let mode: WatchMode = "all";
  let modeFlag: WatchMode | undefined;
  let json = false;
  let ndjson = false;
  let quiet = false;
  let dataDir: string | undefined;
  let cwd: string | undefined;
  let permissionMode: WatchPermissionMode | undefined;
  let maxCostUsd: number | undefined;
  let timeoutMs: number | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (raw === undefined) continue;

    if (raw === "--json") {
      json = true;
      continue;
    }

    if (raw === "--ndjson") {
      ndjson = true;
      continue;
    }

    if (raw === "--quiet" || raw === "-q") {
      quiet = true;
      continue;
    }

    if (raw === "--all" || raw === "--any") {
      const next: WatchMode = raw === "--all" ? "all" : "any";
      if (modeFlag !== undefined && modeFlag !== next) {
        throw new WatchArgumentError("--all and --any cannot be used together.");
      }
      modeFlag = next;
      mode = next;
      continue;
    }

    const equalsIndex = raw.indexOf("=");
    const flag = equalsIndex >= 0 ? raw.slice(0, equalsIndex) : raw;
    const inlineValue = equalsIndex >= 0 ? raw.slice(equalsIndex + 1) : undefined;

    if (
      flag === "--data-dir" ||
      flag === "--cwd" ||
      flag === "--permission-mode" ||
      flag === "--max-cost-usd" ||
      flag === "--timeout-ms"
    ) {
      const parsed = readFlagValue(argv, index, flag, inlineValue);
      index = parsed.nextIndex;
      if (flag === "--data-dir") {
        dataDir = parsed.value;
      } else if (flag === "--cwd") {
        cwd = parsed.value;
      } else if (flag === "--max-cost-usd") {
        maxCostUsd = parsePositiveCost(parsed.value, flag);
      } else if (flag === "--timeout-ms") {
        timeoutMs = parsePositiveInt(parsed.value, flag);
      } else {
        const normalized = parsed.value.toLowerCase();
        if (normalized !== "safe" && normalized !== "readonly") {
          throw new WatchArgumentError(
            `Invalid --permission-mode "${parsed.value}". Expected "safe" or "readonly".`,
          );
        }
        permissionMode = normalized;
      }
      continue;
    }

    if (raw.startsWith("-")) {
      throw new WatchArgumentError(`Unknown watch option "${raw}".`);
    }

    try {
      sessionIDs.push(assertValidSessionId(raw));
    } catch (error) {
      throw new WatchArgumentError(errorMessage(error));
    }
  }

  if (sessionIDs.length === 0) {
    throw new WatchArgumentError(
      "watch requires at least one explicit OpenCode session ID (ses_...).",
    );
  }

  if (json && ndjson) {
    throw new WatchArgumentError(
      "--json and --ndjson are mutually exclusive; choose one output format.",
    );
  }

  return {
    sessionIDs,
    mode,
    json,
    ...(ndjson ? { ndjson: true } : {}),
    ...(quiet ? { quiet: true } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** CLI-facing alias for {@link WatchCommandOptions}. */
export type WatchCliOptions = WatchCommandOptions;

/** CLI-facing alias for {@link parseWatchArgs}. */
export const parseWatchCliArgs = parseWatchArgs;

function liveStatusForPhase(phase: MilestonePhase): LiveSessionStatus {
  if (phase === "completed" || phase === "failed" || phase === "interrupted") return phase;
  return "running";
}

function outcomeStatus(outcome: SupervisedSessionOutcome): WatchFinalStatus {
  if (outcome.outcome === "failed") return "failed";
  if (outcome.outcome === "interrupted" || outcome.outcome === "cancelled" || outcome.cancelled) {
    return "interrupted";
  }
  return "completed";
}

function overallStatus(summaries: readonly WatchSessionSummary[]): WatchFinalStatus {
  if (summaries.some((session) => session.status === "failed")) return "failed";
  if (summaries.some((session) => session.status === "interrupted")) return "interrupted";
  return "completed";
}

function formatMilestoneLine(
  milestone: MilestoneSnapshot,
  secrets: readonly (string | undefined)[],
): string {
  const summary = redactSecrets(milestone.summary, secrets).replace(/\s+/g, " ").trim();
  return `[watch] ${milestone.sessionId} (${milestone.phase}) ${summary}`;
}

interface WatchNdjsonMilestone {
  readonly type: "milestone";
  readonly session_id: string;
  readonly phase: MilestonePhase;
  readonly step: number;
  readonly summary: string;
  readonly elapsed_ms: number;
  readonly active_jobs: number;
  readonly updated_at: string;
  readonly reason: string;
  readonly cost_usd?: number;
  readonly active_tool?: string;
}

/** Phase 14: one deterministic NDJSON record per milestone (redacted by the caller). */
function buildNdjsonMilestone(milestone: MilestoneSnapshot): WatchNdjsonMilestone {
  return {
    type: "milestone",
    session_id: milestone.sessionId,
    phase: milestone.phase,
    step: milestone.step,
    summary: milestone.summary,
    elapsed_ms: milestone.elapsedMs,
    active_jobs: milestone.activeJobsCount,
    updated_at: new Date(milestone.updatedAt).toISOString(),
    reason: milestone.reason,
    ...(milestone.costUsd !== undefined ? { cost_usd: milestone.costUsd } : {}),
    ...(milestone.activeTool !== undefined ? { active_tool: milestone.activeTool } : {}),
  };
}

function redactDeniedPermissions(
  records: readonly DeniedPermissionRecord[],
  secrets: readonly (string | undefined)[],
): DeniedPermissionRecord[] {
  return records.map((record) => ({
    action: redactSecrets(record.action, secrets),
    resources: record.resources.map((resource) => redactSecrets(resource, secrets)),
    reason: redactSecrets(record.reason, secrets),
  }));
}

async function buildSessionSummary(
  client: OpenCodeClient,
  outcome: SupervisedSessionOutcome,
  fallbackInfo: SessionInfo | undefined,
  config: BridgeConfig,
  secrets: readonly (string | undefined)[],
): Promise<WatchSessionSummary> {
  const sessionID = outcome.sessionId;
  const [latestInfo, messagesRes, diffRaw] = await Promise.all([
    client.session.get({ sessionID }).catch(() => undefined),
    client.message
      .list({ sessionID, limit: 30, order: "desc" })
      .catch(() => ({ data: [] as SessionMessageInfo[] })),
    client.session.diff({ sessionID }).catch(() => [] as FileDiffInfo[]),
  ]);

  const info = latestInfo ?? fallbackInfo;
  const messages = messagesRes.data;
  const assistants = messages.filter(
    (message): message is SessionMessageAssistant => message.type === "assistant",
  );

  let status = outcomeStatus(outcome);
  let executionError =
    outcome.executionError !== undefined
      ? redactSecrets(outcome.executionError, secrets)
      : undefined;

  const finalAssistant =
    assistants.find(
      (message) =>
        message.error === undefined &&
        message.time.completed !== undefined &&
        extractAssistantContent(message, secrets).text.length > 0,
    ) ?? assistants[0];

  const aggregatedTools = new Set<string>();
  for (const message of assistants) {
    for (const toolName of extractAssistantContent(message, secrets).toolsUsed) {
      aggregatedTools.add(redactSecrets(toolName, secrets));
    }
  }

  let responseText: string | undefined;
  let responseTruncated: boolean | undefined;
  if (finalAssistant !== undefined) {
    const extracted = extractAssistantContent(finalAssistant, secrets);
    const safeText = redactSecrets(extracted.text, secrets);
    const truncated = truncateText(safeText, config.maxMessageChars);
    if (truncated.text.length > 0) {
      responseText = truncated.text;
      responseTruncated = truncated.truncated;
    }
    if (executionError === undefined && finalAssistant.error !== undefined) {
      executionError = redactSecrets(finalAssistant.error.message, secrets);
      if (status === "completed") status = "failed";
    }
  }

  const costUsd =
    info !== undefined &&
    typeof info.cost === "number" &&
    Number.isFinite(info.cost) &&
    info.cost > 0
      ? info.cost
      : undefined;
  const modelStr = formatModelRef(finalAssistant?.model ?? info?.model);
  const agentStr = finalAssistant?.agent ?? info?.agent;
  const diff = formatCompactDiff(diffRaw, config.maxDiffChars, secrets);
  const deniedPermissions = redactDeniedPermissions(outcome.deniedPermissions, secrets);

  return {
    session_id: sessionID,
    title: info?.title?.trim() || "(untitled)",
    status,
    ...(modelStr !== undefined ? { model: modelStr } : {}),
    ...(agentStr !== undefined ? { agent: agentStr } : {}),
    ...(responseText !== undefined ? { response: responseText } : {}),
    ...(responseTruncated !== undefined ? { response_truncated: responseTruncated } : {}),
    ...(aggregatedTools.size > 0 ? { tools_used: [...aggregatedTools] } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(outcome.costLimitExceeded === true ? { cost_limit_exceeded: true } : {}),
    ...(outcome.timedOut ? { timed_out: true } : {}),
    ...(deniedPermissions.length > 0 ? { denied_permissions: deniedPermissions } : {}),
    ...(executionError !== undefined ? { error: executionError } : {}),
    diff,
  };
}

/**
 * Human-readable compact summary (stdout in non-JSON mode). Every field is
 * redacted again here as a defensive final pass.
 */
export function formatWatchSummaryText(
  summary: WatchSummary,
  secrets: readonly (string | undefined)[] = [],
): string {
  const lines: string[] = [
    `[watch] ${summary.sessions.length} settled session(s) · mode: ${summary.mode} · status: ${summary.status}`,
  ];
  if (summary.timed_out === true) {
    lines.push("Timed out: yes (wait cap reached before all sessions settled)");
  }
  if (summary.cost_limit_exceeded === true) {
    lines.push("Cost limit exceeded: max_cost_usd reached; session tree auto-aborted");
  }

  for (const session of summary.sessions) {
    const meta = [
      session.status,
      session.model ?? "(default model)",
      session.agent ?? "(default agent)",
    ].join(" | ");
    lines.push("", `Session: ${session.session_id} ("${session.title}")`, `Status: ${meta}`);
    if (session.cost_limit_exceeded === true) {
      lines.push("Cost limit exceeded: max_cost_usd reached; session tree auto-aborted");
    }
    if (session.timed_out === true) {
      lines.push("Timed out: yes");
    }
    if (session.response !== undefined) {
      lines.push(
        `Response: ${session.response}${session.response_truncated === true ? " [truncated]" : ""}`,
      );
    }
    if (session.tools_used !== undefined && session.tools_used.length > 0) {
      lines.push(`Tools: ${session.tools_used.join(", ")}`);
    }
    if (session.cost_usd !== undefined) {
      lines.push(`Cost: $${session.cost_usd.toFixed(2)}`);
    }
    if (session.diff.files_changed > 0) {
      lines.push(
        `Diff: ${session.diff.files_changed} file(s) changed (+${session.diff.total_additions}/-${session.diff.total_deletions})${session.diff.truncated ? " [truncated]" : ""}`,
      );
      for (const file of session.diff.files) {
        const patchNote = file.truncated === true ? " [patch truncated]" : "";
        lines.push(
          `- [${file.status}] ${file.file} (+${file.additions}/-${file.deletions})${patchNote}`,
        );
      }
    } else {
      lines.push("Diff: no file changes");
    }
    if (session.denied_permissions !== undefined && session.denied_permissions.length > 0) {
      lines.push(
        `Denied permissions: ${session.denied_permissions
          .map((record) => `${record.action}(${record.resources.join(",")}) — ${record.reason}`)
          .join("; ")}`,
      );
    }
    if (session.error !== undefined) {
      lines.push(`Error: ${session.error}`);
    }
  }

  return redactSecrets(lines.join("\n"), secrets);
}

function writeStderrLine(line: string): void {
  process.stderr.write(`${line}\n`);
}

function writeStdoutLine(line: string): void {
  process.stdout.write(`${line}\n`);
}

async function executeWatch(
  options: WatchCommandOptions,
  deps: WatchCommandDeps,
  writeOut: (line: string) => void,
  writeErr: (line: string) => void,
  controller: AbortController,
  wasSignalled: () => boolean,
): Promise<number> {
  const env = deps.env ?? process.env;

  let config: BridgeConfig;
  try {
    config = deps.config ?? loadConfig(env);
  } catch (error) {
    writeErr(`[watch] error: ${redactSecrets(errorMessage(error), [env["OPENCODE_PASSWORD"]])}`);
    return 1;
  }

  const secrets = new Set<string>();
  if (config.password !== undefined && config.password.length > 0) {
    secrets.add(config.password);
  }
  const getSecrets = (): readonly (string | undefined)[] => [...secrets];
  const logger =
    deps.logger ??
    createLogger({
      level: config.logLevel,
      getSecrets,
      write: (line) => {
        writeErr(line);
      },
    });

  if (options.cwd !== undefined) {
    try {
      await resolveAndValidateCwd(options.cwd, { allowedRoots: config.allowedRoots });
    } catch (error) {
      writeErr(`[watch] error: ${redactSecrets(errorMessage(error), getSecrets())}`);
      return 2;
    }
  }

  const dataDir = deps.dataDir ?? options.dataDir ?? resolveLiveStatusDataDir(env);
  const liveStatus = deps.liveStatus ?? new LiveStatusStore(dataDir);
  const nowIso = (): string => new Date((deps.now ?? Date.now)()).toISOString();

  const upsertLive = async (entry: LiveSessionEntry): Promise<void> => {
    try {
      await liveStatus.upsert(entry, getSecrets());
    } catch (error) {
      // Live status is best-effort: it must never abort the watcher.
      logger.debug("Failed to update live-status.json", {
        error: redactSecrets(errorMessage(error), getSecrets()),
      });
    }
  };

  let client = deps.client;
  if (client === undefined) {
    try {
      const discovered = await discoverOpenCodeEndpoint(config, logger);
      if (discovered.secret !== undefined && discovered.secret.length > 0) {
        secrets.add(discovered.secret);
      }
      client = OpenCode.make({ baseUrl: discovered.url, headers: discovered.headers });
    } catch (error) {
      writeErr(`[watch] error: ${redactSecrets(errorMessage(error), getSecrets())}`);
      return 1;
    }
  }

  if (controller.signal.aborted) return 130;

  const sessionIDs = [...new Set(options.sessionIDs)];
  const sessionInfos = new Map<string, SessionInfo>();
  const titles = new Map<string, string>();

  for (const sessionID of sessionIDs) {
    let info: SessionInfo;
    try {
      info = await client.session.get({ sessionID });
    } catch (error) {
      writeErr(
        `[watch] error: Failed to load session ${sessionID}: ${redactSecrets(
          errorMessage(error),
          getSecrets(),
        )}`,
      );
      return 1;
    }
    sessionInfos.set(sessionID, info);
    titles.set(sessionID, info.title?.trim() || "(untitled)");
  }

  if (controller.signal.aborted) return 130;

  let cliCap: PermissionMode | undefined;
  if (options.permissionMode !== undefined) {
    try {
      cliCap = resolveEffectivePermissionMode(config.permissionMode, options.permissionMode);
    } catch {
      // A CLI request above the server policy is capped, never an error.
      cliCap = config.permissionMode;
    }
  }
  const modeCap = cliCap ?? config.permissionMode;
  const modes = new Map<string, PermissionMode>();
  for (const sessionID of sessionIDs) {
    const info = sessionInfos.get(sessionID);
    const inferred = inferSessionPermissionMode(info?.permissions, config.permissionMode);
    modes.set(sessionID, capPermissionMode(inferred, modeCap));
  }

  const activeMap = await client.session.active().catch(() => ({}));
  for (const sessionID of sessionIDs) {
    const info = sessionInfos.get(sessionID);
    if (info === undefined) continue;
    if (deriveSessionState(info, hasOwn(activeMap, sessionID), false) === "running") {
      await upsertLive({
        session_id: sessionID,
        title: titles.get(sessionID) ?? "(untitled)",
        status: "running",
        phase: "planning",
        latest_milestone: "Watching session",
        updated_at: nowIso(),
      });
    }
  }

  if (controller.signal.aborted) return 130;

  let result: SuperviseSessionsResult;
  try {
    const supervise = deps.supervise ?? superviseSessions;
    result = await supervise({
      client,
      sessionIDs,
      mode: options.mode,
      waitMs: options.timeoutMs,
      maxCostUsd: options.maxCostUsd,
      effectiveMode: (sessionID) => modes.get(sessionID) ?? config.permissionMode,
      hooks: { signal: controller.signal },
      deps: {
        config,
        logger,
        getSecrets,
        pollIntervalMs: deps.pollIntervalMs ?? DEFAULT_WATCH_POLL_INTERVAL_MS,
        bgHandoffGraceMs: deps.bgHandoffGraceMs ?? DEFAULT_WATCH_HANDOFF_GRACE_MS,
      },
      onMilestone: async (milestone) => {
        if (options.ndjson === true) {
          writeOut(
            JSON.stringify(redactObjectStrings(buildNdjsonMilestone(milestone), getSecrets())),
          );
        }
        if (options.quiet !== true) {
          writeErr(formatMilestoneLine(milestone, getSecrets()));
        }
        const status = liveStatusForPhase(milestone.phase);
        const terminal = status !== "running";
        await upsertLive({
          session_id: milestone.sessionId,
          title: titles.get(milestone.sessionId) ?? "(session)",
          status,
          phase: milestone.phase,
          latest_milestone: milestone.summary,
          updated_at: nowIso(),
          ...(milestone.costUsd !== undefined ? { cost_usd: milestone.costUsd } : {}),
          ...(terminal ? { completed_at: nowIso() } : {}),
        });
      },
      onSessionSettled: async (outcome) => {
        const status = outcomeStatus(outcome);
        const phase = outcome.milestone?.phase ?? status;
        await upsertLive({
          session_id: outcome.sessionId,
          title: titles.get(outcome.sessionId) ?? "(session)",
          status,
          phase,
          latest_milestone: outcome.milestone?.summary ?? `Session ${status}`,
          updated_at: nowIso(),
          ...(outcome.milestone?.costUsd !== undefined
            ? { cost_usd: outcome.milestone.costUsd }
            : {}),
          completed_at: nowIso(),
        });
      },
    });
  } catch (error) {
    writeErr(`[watch] error: ${redactSecrets(errorMessage(error), getSecrets())}`);
    return 1;
  }

  if (wasSignalled() || controller.signal.aborted) {
    return 130;
  }

  const summaries: WatchSessionSummary[] = [];
  for (const outcome of result.results) {
    if (!outcome.settled) continue;
    summaries.push(
      await buildSessionSummary(
        client,
        outcome,
        sessionInfos.get(outcome.sessionId),
        config,
        getSecrets(),
      ),
    );
  }

  const summary: WatchSummary = {
    mode: options.mode,
    status: overallStatus(summaries),
    ...(result.timedOut ? { timed_out: true } : {}),
    ...(result.results.some((outcome) => outcome.costLimitExceeded === true)
      ? { cost_limit_exceeded: true }
      : {}),
    sessions: summaries,
  };

  if (options.ndjson === true) {
    writeOut(JSON.stringify(redactObjectStrings({ type: "result", ...summary }, getSecrets())));
  } else if (options.json) {
    writeOut(JSON.stringify(redactObjectStrings(summary, getSecrets())));
  } else {
    writeOut(formatWatchSummaryText(summary, getSecrets()));
  }

  return summaries.length > 0 && summaries.every((session) => session.status === "completed")
    ? 0
    : 1;
}

export async function runWatchCommand(
  argv: readonly string[],
  deps: WatchCommandDeps = {},
): Promise<number> {
  const writeErr = deps.stderr ?? writeStderrLine;
  const writeOut = deps.stdout ?? writeStdoutLine;

  if (argv.includes("--help") || argv.includes("-h")) {
    writeOut(WATCH_USAGE);
    return 0;
  }

  let options: WatchCommandOptions;
  try {
    options = parseWatchArgs(argv);
  } catch (error) {
    writeErr(`[watch] error: ${errorMessage(error)}`);
    return 2;
  }

  const controller = new AbortController();
  let signalAbort = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalAbort) return;
    signalAbort = true;
    writeErr(`[watch] received ${signal}; shutting down`);
    controller.abort();
  };

  const registerSignals = deps.registerSignalHandlers ?? true;
  if (registerSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  try {
    return await executeWatch(options, deps, writeOut, writeErr, controller, () => signalAbort);
  } finally {
    if (registerSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
}
