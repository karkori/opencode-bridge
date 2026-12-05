import type { OpenCodeClient } from "@opencode/client";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { DiscoveredEndpoint } from "../../src/discovery.js";
import { LiveStatusStore } from "../../src/live-status.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";
import {
  DiscoveryManager,
  MAX_CONNECTION_CAUSE_DEPTH,
  type DiscoverEndpointFn,
  isConnectionError,
} from "../../src/opencode/discovery-manager.js";
import type { MilestoneSnapshot } from "../../src/opencode/milestones.js";
import { SessionOperationQueue } from "../../src/opencode/session-queue.js";
import type {
  SuperviseSessionsOptions,
  SuperviseSessionsResult,
} from "../../src/opencode/supervisor.js";
import { parseWatchArgs, runWatchCommand } from "../../src/watch.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });
const SESSION_ID = "ses_phase9queue";
const SESSION_A = "ses_queueaaaa";
const SESSION_B = "ses_queuebbbb";
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-p9-"));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value: T) => resolvePromise?.(value),
  };
}

function codedError(code: string, message = "transport failed"): Error {
  return Object.assign(new Error(message), { code });
}

// ---------------------------------------------------------------------------
// DiscoveryManager — single-flight discovery
// ---------------------------------------------------------------------------

describe("DiscoveryManager single-flight discovery", () => {
  it("shares one discoverEndpoint call between concurrent rediscovery callers", async () => {
    const endpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4599",
      headers: {},
      source: "env",
      version: "2.4.3",
    };
    const pending = deferred<DiscoveredEndpoint>();
    const discoverEndpoint = vi.fn<DiscoverEndpointFn>(() => pending.promise);
    const fakeClient = { marker: "single-flight" } as unknown as OpenCodeClient;
    const createClient = vi.fn(() => fakeClient);

    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      discoverEndpoint,
      createClient,
    });

    const callers = [
      manager.ensureClient(true),
      manager.ensureClient(true),
      manager.ensureClient(true),
    ];
    await vi.waitFor(() => expect(discoverEndpoint).toHaveBeenCalledTimes(1));
    pending.resolve(endpoint);

    const clients = await Promise.all(callers);
    expect(discoverEndpoint).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(clients[0]).toBe(fakeClient);
    expect(clients[1]).toBe(fakeClient);
    expect(clients[2]).toBe(fakeClient);
    expect(manager.client).toBe(fakeClient);
    expect(manager.endpoint).toBe(endpoint);
    expect(manager.generation).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// DiscoveryManager — refcount + generation safety
// ---------------------------------------------------------------------------

describe("DiscoveryManager generation safety", () => {
  it("never discards a newer client when a stale generation invalidates", async () => {
    const initialClient = { marker: "initial" } as unknown as OpenCodeClient;
    const refreshedClient = { marker: "refreshed" } as unknown as OpenCodeClient;
    const endpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4600",
      headers: {},
      source: "service.json",
    };

    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      client: initialClient,
      discoverEndpoint: vi.fn<DiscoverEndpointFn>(() => Promise.resolve(endpoint)),
      createClient: vi.fn(() => refreshedClient),
    });

    expect(manager.generationOf(initialClient)).toBe(1);
    expect(manager.generation).toBe(1);

    const established = await manager.ensureClient(true);
    expect(established).toBe(refreshedClient);
    expect(manager.generationOf(refreshedClient)).toBe(2);

    // An operation that observed the old client must not clear the new one.
    expect(manager.invalidate(1)).toBe(false);
    expect(manager.client).toBe(refreshedClient);

    // The current generation can still be invalidated explicitly.
    expect(manager.invalidate(2)).toBe(true);
    expect(manager.client).toBeUndefined();
    expect(manager.generationOf(refreshedClient)).toBe(2);
  });

  it("joins a rediscovery already started by another stale caller", async () => {
    const endpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4603",
      headers: {},
      source: "env",
    };
    const pending = deferred<DiscoveredEndpoint>();
    const discoverEndpoint = vi.fn<DiscoverEndpointFn>(() => pending.promise);
    const refreshedClient = { marker: "joined" } as unknown as OpenCodeClient;

    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      client: {} as OpenCodeClient,
      discoverEndpoint,
      createClient: () => refreshedClient,
    });

    expect(manager.invalidate(1)).toBe(true);
    const first = manager.ensureClient(true);
    await vi.waitFor(() => expect(discoverEndpoint).toHaveBeenCalledTimes(1));

    // A second caller that observed the same generation must not cancel the
    // rediscovery already in flight.
    expect(manager.invalidate(1)).toBe(true);
    const second = manager.ensureClient(true);
    pending.resolve(endpoint);

    await expect(Promise.all([first, second])).resolves.toEqual([refreshedClient, refreshedClient]);
    expect(discoverEndpoint).toHaveBeenCalledTimes(1);
    expect(manager.client).toBe(refreshedClient);
  });

  it("tracks active operations without leaking or underflowing the counter", () => {
    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      client: {} as OpenCodeClient,
    });

    manager.beginOperation();
    manager.beginOperation();
    expect(manager.activeOperations).toBe(2);

    manager.endOperation();
    expect(manager.activeOperations).toBe(1);
    manager.endOperation();
    manager.endOperation();
    expect(manager.activeOperations).toBe(0);
  });

  it("does not publish a discovery torn down by close() while it was in flight", async () => {
    const staleEndpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4601",
      headers: {},
      source: "env",
    };
    const freshEndpoint: DiscoveredEndpoint = {
      url: "http://127.0.0.1:4602",
      headers: {},
      source: "env",
    };
    const pending = deferred<DiscoveredEndpoint>();
    const discoverEndpoint = vi
      .fn<DiscoverEndpointFn>()
      .mockImplementationOnce(() => pending.promise)
      .mockResolvedValue(freshEndpoint);
    const freshClient = { marker: "fresh" } as unknown as OpenCodeClient;
    const createClient = vi.fn(() => freshClient);

    const manager = new DiscoveryManager({
      config: loadConfig({}),
      logger: silentLogger,
      discoverEndpoint,
      createClient,
    });

    const pendingClient = manager.ensureClient(true);
    await vi.waitFor(() => expect(discoverEndpoint).toHaveBeenCalledTimes(1));
    manager.close();
    pending.resolve(staleEndpoint);

    await expect(pendingClient).resolves.toBe(freshClient);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createClient).toHaveBeenCalledWith(freshEndpoint);
    expect(createClient).not.toHaveBeenCalledWith(staleEndpoint);
    expect(manager.client).toBe(freshClient);
    expect(discoverEndpoint).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Structured connection-error classification
