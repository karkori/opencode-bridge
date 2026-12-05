import { saveBridgeDefaults } from "../api";
import { buildAgentChip, buildModelChip } from "../components/model-picker";
import { BUILTIN_PROMPT_PRESETS } from "../components/prompt-presets";
import { buildViewHeader } from "../components/view-header";
import { el, formatCompactTokens, formatCostUsd } from "../dom";
import { getBackTargetLabel, navigateBack, navigateTo } from "../router";
import { composeModelString, parseModelString, state } from "../state";
import type { ModelsData } from "../types";

function renderDefaultsCard(data: ModelsData): HTMLElement {
  const card = el("div", "card");
  const header = el("div", "row");
  header.append(el("span", "title-text", "Defaults for new sessions"));
  header.append(
    el(
      "span",
      "pill pill-idle",
      state.savingDefaults
        ? "Saving…"
        : (state.bridgeDefaults.default_model ?? `Native (${data.default_model ?? "auto"})`),
    ),
  );
  card.append(header);

  const modelRow = el("div", "settings-row");
  modelRow.append(
    el("span", "muted", "Model"),
    buildModelChip(
      state.defaultsDraft,
      (next) => {
        state.defaultsDraft = { ...state.defaultsDraft, ...next };
        const modelSpec = composeModelString(state.defaultsDraft);
        void saveBridgeDefaults({
          default_model: modelSpec || null,
          default_agent: state.defaultsDraft.agent || null,
          default_permission_mode: state.defaultsDraft.permissionMode,
        });
      },
      { allowInherit: true, inheritLabel: `Native (${data.default_model ?? "auto"})` },
    ),
  );

  const agentRow = el("div", "settings-row");
  agentRow.append(
    el("span", "muted", "Agent"),
    buildAgentChip(
      state.defaultsDraft,
      (next) => {
        state.defaultsDraft = { ...state.defaultsDraft, ...next };
        void saveBridgeDefaults({
          default_agent: state.defaultsDraft.agent || null,
        });
      },
      { inheritLabel: "Default agent" },
    ),
  );

  const permRow = el("div", "settings-row");
  permRow.append(el("span", "muted", "Permission"));
  const seg = el("div", "inline-bar");
  for (const mode of ["safe", "readonly"] as const) {
    const active = state.defaultsDraft.permissionMode === mode;
    const btn = el(
      "button",
      `chip${active ? " active" : ""}`,
      mode === "safe" ? "Safe" : "Read-only",
    );
    btn.type = "button";
    btn.addEventListener("click", () => {
      state.defaultsDraft.permissionMode = mode;
      void saveBridgeDefaults({ default_permission_mode: mode });
    });
    seg.append(btn);
  }
  permRow.append(seg);

  const resetBtn = el("button", "btn btn-sm btn-ghost", "Reset to OpenCode native");
  resetBtn.type = "button";
  resetBtn.disabled = state.savingDefaults;
  resetBtn.addEventListener("click", () => {
    void saveBridgeDefaults({
      default_model: null,
      default_agent: null,
      default_permission_mode: null,
    });
  });

  card.append(modelRow, agentRow, permRow, resetBtn);
  return card;
}

function renderPresetsCard(): HTMLElement {
  const card = el("div", "card");
  card.append(el("div", "title-text", "Prompt presets"));

  const builtInRow = el("div", "chip-row");
  for (const p of BUILTIN_PROMPT_PRESETS) {
    const chip = el("span", "pill muted", p.label);
    chip.title = p.prompt;
    builtInRow.append(chip);
  }
  card.append(builtInRow);

  const custom = state.bridgeDefaults.prompt_presets ?? [];
  for (const preset of custom) {
    const row = el("div", "preset-row");
    const info = el("div", "preset-info");
    info.append(
      el("span", "preset-label", preset.label),
      el("span", "muted preset-preview", preset.prompt),
    );
    const removeBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
    removeBtn.type = "button";
    removeBtn.title = "Remove preset";
    removeBtn.disabled = state.savingDefaults;
    removeBtn.addEventListener("click", () => {
      const next = custom.filter((p) => p.id !== preset.id);
      void saveBridgeDefaults({ prompt_presets: next.length > 0 ? next : null });
    });
    row.append(info, removeBtn);
    card.append(row);
  }

  const labelInput = el("input", "input");
  labelInput.placeholder = "Preset label…";
  labelInput.value = state.presetLabelDraft;
  labelInput.addEventListener("input", () => {
    state.presetLabelDraft = labelInput.value;
  });

  const promptInput = el("textarea", "textarea");
  promptInput.rows = 2;
  promptInput.placeholder = "Preset prompt text…";
  promptInput.value = state.presetPromptDraft;
  promptInput.addEventListener("input", () => {
    state.presetPromptDraft = promptInput.value;
  });

  const addBtn = el("button", "btn btn-sm btn-primary", "Add");
  addBtn.type = "button";
  addBtn.disabled = state.savingDefaults;
  addBtn.addEventListener("click", () => {
    const label = state.presetLabelDraft.trim();
    const prompt = state.presetPromptDraft.trim();
    if (!label || !prompt) return;
    const id = `custom-${Date.now()}`;
    state.presetLabelDraft = "";
    state.presetPromptDraft = "";
    void saveBridgeDefaults({ prompt_presets: [...custom, { id, label, prompt }] });
  });

  card.append(labelInput, promptInput, addBtn);
  return card;
}

