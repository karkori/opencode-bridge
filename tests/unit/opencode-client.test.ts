import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";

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
      {
        id: "job_1",
        kind: "subagent",
        status: "running",
        label: "runner: Build with unit tests",
        child_session_id: "ses_child9999",
      },
    ]);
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
        active: vi.fn().mockImplementation(() =>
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
                    content: [{ type: "text", text: "BUILD SUCCESS: 2699/2699 unit tests passed." }],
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
});
