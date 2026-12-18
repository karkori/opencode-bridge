import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.js";
import {
  enqueueAndWaitForPrompt,
  waitUntilSessionSettles,
  type WaiterDeps,
} from "../../src/opencode/waiter.js";

const SECRET = "sk-waiter-secret-24680";
const SESSION_ID = "ses_main1234";
const silentLogger = createLogger({ level: "error", write: () => undefined });

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

interface StreamEvent {
  readonly event: Record<string, unknown>;
  readonly delayMs?: number;
}

function createEventStream(options: {
  readonly events?: readonly StreamEvent[];
  readonly ready?: Promise<void>;
  readonly gateMs?: number;
  readonly onSignal?: (signal: AbortSignal) => void;
}) {
  return (request: { readonly signal: AbortSignal }) => {
    options.onSignal?.(request.signal);
    return {
      async *[Symbol.asyncIterator]() {
        yield { type: "server.connected", data: {} };
        if (options.ready) {
          await Promise.race([options.ready, waitForAbort(request.signal)]);
        }
        if (request.signal.aborted) return;
        await sleep(options.gateMs ?? 10, request.signal);
        for (const item of options.events ?? []) {
          if (request.signal.aborted) return;
          if (item.delayMs !== undefined && item.delayMs > 0) {
            await sleep(item.delayMs, request.signal);
          }
          if (request.signal.aborted) return;
          yield item.event;
        }
        await waitForAbort(request.signal);
      },
    };
  };
}

function sessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SESSION_ID,
    projectID: "proj_1",
    title: "Waiter session",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, idle: 2_000 },
    outcome: "succeeded",
    location: { directory: "/workspace/app" },
    ...overrides,
  };
}

interface ClientOverrides {
  readonly subscribe?: (request: { readonly signal: AbortSignal }) => AsyncIterable<unknown>;
  readonly session?: Record<string, unknown>;
  readonly message?: Record<string, unknown>;
  readonly permission?: Record<string, unknown>;
  readonly job?: Record<string, unknown>;
}

function makeClient(overrides: ClientOverrides = {}): OpenCodeClient {
  const sessionDefaults = {
    get: vi.fn().mockResolvedValue(sessionInfo()),
    active: vi.fn().mockResolvedValue({}),
    list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
    diff: vi.fn().mockResolvedValue([]),
    prompt: vi.fn().mockResolvedValue({
      id: "inbox_1",
      type: "user",
      time: { created: Date.now() },
    }),
    interrupt: vi.fn().mockResolvedValue({ interrupted: false }),
    inbox: { list: vi.fn().mockResolvedValue([]) },
    form: {
      list: vi.fn().mockResolvedValue([]),
      cancel: vi.fn().mockResolvedValue(undefined),
    },
  };
  const messageDefaults = { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) };
  const permissionDefaults = {
    list: vi.fn().mockResolvedValue([]),
    reply: vi.fn().mockResolvedValue(undefined),
  };
  const jobDefaults = { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() };

  return {
    event: {
      subscribe:
        overrides.subscribe ??
        (() => ({
          async *[Symbol.asyncIterator]() {
            await Promise.resolve();
            yield { type: "server.connected", data: {} };
          },
        })),
    },
    session: { ...sessionDefaults, ...(overrides.session ?? {}) },
    message: { ...messageDefaults, ...(overrides.message ?? {}) },
    permission: { ...permissionDefaults, ...(overrides.permission ?? {}) },
    experimental: { job: { ...jobDefaults, ...(overrides.job ?? {}) } },
  } as unknown as OpenCodeClient;
}

function waiterDeps(
  overrides: { readonly pollIntervalMs?: number; readonly bgHandoffGraceMs?: number } = {},
): WaiterDeps {
  return {
    config: { maxDiffChars: 2_000, maxMessageChars: 600 },
    logger: silentLogger,
    getSecrets: () => [SECRET],
    pollIntervalMs: overrides.pollIntervalMs ?? 15,
    bgHandoffGraceMs: overrides.bgHandoffGraceMs ?? 30,
  };
}

function inboxReady(ready: Deferred<void>): () => void {
  return () => {
    ready.resolve();
  };
}

