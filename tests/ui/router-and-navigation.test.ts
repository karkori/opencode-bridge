// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionStatusData, SessionsData } from "../../ui/types";

vi.mock("../../ui/api", () => ({
  app: {
    updateModelContext: vi.fn().mockResolvedValue(undefined),
    openLink: vi.fn().mockResolvedValue({ isError: false }),
    sendMessage: vi.fn(),
  },
  handleAbortSession: vi.fn(),
  handleCancelJob: vi.fn(),
  handleCreateSession: vi.fn(),
  handleDeleteSession: vi.fn(),
  handleExportSession: vi.fn(),
  handleForkSession: vi.fn(),
  handleImportContext: vi.fn(),
  handleReconnectDaemon: vi.fn(),
  handleRenameSession: vi.fn(),
  handleReplyPermission: vi.fn(),
  handleRetryWithModel: vi.fn(),
  handleRevertSession: vi.fn(),
  handleSendPrompt: vi.fn(),
  handleSetSessionArchived: vi.fn(),
  loadModels: vi.fn().mockResolvedValue(undefined),
  loadTimeline: vi.fn().mockResolvedValue(undefined),
  markSessionViewed: vi.fn().mockResolvedValue(undefined),
  openSessionDetail: vi.fn().mockResolvedValue(undefined),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  saveBridgeDefaults: vi.fn(),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { openSessionDetail, refreshSessions, startSessionPolling } from "../../ui/api";
import { closeAllOverlays } from "../../ui/components/overlay";
import { buildTopbar } from "../../ui/components/topbar";
import { handleToolResult } from "../../ui/panel-handlers";
import { goHome, navigateBack, navigateTo } from "../../ui/router";
import { getPromptDraft, setPromptDraft, state } from "../../ui/state";
import { renderSessionDetail } from "../../ui/views/chat";
import { renderSettingsView } from "../../ui/views/settings-view";

function detail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_nav_alpha",
    title: "Alpha session",
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-05T10:00:00Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function sessionSummary(sessionId: string, title: string) {
  return {
    session_id: sessionId,
    title,
    status: "idle" as const,
    cwd: "/workspace/app",
    created_at: "2026-12-05T09:00:00Z",
    updated_at: "2026-12-05T10:00:00Z",
  };
}

beforeEach(() => {
  closeAllOverlays();
  goHome();
  state.modelsData = null;
  state.bridgeDefaults = {};
  state.error = null;
  state.loading = false;
  state.sessions = [];
  state.promptDrafts = {};
  state.handoffFocusDrafts = {};
  state.optimisticPrompts = {};
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.mocked(openSessionDetail).mockResolvedValue(undefined);
  vi.mocked(refreshSessions).mockResolvedValue(undefined);
});

describe("ui/router navigation", () => {
  it("renders Settings header while models load and Back returns to the originating chat with its draft", () => {
    state.route = "chat";
    state.selectedSessionId = "ses_nav_alpha";
    state.sessionDetail = detail();
    setPromptDraft("ses_nav_alpha", "unfinished draft");

    navigateTo("settings");
    expect(state.route).toBe("settings");

    const root = document.createElement("div");
    document.body.append(root);
    renderSettingsView(root);

    expect(root.textContent).toContain("Settings & Defaults");
    expect(root.textContent).toContain("Loading settings…");
    const backBtn = root.querySelector<HTMLButtonElement>("button.view-header-back");
    expect(backBtn).not.toBeNull();
    expect(backBtn?.getAttribute("aria-label")).toBe("Back to Alpha session");

    backBtn!.click();

    expect(state.route).toBe("chat");
    expect(state.selectedSessionId).toBe("ses_nav_alpha");
    expect(getPromptDraft("ses_nav_alpha")).toBe("unfinished draft");
    expect(openSessionDetail).toHaveBeenCalledWith("ses_nav_alpha");
  });

  it("returns to the sessions list when Settings was opened from the list", () => {
    navigateTo("settings");
    const root = document.createElement("div");
    document.body.append(root);
    renderSettingsView(root);

    const backBtn = root.querySelector<HTMLButtonElement>("button.view-header-back");
    expect(backBtn?.getAttribute("aria-label")).toBe("Back to sessions");
    backBtn!.click();

    expect(state.route).toBe("list");
    expect(state.selectedSessionId).toBeNull();
    expect(refreshSessions).toHaveBeenCalled();
  });

  it("restarts polling when returning to a running chat session", () => {
    // openSessionDetail is the production path that restarts polling for a
    // running session; simulate that contract while keeping the API mocked.
    vi.mocked(openSessionDetail).mockImplementation((sessionId: string) => {
      startSessionPolling(sessionId);
      return Promise.resolve();
    });

    state.route = "chat";
    state.selectedSessionId = "ses_nav_alpha";
    state.sessionDetail = detail({ status: "running" });
    navigateTo("new");
    expect(state.route).toBe("new");

    navigateBack();

    expect(state.route).toBe("chat");
    expect(state.selectedSessionId).toBe("ses_nav_alpha");
    expect(openSessionDetail).toHaveBeenCalledWith("ses_nav_alpha");
    expect(startSessionPolling).toHaveBeenCalledWith("ses_nav_alpha");
  });

  it("falls back to the sessions list when there is no history", () => {
    state.route = "settings";
    navigateBack();
    expect(state.route).toBe("list");
    expect(refreshSessions).toHaveBeenCalled();
  });
});

describe("ui/components/topbar navigation", () => {
  it("uses a real brand button that returns to the sessions list from every view", () => {
    const views: Array<() => void> = [
      () => {
        state.route = "chat";
        state.selectedSessionId = "ses_nav_alpha";
      },
      () => {
        state.route = "settings";
      },
      () => {
        state.route = "new";
      },
    ];

    for (const setView of views) {
      setView();
      const topbar = buildTopbar();
      const brand = topbar.querySelector<HTMLButtonElement>("button.brand.brand-btn");
      expect(brand).not.toBeNull();
      expect(brand?.type).toBe("button");
      expect(brand?.getAttribute("aria-label")).toBe("OpenCode — Back to sessions");
      expect(brand?.title).toBe("Sessions home");

      brand!.click();
      expect(state.route).toBe("list");
      expect(state.selectedSessionId).toBeNull();
    }

    expect(refreshSessions).toHaveBeenCalled();
  });

  it("marks the Settings button as the active page instead of toggling back", () => {
    state.route = "settings";
    const topbar = buildTopbar();
    const settingsBtn = topbar.querySelector<HTMLButtonElement>('button[aria-label="Settings"]');
    expect(settingsBtn?.getAttribute("aria-current")).toBe("page");

    settingsBtn!.click();
    expect(state.route).toBe("settings");
  });
});

describe("ui/views/chat fallback header", () => {
  it("shows Back + Retry on load failure so the user is never trapped", () => {
    state.route = "chat";
    state.selectedSessionId = "ses_nav_missing";
    state.sessionDetail = null;
    state.error = "Failed to load session";

    const root = document.createElement("div");
    document.body.append(root);
    renderSessionDetail(root);

    expect(root.textContent).toContain("Session unavailable");
    expect(root.textContent).toContain("Failed to load session");
    expect(root.querySelector("button.view-header-back")).not.toBeNull();

    const retry = [...root.querySelectorAll("button")].find((b) => b.textContent === "Retry");
    expect(retry).toBeDefined();
    retry!.click();
    expect(openSessionDetail).toHaveBeenCalledWith("ses_nav_missing");
  });

  it("renders a Back control while the session is still loading", () => {
    state.route = "chat";
    state.selectedSessionId = "ses_nav_loading";
    state.sessionDetail = null;
    state.error = null;

    const root = document.createElement("div");
    document.body.append(root);
    renderSessionDetail(root);

    expect(root.textContent).toContain("Loading session…");
    expect(root.querySelector("button.view-header-back")).not.toBeNull();
    expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(false);
  });
});

describe("ui/panel-handlers tool results", () => {
  it("does not wipe sessions for unrelated tool payloads", () => {
    const sessions = [sessionSummary("ses_keep", "Keep me")];
    state.sessions = [...sessions];

    handleToolResult({
      structuredContent: { models: [], providers: [] },
    });

    expect(state.sessions).toEqual(sessions);
    expect(state.loading).toBe(false);
  });

  it("applies a genuine sessions payload", () => {
    const payload: SessionsData = {
      active_count: 1,
      sessions: [sessionSummary("ses_new", "New session")],
    };

    handleToolResult({ structuredContent: payload });

    expect(state.sessions.map((s) => s.session_id)).toEqual(["ses_new"]);
    expect(state.activeCount).toBe(1);
  });
});

describe("per-session draft isolation", () => {
  it("never leaks a draft from session A into session B", () => {
    state.route = "chat";
    state.selectedSessionId = "ses_a";
    setPromptDraft("ses_a", "draft only for A");

    state.selectedSessionId = "ses_b";
    expect(getPromptDraft("ses_b")).toBe("");

    setPromptDraft("ses_b", "draft only for B");
    expect(getPromptDraft("ses_a")).toBe("draft only for A");
    expect(getPromptDraft("ses_b")).toBe("draft only for B");
  });
});
