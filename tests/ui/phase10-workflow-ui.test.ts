// @vitest-environment happy-dom
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ModelsData,
  SessionStatusData,
  SessionSummary,
  TimelineItem,
  TimelineState,
} from "../../ui/types";

const apiMocks = vi.hoisted(() => ({
  callServerTool: vi.fn(),
  sendMessage: vi.fn(),
  updateModelContext: vi.fn(),
  openLink: vi.fn().mockResolvedValue({ isError: false }),
  handleSendPrompt: vi.fn(),
  handleRetryWithModel: vi.fn(),
  markSessionViewed: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@modelcontextprotocol/ext-apps", () => {
  class FakeApp {
    callServerTool = apiMocks.callServerTool;
    sendMessage = apiMocks.sendMessage;
    updateModelContext = apiMocks.updateModelContext;
    openLink = apiMocks.openLink;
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
    callServerTool: apiMocks.callServerTool,
    sendMessage: apiMocks.sendMessage,
    updateModelContext: apiMocks.updateModelContext,
    openLink: apiMocks.openLink,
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
  handleRetryWithModel: apiMocks.handleRetryWithModel,
  handleRevertSession: vi.fn(),
  handleSendPrompt: apiMocks.handleSendPrompt,
  handleSetSessionArchived: vi.fn(),
  invalidateListRequests: vi.fn(),
  loadMoreSessions: vi.fn().mockResolvedValue(undefined),
  loadModels: vi.fn().mockResolvedValue(undefined),
  loadTimeline: vi.fn().mockResolvedValue(undefined),
  markSessionViewed: apiMocks.markSessionViewed,
  maybeStartSessionsListPolling: vi.fn(),
  openSessionDetail: vi.fn().mockResolvedValue(undefined),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  saveBridgeDefaults: vi.fn(),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import {
  attachComposerAutocomplete,
  type ComposerAutocompleteHandle,
} from "../../ui/components/slash-autocomplete";
import { state } from "../../ui/state";
import { renderSessionDetail } from "../../ui/views/chat";
import { buildChatHeader } from "../../ui/views/chat/header";
import { renderSessionCard } from "../../ui/views/sessions-list";

const SESSION = "ses_ui_phase10";
const MODEL = "opencode-go/deepseek-v4.1-flash";

function detail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: SESSION,
    title: "Phase 10 UI",
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-06T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

function userItem(id: string, text: string): TimelineItem {
  return {
    kind: "user",
    id,
    created_at: "2026-12-06T10:00:00.000Z",
    text,
    truncated: false,
  };
}

function assistantItem(
  id: string,
  text: string,
  overrides: Partial<Extract<TimelineItem, { kind: "assistant" }>> = {},
): Extract<TimelineItem, { kind: "assistant" }> {
  return {
    kind: "assistant",
    id,
    created_at: "2026-12-06T10:00:01.000Z",
    completed_at: "2026-12-06T10:00:02.000Z",
    in_progress: false,
    model: MODEL,
    agent: "build",
    finish: "stop",
    reasoning: [],
    tools: [],
    text,
    text_truncated: false,
    ...overrides,
  };
}

function timeline(items: TimelineItem[]): TimelineState {
  return { session_id: SESSION, items, has_more: false, loading_older: false };
}

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: SESSION,
    title: "Phase 10 UI",
    status: "idle",
    cwd: "/workspace/app",
    updated_at: "2026-12-06T10:00:00.000Z",
    created_at: "2026-12-06T09:00:00.000Z",
    ...overrides,
  };
}

const modelsData: ModelsData = {
  cwd: "/workspace/app",
  filtered_out_count: 0,
  providers: [{ id: "opencode-go", name: "OpenCode Go", activation: "auto" }],
  models: [
    {
      model: MODEL,
      provider: "opencode-go",
      name: "DeepSeek V4.1 Flash",
      status: "active",
      variants: ["default"],
      context_limit: 128_000,
      output_limit: 8_192,
    },
  ],
};

function renderChat(overrides: Partial<SessionStatusData> = {}): HTMLElement {
  state.route = "chat";
  state.selectedSessionId = SESSION;
  state.sessionDetail = detail(overrides);
  state.modelsData = modelsData;
  const root = document.createElement("div");
  document.body.append(root);
  renderSessionDetail(root);
  return root;
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

let autocomplete: ComposerAutocompleteHandle | null = null;

beforeEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  state.route = "list";
  state.selectedSessionId = null;
  state.sessionDetail = null;
  state.timeline = null;
  state.modelsData = null;
  state.promptDrafts = {};
  state.sendingPrompts = {};
  state.optimisticPrompts = {};
  state.error = null;
  state.notice = null;
  vi.clearAllMocks();
  apiMocks.markSessionViewed.mockResolvedValue(undefined);
});

afterEach(() => {
  autocomplete?.destroy();
  autocomplete = null;
  closeAllOverlays();
});

describe("Phase 10 F2 unread badges", () => {
  it("renders an accessible unread badge only when the session is unread", () => {
    const unread = renderSessionCard(
      summary({ unread: true, viewed_at: "2026-12-06T09:30:00.000Z" }),
      true,
    );
    expect(unread.querySelector(".unread-badge")).not.toBeNull();
    expect(unread.querySelector(".unread-badge")?.textContent).toContain("New");
    expect(unread.getAttribute("aria-label")).toContain("unread updates");

    const read = renderSessionCard(summary(), true);
    expect(read.querySelector(".unread-badge")).toBeNull();
    expect(read.getAttribute("aria-label")).not.toContain("unread");
  });
});

describe("Phase 10 F3 TODO + VCS header chips", () => {
  it("shows the branch chip and opens the TODO popover", () => {
    const header = buildChatHeader(
      detail({
        vcs: { branch: "main", dirty: true, ahead: 2 },
        todos: [
          { content: "Write tests", status: "in_progress", priority: "high" },
          { content: "Ship it", status: "completed" },
        ],
      }),
      () => undefined,
    );
    document.body.append(header);

    const vcs = header.querySelector(".vcs-chip");
    expect(vcs?.textContent).toContain("main");
    expect(vcs?.textContent).toContain("*");
    expect(vcs?.getAttribute("aria-label")).toContain("2 ahead");

    const todoChip = header.querySelector<HTMLButtonElement>("button.todo-chip");
    expect(todoChip?.textContent).toContain("TODOs 1/2");
    expect(todoChip?.getAttribute("aria-expanded")).toBe("false");

    todoChip!.click();

    expect(todoChip?.getAttribute("aria-expanded")).toBe("true");
    const list = getOverlayRoot().querySelector(".todo-list");
    expect(list?.textContent).toContain("Write tests");
    expect(list?.textContent).toContain("Ship it");
    expect(list?.textContent).toContain("in progress");
  });
});

describe("Phase 10 F8 per-turn cost & tokens", () => {
  it("renders cost and token metadata on the assistant turn", () => {
    state.timeline = timeline([
      userItem("u1", "Implement the feature"),
      assistantItem("a1", "Done.", {
        cost_usd: 0.012,
        tokens: { input: 1_000, output: 500, reasoning: 0, total: 1_500 },
      }),
    ]);
    const root = renderChat({ status: "idle" });

    const badge = root.querySelector(".turn-cost-meta");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("$");
    expect(badge?.textContent).toContain("tok");
    expect(badge?.getAttribute("title")).toBe("Turn cost and token usage");
  });
});

describe("Phase 10 F7 retry-with-model wiring", () => {
  it("routes the timeline retry event into handleRetryWithModel", async () => {
    state.timeline = timeline([
      userItem("u1", "Please implement retries"),
      assistantItem("a1", "Implemented."),
    ]);
    const root = renderChat({ status: "idle" });

    const retryBtn = [...root.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.startsWith("Retry with model"),
    );
    expect(retryBtn).toBeDefined();
    retryBtn!.click();

    const row = getOverlayRoot().querySelector<HTMLButtonElement>(".picker-list .picker-row");
    expect(row).not.toBeNull();
    row!.click();
    await flushAsync();

    expect(apiMocks.handleRetryWithModel).toHaveBeenCalledTimes(1);
    expect(apiMocks.handleRetryWithModel).toHaveBeenCalledWith(
      SESSION,
      "Please implement retries",
      MODEL,
    );
  });

  it("marks a freshly opened chat session as viewed", () => {
    renderChat({ status: "idle" });
    expect(apiMocks.markSessionViewed).toHaveBeenCalledWith(SESSION);
  });
});

describe("Phase 10 F5 composer autocomplete + delivery toggle", () => {
  it("navigates /commands and @files with the keyboard", async () => {
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    autocomplete = attachComposerAutocomplete(textarea, {
      getCwd: () => "/workspace/app",
      debounceMs: 0,
      loadCommands: () => Promise.resolve([{ name: "review", description: "Review changes" }]),
      loadSkills: () => Promise.resolve([{ name: "skill-a", description: "Skill A" }]),
      findFiles: () => Promise.resolve(["src/app.ts"]),
    });

    textarea.value = "/";
    textarea.setSelectionRange(1, 1);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flushAsync();

    const commandOptions = getOverlayRoot().querySelectorAll(".slash-menu [role='option']");
    expect(commandOptions).toHaveLength(1);
    expect(commandOptions[0]?.textContent).toContain("/review");

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(textarea.value).toBe("/review ");

    textarea.value = "check @src";
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    await flushAsync();

    const fileOptions = getOverlayRoot().querySelectorAll(".slash-menu [role='option']");
    expect(fileOptions).toHaveLength(1);
    expect(fileOptions[0]?.textContent).toContain("src/app.ts");

    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(textarea.value).toBe("check @src/app.ts ");
  });

  it("toggles Steer/Queue while running and sends the selected delivery", () => {
    const root = renderChat({ status: "running" });

    const toggle = root.querySelector(".delivery-toggle");
    expect(toggle).not.toBeNull();
    const buttons = [...root.querySelectorAll<HTMLButtonElement>(".delivery-toggle-btn")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Steer", "Queue"]);
    expect(buttons[1]?.getAttribute("aria-pressed")).toBe("true");

    buttons[0]!.click();
    const toggled = [...root.querySelectorAll<HTMLButtonElement>(".delivery-toggle-btn")];
    expect(toggled[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(toggled[1]?.getAttribute("aria-pressed")).toBe("false");

    const send = root.querySelectorAll<HTMLButtonElement>(".chat-composer .btn-primary");
    expect(send).toHaveLength(1);
    expect(send[0]?.textContent).toBe("Steer");
    send[0]!.click();

    expect(apiMocks.handleSendPrompt).toHaveBeenCalledWith("steer");
  });
});

describe("Phase 10 zero-innerHTML invariant", () => {
  it("never uses innerHTML/outerHTML/insertAdjacentHTML/document.write in ui/", () => {
    const uiDir = path.resolve(process.cwd(), "ui");
    const offenders: string[] = [];
    const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML)\b|document\.write/;

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        if (forbidden.test(readFileSync(full, "utf8"))) offenders.push(full);
      }
    };
    walk(uiDir);

    expect(offenders).toEqual([]);
  });
});
