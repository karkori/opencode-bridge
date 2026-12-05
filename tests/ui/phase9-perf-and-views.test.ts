// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsData, SessionStatusData, SessionSummary, TimelineItem } from "../../ui/types";

const mocks = vi.hoisted(() => ({
  callServerTool: vi.fn(),
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
  openLink: vi.fn().mockResolvedValue({ isError: false }),
}));

const apiMocks = vi.hoisted(() => ({
  loadModels: vi.fn(),
  openSessionDetail: vi.fn(),
}));

vi.mock("@modelcontextprotocol/ext-apps", () => {
  class FakeApp {
    callServerTool = mocks.callServerTool;
    sendMessage = mocks.sendMessage;
    updateModelContext = mocks.updateModelContext;
    openLink = mocks.openLink;
  }
  return {
    App: FakeApp,
    applyDocumentTheme: vi.fn(),
    applyHostFonts: vi.fn(),
    applyHostStyleVariables: vi.fn(),
  };
});

vi.mock("../../ui/api", () => ({
  app: {
    callServerTool: mocks.callServerTool,
    sendMessage: mocks.sendMessage,
    updateModelContext: mocks.updateModelContext,
    openLink: mocks.openLink,
  },
  handleAbortSession: vi.fn(),
  handleCancelJob: vi.fn(),
  handleCreateSession: vi.fn().mockResolvedValue(undefined),
  handleDeleteSession: vi.fn(),
  handleExportSession: vi.fn().mockResolvedValue(undefined),
  handleForkSession: vi.fn(),
  handleImportContext: vi.fn(),
  handleReconnectDaemon: vi.fn(),
  handleRenameSession: vi.fn(),
  handleReplyPermission: vi.fn(),
  handleRetryWithModel: vi.fn(),
  handleRevertSession: vi.fn(),
  handleSendPrompt: vi.fn(),
  handleSetSessionArchived: vi.fn(),
  invalidateListRequests: vi.fn(),
  loadMoreSessions: vi.fn().mockResolvedValue(undefined),
  loadModels: apiMocks.loadModels,
  markSessionViewed: vi.fn().mockResolvedValue(undefined),
  maybeStartSessionsListPolling: vi.fn(),
  openSessionDetail: apiMocks.openSessionDetail,
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  saveBridgeDefaults: vi.fn(),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { loadModels, openSessionDetail } from "../../ui/api";
import {
  maybeStartSessionsListPolling,
  startSessionPolling,
  stopSessionPolling,
  stopSessionsListPolling,
} from "../../ui/api/client";
import { saveBridgeDefaults } from "../../ui/api/models";
import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import { emptySelection, getOpenDiffFiles, state } from "../../ui/state";
import { renderSessionDetail, patchSessionDetail } from "../../ui/views/chat";
import { renderNewSessionView } from "../../ui/views/new-session";
import { renderSessionCard } from "../../ui/views/sessions-list";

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

function statusDetail(
  sessionId: string,
  overrides: Partial<SessionStatusData> = {},
): SessionStatusData {
  return {
    session_id: sessionId,
    title: `Session ${sessionId}`,
    cwd: "/workspace/app",
    status: "running",
    updated_at: "2026-12-05T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function userItem(id: string, text: string): TimelineItem {
  return {
    kind: "user",
    id,
    created_at: "2026-12-05T10:00:00.000Z",
    text,
    truncated: false,
  };
}

function assistantItem(id: string, text: string): TimelineItem {
  return {
    kind: "assistant",
    id,
    created_at: "2026-12-05T10:00:01.000Z",
    completed_at: "2026-12-05T10:00:02.000Z",
    in_progress: false,
    reasoning: [],
    tools: [],
    text,
    text_truncated: false,
  };
}

function sessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: "ses_keyboard",
    title: "Keyboard session",
    status: "idle",
    cwd: "/workspace/app",
    updated_at: "2026-12-05T10:00:00.000Z",
    created_at: "2026-12-05T09:00:00.000Z",
    ...overrides,
  };
}

const sampleModels: ModelsData = {
  cwd: "/workspace/app",
  filtered_out_count: 0,
  providers: [{ id: "opencode-go", name: "OpenCode Go", activation: "enabled" }],
  models: [
    {
      model: "opencode-go/deepseek-v4.1-flash",
      provider: "opencode-go",
      name: "DeepSeek Flash",
      status: "active",
      variants: [],
      context_limit: 128_000,
      output_limit: 16_384,
    },
  ],
  agents: [{ id: "build", name: "build", mode: "primary" }],
};

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

function callsNamed(name: string): ToolRequest[] {
  return mocks.callServerTool.mock.calls
    .map((call) => call[0] as ToolRequest)
    .filter((request) => request.name === name);
}

let hiddenOverrideActive = false;
let hiddenValue = false;

function setDocumentHidden(hidden: boolean): void {
  hiddenValue = hidden;
  if (!hiddenOverrideActive) {
    hiddenOverrideActive = true;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hiddenValue,
    });
  }
}

