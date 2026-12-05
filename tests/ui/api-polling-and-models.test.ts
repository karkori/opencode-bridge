// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatusData, SessionSummary, TimelineItem } from "../../ui/types";

const mocks = vi.hoisted(() => ({
  callServerTool: vi.fn(),
}));

vi.mock("@modelcontextprotocol/ext-apps", () => {
  class FakeApp {
    callServerTool = mocks.callServerTool;
    updateModelContext = vi.fn().mockResolvedValue(undefined);
  }
  return {
    App: FakeApp,
    applyDocumentTheme: vi.fn(),
    applyHostFonts: vi.fn(),
    applyHostStyleVariables: vi.fn(),
  };
});

import {
  maybeStartSessionsListPolling,
  startSessionPolling,
  stopSessionPolling,
  stopSessionsListPolling,
} from "../../ui/api/client";
import { loadModels } from "../../ui/api/models";
import {
  handleCreateSession,
  handleExportSession,
  handleReconnectDaemon,
  handleSendPrompt,
} from "../../ui/api/sessions";
import { loadTimeline } from "../../ui/api/timeline";
import { emptySelection, getOptimisticPrompts, state } from "../../ui/state";

interface ToolRequest {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
}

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

function ok(structuredContent: unknown): { structuredContent: unknown } {
  return { structuredContent };
}

function toolError(text: string): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  return { isError: true, content: [{ type: "text", text }] };
}

function modelsData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cwd: "/workspace/app",
    providers: [{ id: "opencode-go", name: "OpenCode Go", activation: "enabled" }],
    models: [
      {
        model: "opencode-go/deepseek-v4.1-flash",
        provider: "opencode-go",
        name: "DeepSeek V4.1 Flash",
        status: "active",
        variants: [],
        context_limit: 128_000,
        output_limit: 8_192,
      },
    ],
    filtered_out_count: 0,
    bridge_defaults: {
      default_model: "opencode-go/deepseek-v4.1-flash",
      default_agent: "build",
      default_permission_mode: "safe",
    },
    ...overrides,
  };
}

