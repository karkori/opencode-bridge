// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionStatusData, SessionSummary } from "../../ui/types";

const appMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
}));

vi.mock("../../ui/api", () => ({
  app: { sendMessage: appMocks.sendMessage, updateModelContext: appMocks.updateModelContext },
  handleDeleteSession: vi.fn(),
  handleExportSession: vi.fn().mockResolvedValue(undefined),
  handleForkSession: vi.fn(),
  handleImportContext: vi.fn(),
  handleRenameSession: vi.fn(),
  handleSetSessionArchived: vi.fn(),
  invalidateListRequests: vi.fn(),
  loadMoreSessions: vi.fn(),
  loadModels: vi.fn().mockResolvedValue(undefined),
  maybeStartSessionsListPolling: vi.fn(),
  openSessionDetail: vi.fn(),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { closeAllOverlays } from "../../ui/components/overlay";
import { renderSessionCard } from "../../ui/views/sessions-list";
import { buildChatHeader, chatHeaderSignature } from "../../ui/views/chat/header";

function makeDetail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_live_1",
    title: "Live session",
    cwd: "/workspace/app",
    status: "running",
    updated_at: new Date().toISOString(),
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: "ses_live_1",
    title: "Live session",
    status: "running",
    cwd: "/workspace/app",
    updated_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe("live phase & milestone passive UI", () => {
  afterEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
    vi.clearAllMocks();
  });

  it("chatHeaderSignature changes when live_phase changes", () => {
    const base = makeDetail({ live_phase: "planning", latest_milestone: "Reading files" });
    const changed = makeDetail({ live_phase: "executing", latest_milestone: "Reading files" });
    expect(chatHeaderSignature(changed)).not.toBe(chatHeaderSignature(base));
  });

  it("chatHeaderSignature changes when latest_milestone changes", () => {
    const base = makeDetail({ live_phase: "planning", latest_milestone: "Reading files" });
    const changed = makeDetail({ live_phase: "planning", latest_milestone: "Running tests" });
    expect(chatHeaderSignature(changed)).not.toBe(chatHeaderSignature(base));
  });

  it("chatHeaderSignature is stable when only unrelated fields change", () => {
    const base = makeDetail({ live_phase: "planning", latest_milestone: "Reading files" });
    expect(chatHeaderSignature(makeDetail({ ...base }))).toBe(chatHeaderSignature(base));
  });

  it("chat header renders passive live phase badge and milestone while running", () => {
    const header = buildChatHeader(
      makeDetail({
        status: "running",
        live_phase: "executing",
        latest_milestone: "Running npm test",
      }),
      () => {},
    );

    const bar = header.querySelector<HTMLElement>(".live-milestone-bar");
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute("role")).toBe("status");
    expect(bar?.getAttribute("aria-live")).toBe("polite");
    expect(header.querySelector(".live-phase-badge")?.textContent).toBe("executing");
    const milestone = header.querySelector<HTMLElement>(".live-milestone-text");
    expect(milestone?.textContent).toBe("Running npm test");
    expect(milestone?.title).toBe("Running npm test");
  });

  it("chat header renders partial live data (milestone only, phase only)", () => {
    const milestoneOnly = buildChatHeader(
      makeDetail({ status: "running", latest_milestone: "Editing panel.css" }),
      () => {},
    );
    expect(milestoneOnly.querySelector(".live-phase-badge")).toBeNull();
    expect(milestoneOnly.querySelector(".live-milestone-text")?.textContent).toBe(
      "Editing panel.css",
    );

    const phaseOnly = buildChatHeader(
      makeDetail({ status: "running", live_phase: "planning" }),
      () => {},
    );
    expect(phaseOnly.querySelector(".live-phase-badge")?.textContent).toBe("planning");
    expect(phaseOnly.querySelector(".live-milestone-text")).toBeNull();
  });

  it("chat header omits the live strip when idle or when fields are absent/blank", () => {
    const idle = buildChatHeader(
      makeDetail({ status: "idle", live_phase: "executing", latest_milestone: "Running tests" }),
      () => {},
    );
    expect(idle.querySelector(".live-milestone-bar")).toBeNull();

    const runningWithoutData = buildChatHeader(makeDetail({ status: "running" }), () => {});
    expect(runningWithoutData.querySelector(".live-milestone-bar")).toBeNull();

    const runningWithBlank = buildChatHeader(
      makeDetail({ status: "running", live_phase: "   ", latest_milestone: "" }),
      () => {},
    );
    expect(runningWithBlank.querySelector(".live-milestone-bar")).toBeNull();
  });

  it("session card renders a passive milestone preview while running", () => {
    const card = renderSessionCard(
      makeSession({
        status: "running",
        live_phase: "executing",
        latest_milestone: "Running npm test",
      }),
      true,
    );

    const bar = card.querySelector<HTMLElement>(".live-milestone-bar");
    expect(bar).not.toBeNull();
    expect(card.querySelector(".live-phase-badge")?.textContent).toBe("executing");
    const milestone = card.querySelector<HTMLElement>(".live-milestone-text");
    expect(milestone?.textContent).toBe("Running npm test");
    expect(milestone?.title).toBe("Running npm test");
  });

  it("session card omits the live preview when idle or when fields are absent/blank", () => {
    const idle = renderSessionCard(
      makeSession({ status: "idle", live_phase: "executing", latest_milestone: "Running tests" }),
      true,
    );
    expect(idle.querySelector(".live-milestone-bar")).toBeNull();

    const runningWithoutData = renderSessionCard(makeSession({ status: "running" }), true);
    expect(runningWithoutData.querySelector(".live-milestone-bar")).toBeNull();

    const runningWithBlank = renderSessionCard(
      makeSession({ status: "running", live_phase: " ", latest_milestone: "  " }),
      true,
    );
    expect(runningWithBlank.querySelector(".live-milestone-bar")).toBeNull();
  });

  it("renders live phase and milestone literally via textContent (no HTML injection)", () => {
    const payload = "<img src=x onerror=alert(1)>";

    const header = buildChatHeader(
      makeDetail({ status: "running", live_phase: payload, latest_milestone: payload }),
      () => {},
    );
    const headerBadge = header.querySelector(".live-phase-badge");
    const headerMilestone = header.querySelector(".live-milestone-text");
    expect(header.querySelector("img")).toBeNull();
    expect(headerBadge?.textContent).toBe(payload);
    expect(headerBadge?.children.length).toBe(0);
    expect(headerMilestone?.textContent).toBe(payload);
    expect(headerMilestone?.children.length).toBe(0);

    const card = renderSessionCard(
      makeSession({ status: "running", live_phase: payload, latest_milestone: payload }),
      true,
    );
    const cardBadge = card.querySelector(".live-phase-badge");
    const cardMilestone = card.querySelector(".live-milestone-text");
    expect(card.querySelector("img")).toBeNull();
    expect(cardBadge?.textContent).toBe(payload);
    expect(cardBadge?.children.length).toBe(0);
    expect(cardMilestone?.textContent).toBe(payload);
    expect(cardMilestone?.children.length).toBe(0);
  });

  it("never calls app.sendMessage when rendering live milestones", () => {
    buildChatHeader(
      makeDetail({
        status: "running",
        live_phase: "executing",
        latest_milestone: "Running npm test",
      }),
      () => {},
    );
    renderSessionCard(
      makeSession({
        status: "running",
        live_phase: "executing",
        latest_milestone: "Running npm test",
      }),
      true,
    );
    expect(appMocks.sendMessage).not.toHaveBeenCalled();
  });
});
