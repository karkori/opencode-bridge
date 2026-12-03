// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsData, SessionStatusData } from "../../ui/types";

vi.mock("../../ui/api", () => ({
  app: { updateModelContext: vi.fn().mockResolvedValue(undefined) },
  handleAbortSession: vi.fn(),
  handleCancelJob: vi.fn(),
  handleDeleteSession: vi.fn(),
  handleExportSession: vi.fn(),
  handleForkSession: vi.fn(),
  handleImportContext: vi.fn(),
  handleRenameSession: vi.fn(),
  handleReplyPermission: vi.fn(),
  handleRevertSession: vi.fn(),
  handleSendPrompt: vi.fn(),
  handleSetSessionArchived: vi.fn(),
  openSessionDetail: vi.fn(),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  stopSessionPolling: vi.fn(),
}));

import { buildModelSelectorGrid } from "../../ui/components/model-selector";
import { buildPromptPresetChips } from "../../ui/components/prompt-presets";
import { buildSubagentInspector } from "../../ui/components/subagent-inspector";
import { emptySelection, state } from "../../ui/state";
import { renderModelsView } from "../../ui/views/models-view";
import { patchSessionDetail, renderSessionDetail } from "../../ui/views/session-detail";

const sampleModelsData: ModelsData = {
  cwd: "/workspace/app",
  filtered_out_count: 0,
  providers: [
    { id: "github-copilot", name: "GitHub Copilot", activation: "enabled" },
    { id: "opencode-go", name: "OpenCode Go", activation: "auto" },
  ],
  models: [
    {
      model: "github-copilot/claude-haiku-5.5",
      provider: "github-copilot",
      name: "Claude Haiku 5.5",
      status: "active",
      variants: ["low", "high"],
      context_limit: 200_000,
      output_limit: 16_384,
    },
    {
      model: "opencode-go/deepseek-v4.1-flash",
      provider: "opencode-go",
      name: "DeepSeek Flash",
      status: "active",
      variants: ["high", "max"],
      context_limit: 128_000,
      output_limit: 16_384,
    },
  ],
  agents: [
    { id: "build", name: "Build", mode: "primary" },
    { id: "plan", name: "Plan", mode: "primary" },
  ],
};

function baseDetail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_ui_detail_1",
    title: "Test Session",
    cwd: "/workspace/app",
    status: "running",
    updated_at: "2026-12-02T12:00:05Z",
    model: "opencode-go/deepseek-v4.1-flash#max",
    agent: "build",
    cost_usd: 0.04,
    tokens: {
      input: 1200,
      output: 300,
      reasoning: 0,
      cache_read: 500,
      cache_write: 0,
      total: 2000,
    },
    pending_permissions: [],
    recent_messages: [
      {
        id: "msg_1",
        role: "user",
        text: "Hello",
        truncated: false,
        created_at: "2026-12-02T12:00:00Z",
      },
      {
        id: "msg_2",
        role: "assistant",
        text: "Failed step",
        error: "Permission denied for shell",
        truncated: false,
        created_at: "2026-12-02T12:00:05Z",
      },
    ],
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
  };
}

describe("ui components", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    state.modelsData = sampleModelsData;
    state.bridgeDefaults = {};
    state.selectedSessionId = "ses_ui_detail_1";
    state.sessionDetail = null;
    state.promptDraft = "";
    state.promptSel = emptySelection();
  });

  it("updates model selection when provider changes in buildModelSelectorGrid", () => {
    const onChange = vi.fn();
    const grid = buildModelSelectorGrid(
      {
        provider: "github-copilot",
        model: "github-copilot/claude-haiku-5.5",
        variant: "high",
        agent: "build",
      },
      onChange,
    );
    const selects = grid.querySelectorAll("select");
    expect(selects.length).toBe(4);
    const providerSelect = selects[0]!;
    providerSelect.value = "opencode-go";
    providerSelect.dispatchEvent(new Event("change"));

    expect(onChange).toHaveBeenCalledWith({
      provider: "opencode-go",
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
      agent: "build",
    });
  });

  it("renders built-in and custom prompt presets and triggers onSelect", () => {
    state.bridgeDefaults = {
      prompt_presets: [{ id: "custom-1", label: "Custom lint", prompt: "Run eslint" }],
    };
    const onSelect = vi.fn();
    const row = buildPromptPresetChips(onSelect);
    const chips = [...row.querySelectorAll<HTMLButtonElement>("button.chip")];
    expect(chips.map((c) => c.textContent)).toContain("Custom lint");
    chips[chips.length - 1]!.click();
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "custom-1", label: "Custom lint" }),
    );
  });

  it("renders live subagent inspector only when active_background_jobs exist", () => {
    expect(buildSubagentInspector(baseDetail())).toBeNull();

    const inspector = buildSubagentInspector(
      baseDetail({
        active_background_jobs: [
          {
            id: "job_1",
            kind: "subagent",
            status: "running",
            label: "runner: Run tests",
            child_session_id: "ses_child_1",
            elapsed_seconds: 12,
            current_activity: "Running vitest",
          },
        ],
      }),
    );
    expect(inspector).not.toBeNull();
    expect(inspector?.textContent).toContain("runner: Run tests (12s)");
    expect(inspector?.textContent).toContain("Activity: Running vitest");
  });
});

