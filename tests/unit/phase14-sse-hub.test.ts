import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.js";
import { SseEventHub } from "../../src/opencode/sse-hub.js";

const SESSION_A = "ses_hub_alpha";
const SESSION_B = "ses_hub_beta";
const SECRET = "sk-sse-hub-secret-24680";
const silentLogger = createLogger({ level: "error", write: () => undefined });

interface StreamOptions {
  readonly types?: readonly string[];
  readonly signal?: AbortSignal;
}

interface ControlledSubscription {
  readonly queue: unknown[];
  waiter: ((result: IteratorResult<unknown>) => void) | undefined;
  aborted: boolean;
}

interface ControlledStream {
  readonly calls: StreamOptions[];
  readonly subscribe: (options: StreamOptions) => AsyncIterable<unknown>;
  emit(event: unknown): void;
}

function createControlledStream(): ControlledStream {
  const calls: StreamOptions[] = [];
  const subscriptions = new Set<ControlledSubscription>();

  const deliver = (state: ControlledSubscription): void => {
    if (state.aborted || state.waiter === undefined || state.queue.length === 0) return;
    const waiter = state.waiter;
    state.waiter = undefined;
    waiter({ value: state.queue.shift(), done: false });
  };

  const finish = (state: ControlledSubscription): void => {
    state.aborted = true;
    subscriptions.delete(state);
    const waiter = state.waiter;
    state.waiter = undefined;
    waiter?.({ value: undefined, done: true });
  };

  const subscribe = (options: StreamOptions): AsyncIterable<unknown> => {
    calls.push(options);
    const state: ControlledSubscription = { queue: [], waiter: undefined, aborted: false };
    subscriptions.add(state);

    const onAbort = (): void => finish(state);
    if (options.signal?.aborted === true) {
      finish(state);
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    return {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<unknown>> {
            if (state.aborted) return Promise.resolve({ value: undefined, done: true });
            if (state.queue.length > 0) {
              return Promise.resolve({ value: state.queue.shift(), done: false });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => {
              state.waiter = resolve;
            });
          },
          return(): Promise<IteratorResult<unknown>> {
            if (!state.aborted) finish(state);
            return Promise.resolve({ value: undefined, done: true });
          },
        };
      },
    };
  };

  return {
    calls,
    subscribe,
    emit(event: unknown): void {
      for (const state of [...subscriptions]) {
        state.queue.push(event);
        deliver(state);
      }
    },
  };
}

type StreamFactory = (signal: AbortSignal) => AsyncIterable<unknown>;

interface ScriptedStream {
  readonly calls: StreamOptions[];
  readonly subscribe: (options: StreamOptions) => AsyncIterable<unknown>;
}

function createScriptedStream(factories: readonly StreamFactory[]): ScriptedStream {
  const calls: StreamOptions[] = [];
  return {
    calls,
    subscribe(options: StreamOptions): AsyncIterable<unknown> {
      calls.push(options);
      const factory = factories[Math.min(calls.length - 1, factories.length - 1)];
      if (factory === undefined || options.signal === undefined) {
        throw new Error("Invalid scripted SSE stream");
      }
      return factory(options.signal);
    },
  };
}

function failingStream(message: string): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next(): Promise<IteratorResult<unknown>> {
          return Promise.reject(new Error(message));
        },
      };
    },
  };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function idleStream(signal: AbortSignal): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<unknown> {
      return {
        next(): Promise<IteratorResult<unknown>> {
          return waitForAbort(signal).then(() => ({ value: undefined, done: true }));
        },
      };
    },
  };
}

function makeClient(subscribe: (options: StreamOptions) => AsyncIterable<unknown>): OpenCodeClient {
  return { event: { subscribe } } as unknown as OpenCodeClient;
}

function event(
  type: string,
  data: Record<string, unknown> = {},
  seq?: number,
): Record<string, unknown> {
  return {
    type,
    data,
    ...(seq !== undefined ? { durable: { aggregateID: "session", seq, version: 1 } } : {}),
  };
}

function jobEvent(
  sessionId: string,
  id: string,
  status: string,
  seq?: number,
): Record<string, unknown> {
  return event(
    "experimental.job.updated",
    { info: { id, sessionID: sessionId, status, kind: "shell" } },
    seq,
  );
}

