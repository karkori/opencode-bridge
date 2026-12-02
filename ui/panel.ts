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

interface ActiveBackgroundJob {
  id: string;
  kind: string;
  status: string;
  label: string;
  child_session_id?: string;
  elapsed_seconds?: number;
  current_activity?: string;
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
  active_background_jobs?: ActiveBackgroundJob[];
  recent_messages: CompactMessage[];
  diff?: CompactDiffSummary;
}

interface BridgeDefaults {
  default_model?: string;
  default_agent?: string;
  default_permission_mode?: "safe" | "readonly";
  updated_at?: string;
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

interface AgentItem {
  id: string;
  name: string;
  mode: string;
  description?: string;
}

interface ModelsData {
  cwd: string;
  default_model?: string;
  bridge_defaults?: BridgeDefaults;
  providers: Array<{ id: string; name: string; activation: string }>;
  models: ModelItem[];
  filtered_out_count: number;
  agents?: AgentItem[];
}

interface SessionsData {
  active_count: number;
  sessions: SessionSummary[];
}

interface ModelSelection {
  provider: string;
  model: string;
  variant: string;
  agent: string;
}

type ActiveTab = "sessions" | "models" | "new";
type StatusFilter = "all" | "running" | "idle" | "failed";

interface UiState {
  tab: ActiveTab;
  loading: boolean;
  syncing: boolean;
  error: string | null;
  notice: string | null;
  sessions: SessionSummary[];
  activeCount: number;
  searchQuery: string;
  workspaceFilter: string;
  statusFilter: StatusFilter;
  groupByWorkspace: boolean;
  selectedSessionId: string | null;
  sessionDetail: SessionStatusData | null;
  promptDraft: string;
  promptSel: ModelSelection;
  sendingPrompt: boolean;
  modelsData: ModelsData | null;
  bridgeDefaults: BridgeDefaults;
  defaultsDraft: ModelSelection & { permissionMode: "safe" | "readonly" };
  savingDefaults: boolean;
  providerFilter: string;
  modelSearch: string;
  cardVariantSelection: Record<string, string>;
  newWorkspaceMode: "recent" | "custom";
  newCwd: string;
  newTitle: string;
  newPrompt: string;
  newSel: ModelSelection;
  newPermissionMode: "safe" | "readonly";
  newSelFromCard: boolean;
  importingContext: boolean;
  canMessageHost: boolean;
  canUpdateContext: boolean;
}

const emptySelection = (): ModelSelection => ({
  provider: "",
  model: "",
  variant: "",
  agent: "",
});

const state: UiState = {
  tab: "sessions",
  loading: true,
  syncing: false,
  error: null,
  notice: null,
  sessions: [],
  activeCount: 0,
  searchQuery: "",
  workspaceFilter: "",
  statusFilter: "all",
  groupByWorkspace: true,
  selectedSessionId: null,
  sessionDetail: null,
  promptDraft: "",
  promptSel: emptySelection(),
  sendingPrompt: false,
  modelsData: null,
  bridgeDefaults: {},
  defaultsDraft: { ...emptySelection(), permissionMode: "safe" },
  savingDefaults: false,
  providerFilter: "",
  modelSearch: "",
  cardVariantSelection: {},
  newWorkspaceMode: "recent",
  newCwd: "",
  newTitle: "",
  newPrompt: "",
  newSel: emptySelection(),
  newPermissionMode: "safe",
  newSelFromCard: false,
  importingContext: false,
  canMessageHost: false,
  canUpdateContext: false,
};

const app = new App({ name: "OpenCode Bridge", version: "0.1.0" }, {});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let sessionsListPollTimer: ReturnType<typeof setInterval> | null = null;
let sessionsListPollInFlight = false;
let activeSessionsListContainer: HTMLElement | null = null;

function stopSessionPolling(): void {
  if (sessionPollTimer !== null) {
    clearInterval(sessionPollTimer);
    sessionPollTimer = null;
  }
  pollInFlight = false;
}

function stopSessionsListPolling(): void {
  if (sessionsListPollTimer !== null) {
    clearInterval(sessionsListPollTimer);
    sessionsListPollTimer = null;
  }
  sessionsListPollInFlight = false;
}

function maybeStartSessionsListPolling(): void {
  const hasRunning =
    state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
  if (!hasRunning || state.tab !== "sessions" || state.selectedSessionId !== null) {
    stopSessionsListPolling();
    return;
  }
  if (sessionsListPollTimer !== null) return;

  sessionsListPollTimer = setInterval(() => {
    if (sessionsListPollInFlight) return;
    if (state.tab !== "sessions" || state.selectedSessionId !== null) {
      stopSessionsListPolling();
      return;
    }
    sessionsListPollInFlight = true;
    setSyncing(true);
    void app
      .callServerTool({
        name: "opencode_list_sessions",
        arguments: {
          limit: 40,
          ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
          ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
        },
      })
      .then((res) => {
        if (state.tab !== "sessions" || state.selectedSessionId !== null) return;
        const err = extractError(res);
        if (!err && res.structuredContent) {
          applySessionsPayload(res.structuredContent as unknown as SessionsData);
          if (activeSessionsListContainer && activeSessionsListContainer.isConnected) {
            renderSessionCardsInto(activeSessionsListContainer);
          } else {
            render();
          }
          const stillRunning =
            state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
          if (!stillRunning) {
            stopSessionsListPolling();
            render();
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        sessionsListPollInFlight = false;
        setSyncing(false);
      });
  }, 3_000);
}

interface SessionPollOptions {
  /** Number of assistant messages already present before this prompt was enqueued. */
  readonly previousAssistantCount?: number;
  /** Keep polling briefly after idle if title is still "(untitled)" while OpenCode's title agent runs. */
  readonly waitForAutoTitle?: boolean;
}

function startSessionPolling(sessionId: string, options: SessionPollOptions = {}): void {
  stopSessionPolling();
  const startedAt = Date.now();
  const prevAssistantCount = options.previousAssistantCount ?? -1;
  const waitForAutoTitle = options.waitForAutoTitle ?? false;
  let sawRunning = false;
  let idleTicksAfterFinish = 0;

  sessionPollTimer = setInterval(() => {
    if (pollInFlight) return;
    if (state.tab !== "sessions" || state.selectedSessionId !== sessionId) {
      stopSessionPolling();
      return;
    }
    pollInFlight = true;
    setSyncing(true);
    void app
      .callServerTool({
        name: "opencode_session_status",
        arguments: { session_id: sessionId, messages_limit: 8, include_diff: true },
      })
      .then((res) => {
        if (state.selectedSessionId !== sessionId) return;
        const err = extractError(res);
        if (!err && res.structuredContent) {
          const detail = res.structuredContent as unknown as SessionStatusData;
          state.sessionDetail = detail;

          const assistantCount = detail.recent_messages.filter(
            (m) => m.role === "assistant",
          ).length;

          if (detail.status === "running") {
            sawRunning = true;
            idleTicksAfterFinish = 0;
            render();
            return;
          }

          // Guard against startup lag right after enqueuing a prompt (before OpenCode flips to running)
          const withinStartupGrace = Date.now() - startedAt < 15_000;
          const gotNewReply = prevAssistantCount >= 0 && assistantCount > prevAssistantCount;
          if (!sawRunning && prevAssistantCount >= 0 && !gotNewReply && withinStartupGrace) {
            render();
            return;
          }

          // Guard against async title generation right after Turn 1 finishes
          const titleStillPending =
            waitForAutoTitle &&
            (detail.title === "(untitled)" || detail.title === "(auto-titled)") &&
            idleTicksAfterFinish < 4;

          if (titleStillPending) {
            idleTicksAfterFinish++;
            render();
            return;
          }

          stopSessionPolling();
          state.notice = null;
          // Update sessions cache silently without clobbering detail view
          void refreshSessions(true);
          render();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pollInFlight = false;
        setSyncing(false);
      });
  }, 2_500);
}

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

let refreshBtnEl: HTMLButtonElement | null = null;

function setSyncing(active: boolean): void {
  state.syncing = active;
  if (refreshBtnEl && refreshBtnEl.isConnected) {
    refreshBtnEl.classList.toggle("is-spinning", active || state.loading);
  }
}

function createRefreshIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");

  const path1 = document.createElementNS(ns, "path");
  path1.setAttribute("d", "M21 12a9 9 0 1 1-2.64-6.36");
  const path2 = document.createElementNS(ns, "polyline");
  path2.setAttribute("points", "21 3 21 9 15 9");
  svg.append(path1, path2);
  return svg;
}

function createStatusPill(status: SessionSummary["status"]): HTMLElement {
  const pill = el("span", `pill pill-${status}`);
  if (status === "running") {
    pill.append(el("span", "status-dot"));
  }
  pill.append(document.createTextNode(status));
  return pill;
}

function shortWorkspaceName(cwd: string): string {
  const normalized = cwd.replace(/\/+$/, "");
  const parts = normalized.split("/").filter((p) => p.length > 0);
  return parts[parts.length - 1] || normalized || "/";
}

function disambiguatedWorkspaceLabel(cwd: string, allCwds: readonly string[]): string {
  const base = shortWorkspaceName(cwd);
  const duplicates = allCwds.filter((other) => shortWorkspaceName(other) === base);
  if (duplicates.length <= 1) return base;
  const parts = cwd
    .replace(/\/+$/, "")
    .split("/")
    .filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return base;
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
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

function parseModelString(raw: string | undefined): {
  provider: string;
  model: string;
  variant: string;
} {
  if (!raw) return { provider: "", model: "", variant: "" };
  const trimmed = raw.trim();
  const hashIdx = trimmed.indexOf("#");
  const base = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const variant = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : "";
  const slashIdx = base.indexOf("/");
  const provider = slashIdx > 0 ? base.slice(0, slashIdx) : "";
  return { provider, model: base, variant };
}

function composeModelString(sel: Pick<ModelSelection, "model" | "variant">): string {
  if (!sel.model) return "";
  return sel.variant ? `${sel.model}#${sel.variant}` : sel.model;
}

function selectionFromSpec(spec: string | undefined, agent?: string): ModelSelection {
  const parsed = parseModelString(spec);
  return {
    provider: parsed.provider,
    model: parsed.model,
    variant: parsed.variant,
    agent: agent ?? "",
  };
}

function getKnownWorkspaces(): Array<{ cwd: string; label: string; count: number }> {
  const counts = new Map<string, number>();
  for (const s of state.sessions) {
    counts.set(s.cwd, (counts.get(s.cwd) ?? 0) + 1);
  }
  if (state.modelsData?.cwd && !counts.has(state.modelsData.cwd)) {
    counts.set(state.modelsData.cwd, 0);
  }
  const allCwds = [...counts.keys()];
  return [...counts.entries()]
    .map(([cwd, count]) => ({
      cwd,
      label: disambiguatedWorkspaceLabel(cwd, allCwds),
      count,
    }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

function extractError(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}): string | null {
  if (!result.isError) return null;
  const text = result.content?.find((c) => c.type === "text" && c.text)?.text;
  return text ?? "Tool call failed";
}

function applySessionsPayload(payload: SessionsData): void {
  state.sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
  state.activeCount = typeof payload.active_count === "number" ? payload.active_count : 0;
  if (!state.newCwd && state.sessions[0]?.cwd) {
    state.newCwd = state.sessions[0].cwd;
  }
}

function syncDraftsFromDefaults(forceNewSessionSync = false): void {
  const d = state.bridgeDefaults;
  const parsed = selectionFromSpec(d.default_model, d.default_agent);
  state.defaultsDraft = {
    ...parsed,
    permissionMode: d.default_permission_mode ?? "safe",
  };
  if (forceNewSessionSync || !state.newSelFromCard) {
    state.newSel = { ...parsed };
    state.newPermissionMode = d.default_permission_mode ?? "safe";
  }
}

async function refreshSessions(silent = false): Promise<void> {
  if (!silent) {
    state.loading = true;
    state.error = null;
    render();
  }
  try {
    const res = await app.callServerTool({
      name: "opencode_list_sessions",
      arguments: {
        limit: 40,
        ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
        ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
      },
    });
    const err = extractError(res);
    if (err && !silent) {
      state.error = err;
    } else if (res.structuredContent) {
      applySessionsPayload(res.structuredContent as unknown as SessionsData);
    }
  } catch (error) {
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (!silent) state.loading = false;
    maybeStartSessionsListPolling();
    render();
  }
}

async function loadModels(silent = false): Promise<void> {
  if (!silent) {
    state.loading = true;
    state.error = null;
    render();
  }
  try {
    const args: Record<string, unknown> = { include_agents: true };
    if (state.newCwd.trim()) args["cwd"] = state.newCwd.trim();
    const res = await app.callServerTool({ name: "opencode_list_models", arguments: args });
    const err = extractError(res);
    if (err && !silent) {
      state.error = err;
    } else if (res.structuredContent) {
      const data = res.structuredContent as unknown as ModelsData;
      state.modelsData = data;
      state.bridgeDefaults = data.bridge_defaults ?? {};
      syncDraftsFromDefaults();
      if (!state.newCwd && data.cwd) {
        state.newCwd = data.cwd;
      }
    }
  } catch (error) {
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (!silent) state.loading = false;
    render();
  }
}

async function saveBridgeDefaults(patch: {
  default_model?: string | null;
  default_agent?: string | null;
  default_permission_mode?: "safe" | "readonly" | null;
}): Promise<void> {
  state.savingDefaults = true;
  state.error = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "opencode_set_defaults",
      arguments: patch,
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.bridgeDefaults = res.structuredContent;
      state.newSelFromCard = false;
      syncDraftsFromDefaults(true);
      state.notice = state.bridgeDefaults.default_model
        ? `Saved default for Antigravity & New Session: ${state.bridgeDefaults.default_model}`
        : "Cleared pinned default model (using OpenCode native default).";
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.savingDefaults = false;
    render();
  }
}

async function openSessionDetail(sessionId: string): Promise<void> {
  stopSessionPolling();
  state.selectedSessionId = sessionId;
  state.loading = true;
  state.error = null;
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
      const detail = res.structuredContent as unknown as SessionStatusData;
      state.sessionDetail = detail;
      state.promptSel = selectionFromSpec(detail.model, detail.agent);
      if (detail.status === "running") {
        startSessionPolling(sessionId);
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
  const targetSessionId = state.selectedSessionId;
  const previousAssistantCount =
    state.sessionDetail?.recent_messages.filter((m) => m.role === "assistant").length ?? 0;
  state.sendingPrompt = true;
  state.error = null;
  state.notice = null;
  render();
  try {
    const chosenModel = composeModelString(state.promptSel);
    const args: Record<string, unknown> = {
      session_id: targetSessionId,
      prompt: state.promptDraft.trim(),
      wait: false,
    };
    if (chosenModel) args["model"] = chosenModel;
    if (state.promptSel.agent) args["agent"] = state.promptSel.agent;

    const res = await app.callServerTool({ name: "opencode_prompt", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
    } else {
      state.promptDraft = "";
      await openSessionDetail(targetSessionId);
      startSessionPolling(targetSessionId, {
        previousAssistantCount,
        waitForAutoTitle:
          state.sessionDetail?.title === "(untitled)" ||
          state.sessionDetail?.title === "(auto-titled)",
      });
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

async function handleImportContext(sessionId: string): Promise<void> {
  if (state.importingContext) return;
  state.importingContext = true;
  state.error = null;
  state.notice = `Generating non-mutating AI handoff summary via OpenCode for ${sessionId}…`;
  render();
  try {
    const res = await app.callServerTool(
      {
        name: "opencode_summarize_session",
        arguments: { session_id: sessionId },
      },
      { timeout: 120_000 },
    );
    const err = extractError(res);
    if (err || !res.structuredContent) {
      state.error = err ?? "Failed to generate OpenCode session handoff summary.";
      state.notice = null;
      return;
    }

    const data = res.structuredContent as {
      session_id: string;
      title: string;
      cwd: string;
      model?: string;
      agent?: string;
      summary: string;
      generated_by_model: boolean;
      diff?: CompactDiffSummary;
    };

    const sections: string[] = [
      `## OpenCode Session Handoff (${data.session_id})`,
      `- Title: ${data.title}`,
      `- Workspace: ${data.cwd}`,
      `- Model: ${data.model ?? "(default)"} | Agent: ${data.agent ?? "(default)"}`,
      `- Generated via: ${data.generated_by_model ? "OpenCode AI summary (non-mutating)" : "Compact transcript fallback"}`,
      `- Orchestration note: Use this handoff context in Antigravity, or delegate follow-up work back to OpenCode with explicit session_id="${data.session_id}".`,
      "",
      data.summary,
    ];

    if (data.diff && data.diff.files_changed > 0) {
      sections.push(
        "",
        `### Modified Files (${data.diff.files_changed}, +${data.diff.total_additions}/-${data.diff.total_deletions})`,
      );
      for (const f of data.diff.files) {
        sections.push(`- [${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`);
        if (f.patch) {
          sections.push("```diff", f.patch, "```");
        }
      }
    }

    const MAX_IMPORT_CHARS = 16_000;
    let payloadText = sections.join("\n");
    if (payloadText.length > MAX_IMPORT_CHARS) {
      payloadText = `${payloadText.slice(0, MAX_IMPORT_CHARS - 45).trimEnd()}\n…[handoff truncated to fit Antigravity budget]`;
    }

    await app.updateModelContext({
      content: [{ type: "text", text: payloadText }],
    });

    state.notice = data.generated_by_model
      ? `AI handoff summary for ${data.session_id} attached to your next Antigravity message (OpenCode session untouched).`
      : `Compact handoff excerpt for ${data.session_id} attached to your next Antigravity message.`;
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.importingContext = false;
    render();
  }
}

async function handleCreateSession(sendInitialPrompt: boolean): Promise<void> {
  const cwd = state.newCwd.trim();
  const initialPrompt = state.newPrompt.trim();
  const explicitTitle = state.newTitle.trim();

  if (!cwd) {
    state.error = "Select or enter a workspace directory (cwd).";
    render();
    return;
  }
  if (sendInitialPrompt && !initialPrompt) {
    state.error = "Write an initial prompt first, or click 'Create Empty Session'.";
    render();
    return;
  }

  state.loading = true;
  state.error = null;
  state.notice = sendInitialPrompt ? "Creating session and sending prompt…" : "Creating session…";
  render();

  try {
    const chosenModel = composeModelString(state.newSel);
    const createArgs: Record<string, unknown> = {
      cwd,
      permission_mode: state.newPermissionMode,
    };
    if (explicitTitle) createArgs["title"] = explicitTitle;
    if (chosenModel) createArgs["model"] = chosenModel;
    if (state.newSel.agent) createArgs["agent"] = state.newSel.agent;

    const createRes = await app.callServerTool({
      name: "opencode_create_session",
      arguments: createArgs,
    });
    const err = extractError(createRes);
    if (err) {
      state.error = err;
      state.notice = null;
      return;
    }

    const payload = createRes.structuredContent as Record<string, unknown> | undefined;
    const createdId = typeof payload?.["session_id"] === "string" ? payload["session_id"] : null;
    if (!createdId) {
      state.error = "Session created but no session_id was returned.";
      return;
    }

    if (sendInitialPrompt) {
      const promptRes = await app.callServerTool({
        name: "opencode_prompt",
        arguments: {
          session_id: createdId,
          prompt: initialPrompt,
          wait: false,
        },
      });
      const promptErr = extractError(promptRes);
      if (promptErr) {
        state.error = promptErr;
      }
    }

    state.newTitle = "";
    state.newPrompt = "";
    state.tab = "sessions";
    state.notice = null;
    await refreshSessions(true);
    await openSessionDetail(createdId);
    if (sendInitialPrompt) {
      startSessionPolling(createdId, {
        previousAssistantCount: 0,
        waitForAutoTitle: explicitTitle.length === 0,
      });
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.loading = false;
    render();
  }
}

/**
 * Reusable cascading Provider -> Model -> Effort/Variant -> Agent selector grid.
 */
function buildModelSelectorGrid(
  sel: ModelSelection,
  onChange: (next: ModelSelection) => void,
  options: { readonly allowInherit?: boolean; readonly inheritLabel?: string } = {},
): HTMLElement {
  const grid = el("div", "selector-grid");
  const models = state.modelsData?.models ?? [];
  const providers = state.modelsData?.providers ?? [];
  const agents = state.modelsData?.agents ?? [];

  // 1. Provider select
  const provLabel = el("label", "field-label", "Provider");
  const provSelect = el("select", "select select-full");
  const allProvOpt = el("option", undefined, options.allowInherit ? "All / Auto" : "All providers");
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

  // 2. Model select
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

  // Ensure current session's model appears even if filtered out or unknown
  if (sel.model && !filteredModels.some((m) => m.model === sel.model)) {
    const currentOpt = el("option", undefined, `${sel.model} (current)`);
    currentOpt.value = sel.model;
    modelSelect.append(currentOpt);
  }

  for (const m of filteredModels) {
    const shortId = m.model.startsWith(`${m.provider}/`)
      ? m.model.slice(m.provider.length + 1)
      : m.model;
    const label = sel.provider ? `${shortId}` : `${m.provider} / ${shortId}`;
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

  // 3. Effort / Variant select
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

  // 4. Agent select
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

  grid.append(provLabel, modelLabel, varLabel, agentLabel);
  return grid;
}

function renderSessionCard(s: SessionSummary, showCwd: boolean): HTMLElement {
  const card = el("div", "card card-clickable");
  card.addEventListener("click", () => void openSessionDetail(s.session_id));

  const header = el("div", "row");
  header.append(el("span", "title-text", s.title));
  header.append(createStatusPill(s.status));

  const meta = el("div", "meta-line");
  meta.append(el("span", "mono", s.session_id));
  if (s.model) meta.append(el("span", undefined, `• ${s.model}`));
  if (s.agent) meta.append(el("span", undefined, `• ${s.agent}`));
  meta.append(el("span", undefined, `• ${formatRelativeTime(s.updated_at)}`));

  card.append(header, meta);
  if (showCwd) {
    card.append(el("div", "muted mono", s.cwd));
  }
  return card;
}

function renderSessionCardsInto(resultsContainer: HTMLElement): void {
  resultsContainer.replaceChildren();
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.sessions.filter((s) => {
    if (state.workspaceFilter && s.cwd !== state.workspaceFilter) return false;
    if (state.statusFilter === "failed") {
      if (s.status !== "failed" && s.status !== "interrupted") return false;
    } else if (state.statusFilter !== "all" && s.status !== state.statusFilter) {
      return false;
    }
    if (q) {
      const hay = `${s.title} ${s.session_id} ${s.model ?? ""} ${s.cwd}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0 && !state.loading) {
    resultsContainer.append(el("div", "empty-state", "No matching OpenCode sessions."));
    return;
  }

  if (state.groupByWorkspace && !state.workspaceFilter) {
    const groups = new Map<string, SessionSummary[]>();
    for (const s of filtered) {
      const list = groups.get(s.cwd);
      if (list) list.push(s);
      else groups.set(s.cwd, [s]);
    }

    const allGroupCwds = [...groups.keys()];
    for (const [cwd, items] of groups.entries()) {
      const details = document.createElement("details");
      details.className = "workspace-group";
      details.open = true;

      const summary = document.createElement("summary");
      summary.className = "workspace-summary";
      const left = el("div");
      left.append(el("span", "workspace-name", disambiguatedWorkspaceLabel(cwd, allGroupCwds)));
      left.append(el("div", "muted mono", cwd));
      const right = el("span", "pill", `${items.length}`);
      summary.append(left, right);

      const cardsWrap = el("div", "workspace-cards");
      for (const s of items) {
        cardsWrap.append(renderSessionCard(s, false));
      }

      details.append(summary, cardsWrap);
      resultsContainer.append(details);
    }
  } else {
    for (const s of filtered) {
      resultsContainer.append(renderSessionCard(s, true));
    }
  }
}

function renderSessionsList(container: HTMLElement): void {
  const workspaces = getKnownWorkspaces();
  const resultsContainer = el("div", "workspace-cards");
  activeSessionsListContainer = resultsContainer;

  // Filter row 1: search + workspace select
  const toolbar = el("div", "toolbar");
  const searchInput = el("input", "input input-grow");
  searchInput.type = "search";
  searchInput.placeholder = "Filter by title, model, session ID…";
  searchInput.value = state.searchQuery;
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    // Update only the list container so the search input never loses focus
    renderSessionCardsInto(resultsContainer);
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") void refreshSessions();
  });

  const wsSelect = el("select", "select");
  const allWsOpt = el("option", undefined, `All workspaces (${state.sessions.length})`);
  allWsOpt.value = "";
  wsSelect.append(allWsOpt);
  for (const ws of workspaces) {
    if (ws.count === 0) continue;
    const opt = el("option", undefined, `${ws.label} (${ws.count})`);
    opt.value = ws.cwd;
    wsSelect.append(opt);
  }
  wsSelect.value = state.workspaceFilter;
  wsSelect.addEventListener("change", () => {
    state.workspaceFilter = wsSelect.value;
    renderSessionCardsInto(resultsContainer);
  });

  toolbar.append(searchInput, wsSelect);
  container.append(toolbar);

  // Filter row 2: status chips + group toggle
  const filterBar = el("div", "row");
  const statusChips = el("div", "chip-row");
  const statuses: Array<{ id: StatusFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "running", label: "Running" },
    { id: "idle", label: "Idle" },
    { id: "failed", label: "Failed" },
  ];
  for (const st of statuses) {
    const chip = el("button", `chip${state.statusFilter === st.id ? " active" : ""}`, st.label);
    chip.addEventListener("click", () => {
      state.statusFilter = st.id;
      for (const sibling of statusChips.children) {
        sibling.classList.toggle("active", sibling === chip);
      }
      renderSessionCardsInto(resultsContainer);
    });
    statusChips.append(chip);
  }

  const groupToggle = el("label", "toggle-label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = state.groupByWorkspace;
  checkbox.addEventListener("change", () => {
    state.groupByWorkspace = checkbox.checked;
    renderSessionCardsInto(resultsContainer);
  });
  groupToggle.append(checkbox, document.createTextNode("Group by workspace"));

  filterBar.append(statusChips, groupToggle);
  container.append(filterBar, resultsContainer);
  renderSessionCardsInto(resultsContainer);
  maybeStartSessionsListPolling();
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
    stopSessionPolling();
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.notice = null;
    void refreshSessions(true);
    render();
  });

  const actions = el("div", "topbar-actions");
  const forkBtn = el("button", "btn btn-sm", "Fork");
  forkBtn.addEventListener("click", () => void handleForkSession(detail.session_id));
  actions.append(forkBtn);

  if (detail.status === "running") {
    const abortBtn = el("button", "btn btn-sm btn-danger", "Abort");
    abortBtn.addEventListener("click", () => void handleAbortSession(detail.session_id));
    actions.append(abortBtn);
  }

  if (state.canUpdateContext) {
    const attachBtn = el("button", "btn btn-sm", "Attach ID");
    attachBtn.title =
      "Lightweight: attaches only this OpenCode session_id to your next Antigravity message so Antigravity keeps delegating to this session.";
    attachBtn.addEventListener("click", () => {
      void app
        .updateModelContext({
          content: [
            {
              type: "text",
              text:
                `Active OpenCode session selected by user in the OpenCode panel:\n` +
                `- session_id: ${detail.session_id}\n` +
                `- title: ${detail.title}\n` +
                `- cwd: ${detail.cwd}\n` +
                `- model: ${detail.model ?? "(default)"}\n` +
                `When the user delegates to OpenCode in their next message, reuse this exact session_id via opencode_prompt (do not create a new session unless asked).`,
            },
          ],
        })
        .then(() => {
          state.notice = `Attached session_id ${detail.session_id} to your next Antigravity message.`;
          render();
        });
    });

    const importBtn = el(
      "button",
      "btn btn-sm btn-success",
      state.importingContext ? "Summarizing…" : "AI Summary → Chat",
    );
    importBtn.disabled = state.importingContext;
    importBtn.title =
      "Uses OpenCode's own model (non-mutating, without /compact) to distill this session into a concise engineering handoff brief and attach it to your next Antigravity message.";
    importBtn.addEventListener("click", () => void handleImportContext(detail.session_id));

    actions.append(attachBtn, importBtn);
  }

  if (state.canMessageHost) {
    const chatBtn = el("button", "btn btn-sm btn-primary", "Resume in OpenCode");
    chatBtn.title =
      "Tells Antigravity to continue working inside this exact OpenCode session (context stays in OpenCode; does not dump raw history into Antigravity).";
    chatBtn.addEventListener("click", () => {
      void app.sendMessage({
        role: "user",
        content: [
          {
            type: "text",
            text: `/opencode Inspect and stay bound to existing OpenCode session ${detail.session_id} ("${detail.title}" in ${detail.cwd}) using opencode_session_status so we can continue working in that same OpenCode session.`,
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
  hRow.append(createStatusPill(detail.status));

  const meta = el("div", "meta-line");
  meta.append(el("span", "mono", detail.session_id));
  if (detail.model) meta.append(el("span", undefined, `• ${detail.model}`));
  if (detail.agent) meta.append(el("span", undefined, `• ${detail.agent}`));

  summaryCard.append(hRow, meta, el("div", "muted mono", detail.cwd));
  if (detail.active_background_jobs && detail.active_background_jobs.length > 0) {
    const jobsRow = el("div", "meta-line");
    for (const job of detail.active_background_jobs) {
      const elapsed = job.elapsed_seconds !== undefined ? ` (${job.elapsed_seconds}s)` : "";
      const badge = el("span", "pill running");
      if (job.current_activity) {
        badge.title = job.current_activity;
      }
      badge.append(
        el("span", "pill-dot"),
        document.createTextNode(`${job.kind}: ${job.label}${elapsed}`),
      );
      jobsRow.append(badge);
    }
    summaryCard.append(jobsRow);
  }
  container.append(summaryCard);

  // Prompt composer with Pro Cascading Selectors
  const composer = el("div", "card");
  composer.append(el("div", "title-text", "Send prompt to this OpenCode session"));

  composer.append(
    buildModelSelectorGrid(
      state.promptSel,
      (next) => {
        state.promptSel = next;
        render();
      },
      { allowInherit: true, inheritLabel: "(Keep session model)" },
    ),
  );

  const textarea = el("textarea", "textarea");
  textarea.placeholder = "Write a follow-up prompt for OpenCode…";
  textarea.value = state.promptDraft;
  textarea.addEventListener("input", () => {
    state.promptDraft = textarea.value;
  });

  const sendRow = el("div", "row");
  sendRow.append(el("span", "muted mono", `Session: ${detail.session_id}`));
  const sendBtn = el("button", "btn btn-primary", state.sendingPrompt ? "Running…" : "Send Prompt");
  sendBtn.disabled = state.sendingPrompt;
  sendBtn.addEventListener("click", () => void handleSendPrompt());
  sendRow.append(sendBtn);

  composer.append(textarea, sendRow);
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

function renderModelCardsInto(listContainer: HTMLElement, data: ModelsData): void {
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
      render();
    });

    actions.append(pinBtn, startBtn);
    card.append(actions);
    listContainer.append(card);
  }
}

function renderModelsView(container: HTMLElement): void {
  const data = state.modelsData;
  if (!data) {
    container.append(el("div", "empty-state", state.loading ? "Loading models…" : "No model data."));
    return;
  }

  // 1. Pinned Bridge Defaults Configuration Card (auto-saves on change & syncs to New Session)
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
  container.append(defCard);

  // 2. Filterable Catalog (focus-safe search container)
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
  container.append(toolbar, modelListContainer);
  renderModelCardsInto(modelListContainer, data);
}

function renderNewSessionView(container: HTMLElement): void {
  const workspaces = getKnownWorkspaces();
  const card = el("div", "card form-grid");
  card.append(el("div", "title-text", "New Persistent OpenCode Session"));

  // Workspace selector (recent workspaces + custom path option)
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
    render();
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

  // Pro Cascading Model / Effort / Agent Selectors
  const defaultHint = state.bridgeDefaults.default_model
    ? `(Bridge default: ${state.bridgeDefaults.default_model})`
    : `(OpenCode default: ${state.modelsData?.default_model ?? "auto"})`;

  card.append(
    buildModelSelectorGrid(
      state.newSel,
      (next) => {
        state.newSel = next;
        render();
      },
      { allowInherit: true, inheritLabel: defaultHint },
    ),
  );

  // Segmented Permission Mode selector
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
    render();
  });

  const roBtn = el("button", `seg-btn${state.newPermissionMode === "readonly" ? " active" : ""}`);
  roBtn.type = "button";
  roBtn.append(
    el("span", "seg-title", "Read-only"),
    el("span", "seg-desc", "Code reviews & analysis only; no edits or shell"),
  );
  roBtn.addEventListener("click", () => {
    state.newPermissionMode = "readonly";
    render();
  });

  seg.append(safeBtn, roBtn);
  permLabel.append(seg);
  card.append(permLabel);

  // Title (optional — OpenCode auto-generates it from the first prompt)
  const titleLabel = el("label", "field-label", "Session title (optional — OpenCode auto-generates it)");
  const titleInput = el("input", "input");
  titleInput.placeholder = "Leave empty for automatic title…";
  titleInput.value = state.newTitle;
  titleInput.addEventListener("input", () => {
    state.newTitle = titleInput.value;
  });
  titleLabel.append(titleInput);
  card.append(titleLabel);

  // Optional Initial Prompt
  const promptLabel = el("label", "field-label", "Initial prompt (optional)");
  const promptArea = el("textarea", "textarea");
  promptArea.placeholder = "Optionally start Turn 1 right away…";
  promptArea.value = state.newPrompt;
  promptArea.addEventListener("input", () => {
    state.newPrompt = promptArea.value;
  });
  promptLabel.append(promptArea);
  card.append(promptLabel);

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
  card.append(actions);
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
  const defaultLabel = state.bridgeDefaults.default_model
    ? `★ ${state.bridgeDefaults.default_model}`
    : "Default: OpenCode native";
  const defaultChip = el("button", "default-chip", defaultLabel);
  defaultChip.title = "Click to change default model & effort level for new Antigravity sessions";
  defaultChip.addEventListener("click", () => {
    state.tab = "models";
    if (!state.modelsData) void loadModels();
    render();
  });

  const refreshBtn = el(
    "button",
    `btn btn-sm btn-icon${state.loading || state.syncing ? " is-spinning" : ""}`,
  );
  refreshBtn.type = "button";
  refreshBtn.title = "Refresh";
  refreshBtn.setAttribute("aria-label", "Refresh");
  refreshBtn.disabled = state.loading;
  refreshBtn.append(createRefreshIcon());
  refreshBtn.addEventListener("click", () => {
    if (state.tab === "models") void loadModels();
    else if (state.selectedSessionId) void openSessionDetail(state.selectedSessionId);
    else void refreshSessions();
  });
  refreshBtnEl = refreshBtn;

  topActions.append(defaultChip, refreshBtn);
  topbar.append(brand, topActions);

  // Tabs
  const tabs = el("nav", "tabs");
  const tabDefs: Array<{ id: ActiveTab; label: string }> = [
    { id: "sessions", label: `Sessions (${state.sessions.length})` },
    { id: "models", label: "Models & Defaults" },
    { id: "new", label: "+ New Session" },
  ];
  for (const t of tabDefs) {
    const btn = el("button", `tab-btn${state.tab === t.id ? " active" : ""}`, t.label);
    btn.addEventListener("click", () => {
      stopSessionPolling();
      stopSessionsListPolling();
      state.tab = t.id;
      state.error = null;
      if (t.id === "sessions") {
        state.selectedSessionId = null;
      } else if (t.id === "new") {
        if (!state.modelsData) void loadModels();
        else if (!state.newSelFromCard) syncDraftsFromDefaults(true);
      } else if (!state.modelsData) {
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
    content.append(el("div", "banner banner-info", state.notice));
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
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  // Preload models & bridge defaults silently in background so selects are ready immediately
  const tasks: Array<Promise<void>> = [loadModels(true)];
  if (state.sessions.length === 0 && !state.error) {
    tasks.push(refreshSessions());
  }
  await Promise.all(tasks);
  render();
}

void boot();
