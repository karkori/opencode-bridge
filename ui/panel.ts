import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

interface SessionSummary {
  session_id: string;
  title: string;
  status: "running" | "idle" | "failed" | "interrupted";
  cwd: string;
  model?: string;
  agent?: string;
  updated_at: string;
  created_at: string;
}

interface CompactMessage {
  id: string;
  role: "user" | "assistant" | "shell" | "compaction";
  text: string;
  truncated: boolean;
  model?: string;
  agent?: string;
  tools_used?: string[];
  created_at: string;
}

interface CompactDiffFile {
  file: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
  patch?: string;
  truncated?: boolean;
}

interface CompactDiffSummary {
  files_changed: number;
  total_additions: number;
  total_deletions: number;
  truncated: boolean;
  files: CompactDiffFile[];
}

interface SessionStatusData {
  session_id: string;
  title: string;
  cwd: string;
  status: "running" | "idle" | "failed" | "interrupted";
  model?: string;
  agent?: string;
  updated_at: string;
  pending_permissions: Array<{ id: string; action: string; resources: string[] }>;
  recent_messages: CompactMessage[];
  diff?: CompactDiffSummary;
}

interface ModelItem {
  model: string;
  provider: string;
  name: string;
  status: string;
  variants: string[];
  context_limit: number;
  output_limit: number;
}

interface ModelsData {
  cwd: string;
  default_model?: string;
  providers: Array<{ id: string; name: string; activation: string }>;
  models: ModelItem[];
  filtered_out_count: number;
  agents?: Array<{ id: string; name: string; mode: string; description?: string }>;
}

interface SessionsData {
  active_count: number;
  sessions: SessionSummary[];
}

type ActiveTab = "sessions" | "models" | "new";

interface UiState {
  tab: ActiveTab;
  loading: boolean;
  error: string | null;
  notice: string | null;
  sessions: SessionSummary[];
  activeCount: number;
  searchQuery: string;
  selectedSessionId: string | null;
  sessionDetail: SessionStatusData | null;
  promptDraft: string;
  promptModel: string;
  sendingPrompt: boolean;
  modelsData: ModelsData | null;
  providerFilter: string;
  modelSearch: string;
  newCwd: string;
  newTitle: string;
  newModel: string;
  newPermissionMode: "safe" | "readonly";
  canMessageHost: boolean;
}

const state: UiState = {
  tab: "sessions",
  loading: true,
  error: null,
  notice: null,
  sessions: [],
  activeCount: 0,
  searchQuery: "",
  selectedSessionId: null,
  sessionDetail: null,
  promptDraft: "",
  promptModel: "",
  sendingPrompt: false,
  modelsData: null,
  providerFilter: "",
  modelSearch: "",
  newCwd: "",
  newTitle: "",
  newModel: "",
  newPermissionMode: "safe",
  canMessageHost: false,
};

const app = new App({ name: "OpenCode Bridge", version: "0.1.0" }, {});

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}

function extractError(result: { isError?: boolean; content?: Array<{ type: string; text?: string }> }): string | null {
  if (!result.isError) return null;
  const text = result.content?.find((c) => c.type === "text" && c.text)?.text;
  return text ?? "Tool call failed";
}

