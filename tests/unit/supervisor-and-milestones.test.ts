import type { ExperimentalSessionLogInput, OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/logger.js";
import type { DeniedPermissionRecord } from "../../src/formatters.js";
import { MilestoneTracker, type MilestoneSnapshot } from "../../src/opencode/milestones.js";
import {
  type SupervisedSessionOutcome,
  type SupervisorDeps,
  type SupervisorState,
  superviseSession,
  superviseSessions,
} from "../../src/opencode/supervisor.js";

const SECRET = "sk-supervisor-secret-13579";
const SESSION = "ses_super1234";
const OTHER_SESSION = "ses_super5678";
const CHILD_SESSION = "ses_child1234";
const silentLogger = createLogger({ level: "error", write: () => undefined });

interface StreamItem {
  readonly event: Record<string, unknown>;
  readonly delayMs?: number;
}

interface StreamScript {
  readonly events?: readonly StreamItem[];
  readonly throwAfter?: Error;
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

function event(
  type: string,
  data: Record<string, unknown> = {},
): Record<string, unknown> & { readonly type: string } {
  return { type, data };
}

interface SubscribeOptions {
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
}

interface StreamHarness {
  readonly subscribe: (options: SubscribeOptions) => AsyncIterable<unknown>;
  readonly calls: { readonly options: SubscribeOptions; readonly signal: AbortSignal }[];
}

function createStream(scripts: readonly StreamScript[]): StreamHarness {
  const calls: { readonly options: SubscribeOptions; readonly signal: AbortSignal }[] = [];
  const subscribe = (options: SubscribeOptions): AsyncIterable<unknown> => {
    calls.push({ options, signal: options.signal });
    const script = scripts[Math.min(calls.length - 1, scripts.length - 1)] ?? {};
    return {
      async *[Symbol.asyncIterator]() {
        options.onActivity?.();
        yield event("server.connected");
        for (const item of script.events ?? []) {
          if (options.signal.aborted) return;
          if (item.delayMs !== undefined && item.delayMs > 0) {
            await sleep(item.delayMs, options.signal);
          }
          if (options.signal.aborted) return;
          options.onActivity?.();
          yield item.event;
        }
        if (script.throwAfter !== undefined) throw script.throwAfter;
        await waitForAbort(options.signal);
      },
    };
  };
  return { subscribe, calls };
}

function sessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SESSION,
    projectID: "proj_1",
    title: "Supervisor session",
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

function assistantMessage(
  id: string,
  createdAt: number,
  completedAt = createdAt + 10,
): Record<string, unknown> {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    time: { created: createdAt, completed: completedAt },
    finish: "stop",
    content: [{ type: "text", text: "Done." }],
  };
}

interface ClientOverrides {
  readonly subscribe?: (options: SubscribeOptions) => AsyncIterable<unknown>;
  readonly session?: Record<string, unknown>;
  readonly message?: Record<string, unknown>;
  readonly permission?: Record<string, unknown>;
  readonly job?: Record<string, unknown>;
  readonly experimentalSession?: Record<string, unknown>;
}

function makeClient(overrides: ClientOverrides = {}): OpenCodeClient {
  const defaultStream = createStream([{}]);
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
      subscribe: overrides.subscribe ?? defaultStream.subscribe,
    },
    session: { ...sessionDefaults, ...(overrides.session ?? {}) },
    message: { ...messageDefaults, ...(overrides.message ?? {}) },
    permission: { ...permissionDefaults, ...(overrides.permission ?? {}) },
    experimental: {
      job: { ...jobDefaults, ...(overrides.job ?? {}) },
      ...(overrides.experimentalSession !== undefined
        ? { session: overrides.experimentalSession }
        : {}),
    },
  } as unknown as OpenCodeClient;
}

function supervisorDeps(
  overrides: { readonly pollIntervalMs?: number; readonly bgHandoffGraceMs?: number } = {},
): SupervisorDeps {
  return {
    config: { maxDiffChars: 2_000, maxMessageChars: 600 },
    logger: silentLogger,
    getSecrets: () => [SECRET],
    pollIntervalMs: overrides.pollIntervalMs ?? 10,
    bgHandoffGraceMs: overrides.bgHandoffGraceMs ?? 20,
  };
}

