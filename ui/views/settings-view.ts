import { app, saveBridgeDefaults } from "../api";
import { buildAgentChip, buildModelChip } from "../components/model-picker";
import { BUILTIN_PROMPT_PRESETS } from "../components/prompt-presets";
import { buildViewHeader } from "../components/view-header";
import {
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
  shortWorkspaceName,
} from "../dom";
import { getBackTargetLabel, navigateBack, navigateTo } from "../router";
import {
  composeModelString,
  extractError,
  getKnownWorkspaces,
  parseModelString,
  requestRender,
  state,
} from "../state";
import type { HealthCheckItem, HealthCheckReport, ModelsData, SessionTemplate } from "../types";

type TemplatePermissionDraft = "inherit" | "safe" | "readonly";

/**
 * `saveBridgeDefaults` owns the defaults patch shape (ui/api/models.ts), which
 * this view does not own. Intersecting keeps the call typed while remaining
 * forward-compatible once the API layer declares `session_templates`.
 */
type DefaultsPatchWithTemplates = Parameters<typeof saveBridgeDefaults>[0] & {
  session_templates?: SessionTemplate[] | null;
};

interface HealthState {
  loading: boolean;
  report: HealthCheckReport | null;
  error: string | null;
}

interface ToolResultLike {
  readonly structuredContent?: unknown;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}

let templateNameDraft = "";
let templateCwdDraft = "";
let templateModelDraft = "";
let templateAgentDraft = "";
let templatePermissionDraft: TemplatePermissionDraft = "inherit";

let healthState: HealthState = { loading: false, report: null, error: null };
let healthGeneration = 0;

const MAX_SESSION_TEMPLATES = 20;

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

function readSessionTemplates(data: ModelsData): SessionTemplate[] {
  // `state.bridgeDefaults` is the live copy (kept fresh by saveBridgeDefaults
  // and loadModels); fall back to the last models payload for first paint.
  return state.bridgeDefaults.session_templates ?? data.bridge_defaults?.session_templates ?? [];
}

function persistSessionTemplates(next: SessionTemplate[]): void {
  const patch: DefaultsPatchWithTemplates = {
    session_templates: next.length > 0 ? next : null,
  };
  void saveBridgeDefaults(patch).then(() => {
    if (state.error) return;
    // Until the daemon echoes templates back, mirror locally so the list and
    // the `+ New` pills update immediately.
    if (!Array.isArray(state.bridgeDefaults.session_templates)) {
      state.bridgeDefaults = { ...state.bridgeDefaults, session_templates: next };
      requestRender();
    }
  });
}

function buildTemplateDatalists(data: ModelsData): DocumentFragment {
  const fragment = document.createDocumentFragment();

  const cwdList = el("datalist");
  cwdList.id = "template-cwd-options";
  for (const workspace of getKnownWorkspaces()) {
    const option = el("option");
    option.value = workspace.cwd;
    option.label = workspace.label;
    cwdList.append(option);
  }

  const modelList = el("datalist");
  modelList.id = "template-model-options";
  for (const model of data.models) {
    const option = el("option");
    option.value = model.model;
    option.label = model.name;
    modelList.append(option);
  }

  const agentList = el("datalist");
  agentList.id = "template-agent-options";
  for (const agent of data.agents ?? []) {
    const option = el("option");
    option.value = agent.id;
    option.label = agent.name;
    agentList.append(option);
  }

  fragment.append(cwdList, modelList, agentList);
  return fragment;
}

function permissionLabel(mode: SessionTemplate["permission_mode"]): string {
  return mode === "readonly" ? "Read-only" : "Safe";
}

