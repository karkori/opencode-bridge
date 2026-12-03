import { saveBridgeDefaults } from "../api";
import { buildModelSelectorGrid } from "../components/model-selector";
import { el, formatCompactTokens, formatCostUsd } from "../dom";
import { composeModelString, parseModelString, requestRender, state } from "../state";
import type { ModelsData } from "../types";

function renderDefaultsCard(data: ModelsData): HTMLElement {
  const defCard = el("div", "card card-highlight");
  const defHeader = el("div", "row");
  defHeader.append(el("span", "title-text", "★ Default for New Antigravity Sessions"));
  defHeader.append(
    el(
      "span",
      "pill pill-idle",
      state.savingDefaults
        ? "Saving…"
        : (state.bridgeDefaults.default_model ?? `Native (${data.default_model ?? "auto"})`),
    ),
  );
  defCard.append(
    defHeader,
    el(
      "div",
      "muted",
      "Changes auto-save immediately and pre-fill New Session & new Antigravity delegations.",
    ),
  );

  defCard.append(
    buildModelSelectorGrid(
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
      { allowInherit: true, inheritLabel: `(OpenCode native: ${data.default_model ?? "auto"})` },
    ),
  );

  const permRow = el("div", "row");
  const permSelect = el("select", "select");
  for (const mode of ["safe", "readonly"] as const) {
    const opt = el(
      "option",
      undefined,
      mode === "safe"
        ? "Permission: safe (workspace edits allowed)"
        : "Permission: readonly (reviews only)",
    );
    opt.value = mode;
    permSelect.append(opt);
  }
  permSelect.value = state.defaultsDraft.permissionMode;
  permSelect.addEventListener("change", () => {
    const nextPerm = permSelect.value === "readonly" ? "readonly" : "safe";
    state.defaultsDraft.permissionMode = nextPerm;
    void saveBridgeDefaults({ default_permission_mode: nextPerm });
  });

  const clearBtn = el("button", "btn btn-sm", "Reset Native");
  clearBtn.disabled = state.savingDefaults;
  clearBtn.addEventListener("click", () => {
    void saveBridgeDefaults({
      default_model: null,
      default_agent: null,
      default_permission_mode: null,
    });
  });

  permRow.append(permSelect, clearBtn);
  defCard.append(permRow);
  return defCard;
}

export function renderModelCardsInto(listContainer: HTMLElement, data: ModelsData): void {
  listContainer.replaceChildren();
  const q = state.modelSearch.trim().toLowerCase();
  const filtered = data.models.filter((m) => {
    if (state.providerFilter && m.provider !== state.providerFilter) return false;
    if (q && !m.model.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q)) return false;
    return true;
  });

  if (filtered.length === 0) {
    listContainer.append(el("div", "empty-state", "No models match your filter."));
    return;
  }

  const pinnedParsed = parseModelString(state.bridgeDefaults.default_model);

  for (const m of filtered) {
    const chosenVariant =
      state.cardVariantSelection[m.model] ??
      (pinnedParsed.model === m.model ? pinnedParsed.variant : "");
    const candidateSpec = chosenVariant ? `${m.model}#${chosenVariant}` : m.model;
    const isPinnedExact = state.bridgeDefaults.default_model === candidateSpec;

    const card = el("div", isPinnedExact ? "card card-highlight" : "card");
    const header = el("div", "row");
    const titleWrap = el("div");
    titleWrap.append(el("span", "title-text mono", m.model));
    const badges = el("div", "chip-row");
    if (isPinnedExact) {
      badges.append(el("span", "pill pill-idle", "★ Active Default"));
    } else if (m.model === data.default_model) {
      badges.append(el("span", "pill", "OpenCode native"));
    }
    header.append(titleWrap, badges);

    const line = el("div", "meta-line");
    line.append(
      el(
        "span",
        undefined,
        `${m.name} • ctx ${formatCompactTokens(m.context_limit)} / out ${formatCompactTokens(m.output_limit)}`,
      ),
    );
    card.append(header, line);

    if (m.variants.length > 0) {
      const chipRow = el("div", "chip-row");
      chipRow.append(el("span", "muted", "Effort:"));
      const defChip = el("button", `chip${chosenVariant === "" ? " active" : ""}`, "default");
      defChip.addEventListener("click", () => {
        state.cardVariantSelection[m.model] = "";
        renderModelCardsInto(listContainer, data);
      });
      chipRow.append(defChip);

      for (const v of m.variants) {
        const chip = el("button", `chip${chosenVariant === v ? " active" : ""}`, v);
        chip.addEventListener("click", () => {
          state.cardVariantSelection[m.model] = v;
          renderModelCardsInto(listContainer, data);
        });
        chipRow.append(chip);
      }
      card.append(chipRow);
    }

    const actions = el("div", "row");
    const pinBtn = el(
      "button",
      isPinnedExact ? "btn btn-sm btn-success" : "btn btn-sm",
      isPinnedExact ? "★ Pinned as Default" : "Pin as Default",
    );
    pinBtn.disabled = state.savingDefaults || isPinnedExact;
    pinBtn.addEventListener("click", () => {
      void saveBridgeDefaults({ default_model: candidateSpec });
    });

    const startBtn = el("button", "btn btn-sm btn-primary", "New Session →");
    startBtn.addEventListener("click", () => {
      state.newSel = {
        provider: m.provider,
        model: m.model,
        variant: chosenVariant,
        agent: state.bridgeDefaults.default_agent ?? "",
      };
      state.newSelFromCard = true;
      state.tab = "new";
      requestRender();
    });

    actions.append(pinBtn, startBtn);
    card.append(actions);
    listContainer.append(card);
  }
}