function renderUsageLimitsCard(data: ModelsData): HTMLElement | null {
  const go = data.usage_limits?.go;
  const stats = data.usage_stats;
  if (!go && !stats) return null;

  const card = el("div", "card");
  const title = data.usage_limits?.workspace_name
    ? `OpenCode Usage & Quota (${data.usage_limits.workspace_name})`
    : "OpenCode Usage & Activity";
  card.append(el("div", "title-text", title));

  const row = el("div", "chip-row");
  if (stats) {
    row.append(
      el("span", "pill", `${stats.sessions} sessions`),
      el("span", "pill", `${stats.prompts} prompts`),
      el("span", "pill", `${formatCompactTokens(stats.total_tokens)} tok`),
      el("span", "pill", formatCostUsd(stats.cost_usd)),
    );
  }
  if (go) {
    const meters = [
      { label: "Rolling", meter: go.rolling },
      { label: "Weekly", meter: go.weekly },
      { label: "Monthly", meter: go.monthly },
    ];
    for (const entry of meters) {
      const cls = entry.meter.limited ? "pill pill-failed" : "pill";
      const pill = el("span", cls, `${entry.label}: ${Math.round(entry.meter.percent)}%`);
      pill.title = `Resets at ${entry.meter.resets_at}`;
      row.append(pill);
    }
  }
  card.append(row);
  return card;
}

function renderCompactModelsList(listEl: HTMLElement, data: ModelsData): void {
  listEl.replaceChildren();
  const q = state.modelSearch.trim().toLowerCase();
  const filtered = data.models.filter((m) => {
    if (state.providerFilter && m.provider !== state.providerFilter) return false;
    if (q) {
      const hay = `${m.model} ${m.name} ${m.provider}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    listEl.append(el("div", "muted", "No matching models."));
    return;
  }

  const pinnedParsed = parseModelString(state.bridgeDefaults.default_model);
  for (const m of filtered) {
    const row = el("div", "model-line");
    const isPinned = pinnedParsed.model === m.model;
    const limits = [
      m.context_limit > 0 ? `ctx ${formatCompactTokens(m.context_limit)}` : "",
      m.output_limit > 0 ? `out ${formatCompactTokens(m.output_limit)}` : "",
    ]
      .filter(Boolean)
      .join("/");

    const info = el("span", "model-line-info");
    info.append(el("span", "mono", m.model));
    if (limits) info.append(el("span", "muted", ` · ${limits}`));

    const actions = el("div", "inline-bar");
    const pinBtn = el("button", "btn btn-sm btn-ghost", isPinned ? "★ Pinned" : "★ Pin");
    pinBtn.type = "button";
    pinBtn.disabled = state.savingDefaults;
    pinBtn.addEventListener("click", () => {
      void saveBridgeDefaults({ default_model: m.model });
    });

    const startBtn = el("button", "btn btn-sm btn-ghost", "Start →");
    startBtn.type = "button";
    startBtn.addEventListener("click", () => {
      state.newSel = {
        provider: m.provider,
        model: m.model,
        variant: m.variants[0] ?? "",
        agent: state.bridgeDefaults.default_agent ?? "",
      };
      state.newSelFromCard = true;
      navigateTo("new");
    });

    actions.append(pinBtn, startBtn);
    row.append(info, actions);
    listEl.append(row);
  }
}

function renderModelsCatalogDetails(data: ModelsData): HTMLElement {
  const det = document.createElement("details");
  det.className = "step";
  const sum = document.createElement("summary");
  sum.textContent = `Models (${data.models.length})`;
  det.append(sum);

  const body = el("div", "step-body");
  const toolbar = el("div", "toolbar");

  const search = el("input", "input input-grow");
  search.type = "search";
  search.placeholder = "Search models…";
  search.value = state.modelSearch;

  const providerSelect = el("select", "select");
  const allOpt = el("option", undefined, `All providers (${data.providers.length})`);
  allOpt.value = "";
  providerSelect.append(allOpt);
  for (const p of data.providers) {
    const opt = el("option", undefined, `${p.id} (${p.activation})`);
    opt.value = p.id;
    providerSelect.append(opt);
  }
  providerSelect.value = state.providerFilter;

  const listEl = el("div", "models-compact-list");
  search.addEventListener("input", () => {
    state.modelSearch = search.value;
    renderCompactModelsList(listEl, data);
  });
  providerSelect.addEventListener("change", () => {
    state.providerFilter = providerSelect.value;
    renderCompactModelsList(listEl, data);
  });

  toolbar.append(search, providerSelect);
  body.append(toolbar, listEl);
  det.append(body);

  renderCompactModelsList(listEl, data);
  return det;
}

export function renderSettingsView(container: HTMLElement): void {
  container.append(
    buildViewHeader({
      title: "Settings & Defaults",
      subtitle: "Models, defaults, prompt presets and workspace usage.",
      backLabel: getBackTargetLabel(),
      onBack: navigateBack,
    }),
  );

  const data = state.modelsData;
  if (!data) {
    container.append(
      el(
        "div",
        "empty-state",
        state.error ? `Could not load settings: ${state.error}` : "Loading settings…",
      ),
    );
    return;
  }

  container.append(renderDefaultsCard(data), renderPresetsCard());
  const usageCard = renderUsageLimitsCard(data);
  if (usageCard) container.append(usageCard);
  container.append(renderModelsCatalogDetails(data));
}
