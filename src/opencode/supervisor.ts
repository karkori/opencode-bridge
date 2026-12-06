import "../polyfills.js";
import type {
  ExperimentalSessionLogInput,
  JobInfo,
  OpenCodeClient,
  SessionMessageAssistant,
} from "@opencode/client";
import { type BridgeConfig, type PermissionMode, redactSecrets } from "../config.js";
import {
  type ActiveBackgroundJob,
  type DeniedPermissionRecord,
  deriveSessionState,
} from "../formatters.js";
import type { Logger } from "../logger.js";
import { evaluateRuntimePermission } from "../security.js";
import { cascadeAbortSession, delay, listActiveBackgroundJobs } from "./jobs.js";
import { type MilestoneEvent, type MilestoneSnapshot, MilestoneTracker } from "./milestones.js";
import type { PromptExecutionStatus, PromptProgressHooks } from "./types.js";

const SSE_CONNECT_GRACE_MS = 1_500;
const DEFAULT_RECONNECT_INITIAL_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 8_000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_REPLAY_EVENTS = 500;

const SUPERVISOR_EVENT_TYPES = [
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "form.created",
  "session.step.started",
  "session.reasoning.started",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "experimental.job.updated",
  "session.usage.updated",
] as const;

export type SupervisorState = "connecting" | "watching" | "handoff_grace" | "settled";

export interface SupervisorDeps {
  /** Kept as a structural superset of WaiterDeps so the facade passes it unchanged. */
  readonly config: Pick<BridgeConfig, "maxDiffChars" | "maxMessageChars">;
  readonly logger: Logger;
  readonly getSecrets: () => readonly (string | undefined)[];
  readonly pollIntervalMs: number;
  readonly bgHandoffGraceMs: number;
  /** Extra settle wait before re-checking a session tree after a cascade abort. Defaults to 0. */
  readonly abortSettleMs?: number | undefined;
  /** Optional telemetry hook fired when SSE stream reconnects/falls back. */
  readonly onSseFallback?: (() => void) | undefined;
  /** Optional telemetry hook fired when a supervised wait times out. */
  readonly onTimeout?: (() => void) | undefined;
}

export interface SupervisorReconnectOptions {
  /** First backoff delay. Defaults to 250ms. */
  readonly initialMs?: number | undefined;
  /** Backoff cap. Defaults to 8_000ms. */
  readonly maxMs?: number | undefined;
  /** Jitter ratio in [0, 1]. Defaults to 0.2. */
  readonly jitterRatio?: number | undefined;
  /** Injectable RNG for deterministic tests. Defaults to Math.random. */
  readonly random?: (() => number) | undefined;
  /** Reconnect when no SSE activity arrives for this long. 0/Infinity disables. */
  readonly streamIdleTimeoutMs?: number | undefined;
  /** Safety cap for durable log replay. Defaults to 500 events. */
  readonly maxReplayEvents?: number | undefined;
}

export interface SupervisorInitialState {
  readonly sawBackgroundJobs?: boolean | undefined;
  readonly lastAssistantId?: string | undefined;
  readonly bgClearedAt?: number | undefined;
  readonly childIds?: readonly string[] | undefined;
  readonly activeJobs?: readonly ActiveBackgroundJob[] | undefined;
  readonly promptEnqueuedAt?: number | undefined;
}

export interface SupervisedSessionOutcome {
  readonly sessionId: string;
  readonly state: SupervisorState;
  readonly settled: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly outcome: PromptExecutionStatus;
  readonly executionError?: string;
  /** Set when the run was settled by the `maxCostUsd` guardrail. */
  readonly costLimitExceeded?: boolean;
  readonly promptEnqueuedAt: number;
  readonly deniedPermissions: readonly DeniedPermissionRecord[];
  readonly latestActiveJobs: readonly ActiveBackgroundJob[];
  readonly milestone?: MilestoneSnapshot;
}

type EnqueueOutcome =
  { readonly promptEnqueuedAt: number } | { readonly cancelledBeforeSend: true };

type OnEnqueuedHook = (
  signal: AbortSignal,
  resolveConnected: () => void,
) => Promise<EnqueueOutcome>;

export interface SuperviseSessionOptions {
  readonly client: OpenCodeClient;
  readonly sessionID: string;
  /**
   * `undefined`, `0` or `Infinity` means no timeout cap (required by the
   * non-blocking `watch` flow). A finite positive value preserves the exact
   * MCP tool timeout semantics.
   */
  readonly waitMs?: number | undefined;
  readonly effectiveMode: PermissionMode;
  readonly hooks?: PromptProgressHooks | undefined;
  readonly deps: SupervisorDeps;
  readonly onEnqueued?: OnEnqueuedHook | undefined;
  readonly onMilestone?: ((milestone: MilestoneSnapshot) => void | Promise<void>) | undefined;
  readonly onStateChange?:
    ((sessionID: string, from: SupervisorState, to: SupervisorState) => void) | undefined;
  readonly onPermissionDenied?:
    ((sessionID: string, record: DeniedPermissionRecord) => void) | undefined;
  readonly onSessionSettled?:
    ((result: SupervisedSessionOutcome) => void | Promise<void>) | undefined;
  readonly reconnect?: SupervisorReconnectOptions | undefined;
  readonly milestoneCooldownMs?: number | undefined;
  /**
   * Optional cost guardrail. At >=80% the supervisor logs + emits one progress
   * warning; at >=100% it cascades an abort and settles the run as interrupted.
   */
  readonly maxCostUsd?: number | undefined;
  readonly initialState?: SupervisorInitialState | undefined;
}

export interface SuperviseSessionsOptions {
  readonly client: OpenCodeClient;
  readonly sessionIDs: readonly string[];
  readonly mode?: "all" | "any" | undefined;
  readonly waitMs?: number | undefined;
  readonly effectiveMode: PermissionMode | ((sessionID: string) => PermissionMode);
  readonly hooks?: PromptProgressHooks | undefined;
  readonly deps: SupervisorDeps;
  readonly onMilestone?: ((milestone: MilestoneSnapshot) => void | Promise<void>) | undefined;
  readonly onStateChange?:
    ((sessionID: string, from: SupervisorState, to: SupervisorState) => void) | undefined;
  readonly onPermissionDenied?:
    ((sessionID: string, record: DeniedPermissionRecord) => void) | undefined;
  readonly onSessionSettled?:
    ((result: SupervisedSessionOutcome) => void | Promise<void>) | undefined;
  readonly reconnect?: SupervisorReconnectOptions | undefined;
  readonly milestoneCooldownMs?: number | undefined;
  /** Optional USD ceiling applied to every watched session (and its subtree). */
  readonly maxCostUsd?: number | undefined;
}

export interface SuperviseSessionsResult {
  readonly mode: "all" | "any";
  readonly results: readonly SupervisedSessionOutcome[];
  readonly settledSessionIds: readonly string[];
  readonly timedOut: boolean;
  readonly cancelled: boolean;
}