function detail(sessionId: string, overrides: Record<string, unknown> = {}): SessionStatusData {
  return {
    session_id: sessionId,
    title: `Session ${sessionId}`,
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-05T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function userItem(id: string, text: string, createdAt = "2026-12-05T10:00:00.000Z"): TimelineItem {
  return { kind: "user", id, created_at: createdAt, text, truncated: false };
}

function sessionSummary(
  id: string,
  status: "running" | "idle" | "failed" | "interrupted" = "running",
): SessionSummary {
  return {
    session_id: id,
    title: `Session ${id}`,
    status,
    cwd: "/workspace/app",
    updated_at: "2026-12-05T10:00:00.000Z",
    created_at: "2026-12-05T09:00:00.000Z",
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await Promise.resolve();
  }
}

function resetState(): void {
  state.route = "list";
  state.loading = false;
  state.syncing = false;
  state.error = null;
  state.notice = null;
  state.sessions = [];
  state.knownWorkspaces = [];
  state.activeCount = 0;
  state.daemonConnected = true;
  state.serverVersion = null;
  state.nextCursor = null;
  state.showArchived = false;
  state.loadingMore = false;
  state.renamingSessionId = null;
  state.renameDraft = "";
  state.searchQuery = "";
  state.workspaceFilter = "";
  state.selectedSessionId = null;
  state.sessionDetail = null;
  state.timeline = null;
  state.optimisticPrompts = {};
  state.exportedTranscript = null;
  state.promptDrafts = {};
  state.handoffFocusDrafts = {};
  state.confirmRevertMessageIds = {};
  state.openDiffFilesBySession = {};
  state.sendingPrompts = {};
  state.abortInFlight = {};
  state.permissionRepliesInFlight = {};
  state.promptSel = emptySelection();
  state.modelsData = null;
  state.bridgeDefaults = {};
  state.defaultsDraft = { ...emptySelection(), permissionMode: "safe" };
  state.savingDefaults = false;
  state.newCwd = "";
  state.newTitle = "";
  state.newPrompt = "";
  state.newSel = emptySelection();
  state.newPermissionMode = "safe";
  state.newSelFromCard = false;
  state.importingContext = false;
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.callServerTool.mockReset();
  resetState();
});

afterEach(() => {
  stopSessionPolling();
  stopSessionsListPolling();
  vi.clearAllTimers();
  vi.useRealTimers();
  mocks.callServerTool.mockReset();
  resetState();
});

describe("loadModels", () => {
  it("loads models, bridge defaults, and seeds the new-session cwd", async () => {
    mocks.callServerTool.mockResolvedValue(ok(modelsData()));

    await loadModels();

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_list_models",
      arguments: { include_agents: true },
    });
    expect(state.modelsData?.cwd).toBe("/workspace/app");
    expect(state.daemonConnected).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
    expect(state.newCwd).toBe("/workspace/app");
    expect(state.bridgeDefaults.default_model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(state.newSel.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(state.newPermissionMode).toBe("safe");
  });

  it("discards stale out-of-order responses using modelsRequestGeneration", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    mocks.callServerTool
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const firstRun = loadModels();
    const secondRun = loadModels();
    second.resolve(ok(modelsData({ cwd: "/workspace/second" })));
    await secondRun;
    expect(state.modelsData?.cwd).toBe("/workspace/second");
    expect(state.bridgeDefaults.default_model).toBe("opencode-go/deepseek-v4.1-flash");

    first.resolve(
      ok(
        modelsData({
          cwd: "/workspace/first",
          bridge_defaults: { default_model: "stale/model" },
        }),
      ),
    );
    await firstRun;

    expect(state.modelsData?.cwd).toBe("/workspace/second");
    expect(state.bridgeDefaults.default_model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(state.loading).toBe(false);
  });

  it("handles tool errors and transport failures without leaving loading stuck", async () => {
    mocks.callServerTool.mockResolvedValueOnce(toolError("models unavailable"));
    await loadModels();
    expect(state.error).toBe("models unavailable");
    expect(state.daemonConnected).toBe(false);
    expect(state.loading).toBe(false);
    expect(state.modelsData).toBeNull();

    mocks.callServerTool.mockRejectedValueOnce(new Error("network down"));
    await loadModels();
    expect(state.error).toBe("network down");
    expect(state.daemonConnected).toBe(false);
    expect(state.loading).toBe(false);
  });
});

describe("loadTimeline", () => {
  it("loads the initial page", async () => {
    state.selectedSessionId = "ses_A";
    mocks.callServerTool.mockResolvedValue(
      ok({
        session_id: "ses_A",
        items: [userItem("m1", "hello")],
        next_cursor: "cur_1",
        has_more: true,
      }),
    );

    await loadTimeline("ses_A");

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_session_timeline",
      arguments: { session_id: "ses_A", limit: 40 },
    });
    expect(state.timeline).toEqual({
      session_id: "ses_A",
      items: [userItem("m1", "hello")],
      next_cursor: "cur_1",
      has_more: true,
      loading_older: false,
    });
  });

  it("merges older pages by cursor without duplicating existing turns", async () => {
    state.selectedSessionId = "ses_A";
    state.timeline = {
      session_id: "ses_A",
      items: [userItem("m2", "second"), userItem("m3", "third")],
      next_cursor: "cur_2",
      has_more: true,
      loading_older: false,
    };
    mocks.callServerTool.mockResolvedValue(
      ok({
        session_id: "ses_A",
        items: [userItem("m0", "first"), userItem("m1", "older"), userItem("m2", "second")],
        next_cursor: "cur_3",
        has_more: false,
      }),
    );

    await loadTimeline("ses_A", { older: true });

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_session_timeline",
      arguments: { session_id: "ses_A", limit: 40, cursor: "cur_2" },
    });
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["m0", "m1", "m2", "m3"]);
    expect(state.timeline?.next_cursor).toBe("cur_3");
    expect(state.timeline?.has_more).toBe(false);
    expect(state.timeline?.loading_older).toBe(false);

    mocks.callServerTool.mockClear();
    if (state.timeline) state.timeline.has_more = false;
    await loadTimeline("ses_A", { older: true });
    expect(mocks.callServerTool).not.toHaveBeenCalled();
  });

  it("discards a stale timeline response", async () => {
    state.selectedSessionId = "ses_A";
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    mocks.callServerTool
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const firstRun = loadTimeline("ses_A");
    const secondRun = loadTimeline("ses_A");

    second.resolve(
      ok({
        session_id: "ses_A",
        items: [userItem("fresh", "fresh page")],
        has_more: false,
      }),
    );
    await secondRun;
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["fresh"]);

    first.resolve(
      ok({
        session_id: "ses_A",
        items: [userItem("stale", "stale page")],
        has_more: false,
      }),
    );
    await firstRun;
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["fresh"]);
  });

  it("swallows tool errors and transport failures while clearing loading_older", async () => {
    state.selectedSessionId = "ses_A";
    state.timeline = {
      session_id: "ses_A",
      items: [userItem("m1", "hello")],
      next_cursor: "cur_1",
      has_more: true,
      loading_older: false,
    };
    mocks.callServerTool.mockResolvedValueOnce(toolError("timeline unavailable"));

    await loadTimeline("ses_A", { older: true });
    expect(state.timeline?.loading_older).toBe(false);
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["m1"]);
    expect(state.timeline?.next_cursor).toBe("cur_1");

    mocks.callServerTool.mockRejectedValueOnce(new Error("stream dropped"));
    await loadTimeline("ses_A", { older: true });
    expect(state.timeline?.loading_older).toBe(false);
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["m1"]);
  });
});