async function refreshSessions(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "opencode_list_sessions",
      arguments: {
        limit: 20,
        ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      applySessionsPayload(res.structuredContent as unknown as SessionsData);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

function applySessionsPayload(payload: SessionsData): void {
  state.sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  state.activeCount = typeof payload.active_count === "number" ? payload.active_count : 0;
  if (!state.newCwd && state.sessions[0]?.cwd) {
    state.newCwd = state.sessions[0].cwd;
  }
}

async function openSessionDetail(sessionId: string): Promise<void> {
  state.selectedSessionId = sessionId;
  state.loading = true;
  state.error = null;
  state.notice = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "opencode_session_status",
      arguments: { session_id: sessionId, messages_limit: 8, include_diff: true },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.sessionDetail = res.structuredContent as unknown as SessionStatusData;
      if (!state.promptModel && state.sessionDetail.model) {
        state.promptModel = state.sessionDetail.model;
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

async function loadModels(): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const args: Record<string, unknown> = { include_agents: true };
    if (state.newCwd.trim()) args["cwd"] = state.newCwd.trim();
    const res = await app.callServerTool({ name: "opencode_list_models", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.modelsData = res.structuredContent as unknown as ModelsData;
      if (!state.newCwd && state.modelsData.cwd) {
        state.newCwd = state.modelsData.cwd;
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

async function handleSendPrompt(): Promise<void> {
  if (!state.selectedSessionId || !state.promptDraft.trim() || state.sendingPrompt) return;
  state.sendingPrompt = true;
  state.error = null;
  state.notice = "Sending prompt to OpenCode…";
  render();
  try {
    const args: Record<string, unknown> = {
      session_id: state.selectedSessionId,
      prompt: state.promptDraft.trim(),
      include_diff: true,
    };
    if (state.promptModel.trim()) {
      args["model"] = state.promptModel.trim();
    }
    const res = await app.callServerTool({ name: "opencode_prompt", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
    } else {
      const payload = res.structuredContent as Record<string, unknown> | undefined;
      const status = typeof payload?.["status"] === "string" ? payload["status"] : "completed";
      state.promptDraft = "";
      state.notice =
        status === "running"
          ? "OpenCode is still processing in the background. Click Refresh to check progress."
          : `Prompt finished (${status}).`;
      await openSessionDetail(state.selectedSessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.sendingPrompt = false;
    render();
  }
}

async function handleForkSession(sessionId: string): Promise<void> {
  state.loading = true;
  state.error = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "opencode_fork_session",
      arguments: { session_id: sessionId },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      const payload = res.structuredContent as Record<string, unknown> | undefined;
      const forkedId = typeof payload?.["session_id"] === "string" ? payload["session_id"] : null;
      if (forkedId) {
        state.notice = `Forked into ${forkedId}`;
        await refreshSessions();
        await openSessionDetail(forkedId);
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

async function handleAbortSession(sessionId: string): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_abort",
      arguments: { session_id: sessionId },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.notice = `Abort requested for ${sessionId}.`;
      await openSessionDetail(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  render();
}

async function handleCreateSession(): Promise<void> {
  if (!state.newCwd.trim() || !state.newTitle.trim()) {
    state.error = "Workspace directory (cwd) and title are required.";
    render();
    return;
  }
  state.loading = true;
  state.error = null;
  render();
  try {
    const args: Record<string, unknown> = {
      cwd: state.newCwd.trim(),
      title: state.newTitle.trim(),
      permission_mode: state.newPermissionMode,
    };
    if (state.newModel.trim()) args["model"] = state.newModel.trim();
    const res = await app.callServerTool({ name: "opencode_create_session", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      const payload = res.structuredContent as Record<string, unknown> | undefined;
      const createdId = typeof payload?.["session_id"] === "string" ? payload["session_id"] : null;
      state.newTitle = "";
      state.tab = "sessions";
      await refreshSessions();
      if (createdId) {
        state.notice = `Created session ${createdId}`;
        await openSessionDetail(createdId);
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    render();
  }
}

function renderSessionsList(container: HTMLElement): void {
  const toolbar = el("div", "toolbar");
  const searchInput = el("input", "input input-grow");
  searchInput.type = "search";
  searchInput.placeholder = "Filter sessions by title…";
  searchInput.value = state.searchQuery;
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") void refreshSessions();
  });

  const searchBtn = el("button", "btn", "Search");
  searchBtn.addEventListener("click", () => void refreshSessions());

  toolbar.append(searchInput, searchBtn);
  container.append(toolbar);

  if (state.sessions.length === 0 && !state.loading) {
    container.append(el("div", "empty-state", "No OpenCode sessions found. Create one to start."));
    return;
  }

  for (const s of state.sessions) {
    const card = el("div", "card card-clickable");
    card.addEventListener("click", () => void openSessionDetail(s.session_id));

    const header = el("div", "row");
    header.append(el("span", "title-text", s.title));
    header.append(el("span", `pill pill-${s.status}`, s.status));

    const meta = el("div", "meta-line");
    meta.append(el("span", "mono", s.session_id));
    if (s.model) meta.append(el("span", undefined, `• ${s.model}`));
    if (s.agent) meta.append(el("span", undefined, `• ${s.agent}`));
    meta.append(el("span", undefined, `• ${formatRelativeTime(s.updated_at)}`));

    const cwdLine = el("div", "muted mono", s.cwd);
    card.append(header, meta, cwdLine);
    container.append(card);
  }
}

function renderSessionDetail(container: HTMLElement): void {
  const detail = state.sessionDetail;
  if (!detail) {
    container.append(el("div", "empty-state", "Loading session details…"));
    return;
  }

  const nav = el("div", "row");
  const backBtn = el("button", "btn", "← Sessions");
  backBtn.addEventListener("click", () => {
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.notice = null;
    render();
  });

  const actions = el("div", "topbar-actions");
  const refreshBtn = el("button", "btn", "Refresh");
  refreshBtn.addEventListener("click", () => void openSessionDetail(detail.session_id));

  const forkBtn = el("button", "btn", "Fork");
  forkBtn.addEventListener("click", () => void handleForkSession(detail.session_id));

  actions.append(refreshBtn, forkBtn);

  if (detail.status === "running") {
    const abortBtn = el("button", "btn btn-danger", "Abort");
    abortBtn.addEventListener("click", () => void handleAbortSession(detail.session_id));
    actions.append(abortBtn);
  }

  if (state.canMessageHost) {
    const chatBtn = el("button", "btn btn-primary", "Continue in Chat");
    chatBtn.addEventListener("click", () => {
      void app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `/opencode Continue session ${detail.session_id} (${detail.title}) in ${detail.cwd} and summarize its current status.`,
          },
        ],
      });
    });
    actions.append(chatBtn);
  }

  nav.append(backBtn, actions);
  container.append(nav);

  // Header summary card
  const summaryCard = el("div", "card");
  const hRow = el("div", "row");
  hRow.append(el("span", "title-text", detail.title));
  hRow.append(el("span", `pill pill-${detail.status}`, detail.status));

  const meta = el("div", "meta-line");
  meta.append(el("span", "mono", detail.session_id));
  if (detail.model) meta.append(el("span", undefined, `• ${detail.model}`));
  if (detail.agent) meta.append(el("span", undefined, `• ${detail.agent}`));

  summaryCard.append(hRow, meta, el("div", "muted mono", detail.cwd));
  container.append(summaryCard);

  // Prompt composer
  const composer = el("div", "card");
  composer.append(el("div", "title-text", "Send prompt to this session"));

  const modelInput = el("input", "input");
  modelInput.placeholder = "Optional model override (provider/model[#variant])";
  modelInput.value = state.promptModel;
  modelInput.addEventListener("input", () => {
    state.promptModel = modelInput.value;
  });

  const textarea = el("textarea", "textarea");
  textarea.placeholder = "Ask OpenCode to analyze, implement, or follow up on this session…";
  textarea.value = state.promptDraft;
  textarea.addEventListener("input", () => {
    state.promptDraft = textarea.value;
  });

  const sendRow = el("div", "row");
  sendRow.append(el("span", "muted mono", `Target: ${detail.session_id}`));
  const sendBtn = el("button", "btn btn-primary", state.sendingPrompt ? "Running…" : "Send Prompt");
  sendBtn.disabled = state.sendingPrompt;
  sendBtn.addEventListener("click", () => void handleSendPrompt());
  sendRow.append(sendBtn);

  composer.append(modelInput, textarea, sendRow);
  container.append(composer);

  // Diff summary
  if (detail.diff && detail.diff.files_changed > 0) {
    const diffCard = el("div", "card");
    diffCard.append(
      el(
        "div",
        "title-text",
        `Modified files (${detail.diff.files_changed}, +${detail.diff.total_additions}/-${detail.diff.total_deletions})`,
      ),
    );
    for (const f of detail.diff.files) {
      const detailsEl = document.createElement("details");
      const summaryEl = document.createElement("summary");
      summaryEl.className = "mono";
      summaryEl.textContent = `[${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`;
      detailsEl.append(summaryEl);
      if (f.patch) {
        detailsEl.append(el("pre", "diff-patch mono", f.patch));
      }
      diffCard.append(detailsEl);
    }
    container.append(diffCard);
  }

  // Recent messages
  const msgsCard = el("div", "card");
  msgsCard.append(el("div", "title-text", `Recent messages (${detail.recent_messages.length})`));
  if (detail.recent_messages.length === 0) {
    msgsCard.append(el("div", "muted", "No messages yet in this session."));
  } else {
    const list = el("div", "msg-list");
    for (const m of detail.recent_messages) {
      const item = el("div", "msg-item");
      const header = el("div", "row");
      const roleLabel =
        m.tools_used && m.tools_used.length > 0
          ? `${m.role} • tools: ${m.tools_used.join(", ")}`
          : m.role;
      header.append(el("span", "pill", roleLabel));
      header.append(el("span", "muted", formatRelativeTime(m.created_at)));
      item.append(header, el("div", "msg-body", m.text));
      list.append(item);
    }
    msgsCard.append(list);
  }
  container.append(msgsCard);
}

function renderModelsView(container: HTMLElement): void {
  const data = state.modelsData;
  if (!data) {
    container.append(el("div", "empty-state", state.loading ? "Loading models…" : "No model data."));
    return;
  }

  const toolbar = el("div", "toolbar");
  const search = el("input", "input input-grow");
  search.type = "search";
  search.placeholder = "Filter models…";
  search.value = state.modelSearch;
  search.addEventListener("input", () => {
    state.modelSearch = search.value;
    render();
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
    render();
  });

  toolbar.append(search, providerSelect);
  container.append(toolbar);

  const meta = el("div", "muted");
  meta.textContent = `Default: ${data.default_model ?? "(none)"} • Agents: ${data.agents?.map((a) => a.id).join(", ") ?? "(none)"}`;
  container.append(meta);

  const q = state.modelSearch.trim().toLowerCase();
  const filtered = data.models.filter((m) => {
    if (state.providerFilter && m.provider !== state.providerFilter) return false;
    if (q && !m.model.toLowerCase().includes(q) && !m.name.toLowerCase().includes(q)) return false;
    return true;
  });

  for (const m of filtered) {
    const card = el("div", "card");
    const header = el("div", "row");
    header.append(el("span", "title-text mono", m.model));
    if (m.model === data.default_model) {
      header.append(el("span", "pill pill-idle", "default"));
    }
    const line = el("div", "meta-line");
    line.append(el("span", undefined, m.name));
    if (m.variants.length > 0) {
      line.append(el("span", undefined, `• variants: ${m.variants.join(", ")}`));
    }
    line.append(el("span", undefined, `• ctx: ${m.context_limit.toLocaleString()}`));
    card.append(header, line);
    container.append(card);
  }
}

function renderNewSessionView(container: HTMLElement): void {
  const card = el("div", "card form-grid");
  card.append(el("div", "title-text", "Create Persistent OpenCode Session"));

  const cwdLabel = el("label", "field-label", "Workspace directory (cwd)");
  const cwdInput = el("input", "input mono");
  cwdInput.placeholder = "/path/to/workspace";
  cwdInput.value = state.newCwd;
  cwdInput.addEventListener("input", () => {
    state.newCwd = cwdInput.value;
  });
  cwdLabel.append(cwdInput);

  const titleLabel = el("label", "field-label", "Session title");
  const titleInput = el("input", "input");
  titleInput.placeholder = "e.g. Review auth middleware";
  titleInput.value = state.newTitle;
  titleInput.addEventListener("input", () => {
    state.newTitle = titleInput.value;
  });
  titleLabel.append(titleInput);

  const modelLabel = el("label", "field-label", "Model (optional)");
  const modelInput = el("input", "input mono");
  modelInput.placeholder = "provider/model or provider/model#variant";
  modelInput.value = state.newModel;
  modelInput.addEventListener("input", () => {
    state.newModel = modelInput.value;
  });
  modelLabel.append(modelInput);

  const permLabel = el("label", "field-label", "Permission mode");
  const permSelect = el("select", "select");
  for (const mode of ["safe", "readonly"] as const) {
    const opt = el("option", undefined, mode === "safe" ? "safe (default)" : "readonly (no edits/shell)");
    opt.value = mode;
    permSelect.append(opt);
  }
  permSelect.value = state.newPermissionMode;
  permSelect.addEventListener("change", () => {
    state.newPermissionMode = permSelect.value === "readonly" ? "readonly" : "safe";
  });
  permLabel.append(permSelect);

  const submitBtn = el("button", "btn btn-primary", state.loading ? "Creating…" : "Create Session");
  submitBtn.disabled = state.loading;
  submitBtn.addEventListener("click", () => void handleCreateSession());

  card.append(cwdLabel, titleLabel, modelLabel, permLabel, submitBtn);
  container.append(card);
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();

  const shell = el("div", "app-shell");

  // Top bar
  const topbar = el("header", "topbar");
  const brand = el("div", "brand");
  brand.append(el("span", "brand-dot"));
  brand.append(el("span", "brand-title", "OpenCode Bridge"));
  if (state.activeCount > 0) {
    brand.append(el("span", "pill pill-running", `${state.activeCount} running`));
  }

  const topActions = el("div", "topbar-actions");
  const refreshBtn = el("button", "btn", state.loading ? "…" : "Refresh");
  refreshBtn.disabled = state.loading;
  refreshBtn.addEventListener("click", () => {
    if (state.tab === "models") void loadModels();
    else if (state.selectedSessionId) void openSessionDetail(state.selectedSessionId);
    else void refreshSessions();
  });
  topActions.append(refreshBtn);
  topbar.append(brand, topActions);

  // Tabs
  const tabs = el("nav", "tabs");
  const tabDefs: Array<{ id: ActiveTab; label: string }> = [
    { id: "sessions", label: `Sessions (${state.sessions.length})` },
    { id: "models", label: "Models" },
    { id: "new", label: "+ New Session" },
  ];
  for (const t of tabDefs) {
    const btn = el("button", `tab-btn${state.tab === t.id ? " active" : ""}`, t.label);
    btn.addEventListener("click", () => {
      state.tab = t.id;
      state.error = null;
      if (t.id === "sessions") {
        state.selectedSessionId = null;
      } else if (t.id === "models" && !state.modelsData) {
        void loadModels();
      }
      render();
    });
    tabs.append(btn);
  }

  const content = el("main", "content");
  if (state.error) {
    content.append(el("div", "banner banner-error", state.error));
  }
  if (state.notice) {
    content.append(el("div", "banner", state.notice));
  }

  if (state.tab === "sessions") {
    if (state.selectedSessionId) {
      renderSessionDetail(content);
    } else {
      renderSessionsList(content);
    }
  } else if (state.tab === "models") {
    renderModelsView(content);
  } else {
    renderNewSessionView(content);
  }

  shell.append(topbar, tabs, content);
  root.append(shell);
}

// Register handlers BEFORE connect() so no initial notification is missed.
app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  state.loading = false;
  const err = extractError(result);
  if (err) {
    state.error = err;
  } else if (result.structuredContent) {
    applySessionsPayload(result.structuredContent as unknown as SessionsData);
  }
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);

  const caps = app.getHostCapabilities();
  state.canMessageHost = Boolean(caps?.message);

  // If no tool result arrived yet (e.g. direct open), load sessions immediately.
  if (state.sessions.length === 0 && !state.error) {
    await refreshSessions();
  } else {
    render();
  }
}

void boot();