interface CommonCallbacks {
  readonly onMilestone?: ((milestone: MilestoneSnapshot) => void | Promise<void>) | undefined;
  readonly onStateChange?:
    ((sessionID: string, from: SupervisorState, to: SupervisorState) => void) | undefined;
  readonly onPermissionDenied?:
    ((sessionID: string, record: DeniedPermissionRecord) => void) | undefined;
  readonly onSessionSettled?:
    ((result: SupervisedSessionOutcome) => void | Promise<void>) | undefined;
}

interface NormalizedReconnectOptions {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly jitterRatio: number;
  readonly random: () => number;
  readonly streamIdleTimeoutMs: number;
  readonly maxReplayEvents: number;
}

interface SessionSpec {
  readonly sessionID: string;
  readonly effectiveMode: PermissionMode;
  readonly requireTurnAssistant: boolean;
  readonly initialState?: SupervisorInitialState | undefined;
}

interface InternalRunOptions {
  readonly client: OpenCodeClient;
  readonly sessions: readonly SessionSpec[];
  readonly mode: "all" | "any";
  readonly waitMs?: number | undefined;
  readonly hooks: PromptProgressHooks;
  readonly deps: SupervisorDeps;
  readonly callbacks: CommonCallbacks;
  readonly reconnect?: SupervisorReconnectOptions | undefined;
  readonly milestoneCooldownMs?: number | undefined;
  readonly maxCostUsd?: number | undefined;
  readonly onEnqueued?: OnEnqueuedHook | undefined;
}

interface PermissionRequestLike {
  readonly id: string;
  readonly action: string;
  readonly resources: readonly string[];
}

type PermissionResolver = (
  watch: SessionWatch,
  targetSessionID: string,
  request: PermissionRequestLike,
) => Promise<void>;

interface SupervisorRunState {
  readonly client: OpenCodeClient;
  readonly deps: SupervisorDeps;
  readonly watches: readonly SessionWatch[];
  readonly mode: "all" | "any";
  readonly callbacks: CommonCallbacks;
  readonly reconnect: NormalizedReconnectOptions;
  readonly controller: AbortController;
  readonly hooks: PromptProgressHooks;
  readonly cancelledFormIds: Set<string>;
  readonly maxCostUsd: number | undefined;
  readonly resolvePermission: PermissionResolver;
  readonly checkDone: () => void;
  readonly markStreamConnected: () => void;
  timedOut: boolean;
  cancelled: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function safeError(error: unknown, secrets: readonly (string | undefined)[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw, secrets);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function normalizeReconnect(
  options: SupervisorReconnectOptions | undefined,
): NormalizedReconnectOptions {
  const initialMs =
    options?.initialMs !== undefined && Number.isFinite(options.initialMs)
      ? Math.max(0, options.initialMs)
      : DEFAULT_RECONNECT_INITIAL_MS;
  const maxCandidate =
    options?.maxMs !== undefined && Number.isFinite(options.maxMs)
      ? Math.max(0, options.maxMs)
      : DEFAULT_RECONNECT_MAX_MS;
  const maxMs = Math.max(initialMs, maxCandidate);
  const jitterRatio =
    options?.jitterRatio !== undefined && Number.isFinite(options.jitterRatio)
      ? Math.min(1, Math.max(0, options.jitterRatio))
      : 0.2;
  const idle = options?.streamIdleTimeoutMs;
  const streamIdleTimeoutMs =
    idle === undefined
      ? DEFAULT_STREAM_IDLE_TIMEOUT_MS
      : Number.isFinite(idle) && idle > 0
        ? idle
        : 0;
  const replay =
    options?.maxReplayEvents !== undefined && Number.isFinite(options.maxReplayEvents)
      ? Math.max(0, Math.floor(options.maxReplayEvents))
      : DEFAULT_MAX_REPLAY_EVENTS;

  return {
    initialMs,
    maxMs,
    jitterRatio,
    random: options?.random ?? Math.random,
    streamIdleTimeoutMs,
    maxReplayEvents: replay,
  };
}

function computeBackoff(attempt: number, options: NormalizedReconnectOptions): number {
  const exponent = Math.max(0, attempt - 1);
  const base = Math.min(options.maxMs, options.initialMs * 2 ** exponent);
  const factor = 1 + (options.random() * 2 - 1) * options.jitterRatio;
  return Math.min(options.maxMs, Math.max(0, Math.round(base * factor)));
}

function extractSequence(record: Record<string, unknown>): number | undefined {
  const durable = asRecord(record.durable);
  for (const candidate of [durable?.seq, record.seq, record.index]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === "string" && /^\d+$/.test(candidate)) return Number(candidate);
  }
  if (typeof record.id === "number" && Number.isFinite(record.id)) return record.id;
  if (typeof record.id === "string" && /^\d+$/.test(record.id)) return Number(record.id);
  return undefined;
}

function toMilestoneEvent(record: Record<string, unknown>): MilestoneEvent | undefined {
  const type = readString(record, "type");
  if (type === undefined) return undefined;
  return record.data !== undefined ? { type, data: record.data } : { type };
}

function extractFailureMessage(
  data: Record<string, unknown> | undefined,
  secrets: readonly (string | undefined)[],
): string {
  const rawError = data?.error;
  const message =
    typeof rawError === "string" ? rawError : readString(asRecord(rawError), "message");
  return redactSecrets(message ?? "OpenCode session execution failed", secrets);
}

function terminalEventFor(
  outcome: PromptExecutionStatus,
  sessionID: string,
  executionError: string | undefined,
): MilestoneEvent | undefined {
  if (outcome === "completed") {
    return { type: "session.execution.succeeded", data: { sessionID } };
  }
  if (outcome === "failed") {
    return {
      type: "session.execution.failed",
      data: {
        sessionID,
        error: { message: executionError ?? "OpenCode session execution failed" },
      },
    };
  }
  if (outcome === "interrupted") {
    return { type: "session.execution.interrupted", data: { sessionID } };
  }
  return undefined;
}

function findSessionLog(
  client: OpenCodeClient,
): ((input: ExperimentalSessionLogInput) => AsyncIterable<unknown>) | undefined {
  const sessionApi = client.session as unknown as { log?: unknown };
  if (typeof sessionApi.log === "function") {
    return sessionApi.log.bind(client.session) as (
      input: ExperimentalSessionLogInput,
    ) => AsyncIterable<unknown>;
  }
  const experimental = (client as unknown as { experimental?: { session?: { log?: unknown } } })
    .experimental;
  const experimentalSession = experimental?.session;
  const log = experimentalSession?.log;
  if (typeof log === "function") {
    return log.bind(experimentalSession) as (
      input: ExperimentalSessionLogInput,
    ) => AsyncIterable<unknown>;
  }
  return undefined;
}

async function countQueuedInboxItems(client: OpenCodeClient, sessionID: string): Promise<number> {
  const inbox = client.session.inbox as unknown as
    { list?: (input: { sessionID: string }) => Promise<readonly unknown[]> } | undefined;
  if (!inbox?.list) return 0;
  const items = await inbox.list({ sessionID }).catch(() => []);
  return items.length;
}

async function cancelForm(
  client: OpenCodeClient,
  sessionID: string,
  formID: string,
  deps: SupervisorDeps,
  cancelledFormIds: Set<string>,
): Promise<void> {
  if (cancelledFormIds.has(formID)) return;
  const formApi = client.session.form as unknown as
    { cancel?: (input: { sessionID: string; formID: string }) => Promise<unknown> } | undefined;
  if (!formApi?.cancel) return;

  cancelledFormIds.add(formID);
  deps.logger.info("Cancelling interactive OpenCode form in headless mode", {
    session_id: sessionID,
    form_id: formID,
  });
  try {
    await formApi.cancel({ sessionID, formID });
  } catch (error) {
    // Let the next polling tick retry instead of leaving the form pending.
    cancelledFormIds.delete(formID);
    deps.logger.debug("Failed to cancel OpenCode form; will retry on next polling tick", {
      session_id: sessionID,
      form_id: formID,
      error: safeError(error, deps.getSecrets()),
    });
  }
}

async function cancelPendingForms(
  client: OpenCodeClient,
  sessionID: string,
  deps: SupervisorDeps,
  cancelledFormIds: Set<string>,
): Promise<void> {
  const formApi = client.session.form as unknown as
    | {
        list?: (input: {
          sessionID: string;
        }) => Promise<readonly { readonly id: string; readonly sessionID?: string }[]>;
      }
    | undefined;
  if (!formApi?.list) return;
  const pending = await formApi.list({ sessionID }).catch(() => []);
  for (const form of pending) {
    if (typeof form.id !== "string" || form.id.length === 0) continue;
    const formSessionID =
      typeof form.sessionID === "string" && form.sessionID.length > 0 ? form.sessionID : sessionID;
    await cancelForm(client, formSessionID, form.id, deps, cancelledFormIds);
  }
}

function createPermissionResolver(
  client: OpenCodeClient,
  deps: SupervisorDeps,
  onPermissionDenied: ((sessionID: string, record: DeniedPermissionRecord) => void) | undefined,
): PermissionResolver {
  const handledIds = new Set<string>();
  const deniedIds = new Set<string>();

  return async (watch, targetSessionID, request) => {
    const requestID = request.id.trim();
    if (requestID.length === 0 || handledIds.has(requestID)) return;
    handledIds.add(requestID);

    const verdict = evaluateRuntimePermission(
      { action: request.action, resources: request.resources },
      watch.effectiveMode,
    );
    deps.logger.info("Resolving headless OpenCode permission request", {
      session_id: targetSessionID,
      action: request.action,
      decision: verdict.decision,
    });

    if (verdict.decision === "reject" && !deniedIds.has(requestID)) {
      deniedIds.add(requestID);
      const secrets = deps.getSecrets();
      const record: DeniedPermissionRecord = {
        action: redactSecrets(request.action, secrets),
        resources: request.resources.map((resource) => redactSecrets(resource, secrets)),
        reason: redactSecrets(verdict.reason, secrets),
      };
      watch.deniedPermissions.push(record);
      if (onPermissionDenied !== undefined) {
        try {
          onPermissionDenied(targetSessionID, record);
        } catch (error) {
          deps.logger.warn("onPermissionDenied callback failed", {
            session_id: targetSessionID,
            error: safeError(error, deps.getSecrets()),
          });
        }
      }
    }

    try {
      await client.permission.reply({
        sessionID: targetSessionID,
        requestID,
        decision: verdict.decision,
        message: verdict.reason,
      });
    } catch (error) {
      // Allow the next polling tick (or a duplicate SSE frame) to retry
      // instead of hanging the headless run until its timeout.
      handledIds.delete(requestID);
      deps.logger.warn("Failed to reply to OpenCode permission request", {
        session_id: targetSessionID,
        request_id: requestID,
        error: safeError(error, deps.getSecrets()),
      });
    }
  };
}

interface SessionWatchHost {
  readonly client: OpenCodeClient;
  readonly deps: SupervisorDeps;
  readonly onStateChange?:
    ((sessionID: string, from: SupervisorState, to: SupervisorState) => void) | undefined;
}

interface SessionWatchOptions {
  readonly sessionID: string;
  readonly effectiveMode: PermissionMode;
  readonly requireTurnAssistant: boolean;
  readonly tracker: MilestoneTracker;
  readonly maxCostUsd?: number | undefined;
  readonly initialState?: SupervisorInitialState | undefined;
}

class SessionWatch {
  readonly sessionID: string;
  readonly effectiveMode: PermissionMode;
  readonly requireTurnAssistant: boolean;
  readonly tracker: MilestoneTracker;
  readonly deniedPermissions: DeniedPermissionRecord[] = [];

