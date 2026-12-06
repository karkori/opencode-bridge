// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  handleCreateSession: vi.fn().mockResolvedValue(undefined),
  loadModels: vi.fn().mockResolvedValue(undefined),
  saveBridgeDefaults: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../ui/api", () => ({
  handleCreateSession: apiMocks.handleCreateSession,
  loadModels: apiMocks.loadModels,
  saveBridgeDefaults: apiMocks.saveBridgeDefaults,
}));

import { openDiffReviewDrawer } from "../../ui/components/diff-drawer";
import { closeAllOverlays } from "../../ui/components/overlay";
import { openQuotaCockpit } from "../../ui/components/quota-cockpit";
import { emptySelection, state } from "../../ui/state";
import type { CompactDiffSummary, SessionStatusData, SessionTemplate } from "../../ui/types";
import { renderNewSessionView } from "../../ui/views/new-session";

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

function detail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_phase14",
    title: "Phase 14 productivity",
    cwd: "/workspace/app",
    status: "idle",
    updated_at: "2026-12-06T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

const diff: CompactDiffSummary = {
  files_changed: 3,
  total_additions: 7,
  total_deletions: 2,
  truncated: false,
  files: [
    {
      file: "src/app.ts",
      status: "modified",
      additions: 4,
      deletions: 1,
      patch: "@@ -1 +1 @@\n-const old = true;\n+const next = true;",
    },
    {
      file: "README.md",
      status: "added",
      additions: 3,
      deletions: 0,
      patch: "@@ -0,0 +1,3 @@\n+hello\n+phase\n+14",
    },
    {
      file: "src/lib/util.ts",
      status: "deleted",
      additions: 0,
      deletions: 1,
      patch: "@@ -1 +0,0 @@\n-export const gone = true;",
    },
  ],
};

beforeEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  vi.clearAllMocks();
  state.route = "list";
  state.modelsData = null;
  state.bridgeDefaults = {};
  state.error = null;
  state.loading = false;
  state.newCwd = "/workspace/app";
  state.newTitle = "";
  state.newPrompt = "";
  state.newSel = emptySelection();
  state.newPermissionMode = "safe";
});

afterEach(() => {
  closeAllOverlays();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe("Phase 14 diff drawer productivity", () => {
  it("filters files by path and copies only the visible patches", async () => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    openDiffReviewDrawer({ sessionId: "ses_phase14", diff });

    const filter = document.querySelector<HTMLInputElement>("input.diff-filter-input");
    expect(filter).not.toBeNull();
    expect(filter?.type).toBe("search");
    expect(filter?.placeholder).toContain("Filter files");
    expect(document.querySelectorAll("button[data-diff-file]")).toHaveLength(3);

    const copyAll = buttonByText("Copy all patches");
    expect(copyAll.disabled).toBe(false);

    filter!.value = "README";
    filter!.dispatchEvent(new Event("input", { bubbles: true }));

    const visiblePaths = [
      ...document.querySelectorAll<HTMLButtonElement>("button[data-diff-file]"),
    ].map((button) => button.dataset["diffFile"]);
    expect(visiblePaths).toEqual(["README.md"]);

    copyAll.click();
    await flushAsync();

    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0]?.[0] ?? "";
    expect(copied).toContain("--- README.md");
    expect(copied).toContain("+phase");
    expect(copied).not.toContain("src/app.ts");
    expect(copyAll.textContent).toBe("Copied!");

    filter!.value = "no-such-file";
    filter!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(document.querySelectorAll("button[data-diff-file]")).toHaveLength(0);
    expect(document.body.textContent).toContain("No files match");
    expect(copyAll.disabled).toBe(true);
  });
});

describe("Phase 14 quota cockpit cache efficiency", () => {
  it("renders the cache hit ratio when cache_read is present", () => {
    openQuotaCockpit({
      detail: detail({
        tokens: {
          input: 20_000,
          output: 4_000,
          reasoning: 0,
          cache_read: 60_000,
          cache_write: 1_000,
          total: 85_000,
        },
      }),
    });

    expect(document.body.textContent).toContain("Cache efficiency");
    expect(document.body.textContent).toContain("75%");
  });

  it("omits the cache efficiency row when no cache reads were reported", () => {
    openQuotaCockpit({
      detail: detail({
        tokens: {
          input: 20_000,
          output: 4_000,
          reasoning: 0,
          cache_read: 0,
          cache_write: 0,
          total: 24_000,
        },
      }),
    });

    expect(document.body.textContent).not.toContain("Cache efficiency");
  });
});

describe("Phase 14 new session templates", () => {
  it("saves the current workspace, model, agent and permission as a template", async () => {
    state.newCwd = "/workspace/app";
    state.newTitle = "Release review";
    state.newSel = {
      provider: "opencode-go",
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
      agent: "build",
    };
    state.newPermissionMode = "readonly";

    const root = document.createElement("div");
    document.body.append(root);
    renderNewSessionView(root);

    buttonByText("Save as template").click();
    await flushAsync();

    expect(apiMocks.saveBridgeDefaults).toHaveBeenCalledTimes(1);
    const patch = apiMocks.saveBridgeDefaults.mock.calls[0]?.[0] as {
      session_templates?: SessionTemplate[];
    };
    const templates = patch.session_templates ?? [];
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      name: "Release review",
      cwd: "/workspace/app",
      model: "opencode-go/deepseek-v4.1-flash#high",
      agent: "build",
      permission_mode: "readonly",
    });
    expect(templates[0]?.id).toMatch(/^tpl-/);
    expect(document.body.textContent).toContain('Saved template "Release review".');
  });

  it("derives the label from the workspace and replaces an existing template id", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(123_456);
    state.newCwd = "/workspace/my-repo/";
    state.bridgeDefaults = {
      session_templates: [{ id: "tpl-123456", name: "Old template" }],
    };

    const root = document.createElement("div");
    document.body.append(root);
    renderNewSessionView(root);

    buttonByText("Save as template").click();
    await flushAsync();

    const patch = apiMocks.saveBridgeDefaults.mock.calls[0]?.[0] as {
      session_templates?: SessionTemplate[];
    };
    const templates = patch.session_templates ?? [];
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({
      id: "tpl-123456",
      name: "my-repo",
      cwd: "/workspace/my-repo/",
      permission_mode: "safe",
    });
    expect(templates[0]?.model).toBeUndefined();
    expect(templates[0]?.agent).toBeUndefined();
    now.mockRestore();
  });
});