function buildTemplateRow(template: SessionTemplate, all: SessionTemplate[]): HTMLElement {
  const row = el("div", "template-card");

  const main = el("div", "template-card-main");
  main.append(el("div", "template-card-title", template.name));

  const meta = el("div", "template-card-meta");
  if (template.cwd) {
    const cwdPill = el("span", "pill mono", shortWorkspaceName(template.cwd));
    cwdPill.title = template.cwd;
    meta.append(cwdPill);
  }
  if (template.model) {
    meta.append(el("span", "pill mono", template.model));
  }
  if (template.agent) {
    meta.append(el("span", "pill", `agent: ${template.agent}`));
  }
  if (template.permission_mode) {
    meta.append(
      el(
        "span",
        template.permission_mode === "readonly" ? "pill" : "pill pill-idle",
        permissionLabel(template.permission_mode),
      ),
    );
  }
  if (meta.childElementCount > 0) main.append(meta);

  const actions = el("div", "template-card-actions");
  const removeBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
  removeBtn.type = "button";
  removeBtn.title = `Delete template "${template.name}"`;
  removeBtn.setAttribute("aria-label", `Delete template ${template.name}`);
  removeBtn.disabled = state.savingDefaults;
  removeBtn.addEventListener("click", () => {
    persistSessionTemplates(all.filter((entry) => entry.id !== template.id));
  });
  actions.append(removeBtn);

  row.append(main, actions);
  return row;
}

function buildTemplateForm(templates: SessionTemplate[]): HTMLElement {
  const form = el("div", "template-card-form");

  form.append(el("div", "section-label", "New template"));

  const atCapacity = templates.length >= MAX_SESSION_TEMPLATES;

  const nameInput = el("input", "input");
  nameInput.placeholder = "Template name (required)…";
  nameInput.value = templateNameDraft;
  nameInput.maxLength = 80;
  nameInput.setAttribute("aria-label", "Template name");
  nameInput.addEventListener("input", () => {
    templateNameDraft = nameInput.value;
  });

  const cwdInput = el("input", "input mono");
  cwdInput.placeholder = "Workspace cwd (optional)…";
  cwdInput.value = templateCwdDraft;
  cwdInput.maxLength = 1024;
  cwdInput.setAttribute("list", "template-cwd-options");
  cwdInput.setAttribute("aria-label", "Template workspace cwd");
  cwdInput.addEventListener("input", () => {
    templateCwdDraft = cwdInput.value;
  });

  const modelInput = el("input", "input mono");
  modelInput.placeholder = "Model provider/model[#variant] (optional)…";
  modelInput.value = templateModelDraft;
  modelInput.maxLength = 200;
  modelInput.setAttribute("list", "template-model-options");
  modelInput.setAttribute("aria-label", "Template model");
  modelInput.addEventListener("input", () => {
    templateModelDraft = modelInput.value;
  });

  const agentInput = el("input", "input mono");
  agentInput.placeholder = "Agent (optional)…";
  agentInput.value = templateAgentDraft;
  agentInput.maxLength = 80;
  agentInput.setAttribute("list", "template-agent-options");
  agentInput.setAttribute("aria-label", "Template agent");
  agentInput.addEventListener("input", () => {
    templateAgentDraft = agentInput.value;
  });

  const permSelect = el("select", "select");
  permSelect.setAttribute("aria-label", "Template permission mode");
  const permChoices: Array<{ value: TemplatePermissionDraft; label: string }> = [
    { value: "inherit", label: "Permission: Bridge default" },
    { value: "safe", label: "Permission: Safe" },
    { value: "readonly", label: "Permission: Read-only" },
  ];
  for (const choice of permChoices) {
    const option = el("option", undefined, choice.label);
    option.value = choice.value;
    permSelect.append(option);
  }
  permSelect.value = templatePermissionDraft;
  permSelect.addEventListener("change", () => {
    templatePermissionDraft =
      permSelect.value === "safe" || permSelect.value === "readonly" ? permSelect.value : "inherit";
  });

  const addBtn = el("button", "btn btn-sm btn-primary", "Save template");
  addBtn.type = "button";
  addBtn.disabled = state.savingDefaults || atCapacity;
  if (atCapacity) addBtn.title = `Maximum of ${MAX_SESSION_TEMPLATES} session templates saved.`;
  addBtn.addEventListener("click", () => {
    const name = templateNameDraft.trim();
    if (!name) {
      nameInput.focus();
      return;
    }
    const template: SessionTemplate = { id: `tpl-${Date.now()}`, name };
    const cwd = templateCwdDraft.trim();
    if (cwd) template.cwd = cwd;
    const model = templateModelDraft.trim();
    if (model) template.model = model;
    const agent = templateAgentDraft.trim();
    if (agent) template.agent = agent;
    if (templatePermissionDraft !== "inherit") {
      template.permission_mode = templatePermissionDraft;
    }

    templateNameDraft = "";
    templateCwdDraft = "";
    templateModelDraft = "";
    templateAgentDraft = "";
    templatePermissionDraft = "inherit";

    persistSessionTemplates([...templates, template]);
  });

  form.append(nameInput, cwdInput, modelInput, agentInput, permSelect, addBtn);
  return form;
}