  state: SupervisorState = "connecting";
  settled = false;
  timedOut = false;
  cancelled = false;
  outcome: PromptExecutionStatus = "completed";
  executionError: string | undefined;
  promptEnqueuedAt: number;
  sawRunningOrEnqueued: boolean;
  lastSeq: number | undefined;
  lastMilestone: MilestoneSnapshot | undefined;
  latestActiveJobs: ActiveBackgroundJob[];

  readonly maxCostUsd: number | undefined;
  costUsd: number | undefined;
  budgetWarningEmitted = false;
  costLimitExceeded = false;

  private readonly client: OpenCodeClient;
  private readonly deps: SupervisorDeps;
  private readonly onStateChange:
    ((sessionID: string, from: SupervisorState, to: SupervisorState) => void) | undefined;
  private readonly jobsById = new Map<string, ActiveBackgroundJob>();
  private readonly knownChildSessionIds = new Set<string>();
  private sawBackgroundJobs: boolean;
  private lastAssistantIdAtBgStart: string | undefined;
  private backgroundJobsClearedAt: number | undefined;

  constructor(host: SessionWatchHost, options: SessionWatchOptions) {
    this.client = host.client;
    this.deps = host.deps;
    this.onStateChange = host.onStateChange;
    this.sessionID = options.sessionID;
    this.effectiveMode = options.effectiveMode;
    this.requireTurnAssistant = options.requireTurnAssistant;
    this.tracker = options.tracker;
    this.maxCostUsd =
      options.maxCostUsd !== undefined &&
      Number.isFinite(options.maxCostUsd) &&
      options.maxCostUsd > 0
        ? options.maxCostUsd
        : undefined;

    const initialJobs = options.initialState?.activeJobs ?? [];
    this.latestActiveJobs = [...initialJobs];
    for (const job of initialJobs) {
      this.jobsById.set(job.id, job);
      if (job.child_session_id !== undefined) {
        this.knownChildSessionIds.add(job.child_session_id);
      }
    }
    for (const childId of options.initialState?.childIds ?? []) {
      if (childId.length > 0) this.knownChildSessionIds.add(childId);
    }
    this.sawBackgroundJobs = options.initialState?.sawBackgroundJobs ?? initialJobs.length > 0;
    this.lastAssistantIdAtBgStart = options.initialState?.lastAssistantId;
    this.backgroundJobsClearedAt = options.initialState?.bgClearedAt;
    this.promptEnqueuedAt = options.initialState?.promptEnqueuedAt ?? Date.now();
    this.sawRunningOrEnqueued = !options.requireTurnAssistant;
  }