function fastReconnect(overrides: Record<string, unknown> = {}) {
  return {
    initialMs: 1,
    maxMs: 2,
    jitterRatio: 0,
    streamIdleTimeoutMs: 0,
    ...overrides,
  };
}

describe("MilestoneTracker", () => {
  it("classifies planning -> editing -> testing -> verifying -> completed", () => {
    let now = 1_000_000;
    const tracker = new MilestoneTracker({
      sessionId: SESSION,
      getSecrets: () => [SECRET],
      cooldownMs: 45_000,
      now: () => now,
    });

    const emitted: MilestoneSnapshot[] = [];
    const track = (type: string, data: Record<string, unknown> = {}) => {
      const snapshot = tracker.handleEvent(event(type, { sessionID: SESSION, ...data }));
      if (snapshot !== undefined) emitted.push(snapshot);
      return snapshot;
    };

    for (let step = 1; step <= 4; step += 1) {
      track("session.step.started");
      now += 1_000;
    }
    expect(tracker.getSnapshot().step).toBe(4);
    expect(tracker.getSnapshot().phase).toBe("planning");

    track("session.tool.input.started", { id: "tool_edit", name: "edit" });
    const editing = track("session.tool.called", {
      id: "tool_edit",
      input: { filePath: "src/security.ts" },
    });
    expect(editing?.phase).toBe("editing");
    expect(editing?.reason).toBe("phase_change");
    expect(editing?.summary).toContain("editing src/security.ts");

    now += 1_000;
    track("session.tool.input.started", { id: "tool_test", name: "bash" });
    const testing = track("session.tool.called", {
      id: "tool_test",
      input: { command: "npx vitest run tests/unit" },
    });
    expect(testing?.phase).toBe("testing");
    expect(testing?.summary).toContain("testing npx vitest run tests/unit");

    now += 1_000;
    track("session.tool.input.started", { id: "tool_verify", name: "bash" });
    const verifying = track("session.tool.called", {
      id: "tool_verify",
      input: { command: "npx tsc --noEmit" },
    });
    expect(verifying?.phase).toBe("verifying");
    expect(verifying?.summary).toContain("verifying npx tsc --noEmit");

    track("session.usage.updated", { cost: 0.02 });
    const completed = track("session.execution.succeeded");

    expect(completed?.phase).toBe("completed");
    expect(completed?.reason).toBe("terminal");
    expect(completed?.costUsd).toBe(0.02);
    expect(completed?.summary).toContain("Step 4");
    expect(completed?.summary).toContain("completed");
    expect(completed?.summary).toContain("$0.02");
    expect(emitted.map((snapshot) => snapshot.phase)).toEqual([
      "planning",
      "editing",
      "editing",
      "testing",
      "verifying",
      "completed",
    ]);
  });

  it("throttles non-transition milestones with the default 45s cooldown", () => {
    let now = 0;
    const tracker = new MilestoneTracker({
      sessionId: SESSION,
      cooldownMs: 45_000,
      now: () => now,
      startedAt: 0,
    });
    const step = () => tracker.handleEvent(event("session.step.started", { sessionID: SESSION }));

    const first = step();
    expect(first?.reason).toBe("phase_change");

    now = 44_999;
    expect(step()).toBeUndefined();

    now = 45_000;
    const cooldown = step();
    expect(cooldown?.reason).toBe("cooldown");

    now = 45_001;
    expect(step()).toBeUndefined();

    now = 90_001;
    expect(step()?.reason).toBe("cooldown");

    now = 91_000;
    const editingStarted = tracker.handleEvent(
      event("session.tool.input.started", {
        sessionID: SESSION,
        id: "tool_1",
        name: "edit",
      }),
    );
    expect(editingStarted?.reason).toBe("phase_change");
    expect(editingStarted?.phase).toBe("editing");
    const editing = tracker.handleEvent(
      event("session.tool.called", {
        sessionID: SESSION,
        id: "tool_1",
        input: { filePath: "src/app.ts" },
      }),
    );
    expect(editing?.reason).toBe("phase_change");
    expect(editing?.phase).toBe("editing");
    expect(editing?.summary).toContain("editing src/app.ts");

    now = 92_000;
    expect(
      tracker.handleEvent(
        event("session.tool.input.started", {
          sessionID: SESSION,
          id: "tool_2",
          name: "edit",
        }),
      ),
    ).toBeUndefined();
    expect(
      tracker.handleEvent(
        event("session.tool.called", {
          sessionID: SESSION,
          id: "tool_2",
          input: { filePath: "src/other.ts" },
        }),
      ),
    ).toBeUndefined();
  });

  it("drops text, reasoning and tool-input deltas in O(1) without buffering", () => {
    let now = 10_000;
    const tracker = new MilestoneTracker({
      sessionId: SESSION,
      cooldownMs: 45_000,
      now: () => now,
    });

    tracker.handleEvent(event("session.step.started", { sessionID: SESSION }));
    tracker.handleEvent(
      event("session.tool.input.started", { sessionID: SESSION, id: "tool_1", name: "edit" }),
    );
    const editing = tracker.handleEvent(
      event("session.tool.called", {
        sessionID: SESSION,
        id: "tool_1",
        input: { filePath: "src/app.ts" },
      }),
    );
    expect(editing?.phase).toBe("editing");

    const hugeDelta = "x".repeat(1_000_000);
    now += 1_000;
    expect(
      tracker.handleEvent(event("session.text.delta", { sessionID: SESSION, delta: hugeDelta })),
    ).toBeUndefined();
    expect(
      tracker.handleEvent(
        event("session.reasoning.delta", { sessionID: SESSION, delta: hugeDelta }),
      ),
    ).toBeUndefined();
    expect(
      tracker.handleEvent(
        event("session.tool.input.delta", { sessionID: SESSION, delta: hugeDelta }),
      ),
    ).toBeUndefined();

    const snapshot = tracker.getSnapshot();
    expect(snapshot.phase).toBe("editing");
    expect(snapshot.step).toBe(1);
    expect(snapshot.activeTool).toBe("edit");
    expect(snapshot.summary).toContain("editing src/app.ts");
    expect(snapshot.summary.length).toBeLessThan(200);
  });

  it("redacts secrets, strips newlines and bounds milestone lines", () => {
    const tracker = new MilestoneTracker({
      sessionId: SESSION,
      getSecrets: () => [SECRET],
      cooldownMs: 0,
      now: () => 1_000,
      startedAt: 0,
      maxChars: 120,
    });

    tracker.handleEvent(event("session.step.started", { sessionID: SESSION }));
    tracker.handleEvent(
      event("session.tool.input.started", { sessionID: SESSION, id: "tool_1", name: "edit" }),
    );
    const leakedPath = tracker.handleEvent(
      event("session.tool.called", {
        sessionID: SESSION,
        id: "tool_1",
        input: { filePath: `src/${SECRET}\nnext-line.ts` },
      }),
    );

    expect(leakedPath?.summary).toContain("[REDACTED]");
    expect(leakedPath?.summary).not.toContain(SECRET);
    expect(leakedPath?.summary).not.toContain("\n");
    expect(leakedPath?.summary.length).toBeLessThanOrEqual(120);

    const failed = tracker.handleEvent(
      event("session.execution.failed", {
        sessionID: SESSION,
        error: { message: `Authorization: Bearer ${SECRET}` },
      }),
    );
    expect(failed?.phase).toBe("failed");
    expect(failed?.summary).toContain("[REDACTED]");
    expect(failed?.summary).not.toContain(SECRET);

    const longTracker = new MilestoneTracker({
      sessionId: SESSION,
      now: () => 1_000,
      startedAt: 0,
      maxChars: 80,
      cooldownMs: 0,
    });
    longTracker.handleEvent(event("session.step.started", { sessionID: SESSION }));
    longTracker.handleEvent(
      event("session.tool.input.started", { sessionID: SESSION, id: "tool_2", name: "edit" }),
    );
    const long = longTracker.handleEvent(
      event("session.tool.called", {
        sessionID: SESSION,
        id: "tool_2",
        input: { filePath: `src/${"a".repeat(500)}.ts` },
      }),
    );
    expect(long?.summary.length).toBeLessThanOrEqual(80);
  });

  it("tracks active background jobs without changing the current phase", () => {
    let now = 5_000;
    const tracker = new MilestoneTracker({
      sessionId: SESSION,
      cooldownMs: 45_000,
      now: () => now,
    });
    tracker.handleEvent(event("session.step.started", { sessionID: SESSION }));

    tracker.handleEvent(
      event("experimental.job.updated", {
        info: {
          id: "job_1",
          sessionID: SESSION,
          kind: "subagent",
          status: "running",
          agent: "runner",
          description: "unit tests",
          time: { started: now },
        },
      }),
    );
    expect(tracker.getSnapshot().activeJobsCount).toBe(1);

    now += 1_000;
    tracker.handleEvent(
      event("experimental.job.updated", {
        info: {
          id: "job_1",
          sessionID: SESSION,
          kind: "subagent",
          status: "completed",
          agent: "runner",
          description: "unit tests",
          time: { started: 5_000, completed: now },
        },
      }),
    );
    expect(tracker.getSnapshot().activeJobsCount).toBe(0);
    expect(tracker.getSnapshot().phase).toBe("planning");
  });
});

