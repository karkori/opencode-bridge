// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelsData } from "../../ui/types";

vi.mock("../../ui/api", () => ({
  handleCreateSession: vi.fn().mockResolvedValue(undefined),
  loadModels: vi.fn().mockResolvedValue(undefined),
  openSessionDetail: vi.fn(),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { handleCreateSession } from "../../ui/api";
import { buildModelChip } from "../../ui/components/model-picker";
import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import { emptySelection, state } from "../../ui/state";
import { renderNewSessionView } from "../../ui/views/new-session";

const modelsData: ModelsData = {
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
      variants: [],
      context_limit: 128_000,
      output_limit: 16_384,
    },
  ],
  agents: [{ id: "build", name: "build", description: "Default coding agent", mode: "primary" }],
};

describe("ui/components/model-picker & ui/views/new-session", () => {
  beforeEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
    state.modelsData = modelsData;
    state.bridgeDefaults = {};
    state.newCwd = "/workspace/app";
    state.newPrompt = "";
    state.newTitle = "";
    state.newSel = emptySelection();
    state.newPermissionMode = "safe";
    state.loading = false;
  });

  it("filters models by search and emits provider/model#variant on effort selection", () => {
    const onChange = vi.fn();
    const chip = buildModelChip(emptySelection(), onChange, { allowInherit: true });
    document.body.append(chip);
    chip.click();

    const search = getOverlayRoot().querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    search!.value = "haiku";
    search!.dispatchEvent(new Event("input"));

    const rows = getOverlayRoot().querySelectorAll<HTMLButtonElement>(".picker-row");
    expect(rows).toHaveLength(1);
    rows[0]!.click();

    expect(onChange).toHaveBeenCalledWith({
      provider: "github-copilot",
      model: "github-copilot/claude-haiku-5.5",
      variant: "",
      agent: "",
    });

    const highChip = [...getOverlayRoot().querySelectorAll<HTMLButtonElement>(".chip")].find(
      (c) => c.textContent === "high",
    );
    expect(highChip).toBeDefined();
    highChip!.click();

    expect(onChange).toHaveBeenLastCalledWith({
      provider: "github-copilot",
      model: "github-copilot/claude-haiku-5.5",
      variant: "high",
      agent: "",
    });
  });

  it("submits new session on Enter and keeps Title inside Options", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderNewSessionView(root);

    const options = root.querySelector("details");
    expect(options?.textContent).toContain("Options");
    expect(options?.textContent).toContain("Session title");

    const ta = root.querySelector<HTMLTextAreaElement>("textarea.new-session-textarea");
    expect(ta).not.toBeNull();
    ta!.value = "Fix bug";
    ta!.dispatchEvent(new Event("input"));
    ta!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    expect(handleCreateSession).toHaveBeenCalledWith(true);
  });
});
