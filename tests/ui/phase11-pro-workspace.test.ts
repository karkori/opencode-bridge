// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsData, SessionStatusData, TimelineItem } from "../../ui/types";

const apiMocks = vi.hoisted(() => ({
  callServerTool: vi.fn(),
  handleCancelJob: vi.fn(),
  handleCreateSession: vi.fn().mockResolvedValue(undefined),
  handleAbortSession: vi.fn(),
  handleExportSession: vi.fn().mockResolvedValue(undefined),
  handleForkSession: vi.fn(),
  loadModels: vi.fn().mockResolvedValue(undefined),
  saveBridgeDefaults: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../ui/api", () => ({
  app: { callServerTool: apiMocks.callServerTool },
  handleAbortSession: apiMocks.handleAbortSession,
  handleCancelJob: apiMocks.handleCancelJob,
  handleCreateSession: apiMocks.handleCreateSession,
  handleExportSession: apiMocks.handleExportSession,
  handleForkSession: apiMocks.handleForkSession,
  loadModels: apiMocks.loadModels,
  saveBridgeDefaults: apiMocks.saveBridgeDefaults,
}));

vi.mock("../../ui/api/client", () => ({
  app: { callServerTool: apiMocks.callServerTool },
}));

vi.mock("../../ui/api/sessions", () => ({
  runSessionSlashCommand: vi.fn().mockResolvedValue(undefined),
}));

import {
  installCommandPaletteShortcut,
  openCommandPalette,
} from "../../ui/components/command-palette";
import { openDiffReviewDrawer } from "../../ui/components/diff-drawer";
import { closeAllOverlays } from "../../ui/components/overlay";
import { openQuotaCockpit } from "../../ui/components/quota-cockpit";
import { openSubagentExplorer } from "../../ui/components/subagent-inspector";
import {
  buildTranscriptNavigator,
  filterTranscriptItems,
} from "../../ui/components/transcript-nav";
import { state } from "../../ui/state";
import { renderNewSessionView } from "../../ui/views/new-session";
import { renderSettingsView } from "../../ui/views/settings-view";

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

function buttonByText(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) => button.textContent?.trim() === label,
  );
  if (!match) throw new Error(`Button "${label}" not found`);
  return match;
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
    in_progress: false,
    model: "opencode-go/deepseek-v4.1-flash",
    reasoning: [],
    tools: [],
    text,
    text_truncated: false,
    ...overrides,
  };
}

const modelsData: ModelsData = {
  cwd: "/workspace/app",
  filtered_out_count: 0,
  providers: [{ id: "opencode-go", name: "OpenCode Go", activation: "auto" }],
  models: [
    {
      model: "opencode-go/deepseek-v4.1-flash",
      provider: "opencode-go",
      name: "DeepSeek V4.1 Flash",
      status: "active",
      variants: ["high"],
      context_limit: 128_000,
      output_limit: 8_192,
    },
  ],
  usage_limits: {
    workspace_name: "Phase 11 Workspace",
    go: {
      rolling: { percent: 42, limited: false, resets_at: "2026-12-06T12:00:00.000Z" },
      weekly: { percent: 80, limited: false, resets_at: "2026-12-09T00:00:00.000Z" },
      monthly: { percent: 100, limited: true, resets_at: "2027-01-01T00:00:00.000Z" },
    },
  },
};

function detail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_phase11_ui",
    title: "Phase 11 workspace",
    cwd: "/workspace/app",
    status: "idle",
    model: "opencode-go/deepseek-v4.1-flash",
    updated_at: "2026-12-06T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    tokens: { input: 32_000, output: 4_000, reasoning: 1_000, total: 37_000 },
    ...overrides,
  };
}

beforeEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  state.route = "list";
  state.sessions = [];
  state.knownWorkspaces = [];
  state.bridgeDefaults = {};
  state.modelsData = null;
  state.newSel = { provider: "", model: "", variant: "", agent: "" };
  state.newCwd = "/workspace/app";
  state.newPermissionMode = "safe";
});

afterEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("Phase 11 command palette", () => {
  it("filters with Ctrl/Cmd+K, ranks groups and runs the selection", () => {
    const selectSession = vi.fn();
    const selectModel = vi.fn();
    const uninstall = installCommandPaletteShortcut(() => [
      { id: "session-a", group: "Sessions", label: "Alpha session", onSelect: selectSession },
      { id: "model-b", group: "Models", label: "Beta model", onSelect: selectModel },
    ]);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    const palette = document.querySelector<HTMLElement>('[aria-label="Command Palette"]');
    expect(palette).not.toBeNull();

    const search = palette?.querySelector<HTMLInputElement>("input[role='combobox']");
    expect(search).toBeTruthy();
    if (!search) throw new Error("missing palette search");

    search.value = "beta";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    const options = document.querySelectorAll(".command-palette-option");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain("Beta model");

    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(selectModel).toHaveBeenCalledTimes(1);
    expect(selectSession).not.toHaveBeenCalled();
    expect(document.querySelector('[aria-label="Command Palette"]')).toBeNull();
    uninstall();
  });

  it("supports arrow navigation across grouped items", () => {
    const picks: string[] = [];
    openCommandPalette([
      {
        id: "a",
        group: "Actions",
        label: "New session",
        onSelect: () => {
          picks.push("new");
        },
      },
      {
        id: "b",
        group: "Sessions",
        label: "Alpha",
        onSelect: () => {
          picks.push("alpha");
        },
      },
    ]);
    const search = document.querySelector<HTMLInputElement>("input[role='combobox']");
    if (!search) throw new Error("missing palette search");
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(picks).toEqual(["alpha"]);
  });
});

describe("Phase 11 diff review drawer", () => {
  const diff = {
    files_changed: 2,
    total_additions: 6,
    total_deletions: 2,
    truncated: false,
    files: [
      {
        file: "src/app.ts",
        status: "modified" as const,
        additions: 4,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-const old = true;\n+const next = true;",
      },
      {
        file: "README.md",
        status: "added" as const,
        additions: 2,
        deletions: 1,
        patch: "@@ -0,0 +1,2 @@\n+hello\n+world",
      },
    ],
  };

  it("groups files by directory, exposes patches and previews reverts", async () => {
    const onRevert = vi.fn().mockResolvedValue(undefined);
    openDiffReviewDrawer({ sessionId: "ses_phase11_ui", diff, onRevert });

    const fileButtons = document.querySelectorAll<HTMLButtonElement>("button[data-diff-file]");
    expect(fileButtons).toHaveLength(2);
    expect(document.body.textContent).toContain("src");
    expect(document.body.textContent).toContain("src/app.ts");
    expect(document.body.textContent).toContain("-const old = true;");

    const copy = buttonByText("Copy patch");
    expect(copy.disabled).toBe(false);

    fileButtons[0]?.click();
    expect(document.body.textContent).toContain("+hello");

    buttonByText("Preview revert").click();
    expect(document.body.textContent).toContain("This will revert 2 changed files");
    buttonByText("Confirm revert").click();
    await flushAsync();
    expect(onRevert).toHaveBeenCalledTimes(1);
  });
});

describe("Phase 11 transcript navigator", () => {
  const items: TimelineItem[] = [
    userItem("u1", "please fix the login flow"),
    assistantItem("a1", "edited auth", {
      tools: [{ id: "t1", name: "edit", status: "completed", summary: "src/auth.ts" }],
    }),
    userItem("u2", "now run the tests"),
    assistantItem("a2", "tests failed", {
      error: "exit 1",
      finish: "error",
      tools: [{ id: "t2", name: "shell", status: "error", error: "exit 1" }],
    }),
  ];

  it("filters by kind and multi-term search", () => {
    expect(filterTranscriptItems(items, "all", "")).toHaveLength(4);
    expect(filterTranscriptItems(items, "tools", "").map((item) => item.id)).toEqual(["a1", "a2"]);
    expect(filterTranscriptItems(items, "diffs", "").map((item) => item.id)).toEqual(["a1"]);
    expect(filterTranscriptItems(items, "errors", "").map((item) => item.id)).toEqual(["a2"]);
    expect(filterTranscriptItems(items, "all", "login flow").map((item) => item.id)).toEqual([
      "u1",
    ]);
  });

  it("renders a count, filter chips and jump pills", () => {
    const onFilter = vi.fn();
    const onSearch = vi.fn();
    const jumps: string[] = [];
    const nav = buildTranscriptNavigator({
      items,
      activeFilter: "all",
      searchQuery: "",
      onFilterChange: onFilter,
      onSearchChange: onSearch,
      onJumpToItem: (id) => jumps.push(id),
    });
    document.body.append(nav);

    expect(nav.textContent).toContain("Showing 4 of 4 items");
    const search = nav.querySelector<HTMLInputElement>("input[type='search']");
    if (!search) throw new Error("missing transcript search");
    search.value = "login";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onSearch).toHaveBeenLastCalledWith("login");
    expect(nav.textContent).toContain("Showing 1 of 4 items");

    search.value = "";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    buttonByText("Diffs").click();
    expect(onFilter).toHaveBeenLastCalledWith("diffs");
    expect(nav.textContent).toContain("Showing 1 of 4 items");

    const pill = nav.querySelector<HTMLButtonElement>("button.transcript-turn-pill");
    pill?.click();
    expect(jumps.length).toBe(1);
  });
});