describe("handleSendPrompt", () => {
  it("queues an optimistic prompt and rolls it back on failure", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_A";
    state.promptDrafts["ses_A"] = "hello";
    const request = deferred<unknown>();
    mocks.callServerTool.mockImplementationOnce(() => request.promise);

    const run = handleSendPrompt();
    expect(getOptimisticPrompts("ses_A")).toHaveLength(1);
    expect(getOptimisticPrompts("ses_A")[0]).toMatchObject({ text: "hello", status: "sending" });
    expect(state.promptDrafts["ses_A"]).toBeUndefined();

    request.resolve(toolError("prompt rejected"));
    await run;

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_prompt",
      arguments: { session_id: "ses_A", prompt: "hello", wait: false },
    });
    expect(state.error).toBe("prompt rejected");
    expect(state.notice).toBeNull();
    expect(getOptimisticPrompts("ses_A")).toEqual([]);
    expect(state.promptDrafts["ses_A"]).toBe("hello");
    expect(state.sendingPrompts["ses_A"]).toBeUndefined();
  });

  it("reconciles the optimistic prompt once the real user turn appears", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_A";
    state.promptDrafts["ses_A"] = "hello";
    const createdAt = new Date(Date.now()).toISOString();
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_prompt") {
        return Promise.resolve(ok({ session_id: "ses_A", status: "running" }));
      }
      if (request.name === "opencode_session_status") {
        return Promise.resolve(ok(detail("ses_A")));
      }
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(
          ok({
            session_id: "ses_A",
            items: [userItem("m1", "hello", createdAt)],
            has_more: false,
          }),
        );
      }
      return Promise.resolve(ok({}));
    });

    await handleSendPrompt();

    expect(state.sessionDetail?.session_id).toBe("ses_A");
    expect(state.timeline?.items.map((item) => item.id)).toEqual(["m1"]);
    expect(getOptimisticPrompts("ses_A")).toEqual([]);
    expect(state.promptDrafts["ses_A"]).toBeUndefined();
    expect(state.sendingPrompts["ses_A"]).toBeUndefined();
    expect(state.error).toBeNull();
  });
});

describe("handleCreateSession", () => {
  it("preserves the enqueue error and skips polling when the initial prompt fails", async () => {
    state.route = "new";
    state.newCwd = "/workspace/app";
    state.newPrompt = "hello";
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_create_session") {
        return Promise.resolve(ok({ session_id: "ses_created1" }));
      }
      if (request.name === "opencode_prompt") {
        return Promise.resolve(toolError("enqueue failed"));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      return Promise.resolve(ok({}));
    });

    await handleCreateSession(true);

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_create_session",
      arguments: { cwd: "/workspace/app", permission_mode: "safe" },
    });
    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_prompt",
      arguments: { session_id: "ses_created1", prompt: "hello", wait: false },
    });
    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_list_sessions",
      arguments: { limit: 40, include_archived: false },
    });
    expect(state.route).toBe("chat");
    expect(state.selectedSessionId).toBe("ses_created1");
    expect(state.error).toBe("enqueue failed");
    expect(state.notice).toBeNull();
    expect(state.loading).toBe(false);
    expect(getOptimisticPrompts("ses_created1")).toEqual([]);

    const statusCalls = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_session_status",
    );
    const timelineCalls = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_session_timeline",
    );
    expect(statusCalls).toHaveLength(0);
    expect(timelineCalls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(10_000);
    const statusCallsAfter = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_session_status",
    );
    expect(statusCallsAfter).toHaveLength(0);
  });
});