function resetDocumentHidden(): void {
  if (hiddenOverrideActive) {
    hiddenOverrideActive = false;
    Reflect.deleteProperty(document, "hidden");
  }
  hiddenValue = false;
}

function emitVisibilityChange(): void {
  document.dispatchEvent(new Event("visibilitychange"));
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
  state.statusFilter = "all";
  state.groupByWorkspace = false;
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
  state.modelsData = sampleModels;
  state.bridgeDefaults = {};
  state.defaultsDraft = { ...emptySelection(), permissionMode: "safe" };
  state.savingDefaults = false;
  state.providerFilter = "";
  state.modelSearch = "";
  state.collapsedWorkspaces = new Set<string>();
  state.newWorkspaceMode = "recent";
  state.newCwd = "";
  state.newTitle = "";
  state.newPrompt = "";
  state.newSel = emptySelection();
  state.newPermissionMode = "safe";
  state.newSelFromCard = false;
  state.importingContext = false;
  state.canMessageHost = false;
  state.canUpdateContext = false;
}

beforeEach(() => {
  mocks.callServerTool.mockReset();
  mocks.sendMessage.mockReset();
  mocks.updateModelContext.mockReset();
  apiMocks.loadModels.mockReset();
  apiMocks.loadModels.mockResolvedValue(undefined);
  apiMocks.openSessionDetail.mockReset();
  apiMocks.openSessionDetail.mockResolvedValue(undefined);
  resetState();
  resetDocumentHidden();
  closeAllOverlays();
  document.body.replaceChildren();
});