// ---------------------------------------------------------------------------

describe("isConnectionError structured cause chain", () => {
  it("recognizes top-level error.code and nested cause.code", () => {
    expect(isConnectionError(codedError("ECONNREFUSED"))).toBe(true);
    expect(
      isConnectionError(
        new Error("fetch failed", {
          cause: new Error("other side closed", { cause: codedError("UND_ERR_SOCKET") }),
        }),
      ),
    ).toBe(true);
    expect(isConnectionError(codedError("und_err_headers_timeout"))).toBe(true);
  });

  it("walks nested cause chains up to the depth limit", () => {
    const atDepth = (depth: number): Error => {
      let current: Error = codedError("ETIMEDOUT", "deep transport failure");
      for (let index = 0; index < depth; index += 1) {
        current = new Error(`wrapper ${index}`, { cause: current });
      }
      return current;
    };

    expect(isConnectionError(atDepth(MAX_CONNECTION_CAUSE_DEPTH))).toBe(true);
    expect(isConnectionError(atDepth(MAX_CONNECTION_CAUSE_DEPTH + 2))).toBe(false);
  });

  it("returns false for non-connection 4xx/5xx errors even when they carry a code", () => {
    expect(
      isConnectionError(Object.assign(new Error("Internal Server Error"), { status: 500 })),
    ).toBe(false);
    expect(
      isConnectionError(
        Object.assign(new Error("400 Bad Request"), { code: "ERR_BAD_REQUEST", status: 400 }),
      ),
    ).toBe(false);
    expect(isConnectionError(new Error("no code and no transport wording"))).toBe(false);
  });

  it("falls back to safe message checks only when no code is present", () => {
    expect(isConnectionError(new Error("socket hang up"))).toBe(true);
    expect(isConnectionError(new Error("TypeError: fetch failed"))).toBe(true);
    expect(
      isConnectionError(new Error("fetch failed", { cause: new Error("connect ECONNREFUSED") })),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// SessionOperationQueue
// ---------------------------------------------------------------------------

describe("SessionOperationQueue", () => {
  it("runs operations for the same session strictly FIFO", async () => {
    const queue = new SessionOperationQueue();
    const log: string[] = [];

    const first = queue.enqueue(SESSION_A, async () => {
      log.push("first:start");
      await sleep(30);
      log.push("first:end");
      return "first";
    });
    const second = queue.enqueue(SESSION_A, () => {
      log.push("second:start");
      log.push("second:end");
      return Promise.resolve("second");
    });

    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(log).toEqual(["first:start", "first:end", "second:start", "second:end"]);
    await vi.waitFor(() => expect(queue.size).toBe(0));
  });

  it("runs different sessions in full parallel", async () => {
    const queue = new SessionOperationQueue();
    const gateA = deferred<void>();
    const gateB = deferred<void>();
    const started: string[] = [];

    const first = queue.enqueue(SESSION_A, async () => {
      started.push("a");
      await gateA.promise;
      return "a";
    });
    const second = queue.enqueue(SESSION_B, async () => {
      started.push("b");
      await gateB.promise;
      return "b";
    });

    await vi.waitFor(() => expect(started.sort()).toEqual(["a", "b"]));
    expect(queue.size).toBe(2);

    gateA.resolve();
    gateB.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual(["a", "b"]);
    await vi.waitFor(() => expect(queue.size).toBe(0));
  });

  it("keeps the queue alive after a rejection and cleans up every map entry", async () => {
    const queue = new SessionOperationQueue();

    const failing = queue.enqueue(SESSION_A, () => Promise.reject(new Error("first failed")));
    const following = queue.enqueue(SESSION_A, () => Promise.resolve("second ok"));

    await expect(failing).rejects.toThrow("first failed");
    await expect(following).resolves.toBe("second ok");
    await vi.waitFor(() => expect(queue.size).toBe(0));
    expect(queue.pending).toBe(0);
    expect(queue.has(SESSION_A)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// OpenCodeBridgeService wiring
// ---------------------------------------------------------------------------

describe("OpenCodeBridgeService prompt serialization", () => {
  it("serializes concurrent prompts for one session so pre-flight cannot interleave", async () => {
    const events: string[] = [];
    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(async () => {
          events.push("get");
          await sleep(15);
          return {
            id: SESSION_ID,
            title: "Serialized",
            agent: "build",
            model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
            permissions: [],
            time: { created: 1, updated: 2, busy: 2, idle: 2 },
            outcome: "succeeded",
            location: { directory: process.cwd() },
          };
        }),
        switchModel: vi.fn().mockImplementation(() => {
          events.push("switchModel");
          return Promise.resolve();
        }),
        switchAgent: vi.fn().mockImplementation(() => {
          events.push("switchAgent");
          return Promise.resolve();
        }),
        prompt: vi.fn().mockImplementation(() => {
          events.push("prompt");
          return Promise.resolve({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          });
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    await Promise.all([
      service.promptSession({
        session_id: SESSION_ID,
        prompt: "first turn",
        wait: false,
        model: "opencode-go/deepseek-v4.1-flash",
        agent: "build",
      }),
      service.promptSession({
        session_id: SESSION_ID,
        prompt: "second turn",
        wait: false,
        model: "opencode-go/deepseek-v4.1-flash",
        agent: "build",
      }),
    ]);

    expect(events).toEqual([
      "get",
      "switchModel",
      "switchAgent",
      "prompt",
      "get",
      "switchModel",
      "switchAgent",
      "prompt",
    ]);
  });
});

// ---------------------------------------------------------------------------
// watch --quiet
// ---------------------------------------------------------------------------

function watchSessionInfo(sessionID: string): Record<string, unknown> {
  return {
    id: sessionID,
    projectID: "proj_watch",
    title: "Quiet session",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 2_000, idle: 2_000 },
    outcome: "succeeded",
    location: { directory: process.cwd() },
    permissions: [],
  };
}

function watchMilestone(sessionID: string): MilestoneSnapshot {
  return {
    sessionId: sessionID,
    phase: "editing",
    step: 1,
    summary: "Step 1 · editing src/app.ts",
    elapsedMs: 42,
    activeJobsCount: 0,
    updatedAt: 1_000,
    reason: "phase_change",
  };
}

function watchSuperviseStub(
  sessionID: string,
): (input: SuperviseSessionsOptions) => Promise<SuperviseSessionsResult> {
  return async (input) => {
    await input.onMilestone?.(watchMilestone(sessionID));
    return {
      mode: input.mode ?? "all",
      results: [],
      settledSessionIds: [],
      timedOut: false,
      cancelled: false,
    };
  };
}

function watchClient(sessionID: string): OpenCodeClient {
  return {
    session: {
      get: vi.fn().mockResolvedValue(watchSessionInfo(sessionID)),
      active: vi.fn().mockResolvedValue({}),
    },
  } as unknown as OpenCodeClient;
}

describe("watch --quiet", () => {
  it("parses --quiet / -q without changing the default argument shape", () => {
    expect(parseWatchArgs([SESSION_ID, "--quiet"]).quiet).toBe(true);
    expect(parseWatchArgs([SESSION_ID, "-q"]).quiet).toBe(true);
    expect(parseWatchArgs([SESSION_ID])).not.toHaveProperty("quiet");
    expect(parseWatchArgs([SESSION_ID, "--json"]).quiet).toBeUndefined();
  });

  it("suppresses milestone stderr lines but keeps live-status writes and the stdout summary", async () => {
    const dataDir = await makeTempDir();
    const store = new LiveStatusStore(dataDir);
    const upsertSpy = vi.spyOn(store, "upsert");
    const stderr: string[] = [];
    const stdout: string[] = [];

    const code = await runWatchCommand([SESSION_ID, "--quiet"], {
      config: loadConfig({}),
      client: watchClient(SESSION_ID),
      liveStatus: store,
      supervise: watchSuperviseStub(SESSION_ID),
      stderr: (line) => stderr.push(line),
      stdout: (line) => stdout.push(line),
      registerSignalHandlers: false,
    });

    expect(code).toBe(1);
    expect(stderr.join("\n")).not.toContain("(editing)");
    expect(stderr.join("\n")).not.toContain("Step 1");
    expect(stdout.join("\n")).toContain("0 settled session(s)");
    expect(upsertSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: SESSION_ID,
        status: "running",
        phase: "editing",
        latest_milestone: "Step 1 · editing src/app.ts",
      }),
      expect.anything(),
    );
  });

  it("keeps milestone lines on stderr by default", async () => {
    const dataDir = await makeTempDir();
    const store = new LiveStatusStore(dataDir);
    const stderr: string[] = [];
    const stdout: string[] = [];

    await runWatchCommand([SESSION_ID], {
      config: loadConfig({}),
      client: watchClient(SESSION_ID),
      liveStatus: store,
      supervise: watchSuperviseStub(SESSION_ID),
      stderr: (line) => stderr.push(line),
      stdout: (line) => stdout.push(line),
      registerSignalHandlers: false,
    });

    expect(stderr.join("\n")).toContain(
      `[watch] ${SESSION_ID} (editing) Step 1 · editing src/app.ts`,
    );
    expect(stdout.join("\n")).toContain("0 settled session(s)");
  });
});