  setState(next: SupervisorState): void {
    if (this.state === next || this.state === "settled") return;
    const from = this.state;
    this.state = next;
    if (this.onStateChange === undefined) return;
    try {
      this.onStateChange(this.sessionID, from, next);
    } catch (error) {
      this.deps.logger.warn("onStateChange callback failed", {
        session_id: this.sessionID,
        error: safeError(error, this.deps.getSecrets()),
      });
    }
  }

  markConnected(): void {
    if (this.state === "connecting") this.setState("watching");
  }

  enterHandoffGrace(): void {
    if (this.state === "connecting" || this.state === "watching") {
      this.setState("handoff_grace");
    }
  }

  resumeWatching(): void {
    if (this.state === "handoff_grace") this.setState("watching");
  }

  markTimedOut(): void {
    if (this.settled) return;
    this.timedOut = true;
    this.outcome = "running";
  }

  markCancelled(): void {
    if (this.settled) return;
    this.cancelled = true;
    this.outcome = "cancelled";
  }

  /**
   * Single transition to terminal state. Once settled, no SSE frame or poll
   * tick can overwrite the outcome or execution error.
   */
  settleOnce(outcome: PromptExecutionStatus, executionError: string | undefined): boolean {
    if (this.settled) return false;
    this.settled = true;
    this.outcome = outcome;
    if (executionError !== undefined) {
      // Redact immediately at capture time, then again defensively on return.
      this.executionError = redactSecrets(executionError, this.deps.getSecrets());
    }
    this.setState("settled");
    return true;
  }

  isTrackedSession(sessionID: string): boolean {
    return sessionID === this.sessionID || this.knownChildSessionIds.has(sessionID);
  }

  getChildSessionIds(): string[] {
    return [...this.knownChildSessionIds];
  }

  /**
   * Records the latest monotonic session cost reported by SSE or polling.
   * Lower/stale values are ignored so a reconnect cannot rewind the guardrail.
   */
  recordCost(costUsd: number): void {
    if (!Number.isFinite(costUsd) || costUsd < 0) return;
    if (this.costUsd === undefined || costUsd > this.costUsd) {
      this.costUsd = costUsd;
    }
  }

  async recordJobs(jobs: readonly ActiveBackgroundJob[]): Promise<void> {
    this.latestActiveJobs = [...jobs];
    this.jobsById.clear();
    const activeChildIds = new Set<string>();
    for (const job of jobs) {
      this.jobsById.set(job.id, job);
      if (job.child_session_id !== undefined) {
        activeChildIds.add(job.child_session_id);
        this.knownChildSessionIds.add(job.child_session_id);
      }
    }
    // Prune completed child session IDs so long-running sessions don't amplify polling O(N).
    for (const known of this.knownChildSessionIds) {
      if (!activeChildIds.has(known)) {
        this.knownChildSessionIds.delete(known);
      }
    }

    if (jobs.length > 0) {
      const needsAssistantAnchor =
        !this.sawBackgroundJobs || this.lastAssistantIdAtBgStart === undefined;
      this.sawBackgroundJobs = true;
      this.backgroundJobsClearedAt = undefined;
      if (needsAssistantAnchor) {
        const snapshot = await this.client.message
          .list({ sessionID: this.sessionID, limit: 6, order: "desc" })
          .catch(() => ({ data: [] }));
        const lastAssistant = snapshot.data.find(
          (message): message is SessionMessageAssistant => message.type === "assistant",
        );
        this.lastAssistantIdAtBgStart = lastAssistant?.id;
      }
    } else if (this.sawBackgroundJobs && this.backgroundJobsClearedAt === undefined) {
      this.backgroundJobsClearedAt = Date.now();
    }
  }

  recordJobUpdate(job: JobInfo): void {
    const info = job as unknown as Record<string, unknown>;
    const id = readString(info, "id");
    if (id === undefined) return;
    const status = readString(info, "status") ?? "unknown";
    const kind = readString(info, "kind") ?? "job";
    const childSessionID =
      readString(info, "childSessionID") ?? readString(info, "child_session_id");
    const rawLabel =
      readString(info, "description") ??
      readString(info, "title") ??
      readString(info, "command") ??
      kind;
    const formatted: ActiveBackgroundJob = {
      id,
      kind,
      status,
      label: redactSecrets(rawLabel.split(/\r?\n/, 1)[0]?.trim() || kind, this.deps.getSecrets()),
      ...(childSessionID !== undefined ? { child_session_id: childSessionID } : {}),
    };

    if (status === "running") {
      this.jobsById.set(id, formatted);
      this.sawBackgroundJobs = true;
      this.backgroundJobsClearedAt = undefined;
    } else {
      this.jobsById.delete(id);
      if (
        this.jobsById.size === 0 &&
        this.sawBackgroundJobs &&
        this.backgroundJobsClearedAt === undefined
      ) {
        this.backgroundJobsClearedAt = Date.now();
      }
    }
    if (formatted.child_session_id !== undefined) {
      this.knownChildSessionIds.add(formatted.child_session_id);
    }
    this.latestActiveJobs = [...this.jobsById.values()];
  }

  isWithinGraceWindow(graceMs: number): boolean {
    return (
      this.sawBackgroundJobs &&
      this.backgroundJobsClearedAt !== undefined &&
      Date.now() - this.backgroundJobsClearedAt < graceMs
    );
  }

  isInHandoffGrace(newestAssistant: SessionMessageAssistant | undefined, graceMs: number): boolean {
    return (
      this.sawBackgroundJobs &&
      newestAssistant !== undefined &&
      newestAssistant.id === this.lastAssistantIdAtBgStart &&
      this.backgroundJobsClearedAt !== undefined &&
      Date.now() - this.backgroundJobsClearedAt < graceMs
    );
  }

