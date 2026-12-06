import { handleCreateSession, loadModels, saveBridgeDefaults } from "../api";
import { buildAgentChip, buildModelChip } from "../components/model-picker";
import { openPopover } from "../components/popover";
import { buildPromptPresetChips } from "../components/prompt-presets";
import { showToast } from "../components/toast";
import { buildViewHeader } from "../components/view-header";
import { el, shortWorkspaceName } from "../dom";
import { getBackTargetLabel, navigateBack } from "../router";
import {
  composeModelString,
  getKnownWorkspaces,
  parseModelString,
  requestRender,
  state,
} from "../state";
import type { SessionTemplate } from "../types";

function buildWorkspaceChip(): HTMLButtonElement {
  const workspaces = getKnownWorkspaces();
  const current = workspaces.find((w) => w.cwd === state.newCwd);
  const label = current
    ? current.label
    : state.newCwd
      ? shortWorkspaceName(state.newCwd)
      : "Select workspace";

  const chip = el("button", "chip", `📁 ${label} ▾`);
  chip.type = "button";
  chip.title = state.newCwd || "Choose workspace directory";

  chip.addEventListener("click", () => {
    const content = el("div", "picker");
    const list = el("div", "menu");
    let closeFn: (() => void) | null = null;

    for (const ws of workspaces) {
      const btn = el(
        "button",
        `menu-item${state.newCwd === ws.cwd ? " active" : ""}`,
        `${ws.label} — ${ws.cwd}`,
      );
      btn.type = "button";
      btn.addEventListener("click", () => {
        state.newWorkspaceMode = "recent";
        state.newCwd = ws.cwd;
        closeFn?.();
        requestRender();
        // Models/agents are resolved per workspace, so refresh the catalog.
        void loadModels(ws.cwd);
      });
      list.append(btn);
    }

    const customWrap = el("div", "picker-footer");
    const customInput = el("input", "input mono");
    customInput.placeholder = "Custom path (/abs/path)…";
    customInput.value = state.newWorkspaceMode === "custom" ? state.newCwd : "";
    const applyBtn = el("button", "btn btn-sm btn-primary", "Use path");
    applyBtn.type = "button";
    const applyCustom = (): void => {
      const val = customInput.value.trim();
      if (!val) return;
      state.newWorkspaceMode = "custom";
      state.newCwd = val;
      closeFn?.();
      requestRender();
      // Models/agents are resolved per workspace, so refresh the catalog.
      void loadModels(val);
    };
    applyBtn.addEventListener("click", applyCustom);
    customInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyCustom();
      }
    });
    customWrap.append(customInput, applyBtn);

    content.append(list, customWrap);
    closeFn = openPopover(chip, content, { placement: "down" });
  });

  return chip;
}

function buildPermissionChip(): HTMLButtonElement {
  const label = state.newPermissionMode === "readonly" ? "👁 Read-only ▾" : "🛡 Safe ▾";
  const chip = el("button", "chip", label);
  chip.type = "button";

  chip.addEventListener("click", () => {
    const menu = el("div", "menu");
    let closeFn: (() => void) | null = null;

    const options: Array<{
      mode: "safe" | "readonly";
      title: string;
      desc: string;
    }> = [
      {
        mode: "safe",
        title: "🛡 Safe (default)",
        desc: "Edits & tools in workspace; blocks secrets & hangs",
      },
      {
        mode: "readonly",
        title: "👁 Read-only",
        desc: "Code reviews & analysis only; no edits or shell",
      },
    ];

    for (const opt of options) {
      const btn = el(
        "button",
        `menu-item picker-row${state.newPermissionMode === opt.mode ? " active" : ""}`,
      );
      btn.type = "button";
      btn.append(el("div", undefined, opt.title), el("div", "muted", opt.desc));
      btn.addEventListener("click", () => {
        state.newPermissionMode = opt.mode;
        closeFn?.();
        requestRender();
      });
      menu.append(btn);
    }

    closeFn = openPopover(chip, menu, { placement: "down" });
  });

  return chip;
}