describe("enqueueAndWaitForPrompt", () => {
  it("times out to status running without aborting the OpenCode session", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    let subscribedSignal: AbortSignal | undefined;

    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        onSignal: (signal) => {
          subscribedSignal = signal;
        },
      }),
      session: {
        active: vi.fn().mockResolvedValue({ [SESSION_ID]: "running" }),
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
        interrupt: vi.fn().mockResolvedValue({ interrupted: false }),
      },
    });

    const startedAt = Date.now();
    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "please wait",
        timeoutMs: 40,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps({ pollIntervalMs: 15 }),
    );

    expect(result.status).toBe("running");
    expect(result.note).toContain("was NOT aborted");
    expect(result.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(client.session.interrupt).not.toHaveBeenCalled();
    expect(client.experimental?.job?.cancel).not.toHaveBeenCalled();
    expect(subscribedSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("maps SSE session.execution.failed to a redacted failed result", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        events: [
          {
            event: {
              type: "session.execution.failed",
              data: { sessionID: SESSION_ID, error: { message: `provider failed with ${SECRET}` } },
            },
            delayMs: 5,
          },
        ],
      }),
      session: {
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
      },
    });

    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 400,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps(),
    );

    expect(result.status).toBe("failed");
    expect(result.error).toContain("[REDACTED]");
    expect(result.error).not.toContain(SECRET);
    expect(client.session.interrupt).not.toHaveBeenCalled();
  });

  it("attaches actionable guidance note when provider rejects a tool name > 64 chars", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        events: [
          {
            event: {
              type: "session.execution.failed",
              data: {
                sessionID: SESSION_ID,
                error: {
                  message: "AI.Error.InvalidRequest: `name` must be at most 64 characters, got 72",
                },
              },
            },
            delayMs: 5,
          },
        ],
      }),
      session: {
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
      },
    });

    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 400,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps({ pollIntervalMs: 15 }),
    );

    expect(result.status).toBe("failed");
    expect(result.error).toContain("at most 64 characters, got 72");
    expect(result.note).toContain("exceeding 64 characters");
    expect(result.note).toContain("do NOT switch models");
  });

  it("maps SSE session.execution.interrupted to an interrupted result", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        events: [
          {
            event: {
              type: "session.execution.interrupted",
              data: { sessionID: SESSION_ID, reason: "user" },
            },
            delayMs: 5,
          },
        ],
      }),
      session: {
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
      },
    });

    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 400,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps(),
    );

    expect(result.status).toBe("interrupted");
    expect(result.error).toBeUndefined();
  });

  it("auto-cancels SSE form.created so headless runs cannot hang", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const formCancel = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        events: [
          {
            event: {
              type: "form.created",
              data: { form: { id: "form_1", sessionID: SESSION_ID, title: "Pick one" } },
            },
            delayMs: 5,
          },
          {
            event: { type: "session.idle", data: { sessionID: SESSION_ID } },
            delayMs: 15,
          },
        ],
      }),
      session: {
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
        form: {
          list: vi.fn().mockResolvedValue([]),
          cancel: formCancel,
        },
      },
    });

    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 400,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps(),
    );

    expect(result.status).toBe("completed");
    expect(formCancel).toHaveBeenCalledWith({ sessionID: SESSION_ID, formID: "form_1" });
  });

  it("cleans up immediately when the external AbortSignal fires", async () => {
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const controller = new AbortController();
    const promptStarted = deferred<void>();
    let subscribedSignal: AbortSignal | undefined;

    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        onSignal: (signal) => {
          subscribedSignal = signal;
        },
      }),
      session: {
        active: vi.fn().mockResolvedValue({ [SESSION_ID]: "running" }),
        prompt: vi.fn().mockImplementation(() => {
          release();
          promptStarted.resolve();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
        interrupt: vi.fn().mockResolvedValue({ interrupted: false }),
      },
    });

    const run = enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 1_000,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: { signal: controller.signal },
      },
      waiterDeps(),
    );

    await promptStarted.promise;
    const cancelledAt = Date.now();
    controller.abort();
    const result = await run;

    expect(result.status).toBe("cancelled");
    expect(result.note).toContain("MCP client cancelled waiting");
    expect(subscribedSignal?.aborted).toBe(true);
    expect(client.session.interrupt).not.toHaveBeenCalled();
    expect(Date.now() - cancelledAt).toBeLessThan(500);
  });

  it("waits for running background jobs and settles once they finish", async () => {
    const startedAt = Date.now();
    const jobsUntil = startedAt + 40;
    const ready = deferred<void>();
    const release = inboxReady(ready);
    const jobList = vi.fn().mockImplementation(() =>
      Promise.resolve(
        Date.now() < jobsUntil
          ? [
              {
                kind: "shell",
                id: "job_1",
                sessionID: SESSION_ID,
                status: "running",
                command: "npm test",
                time: { created: startedAt, started: startedAt },
              },
            ]
          : [],
      ),
    );
    const client = makeClient({
      subscribe: createEventStream({
        ready: ready.promise,
        events: [
          {
            event: { type: "session.idle", data: { sessionID: SESSION_ID } },
            delayMs: 0,
          },
          {
            event: { type: "session.idle", data: { sessionID: SESSION_ID } },
            delayMs: 20,
          },
          {
            event: { type: "session.idle", data: { sessionID: SESSION_ID } },
            delayMs: 40,
          },
          {
            event: { type: "session.idle", data: { sessionID: SESSION_ID } },
            delayMs: 140,
          },
        ],
      }),
      session: {
        active: vi.fn().mockResolvedValue({ [SESSION_ID]: "running" }),
        prompt: vi.fn().mockImplementation(() => {
          release();
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
      },
      job: { list: jobList },
    });

    const result = await enqueueAndWaitForPrompt(
      client,
      {
        sessionID: SESSION_ID,
        promptText: "run",
        timeoutMs: 800,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {},
      },
      waiterDeps({ pollIntervalMs: 25, bgHandoffGraceMs: 100 }),
    );

    expect(result.status).toBe("completed");
    expect(jobList.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
    expect(client.session.interrupt).not.toHaveBeenCalled();
  });
});

describe("waitUntilSessionSettles", () => {
  it("does not settle while session.inbox.list reports queued items", async () => {
    let queued = 1;
    const client = makeClient({
      subscribe: createEventStream({}),
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        inbox: {
          list: vi
            .fn()
            .mockImplementation(() => Promise.resolve(queued > 0 ? [{ id: "inbox_1" }] : [])),
        },
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    });

    let settled = false;
    const run = waitUntilSessionSettles(
      client,
      SESSION_ID,
      500,
      "safe",
      {},
      waiterDeps({ pollIntervalMs: 15 }),
    ).then(() => {
      settled = true;
    });

    await sleep(50);
    expect(settled).toBe(false);
    expect(client.session.inbox.list).toHaveBeenCalled();

    queued = 0;
    await Promise.race([
      run,
      sleep(1_000).then(() => {
        throw new Error("waitUntilSessionSettles did not settle after inbox drained");
      }),
    ]);
    expect(settled).toBe(true);
  });
});