describe("ui/views/session-detail non-destructive patching", () => {
  beforeEach(() => {
    document.body.replaceChildren();
    state.modelsData = sampleModelsData;
    state.selectedSessionId = "ses_ui_detail_1";
    state.promptDraft = "Draft in progress";
  });

  it("renders pending permissions & message errors and preserves composer + open diffs on patchSessionDetail", () => {
    state.sessionDetail = baseDetail({
      git_branch: "feat/phase-5",
      pending_permissions: [{ id: "perm_1", action: "shell", resources: ["npm test"] }],
    });

    const root = document.createElement("div");
    document.body.append(root);
    renderSessionDetail(root);

    // Export button & git_branch badge rendered
    expect(root.textContent).toContain("Export");
    expect(root.textContent).toContain("git: feat/phase-5");
    // Pending permission actions rendered
    expect(root.textContent).toContain("Allow once");
    expect(root.textContent).toContain("Reject");
    // Message error rendered
    expect(root.textContent).toContain("Permission denied for shell");

    const textareaBefore = root.querySelector("textarea");
    expect(textareaBefore).not.toBeNull();
    textareaBefore!.value = "Keep my draft";

    const diffDetailsBefore = root.querySelector<HTMLDetailsElement>("details");
    expect(diffDetailsBefore).not.toBeNull();
    diffDetailsBefore!.open = true;
    diffDetailsBefore!.dispatchEvent(new Event("toggle"));

    // Simulate a polling tick update
    state.sessionDetail = baseDetail({
      status: "idle",
      cost_usd: 0.08,
      pending_permissions: [],
    });

    const patched = patchSessionDetail();
    expect(patched).toBe(true);

    // Textarea DOM node and unsaved value are preserved
    expect(root.querySelector("textarea")).toBe(textareaBefore);
    expect(root.querySelector("textarea")?.value).toBe("Keep my draft");

    // Open diff <details> remains open after patch
    const diffDetailsAfter = root.querySelector<HTMLDetailsElement>("details");
    expect(diffDetailsAfter?.open).toBe(true);
    expect(root.textContent).toContain("$0.08");
  });

  it("renders Exported Markdown preview card and OpenCode Usage & Activity card", () => {
    state.sessionDetail = baseDetail();
    state.exportedTranscript = {
      session_id: "ses_ui_detail_1",
      title: "Test Session",
      message_count: 2,
      markdown: "# Test Session\n\n## User\n\nHello",
    };

    const detailRoot = document.createElement("div");
    document.body.append(detailRoot);
    renderSessionDetail(detailRoot);

    expect(detailRoot.textContent).toContain("Exported Markdown (2 messages)");
    expect(detailRoot.textContent).toContain("Download .md");
    expect(detailRoot.textContent).toContain("Close");
    const previews = [...detailRoot.querySelectorAll<HTMLTextAreaElement>("textarea")];
    expect(previews.some((ta) => ta.value.includes("# Test Session"))).toBe(true);

    state.modelsData = {
      ...sampleModelsData,
      usage_stats: {
        sessions: 10,
        subagents: 2,
        prompts: 35,
        cost_usd: 1.5,
        total_tokens: 50_000,
        active_days: 4,
        streak_days: 2,
      },
    };
    const modelsRoot = document.createElement("div");
    document.body.append(modelsRoot);
    renderModelsView(modelsRoot);
    expect(modelsRoot.textContent).toContain("OpenCode Usage & Activity");
    expect(modelsRoot.textContent).toContain("10 sessions");
    expect(modelsRoot.textContent).toContain("$1.50");
  });
});