export function renderModelsView(container: HTMLElement): void {
  const data = state.modelsData;
  if (!data) {
    container.append(
      el("div", "empty-state", state.loading ? "Loading models…" : "No model data."),
    );
    return;
  }

  container.append(renderDefaultsCard(data));

  const modelListContainer = el("div", "workspace-cards");
  const toolbar = el("div", "toolbar");
  const search = el("input", "input input-grow");
  search.type = "search";
  search.placeholder = "Search models…";
  search.value = state.modelSearch;
  search.addEventListener("input", () => {
    state.modelSearch = search.value;
    renderModelCardsInto(modelListContainer, data);
  });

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
  providerSelect.addEventListener("change", () => {
    state.providerFilter = providerSelect.value;
    renderModelCardsInto(modelListContainer, data);
  });

  toolbar.append(search, providerSelect);
  const quotaCard = renderUsageLimitsCard(data);
  if (quotaCard) container.append(quotaCard);
  container.append(toolbar, renderPresetsManagerCard(), modelListContainer);
  renderModelCardsInto(modelListContainer, data);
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
      el("span", "pill", `Streak: ${stats.streak_days}d`),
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

function renderPresetsManagerCard(): HTMLElement {
  const card = el("div", "card");
  card.append(el("div", "title-text", "Quick Prompt Presets"));
  const custom = state.bridgeDefaults.prompt_presets ?? [];

  if (custom.length > 0) {
    const list = el("div", "chip-row");
    for (const preset of custom) {
      const removeBtn = el("button", "chip", `${preset.label} ✕`);
      removeBtn.title = `Remove preset: ${preset.prompt}`;
      removeBtn.disabled = state.savingDefaults;
      removeBtn.addEventListener("click", () => {
        const next = custom.filter((p) => p.id !== preset.id);
        void saveBridgeDefaults({ prompt_presets: next.length > 0 ? next : null });
      });
      list.append(removeBtn);
    }
    card.append(list);
  } else {
    card.append(
      el("div", "muted", "No custom presets yet. Built-in presets are always available."),
    );
  }

  const row = el("div", "toolbar");
  const labelInput = el("input", "input");
  labelInput.placeholder = "Preset label…";
  labelInput.value = state.presetLabelDraft;
  labelInput.addEventListener("input", () => {
    state.presetLabelDraft = labelInput.value;
  });

  const promptInput = el("input", "input input-grow");
  promptInput.placeholder = "Preset prompt text…";
  promptInput.value = state.presetPromptDraft;
  promptInput.addEventListener("input", () => {
    state.presetPromptDraft = promptInput.value;
  });

  const addBtn = el("button", "btn btn-sm btn-primary", "Add Preset");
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

  row.append(labelInput, promptInput, addBtn);
  card.append(row);
  return card;
}
