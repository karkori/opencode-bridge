import { handleCreateSession } from "../api";
import { buildModelSelectorGrid } from "../components/model-selector";
import { buildPromptPresetChips } from "../components/prompt-presets";
import { el } from "../dom";
import { getKnownWorkspaces, requestRender, state } from "../state";

function appendWorkspaceField(card: HTMLElement): void {
  const workspaces = getKnownWorkspaces();
  const wsLabel = el("label", "field-label", "Workspace");
  const wsSelect = el("select", "select select-full");
  for (const ws of workspaces) {
    const opt = el("option", undefined, `${ws.label} — ${ws.cwd}`);
    opt.value = ws.cwd;
    wsSelect.append(opt);
  }
  const customOpt = el("option", undefined, "Custom directory path…");
  customOpt.value = "__custom__";
  wsSelect.append(customOpt);

  const isKnown = workspaces.some((w) => w.cwd === state.newCwd);
  if (!isKnown && state.newCwd) {
    state.newWorkspaceMode = "custom";
  }
  wsSelect.value = state.newWorkspaceMode === "custom" ? "__custom__" : state.newCwd;
  wsSelect.addEventListener("change", () => {
    if (wsSelect.value === "__custom__") {
      state.newWorkspaceMode = "custom";
    } else {
      state.newWorkspaceMode = "recent";
      state.newCwd = wsSelect.value;
    }
    requestRender();
  });
  wsLabel.append(wsSelect);
  card.append(wsLabel);

  if (state.newWorkspaceMode === "custom" || workspaces.length === 0) {
    const cwdInput = el("input", "input mono");
    cwdInput.placeholder = "/absolute/path/to/repository";
    cwdInput.value = state.newCwd;
    cwdInput.addEventListener("input", () => {
      state.newCwd = cwdInput.value;
    });
    card.append(cwdInput);
  }
}

function renderPermissionProfile(): HTMLElement {
  const permLabel = el("div", "field-label", "Permission profile");
  const seg = el("div", "segmented");

  const safeBtn = el("button", `seg-btn${state.newPermissionMode === "safe" ? " active" : ""}`);
  safeBtn.type = "button";
  safeBtn.append(
    el("span", "seg-title", "Safe (default)"),
    el("span", "seg-desc", "Edits & tools in workspace; blocks secrets & hangs"),
  );
  safeBtn.addEventListener("click", () => {
    state.newPermissionMode = "safe";
    requestRender();
  });

  const roBtn = el("button", `seg-btn${state.newPermissionMode === "readonly" ? " active" : ""}`);
  roBtn.type = "button";
  roBtn.append(
    el("span", "seg-title", "Read-only"),
    el("span", "seg-desc", "Code reviews & analysis only; no edits or shell"),
  );
  roBtn.addEventListener("click", () => {
    state.newPermissionMode = "readonly";
    requestRender();
  });

  seg.append(safeBtn, roBtn);
  permLabel.append(seg);
  return permLabel;
}

export function renderNewSessionView(container: HTMLElement): void {
  const card = el("div", "card form-grid");
  card.append(el("div", "title-text", "New Persistent OpenCode Session"));

  appendWorkspaceField(card);

  const defaultHint = state.bridgeDefaults.default_model
    ? `(Bridge default: ${state.bridgeDefaults.default_model})`
    : `(OpenCode default: ${state.modelsData?.default_model ?? "auto"})`;

  card.append(
    buildModelSelectorGrid(
      state.newSel,
      (next) => {
        state.newSel = next;
        requestRender();
      },
      { allowInherit: true, inheritLabel: defaultHint },
    ),
    renderPermissionProfile(),
  );

  const titleLabel = el(
    "label",
    "field-label",
    "Session title (optional — OpenCode auto-generates it)",
  );
  const titleInput = el("input", "input");
  titleInput.placeholder = "Leave empty for automatic title…";
  titleInput.value = state.newTitle;
  titleInput.addEventListener("input", () => {
    state.newTitle = titleInput.value;
  });
  titleLabel.append(titleInput);

  const promptLabel = el("label", "field-label", "Initial prompt (optional)");
  const promptArea = el("textarea", "textarea");
  promptArea.placeholder = "Optionally start Turn 1 right away… (Cmd/Ctrl+Enter to send)";
  promptArea.value = state.newPrompt;
  promptArea.addEventListener("input", () => {
    state.newPrompt = promptArea.value;
  });
  promptArea.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && !state.loading) {
      ev.preventDefault();
      void handleCreateSession(true);
    }
  });
  promptLabel.append(
    buildPromptPresetChips((preset) => {
      state.newPrompt = preset.prompt;
      promptArea.value = preset.prompt;
      if (preset.permission_mode) {
        state.newPermissionMode = preset.permission_mode;
      }
      requestRender();
    }),
    promptArea,
  );

  const actions = el("div", "row");
  const createEmptyBtn = el("button", "btn", "Create Empty Session");
  createEmptyBtn.disabled = state.loading;
  createEmptyBtn.addEventListener("click", () => void handleCreateSession(false));

  const createAndSendBtn = el(
    "button",
    "btn btn-primary",
    state.loading ? "Working…" : "Create & Send Prompt",
  );
  createAndSendBtn.disabled = state.loading;
  createAndSendBtn.addEventListener("click", () => void handleCreateSession(true));

  actions.append(createEmptyBtn, createAndSendBtn);
  card.append(titleLabel, promptLabel, actions);
  container.append(card);
}