function renderTemplatesCard(data: ModelsData): HTMLElement {
  const card = el("div", "card");
  card.append(
    el("div", "title-text", "Session templates"),
    el(
      "div",
      "muted",
      "Reusable workspace, model, agent and permission presets for the + New form.",
    ),
  );

  const templates = readSessionTemplates(data);
  if (templates.length === 0) {
    card.append(el("div", "empty-state empty-state-compact", "No templates saved yet."));
  } else {
    const list = el("div", "template-card-list");
    for (const template of templates) {
      list.append(buildTemplateRow(template, templates));
    }
    card.append(list);
  }

  card.append(buildTemplateForm(templates));
  card.append(buildTemplateDatalists(data));
  return card;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseHealthCheckItem(value: unknown): HealthCheckItem | null {
  const record = asRecord(value);
  if (!record) return null;
  const name = asText(record["name"]);
  const status = record["status"];
  if (!name || (status !== "ok" && status !== "warn" && status !== "fail")) return null;

  const item: HealthCheckItem = {
    name,
    status,
    detail: asText(record["detail"]) ?? "",
  };
  const duration = asFiniteNumber(record["duration_ms"] ?? record["durationMs"]);
  if (duration !== undefined) item.duration_ms = Math.max(0, Math.round(duration));
  return item;
}

function parseHealthReport(value: unknown): HealthCheckReport | null {
  const root = asRecord(value);
  if (!root) return null;

  const nested = asRecord(root["health"]) ?? asRecord(root["report"]);
  const source = nested && Array.isArray(nested["checks"]) ? nested : root;
  const rawChecks = source["checks"];
  if (!Array.isArray(rawChecks)) return null;

  const checks = rawChecks
    .map((entry) => parseHealthCheckItem(entry))
    .filter((entry): entry is HealthCheckItem => entry !== null);
  if (checks.length === 0 && rawChecks.length > 0) return null;

  const everyCheckOk = checks.every((check) => check.status === "ok");
  const generatedAt =
    asText(source["generated_at"] ?? source["generatedAt"]) ?? new Date().toISOString();
  return {
    ok: typeof source["ok"] === "boolean" ? source["ok"] : everyCheckOk,
    version: asText(source["version"]) ?? "unknown",
    platform: asText(source["platform"]) ?? "unknown",
    node_version: asText(source["node_version"] ?? source["nodeVersion"]) ?? "unknown",
    data_dir: asText(source["data_dir"] ?? source["dataDir"]) ?? "unknown",
    checks,
    generated_at: generatedAt,
  };
}

function extractHealthPayload(result: ToolResultLike): unknown {
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    return result.structuredContent;
  }
  const text = result.content?.find((entry) => entry.type === "text" && entry.text)?.text;
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function runHealthDiagnostics(): Promise<void> {
  if (healthState.loading) return;
  const generation = ++healthGeneration;
  healthState = { loading: true, error: null, report: healthState.report };
  requestRender();

  try {
    const result = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "health" },
    });
    if (generation !== healthGeneration) return;
    const error = extractError(result);
    if (error) {
      healthState = { loading: false, error, report: healthState.report };
    } else {
      const report = parseHealthReport(extractHealthPayload(result));
      healthState = {
        loading: false,
        error: report ? null : "Diagnostics returned an unexpected payload.",
        report,
      };
    }
  } catch (error) {
    if (generation !== healthGeneration) return;
    healthState = {
      loading: false,
      error: error instanceof Error ? error.message : String(error),
      report: healthState.report,
    };
  }
  requestRender();
}