afterEach(() => {
  stopSessionPolling();
  stopSessionsListPolling();
  resetDocumentHidden();
  closeAllOverlays();
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("Phase 9.2 smart polling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("pauses session polling while document.hidden and resumes on visibilitychange", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_pause";
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_session_status") {
        return Promise.resolve(ok(statusDetail("ses_pause")));
      }
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(ok({ session_id: "ses_pause", items: [], has_more: false }));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      return Promise.resolve(ok({}));
    });

    setDocumentHidden(true);
    startSessionPolling("ses_pause");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callsNamed("opencode_session_status")).toHaveLength(0);

    setDocumentHidden(false);
    emitVisibilityChange();
    await flushPromises();
    expect(callsNamed("opencode_session_status")).toHaveLength(1);

    // Hide again: the next scheduled tick must not fire in the background.
    setDocumentHidden(true);
    emitVisibilityChange();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callsNamed("opencode_session_status")).toHaveLength(1);

    setDocumentHidden(false);
    emitVisibilityChange();
    await flushPromises();
    expect(callsNamed("opencode_session_status")).toHaveLength(2);
  });

  it("backs off exponentially after consecutive poll errors and resets on success", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_backoff";
    let attempts = 0;
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_session_status") {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error("transport down"));
        if (attempts === 2) return Promise.resolve(toolError("temporary failure"));
        return Promise.resolve(ok(statusDetail("ses_backoff")));
      }
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(ok({ session_id: "ses_backoff", items: [], has_more: false }));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      return Promise.resolve(ok({}));
    });

    startSessionPolling("ses_backoff");
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();
    expect(attempts).toBe(1);

    // First failure doubles the 2.5s base delay to 5s.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(attempts).toBe(2);

    // Second failure doubles again to 10s.
    await vi.advanceTimersByTimeAsync(9_999);
    expect(attempts).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(attempts).toBe(3);

    // Success restores the base interval immediately.
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();
    expect(attempts).toBe(4);
  });

  it("uses a lightweight status probe and skips the diff/timeline refresh when nothing changed", async () => {
    state.route = "chat";
    state.selectedSessionId = "ses_dedupe";
    state.sessionDetail = statusDetail("ses_dedupe", { status: "running" });

    let current = statusDetail("ses_dedupe", { status: "running" });
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_session_status") {
        return Promise.resolve(ok(current));
      }
      if (request.name === "opencode_session_timeline") {
        return Promise.resolve(ok({ session_id: "ses_dedupe", items: [], has_more: false }));
      }
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(ok({ sessions: [], active_count: 0 }));
      }
      return Promise.resolve(ok({}));
    });

    startSessionPolling("ses_dedupe");
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();

    expect(callsNamed("opencode_session_status")[0]?.arguments).toEqual({
      session_id: "ses_dedupe",
      messages_limit: 1,
      include_diff: false,
    });
    expect(callsNamed("opencode_session_timeline")).toHaveLength(0);

    // Unchanged status keeps using the lightweight probe.
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();
    expect(callsNamed("opencode_session_timeline")).toHaveLength(0);

    // A real change triggers the heavy detail + timeline refresh.
    current = statusDetail("ses_dedupe", {
      status: "idle",
      updated_at: "2026-12-05T10:05:00.000Z",
    });
    await vi.advanceTimersByTimeAsync(2_500);
    await flushPromises();

    const statusCalls = callsNamed("opencode_session_status");
    expect(statusCalls.some((call) => call.arguments?.["include_diff"] === true)).toBe(true);
    expect(callsNamed("opencode_session_timeline")).toHaveLength(1);
  });

  it("applies the same visibility pause to sessions-list polling", async () => {
    state.route = "list";
    state.activeCount = 1;
    mocks.callServerTool.mockImplementation((request: ToolRequest) => {
      if (request.name === "opencode_list_sessions") {
        return Promise.resolve(
          ok({ sessions: [sessionSummary({ status: "running" })], active_count: 1 }),
        );
      }
      return Promise.resolve(ok({}));
    });

    setDocumentHidden(true);
    maybeStartSessionsListPolling();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(callsNamed("opencode_list_sessions")).toHaveLength(0);

    setDocumentHidden(false);
    emitVisibilityChange();
    await flushPromises();
    expect(callsNamed("opencode_list_sessions")).toHaveLength(1);
  });
});

describe("Phase 9.2 serialized bridge default saves", () => {
  it("queues rapid saveBridgeDefaults calls so responses cannot land out of order", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    mocks.callServerTool
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const firstSave = saveBridgeDefaults({ default_model: "opencode-go/model-a" });
    const secondSave = saveBridgeDefaults({ default_model: "opencode-go/model-b" });

    // The queue starts the first request on the next microtask; the second
    // save must wait instead of racing it.
    await flushPromises();
    expect(mocks.callServerTool).toHaveBeenCalledTimes(1);
    expect(state.savingDefaults).toBe(true);

    first.resolve(ok({ default_model: "opencode-go/model-a" }));
    await flushPromises();

    expect(mocks.callServerTool).toHaveBeenCalledTimes(2);
    expect(callsNamed("opencode_set_defaults")[1]?.arguments).toEqual({
      default_model: "opencode-go/model-b",
    });

    second.resolve(ok({ default_model: "opencode-go/model-b" }));
    await Promise.all([firstSave, secondSave]);

    expect(state.bridgeDefaults.default_model).toBe("opencode-go/model-b");
    expect(state.savingDefaults).toBe(false);
  });
});