async function flushMicrotasks(iterations = 96): Promise<void> {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}

function makeHub(
  stream: {
    readonly subscribe: (options: StreamOptions) => AsyncIterable<unknown>;
  },
  overrides: {
    readonly eventTypes?: readonly string[];
    readonly reconnectInitialMs?: number;
    readonly reconnectMaxMs?: number;
    readonly onReconnect?: () => void;
    readonly logger?: ReturnType<typeof createLogger>;
    readonly getSecrets?: () => readonly (string | undefined)[];
  } = {},
): SseEventHub {
  return new SseEventHub({
    client: makeClient(stream.subscribe),
    logger: overrides.logger ?? silentLogger,
    getSecrets: overrides.getSecrets ?? (() => []),
    ...(overrides.eventTypes !== undefined ? { eventTypes: overrides.eventTypes } : {}),
    ...(overrides.reconnectInitialMs !== undefined
      ? { reconnectInitialMs: overrides.reconnectInitialMs }
      : {}),
    ...(overrides.reconnectMaxMs !== undefined ? { reconnectMaxMs: overrides.reconnectMaxMs } : {}),
    ...(overrides.onReconnect !== undefined ? { onReconnect: overrides.onReconnect } : {}),
  });
}

describe("SseEventHub stream multiplexing", () => {
  it("shares one subscription across concurrent subscribers and fans out every event", async () => {
    const stream = createControlledStream();
    const hub = makeHub(stream);
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = hub.subscribe(first);
    const unsubscribeSecond = hub.subscribe(second);

    expect(stream.calls).toHaveLength(1);
    expect(hub.subscriberCount).toBe(2);
    expect(hub.isRunning).toBe(true);
    expect(stream.calls[0]?.types).toEqual(
      expect.arrayContaining([
        "session.execution.started",
        "session.idle",
        "permission.asked",
        "permission.replied",
        "experimental.job.updated",
        "session.usage.updated",
      ]),
    );

    const started = event("session.execution.started", { sessionID: SESSION_A }, 1);
    const usage = event("session.usage.updated", { sessionID: SESSION_A, cost: 0.5 }, 2);
    stream.emit(started);
    stream.emit(usage);
    await flushMicrotasks();

    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    expect(first).toHaveBeenNthCalledWith(1, started);
    expect(first).toHaveBeenNthCalledWith(2, usage);
    expect(second).toHaveBeenNthCalledWith(1, started);
    expect(second).toHaveBeenNthCalledWith(2, usage);
    expect(hub.getProjection(SESSION_A)?.costUsd).toBe(0.5);

    unsubscribeFirst();
    unsubscribeSecond();
  });

  it("forwards custom event types to the shared subscription", () => {
    const stream = createControlledStream();
    const hub = makeHub(stream, { eventTypes: ["session.idle", "permission.replied"] });

    const unsubscribe = hub.subscribe(() => undefined);
    expect(stream.calls[0]?.types).toEqual(["session.idle", "permission.replied"]);

    unsubscribe();
  });

  it("ref-counts subscribers and restarts cleanly after the last unsubscribe", async () => {
    const stream = createControlledStream();
    const hub = makeHub(stream);
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();

    const unsubscribeFirst = hub.subscribe(first);
    const unsubscribeSecond = hub.subscribe(second);
    const firstSignal = stream.calls[0]?.signal;

    expect(firstSignal?.aborted).toBe(false);
    unsubscribeFirst();
    expect(hub.subscriberCount).toBe(1);
    expect(hub.isRunning).toBe(true);
    expect(firstSignal?.aborted).toBe(false);

    stream.emit(event("session.idle", { sessionID: SESSION_A }));
    await flushMicrotasks();
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);

    unsubscribeSecond();
    unsubscribeSecond();
    expect(hub.subscriberCount).toBe(0);
    expect(hub.isRunning).toBe(false);
    expect(firstSignal?.aborted).toBe(true);

    const unsubscribeThird = hub.subscribe(third);
    const secondSignal = stream.calls[1]?.signal;
    expect(stream.calls).toHaveLength(2);
    expect(hub.isRunning).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    stream.emit(event("session.idle", { sessionID: SESSION_A }));
    await flushMicrotasks();
    expect(third).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();

    hub.close();
    expect(hub.isRunning).toBe(false);
    expect(hub.subscriberCount).toBe(0);
    expect(secondSignal?.aborted).toBe(true);
    expect(hub.getAllProjections()).toEqual([]);

    unsubscribeThird();
  });
});

