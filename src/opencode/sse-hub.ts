import type { OpenCodeClient } from "@opencode/client";
import { redactSecrets } from "../config.js";
import type { Logger } from "../logger.js";

/**
 * Ref-counted multiplexer for the OpenCode 2.x SSE stream.
 *
 * A single `client.event.subscribe()` stream is shared by every subscriber.
 * The hub also maintains a bounded, in-memory projection per session so the
 * UI and tools can answer status questions without extra RPC round-trips.
 */

const DEFAULT_RECONNECT_INITIAL_MS = 250;
const DEFAULT_RECONNECT_MAX_MS = 8_000;

/**
 * Superset of the supervisor event types. `permission.replied` is required to
 * keep the pending-permission projection accurate after a headless reply.
 */
const DEFAULT_EVENT_TYPES = [
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "permission.asked",
  "permission.replied",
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

export interface SessionLiveProjection {
  readonly sessionId: string;
  readonly status: "running" | "idle" | "failed" | "interrupted";
  readonly costUsd?: number;
  readonly activeJobCount: number;
  readonly pendingPermissionCount: number;
  readonly lastSeq?: number;
  readonly lastEventType?: string;
  readonly updatedAt: number;
}

export interface SseHubOptions {
  readonly client: OpenCodeClient;
  readonly logger: Logger;
  readonly getSecrets: () => readonly (string | undefined)[];
  readonly eventTypes?: readonly string[] | undefined;
  readonly reconnectInitialMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly onReconnect?: (() => void) | undefined;
}

type SseHubListener = (event: Record<string, unknown>) => void | Promise<void>;

interface EventSubscribeOptionsLike {
  readonly types?: readonly string[];
  readonly signal?: AbortSignal;
}

interface EventApiLike {
  subscribe(options: EventSubscribeOptionsLike): AsyncIterable<unknown>;
}

interface ProjectionPatch {
  readonly status?: SessionLiveProjection["status"];
  readonly costUsd?: number;
  readonly activeJobCount?: number;
  readonly pendingPermissionCount?: number;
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

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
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

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, Math.max(0, ms));
    const onAbort = (): void => finish();
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class SseEventHub {
  private readonly client: OpenCodeClient;
  private readonly logger: Logger;
  private readonly getSecrets: () => readonly (string | undefined)[];
  private readonly eventTypes: readonly string[];
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly onReconnect: (() => void) | undefined;

  private readonly listeners = new Set<SseHubListener>();
  private readonly projections = new Map<string, SessionLiveProjection>();
  private readonly runningJobs = new Map<string, Set<string>>();
  private readonly pendingPermissions = new Map<string, Set<string>>();

  private controller: AbortController | undefined;
  private running = false;

  constructor(options: SseHubOptions) {
    this.client = options.client;
    this.logger = options.logger;
    this.getSecrets = options.getSecrets;
    this.eventTypes = options.eventTypes ?? DEFAULT_EVENT_TYPES;
    this.onReconnect = options.onReconnect;

    const initialMs =
      options.reconnectInitialMs !== undefined && Number.isFinite(options.reconnectInitialMs)
        ? Math.max(0, options.reconnectInitialMs)
        : DEFAULT_RECONNECT_INITIAL_MS;
    const maxCandidate =
      options.reconnectMaxMs !== undefined && Number.isFinite(options.reconnectMaxMs)
        ? Math.max(0, options.reconnectMaxMs)
        : DEFAULT_RECONNECT_MAX_MS;
    this.reconnectInitialMs = initialMs;
    this.reconnectMaxMs = Math.max(initialMs, maxCandidate);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  get isRunning(): boolean {
    return this.running;
  }

  subscribe(listener: SseHubListener): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.startStream();

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (!this.listeners.delete(listener)) return;
      if (this.listeners.size === 0) this.stopStream();
    };
  }

  getProjection(sessionId: string): SessionLiveProjection | undefined {
    return this.projections.get(sessionId);
  }

  getAllProjections(): readonly SessionLiveProjection[] {
    return [...this.projections.values()];
  }

  close(): void {
    this.stopStream();
    this.listeners.clear();
    this.projections.clear();
    this.runningJobs.clear();
    this.pendingPermissions.clear();
  }

  private startStream(): void {
    if (this.controller !== undefined) return;
    const controller = new AbortController();
    this.controller = controller;
    this.running = true;

    void (async () => {
      try {
        await this.runStream(controller);
      } catch (error) {
        this.logger.warn("SSE event hub loop failed", {
          error: this.safeError(error),
        });
      } finally {
        if (this.controller === controller) {
          this.controller = undefined;
          this.running = false;
        }
      }
    })();
  }

  private stopStream(): void {
    const controller = this.controller;
    this.controller = undefined;
    this.running = false;
    controller?.abort();
  }

  private async runStream(controller: AbortController): Promise<void> {
    const eventApi = this.client.event as unknown as EventApiLike;
    let attempt = 0;

    while (!controller.signal.aborted && this.listeners.size > 0) {
      let closeError: unknown;
      let closedUnexpectedly = false;

      try {
        const stream = eventApi.subscribe({
          types: [...this.eventTypes],
          signal: controller.signal,
        });
        for await (const rawEvent of stream) {
          if (controller.signal.aborted) break;
          await this.handleEvent(rawEvent);
        }
        if (!controller.signal.aborted) closedUnexpectedly = true;
      } catch (error) {
        if (!controller.signal.aborted) {
          closedUnexpectedly = true;
          closeError = error;
        }
      }

      if (controller.signal.aborted || this.listeners.size === 0) return;
      if (!closedUnexpectedly) return;

      attempt += 1;
      if (closeError !== undefined) {
        this.logger.warn("OpenCode SSE stream ended unexpectedly; reconnecting", {
          attempt,
          error: this.safeError(closeError),
        });
      } else {
        this.logger.warn("OpenCode SSE stream closed; reconnecting", { attempt });
      }

      this.notifyReconnect();

      const backoffMs = this.computeBackoff(attempt);
      this.logger.info("Reconnecting OpenCode SSE event hub", {
        attempt,
        backoff_ms: backoffMs,
        subscribers: this.listeners.size,
      });
      await abortableDelay(backoffMs, controller.signal);
    }
  }

  private notifyReconnect(): void {
    if (this.onReconnect === undefined) return;
    try {
      this.onReconnect();
    } catch (error) {
      this.logger.warn("onReconnect callback failed", { error: this.safeError(error) });
    }
  }

  private computeBackoff(attempt: number): number {
    const exponent = Math.max(0, attempt - 1);
    const base = this.reconnectInitialMs * 2 ** exponent;
    return Math.min(this.reconnectMaxMs, Math.max(0, Math.round(base)));
  }

  private async handleEvent(rawEvent: unknown): Promise<void> {
    const record = asRecord(rawEvent);
    if (record === undefined) return;
    const type = readString(record, "type");
    if (type === undefined) return;

    try {
      this.applyProjection(record, type);
    } catch (error) {
      this.logger.warn("Failed to update SSE hub projection", {
        event_type: type,
        error: this.safeError(error),
      });
    }

    await this.fanOut(record);
  }

  private async fanOut(record: Record<string, unknown>): Promise<void> {
    const type = readString(record, "type");
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue;
      try {
        await Promise.resolve(listener(record));
      } catch (error) {
        this.logger.warn("SSE hub listener failed", {
          ...(type !== undefined ? { event_type: type } : {}),
          error: this.safeError(error),
        });
      }
    }
  }

  private applyProjection(record: Record<string, unknown>, type: string): void {
    const data = asRecord(record.data);
    const now = Date.now();

    if (type === "experimental.job.updated") {
      this.applyJobUpdate(record, data, now, type);
      return;
    }

    const sessionId = readString(data, "sessionID");
    if (sessionId === undefined) return;

    switch (type) {
      case "session.execution.started":
        this.updateProjection(sessionId, { status: "running" }, record, type, now);
        return;
      case "session.idle":
      case "session.execution.succeeded":
        this.updateProjection(sessionId, { status: "idle" }, record, type, now);
        return;
      case "session.execution.failed":
        this.updateProjection(sessionId, { status: "failed" }, record, type, now);
        return;
      case "session.execution.interrupted":
        this.updateProjection(sessionId, { status: "interrupted" }, record, type, now);
        return;
      case "session.usage.updated": {
        const reportedCost = readFiniteNumber(data, "cost") ?? readFiniteNumber(data, "costUsd");
        const previousCost = this.projections.get(sessionId)?.costUsd;
        const costUsd =
          reportedCost === undefined
            ? undefined
            : Math.max(previousCost ?? 0, Math.max(0, reportedCost));
        this.updateProjection(
          sessionId,
          costUsd !== undefined ? { costUsd } : {},
          record,
          type,
          now,
        );
        return;
      }
      case "permission.asked": {
        const requestId = readString(data, "id");
        const pending = this.pendingPermissionsFor(sessionId);
        if (requestId !== undefined) pending.add(requestId);
        this.updateProjection(
          sessionId,
          { pendingPermissionCount: pending.size },
          record,
          type,
          now,
        );
        return;
      }
      case "permission.replied": {
        const requestId =
          readString(data, "requestID") ?? readString(data, "requestId") ?? readString(data, "id");
        const pending = this.pendingPermissionsFor(sessionId);
        if (requestId !== undefined) pending.delete(requestId);
        if (pending.size === 0) this.pendingPermissions.delete(sessionId);
        this.updateProjection(
          sessionId,
          { pendingPermissionCount: pending.size },
          record,
          type,
          now,
        );
        return;
      }
      default:
        return;
    }
  }

  private applyJobUpdate(
    record: Record<string, unknown>,
    data: Record<string, unknown> | undefined,
    now: number,
    type: string,
  ): void {
    const info = asRecord(data?.info) ?? data;
    const sessionId = readString(info, "sessionID") ?? readString(data, "sessionID");
    if (sessionId === undefined) return;

    const jobId = readString(info, "id");
    const status = readString(info, "status");
    const running = this.runningJobsFor(sessionId);

    if (jobId !== undefined && status !== undefined) {
      if (status === "running") {
        running.add(jobId);
      } else {
        running.delete(jobId);
      }
      if (running.size === 0) this.runningJobs.delete(sessionId);
    }

    this.updateProjection(sessionId, { activeJobCount: running.size }, record, type, now);
  }

  private updateProjection(
    sessionId: string,
    patch: ProjectionPatch,
    record: Record<string, unknown>,
    type: string,
    now: number,
  ): void {
    const existing = this.projections.get(sessionId);
    const base: SessionLiveProjection = existing ?? {
      sessionId,
      status: "idle",
      activeJobCount: 0,
      pendingPermissionCount: 0,
      updatedAt: now,
    };
    const seq = extractSequence(record);

    this.projections.set(sessionId, {
      ...base,
      ...patch,
      ...(seq !== undefined ? { lastSeq: seq } : {}),
      lastEventType: type,
      updatedAt: now,
    });
  }

  private runningJobsFor(sessionId: string): Set<string> {
    let jobs = this.runningJobs.get(sessionId);
    if (jobs === undefined) {
      jobs = new Set<string>();
      this.runningJobs.set(sessionId, jobs);
    }
    return jobs;
  }

  private pendingPermissionsFor(sessionId: string): Set<string> {
    let pending = this.pendingPermissions.get(sessionId);
    if (pending === undefined) {
      pending = new Set<string>();
      this.pendingPermissions.set(sessionId, pending);
    }
    return pending;
  }

  private safeError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    return redactSecrets(raw, this.getSecrets());
  }
}