describe("session polling", () => {
  it("polls once, applies the status payload, and stops when idle", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_A";
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_session_status") {
        return Promise.resolve(ok(detail("ses_A")));
      }
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(ok({ session_id: "ses_A", items: [], has_more: false }));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      return Promise.resolve(ok({}));
    });

    startSessionPolling("ses_A");
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_session_status",
      arguments: { session_id: "ses_A", messages_limit: 2, include_diff: true },
    });
    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_session_timeline",
      arguments: { session_id: "ses_A", limit: 40 },
    });
    expect(state.sessionDetail?.session_id).toBe("ses_A");
    expect(state.syncing).toBe(false);

    const statusCalls = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_session_status",
    );
    expect(statusCalls).toHaveLength(1);
    expect(
      mocks.callServerTool.mock.calls.some(
        (call) => (call[0] as ToolRequest).name === "opencode_list_sessions",
      ),
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    const statusCallsAfter = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_session_status",
    );
    expect(statusCallsAfter).toHaveLength(1);
  });

  it("invalidates a stale in-flight session poll when stopped", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_A";
    const status = deferred<unknown>();
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_session_status") return status.promise;
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(ok({ session_id: "ses_A", items: [], has_more: false }));
      }
      return Promise.resolve(ok({}));
    });

    startSessionPolling("ses_A");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(state.sessionDetail).toBeNull();

    stopSessionPolling();
    status.resolve(ok(detail("ses_A", { title: "Late response" })));
    await flushPromises();

    expect(state.sessionDetail).toBeNull();
    expect(state.syncing).toBe(false);
  });

  it("does not start sessions-list polling when no session is running", async () => {
    state.route = "list";
    state.selectedSessionId = null;
    state.activeCount = 0;
    state.sessions = [];

    maybeStartSessionsListPolling();
    await vi.advanceTimersByTimeAsync(6_000);

    expect(mocks.callServerTool).not.toHaveBeenCalled();
  });
});

describe("sessions-list polling", () => {
  it("preserves include_archived across ticks and stops once nothing is running", async () => {
    state.route = "list";
    state.selectedSessionId = null;
    state.activeCount = 1;
    state.showArchived = true;
    state.workspaceFilter = "/workspace/app";
    state.searchQuery = "fix";
    mocks.callServerTool
      .mockResolvedValueOnce(
        ok({
          sessions: [sessionSummary("ses_1", "running")],
          active_count: 1,
          next_cursor: "cur_1",
          server_version: "2.4.3",
        }),
      )
      .mockResolvedValueOnce(
        ok({
          sessions: [sessionSummary("ses_2", "running")],
          active_count: 1,
        }),
      )
      .mockResolvedValueOnce(
        ok({
          sessions: [sessionSummary("ses_1", "idle"), sessionSummary("ses_2", "idle")],
          active_count: 0,
        }),
      );

    maybeStartSessionsListPolling();
    await vi.advanceTimersByTimeAsync(3_000);
    await flushPromises();

    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_list_sessions",
      arguments: {
        limit: 40,
        include_archived: true,
        cwd: "/workspace/app",
        search: "fix",
      },
    });
    expect(state.sessions.map((session) => session.session_id)).toEqual(["ses_1"]);
    expect(state.activeCount).toBe(1);
    expect(state.nextCursor).toBe("cur_1");
    expect(state.serverVersion).toBe("2.4.3");

    await vi.advanceTimersByTimeAsync(3_000);
    await flushPromises();
    const callsAfterSecondTick = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_list_sessions",
    );
    expect(callsAfterSecondTick).toHaveLength(2);
    expect(callsAfterSecondTick[1]?.[0]).toMatchObject({
      arguments: { include_archived: true, cwd: "/workspace/app", search: "fix" },
    });

    await vi.advanceTimersByTimeAsync(3_000);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(6_000);
    const finalCalls = mocks.callServerTool.mock.calls.filter(
      (call) => (call[0] as ToolRequest).name === "opencode_list_sessions",
    );
    expect(finalCalls).toHaveLength(3);
    expect(state.sessions.map((session) => session.status)).toEqual(["idle", "idle"]);
  });

  it("invalidates a stale in-flight sessions-list poll when stopped", async () => {
    state.route = "list";
    state.selectedSessionId = null;
    state.activeCount = 1;
    const request = deferred<unknown>();
    mocks.callServerTool.mockImplementationOnce(() => request.promise);

    maybeStartSessionsListPolling();
    await vi.advanceTimersByTimeAsync(3_000);

    stopSessionsListPolling();
    request.resolve(
      ok({
        sessions: [sessionSummary("ses_late", "running")],
        active_count: 1,
      }),
    );
    await flushPromises();

    expect(state.sessions).toEqual([]);
    expect(state.activeCount).toBe(1);
    expect(state.syncing).toBe(false);
  });
});

