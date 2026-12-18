import type { OpenCodeClient } from "@opencode/client";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { LiveStatusStore } from "../../src/live-status.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";
import { PreferencesStore } from "../../src/preferences.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });

function baseSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "ses_parent1234",
    projectID: "proj_1",
    title: "Build mic-icdmdebtmgmt",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    outcome: "succeeded" as const,
    location: { directory: "/workspace/demo" },
    ...overrides,
  };
}

describe("OpenCodeBridgeService background jobs & session filtering", () => {
  it("filters out child subagent sessions (parentID: null) and marks parents with active jobs as running", async () => {
    const listSpy = vi.fn().mockResolvedValue({
      data: [baseSession()],
      cursor: {},
    });

    const fakeClient = {
      session: {
        list: listSpy,
        active: vi.fn().mockResolvedValue({}),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([
            {
              kind: "subagent",
              id: "job_1",
              sessionID: "ses_parent1234",
              status: "running",
              agent: "runner",
              description: "Build with unit tests",
              childSessionID: "ses_child9999",
              time: { created: 1_500 },
            },
          ]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const result = await service.listSessions({ limit: 20 });
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        parentID: null,
        archived: false,
        limit: 20,
      }),
    );
    expect(result.active_count).toBe(1);
    expect(result.sessions[0]?.status).toBe("running");
  });

  it("reports status='running' and active_background_jobs in getSessionStatus while a subagent is running", async () => {
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        active: vi.fn().mockResolvedValue({ ses_child9999: "running" }),
        list: vi.fn().mockResolvedValue({
          data: [baseSession({ id: "ses_child9999", parentID: "ses_parent1234", title: "Runner" })],
          cursor: {},
        }),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([
            {
              kind: "subagent",
              id: "job_1",
              sessionID: "ses_parent1234",
              status: "running",
              agent: "runner",
              description: "Build with unit tests",
              childSessionID: "ses_child9999",
              time: { created: 1_500 },
            },
          ]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const status = await service.getSessionStatus({ session_id: "ses_parent1234" });
    expect(status.status).toBe("running");
    expect(status.active_background_jobs).toEqual([
      expect.objectContaining({
        id: "job_1",
        kind: "subagent",
        status: "running",
        label: "runner: Build with unit tests",
        child_session_id: "ses_child9999",
      }),
    ]);
  });

  it("enriches active subagent jobs with live current_activity and elapsed_seconds", async () => {
    const startedMs = Date.now() - 45_000;
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        active: vi.fn().mockResolvedValue({ ses_child9999: "running" }),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: {
        list: vi.fn().mockImplementation(({ sessionID }: { sessionID: string }) => {
          if (sessionID === "ses_child9999") {
            return Promise.resolve({
              data: [
                {
                  id: "msg_child_1",
                  type: "assistant",
                  agent: "runner",
                  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                  time: { created: startedMs + 5_000 },
                  content: [
                    { type: "text", text: "Waiting for build" },
                    {
                      type: "tool",
                      id: "call_1",
                      name: "shell",
                      state: {
                        status: "running",
                        input: { command: "mvn -B clean verify -DskipITs" },
                        metadata: {},
                      },
                      time: { created: startedMs + 6_000 },
                    },
                  ],
                },
              ],
              cursor: {},
            });
          }
          return Promise.resolve({ data: [], cursor: {} });
        }),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([
            {
              kind: "subagent",
              id: "job_1",
              sessionID: "ses_parent1234",
              status: "running",
              agent: "runner",
              description: "Maven build",
              childSessionID: "ses_child9999",
              time: { started: startedMs },
            },
          ]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const status = await service.getSessionStatus({ session_id: "ses_parent1234" });
    expect(status.active_background_jobs?.[0]?.current_activity).toContain(
      "shell(running): mvn -B clean verify -DskipITs",
    );
    expect(status.active_background_jobs?.[0]?.elapsed_seconds).toBeGreaterThanOrEqual(44);
  });

  it("supports silent wait_ms in getSessionStatus and returns immediately once OpenCode finishes", async () => {
    let running = true;

    async function* finishSoonEvents() {
      await Promise.resolve();
      yield { type: "server.connected" as const, data: {} };
      await new Promise((r) => setTimeout(r, 30));
      running = false;
      yield { type: "session.idle" as const, data: { sessionID: "ses_parent1234" } };
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(() =>
          Promise.resolve(
            baseSession({
              time: running
                ? { created: 1_000, updated: 2_000, busy: 2_000 }
                : { created: 1_000, updated: 3_000, busy: 2_000, idle: 3_000 },
            }),
          ),
        ),
        active: vi
          .fn()
          .mockImplementation(() => Promise.resolve(running ? { ses_parent1234: "running" } : {})),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: {
        subscribe: vi.fn().mockImplementation(() => finishSoonEvents()),
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_done",
              type: "assistant",
              agent: "build",
              model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
              time: { created: 2_500, completed: 3_000 },
              finish: "stop",
              content: [{ type: "text", text: "Done in 55s." }],
            },
          ],
          cursor: {},
        }),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 25,
    });

    const t0 = Date.now();
    const status = await service.getSessionStatus({
      session_id: "ses_parent1234",
      wait_ms: 5_000,
    });
    const elapsed = Date.now() - t0;

    expect(status.status).toBe("idle");
    expect(status.recent_messages[0]?.text).toBe("Done in 55s.");
    expect(elapsed).toBeLessThan(1_000);
  });

  it("keeps pending permissions read-only on instant getSessionStatus snapshots (wait_ms: 0)", async () => {
    const replySpy = vi.fn();
    const getSpy = vi.fn().mockResolvedValue(baseSession({ permissions: [] }));
    const fakeClient = {
      session: {
        get: getSpy,
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
      permission: {
        list: vi
          .fn()
          .mockResolvedValue([
            { id: "perm_ui1", action: "edit", resources: ["src/interactive.ts"] },
          ]),
        reply: replySpy,
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const status = await service.getSessionStatus({ session_id: "ses_parent1234", wait_ms: 0 });

    expect(replySpy).not.toHaveBeenCalled();
    expect(status.pending_permissions).toEqual([
      { id: "perm_ui1", action: "edit", resources: ["src/interactive.ts"] },
    ]);
    // Instant snapshots must not spend an extra session.get on mode recovery.
    expect(getSpy).toHaveBeenCalledTimes(1);
  });

  it("recovers readonly and resolves permissions headlessly when getSessionStatus waits (wait_ms > 0)", async () => {
    let running = true;
    const runningTime = { created: 1_000, updated: 2_000, busy: 2_000 };
    const idleTime = { created: 1_000, updated: 3_000, busy: 2_000, idle: 3_000 };
    const replySpy = vi.fn().mockImplementation(() => {
      running = false;
      return Promise.resolve({});
    });
    function* connectedOnly() {
      yield { type: "server.connected" as const, data: {} };
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(() =>
          Promise.resolve(
            baseSession({
              permissions: [
                { action: "edit", resource: "*", effect: "deny" },
                { action: "shell", resource: "*", effect: "deny" },
                { action: "execute", resource: "*", effect: "deny" },
              ],
              time: running ? runningTime : idleTime,
            }),
          ),
        ),
        active: vi
          .fn()
          .mockImplementation(() => Promise.resolve(running ? { ses_parent1234: "running" } : {})),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: {
        subscribe: vi.fn().mockImplementation(() => connectedOnly()),
      },
      message: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
      permission: {
        list: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              running ? [{ id: "perm_wait1", action: "edit", resources: ["src/wait.ts"] }] : [],
            ),
          ),
        reply: replySpy,
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([]),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 10,
    });

    const status = await service.getSessionStatus({
      session_id: "ses_parent1234",
      wait_ms: 500,
    });

    expect(replySpy).toHaveBeenCalledTimes(1);
    expect(replySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "ses_parent1234",
        requestID: "perm_wait1",
        decision: "reject",
      }),
    );
    const replyCalls = replySpy.mock.calls as unknown as Array<[{ readonly message?: string }]>;
    expect(replyCalls[0]?.[0]?.message).toContain("readonly");
    expect(status.status).toBe("idle");
    expect(status.pending_permissions).toEqual([]);
  });

  it("cascades abortSession to background jobs and child sessions, and suppresses parent wakeup", async () => {
    let parentInterruptCalls = 0;
    let parentWokeUp = false;

    const cancelJobSpy = vi.fn().mockResolvedValue(undefined);
    const interruptSpy = vi.fn().mockImplementation(({ sessionID }: { sessionID: string }) => {
      if (sessionID === "ses_parent1234") {
        parentInterruptCalls++;
        if (parentInterruptCalls === 1) {
          // Parent was idle waiting on child
          return Promise.resolve({ interrupted: false });
        }
        // Second call interrupts the woken-up parent
        parentWokeUp = false;
        return Promise.resolve({ interrupted: true });
      }
      // Interrupting child triggers parent wakeup via <background-result state="cancelled">
      parentWokeUp = true;
      return Promise.resolve({ interrupted: true });
    });

    const fakeClient = {
      session: {
        interrupt: interruptSpy,
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        active: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(parentWokeUp ? { ses_parent1234: "running" } : {}),
          ),
        get: vi.fn().mockImplementation(() =>
          Promise.resolve(
            baseSession({
              time: parentWokeUp
                ? { created: 1_000, updated: 3_000, busy: 3_000, idle: 2_000 }
                : { created: 1_000, updated: 3_000, busy: 2_000, idle: 3_000 },
            }),
          ),
        ),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([
            {
              kind: "subagent",
              id: "job_1",
              sessionID: "ses_parent1234",
              status: "running",
              agent: "runner",
              description: "Maven build",
              childSessionID: "ses_child9999",
              time: { started: Date.now() - 10_000 },
            },
          ]),
          cancel: cancelJobSpy,
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      abortSettleMs: 15,
    });

    const res = await service.abortSession({ session_id: "ses_parent1234" });
    expect(res.interrupted).toBe(true);
    expect(res.cancelled_jobs).toBe(1);
    expect(res.interrupted_children).toEqual(["ses_child9999"]);
    expect(cancelJobSpy).toHaveBeenCalledWith({ id: "job_1" });
    expect(parentInterruptCalls).toBe(2);
  });

  it("waits past parent session.idle while background subagent is running and aggregates tools_used across the turn", async () => {
    let subagentRunning = true;
    const enqueuedAt = 5_000;

    async function* fakeEvents() {
      yield { type: "server.connected" as const, data: {} };
      await new Promise((r) => setTimeout(r, 25));
      // Parent emits idle right after launching subagent in background
      yield { type: "session.idle" as const, data: { sessionID: "ses_parent1234" } };
      await new Promise((r) => setTimeout(r, 40));
      // Subagent completes and parent emits final execution succeeded
      subagentRunning = false;
      yield { type: "session.execution.succeeded" as const, data: { sessionID: "ses_parent1234" } };
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        prompt: vi.fn().mockResolvedValue({ time: { created: enqueuedAt } }),
        active: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(subagentRunning ? { ses_child9999: "running" } : {}),
          ),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: {
        subscribe: vi.fn().mockImplementation(() => fakeEvents()),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      experimental: {
        job: {
          list: vi.fn().mockImplementation(() =>
            Promise.resolve(
              subagentRunning
                ? [
                    {
                      kind: "subagent",
                      id: "job_1",
                      sessionID: "ses_parent1234",
                      status: "running",
                      agent: "runner",
                      description: "Build with unit tests",
                      childSessionID: "ses_child9999",
                      time: { created: enqueuedAt + 10 },
                    },
                  ]
                : [],
            ),
          ),
        },
      },
      message: {
        list: vi.fn().mockImplementation(() =>
          Promise.resolve({
            data: subagentRunning
              ? [
                  {
                    id: "msg_bg_launch",
                    type: "assistant",
                    agent: "build",
                    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
                    time: { created: enqueuedAt + 20, completed: enqueuedAt + 30 },
                    finish: "stop",
                    content: [{ type: "text", text: "Launched runner in background." }],
                  },
                ]
              : [
                  {
                    id: "msg_final",
                    type: "assistant",
                    agent: "build",
                    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
                    time: { created: enqueuedAt + 100, completed: enqueuedAt + 120 },
                    finish: "stop",
                    content: [
                      { type: "text", text: "BUILD SUCCESS: 2699/2699 unit tests passed." },
                    ],
                  },
                  {
                    id: "msg_tool_step",
                    type: "assistant",
                    agent: "build",
                    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "max" },
                    time: { created: enqueuedAt + 10, completed: enqueuedAt + 15 },
                    finish: "tool-calls",
                    content: [
                      {
                        type: "tool",
                        id: "t1",
                        name: "subagent",
                        state: {
                          status: "completed",
                          input: { agent: "runner", description: "Build with unit tests" },
                          content: [{ type: "text", text: "ok" }],
                        },
                        time: { created: enqueuedAt + 11 },
                      },
                    ],
                  },
                ],
            cursor: {},
          }),
        ),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 30,
      bgHandoffGraceMs: 50,
    });

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Compile and run unit tests",
      timeout_ms: 5_000,
    });

    expect(result.status).toBe("completed");
    expect(result.response).toBe("BUILD SUCCESS: 2699/2699 unit tests passed.");
    expect(result.tools_used).toEqual(["subagent"]);
  });

  it("does not settle prematurely on intermediate finish='tool-calls' in polling fallback", async () => {
    const enqueuedAt = 9_000;
    let pollCalls = 0;

    async function* silentEvents() {
      await Promise.resolve();
      yield { type: "server.connected" as const, data: {} };
      // Simulate dropped SSE after handshake so polling fallback drives completion
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        prompt: vi.fn().mockResolvedValue({ time: { created: enqueuedAt } }),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: {
        subscribe: vi.fn().mockImplementation(() => silentEvents()),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      experimental: {
        job: {
          list: vi.fn().mockResolvedValue([]),
        },
      },
      message: {
        list: vi.fn().mockImplementation(() => {
          pollCalls++;
          if (pollCalls === 1) {
            return Promise.resolve({
              data: [
                {
                  id: "msg_step1",
                  type: "assistant",
                  agent: "build",
                  model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                  time: { created: enqueuedAt + 5, completed: enqueuedAt + 10 },
                  finish: "tool-calls",
                  content: [
                    {
                      type: "tool",
                      id: "t_shell",
                      name: "shell",
                      state: {
                        status: "completed",
                        input: { command: "mvn test" },
                        content: [{ type: "text", text: "ok" }],
                      },
                      time: { created: enqueuedAt + 6 },
                    },
                  ],
                },
              ],
              cursor: {},
            });
          }
          return Promise.resolve({
            data: [
              {
                id: "msg_step2",
                type: "assistant",
                agent: "build",
                model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                time: { created: enqueuedAt + 20, completed: enqueuedAt + 30 },
                finish: "stop",
                content: [{ type: "text", text: "All unit tests passed." }],
              },
              {
                id: "msg_step1",
                type: "assistant",
                agent: "build",
                model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
                time: { created: enqueuedAt + 5, completed: enqueuedAt + 10 },
                finish: "tool-calls",
                content: [
                  {
                    type: "tool",
                    id: "t_shell",
                    name: "shell",
                    state: {
                      status: "completed",
                      input: { command: "mvn test" },
                      content: [{ type: "text", text: "ok" }],
                    },
                    time: { created: enqueuedAt + 6 },
                  },
                ],
              },
            ],
            cursor: {},
          });
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 20,
    });

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Run tests",
      timeout_ms: 5_000,
    });

    expect(pollCalls).toBeGreaterThanOrEqual(2);
    expect(result.status).toBe("completed");
    expect(result.response).toBe("All unit tests passed.");
    expect(result.tools_used).toEqual(["shell"]);
  });

  it("preserves readonly permission mode from SessionInfo.permissions and rejects child subagent permissions", async () => {
    const permReplySpy = vi.fn().mockResolvedValue(undefined);
    const enqueuedAt = Date.now() - 50;

    async function* sseEvents() {
      yield { type: "server.connected", data: {} };
      await new Promise((r) => setTimeout(r, 15));
      yield {
        type: "permission.asked",
        data: {
          id: "perm_child_1",
          sessionID: "ses_child_ro",
          action: "edit",
          resources: ["/workspace/demo/src/app.ts"],
        },
      };
      await new Promise((r) => setTimeout(r, 20));
      yield {
        type: "session.idle",
        data: { sessionID: "ses_parent1234" },
      };
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(
          baseSession({
            permissions: [
              { action: "edit", resource: "*", effect: "deny" },
              { action: "shell", resource: "*", effect: "deny" },
              { action: "execute", resource: "*", effect: "deny" },
            ],
          }),
        ),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
        prompt: vi.fn().mockResolvedValue({ id: "inb_ro", time: { created: enqueuedAt } }),
      },
      event: { subscribe: vi.fn(() => sseEvents()) },
      permission: {
        list: vi.fn().mockResolvedValue([]),
        reply: permReplySpy,
      },
      experimental: {
        job: {
          list: vi
            .fn()
            .mockResolvedValueOnce([
              {
                kind: "subagent",
                id: "job_child_1",
                sessionID: "ses_parent1234",
                status: "running",
                agent: "runner",
                description: "Readonly check",
                childSessionID: "ses_child_ro",
                time: { created: enqueuedAt },
              },
            ])
            .mockResolvedValue([]),
        },
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_ro_done",
              type: "assistant",
              agent: "build",
              model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
              time: { created: enqueuedAt + 5, completed: enqueuedAt + 10 },
              finish: "stop",
              content: [{ type: "text", text: "Review done." }],
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    // Even if server config is 'auto', the session's persisted readonly ruleset must win
    const service = new OpenCodeBridgeService(
      loadConfig({ OPENCODE_PERMISSION_MODE: "auto" }),
      silentLogger,
      undefined,
      { client: fakeClient, pollIntervalMs: 10, bgHandoffGraceMs: 40 },
    );

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Review",
      timeout_ms: 5_000,
    });

    expect(result.status).toBe("completed");
    expect(result.response).toBe("Review done.");
  });

  it("redacts secrets in summarizeSession output", async () => {
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        diff: vi.fn().mockResolvedValue([
          {
            file: "src/a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: "+const pw = 'my-ultra-secret-pass';",
          },
        ]),
        generate: vi.fn().mockResolvedValue({
          text: "Summary mentioning my-ultra-secret-pass",
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(
      loadConfig({ OPENCODE_PASSWORD: "my-ultra-secret-pass" }),
      silentLogger,
      undefined,
      { client: fakeClient },
    );

    const summary = await service.summarizeSession({ session_id: "ses_parent1234" });
    expect(summary.summary).not.toContain("my-ultra-secret-pass");
    expect(summary.summary).toContain("[REDACTED]");
    expect(summary.diff?.files[0]?.patch).not.toContain("my-ultra-secret-pass");
  });

  it("supports cursor pagination, include_archived, project workspaces, and session management", async () => {
    const updateSpy = vi.fn().mockResolvedValue(undefined);
    const removeSpy = vi.fn().mockResolvedValue(undefined);
    const listSpy = vi.fn().mockResolvedValue({
      data: [baseSession()],
      cursor: { next: "cur_next_2" },
    });

    const fakeClient = {
      session: {
        list: listSpy,
        active: vi.fn().mockResolvedValue({}),
        update: updateSpy,
        remove: removeSpy,
      },
      project: {
        list: vi.fn().mockResolvedValue([
          { id: "p1", canonical: "/workspace/demo", sandboxes: [], time: { created: 1 } },
          { id: "p2", canonical: "/workspace/other", sandboxes: [], time: { created: 1 } },
        ]),
      },
      experimental: {
        job: { list: vi.fn().mockResolvedValue([]) },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const listed = await service.listSessions({ limit: 20, include_archived: true });
    expect(listSpy).toHaveBeenCalledWith(
      expect.objectContaining({ archived: true, limit: 20, parentID: null }),
    );
    expect(listed.next_cursor).toBe("cur_next_2");
    expect(listed.workspaces).toEqual(["/workspace/demo", "/workspace/other"]);

    await service.renameSession({ session_id: "ses_parent1234", title: "Renamed" });
    expect(updateSpy).toHaveBeenCalledWith({ sessionID: "ses_parent1234", title: "Renamed" });

    await service.setSessionArchived({ session_id: "ses_parent1234", archived: true });
    expect(updateSpy).toHaveBeenCalledWith({ sessionID: "ses_parent1234", archived: true });

    await service.deleteSession({ session_id: "ses_parent1234" });
    expect(removeSpy).toHaveBeenCalledWith({ sessionID: "ses_parent1234" });
  });

  it("stages and commits session revert and cancels individual background jobs", async () => {
    const stageSpy = vi.fn().mockResolvedValue({
      messageID: "msg_1",
      files: [{ file: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "" }],
    });
    const commitSpy = vi.fn().mockResolvedValue(undefined);
    const jobCancelSpy = vi.fn().mockResolvedValue(undefined);
    const childInterruptSpy = vi.fn().mockResolvedValue({ interrupted: true });

    const fakeClient = {
      session: {
        revert: { stage: stageSpy, commit: commitSpy },
        interrupt: childInterruptSpy,
      },
      experimental: {
        job: { cancel: jobCancelSpy },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const rev = await service.revertSession({
      session_id: "ses_parent1234",
      message_id: "msg_1",
    });
    expect(stageSpy).toHaveBeenCalledWith({
      sessionID: "ses_parent1234",
      messageID: "msg_1",
      files: true,
    });
    expect(commitSpy).toHaveBeenCalledWith({ sessionID: "ses_parent1234" });
    expect(rev.reverted_files).toBe(1);

    const jobRes = await service.cancelJob({
      session_id: "ses_parent1234",
      job_id: "job_9",
      child_session_id: "ses_child9",
    });
    expect(jobCancelSpy).toHaveBeenCalledWith({ id: "job_9" });
    expect(childInterruptSpy).toHaveBeenCalledWith({ sessionID: "ses_child9" });
    expect(jobRes.cancelled).toBe(true);
  });

  it("retries listModels briefly when OpenCode returns an empty list on cold start", async () => {
    const modelListSpy = vi
      .fn()
      .mockResolvedValueOnce({ data: [], location: { directory: process.cwd() } })
      .mockResolvedValueOnce({
        data: [
          {
            providerID: "opencode-go",
            modelID: "deepseek-v4.1-flash",
            name: "DeepSeek Flash",
            status: "active",
            enabled: true,
            variants: [{ id: "high" }],
            limit: { context: 128_000, output: 16_384 },
          },
        ],
        location: { directory: process.cwd() },
      });

    const fakeClient = {
      model: {
        list: modelListSpy,
        default: vi.fn().mockResolvedValue({ data: undefined }),
      },
      provider: {
        list: vi.fn().mockResolvedValue({
          data: [{ id: "opencode-go", name: "OpenCode Go", activation: "auto" }],
        }),
      },
      agent: {
        list: vi.fn().mockResolvedValue({ data: [] }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      modelListRetryDelayMs: 0,
    });

    const result = await service.listModels({ cwd: process.cwd() });
    expect(modelListSpy).toHaveBeenCalledTimes(2);
    expect(result.models.map((m) => m.model)).toEqual(["opencode-go/deepseek-v4.1-flash"]);
  });

  it("maps experimental.usage.limits in listModels and redacts secrets in exportSession", async () => {
    const fakeClient = {
      model: {
        list: vi.fn().mockResolvedValue({
          data: [],
          location: { directory: process.cwd() },
        }),
        default: vi.fn().mockResolvedValue({ data: undefined }),
      },
      provider: {
        list: vi.fn().mockResolvedValue({ data: [] }),
      },
      agent: {
        list: vi.fn().mockResolvedValue({ data: [] }),
      },
      experimental: {
        usage: {
          limits: vi.fn().mockResolvedValue({
            location: { directory: process.cwd() },
            data: {
              workspace: { id: "ws_1", name: "Team Go", usageURL: "https://opencode.ai/usage" },
              go: {
                rolling: { percent: 18, limited: false, resetsAt: 1_700_000_000_000 },
                weekly: { percent: 42, limited: false, resetsAt: 1_700_100_000_000 },
                monthly: { percent: 65, limited: false, resetsAt: 1_700_200_000_000 },
              },
              budgets: [],
            },
          }),
        },
        session: {
          export: vi.fn().mockResolvedValue({
            info: baseSession({ title: "Exportable Session" }),
            messages: [
              {
                id: "msg_u1",
                sessionID: "ses_parent1234",
                type: "user",
                time: { created: 1_000 },
                text: "Check Authorization: Bearer topsecret123",
              },
              {
                id: "msg_a1",
                sessionID: "ses_parent1234",
                type: "assistant",
                time: { created: 2_000, completed: 2_500 },
                content: [{ type: "text", text: "Done cleanly." }],
              },
            ],
          }),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      modelListRetryDelayMs: 0,
    });

    const models = await service.listModels({ cwd: process.cwd() });
    expect(models.usage_limits?.workspace_name).toBe("Team Go");
    expect(models.usage_limits?.go?.rolling.percent).toBe(18);

    const exported = await service.exportSession({ session_id: "ses_parent1234" });
    expect(exported.message_count).toBe(2);
    expect(exported.markdown).toContain("# Exportable Session");
    expect(exported.markdown).toContain("## User");
    expect(exported.markdown).toContain("[REDACTED]");
    expect(exported.markdown).not.toContain("topsecret123");
  });

  it("maps experimental.session.stats in listModels and saves markdown to <cwd>/.opencode/exports/", async () => {
    const tempWorkspace = await mkdtemp(path.join(tmpdir(), "opencode-export-"));
    try {
      const fakeClient = {
        model: {
          list: vi.fn().mockResolvedValue({ data: [], location: { directory: tempWorkspace } }),
          default: vi.fn().mockResolvedValue({ data: undefined }),
        },
        provider: { list: vi.fn().mockResolvedValue({ data: [] }) },
        agent: { list: vi.fn().mockResolvedValue({ data: [] }) },
        experimental: {
          session: {
            stats: vi.fn().mockResolvedValue({
              sessions: 42,
              subagents: 7,
              prompts: 120,
              cost: 12.5,
              tokens: {
                input: 1000,
                output: 500,
                reasoning: 100,
                cache: { read: 200, write: 50 },
              },
              activeDays: 10,
              streak: 3,
            }),
            export: vi.fn().mockResolvedValue({
              info: baseSession({
                title: "Saved Export",
                location: { directory: tempWorkspace },
              }),
              messages: [
                {
                  id: "msg_u1",
                  sessionID: "ses_parent1234",
                  type: "user",
                  time: { created: 1_000 },
                  text: "Hello export",
                },
              ],
            }),
          },
        },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
        client: fakeClient,
        modelListRetryDelayMs: 0,
      });

      const models = await service.listModels({ cwd: tempWorkspace });
      expect(models.usage_stats).toEqual({
        sessions: 42,
        subagents: 7,
        prompts: 120,
        cost_usd: 12.5,
        total_tokens: 1850,
        active_days: 10,
        streak_days: 3,
      });

      const saved = await service.exportSession({
        session_id: "ses_parent1234",
        save_to_file: true,
      });
      const expectedPath = path.join(
        tempWorkspace,
        ".opencode",
        "exports",
        "opencode-ses_parent1234.md",
      );
      expect(saved.saved_path).toBe(expectedPath);
      const diskContent = await readFile(expectedPath, "utf8");
      expect(diskContent).toContain("# Saved Export");
      expect(diskContent).toContain("Hello export");
    } finally {
      await rm(tempWorkspace, { recursive: true, force: true });
    }
  });
});

describe("OpenCodeBridgeService hardening (Track 7B)", () => {
  it("retries a failed permission.reply after clearing handledIds without duplicating denials", async () => {
    const enqueuedAt = 4_000;
    let replyAttempts = 0;
    let permissionResolved = false;

    function* connectedThenSilent() {
      yield { type: "server.connected" as const, data: {} };
    }

    const replySpy = vi.fn().mockImplementation(() => {
      replyAttempts++;
      if (replyAttempts === 1) {
        return Promise.reject(new Error("ECONNRESET while replying"));
      }
      permissionResolved = true;
      return Promise.resolve(undefined);
    });

    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(() =>
          Promise.resolve(
            baseSession({
              time: permissionResolved
                ? { created: 1_000, updated: 5_000, busy: 3_000, idle: 5_000 }
                : { created: 1_000, updated: 3_000, busy: 3_000 },
            }),
          ),
        ),
        prompt: vi.fn().mockResolvedValue({ time: { created: enqueuedAt } }),
        active: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(permissionResolved ? {} : { ses_parent1234: "running" }),
          ),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: { subscribe: vi.fn().mockImplementation(() => connectedThenSilent()) },
      permission: {
        list: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              permissionResolved
                ? []
                : [{ id: "perm_retry_1", action: "edit", resources: ["src/app.ts"] }],
            ),
          ),
        reply: replySpy,
      },
      experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_done",
              type: "assistant",
              agent: "build",
              model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
              time: { created: enqueuedAt + 5, completed: enqueuedAt + 10 },
              finish: "stop",
              content: [{ type: "text", text: "Fixed." }],
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(
      loadConfig({ OPENCODE_PERMISSION_MODE: "readonly" }),
      silentLogger,
      undefined,
      { client: fakeClient, pollIntervalMs: 10, bgHandoffGraceMs: 10 },
    );

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Fix it",
      timeout_ms: 5_000,
    });

    expect(replySpy).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("completed");
    expect(result.denied_permissions).toHaveLength(1);
  });

  it("redacts secrets from session.execution.failed errors before returning", async () => {
    const secret = "super-secret-api-key";
    const enqueuedAt = Date.now();

    async function* failingEvents() {
      yield { type: "server.connected" as const, data: {} };
      await new Promise((resolve) => setTimeout(resolve, 10));
      yield {
        type: "session.execution.failed" as const,
        data: {
          sessionID: "ses_parent1234",
          error: { message: `Provider rejected request: Authorization: Bearer ${secret}` },
        },
      };
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        prompt: vi.fn().mockResolvedValue({ time: { created: enqueuedAt } }),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: { subscribe: vi.fn().mockImplementation(() => failingEvents()) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(
      loadConfig({ OPENCODE_PASSWORD: secret }),
      silentLogger,
      undefined,
      { client: fakeClient, pollIntervalMs: 10 },
    );

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Do work",
      timeout_ms: 5_000,
    });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("[REDACTED]");
    expect(result.error).not.toContain(secret);
  });

  it("cleans up timers/SSE and rejects promptly when session.prompt throws", async () => {
    let subscribedSignal: AbortSignal | undefined;

    function abortableEvents(signal: AbortSignal): AsyncGenerator<{ type: string; data: unknown }> {
      return (async function* () {
        yield { type: "server.connected", data: {} };
        await new Promise<void>((resolve) => {
          if (signal.aborted) {
            resolve();
            return;
          }
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      })();
    }

    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        prompt: vi.fn().mockRejectedValue(new Error("inbox write failed")),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      event: {
        subscribe: vi.fn().mockImplementation((options: { signal: AbortSignal }) => {
          subscribedSignal = options.signal;
          return abortableEvents(options.signal);
        }),
      },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 10,
    });

    const startedAt = Date.now();
    await expect(
      service.promptSession({
        session_id: "ses_parent1234",
        prompt: "Never enqueued",
        timeout_ms: 300_000,
      }),
    ).rejects.toThrow("inbox write failed");

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(subscribedSignal?.aborted).toBe(true);
  });

  it("synthesizes providers from enabled models when provider.list stays empty", async () => {
    const providerListSpy = vi.fn().mockResolvedValue({ data: [] });
    const fakeClient = {
      model: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              providerID: "opencode-go",
              modelID: "deepseek-v4.1-flash",
              name: "DeepSeek Flash",
              status: "active",
              enabled: true,
              variants: [{ id: "high" }],
              limit: { context: 128_000, output: 16_384 },
            },
          ],
          location: { directory: process.cwd() },
        }),
        default: vi.fn().mockResolvedValue({ data: undefined }),
      },
      provider: { list: providerListSpy },
      agent: { list: vi.fn().mockResolvedValue({ data: [] }) },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      modelListRetryDelayMs: 0,
    });

    const result = await service.listModels({ cwd: process.cwd() });

    expect(result.models).toHaveLength(1);
    expect(result.providers).toEqual([
      { id: "opencode-go", name: "opencode-go", activation: "active" },
    ]);
    expect(providerListSpy).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-idempotent creates but still retries idempotent reads", async () => {
    const connectionError = new Error("socket hang up");
    const createSpy = vi.fn().mockRejectedValue(connectionError);
    const forkSpy = vi.fn().mockRejectedValue(connectionError);
    const listSpy = vi
      .fn()
      .mockRejectedValueOnce(connectionError)
      .mockResolvedValue({ data: [], cursor: {} });

    const fakeClient = {
      session: {
        create: createSpy,
        fork: forkSpy,
        list: listSpy,
        active: vi.fn().mockResolvedValue({}),
      },
      project: { list: vi.fn().mockResolvedValue([]) },
      experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });
    const target = service as unknown as {
      ensureClient: (forceRediscover?: boolean) => Promise<OpenCodeClient>;
    };
    const ensureSpy = vi.spyOn(target, "ensureClient").mockResolvedValue(fakeClient);

    await expect(service.createSession({ cwd: process.cwd() })).rejects.toThrow("socket hang up");
    expect(createSpy).toHaveBeenCalledTimes(1);

    await expect(service.forkSession({ session_id: "ses_parent1234" })).rejects.toThrow(
      "socket hang up",
    );
    expect(forkSpy).toHaveBeenCalledTimes(1);

    const listed = await service.listSessions({ limit: 5 });
    expect(listed.sessions).toEqual([]);
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(ensureSpy).toHaveBeenCalledWith(true);
  });

  it("cancels pending forms in the polling fallback after SSE drops", async () => {
    const enqueuedAt = 7_000;
    let formPending = true;

    function* connectedThenSilent() {
      yield { type: "server.connected" as const, data: {} };
    }

    const cancelSpy = vi.fn().mockImplementation(() => {
      formPending = false;
      return Promise.resolve(undefined);
    });

    const fakeClient = {
      session: {
        get: vi.fn().mockImplementation(() =>
          Promise.resolve(
            baseSession({
              time: formPending
                ? { created: 1_000, updated: 3_000, busy: 3_000 }
                : { created: 1_000, updated: 5_000, busy: 3_000, idle: 5_000 },
            }),
          ),
        ),
        prompt: vi.fn().mockResolvedValue({ time: { created: enqueuedAt } }),
        active: vi
          .fn()
          .mockImplementation(() =>
            Promise.resolve(formPending ? { ses_parent1234: "running" } : {}),
          ),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
        form: {
          list: vi
            .fn()
            .mockImplementation(() =>
              Promise.resolve(
                formPending
                  ? [{ id: "form_1", sessionID: "ses_parent1234", title: "Input", fields: [] }]
                  : [],
              ),
            ),
          cancel: cancelSpy,
        },
      },
      event: { subscribe: vi.fn().mockImplementation(() => connectedThenSilent()) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [
            {
              id: "msg_form_done",
              type: "assistant",
              agent: "build",
              model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
              time: { created: enqueuedAt + 5, completed: enqueuedAt + 10 },
              finish: "stop",
              content: [{ type: "text", text: "Form handled." }],
            },
          ],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      pollIntervalMs: 10,
    });

    const result = await service.promptSession({
      session_id: "ses_parent1234",
      prompt: "Ask me",
      timeout_ms: 5_000,
    });

    expect(cancelSpy).toHaveBeenCalledWith({ sessionID: "ses_parent1234", formID: "form_1" });
    expect(result.status).toBe("completed");
  });
});