describe("Phase 9.2 session card keyboard accessibility", () => {
  it("exposes role=button, tabindex=0, and activates on Enter", () => {
    const card = renderSessionCard(sessionSummary(), true);
    document.body.append(card);

    expect(card.getAttribute("role")).toBe("button");
    expect(card.tabIndex).toBe(0);
    expect(card.getAttribute("aria-label")).toBe("Open session Keyboard session");

    card.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    expect(openSessionDetail).toHaveBeenCalledTimes(1);
    expect(openSessionDetail).toHaveBeenCalledWith("ses_keyboard");
  });

  it("activates on Space without leaking the event to the page", () => {
    const card = renderSessionCard(sessionSummary({ session_id: "ses_space" }), true);
    document.body.append(card);

    const notCancelled = card.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
    );

    expect(notCancelled).toBe(false);
    expect(openSessionDetail).toHaveBeenCalledWith("ses_space");
  });

  it("does not double-open when the inner overflow button is activated", () => {
    const card = renderSessionCard(sessionSummary({ session_id: "ses_inner" }), true);
    document.body.append(card);
    const menuBtn = card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(menuBtn).not.toBeNull();

    menuBtn!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    expect(openSessionDetail).not.toHaveBeenCalled();
  });
});

describe("Phase 9.2 composer selective patching", () => {
  function detailWithChanges(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
    return statusDetail("ses_composer_perf", {
      status: "idle",
      pending_permissions: [{ id: "perm_1", action: "shell", resources: ["npm test"] }],
      diff: {
        files_changed: 1,
        total_additions: 2,
        total_deletions: 1,
        truncated: false,
        files: [
          {
            file: "src/app.ts",
            status: "modified",
            additions: 2,
            deletions: 1,
            patch: "@@ -1,1 +1,2 @@\n-old\n+new",
          },
        ],
      },
      ...overrides,
    });
  }

  it("keeps unchanged permissions and diffs (including open details) across a poll patch", () => {
    state.selectedSessionId = "ses_composer_perf";
    state.modelsData = sampleModels;
    state.sessionDetail = detailWithChanges();
    state.timeline = {
      session_id: "ses_composer_perf",
      items: [userItem("m1", "hello"), assistantItem("m2", "hi")],
      has_more: false,
      loading_older: false,
    };

    const root = document.createElement("div");
    document.body.append(root);
    renderSessionDetail(root);

    const permsNode = root.querySelector(".composer-perms");
    const changesNode = root.querySelector(".chat-composer details.step");
    expect(permsNode).not.toBeNull();
    expect(changesNode).not.toBeNull();

    const fileDetails = root.querySelector<HTMLDetailsElement>(
      ".chat-composer details.step details",
    );
    expect(fileDetails).not.toBeNull();
    fileDetails!.open = true;
    fileDetails!.dispatchEvent(new Event("toggle"));
    expect(getOpenDiffFiles("ses_composer_perf").has("src/app.ts")).toBe(true);

    state.sessionDetail = detailWithChanges({ status: "running", cost_usd: 0.12 });
    expect(patchSessionDetail()).toBe(true);

    expect(root.querySelector(".composer-perms")).toBe(permsNode);
    expect(root.querySelector(".chat-composer details.step")).toBe(changesNode);
    expect(root.querySelector<HTMLDetailsElement>(".chat-composer details.step details")).toBe(
      fileDetails,
    );
    expect(fileDetails!.open).toBe(true);

    // A real diff change rebuilds the section but preserves the open file.
    state.sessionDetail = statusDetail("ses_composer_perf", {
      status: "running",
      pending_permissions: [],
      diff: {
        files_changed: 1,
        total_additions: 3,
        total_deletions: 1,
        truncated: false,
        files: [
          {
            file: "src/app.ts",
            status: "modified",
            additions: 3,
            deletions: 1,
            patch: "@@ -1,1 +1,3 @@\n-old\n+new\n+extra",
          },
        ],
      },
    });
    expect(patchSessionDetail()).toBe(true);

    const rebuiltChanges = root.querySelector(".chat-composer details.step");
    expect(rebuiltChanges).not.toBe(changesNode);
    const rebuiltFileDetails = root.querySelector<HTMLDetailsElement>(
      ".chat-composer details.step details",
    );
    expect(rebuiltFileDetails?.open).toBe(true);
  });
});

