import type { OpenCodeClient } from "@opencode/client";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { LiveStatusStore } from "../../src/live-status.js";
import { createLogger } from "../../src/logger.js";
import type { BridgeBackend } from "../../src/opencode-client.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";
import {
  type SupervisedSessionOutcome,
  type SuperviseSessionsOptions,
  type SuperviseSessionsResult,
  superviseSession,
  type SupervisorDeps,
} from "../../src/opencode/supervisor.js";
import { registerSessionStatusTool } from "../../src/tools/session-status.js";
import {
  formatWatchSummaryText,
  parseWatchArgs,
  parseWatchCliArgs,
  runWatchCommand,
  WatchArgumentError,
  type WatchSummary,
} from "../../src/watch.js";

const SESSION = "ses_phase14a";
const CHILD_SESSION = "ses_phase14b";
const silentLogger = createLogger({ level: "error", write: () => undefined });

function sessionInfo(
  sessionID: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: sessionID,
    projectID: "proj_phase14",
    title: `Phase 14 ${sessionID}`,
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, idle: 2_000 },
    outcome: "succeeded",
    location: { directory: "/workspace/app" },
    permissions: [],
    ...overrides,
  };
}

function idleStream(): (options: { signal: AbortSignal }) => AsyncIterable<unknown> {
  return (options) => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "server.connected" };
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) {
          resolve();
          return;
        }
        options.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
}

function supervisorDeps(pollIntervalMs = 5): SupervisorDeps {
  return {
    config: { maxDiffChars: 2_000, maxMessageChars: 600 },
    logger: silentLogger,
    getSecrets: () => [],
    pollIntervalMs,
    bgHandoffGraceMs: 10,
    abortSettleMs: 0,
  };
}

function fastReconnect() {
  return { initialMs: 1, maxMs: 2, jitterRatio: 0, streamIdleTimeoutMs: 0 };
}

function settledOutcome(
  overrides: Partial<SupervisedSessionOutcome> = {},
): SupervisedSessionOutcome {
  return {
    sessionId: SESSION,
    state: "settled",
    settled: true,
    timedOut: false,
    cancelled: false,
    outcome: "completed",
    promptEnqueuedAt: 1,
    deniedPermissions: [],
    latestActiveJobs: [],
    ...overrides,
  };
}

async function callSessionStatusTool(
  backend: Partial<BridgeBackend>,
  args: Record<string, unknown>,
) {
  const server = new McpServer({ name: "phase14-test", version: "1.0.0" });
  const handlers = new Map<
    string,
    (a: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>
  >();
  const originalRegisterTool = server.registerTool.bind(server);
  vi.spyOn(server, "registerTool").mockImplementation((name: string, cfg: unknown, cb: unknown) => {
    handlers.set(
      name,
      cb as (a: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>,
    );
    return originalRegisterTool(name, cfg as never, cb as never);
  });

  registerSessionStatusTool(server, {
    logger: silentLogger,
    backend: {
      getActiveSecrets: () => [],
      ...backend,
    } as BridgeBackend,
  });

  const handler = handlers.get("opencode_session_status");
  expect(handler).toBeDefined();
  return (await handler?.(args, { mcpReq: { _meta: {} } })) as {
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

describe("Phase 14 watch CLI cost/timeout flags", () => {
  it("parses --max-cost-usd and --timeout-ms in space- and equals-separated forms", () => {
    expect(
      parseWatchArgs([SESSION, "--max-cost-usd", "1.25", "--timeout-ms", "45000", "--json"]),
    ).toEqual({
      sessionIDs: [SESSION],
      mode: "all",
      json: true,
      maxCostUsd: 1.25,
      timeoutMs: 45_000,
    });

    expect(parseWatchCliArgs([SESSION, "--max-cost-usd=0.5", "--timeout-ms=1500"])).toMatchObject({
      maxCostUsd: 0.5,
      timeoutMs: 1_500,
    });
  });

  it("rejects zero, negative, non-finite, and non-integer guardrail values", () => {
    const invalidArguments: readonly (readonly string[])[] = [
      [SESSION, "--max-cost-usd", "0"],
      [SESSION, "--max-cost-usd", "-1"],
      [SESSION, "--max-cost-usd", "NaN"],
      [SESSION, "--max-cost-usd", "Infinity"],
      [SESSION, "--max-cost-usd", "not-a-number"],
      [SESSION, "--max-cost-usd"],
      [SESSION, "--timeout-ms", "0"],
      [SESSION, "--timeout-ms", "-5"],
      [SESSION, "--timeout-ms", "1.5"],
      [SESSION, "--timeout-ms", "not-a-number"],
      [SESSION, "--timeout-ms"],
    ];

    for (const argv of invalidArguments) {
      expect(() => parseWatchArgs(argv)).toThrow(WatchArgumentError);
    }
  });
});

describe("Phase 14 watch summary guardrail fields", () => {
  it("forwards maxCostUsd/waitMs to supervision and reports cost/timeout flags", async () => {
    const client = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo(SESSION)),
        active: vi.fn().mockResolvedValue({}),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    } as unknown as OpenCodeClient;

    const supervisionResult: SuperviseSessionsResult = {
      mode: "all",
      results: [
        settledOutcome({
          outcome: "interrupted",
          timedOut: true,
          costLimitExceeded: true,
          executionError: "Session auto-aborted: cost reached $1.5000 (max_cost_usd=$1.00)",
        }),
      ],
      settledSessionIds: [SESSION],
      timedOut: true,
      cancelled: false,
    };
    const supervise = vi
      .fn<(options: SuperviseSessionsOptions) => Promise<SuperviseSessionsResult>>()
      .mockResolvedValue(supervisionResult);
    const liveStatus = {
      upsert: vi.fn().mockResolvedValue(undefined),
    } as unknown as LiveStatusStore;
    const stdout: string[] = [];

    const code = await runWatchCommand(
      [SESSION, "--json", "--max-cost-usd", "1", "--timeout-ms", "60000"],
      {
        config: loadConfig({}),
        client,
        logger: silentLogger,
        liveStatus,
        dataDir: "/tmp/phase14-watch",
        stdout: (line) => stdout.push(line),
        stderr: () => undefined,
        registerSignalHandlers: false,
        supervise,
      },
    );

    expect(supervise).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionIDs: [SESSION],
        mode: "all",
        maxCostUsd: 1,
        waitMs: 60_000,
      }),
    );
    expect(code).toBe(1);

    const summary = JSON.parse(stdout[0] ?? "{}") as WatchSummary;
    expect(summary.status).toBe("interrupted");
    expect(summary.timed_out).toBe(true);
    expect(summary.cost_limit_exceeded).toBe(true);
    expect(summary.sessions[0]?.cost_limit_exceeded).toBe(true);
    expect(summary.sessions[0]?.timed_out).toBe(true);
    expect(formatWatchSummaryText(summary)).toContain("max_cost_usd");
  });
});

