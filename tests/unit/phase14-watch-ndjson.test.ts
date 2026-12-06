import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { LiveStatusStore } from "../../src/live-status.js";
import { createLogger } from "../../src/logger.js";
import type { MilestoneSnapshot } from "../../src/opencode/milestones.js";
import type {
  SupervisedSessionOutcome,
  SuperviseSessionsOptions,
  SuperviseSessionsResult,
} from "../../src/opencode/supervisor.js";
import {
  parseWatchCliArgs,
  runWatchCommand,
  WATCH_USAGE,
  WatchArgumentError,
} from "../../src/watch.js";

const SESSION = "ses_phase14nd";
const SECRET = "phase14-watch-ndjson-secret";
const silentLogger = createLogger({ level: "error", write: () => undefined });

function sessionInfo(sessionID: string): Record<string, unknown> {
  return {
    id: sessionID,
    projectID: "proj_phase14nd",
    // The raw title carries a secret; the NDJSON result must redact it.
    title: `Phase 14 ${SECRET}`,
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, idle: 2_000 },
    outcome: "succeeded",
    location: { directory: "/workspace/app" },
    permissions: [],
  };
}

function milestone(sessionID: string): MilestoneSnapshot {
  return {
    sessionId: sessionID,
    phase: "editing",
    step: 2,
    summary: `Step 2 · editing src/app.ts with ${SECRET}`,
    elapsedMs: 42,
    costUsd: 0.25,
    activeTool: "edit",
    activeJobsCount: 1,
    updatedAt: 1_700_000_000_000,
    reason: "phase_change",
  };
}

function settledOutcome(): SupervisedSessionOutcome {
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
  };
}

function watchClient(): OpenCodeClient {
  return {
    session: {
      get: vi.fn().mockResolvedValue(sessionInfo(SESSION)),
      active: vi.fn().mockResolvedValue({}),
      diff: vi.fn().mockResolvedValue([]),
    },
    message: {
      list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
    },
  } as unknown as OpenCodeClient;
}

function ndjsonSupervise(): (input: SuperviseSessionsOptions) => Promise<SuperviseSessionsResult> {
  return async (input) => {
    await input.onMilestone?.(milestone(SESSION));
    return {
      mode: input.mode ?? "all",
      results: [settledOutcome()],
      settledSessionIds: [SESSION],
      timedOut: false,
      cancelled: false,
    };
  };
}

function parseRecords(lines: readonly string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("Phase 14 watch --ndjson arguments", () => {
  it("accepts --ndjson and documents it in WATCH_USAGE", () => {
    const parsed = parseWatchCliArgs([SESSION, "--ndjson"]);

    expect(parsed.ndjson).toBe(true);
    expect(parsed.json).toBe(false);
    expect(parsed.sessionIDs).toEqual([SESSION]);
    expect(WATCH_USAGE).toContain("--ndjson");
    expect(WATCH_USAGE).toContain("--json");
  });

  it("rejects --json combined with --ndjson with exit code 2", async () => {
    expect(() => parseWatchCliArgs([SESSION, "--json", "--ndjson"])).toThrow(WatchArgumentError);
    expect(() => parseWatchCliArgs([SESSION, "--json", "--ndjson"])).toThrow(/mutually exclusive/i);

    const stderr: string[] = [];
    const code = await runWatchCommand([SESSION, "--json", "--ndjson"], {
      stdout: () => undefined,
      stderr: (line) => stderr.push(line),
      registerSignalHandlers: false,
    });

    expect(code).toBe(2);
    expect(stderr.join("\n")).toContain("mutually exclusive");
  });
});

describe("Phase 14 watch --ndjson streaming", () => {
  it("emits one redacted milestone record and a redacted result record", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const liveStatus = {
      upsert: vi.fn().mockResolvedValue(undefined),
    } as unknown as LiveStatusStore;

    const code = await runWatchCommand([SESSION, "--ndjson"], {
      config: loadConfig({ OPENCODE_PASSWORD: SECRET }),
      client: watchClient(),
      logger: silentLogger,
      liveStatus,
      dataDir: "/tmp/phase14-watch-ndjson",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      registerSignalHandlers: false,
      supervise: ndjsonSupervise(),
    });

    expect(code).toBe(0);
    expect(stdout).toHaveLength(2);
    expect(stdout.every((line) => !line.includes("\n"))).toBe(true);
    expect(stdout.join("\n")).not.toContain(SECRET);

    const [milestoneRecord, resultRecord] = parseRecords(stdout);
    expect(milestoneRecord).toMatchObject({
      type: "milestone",
      session_id: SESSION,
      phase: "editing",
      step: 2,
      elapsed_ms: 42,
      active_jobs: 1,
      cost_usd: 0.25,
      active_tool: "edit",
      reason: "phase_change",
    });
    expect(String(milestoneRecord?.summary)).toContain("[REDACTED]");
    expect(String(milestoneRecord?.summary)).not.toContain(SECRET);

    expect(resultRecord).toMatchObject({
      type: "result",
      mode: "all",
      status: "completed",
    });
    const sessions = resultRecord?.["sessions"] as Record<string, unknown>[];
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.["session_id"]).toBe(SESSION);
    expect(String(sessions[0]?.["title"])).toContain("[REDACTED]");
    expect(String(sessions[0]?.["title"])).not.toContain(SECRET);
  });

  it("keeps plain --json output as a single summary object without a type envelope", async () => {
    const stdout: string[] = [];

    await runWatchCommand([SESSION, "--json"], {
      config: loadConfig({}),
      client: watchClient(),
      logger: silentLogger,
      liveStatus: { upsert: vi.fn().mockResolvedValue(undefined) } as unknown as LiveStatusStore,
      dataDir: "/tmp/phase14-watch-json",
      stdout: (line) => stdout.push(line),
      stderr: () => undefined,
      registerSignalHandlers: false,
      supervise: ndjsonSupervise(),
    });

    expect(stdout).toHaveLength(1);
    const summary = JSON.parse(stdout[0] ?? "{}") as Record<string, unknown>;
    expect(summary["type"]).toBeUndefined();
    expect(summary["status"]).toBe("completed");
  });
});