describe("superviseSession", () => {
  it("transitions connecting -> watching -> handoff_grace -> settled", async () => {
    let jobsRunning = true;
    const jobStartedAt = Date.now();
    const stream = createStream([
      {
        events: [
          { event: event("session.idle", { sessionID: SESSION }), delayMs: 10 },
          { event: event("session.idle", { sessionID: SESSION }), delayMs: 80 },
        ],
      },
    ]);
    const transitions: string[] = [];
    const milestones: string[] = [];

    const client = makeClient({
      subscribe: stream.subscribe,
      job: {
        list: vi.fn().mockImplementation(() =>
          Promise.resolve(
            jobsRunning
              ? [
                  {
                    kind: "subagent",
                    id: "job_handoff",
                    sessionID: SESSION,
                    status: "running",
                    agent: "runner",
                    description: "child task",
                    childSessionID: CHILD_SESSION,
                    time: { started: jobStartedAt },
                  },
                ]
              : [],
          ),
        ),
      },
    });

    const run = superviseSession({
      client,
      sessionID: SESSION,
      waitMs: 2_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 10, bgHandoffGraceMs: 20 }),
      reconnect: fastReconnect(),
      onStateChange: (_sessionID, from, to) => {
        transitions.push(`${from}->${to}`);
      },
      onMilestone: (milestone) => {
        milestones.push(milestone.phase);
      },
    });

    await sleep(35);
    jobsRunning = false;
    const outcome = await run;

    expect(outcome.settled).toBe(true);
    expect(outcome.outcome).toBe("completed");
    expect(transitions).toEqual(
      expect.arrayContaining([
        "connecting->watching",
        "watching->handoff_grace",
        "handoff_grace->settled",
      ]),
    );
    expect(milestones).toContain("completed");
  });

  it("keeps the first terminal outcome when later SSE and poll signals race (settleOnce)", async () => {
    const settledResults: SupervisedSessionOutcome[] = [];
    const stream = createStream([
      {
        events: [
          {
            event: event("session.execution.failed", {
              sessionID: SESSION,
              error: { message: `provider exploded with ${SECRET}` },
            }),
            delayMs: 5,
          },
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 5 },
          { event: event("session.idle", { sessionID: SESSION }), delayMs: 5 },
        ],
      },
    ]);

    const outcome = await superviseSession({
      client: makeClient({ subscribe: stream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 50 }),
      reconnect: fastReconnect(),
      onSessionSettled: (result) => {
        settledResults.push(result);
      },
    });

    expect(outcome.settled).toBe(true);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.executionError).toContain("[REDACTED]");
    expect(outcome.executionError).not.toContain(SECRET);
    expect(settledResults).toHaveLength(1);
    expect(settledResults[0]?.outcome).toBe("failed");
  });

  it("claims settlement before awaiting milestones so a concurrent poll cannot overwrite it", async () => {
    let releaseFailedMilestone!: () => void;
    const failedMilestoneGate = new Promise<void>((resolve) => {
      releaseFailedMilestone = resolve;
    });

    const stream = createStream([
      {
        events: [
          {
            event: event("session.execution.failed", {
              sessionID: SESSION,
              error: { message: "terminal failure" },
            }),
            delayMs: 1,
          },
        ],
      },
    ]);

    const run = superviseSession({
      client: makeClient({ subscribe: stream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 10 }),
      reconnect: fastReconnect(),
      onMilestone: async (milestone) => {
        if (milestone.phase === "failed") {
          await failedMilestoneGate;
        }
      },
    });

    // Let the poll run several times while the failed milestone callback is
    // still pending; it must not settle the session as "completed".
    await sleep(30);
    releaseFailedMilestone();
    const outcome = await run;

    expect(outcome.outcome).toBe("failed");
    expect(outcome.executionError).toBe("terminal failure");
  });

  it("settles on session.execution.succeeded and session.execution.interrupted", async () => {
    const succeededStream = createStream([
      {
        events: [
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 5 },
        ],
      },
    ]);
    const succeeded = await superviseSession({
      client: makeClient({ subscribe: succeededStream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });
    expect(succeeded.outcome).toBe("completed");
    expect(succeeded.settled).toBe(true);

    const interruptedStream = createStream([
      {
        events: [
          {
            event: event("session.execution.interrupted", {
              sessionID: SESSION,
              reason: "user",
            }),
            delayMs: 5,
          },
        ],
      },
    ]);
    const interrupted = await superviseSession({
      client: makeClient({ subscribe: interruptedStream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });
    expect(interrupted.outcome).toBe("interrupted");
    expect(interrupted.executionError).toBeUndefined();
  });

  it("reconnects with backoff and backfills durable events via session.log", async () => {
    const logCalls: ExperimentalSessionLogInput[] = [];
    const stream = createStream([
      {
        events: [
          {
            event: {
              type: "session.step.started",
              data: { sessionID: SESSION },
              durable: { aggregateID: SESSION, seq: 5, version: 1 },
            },
            delayMs: 5,
          },
        ],
        throwAfter: new Error("socket hang up"),
      },
      {
        events: [
          {
            event: {
              type: "session.execution.failed",
              data: { sessionID: SESSION, error: { message: `replayed ${SECRET}` } },
              durable: { aggregateID: SESSION, seq: 7, version: 1 },
            },
            delayMs: 1,
          },
        ],
      },
    ]);

    async function* sessionLog(input: ExperimentalSessionLogInput) {
      await Promise.resolve();
      logCalls.push(input);
      yield {
        type: "session.step.started",
        data: { sessionID: SESSION },
        durable: { aggregateID: SESSION, seq: 6, version: 1 },
      };
      yield { type: "log.synced", aggregateID: SESSION, seq: 6 };
    }

    const outcome = await superviseSession({
      client: makeClient({
        subscribe: stream.subscribe,
        experimentalSession: { log: sessionLog },
      }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 1_000 }),
      reconnect: fastReconnect(),
    });

    expect(logCalls[0]).toEqual({ sessionID: SESSION, after: 5, follow: false });
    expect(stream.calls.length).toBeGreaterThanOrEqual(2);
    expect(outcome.outcome).toBe("failed");
    expect(outcome.executionError).toContain("[REDACTED]");
    expect(outcome.executionError).not.toContain(SECRET);
  });

  it("reconnects when the SSE watchdog detects a silent stream", async () => {
    const stream = createStream([
      {},
      {
        events: [
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 1 },
        ],
      },
    ]);

    const outcome = await superviseSession({
      client: makeClient({ subscribe: stream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 1_000 }),
      reconnect: fastReconnect({ streamIdleTimeoutMs: 20 }),
    });

    expect(stream.calls.length).toBeGreaterThanOrEqual(2);
    expect(outcome.outcome).toBe("completed");
  });

  it("retries transient permission.reply failures without duplicating denials", async () => {
    const denials: DeniedPermissionRecord[] = [];
    let replyAttempts = 0;
    let permissionResolved = false;

    const reply = vi.fn().mockImplementation(() => {
      replyAttempts += 1;
      if (replyAttempts === 1) return Promise.reject(new Error("ECONNRESET while replying"));
      permissionResolved = true;
      return Promise.resolve(undefined);
    });

    const stream = createStream([
      {
        events: [
          {
            event: event("permission.asked", {
              id: "perm_retry",
              sessionID: SESSION,
              action: "edit",
              resources: ["src/app.ts"],
            }),
            delayMs: 5,
          },
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 30 },
        ],
      },
    ]);

    const outcome = await superviseSession({
      client: makeClient({
        subscribe: stream.subscribe,
        permission: {
          list: vi
            .fn()
            .mockImplementation(() =>
              Promise.resolve(
                permissionResolved
                  ? []
                  : [{ id: "perm_retry", action: "edit", resources: ["src/app.ts"] }],
              ),
            ),
          reply,
        },
      }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "readonly",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 10 }),
      reconnect: fastReconnect(),
      onPermissionDenied: (sessionID, record) => {
        expect(sessionID).toBe(SESSION);
        denials.push(record);
      },
    });

    expect(reply).toHaveBeenCalledTimes(2);
    expect(denials).toHaveLength(1);
    expect(outcome.deniedPermissions).toHaveLength(1);
    expect(outcome.outcome).toBe("completed");
  });

  it("resolves permissions for tracked child subagent sessions", async () => {
    const reply = vi.fn().mockResolvedValue(undefined);
    const stream = createStream([
      {
        events: [
          {
            event: event("experimental.job.updated", {
              info: {
                id: "job_child",
                sessionID: SESSION,
                kind: "subagent",
                status: "running",
                agent: "runner",
                description: "child task",
                childSessionID: CHILD_SESSION,
                time: { started: Date.now() },
              },
            }),
            delayMs: 5,
          },
          {
            event: event("permission.asked", {
              id: "perm_child",
              sessionID: CHILD_SESSION,
              action: "edit",
              resources: ["src/child.ts"],
            }),
            delayMs: 10,
          },
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 20 },
        ],
      },
    ]);

    const outcome = await superviseSession({
      client: makeClient({
        subscribe: stream.subscribe,
        permission: { list: vi.fn().mockResolvedValue([]), reply },
      }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });

    expect(reply).toHaveBeenCalledWith(
      expect.objectContaining({ sessionID: CHILD_SESSION, requestID: "perm_child" }),
    );
    expect(outcome.outcome).toBe("completed");
  });

  it("cancels form.created events and polling-fallback session.form.list forms", async () => {
    const eventCancel = vi.fn().mockResolvedValue(undefined);
    const eventStream = createStream([
      {
        events: [
          {
            event: event("form.created", {
              form: { id: "form_event", sessionID: SESSION, title: "Pick one", fields: [] },
            }),
            delayMs: 5,
          },
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 20 },
        ],
      },
    ]);

    const eventOutcome = await superviseSession({
      client: makeClient({
        subscribe: eventStream.subscribe,
        session: {
          form: { list: vi.fn().mockResolvedValue([]), cancel: eventCancel },
        },
      }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });
    expect(eventOutcome.outcome).toBe("completed");
    expect(eventCancel).toHaveBeenCalledWith({ sessionID: SESSION, formID: "form_event" });

    let formPending = true;
    const pollCancel = vi.fn().mockImplementation(() => {
      formPending = false;
      return Promise.resolve(undefined);
    });
    const droppedStream = createStream([{ throwAfter: new Error("SSE dropped") }]);
    const now = Date.now();
    const pollOutcome = await superviseSession({
      client: makeClient({
        subscribe: droppedStream.subscribe,
        session: {
          form: {
            list: vi
              .fn()
              .mockImplementation(() =>
                Promise.resolve(
                  formPending
                    ? [{ id: "form_poll", sessionID: SESSION, title: "Input", fields: [] }]
                    : [],
                ),
              ),
            cancel: pollCancel,
          },
        },
        message: {
          list: vi.fn().mockResolvedValue({
            data: [assistantMessage("msg_form_done", now - 100, now - 50)],
            cursor: {},
          }),
        },
      }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 10 }),
      reconnect: fastReconnect({ initialMs: 100, maxMs: 100 }),
    });

    expect(pollCancel).toHaveBeenCalledWith({ sessionID: SESSION, formID: "form_poll" });
    expect(pollOutcome.outcome).toBe("completed");
  });

  it("settles cleanly with no timeout cap (waitMs undefined) or on AbortSignal", async () => {
    const stream = createStream([
      {
        events: [
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 10 },
        ],
      },
    ]);
    const unbounded = await superviseSession({
      client: makeClient({ subscribe: stream.subscribe }),
      sessionID: SESSION,
      waitMs: undefined,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });
    expect(unbounded.outcome).toBe("completed");

    const controller = new AbortController();
    const idleStream = createStream([{}]);
    const run = superviseSession({
      client: makeClient({ subscribe: idleStream.subscribe }),
      sessionID: SESSION,
      waitMs: Infinity,
      effectiveMode: "safe",
      hooks: { signal: controller.signal },
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });
    await sleep(20);
    const startedAbort = Date.now();
    controller.abort();
    const cancelled = await run;

    expect(cancelled.settled).toBe(false);
    expect(cancelled.cancelled).toBe(true);
    expect(cancelled.outcome).toBe("cancelled");
    expect(Date.now() - startedAbort).toBeLessThan(500);
  });

  it("streams Tier-1 milestones to onMilestone", async () => {
    const milestones: MilestoneSnapshot[] = [];
    const stream = createStream([
      {
        events: [
          {
            event: event("session.step.started", { sessionID: SESSION }),
            delayMs: 5,
          },
          {
            event: event("session.tool.input.started", {
              sessionID: SESSION,
              id: "tool_edit",
              name: "edit",
            }),
            delayMs: 5,
          },
          {
            event: event("session.tool.called", {
              sessionID: SESSION,
              id: "tool_edit",
              input: { filePath: "src/security.ts" },
            }),
            delayMs: 5,
          },
          {
            event: event("session.usage.updated", { sessionID: SESSION, cost: 0.02 }),
            delayMs: 5,
          },
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 5 },
        ],
      },
    ]);

    await superviseSession({
      client: makeClient({ subscribe: stream.subscribe }),
      sessionID: SESSION,
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 1_000 }),
      reconnect: fastReconnect(),
      onMilestone: (milestone) => {
        milestones.push(milestone);
      },
    });

    expect(milestones.map((milestone) => milestone.phase)).toEqual(
      expect.arrayContaining(["planning", "editing", "completed"]),
    );
    const editing = milestones.find(
      (milestone) =>
        milestone.phase === "editing" && milestone.summary.includes("editing src/security.ts"),
    );
    expect(editing).toBeDefined();
    const completed = milestones.find((milestone) => milestone.phase === "completed");
    expect(completed?.costUsd).toBe(0.02);
    expect(completed?.summary).toContain("$0.02");
  });
});