describe("Phase 11 quota cockpit", () => {
  it("shows the token breakdown, quota meters and the /compact action", async () => {
    const onCompact = vi.fn().mockResolvedValue(undefined);
    state.modelsData = modelsData;
    openQuotaCockpit({ detail: detail(), modelsData, onCompact });

    expect(document.body.textContent).toContain("Token breakdown");
    expect(document.body.textContent).toContain("Input");
    expect(document.body.textContent).toContain("Cache read");
    expect(document.body.textContent).toContain("Context window");
    expect(document.body.textContent).toContain("Rolling");
    expect(document.body.textContent).toContain("limit reached");
    expect(document.querySelectorAll("[role='progressbar']").length).toBeGreaterThanOrEqual(4);

    buttonByText("Compact context (/compact)").click();
    await flushAsync();
    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Compact requested.");
  });
});

describe("Phase 11 subagent explorer", () => {
  it("navigates child sessions with breadcrumbs without touching the parent route", async () => {
    apiMocks.callServerTool.mockImplementation(
      (request: { name: string; arguments: Record<string, unknown> }) => {
        if (request.name === "opencode_session_timeline") {
          return { structuredContent: { items: [], has_more: false } };
        }
        const id = String(request.arguments["session_id"]);
        return {
          structuredContent: {
            session_id: id,
            title: `Title ${id}`,
            cwd: "/workspace/app",
            status: "running",
            updated_at: "2026-12-06T10:00:00.000Z",
            pending_permissions: [],
            recent_messages: [],
            active_background_jobs:
              id === "ses_child"
                ? [
                    {
                      id: "job-2",
                      kind: "task",
                      status: "running",
                      label: "grandchild",
                      child_session_id: "ses_grand",
                    },
                  ]
                : [],
          },
        };
      },
    );

    state.route = "chat";
    state.selectedSessionId = "ses_parent";
    openSubagentExplorer({
      rootSessionId: "ses_parent",
      rootLabel: "Parent",
      childSessionId: "ses_child",
      childLabel: "Child",
    });
    await flushAsync();

    const breadcrumb = document.querySelector<HTMLElement>('[aria-label="Subagent breadcrumb"]');
    expect(breadcrumb?.textContent).toContain("Parent");
    expect(breadcrumb?.textContent).toContain("Child");
    expect(breadcrumb?.querySelector('[aria-current="page"]')?.textContent).toContain("Child");

    buttonByText("Explore child").click();
    await flushAsync();
    expect(breadcrumb?.textContent).toContain("task: grandchild");
    expect(state.selectedSessionId).toBe("ses_parent");
    expect(state.route).toBe("chat");
  });
});

describe("Phase 11 session templates", () => {
  it("lists templates in Settings and persists deletion", async () => {
    state.modelsData = modelsData;
    state.bridgeDefaults = {
      session_templates: [
        {
          id: "tpl-1",
          name: "Review",
          model: "opencode-go/deepseek-v4.1-flash#high",
          permission_mode: "safe",
        },
      ],
    };
    const container = document.createElement("div");
    document.body.append(container);
    renderSettingsView(container);

    expect(container.textContent).toContain("Session templates");
    expect(container.textContent).toContain("Review");
    expect(container.textContent).toContain("New template");

    buttonByText("✕").click();
    await flushAsync();
    expect(apiMocks.saveBridgeDefaults).toHaveBeenCalledWith({ session_templates: null });
  });

  it("offers template pills in + New and applies model/agent/permission", () => {
    state.modelsData = modelsData;
    state.bridgeDefaults = {
      session_templates: [
        {
          id: "tpl-1",
          name: "Review",
          model: "opencode-go/deepseek-v4.1-flash#high",
          permission_mode: "readonly",
        },
      ],
    };
    const container = document.createElement("div");
    document.body.append(container);
    renderNewSessionView(container);

    const pill = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Use template Review"]',
    );
    expect(pill).not.toBeNull();
    pill?.click();
    expect(state.newSel.model).toBe("opencode-go/deepseek-v4.1-flash");
    expect(state.newSel.variant).toBe("high");
    expect(state.newPermissionMode).toBe("readonly");
  });

  it("keeps the UI free of unsafe HTML sinks", () => {
    for (const file of [
      "ui/views/settings-view.ts",
      "ui/views/new-session.ts",
      "ui/components/command-palette.ts",
      "ui/components/diff-drawer.ts",
      "ui/components/transcript-nav.ts",
      "ui/components/quota-cockpit.ts",
      "ui/components/subagent-inspector.ts",
      "ui/panel.ts",
    ]) {
      const source = readFileSync(path.join(process.cwd(), file), "utf8");
      expect(source, file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    }
  });
});