describe("OpenCodeBridgeService OPENCODE_ALLOWED_ROOTS containment", () => {
  it("rejects cwd outside the configured roots and accepts a workspace inside them", async () => {
    const allowedRoot = await mkdtemp(path.join(tmpdir(), "bridge-allowed-"));
    const outsideRoot = await mkdtemp(path.join(tmpdir(), "bridge-outside-"));

    try {
      const listSpy = vi.fn().mockResolvedValue({ data: [], cursor: {} });
      const createSpy = vi.fn().mockResolvedValue(
        baseSession({
          location: { directory: allowedRoot },
        }),
      );
      const fakeClient = {
        session: {
          list: listSpy,
          create: createSpy,
          active: vi.fn().mockResolvedValue({}),
        },
        project: { list: vi.fn().mockResolvedValue([]) },
        experimental: { job: { list: vi.fn().mockResolvedValue([]) } },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(
        loadConfig({ OPENCODE_ALLOWED_ROOTS: allowedRoot }),
        silentLogger,
        undefined,
        { client: fakeClient },
      );

      await expect(service.listSessions({ cwd: outsideRoot })).rejects.toThrow(
        /outside the configured OPENCODE_ALLOWED_ROOTS/,
      );
      expect(listSpy).not.toHaveBeenCalled();

      const created = await service.createSession({ cwd: allowedRoot });
      expect(created.session_id).toBe("ses_parent1234");
      expect(created.cwd.length).toBeGreaterThan(0);
      expect(createSpy).toHaveBeenCalledTimes(1);
    } finally {
      await rm(allowedRoot, { recursive: true, force: true });
      await rm(outsideRoot, { recursive: true, force: true });
    }
  });
});

describe("OpenCodeBridgeService live status wiring", () => {
  it("writes an initial running entry for wait:false prompts", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-live-prompt-"));
    try {
      const store = new LiveStatusStore(dir);
      const fakeClient = {
        session: {
          get: vi.fn().mockResolvedValue(baseSession({ title: "Live prompt" })),
          prompt: vi.fn().mockResolvedValue({
            id: "inbox_1",
            type: "user",
            time: { created: Date.now() },
          }),
        },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
        client: fakeClient,
        liveStatus: store,
      });

      const result = await service.promptSession({
        session_id: "ses_parent1234",
        prompt: "go",
        wait: false,
      });
      expect(result.status).toBe("running");
      expect(result.note).toContain(`watch ses_parent1234 --data-dir="${dir}"`);

      const snapshot = await store.read();
      expect(snapshot.sessions["ses_parent1234"]).toMatchObject({
        title: "Live prompt",
        status: "running",
        phase: "planning",
        latest_milestone: "Prompt enqueued",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passively attaches live phase and milestone only to running sessions", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-live-read-"));
    try {
      const store = new LiveStatusStore(dir);
      const now = new Date().toISOString();
      await store.upsert({
        session_id: "ses_parent1234",
        title: "Live session",
        status: "running",
        phase: "testing",
        latest_milestone: "Step 3 · vitest",
        updated_at: now,
      });
      await store.upsert({
        session_id: "ses_idle9999",
        title: "Idle session",
        status: "running",
        phase: "planning",
        latest_milestone: "stale milestone",
        updated_at: now,
      });

      const fakeClient = {
        session: {
          list: vi.fn().mockResolvedValue({
            data: [baseSession(), baseSession({ id: "ses_idle9999", title: "Idle session" })],
            cursor: {},
          }),
          active: vi.fn().mockResolvedValue({ ses_parent1234: { type: "running" } }),
          get: vi.fn().mockResolvedValue(baseSession()),
          diff: vi.fn().mockResolvedValue([]),
        },
        message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
        permission: { list: vi.fn().mockResolvedValue([]) },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
        client: fakeClient,
        liveStatus: store,
      });

      const listed = await service.listSessions({ limit: 10 });
      const running = listed.sessions.find((session) => session.session_id === "ses_parent1234");
      const idle = listed.sessions.find((session) => session.session_id === "ses_idle9999");
      expect(running?.live_phase).toBe("testing");
      expect(running?.latest_milestone).toBe("Step 3 · vitest");
      expect(idle?.live_phase).toBeUndefined();
      expect(idle?.latest_milestone).toBeUndefined();

      const healedIdle = (await store.read()).sessions["ses_idle9999"];
      expect(healedIdle?.status).toBe("completed");
      expect(healedIdle?.phase).toBe("completed");
      expect(healedIdle?.completed_at).toBeDefined();

      const status = await service.getSessionStatus({ session_id: "ses_parent1234" });
      expect(status.status).toBe("running");
      expect(status.live_phase).toBe("testing");
      expect(status.latest_milestone).toBe("Step 3 · vitest");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reconciles a stale running live entry from getSessionStatus", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "oc-bridge-live-heal-"));
    try {
      const store = new LiveStatusStore(dir);
      await store.upsert({
        session_id: "ses_failed9999",
        title: "Failed session",
        status: "running",
        phase: "testing",
        latest_milestone: "Step 1 · vitest",
        updated_at: new Date().toISOString(),
      });

      const fakeClient = {
        session: {
          get: vi
            .fn()
            .mockResolvedValue(
              baseSession({ id: "ses_failed9999", title: "Failed session", outcome: "failed" }),
            ),
          active: vi.fn().mockResolvedValue({}),
          list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
          diff: vi.fn().mockResolvedValue([]),
        },
        message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
        permission: { list: vi.fn().mockResolvedValue([]) },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
        client: fakeClient,
        liveStatus: store,
      });

      const status = await service.getSessionStatus({ session_id: "ses_failed9999" });
      expect(status.status).toBe("failed");
      expect(status.live_phase).toBeUndefined();
      expect(status.latest_milestone).toBeUndefined();

      const healed = (await store.read()).sessions["ses_failed9999"];
      expect(healed?.status).toBe("failed");
      expect(healed?.phase).toBe("failed");
      expect(healed?.completed_at).toBeDefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("warns in note when opencode_prompt overrides pinned bridge_defaults.default_model", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opencode-bridge-pref-warn-"));
    try {
      const config = loadConfig({});
      const preferences = new PreferencesStore(dir, silentLogger);
      await preferences.update({ default_model: "opencode-go/muse-ember-1.1#max" }, config);

      const fakeClient = {
        session: {
          get: vi.fn().mockResolvedValue(baseSession({ id: "ses_override1" })),
          switchModel: vi.fn().mockResolvedValue(undefined),
          prompt: vi
            .fn()
            .mockResolvedValue({ id: "inbox_1", type: "user", time: { created: Date.now() } }),
        },
      } as unknown as OpenCodeClient;

      const service = new OpenCodeBridgeService(config, silentLogger, preferences, {
        client: fakeClient,
      });

      const overridden = await service.promptSession({
        session_id: "ses_override1",
        prompt: "Inspect repo",
        model: "opencode-go/gemini-4-argon#high",
        wait: false,
      });
      expect(overridden.note).toContain(
        'Warning: opencode_prompt overrode pinned bridge_defaults.default_model ("opencode-go/muse-ember-1.1#max") with "opencode-go/gemini-4-argon#high"',
      );

      const matched = await service.promptSession({
        session_id: "ses_override1",
        prompt: "Inspect repo",
        model: "opencode-go/muse-ember-1.1#max",
        wait: false,
      });
      expect(matched.note).not.toContain("overrode pinned bridge_defaults.default_model");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
