import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import { resolveGitBranchFromFs } from "../../src/opencode/git.js";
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

  it("maps experimental.usage.limits in listModels, git_branch in getSessionStatus, and redacts secrets in exportSession", async () => {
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
      session: {
        get: vi.fn().mockResolvedValue(baseSession()),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: {
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
      },
      permission: {
        list: vi.fn().mockResolvedValue([]),
      },
      vcs: {
        get: vi.fn().mockResolvedValue({
          location: { directory: "/workspace/demo" },
          data: { branch: { current: "feat/phase-5", default: "main" } },
        }),
      },
      experimental: {
        job: { list: vi.fn().mockResolvedValue([]) },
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

    const status = await service.getSessionStatus({ session_id: "ses_parent1234" });
    expect(status.git_branch).toBe("feat/phase-5");

    const exported = await service.exportSession({ session_id: "ses_parent1234" });
    expect(exported.message_count).toBe(2);
    expect(exported.markdown).toContain("# Exportable Session");
    expect(exported.markdown).toContain("## User");
    expect(exported.markdown).toContain("[REDACTED]");
    expect(exported.markdown).not.toContain("topsecret123");
  });

  it("maps experimental.session.stats in listModels and falls back to .git/HEAD when vcs.get returns empty branch", async () => {
    const repoBranch = await resolveGitBranchFromFs(process.cwd());
    expect(repoBranch).toBeTruthy();

    const fakeClient = {
      model: {
        list: vi.fn().mockResolvedValue({ data: [], location: { directory: process.cwd() } }),
        default: vi.fn().mockResolvedValue({ data: undefined }),
      },
      provider: { list: vi.fn().mockResolvedValue({ data: [] }) },
      agent: { list: vi.fn().mockResolvedValue({ data: [] }) },
      session: {
        get: vi.fn().mockResolvedValue(baseSession({ location: { directory: process.cwd() } })),
        active: vi.fn().mockResolvedValue({}),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      vcs: {
        get: vi.fn().mockResolvedValue({
          location: { directory: process.cwd() },
          data: { branch: {} },
        }),
      },
      experimental: {
        job: { list: vi.fn().mockResolvedValue([]) },
        session: {
          stats: vi.fn().mockResolvedValue({
            sessions: 42,
            subagents: 7,
            prompts: 120,
            cost: 12.5,
            tokens: { input: 1000, output: 500, reasoning: 100, cache: { read: 200, write: 50 } },
            activeDays: 10,
            streak: 3,
          }),
        },
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
      modelListRetryDelayMs: 0,
    });

    const models = await service.listModels({ cwd: process.cwd() });
    expect(models.usage_stats).toEqual({
      sessions: 42,
      subagents: 7,
      prompts: 120,
      cost_usd: 12.5,
      total_tokens: 1850,
      active_days: 10,
      streak_days: 3,
    });

    const status = await service.getSessionStatus({ session_id: "ses_parent1234" });
    expect(status.git_branch).toBe(repoBranch);
  });
});
