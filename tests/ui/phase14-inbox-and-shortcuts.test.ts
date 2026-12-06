// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";

const appMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
}));

vi.mock("../../ui/api", () => ({
  app: { sendMessage: appMocks.sendMessage, updateModelContext: appMocks.updateModelContext },
  fetchWorkspaceCommands: vi.fn().mockResolvedValue([]),
  fetchWorkspaceSkills: vi.fn().mockResolvedValue([]),
  findWorkspaceFiles: vi.fn().mockResolvedValue([]),
  handleAbortSession: vi.fn(),
  handleCancelJob: vi.fn(),
  handleCreateSession: vi.fn(),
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
  loadMoreSessions: vi.fn(),
  loadModels: vi.fn().mockResolvedValue(undefined),
  loadTimeline: vi.fn().mockResolvedValue(undefined),
  markSessionViewed: vi.fn().mockResolvedValue(undefined),
  maybeStartSessionsListPolling: vi.fn(),
  openSessionDetail: vi.fn(),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  runSessionSlashCommand: vi.fn(),
  saveBridgeDefaults: vi.fn().mockResolvedValue(undefined),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { closeAllOverlays } from "../../ui/components/overlay";
import type { SessionStatusData } from "../../ui/types";
import { buildChatHeader } from "../../ui/views/chat/header";
import { jumpChatTurn } from "../../ui/views/chat/index";

function detail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_phase14i",
    title: "Phase 14 inbox",
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-06T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function turnContainer(classes: readonly string[]): HTMLElement {
  const container = document.createElement("div");
  classes.forEach((className, index) => {
    const node = document.createElement("div");
    node.className = className;
    node.textContent = `Turn ${index + 1}`;
    container.append(node);
  });
  document.body.append(container);
  return container;
}

afterEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("Phase 14 chat header inbox/forms pills", () => {
  it("renders Queue and Forms pills in the metadata row when counts are present", () => {
    const header = buildChatHeader(
      detail({ queued_inbox_count: 2, pending_forms_count: 1 }),
      () => undefined,
    );
    document.body.append(header);

    const metaRow = header.querySelector(".chat-header-meta");
    const queue = header.querySelector<HTMLElement>(".chat-inbox-pill");
    const forms = header.querySelector<HTMLElement>(".chat-forms-pill");

    expect(metaRow).not.toBeNull();
    expect(queue).not.toBeNull();
    expect(queue?.textContent).toBe("Queue: 2");
    expect(queue?.className).toContain("pill-info");
    expect(queue?.getAttribute("aria-label")).toContain("2 queued");
    expect(metaRow?.contains(queue)).toBe(true);

    expect(forms).not.toBeNull();
    expect(forms?.textContent).toBe("Forms: 1");
    expect(forms?.className).toContain("pill-warn");
    expect(forms?.getAttribute("aria-label")).toContain("1 pending form");
    expect(metaRow?.contains(forms)).toBe(true);
  });

  it("omits the pills when counts are zero or missing", () => {
    const zero = buildChatHeader(
      detail({ queued_inbox_count: 0, pending_forms_count: 0 }),
      () => undefined,
    );
    expect(zero.querySelector(".chat-inbox-pill")).toBeNull();
    expect(zero.querySelector(".chat-forms-pill")).toBeNull();

    const missing = buildChatHeader(detail(), () => undefined);
    expect(missing.querySelector(".chat-inbox-pill")).toBeNull();
    expect(missing.querySelector(".chat-forms-pill")).toBeNull();
  });
});

describe("Phase 14 Alt+Arrow turn navigation", () => {
  it("walks next/prev across user bubbles and turn blocks", () => {
    const container = turnContainer(["msg-user-wrap", "turn-block", "msg-user-wrap", "turn-block"]);
    const turns = [...container.children] as HTMLElement[];
    const first = turns[0];
    const second = turns[1];
    if (!first || !second) throw new Error("expected four turn nodes");

    const scrollIntoView = vi.fn();
    Object.defineProperty(first, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    });

    expect(jumpChatTurn(container, "next")).toBe(first);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(first.classList.contains("is-jump-target")).toBe(true);
    expect(first.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(first);

    expect(jumpChatTurn(container, "next")).toBe(second);
    expect(first.classList.contains("is-jump-target")).toBe(false);
    expect(second.classList.contains("is-jump-target")).toBe(true);

    expect(jumpChatTurn(container, "prev")).toBe(first);
    expect(first.classList.contains("is-jump-target")).toBe(true);
    expect(second.classList.contains("is-jump-target")).toBe(false);

    // Clamps at the first turn instead of wrapping around.
    expect(jumpChatTurn(container, "prev")).toBe(first);
  });

  it("starts at the last turn for prev and ignores nested duplicate matches", () => {
    const container = document.createElement("div");
    const outer = document.createElement("div");
    outer.className = "turn";
    const nested = document.createElement("div");
    nested.className = "turn-block";
    outer.append(nested);
    const user = document.createElement("div");
    user.className = "msg-user-wrap";
    container.append(outer, user);
    document.body.append(container);

    expect(jumpChatTurn(container, "prev")).toBe(user);
    expect(jumpChatTurn(container, "prev")).toBe(outer);
    expect(nested.classList.contains("is-jump-target")).toBe(false);
  });

  it("returns null when the timeline has no turn blocks", () => {
    const container = document.createElement("div");
    document.body.append(container);
    expect(jumpChatTurn(container, "next")).toBeNull();
    expect(jumpChatTurn(container, "prev")).toBeNull();
  });
});