describe("handleReconnectDaemon", () => {
  it("marks the daemon disconnected on tool errors and transport failures", async () => {
    mocks.callServerTool.mockResolvedValueOnce(toolError("daemon unavailable"));
    await handleReconnectDaemon();
    expect(state.error).toBe("daemon unavailable");
    expect(state.daemonConnected).toBe(false);
    expect(state.loading).toBe(false);

    state.error = null;
    mocks.callServerTool.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await handleReconnectDaemon();
    expect(state.error).toBe("ECONNREFUSED");
    expect(state.daemonConnected).toBe(false);
    expect(state.loading).toBe(false);
  });

  it("reports the reconnected version and refreshes sessions and models", async () => {
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_manage_session") {
        return Promise.resolve(ok({ connected: true, version: "2.4.3" }));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      if (request.name === "opencode_list_models") {
        return Promise.resolve(ok(modelsData()));
      }
      return Promise.resolve(ok({}));
    });

    await handleReconnectDaemon();

    expect(state.daemonConnected).toBe(true);
    expect(state.serverVersion).toBe("2.4.3");
    expect(state.notice).toContain("v2.4.3");
    expect(state.loading).toBe(false);
    expect(
      mocks.callServerTool.mock.calls.some(
        (call) => (call[0] as ToolRequest).name === "opencode_list_models",
      ),
    ).toBe(true);
  });
});

describe("handleExportSession", () => {
  it("handles tool errors, empty payloads, and transport failures", async () => {
    mocks.callServerTool.mockResolvedValueOnce(toolError("export failed"));
    await handleExportSession("ses_A");
    expect(state.error).toBe("export failed");
    expect(state.exportedTranscript).toBeNull();

    state.error = null;
    mocks.callServerTool.mockResolvedValueOnce({ content: [] });
    await handleExportSession("ses_A");
    expect(state.error).toBe("Failed to export session transcript.");
    expect(state.exportedTranscript).toBeNull();

    state.error = null;
    mocks.callServerTool.mockRejectedValueOnce(new Error("disk full"));
    await handleExportSession("ses_A");
    expect(state.error).toBe("disk full");
    expect(state.exportedTranscript).toBeNull();
    expect(state.notice).toBeNull();
  });

  it("stores the transcript and reports the saved path", async () => {
    mocks.callServerTool.mockResolvedValueOnce(
      ok({
        title: "Release prep",
        message_count: 3,
        markdown: "# Release prep",
        saved_path: "/workspace/app/exports/ses_A.md",
      }),
    );

    await handleExportSession("ses_A", true);

    expect(state.error).toBeNull();
    expect(state.exportedTranscript).toEqual({
      session_id: "ses_A",
      title: "Release prep",
      message_count: 3,
      markdown: "# Release prep",
    });
    expect(state.notice).toContain("/workspace/app/exports/ses_A.md");
    expect(mocks.callServerTool).toHaveBeenCalledWith({
      name: "opencode_manage_session",
      arguments: { action: "export", session_id: "ses_A", save_to_file: true },
    });
  });
});
