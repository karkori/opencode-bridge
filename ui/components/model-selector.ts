import { el } from "../dom";
import { state } from "../state";
import type { AgentItem, ModelItem, ModelSelection } from "../types";

export interface ModelSelectorOptions {
  readonly allowInherit?: boolean;
  readonly inheritLabel?: string;
}

function buildProviderSelect(
  sel: ModelSelection,
  providers: ReadonlyArray<{ id: string }>,
  models: readonly ModelItem[],
  onChange: (next: ModelSelection) => void,
  allowInherit: boolean,
): HTMLElement {
  const provLabel = el("label", "field-label", "Provider");
  const provSelect = el("select", "select select-full");
  const allProvOpt = el("option", undefined, allowInherit ? "All / Auto" : "All providers");
  allProvOpt.value = "";
  provSelect.append(allProvOpt);
  for (const p of providers) {
    const opt = el("option", undefined, p.id);
    opt.value = p.id;
    provSelect.append(opt);
  }
  provSelect.value = sel.provider;
  provSelect.addEventListener("change", () => {
    const nextProvider = provSelect.value;
    const filtered = nextProvider ? models.filter((m) => m.provider === nextProvider) : models;
    const keepModel = filtered.some((m) => m.model === sel.model);
    const nextModelItem = keepModel ? filtered.find((m) => m.model === sel.model) : filtered[0];
    onChange({
      ...sel,
      provider: nextProvider,
      model: nextModelItem?.model ?? "",
      variant: nextModelItem?.variants.includes(sel.variant) ? sel.variant : "",
    });
  });
  provLabel.append(provSelect);
  return provLabel;
}

function buildModelSelect(
  sel: ModelSelection,
  models: readonly ModelItem[],
  onChange: (next: ModelSelection) => void,
  options: ModelSelectorOptions,
): HTMLElement {
  const filteredModels = sel.provider ? models.filter((m) => m.provider === sel.provider) : models;
  const modelLabel = el("label", "field-label", "Model");
  const modelSelect = el("select", "select select-full");

  if (options.allowInherit) {
    const inheritOpt = el(
      "option",
      undefined,
      options.inheritLabel ?? "(Use Bridge / OpenCode default)",
    );
    inheritOpt.value = "";
    modelSelect.append(inheritOpt);
  }

  if (sel.model && !filteredModels.some((m) => m.model === sel.model)) {
    const currentOpt = el("option", undefined, `${sel.model} (current)`);
    currentOpt.value = sel.model;
    modelSelect.append(currentOpt);
  }

  for (const m of filteredModels) {
    const shortId = m.model.startsWith(`${m.provider}/`)
      ? m.model.slice(m.provider.length + 1)
      : m.model;
    const label = sel.provider ? shortId : `${m.provider} / ${shortId}`;
    const opt = el("option", undefined, label);
    opt.value = m.model;
    modelSelect.append(opt);
  }
  modelSelect.value = sel.model;
  modelSelect.addEventListener("change", () => {
    const nextModel = modelSelect.value;
    const found = models.find((m) => m.model === nextModel);
    onChange({
      ...sel,
      provider: found?.provider ?? sel.provider,
      model: nextModel,
      variant: found?.variants.includes(sel.variant) ? sel.variant : "",
    });
  });
  modelLabel.append(modelSelect);
  return modelLabel;
}

function buildVariantSelect(
  sel: ModelSelection,
  models: readonly ModelItem[],
  onChange: (next: ModelSelection) => void,
): HTMLElement {
  const selectedModelObj = models.find((m) => m.model === sel.model);
  const variants = selectedModelObj?.variants ?? [];
  const varLabel = el("label", "field-label", "Effort / Variant");
  const varSelect = el("select", "select select-full");
  const defVarOpt = el(
    "option",
    undefined,
    variants.length > 0 ? "(default effort)" : "(no variants)",
  );
  defVarOpt.value = "";
  varSelect.append(defVarOpt);

  if (sel.variant && !variants.includes(sel.variant)) {
    const curVarOpt = el("option", undefined, sel.variant);
    curVarOpt.value = sel.variant;
    varSelect.append(curVarOpt);
  }
  for (const v of variants) {
    const opt = el("option", undefined, v);
    opt.value = v;
    varSelect.append(opt);
  }
  varSelect.value = sel.variant;
  varSelect.disabled = !sel.model || (variants.length === 0 && !sel.variant);
  varSelect.addEventListener("change", () => {
    onChange({ ...sel, variant: varSelect.value });
  });
  varLabel.append(varSelect);
  return varLabel;
}

function buildAgentSelect(
  sel: ModelSelection,
  agents: readonly AgentItem[],
  onChange: (next: ModelSelection) => void,
): HTMLElement {
  const agentLabel = el("label", "field-label", "Agent");
  const agentSelect = el("select", "select select-full");
  const defAgentOpt = el("option", undefined, "(default agent)");
  defAgentOpt.value = "";
  agentSelect.append(defAgentOpt);
  if (sel.agent && !agents.some((a) => a.id === sel.agent)) {
    const curAgentOpt = el("option", undefined, sel.agent);
    curAgentOpt.value = sel.agent;
    agentSelect.append(curAgentOpt);
  }
  for (const a of agents) {
    const opt = el("option", undefined, a.id);
    opt.value = a.id;
    agentSelect.append(opt);
  }
  agentSelect.value = sel.agent;
  agentSelect.addEventListener("change", () => {
    onChange({ ...sel, agent: agentSelect.value });
  });
  agentLabel.append(agentSelect);
  return agentLabel;
}

/**
 * Reusable cascading Provider -> Model -> Effort/Variant -> Agent selector grid.
 */
export function buildModelSelectorGrid(
  sel: ModelSelection,
  onChange: (next: ModelSelection) => void,
  options: ModelSelectorOptions = {},
): HTMLElement {
  const grid = el("div", "selector-grid");
  const models = state.modelsData?.models ?? [];
  const providers = state.modelsData?.providers ?? [];
  const agents = state.modelsData?.agents ?? [];

  grid.append(
    buildProviderSelect(sel, providers, models, onChange, Boolean(options.allowInherit)),
    buildModelSelect(sel, models, onChange, options),
    buildVariantSelect(sel, models, onChange),
    buildAgentSelect(sel, agents, onChange),
  );
  return grid;
}