describe("superviseSessions", () => {
  it("multiplexes multiple sessions over one SSE subscription in all mode", async () => {
    const stream = createStream([
      {
        events: [
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 5 },
          {
            event: event("session.execution.succeeded", { sessionID: OTHER_SESSION }),
            delayMs: 20,
          },
        ],
      },
    ]);

    const client = makeClient({
      subscribe: stream.subscribe,
      session: {
        get: vi
          .fn()
          .mockImplementation(({ sessionID }: { sessionID: string }) =>
            Promise.resolve(sessionInfo({ id: sessionID })),
          ),
      },
    });

    const result = await superviseSessions({
      client,
      sessionIDs: [SESSION, OTHER_SESSION],
      mode: "all",
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });

    expect(stream.calls).toHaveLength(1);
    expect(result.results).toHaveLength(2);
    expect(result.results.map((outcome) => outcome.outcome)).toEqual(["completed", "completed"]);
    expect(result.settledSessionIds).toEqual([SESSION, OTHER_SESSION]);
  });

  it("returns on the first settled session in any mode and cancels the rest", async () => {
    const stream = createStream([
      {
        events: [
          { event: event("session.execution.succeeded", { sessionID: SESSION }), delayMs: 5 },
        ],
      },
    ]);

    const client = makeClient({
      subscribe: stream.subscribe,
      session: {
        get: vi
          .fn()
          .mockImplementation(({ sessionID }: { sessionID: string }) =>
            Promise.resolve(sessionInfo({ id: sessionID })),
          ),
      },
    });

    const startedAt = Date.now();
    const result = await superviseSessions({
      client,
      sessionIDs: [SESSION, OTHER_SESSION],
      mode: "any",
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });

    expect(stream.calls).toHaveLength(1);
    expect(result.settledSessionIds).toEqual([SESSION]);
    expect(result.results[0]?.settled).toBe(true);
    expect(result.results[1]?.settled).toBe(false);
    expect(result.results[1]?.cancelled).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it("uses the per-session effective permission mode resolver", async () => {
    const repliedSessions: string[] = [];
    const reply = vi.fn().mockImplementation(({ sessionID }: { sessionID: string }) => {
      repliedSessions.push(sessionID);
      return Promise.resolve(undefined);
    });
    const stream = createStream([
      {
        events: [
          {
            event: event("permission.asked", {
              id: "perm_ro",
              sessionID: OTHER_SESSION,
              action: "edit",
              resources: ["src/ro.ts"],
            }),
            delayMs: 5,
          },
          {
            event: event("session.execution.succeeded", { sessionID: OTHER_SESSION }),
            delayMs: 20,
          },
        ],
      },
    ]);

    const client = makeClient({
      subscribe: stream.subscribe,
      permission: { list: vi.fn().mockResolvedValue([]), reply },
      session: {
        get: vi
          .fn()
          .mockImplementation(({ sessionID }: { sessionID: string }) =>
            Promise.resolve(sessionInfo({ id: sessionID })),
          ),
      },
    });

    const result = await superviseSessions({
      client,
      sessionIDs: [SESSION, OTHER_SESSION],
      mode: "any",
      waitMs: 1_000,
      effectiveMode: (sessionID) => (sessionID === OTHER_SESSION ? "readonly" : "auto"),
      hooks: {},
      deps: supervisorDeps({ pollIntervalMs: 100 }),
      reconnect: fastReconnect(),
    });

    expect(repliedSessions).toContain(OTHER_SESSION);
    const second = result.results.find((outcome) => outcome.sessionId === OTHER_SESSION);
    expect(second?.deniedPermissions[0]?.reason).toContain("readonly");
  });

  it("returns immediately for an empty session list", async () => {
    const subscribe = vi.fn();
    const result = await superviseSessions({
      client: makeClient({ subscribe }),
      sessionIDs: [],
      waitMs: 1_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps(),
    });
    expect(subscribe).not.toHaveBeenCalled();
    expect(result.results).toEqual([]);
    expect(result.settledSessionIds).toEqual([]);
  });
});

describe("supervisor state callback typing", () => {
  it("exposes every state literal used by the machine", () => {
    const states: SupervisorState[] = ["connecting", "watching", "handoff_grace", "settled"];
    expect(states).toHaveLength(4);
  });
});
