import { disambiguatedWorkspaceLabel } from "./dom";
import type { ModelSelection, SessionsData, UiState } from "./types";

export const emptySelection = (): ModelSelection => ({
  provider: "",
  model: "",
  variant: "",
  agent: "",
});

export const state: UiState = {
  route: "list",
  loading: true,
  syncing: false,
  error: null,
  notice: null,
  sessions: [],
  knownWorkspaces: [],
  activeCount: 0,
  daemonConnected: true,
  serverVersion: null,
  nextCursor: null,
  showArchived: false,
  loadingMore: false,
  renamingSessionId: null,
  renameDraft: "",
  confirmDeleteSessionId: null,
  handoffFocusOpen: false,
  handoffFocusDraft: "",
  confirmRevertMessageId: null,
  presetLabelDraft: "",
  presetPromptDraft: "",
  searchQuery: "",
  workspaceFilter: "",
  statusFilter: "all",
  groupByWorkspace: true,
  selectedSessionId: null,
  sessionDetail: null,
  timeline: null,
  optimisticPrompt: null,
  exportedTranscript: null,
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

let refreshBtnEl: HTMLButtonElement | null = null;
let sessionsListContainerEl: HTMLElement | null = null;
let renderCallback: (() => void) | null = null;
let renderSessionCardsCallback: ((container: HTMLElement) => void) | null = null;
let patchSessionDetailCallback: (() => boolean) | null = null;

export function setRefreshButton(btn: HTMLButtonElement | null): void {
  refreshBtnEl = btn;
}

export function setSyncing(active: boolean): void {
  state.syncing = active;
  if (refreshBtnEl && refreshBtnEl.isConnected) {
    refreshBtnEl.classList.toggle("is-spinning", active || state.loading);
  }
}

export function setSessionsListContainer(el: HTMLElement | null): void {
  sessionsListContainerEl = el;
}

export function getSessionsListContainer(): HTMLElement | null {
  return sessionsListContainerEl;
}

export function setRenderFn(fn: () => void): void {
  renderCallback = fn;
}

export function requestRender(): void {
  renderCallback?.();
}

export function setRenderSessionCardsFn(fn: (container: HTMLElement) => void): void {
  renderSessionCardsCallback = fn;
}

export function requestRenderSessionCards(container: HTMLElement): void {
  renderSessionCardsCallback?.(container);
}

export function setPatchSessionDetailFn(fn: () => boolean): void {
  patchSessionDetailCallback = fn;
}

export function requestPatchSessionDetail(): boolean {
  return patchSessionDetailCallback ? patchSessionDetailCallback() : false;
}

export function parseModelString(raw: string | undefined): {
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

export function composeModelString(sel: Pick<ModelSelection, "model" | "variant">): string {
  if (!sel.model) return "";
  return sel.variant ? `${sel.model}#${sel.variant}` : sel.model;
}

export function selectionFromSpec(spec: string | undefined, agent?: string): ModelSelection {
  const parsed = parseModelString(spec);
  return {
    provider: parsed.provider,
    model: parsed.model,
    variant: parsed.variant,
    agent: agent ?? "",
  };
}

export function getKnownWorkspaces(): Array<{ cwd: string; label: string; count: number }> {
  const counts = new Map<string, number>();
  for (const cwd of state.knownWorkspaces) {
    counts.set(cwd, 0);
  }
  for (const s of state.sessions) {
    counts.set(s.cwd, (counts.get(s.cwd) ?? 0) + 1);
  }
  if (counts.size === 0 && state.modelsData?.cwd) {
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

export function extractError(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}): string | null {
  if (!result.isError) return null;
  const text = result.content?.find((c) => c.type === "text" && c.text)?.text;
  return text ?? "Tool call failed";
}

export function applySessionsPayload(payload: SessionsData, append = false): void {
  const incoming = Array.isArray(payload.sessions) ? payload.sessions : [];
  if (append) {
    const existingIds = new Set(state.sessions.map((s) => s.session_id));
    state.sessions = [...state.sessions, ...incoming.filter((s) => !existingIds.has(s.session_id))];
  } else {
    state.sessions = incoming;
  }
  state.activeCount = typeof payload.active_count === "number" ? payload.active_count : 0;
  state.nextCursor = typeof payload.next_cursor === "string" ? payload.next_cursor : null;
  if (typeof payload.server_version === "string" && payload.server_version.length > 0) {
    state.serverVersion = payload.server_version;
  }
  const knownSet = new Set(state.knownWorkspaces);
  if (Array.isArray(payload.workspaces)) {
    for (const dir of payload.workspaces) {
      if (dir) knownSet.add(dir);
    }
  }
  for (const s of state.sessions) {
    knownSet.add(s.cwd);
  }
  state.knownWorkspaces = [...knownSet];
  if (!state.newCwd && state.sessions[0]?.cwd) {
    state.newCwd = state.sessions[0].cwd;
  }
}

export function syncDraftsFromDefaults(forceNewSessionSync = false): void {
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
