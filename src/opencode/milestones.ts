import { redactSecrets } from "../config.js";

/**
 * Tier-1 deterministic milestone engine (zero LLM cost).
 *
 * Translates OpenCode 2.x SSE events into compact, redacted one-line progress
 * snapshots. It is deliberately O(1) per event: text/reasoning/tool-input
 * deltas are dropped without buffering any of their payload.
 */

export type MilestonePhase =
  | "planning"
  | "editing"
  | "testing"
  | "verifying"
  | "idle"
  | "completed"
  | "failed"
  | "interrupted";

export type MilestoneEventReason = "phase_change" | "cooldown" | "terminal";

/**
 * Minimal structural shape of an SSE event. The engine only reads `type` and
 * a handful of small fields from `data`; everything else is ignored.
 */
export interface MilestoneEvent {
  readonly type: string;
  readonly data?: unknown;
}

export interface MilestoneSnapshot {
  readonly sessionId: string;
  readonly phase: MilestonePhase;
  readonly step: number;
  readonly summary: string;
  readonly elapsedMs: number;
  readonly costUsd?: number;
  readonly activeTool?: string;
  readonly activeJobsCount: number;
  readonly updatedAt: number;
  readonly reason: MilestoneEventReason;
}

export interface MilestoneTrackerOptions {
  readonly sessionId: string;
  /** Secrets used to redact every emitted line. Defaults to no explicit secrets. */
  readonly getSecrets?: () => readonly (string | undefined)[];
  /** Minimum time between non-phase-change emissions. Defaults to 45s. */
  readonly cooldownMs?: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  readonly now?: () => number;
  /** Epoch used to compute elapsedMs. Defaults to the clock value at construction. */
  readonly startedAt?: number;
  /** Hard cap for the one-line summary. Defaults to 180 chars. */
  readonly maxChars?: number;
}

const DEFAULT_COOLDOWN_MS = 45_000;
const DEFAULT_MAX_CHARS = 180;

const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "search",
  "find",
  "fetch",
  "webfetch",
]);

const EDIT_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "patch",
  "apply_patch",
  "multiedit",
  "multi_edit",
  "create",
]);

const COMMAND_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "execute",
  "exec",
  "run",
  "command",
  "terminal",
  "cmd",
  "powershell",
  "sh",
  "zsh",
]);

const TEST_COMMAND_PATTERN = /\b(vitest|jest|pytest|test|spec)\b/i;
const VERIFY_COMMAND_PATTERN = /\b(tsc|eslint|build|check|validate|lint|fmt|prettier)\b/i;