  toOutcome(): SupervisedSessionOutcome {
    return {
      sessionId: this.sessionID,
      state: this.state,
      settled: this.settled,
      timedOut: this.timedOut,
      cancelled: this.cancelled,
      outcome: this.outcome,
      ...(this.executionError !== undefined
        ? { executionError: redactSecrets(this.executionError, this.deps.getSecrets()) }
        : {}),
      ...(this.costLimitExceeded ? { costLimitExceeded: true } : {}),
      promptEnqueuedAt: this.promptEnqueuedAt,
      deniedPermissions: [...this.deniedPermissions],
      latestActiveJobs: [...this.latestActiveJobs],
      ...(this.lastMilestone !== undefined ? { milestone: this.lastMilestone } : {}),
    };
  }
}

async function emitMilestone(
  state: SupervisorRunState,
  watch: SessionWatch,
  event: MilestoneEvent,
  invokeCallback: boolean,
): Promise<void> {
  const milestone = watch.tracker.handleEvent(event);
  if (milestone === undefined) return;
  watch.lastMilestone = milestone;
  if (!invokeCallback || state.callbacks.onMilestone === undefined) return;
  try {
    await state.callbacks.onMilestone(milestone);
  } catch (error) {
    state.deps.logger.warn("onMilestone callback failed", {
      session_id: watch.sessionID,
      error: safeError(error, state.deps.getSecrets()),
    });
  }
}

async function settleWatch(
  state: SupervisorRunState,
  watch: SessionWatch,
  outcome: PromptExecutionStatus,
  executionError?: string,
): Promise<boolean> {
  if (watch.settled) return false;

  // Claim settlement synchronously before any callback can yield to the
  // event loop. This is the single race-free transition point.
  const changed = watch.settleOnce(outcome, executionError);
  if (!changed) return false;

  const terminalEvent = terminalEventFor(outcome, watch.sessionID, executionError);
  if (terminalEvent !== undefined) {
    await emitMilestone(state, watch, terminalEvent, true);
  }

  const result = watch.toOutcome();
  if (state.callbacks.onSessionSettled !== undefined) {
    try {
      await state.callbacks.onSessionSettled(result);
    } catch (error) {
      state.deps.logger.warn("onSessionSettled callback failed", {
        session_id: watch.sessionID,
        error: safeError(error, state.deps.getSecrets()),
      });
    }
  }
  state.checkDone();
  return true;
}

async function settleCompleted(state: SupervisorRunState, watch: SessionWatch): Promise<void> {
  if (watch.settled) return;

  // Never report success when the optional budget guardrail has already been
  // exceeded but the settle event beat the next polling tick.
  if (await enforceCostBudget(state, watch)) return;

  const activeJobs = await listActiveBackgroundJobs(
    state.client,
    watch.sessionID,
    state.deps.getSecrets(),
  );
  await watch.recordJobs(activeJobs);

  if (
    activeJobs.length > 0 ||
    watch.latestActiveJobs.length > 0 ||
    watch.isWithinGraceWindow(state.deps.bgHandoffGraceMs)
  ) {
    watch.enterHandoffGrace();
    state.deps.logger.info(
      "OpenCode session went idle while background jobs or handoff grace window active; continuing to wait",
      {
        session_id: watch.sessionID,
        active_jobs: Math.max(activeJobs.length, watch.latestActiveJobs.length),
      },
    );
    return;
  }

  if ((await countQueuedInboxItems(state.client, watch.sessionID)) > 0) {
    watch.enterHandoffGrace();
    state.deps.logger.info(
      "OpenCode session went idle with queued inbox items; continuing to wait",
      { session_id: watch.sessionID },
    );
    return;
  }

  await settleWatch(state, watch, "completed");
}

const BUDGET_WARNING_RATIO = 0.8;

function budgetExceededMessage(costUsd: number, maxCostUsd: number): string {
  return `Session auto-aborted: cost reached $${costUsd.toFixed(4)} (max_cost_usd=$${maxCostUsd.toFixed(2)})`;
}

/**
 * Applies the optional `maxCostUsd` guardrail for one watch.
 *
 * - >=80%: logs once and emits one progress warning (`budgetWarningEmitted`).
 * - >=100%: cascades an abort (inbox/forms/jobs/descendants) and settles the
 *   watch as `interrupted` with a redacted, explicit execution error.
 *
 * Returns `true` when the watch is settled (or already over budget), so callers
 * must stop processing further events for this watch.
 */
async function enforceCostBudget(state: SupervisorRunState, watch: SessionWatch): Promise<boolean> {
  const maxCostUsd = watch.maxCostUsd;
  const costUsd = watch.costUsd;
  if (watch.settled || maxCostUsd === undefined || costUsd === undefined) return false;

  if (costUsd >= maxCostUsd) {
    if (watch.costLimitExceeded) return true;
    watch.costLimitExceeded = true;
    const message = budgetExceededMessage(costUsd, maxCostUsd);
    state.deps.logger.warn("OpenCode session cost limit reached; aborting session tree", {
      session_id: watch.sessionID,
      cost_usd: Number(costUsd.toFixed(6)),
      max_cost_usd: maxCostUsd,
    });
    try {
      await cascadeAbortSession(state.client, watch.sessionID, state.deps.abortSettleMs ?? 0);
    } catch (error) {
      state.deps.logger.warn("Failed to cascade-abort OpenCode session after cost limit", {
        session_id: watch.sessionID,
        error: safeError(error, state.deps.getSecrets()),
      });
    }
    await settleWatch(state, watch, "interrupted", message);
    return true;
  }

  if (costUsd >= maxCostUsd * BUDGET_WARNING_RATIO && !watch.budgetWarningEmitted) {
    watch.budgetWarningEmitted = true;
    const percent = Math.min(100, Math.max(0, Math.round((costUsd / maxCostUsd) * 100)));
    const message = `Cost budget warning: $${costUsd.toFixed(4)} of $${maxCostUsd.toFixed(2)} (${percent}%) spent…`;
    state.deps.logger.warn("OpenCode session approaching cost limit", {
      session_id: watch.sessionID,
      cost_usd: Number(costUsd.toFixed(6)),
      max_cost_usd: maxCostUsd,
      percent,
    });
    if (state.hooks.onProgress !== undefined) {
      try {
        await state.hooks.onProgress(percent, message);
      } catch (error) {
        state.deps.logger.warn("onProgress callback failed while reporting budget warning", {
          session_id: watch.sessionID,
          error: safeError(error, state.deps.getSecrets()),
        });
      }
    }
  }

  return false;
}

async function dispatchEventToWatch(
  state: SupervisorRunState,
  watch: SessionWatch,
  record: Record<string, unknown>,
  invokeMilestoneCallback: boolean,
): Promise<void> {
  if (watch.settled) return;
  const type = readString(record, "type");
  if (type === undefined) return;
  const event = toMilestoneEvent(record);
  if (event === undefined) return;
  const data = asRecord(record.data);

  const sequence = extractSequence(record);
  if (sequence !== undefined) watch.lastSeq = sequence;

  if (type === "experimental.job.updated") {
    const info = asRecord(data?.info);
    if (info === undefined) return;
    const jobSessionID = readString(info, "sessionID");
    if (jobSessionID !== undefined && !watch.isTrackedSession(jobSessionID)) return;
    if (readString(info, "id") === undefined || readString(info, "status") === undefined) return;
    watch.recordJobUpdate(info as unknown as JobInfo);
    await emitMilestone(state, watch, event, invokeMilestoneCallback);
    return;
  }

  if (type === "session.usage.updated") {
    const costUsd = readFiniteNumber(data, "cost") ?? readFiniteNumber(data, "costUsd");
    if (costUsd !== undefined) {
      watch.recordCost(Math.max(0, costUsd));
      if (await enforceCostBudget(state, watch)) return;
    }
    await emitMilestone(state, watch, event, invokeMilestoneCallback);
    return;
  }

  if (type === "session.execution.started") {
    watch.sawRunningOrEnqueued = true;
    watch.resumeWatching();
    await emitMilestone(state, watch, event, invokeMilestoneCallback);
    return;
  }

  if (!watch.sawRunningOrEnqueued) return;

  // Once the cost guardrail has triggered cascadeAbortSession, it exclusively
  // owns settling the watch with its budget-exceeded error message.
  if (watch.costLimitExceeded) return;

  if (type === "session.idle" || type === "session.execution.succeeded") {
    // Terminal milestone emission is owned by settleWatch, and only after the
    // session is actually settled (succeeded may still be waiting on jobs).
    await settleCompleted(state, watch);
    return;
  }

  if (type === "session.execution.failed") {
    const executionError = extractFailureMessage(data, state.deps.getSecrets());
    await settleWatch(state, watch, "failed", executionError);
    return;
  }

  if (type === "session.execution.interrupted") {
    await settleWatch(state, watch, "interrupted");
    return;
  }

  // Any real activity pulls a session out of handoff grace.
  watch.resumeWatching();
  await emitMilestone(state, watch, event, invokeMilestoneCallback);
}

async function dispatchLiveEvent(state: SupervisorRunState, rawEvent: unknown): Promise<void> {
  const record = asRecord(rawEvent);
  if (record === undefined) return;
  const type = readString(record, "type");
  if (type === undefined) return;
  const data = asRecord(record.data);

  if (type === "server.connected") {
    state.markStreamConnected();
    return;
  }

  if (type === "permission.asked") {
    const sessionID = readString(data, "sessionID");
    const requestID = readString(data, "id");
    const action = readString(data, "action");
    if (sessionID === undefined || requestID === undefined || action === undefined) return;
    const watch = state.watches.find((candidate) => candidate.isTrackedSession(sessionID));
    if (watch === undefined) return;
    await state.resolvePermission(watch, sessionID, {
      id: requestID,
      action,
      resources: readStringArray(data?.resources),
    });
    return;
  }

  if (type === "form.created") {
    const form = asRecord(data?.form);
    const sessionID = readString(form, "sessionID");
    const formID = readString(form, "id");
    if (sessionID === undefined || formID === undefined) return;
    if (!state.watches.some((candidate) => candidate.isTrackedSession(sessionID))) return;
    await cancelForm(state.client, sessionID, formID, state.deps, state.cancelledFormIds);
    return;
  }

  const sessionID = readString(data, "sessionID") ?? readString(asRecord(data?.info), "sessionID");
  if (sessionID === undefined) return;
  const watch = state.watches.find((candidate) => candidate.sessionID === sessionID);
  if (watch === undefined) return;
  await dispatchEventToWatch(state, watch, record, true);
}

async function replayWatch(state: SupervisorRunState, watch: SessionWatch): Promise<void> {
  if (watch.settled || watch.lastSeq === undefined || state.reconnect.maxReplayEvents <= 0) return;
  const log = findSessionLog(state.client);
  if (log === undefined) return;

  const after = watch.lastSeq;
  try {
    let replayed = 0;
    for await (const item of log({
      sessionID: watch.sessionID,
      after,
      follow: false,
    })) {
      const record = asRecord(item);
      if (record === undefined) continue;
      if (readString(record, "type") === "log.synced") break;
      if (readString(record, "type") === undefined) continue;
      const sequence = extractSequence(record);
      if (sequence !== undefined) watch.lastSeq = sequence;
      await dispatchEventToWatch(state, watch, record, false);
      replayed += 1;
      if (watch.settled || replayed >= state.reconnect.maxReplayEvents) break;
    }
  } catch (error) {
    state.deps.logger.debug("Durable session.log replay failed; continuing with snapshot + SSE", {
      session_id: watch.sessionID,
      after,
      error: safeError(error, state.deps.getSecrets()),
    });
  }
}

async function runEventStream(state: SupervisorRunState): Promise<void> {
  const { client, controller, deps } = state;
  let attempt = 0;

  while (!controller.signal.aborted) {
    if (
      state.mode === "all"
        ? state.watches.every((watch) => watch.settled)
        : state.watches.some((watch) => watch.settled)
    ) {
      return;
    }

    const attemptController = new AbortController();
    const onRunAbort = (): void => attemptController.abort();
    controller.signal.addEventListener("abort", onRunAbort, { once: true });

    let lastActivityAt = Date.now();
    let watchdogFired = false;
    const idleTimeoutMs = state.reconnect.streamIdleTimeoutMs;
    const watchdog =
      idleTimeoutMs > 0
        ? setInterval(
            () => {
              if (Date.now() - lastActivityAt > idleTimeoutMs) {
                watchdogFired = true;
                attemptController.abort();
              }
            },
            Math.max(25, Math.min(1_000, Math.floor(idleTimeoutMs / 2))),
          )
        : undefined;

    try {
      const stream = client.event.subscribe({
        types: SUPERVISOR_EVENT_TYPES,
        signal: attemptController.signal,
        onActivity: () => {
          lastActivityAt = Date.now();
        },
      });

      state.markStreamConnected();
      for await (const event of stream) {
        lastActivityAt = Date.now();
        if (controller.signal.aborted || attemptController.signal.aborted) break;
        await dispatchLiveEvent(state, event);
        if (
          state.mode === "all"
            ? state.watches.every((watch) => watch.settled)
            : state.watches.some((watch) => watch.settled)
        ) {
          break;
        }
      }

      if (!controller.signal.aborted && !attemptController.signal.aborted) {
        deps.logger.warn("OpenCode SSE stream closed; reconnecting", {
          attempt,
        });
      }
    } catch (error) {
      if (!controller.signal.aborted && !attemptController.signal.aborted) {
        deps.logger.warn("OpenCode SSE stream ended unexpectedly; reconnecting", {
          attempt,
          error: safeError(error, deps.getSecrets()),
        });
      }
    } finally {
      if (watchdog !== undefined) clearInterval(watchdog);
      controller.signal.removeEventListener("abort", onRunAbort);
    }

    if (controller.signal.aborted) return;
    if (
      state.mode === "all"
        ? state.watches.every((watch) => watch.settled)
        : state.watches.some((watch) => watch.settled)
    ) {
      return;
    }

    if (watchdogFired) {
      deps.logger.warn("OpenCode SSE stream went silent; reconnecting", {
        after_ms: idleTimeoutMs,
      });
    }

    attempt += 1;
    deps.onSseFallback?.();
    const backoffMs = computeBackoff(attempt, state.reconnect);
    deps.logger.info("Reconnecting OpenCode SSE stream", {
      attempt,
      backoff_ms: backoffMs,
    });
    await delay(backoffMs, controller.signal);
    if (controller.signal.aborted) return;

    // Backfill after the backoff so events emitted while waiting are not lost.
    for (const watch of state.watches) {
      await replayWatch(state, watch);
    }
    if (controller.signal.aborted) return;
    if (
      state.mode === "all"
        ? state.watches.every((watch) => watch.settled)
        : state.watches.some((watch) => watch.settled)
    ) {
      return;
    }
  }
}

async function pollWatch(
  state: SupervisorRunState,
  watch: SessionWatch,
  tick: number,
  startedAt: number,
  activeMap: Record<string, unknown>,
): Promise<void> {
  const trackedSessions = [watch.sessionID, ...watch.getChildSessionIds()];
  await Promise.all(
    trackedSessions.map(async (targetSessionID) => {
      const permissionApi = state.client.permission as unknown as
        | {
            list?: (input: { sessionID: string }) => Promise<readonly PermissionRequestLike[]>;
          }
        | undefined;
      const pendingPermissions =
        permissionApi?.list !== undefined
          ? await permissionApi.list({ sessionID: targetSessionID }).catch(() => [])
          : [];
      for (const request of pendingPermissions) {
        await state.resolvePermission(watch, targetSessionID, {
          id: request.id,
          action: request.action,
          resources: request.resources,
        });
      }
      // Forms created while SSE was down must not block headless runs.
      await cancelPendingForms(state.client, targetSessionID, state.deps, state.cancelledFormIds);
    }),
  );

  if (watch.maxCostUsd !== undefined) {
    // Roll up spend for the watched session plus every tracked descendant so
    // child subagent runs count toward the same ceiling.
    const costSnapshots = await Promise.all(
      [watch.sessionID, ...watch.getChildSessionIds()].map((sessionID) =>
        state.client.session.get({ sessionID }).catch(() => undefined),
      ),
    );
    let totalCostUsd: number | undefined;
    for (const snapshot of costSnapshots) {
      if (snapshot === undefined || !Number.isFinite(snapshot.cost) || snapshot.cost < 0) continue;
      totalCostUsd = (totalCostUsd ?? 0) + snapshot.cost;
    }
    if (totalCostUsd !== undefined) {
      watch.recordCost(totalCostUsd);
      if (await enforceCostBudget(state, watch)) return;
    }
  }

  const isStillActive = Object.prototype.hasOwnProperty.call(activeMap, watch.sessionID);
  const activeJobs = await listActiveBackgroundJobs(
    state.client,
    watch.sessionID,
    state.deps.getSecrets(),
    activeMap,
  );
  await watch.recordJobs(activeJobs);

  if (state.hooks.onProgress !== undefined) {
    const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
    const bgHint =
      activeJobs.length > 0
        ? ` (${activeJobs.length} background job${activeJobs.length === 1 ? "" : "s"}: ${activeJobs[0]?.label ?? "running"})`
        : "";
    const prefix = watch.requireTurnAssistant
      ? `OpenCode session ${watch.sessionID} still running`
      : `Waiting for OpenCode session ${watch.sessionID}`;
    try {
      await state.hooks.onProgress(tick, `${prefix}${bgHint} (${elapsedSec}s elapsed)…`);
    } catch (error) {
      state.deps.logger.warn("onProgress callback failed during supervisor poll", {
        session_id: watch.sessionID,
        error: safeError(error, state.deps.getSecrets()),
      });
    }
  }

  if (isStillActive) {
    watch.resumeWatching();
    return;
  }

  if (activeJobs.length > 0 || watch.latestActiveJobs.length > 0) {
    watch.enterHandoffGrace();
    return;
  }

  const [sessionSnapshot, recent] = await Promise.all([
    state.client.session.get({ sessionID: watch.sessionID }),
    state.client.message.list({ sessionID: watch.sessionID, limit: 10, order: "desc" }),
  ]);

  watch.recordCost(sessionSnapshot.cost);
  if (await enforceCostBudget(state, watch)) return;
  if (watch.costLimitExceeded) return;

  if (deriveSessionState(sessionSnapshot, false, false) === "running") {
    watch.resumeWatching();
    return;
  }

  if ((await countQueuedInboxItems(state.client, watch.sessionID)) > 0) {
    watch.enterHandoffGrace();
    return;
  }

  const newestAssistant = recent.data.find(
    (message): message is SessionMessageAssistant =>
      message.type === "assistant" &&
      (!watch.requireTurnAssistant || message.time.created >= watch.promptEnqueuedAt),
  );

  if (watch.isInHandoffGrace(newestAssistant, state.deps.bgHandoffGraceMs)) {
    watch.enterHandoffGrace();
    return;
  }

  if (sessionSnapshot.outcome === "interrupted") {
    await settleWatch(state, watch, "interrupted");
    return;
  }

  if (!watch.requireTurnAssistant && newestAssistant === undefined) {
    if (sessionSnapshot.outcome === "failed") {
      await settleWatch(state, watch, "failed");
      return;
    }
    await settleWatch(state, watch, "completed");
    return;
  }

  if (
    newestAssistant !== undefined &&
    newestAssistant.time.completed !== undefined &&
    newestAssistant.finish !== "tool-calls" &&
    newestAssistant.retry === undefined
  ) {
    if (newestAssistant.error !== undefined) {
      if (watch.requireTurnAssistant && sessionSnapshot.outcome !== "failed") return;
      const executionError = redactSecrets(newestAssistant.error.message, state.deps.getSecrets());
      await settleWatch(state, watch, "failed", executionError);
    } else {
      await settleWatch(state, watch, "completed");
    }
  } else if (sessionSnapshot.outcome === "failed") {
    const executionError =
      newestAssistant?.error !== undefined
        ? redactSecrets(newestAssistant.error.message, state.deps.getSecrets())
        : undefined;
    await settleWatch(state, watch, "failed", executionError);
  }
}

async function runPollLoop(state: SupervisorRunState, startedAt: number): Promise<void> {
  const configuredInterval = state.deps.pollIntervalMs;
  const intervalMs = Number.isFinite(configuredInterval) ? Math.max(1, configuredInterval) : 3_000;
  let tick = 0;

  while (!state.controller.signal.aborted) {
    await delay(intervalMs, state.controller.signal);
    if (state.controller.signal.aborted) break;
    tick += 1;

    try {
      const activeMap = await state.client.session.active();
      for (const watch of state.watches) {
        if (watch.settled) continue;
        await pollWatch(state, watch, tick, startedAt, activeMap);
        if (state.controller.signal.aborted) break;
      }
    } catch (error) {
      state.deps.logger.debug("Supervisor polling heartbeat encountered transient error", {
        error: safeError(error, state.deps.getSecrets()),
      });
    }
  }
}

function finalizeRun(state: SupervisorRunState): SuperviseSessionsResult {
  if (state.mode === "any" && state.watches.some((watch) => watch.settled)) {
    for (const watch of state.watches) {
      if (!watch.settled) watch.markCancelled();
    }
  }

  const results = state.watches.map((watch) => watch.toOutcome());
  return {
    mode: state.mode,
    results,
    settledSessionIds: state.watches
      .filter((watch) => watch.settled)
      .map((watch) => watch.sessionID),
    timedOut: state.timedOut,
    cancelled: state.cancelled,
  };
}

async function runSupervisor(options: InternalRunOptions): Promise<SuperviseSessionsResult> {
  const controller = new AbortController();
  const reconnect = normalizeReconnect(options.reconnect);
  const watches = options.sessions.map((spec) => {
    const tracker = new MilestoneTracker({
      sessionId: spec.sessionID,
      getSecrets: options.deps.getSecrets,
      ...(options.milestoneCooldownMs !== undefined
        ? { cooldownMs: options.milestoneCooldownMs }
        : {}),
    });
    return new SessionWatch(
      {
        client: options.client,
        deps: options.deps,
        onStateChange: options.callbacks.onStateChange,
      },
      {
        sessionID: spec.sessionID,
        effectiveMode: spec.effectiveMode,
        requireTurnAssistant: spec.requireTurnAssistant,
        tracker,
        maxCostUsd: options.maxCostUsd,
        initialState: spec.initialState,
      },
    );
  });

  const cancelledFormIds = new Set<string>();
  const resolvePermission = createPermissionResolver(
    options.client,
    options.deps,
    options.callbacks.onPermissionDenied,
  );

  let doneResolved = false;
  let resolveDone!: () => void;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const isDone = (): boolean =>
    options.mode === "all"
      ? watches.every((watch) => watch.settled)
      : watches.some((watch) => watch.settled);

  const checkDone = (): void => {
    if (doneResolved) return;
    if (isDone() || controller.signal.aborted) {
      doneResolved = true;
      resolveDone();
    }
  };

  let resolveConnected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    let resolved = false;
    resolveConnected = () => {
      if (resolved) return;
      resolved = true;
      resolve();
    };
  });

  const state: SupervisorRunState = {
    client: options.client,
    deps: options.deps,
    watches,
    mode: options.mode,
    callbacks: options.callbacks,
    reconnect,
    controller,
    hooks: options.hooks,
    cancelledFormIds,
    maxCostUsd: options.maxCostUsd,
    resolvePermission,
    checkDone,
    markStreamConnected: () => {
      for (const watch of watches) watch.markConnected();
      resolveConnected();
    },
    timedOut: false,
    cancelled: false,
  };

  const onExternalAbort = (): void => {
    state.cancelled = true;
    for (const watch of watches) {
      if (!watch.settled) watch.markCancelled();
    }
    controller.abort();
  };

  if (options.hooks.signal !== undefined) {
    if (options.hooks.signal.aborted) {
      onExternalAbort();
    } else {
      options.hooks.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const waitMs = options.waitMs;
  const timeoutMs =
    typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs > 0 ? waitMs : undefined;
  const timeoutHandle =
    timeoutMs !== undefined
      ? setTimeout(() => {
          state.timedOut = true;
          options.deps.onTimeout?.();
          for (const watch of watches) watch.markTimedOut();
          controller.abort();
        }, timeoutMs)
      : undefined;

  const connectGraceHandle = setTimeout(resolveConnected, SSE_CONNECT_GRACE_MS);
  controller.signal.addEventListener("abort", checkDone);

  const startedAt = Date.now();
  const streamTask = runEventStream(state);
  let pollTask: Promise<void> | undefined;

  try {
    if (options.onEnqueued !== undefined && watches[0] !== undefined) {
      await Promise.race([connectedPromise, waitForAbort(controller.signal)]);
      clearTimeout(connectGraceHandle);

      if (!controller.signal.aborted) {
        const primaryWatch = watches[0];
        primaryWatch.sawRunningOrEnqueued = true;
        const enqueued = await options.onEnqueued(controller.signal, resolveConnected);
        if ("cancelledBeforeSend" in enqueued) {
          state.cancelled = true;
          watches.forEach((watch) => watch.markCancelled());
          controller.abort();
        } else {
          primaryWatch.promptEnqueuedAt = enqueued.promptEnqueuedAt;
        }
      }
    } else {
      clearTimeout(connectGraceHandle);
      for (const watch of watches) watch.sawRunningOrEnqueued = true;
    }

    if (!controller.signal.aborted && watches.length > 0) {
      pollTask = runPollLoop(state, startedAt);
    }

    checkDone();
    await donePromise;
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    clearTimeout(connectGraceHandle);
    options.hooks.signal?.removeEventListener("abort", onExternalAbort);
    controller.signal.removeEventListener("abort", checkDone);
    if (!controller.signal.aborted) controller.abort();
    await Promise.allSettled(pollTask === undefined ? [streamTask] : [streamTask, pollTask]);
  }

  return finalizeRun(state);
}

export async function superviseSession(
  options: SuperviseSessionOptions,
): Promise<SupervisedSessionOutcome> {
  const result = await runSupervisor({
    client: options.client,
    sessions: [
      {
        sessionID: options.sessionID,
        effectiveMode: options.effectiveMode,
        requireTurnAssistant: options.onEnqueued !== undefined,
        ...(options.initialState !== undefined ? { initialState: options.initialState } : {}),
      },
    ],
    mode: "all",
    waitMs: options.waitMs,
    hooks: options.hooks ?? {},
    deps: options.deps,
    callbacks: {
      onMilestone: options.onMilestone,
      onStateChange: options.onStateChange,
      onPermissionDenied: options.onPermissionDenied,
      onSessionSettled: options.onSessionSettled,
    },
    reconnect: options.reconnect,
    milestoneCooldownMs: options.milestoneCooldownMs,
    maxCostUsd: options.maxCostUsd,
    onEnqueued: options.onEnqueued,
  });

  const outcome = result.results[0];
  if (outcome === undefined) {
    throw new Error("SessionSupervisor produced no outcome for the requested session.");
  }
  return outcome;
}

export async function superviseSessions(
  options: SuperviseSessionsOptions,
): Promise<SuperviseSessionsResult> {
  const mode = options.mode ?? "all";
  const sessionIDs = [...new Set(options.sessionIDs)];
  if (sessionIDs.length === 0) {
    return { mode, results: [], settledSessionIds: [], timedOut: false, cancelled: false };
  }

  const modeFor = (sessionID: string): PermissionMode =>
    typeof options.effectiveMode === "function"
      ? options.effectiveMode(sessionID)
      : options.effectiveMode;

  return runSupervisor({
    client: options.client,
    sessions: sessionIDs.map((sessionID) => ({
      sessionID,
      effectiveMode: modeFor(sessionID),
      requireTurnAssistant: false,
    })),
    mode,
    waitMs: options.waitMs,
    hooks: options.hooks ?? {},
    deps: options.deps,
    callbacks: {
      onMilestone: options.onMilestone,
      onStateChange: options.onStateChange,
      onPermissionDenied: options.onPermissionDenied,
      onSessionSettled: options.onSessionSettled,
    },
    reconnect: options.reconnect,
    milestoneCooldownMs: options.milestoneCooldownMs,
    maxCostUsd: options.maxCostUsd,
  });
}
