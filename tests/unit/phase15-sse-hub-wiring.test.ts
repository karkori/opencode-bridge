import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";

const SESSION_ID = "ses_phase15_wire";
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

    if (options.signal?.aborted === true) {
      finish(state);
    } else {
      options.signal?.addEventListener("abort", () => finish(state), { once: true });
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

function liveEvent(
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

async function flushMicrotasks(iterations = 96): Promise<void> {
  for (let index = 0; index < iterations; index += 1) {
    await Promise.resolve();
  }
}

function makeService(client: OpenCodeClient): OpenCodeBridgeService {
  return new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, { client });
}

function baseSession() {
  return {
    id: SESSION_ID,
    projectID: "proj_1",
    title: "Phase 15 wiring",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    outcome: "succeeded" as const,
    location: { directory: "/workspace/demo" },
  };
}

function makeStatusClient(stream: ControlledStream): OpenCodeClient {
  return {
    event: { subscribe: stream.subscribe },
    session: {
      get: vi.fn().mockResolvedValue(baseSession()),
      active: vi.fn().mockResolvedValue({}),
      list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      diff: vi.fn().mockResolvedValue([]),
    },
    message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    permission: { list: vi.fn().mockResolvedValue([]) },
    experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
  } as unknown as OpenCodeClient;
}

describe("OpenCodeBridgeService SSE hub wiring", () => {
  it("shares a single event.subscribe stream across two live subscribers", async () => {
    const stream = createControlledStream();
    const service = makeService({
      event: { subscribe: stream.subscribe },
    } as unknown as OpenCodeClient);

    try {
      const first = vi.fn();
      const second = vi.fn();
      const unsubscribeFirst = await service.subscribeLiveEvents(first);
      const unsubscribeSecond = await service.subscribeLiveEvents(second);

      expect(stream.calls).toHaveLength(1);
      expect(stream.calls[0]?.types).toEqual(
        expect.arrayContaining([
          "session.execution.started",
          "session.idle",
          "permission.asked",
          "session.usage.updated",
        ]),
      );

      const started = liveEvent("session.execution.started", { sessionID: SESSION_ID }, 1);
      stream.emit(started);
      await flushMicrotasks();

      expect(first).toHaveBeenCalledWith(started);
      expect(second).toHaveBeenCalledWith(started);
      expect(stream.calls[0]?.signal?.aborted).toBe(false);

      unsubscribeFirst();
      expect(stream.calls[0]?.signal?.aborted).toBe(false);

      stream.emit(liveEvent("session.idle", { sessionID: SESSION_ID }, 2));
      await flushMicrotasks();
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(2);

      unsubscribeSecond();
      expect(stream.calls[0]?.signal?.aborted).toBe(true);
    } finally {
      service.close();
    }
  });

  it("updates getLiveProjection in real time from incoming SSE events", async () => {
    const stream = createControlledStream();
    const service = makeService({
      event: { subscribe: stream.subscribe },
    } as unknown as OpenCodeClient);

    try {
      const unsubscribe = await service.subscribeLiveEvents(() => undefined);
      expect(service.getLiveProjection(SESSION_ID)).toBeUndefined();

      stream.emit(liveEvent("session.execution.started", { sessionID: SESSION_ID }, 10));
      await flushMicrotasks();
      expect(service.getLiveProjection(SESSION_ID)).toMatchObject({
        sessionId: SESSION_ID,
        status: "running",
        activeJobCount: 0,
        pendingPermissionCount: 0,
        lastSeq: 10,
        lastEventType: "session.execution.started",
      });

      stream.emit(liveEvent("session.usage.updated", { sessionID: SESSION_ID, cost: 0.37 }, 11));
      stream.emit(liveEvent("permission.asked", { sessionID: SESSION_ID, id: "perm_1" }, 12));
      await flushMicrotasks();
      expect(service.getLiveProjection(SESSION_ID)).toMatchObject({
        status: "running",
        costUsd: 0.37,
        pendingPermissionCount: 1,
        lastSeq: 12,
        lastEventType: "permission.asked",
      });

      stream.emit(liveEvent("session.idle", { sessionID: SESSION_ID }, 13));
      await flushMicrotasks();
      expect(service.getLiveProjection(SESSION_ID)).toMatchObject({
        status: "idle",
        lastSeq: 13,
        lastEventType: "session.idle",
      });

      unsubscribe();
    } finally {
      service.close();
    }
  });

  it("enriches getSessionStatus with live cost and a just-started execution", async () => {
    const stream = createControlledStream();
    const service = makeService(makeStatusClient(stream));

    try {
      const unsubscribe = await service.subscribeLiveEvents(() => undefined);
      stream.emit(liveEvent("session.usage.updated", { sessionID: SESSION_ID, cost: 0.75 }, 1));
      stream.emit(liveEvent("session.execution.started", { sessionID: SESSION_ID }, 2));
      await flushMicrotasks();

      const status = await service.getSessionStatus({ session_id: SESSION_ID });
      expect(status.status).toBe("running");
      expect(status.cost_usd).toBe(0.75);

      unsubscribe();
    } finally {
      service.close();
    }
  });

  it("closes the hub and clears projections on service.close()", async () => {
    const stream = createControlledStream();
    const service = makeService({
      event: { subscribe: stream.subscribe },
    } as unknown as OpenCodeClient);

    const unsubscribe = await service.subscribeLiveEvents(() => undefined);
    stream.emit(liveEvent("session.execution.started", { sessionID: SESSION_ID }, 1));
    await flushMicrotasks();

    expect(service.getLiveProjection(SESSION_ID)).toMatchObject({ status: "running" });
    const signal = stream.calls[0]?.signal;
    expect(signal?.aborted).toBe(false);

    service.close();

    expect(signal?.aborted).toBe(true);
    expect(service.getLiveProjection(SESSION_ID)).toBeUndefined();

    stream.emit(liveEvent("session.idle", { sessionID: SESSION_ID }, 2));
    await flushMicrotasks();
    expect(service.getLiveProjection(SESSION_ID)).toBeUndefined();

    unsubscribe();
  });
});