function autoGrow(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  ta.style.height = `${Math.min(240, Math.max(72, ta.scrollHeight))}px`;
}

function describeTemplate(template: SessionTemplate): string {
  const parts: string[] = [];
  if (template.cwd) parts.push(shortWorkspaceName(template.cwd));
  if (template.model) parts.push(template.model);
  if (template.agent) parts.push(`agent ${template.agent}`);
  if (template.permission_mode) {
    parts.push(template.permission_mode === "readonly" ? "read-only" : "safe");
  }
  return parts.length > 0 ? parts.join(" · ") : template.name;
}

function applySessionTemplate(template: SessionTemplate): void {
  if (template.cwd && template.cwd !== state.newCwd) {
    const cwd = template.cwd;
    const known = getKnownWorkspaces().some((workspace) => workspace.cwd === cwd);
    state.newWorkspaceMode = known ? "recent" : "custom";
    state.newCwd = cwd;
    // Models/agents are resolved per workspace, so refresh the catalog.
    void loadModels(cwd);
  }

  if (template.model || template.agent) {
    const parsed = template.model
      ? parseModelString(template.model)
      : {
          provider: state.newSel.provider,
          model: state.newSel.model,
          variant: state.newSel.variant,
        };
    state.newSel = {
      provider: parsed.provider,
      model: parsed.model,
      variant: parsed.variant,
      agent: template.agent ?? state.newSel.agent,
    };
    state.newSelFromCard = true;
  }

  if (template.permission_mode) {
    state.newPermissionMode = template.permission_mode;
  }

  requestRender();
}

function currentSessionTemplates(): SessionTemplate[] {
  return (
    state.bridgeDefaults.session_templates ??
    state.modelsData?.bridge_defaults?.session_templates ??
    []
  );
}

function deriveTemplateName(): string {
  const title = state.newTitle.trim();
  if (title) return title.length > 60 ? `${title.slice(0, 57)}…` : title;
  const cwd = state.newCwd.trim();
  return cwd ? shortWorkspaceName(cwd) : "Workspace";
}

function buildTemplateFromCurrentSetup(): SessionTemplate {
  const template: SessionTemplate = {
    id: `tpl-${Date.now()}`,
    name: deriveTemplateName(),
    permission_mode: state.newPermissionMode,
  };
  const cwd = state.newCwd.trim();
  if (cwd) template.cwd = cwd;
  const model = composeModelString(state.newSel);
  if (model) template.model = model;
  const agent = state.newSel.agent.trim();
  if (agent) template.agent = agent;
  return template;
}

async function saveCurrentAsTemplate(): Promise<void> {
  const template = buildTemplateFromCurrentSetup();
  const next = [...currentSessionTemplates().filter((entry) => entry.id !== template.id), template];
  try {
    await saveBridgeDefaults({ session_templates: next });
    if (state.error) {
      showToast(`Template save failed: ${state.error}`, "error");
      return;
    }
    showToast(`Saved template "${template.name}".`, "info");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showToast(`Template save failed: ${message}`, "error");
  }
}

function buildSaveTemplateButton(): HTMLButtonElement {
  const btn = el("button", "btn btn-sm btn-ghost", "Save as template");
  btn.type = "button";
  btn.title = "Save the current workspace, model, agent and permission as a template";
  btn.style.marginLeft = "auto";
  let saving = false;

  btn.addEventListener("click", () => {
    if (saving) return;
    saving = true;
    btn.disabled = true;
    btn.textContent = "Saving…";
    void saveCurrentAsTemplate().finally(() => {
      saving = false;
      if (btn.isConnected) {
        btn.disabled = false;
        btn.textContent = "Save as template";
      }
    });
  });

  return btn;
}