describe("SseEventHub session projections", () => {
  it("tracks status transitions, monotonic cost and sequence metadata", async () => {
    const stream = createControlledStream();
    const hub = makeHub(stream);
    const unsubscribe = hub.subscribe(() => undefined);
    const before = Date.now();

    stream.emit(event("session.execution.started", { sessionID: SESSION_A }, 10));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)).toMatchObject({
      sessionId: SESSION_A,
      status: "running",
      activeJobCount: 0,
      pendingPermissionCount: 0,
      lastSeq: 10,
      lastEventType: "session.execution.started",
    });

    stream.emit(event("session.usage.updated", { sessionID: SESSION_A, cost: 0.42 }, 11));
    stream.emit(event("session.usage.updated", { sessionID: SESSION_A, cost: 0.1 }, 12));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.status).toBe("running");
    expect(hub.getProjection(SESSION_A)?.costUsd).toBe(0.42);
    expect(hub.getProjection(SESSION_A)?.lastSeq).toBe(12);
    expect(hub.getProjection(SESSION_A)?.lastEventType).toBe("session.usage.updated");

    stream.emit(event("session.execution.failed", { sessionID: SESSION_A }, 13));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.status).toBe("failed");

    stream.emit(event("session.execution.started", { sessionID: SESSION_A }, 14));
    stream.emit(event("session.execution.succeeded", { sessionID: SESSION_A }, 15));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.status).toBe("idle");
    expect(hub.getProjection(SESSION_A)?.lastEventType).toBe("session.execution.succeeded");

    stream.emit(event("session.execution.started", { sessionID: SESSION_B }, 16));
    stream.emit(event("session.execution.interrupted", { sessionID: SESSION_B }, 17));
    stream.emit(event("session.idle", { sessionID: SESSION_B }, 18));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_B)?.status).toBe("idle");
    expect(hub.getProjection(SESSION_B)?.lastSeq).toBe(18);

    stream.emit(event("filesystem.changed", { file: "README.md" }));
    await flushMicrotasks();
    expect(
      hub
        .getAllProjections()
        .map((projection) => projection.sessionId)
        .sort(),
    ).toEqual([SESSION_A, SESSION_B]);

    const projection = hub.getProjection(SESSION_A);
    expect(projection?.updatedAt).toBeGreaterThanOrEqual(before);
    expect(projection?.updatedAt).toBeLessThanOrEqual(Date.now());

    unsubscribe();
  });

  it("deduplicates permissions and tracks running background jobs", async () => {
    const stream = createControlledStream();
    const hub = makeHub(stream);
    const unsubscribe = hub.subscribe(() => undefined);

    stream.emit(event("session.execution.started", { sessionID: SESSION_A }, 1));
    stream.emit(event("permission.asked", { sessionID: SESSION_A, id: "perm_1" }, 2));
    stream.emit(event("permission.asked", { sessionID: SESSION_A, id: "perm_1" }, 3));
    stream.emit(event("permission.asked", { sessionID: SESSION_A, id: "perm_2" }, 4));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.pendingPermissionCount).toBe(2);

    stream.emit(event("permission.replied", { sessionID: SESSION_A, requestID: "perm_1" }, 5));
    stream.emit(
      event("permission.replied", { sessionID: SESSION_A, requestID: "perm_unknown" }, 6),
    );
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.pendingPermissionCount).toBe(1);

    stream.emit(jobEvent(SESSION_A, "job_1", "running", 7));
    stream.emit(jobEvent(SESSION_A, "job_1", "running", 8));
    stream.emit(jobEvent(SESSION_A, "job_2", "running", 9));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.activeJobCount).toBe(2);

    stream.emit(jobEvent(SESSION_A, "job_1", "completed", 10));
    stream.emit(jobEvent(SESSION_A, "job_unknown", "cancelled", 11));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)?.activeJobCount).toBe(1);

    stream.emit(jobEvent(SESSION_A, "job_2", "error", 12));
    await flushMicrotasks();
    expect(hub.getProjection(SESSION_A)).toMatchObject({
      status: "running",
      activeJobCount: 0,
      pendingPermissionCount: 1,
      lastSeq: 12,
      lastEventType: "experimental.job.updated",
    });

    unsubscribe();
  });
});