const TERMINAL_PHASES: ReadonlySet<MilestonePhase> = new Set([
  "completed",
  "failed",
  "interrupted",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeToolName(name: string): string {
  const lower = name.trim().toLowerCase();
  const segments = lower.split(/[./]/);
  return segments[segments.length - 1] ?? lower;
}

function extractToolPath(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ["filePath", "file_path", "path", "file", "filename"]) {
    const value = readString(input, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function extractCommand(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ["command", "cmd", "script"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
    if (Array.isArray(value)) {
      const parts = value.filter((part): part is string => typeof part === "string");
      if (parts.length > 0) return parts.join(" ");
    }
  }
  const args = input.args;
  if (Array.isArray(args)) {
    const parts = args.filter((part): part is string => typeof part === "string");
    if (parts.length > 0) return parts.join(" ");
  }
  return undefined;
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0]?.trim();
  return line !== undefined && line.length > 0 ? line : text.trim();
}

function classifyCommand(command: string | undefined): MilestonePhase {
  if (command === undefined) return "editing";
  if (TEST_COMMAND_PATTERN.test(command)) return "testing";
  if (VERIFY_COMMAND_PATTERN.test(command)) return "verifying";
  return "editing";
}

function formatElapsed(elapsedMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    return seconds === 0 ? `${totalMinutes}m` : `${totalMinutes}m${seconds}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`;
}

function formatCost(costUsd: number): string {
  const safe = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  return `$${safe.toFixed(2)}`;
}

function truncateSafe(text: string, maxChars: number): string {
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : DEFAULT_MAX_CHARS;
  if (text.length <= limit) return text;
  const sliceEnd = Math.max(0, limit - 1);
  const lastCodeUnit = text.charCodeAt(sliceEnd - 1);
  const safeEnd =
    lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? Math.max(0, sliceEnd - 1) : sliceEnd;
  return `${text.slice(0, safeEnd).trimEnd()}…`;
}

function sanitizeInline(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function eventSessionId(event: MilestoneEvent): string | undefined {
  const data = asRecord(event.data);
  const direct = readString(data, "sessionID");
  if (direct !== undefined) return direct;
  return readString(asRecord(data?.info), "sessionID");
}

function isIgnoredDeltaEvent(type: string): boolean {
  switch (type) {
    case "session.text.delta":
    case "session.text.started":
    case "session.text.ended":
    case "session.reasoning.delta":
    case "session.reasoning.ended":
    case "session.tool.input.delta":
    case "session.compaction.delta":
      return true;
    default:
      return false;
  }
}

export class MilestoneTracker {
  private readonly sessionId: string;
  private readonly getSecrets: () => readonly (string | undefined)[];
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly maxChars: number;

  private phase: MilestonePhase = "idle";
  private step = 0;
  private detail: string | undefined;
  private activeTool: string | undefined;
  private costUsd: number | undefined;
  private readonly activeJobs = new Map<string, string>();
  private readonly pendingToolNames = new Map<string, string>();
  private lastEmittedAt = Number.NEGATIVE_INFINITY;
  private lastReason: MilestoneEventReason | undefined;
  private lastEmittedDetail: string | undefined;

  constructor(options: MilestoneTrackerOptions) {
    this.sessionId = options.sessionId;
    this.getSecrets = options.getSecrets ?? (() => []);
    this.cooldownMs =
      options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)
        ? Math.max(0, options.cooldownMs)
        : DEFAULT_COOLDOWN_MS;
    this.now = options.now ?? Date.now;
    this.maxChars =
      options.maxChars !== undefined && Number.isFinite(options.maxChars)
        ? Math.max(1, Math.floor(options.maxChars))
        : DEFAULT_MAX_CHARS;
    this.startedAt = options.startedAt ?? this.now();
  }

  /**
   * Consumes one event. Returns a snapshot only when the milestone should be
   * emitted (phase transition, terminal state, or cooldown elapsed). Deltas
   * return `undefined` in O(1) without touching their payload.
   */
  handleEvent(event: MilestoneEvent): MilestoneSnapshot | undefined {
    const type = event.type;
    if (typeof type !== "string" || isIgnoredDeltaEvent(type)) return undefined;

    const sessionId = eventSessionId(event);
    if (sessionId !== undefined && sessionId !== this.sessionId) return undefined;

    if (TERMINAL_PHASES.has(this.phase) && !this.isTerminalEventType(type)) {
      return undefined;
    }

    const now = this.now();
    const data = asRecord(event.data);

    switch (type) {
      case "session.step.started": {
        this.step = Math.max(1, this.step + 1);
        this.activeTool = undefined;
        return this.transition("planning", undefined, now);
      }
      case "session.reasoning.started": {
        this.activeTool = undefined;
        return this.transition("planning", undefined, now);
      }
      case "session.tool.input.started": {
        const id = readString(data, "id");
        const name = readString(data, "name");
        if (name === undefined) return undefined;
        this.activeTool = name;
        if (id !== undefined) this.pendingToolNames.set(id, name);
        const input = asRecord(data?.input);
        // Command tools need their command payload to distinguish testing from
        // verifying/editing, so defer those to the authoritative call event.
        if (COMMAND_TOOLS.has(normalizeToolName(name)) && extractCommand(input) === undefined) {
          return undefined;
        }
        const classified = this.classifyTool(name, input);
        if (classified === undefined) return this.maybeEmitCooldown(now);
        return this.transition(classified.phase, classified.detail, now);
      }
      case "session.tool.called": {
        const id = readString(data, "id");
        const pendingName = id !== undefined ? this.pendingToolNames.get(id) : undefined;
        if (id !== undefined) this.pendingToolNames.delete(id);
        const input = asRecord(data?.input);
        const name = pendingName ?? readString(data, "name");
        if (name === undefined) {
          const command = extractCommand(input);
          if (command !== undefined) {
            return this.transition(classifyCommand(command), firstLine(command), now);
          }
          return this.maybeEmitCooldown(now);
        }
        this.activeTool = name;
        const classified = this.classifyTool(name, input);
        if (classified === undefined) return this.maybeEmitCooldown(now);
        return this.transition(classified.phase, classified.detail, now);
      }
      case "session.tool.success":
      case "session.tool.failed": {
        const id = readString(data, "id");
        if (id !== undefined) this.pendingToolNames.delete(id);
        return undefined;
      }
      case "experimental.job.updated": {
        this.recordJobUpdate(asRecord(data?.info));
        return this.maybeEmitCooldown(now);
      }
      case "session.usage.updated": {
        const cost = readFiniteNumber(data, "cost") ?? readFiniteNumber(data, "costUsd");
        if (cost !== undefined) this.costUsd = Math.max(0, cost);
        return this.maybeEmitCooldown(now);
      }
      case "session.execution.succeeded": {
        this.activeTool = undefined;
        return this.transition("completed", undefined, now, "terminal");
      }
      case "session.execution.failed": {
        const rawError = data?.error;
        const message =
          typeof rawError === "string" ? rawError : readString(asRecord(rawError), "message");
        this.activeTool = undefined;
        return this.transition("failed", message, now, "terminal");
      }
      case "session.execution.interrupted": {
        this.activeTool = undefined;
        return this.transition("interrupted", undefined, now, "terminal");
      }
      default:
        return undefined;
    }
  }

  /** Current snapshot without advancing the throttle window. */
  getSnapshot(reason?: MilestoneEventReason): MilestoneSnapshot {
    return this.build(reason ?? this.lastReason ?? "cooldown", this.now());
  }

  getPhase(): MilestonePhase {
    return this.phase;
  }

  private isTerminalEventType(type: string): boolean {
    return (
      type === "session.execution.succeeded" ||
      type === "session.execution.failed" ||
      type === "session.execution.interrupted"
    );
  }

  private classifyTool(
    name: string,
    input: Record<string, unknown> | undefined,
  ): { readonly phase: MilestonePhase; readonly detail?: string } | undefined {
    const base = normalizeToolName(name);
    if (READ_ONLY_TOOLS.has(base)) {
      const path = extractToolPath(input);
      return path !== undefined ? { phase: "planning", detail: path } : { phase: "planning" };
    }
    if (EDIT_TOOLS.has(base)) {
      const path = extractToolPath(input);
      return path !== undefined ? { phase: "editing", detail: path } : { phase: "editing" };
    }
    if (COMMAND_TOOLS.has(base)) {
      const command = extractCommand(input);
      const phase = classifyCommand(command);
      return command !== undefined ? { phase, detail: firstLine(command) } : { phase };
    }
    return undefined;
  }

  private recordJobUpdate(info: Record<string, unknown> | undefined): void {
    const id = readString(info, "id");
    if (id === undefined) return;
    const status = readString(info, "status");
    if (status !== "running") {
      this.activeJobs.delete(id);
      return;
    }
    const label =
      readString(info, "description") ??
      readString(info, "title") ??
      readString(info, "command") ??
      readString(info, "kind") ??
      "job";
    this.activeJobs.set(id, label);
  }

  private transition(
    phase: MilestonePhase,
    detail: string | undefined,
    now: number,
    forcedReason?: MilestoneEventReason,
  ): MilestoneSnapshot | undefined {
    const changed = this.phase !== phase;
    this.phase = phase;
    this.detail = detail;
    const detailKey = this.detailKey();

    if (forcedReason !== undefined) {
      this.lastEmittedAt = now;
      this.lastReason = forcedReason;
      this.lastEmittedDetail = detailKey;
      return this.build(forcedReason, now);
    }

    if (changed) {
      this.lastEmittedAt = now;
      this.lastReason = "phase_change";
      this.lastEmittedDetail = detailKey;
      return this.build("phase_change", now);
    }

    // Enrich a phase milestone once its file path or command becomes known
    // (e.g. `session.tool.input.started` followed by `session.tool.called`).
    if (detailKey !== undefined && this.lastEmittedDetail === undefined) {
      this.lastEmittedAt = now;
      this.lastReason = "phase_change";
      this.lastEmittedDetail = detailKey;
      return this.build("phase_change", now);
    }

    return this.maybeEmitCooldown(now);
  }

  private detailKey(): string | undefined {
    if (this.detail === undefined) return undefined;
    const sanitized = sanitizeInline(this.detail);
    return sanitized.length > 0 ? sanitized : undefined;
  }

  private maybeEmitCooldown(now: number): MilestoneSnapshot | undefined {
    if (now - this.lastEmittedAt < this.cooldownMs) return undefined;
    this.lastEmittedAt = now;
    this.lastReason = "cooldown";
    this.lastEmittedDetail = this.detailKey();
    return this.build("cooldown", now);
  }

  private build(reason: MilestoneEventReason, now: number): MilestoneSnapshot {
    const parts: string[] = [];
    if (this.step > 0) parts.push(`Step ${this.step}`);

    const phaseDetail = this.detail !== undefined ? sanitizeInline(this.detail) : undefined;
    parts.push(
      phaseDetail !== undefined && phaseDetail.length > 0
        ? `${this.phase}${this.phase === "failed" ? ":" : ""} ${phaseDetail}`
        : this.phase,
    );

    const jobsCount = this.activeJobs.size;
    if (jobsCount > 0) {
      const firstJob = this.activeJobs.values().next();
      const jobLabel =
        !firstJob.done && firstJob.value.trim().length > 0
          ? `: ${sanitizeInline(firstJob.value)}`
          : "";
      parts.push(`${jobsCount} bg job${jobsCount === 1 ? "" : "s"}${jobLabel}`);
    }

    parts.push(formatElapsed(now - this.startedAt));
    if (this.costUsd !== undefined) parts.push(formatCost(this.costUsd));

    const secrets = this.getSecrets();
    const redacted = redactSecrets(parts.join(" · "), secrets);
    const summary = truncateSafe(sanitizeInline(redacted), this.maxChars);
    const activeTool =
      this.activeTool !== undefined
        ? sanitizeInline(redactSecrets(this.activeTool, secrets))
        : undefined;

    return {
      sessionId: this.sessionId,
      phase: this.phase,
      step: this.step,
      summary,
      elapsedMs: Math.max(0, now - this.startedAt),
      ...(this.costUsd !== undefined ? { costUsd: this.costUsd } : {}),
      ...(activeTool !== undefined && activeTool.length > 0 ? { activeTool } : {}),
      activeJobsCount: jobsCount,
      updatedAt: now,
      reason,
    };
  }
}