describe("Phase 9.2 timeline log region and growth detection", () => {
  function mountTimeline(sessionId: string): {
    root: HTMLElement;
    scroller: HTMLElement;
    jumpBtn: HTMLButtonElement;
  } {
    state.selectedSessionId = sessionId;
    state.sessionDetail = statusDetail(sessionId, { status: "running" });
    state.timeline = {
      session_id: sessionId,
      items: [userItem("m1", "first"), assistantItem("m2", "reply")],
      has_more: false,
      loading_older: false,
    };
    const root = document.createElement("div");
    document.body.append(root);
    renderSessionDetail(root);
    const scroller = root.querySelector<HTMLElement>(".chat-timeline");
    expect(scroller).not.toBeNull();
    const jumpBtn = root.querySelector<HTMLButtonElement>(".chat-jump-btn");
    expect(jumpBtn).not.toBeNull();
    return { root, scroller: scroller!, jumpBtn: jumpBtn! };
  }

  function setScrollMetrics(
    scroller: HTMLElement,
    scrollHeight: number,
    clientHeight: number,
    scrollTop: number,
  ): void {
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      value: scrollHeight,
    });
    Object.defineProperty(scroller, "clientHeight", {
      configurable: true,
      value: clientHeight,
    });
    scroller.scrollTop = scrollTop;
  }

  it("marks the timeline as a polite live log", () => {
    const { root } = mountTimeline("ses_timeline_log");
    const list = root.querySelector(".timeline-items");
    expect(list?.getAttribute("role")).toBe("log");
    expect(list?.getAttribute("aria-live")).toBe("polite");
    expect(list?.getAttribute("aria-relevant")).toBe("additions text");
  });

  it("shows the New messages badge on append but never on historical prepend", () => {
    const { root, scroller, jumpBtn } = mountTimeline("ses_timeline_growth");

    setScrollMetrics(scroller, 1_000, 200, 0);
    state.timeline!.items.push(assistantItem("m3", "newest reply"));
    expect(patchSessionDetail()).toBe(true);
    expect(jumpBtn.hidden).toBe(false);

    // Back at the top, loading older messages must not fake an append badge.
    jumpBtn.hidden = true;
    scroller.scrollTop = 0;
    state.timeline!.items.unshift(userItem("m0", "ancient question"));
    expect(patchSessionDetail()).toBe(true);
    expect(jumpBtn.hidden).toBe(true);
    expect(root.querySelector(".timeline-items")?.textContent).toContain("ancient question");

    // A genuine tail append still surfaces the badge.
    state.timeline!.items.push(assistantItem("m4", "another reply"));
    expect(patchSessionDetail()).toBe(true);
    expect(jumpBtn.hidden).toBe(false);
  });
});

describe("Phase 9.2 new-session workspace model reload", () => {
  it("reloads models for the selected workspace and for a custom path", () => {
    state.modelsData = sampleModels;
    state.knownWorkspaces = ["/ws/alpha", "/ws/beta"];
    state.newCwd = "/ws/alpha";

    const root = document.createElement("div");
    document.body.append(root);
    renderNewSessionView(root);

    const chip = [...root.querySelectorAll<HTMLButtonElement>("button.chip")].find((button) =>
      button.textContent?.includes("alpha"),
    );
    expect(chip).toBeDefined();
    chip!.click();

    const betaItem = [...getOverlayRoot().querySelectorAll<HTMLButtonElement>(".menu-item")].find(
      (button) => button.textContent?.includes("/ws/beta"),
    );
    expect(betaItem).toBeDefined();
    betaItem!.click();

    expect(state.newCwd).toBe("/ws/beta");
    expect(loadModels).toHaveBeenCalledWith("/ws/beta");

    apiMocks.loadModels.mockClear();
    chip!.click();
    const customInput = getOverlayRoot().querySelector<HTMLInputElement>(".picker-footer input");
    expect(customInput).not.toBeNull();
    customInput!.value = "/ws/custom";
    const usePath = [...getOverlayRoot().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === "Use path",
    );
    expect(usePath).toBeDefined();
    usePath!.click();

    expect(state.newCwd).toBe("/ws/custom");
    expect(loadModels).toHaveBeenCalledWith("/ws/custom");
  });
});