describe("SseEventHub resilience", () => {
  it("reconnects with backoff and invokes onReconnect while subscribers remain", async () => {
    vi.useFakeTimers();
    try {
      const stream = createScriptedStream([
        () => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield event("session.execution.started", { sessionID: SESSION_A });
          },
        }),
        (signal) => idleStream(signal),
      ]);
      const onReconnect = vi.fn();
      const hub = makeHub(stream, {
        reconnectInitialMs: 100,
        reconnectMaxMs: 400,
        onReconnect,
      });
      const seen: string[] = [];
      const unsubscribe = hub.subscribe((rawEvent) => {
        const type = rawEvent.type;
        if (typeof type === "string") seen.push(type);
      });

      await flushMicrotasks();
      expect(stream.calls).toHaveLength(1);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(hub.isRunning).toBe(true);
      expect(hub.getProjection(SESSION_A)?.status).toBe("running");

      await vi.advanceTimersByTimeAsync(99);
      expect(stream.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();

      expect(stream.calls).toHaveLength(2);
      expect(onReconnect).toHaveBeenCalledTimes(1);
      expect(hub.isRunning).toBe(true);
      expect(seen).toEqual(["session.execution.started"]);

      unsubscribe();
      expect(hub.isRunning).toBe(false);
      expect(stream.calls[0]?.signal?.aborted).toBe(true);
      expect(stream.calls[1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("escalates backoff and caps it at reconnectMaxMs", async () => {
    vi.useFakeTimers();
    try {
      const stream = createScriptedStream([
        () => failingStream("boom-1"),
        () => failingStream("boom-2"),
        (signal) => idleStream(signal),
      ]);
      const onReconnect = vi.fn();
      const hub = makeHub(stream, {
        reconnectInitialMs: 100,
        reconnectMaxMs: 150,
        onReconnect,
      });
      const unsubscribe = hub.subscribe(() => undefined);

      await flushMicrotasks();
      expect(stream.calls).toHaveLength(1);
      expect(onReconnect).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
      expect(stream.calls).toHaveLength(2);
      expect(onReconnect).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(149);
      expect(stream.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(stream.calls).toHaveLength(3);
      expect(hub.isRunning).toBe(true);

      unsubscribe();
      expect(hub.isRunning).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates throwing listeners and redacts their errors", async () => {
    const logLines: string[] = [];
    const logger = createLogger({
      level: "debug",
      write: (line) => logLines.push(line),
    });
    const stream = createControlledStream();
    const hub = makeHub(stream, { logger, getSecrets: () => [SECRET] });

    const throwing = vi.fn(() => {
      throw new Error(`sync failure ${SECRET}`);
    });
    const rejecting = vi.fn(async () => {
      await Promise.resolve();
      throw new Error(`async failure ${SECRET}`);
    });
    const healthy = vi.fn();

    const unsubscribeThrowing = hub.subscribe(throwing);
    const unsubscribeRejecting = hub.subscribe(rejecting);
    const unsubscribeHealthy = hub.subscribe(healthy);

    stream.emit(event("session.execution.started", { sessionID: SESSION_A }));
    await flushMicrotasks();
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(rejecting).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledTimes(1);

    stream.emit(event("session.idle", { sessionID: SESSION_A }));
    await flushMicrotasks();
    expect(healthy).toHaveBeenCalledTimes(2);
    expect(hub.getProjection(SESSION_A)?.status).toBe("idle");

    const failureLines = logLines.filter((line) => line.includes("SSE hub listener failed"));
    expect(failureLines).toHaveLength(4);
    const joined = logLines.join("\n");
    expect(joined).not.toContain(SECRET);
    expect(joined).toContain("[REDACTED]");

    unsubscribeThrowing();
    unsubscribeRejecting();
    unsubscribeHealthy();
  });
});