function buildTemplatePillRow(): HTMLElement {
  const templates = currentSessionTemplates();
  const row = el("div", "template-pill-row");
  row.append(el("span", "template-pill-label", "Templates"));
  if (templates.length === 0) {
    row.append(el("span", "muted", "No templates saved yet."));
  }
  for (const template of templates) {
    const pill = el("button", "template-pill");
    pill.type = "button";
    const summary = describeTemplate(template);
    pill.title = summary;
    pill.setAttribute("aria-label", `Use template ${template.name}`);
    pill.append(el("span", "template-pill-name", template.name));
    if (summary !== template.name) {
      pill.append(el("span", "template-pill-meta", summary));
    }
    pill.addEventListener("click", () => applySessionTemplate(template));
    row.append(pill);
  }
  row.append(buildSaveTemplateButton());
  return row;
}

export function renderNewSessionView(container: HTMLElement): void {
  const wrap = el("div", "new-session-wrap");

  const top = buildViewHeader({
    title: "What should OpenCode do?",
    titleClassName: "new-session-heading",
    backLabel: getBackTargetLabel(),
    onBack: navigateBack,
  });

  const promptArea = el("textarea", "textarea new-session-textarea");
  promptArea.placeholder = "Describe the task… (Enter to start, Shift+Enter for newline)";
  promptArea.value = state.newPrompt;
  promptArea.addEventListener("input", () => {
    state.newPrompt = promptArea.value;
    autoGrow(promptArea);
  });
  promptArea.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && !state.loading) {
      ev.preventDefault();
      void handleCreateSession(true);
    }
  });

  const presets = buildPromptPresetChips((preset) => {
    state.newPrompt = preset.prompt;
    promptArea.value = preset.prompt;
    if (preset.permission_mode) {
      state.newPermissionMode = preset.permission_mode;
    }
    requestRender();
  });

  const defaultHint = state.bridgeDefaults.default_model
    ? `Default (${state.bridgeDefaults.default_model})`
    : `Native (${state.modelsData?.default_model ?? "auto"})`;

  const templateRow = buildTemplatePillRow();
  const chipsRow = el("div", "composer-chips");
  const leftChips = el("div", "inline-bar");
  leftChips.append(
    buildWorkspaceChip(),
    buildModelChip(
      state.newSel,
      (next) => {
        state.newSel = next;
        state.newSelFromCard = true;
        requestRender();
      },
      { allowInherit: true, inheritLabel: defaultHint, placement: "down" },
    ),
    buildPermissionChip(),
  );

  const startBtn = el("button", "btn btn-primary", state.loading ? "Starting…" : "Start");
  startBtn.type = "button";
  startBtn.disabled = state.loading;
  startBtn.addEventListener("click", () => void handleCreateSession(true));

  chipsRow.append(leftChips, startBtn);

  const optionsDetails = document.createElement("details");
  optionsDetails.className = "step";
  const optionsSummary = document.createElement("summary");
  optionsSummary.textContent = "Options";
  optionsDetails.append(optionsSummary);

  const optionsBody = el("div", "step-body");
  const titleLabel = el("label", "field-label", "Session title (optional)");
  const titleInput = el("input", "input");
  titleInput.placeholder = "Leave empty for automatic title…";
  titleInput.value = state.newTitle;
  titleInput.addEventListener("input", () => {
    state.newTitle = titleInput.value;
  });
  titleLabel.append(titleInput);

  const optsRow = el("div", "row");
  optsRow.append(
    buildAgentChip(
      state.newSel,
      (next) => {
        state.newSel = next;
        state.newSelFromCard = true;
        requestRender();
      },
      { inheritLabel: "Default agent", placement: "down" },
    ),
  );
  const emptyBtn = el("button", "btn btn-sm btn-ghost", "Create empty session");
  emptyBtn.type = "button";
  emptyBtn.disabled = state.loading;
  emptyBtn.addEventListener("click", () => void handleCreateSession(false));
  optsRow.append(emptyBtn);

  optionsBody.append(titleLabel, optsRow);
  optionsDetails.append(optionsBody);

  wrap.append(top, presets, templateRow, promptArea, chipsRow, optionsDetails);
  container.append(wrap);

  setTimeout(() => {
    if (promptArea.isConnected && document.activeElement !== titleInput) {
      promptArea.focus();
    }
  }, 0);
}