describe("Phase 14 supervisor cost rollup", () => {
  it("counts tracked child subagent spend toward maxCostUsd and cascades an abort", async () => {
    const interrupt = vi.fn().mockResolvedValue({ interrupted: true });
    const get = vi.fn().mockImplementation(({ sessionID }: { sessionID: string }) =>
      Promise.resolve(
        sessionInfo(sessionID, {
          cost: sessionID === CHILD_SESSION ? 1 : 0.25,
        }),
      ),
    );

    const client = {
      event: { subscribe: idleStream() },
      session: {
        get,
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
        interrupt,
        inbox: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() },
        form: {
          list: vi.fn().mockResolvedValue([]),
          cancel: vi.fn().mockResolvedValue(undefined),
        },
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: {
        job: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() },
      },
    } as unknown as OpenCodeClient;

    const outcome = await superviseSession({
      client,
      sessionID: SESSION,
      waitMs: 2_000,
      effectiveMode: "safe",
      hooks: {},
      deps: supervisorDeps(),
      reconnect: fastReconnect(),
      maxCostUsd: 1,
      initialState: { childIds: [CHILD_SESSION] },
    });

    expect(get).toHaveBeenCalledWith({ sessionID: CHILD_SESSION });
    expect(interrupt).toHaveBeenCalledWith({ sessionID: SESSION });
    expect(outcome.outcome).toBe("interrupted");
    expect(outcome.costLimitExceeded).toBe(true);
    expect(outcome.executionError).toContain("max_cost_usd");
  });
});

describe("Phase 14 opencode_session_status cost forwarding", () => {
  it("accepts max_cost_usd with wait_ms and forwards it to the backend", async () => {
    const getSessionStatus = vi.fn().mockResolvedValue({
      session_id: SESSION,
      title: "Phase 14 status",
      cwd: "/workspace/app",
      status: "running",
      updated_at: "2026-12-06T10:00:00.000Z",
      pending_permissions: [],
      recent_messages: [],
    });

    const result = await callSessionStatusTool(
      { getSessionStatus },
      { session_id: SESSION, wait_ms: 5_000, max_cost_usd: 0.5 },
    );

    expect(result.isError).toBeUndefined();
    expect(getSessionStatus).toHaveBeenCalledWith(
      { session_id: SESSION, wait_ms: 5_000, max_cost_usd: 0.5 },
      expect.any(Object),
    );
  });

  it("enforces max_cost_usd through the wait path and aborts the session tree", async () => {
    let running = true;
    const interrupt = vi.fn().mockImplementation(() => {
      running = false;
      return Promise.resolve({ interrupted: true });
    });

    const client = {
      event: { subscribe: idleStream() },
      session: {
        get: vi
          .fn()
          .mockImplementation(({ sessionID }: { sessionID: string }) =>
            Promise.resolve(sessionInfo(sessionID, { cost: 2, outcome: "interrupted" })),
          ),
        active: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(running ? { [SESSION]: { type: "running" } } : {}),
          ),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
        interrupt,
        inbox: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() },
        form: {
          list: vi.fn().mockResolvedValue([]),
          cancel: vi.fn().mockResolvedValue(undefined),
        },
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: {
        job: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client,
      pollIntervalMs: 5,
      bgHandoffGraceMs: 10,
      abortSettleMs: 0,
    });

    await service.getSessionStatus({
      session_id: SESSION,
      wait_ms: 1_000,
      max_cost_usd: 1,
    });

    expect(interrupt).toHaveBeenCalledWith({ sessionID: SESSION });
  });
});