function buildHealthMetaRow(label: string, value: string): HTMLElement {
  const item = el("div", "health-check-meta-item");
  item.append(
    el("span", "health-check-meta-label", label),
    el("span", "health-check-meta-value mono", value),
  );
  return item;
}

function renderHealthCard(): HTMLElement {
  const card = el("div", "card");

  const header = el("div", "row");
  const heading = el("div", "health-check-heading");
  heading.append(
    el("span", "title-text", "Bridge health / Doctor"),
    el("span", "muted", "Checks the bridge, daemon discovery, jobs and data directory."),
  );
  header.append(heading);

  const runBtn = el(
    "button",
    "btn btn-sm btn-ghost",
    healthState.loading ? "Running…" : "Run diagnostics",
  );
  runBtn.type = "button";
  runBtn.disabled = healthState.loading;
  runBtn.setAttribute("aria-busy", healthState.loading ? "true" : "false");
  runBtn.addEventListener("click", () => void runHealthDiagnostics());
  header.append(runBtn);
  card.append(header);

  if (healthState.loading) {
    card.append(el("div", "health-check-loading", "Running diagnostics…"));
  } else if (healthState.error) {
    card.append(el("div", "banner banner-error", healthState.error));
  }

  const report = healthState.report;
  if (!report) {
    if (!healthState.loading) card.append(el("div", "muted", "No diagnostics run yet."));
    return card;
  }

  const okCount = report.checks.filter((check) => check.status === "ok").length;
  const warnCount = report.checks.filter((check) => check.status === "warn").length;
  const failCount = report.checks.filter((check) => check.status === "fail").length;
  const overall = failCount > 0 ? "fail" : warnCount > 0 || !report.ok ? "warn" : "ok";
  const overallLabel = overall === "ok" ? "Healthy" : overall === "warn" ? "Degraded" : "Failing";

  const summary = el("div", "health-check-summary");
  summary.append(
    el("span", `health-check-badge is-${overall}`, overallLabel),
    el("span", "muted", `${okCount} ok · ${warnCount} warn · ${failCount} fail`),
  );
  card.append(summary);

  const meta = el("div", "health-check-meta");
  meta.append(
    buildHealthMetaRow("Version", report.version),
    buildHealthMetaRow("Platform", report.platform),
    buildHealthMetaRow("Node", report.node_version),
    buildHealthMetaRow("Data dir", report.data_dir),
    buildHealthMetaRow("Generated", formatRelativeTime(report.generated_at)),
  );
  card.append(meta);

  if (report.checks.length === 0) {
    card.append(el("div", "muted", "The report did not include individual checks."));
    return card;
  }

  const list = el("ul", "health-check-list");
  for (const check of report.checks) {
    const item = el("li", "health-check-item");
    const top = el("div", "health-check-item-top");
    top.append(
      el("span", `health-check-badge is-${check.status}`, check.status),
      el("span", "health-check-name", check.name),
    );
    if (check.duration_ms !== undefined) {
      top.append(el("span", "health-check-duration mono", `${check.duration_ms} ms`));
    }
    item.append(top);
    if (check.detail) item.append(el("p", "health-check-detail", check.detail));
    list.append(item);
  }
  card.append(list);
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
      subtitle: "Models, defaults, session templates, bridge health and workspace usage.",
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

  container.append(
    renderDefaultsCard(data),
    renderTemplatesCard(data),
    renderHealthCard(),
    renderPresetsCard(),
  );
  const usageCard = renderUsageLimitsCard(data);
  if (usageCard) container.append(usageCard);
  container.append(renderModelsCatalogDetails(data));
}
