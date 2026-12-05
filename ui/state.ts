import { disambiguatedWorkspaceLabel } from "./dom";
import type { ModelSelection, OptimisticPrompt, SessionsData, UiState } from "./types";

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
  handoffFocusOpen: false,
  presetLabelDraft: "",
  presetPromptDraft: "",
  searchQuery: "",
  workspaceFilter: "",
  statusFilter: "all",
  groupByWorkspace: true,
  selectedSessionId: null,
  sessionDetail: null,
  timeline: null,
  optimisticPrompts: {},
  exportedTranscript: null,
  promptDrafts: {},
  handoffFocusDrafts: {},
  confirmRevertMessageIds: {},
  openDiffFilesBySession: {},
  sendingPrompts: {},
  abortInFlight: {},
  permissionRepliesInFlight: {},
  promptSel: emptySelection(),
  modelsData: null,
  bridgeDefaults: {},
  defaultsDraft: { ...emptySelection(), permissionMode: "safe" },
  savingDefaults: false,
  providerFilter: "",
  modelSearch: "",
  collapsedWorkspaces: new Set<string>(),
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
  readonly isError?: boolean | undefined;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): string | null {
  if (!result.isError) return null;
  const text = result.content?.find((c) => c.type === "text" && c.text)?.text;
  return text ?? "Tool call failed";
}

export function isSessionsPayload(value: unknown): value is SessionsData {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as Record<string, unknown>)["sessions"])
  );
}

export function getPromptDraft(sessionId: string | null): string {
  if (!sessionId) return "";
  return state.promptDrafts[sessionId] ?? "";
}

export function setPromptDraft(sessionId: string | null, text: string): void {
  if (!sessionId) return;
  if (text.length > 0) state.promptDrafts[sessionId] = text;
  else delete state.promptDrafts[sessionId];
}

export function getHandoffFocusDraft(sessionId: string | null): string {
  if (!sessionId) return "";
  return state.handoffFocusDrafts[sessionId] ?? "";
}

export function setHandoffFocusDraft(sessionId: string | null, text: string): void {
  if (!sessionId) return;
  if (text.length > 0) state.handoffFocusDrafts[sessionId] = text;
  else delete state.handoffFocusDrafts[sessionId];
}

export function getConfirmRevertMessageId(sessionId: string | null): string | null {
  if (!sessionId) return null;
  return state.confirmRevertMessageIds[sessionId] ?? null;
}

export function setConfirmRevertMessageId(
  sessionId: string | null,
  messageId: string | null,
): void {
  if (!sessionId) return;
  if (messageId) state.confirmRevertMessageIds[sessionId] = messageId;
  else delete state.confirmRevertMessageIds[sessionId];
}

export function isSendingPrompt(sessionId: string | null): boolean {
  if (!sessionId) return false;
  return state.sendingPrompts[sessionId] === true;
}

export function setSendingPrompt(sessionId: string | null, sending: boolean): void {
  if (!sessionId) return;
  if (sending) state.sendingPrompts[sessionId] = true;
  else delete state.sendingPrompts[sessionId];
}

export function isAbortInFlight(sessionId: string | null): boolean {
  if (!sessionId) return false;
  return state.abortInFlight[sessionId] === true;
}

export function setAbortInFlight(sessionId: string | null, inFlight: boolean): void {
  if (!sessionId) return;
  if (inFlight) state.abortInFlight[sessionId] = true;
  else delete state.abortInFlight[sessionId];
}

function permissionReplyKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`;
}

export function isPermissionReplyInFlight(sessionId: string, requestId: string): boolean {
  return state.permissionRepliesInFlight[permissionReplyKey(sessionId, requestId)] === true;
}

export function setPermissionReplyInFlight(
  sessionId: string,
  requestId: string,
  inFlight: boolean,
): void {
  const key = permissionReplyKey(sessionId, requestId);
  if (inFlight) state.permissionRepliesInFlight[key] = true;
  else delete state.permissionRepliesInFlight[key];
}

export function getOptimisticPrompts(sessionId: string | null): readonly OptimisticPrompt[] {
  if (!sessionId) return [];
  return state.optimisticPrompts[sessionId] ?? [];
}

let optimisticPromptSeq = 0;

export function addOptimisticPrompt(
  sessionId: string,
  text: string,
  status: OptimisticPrompt["status"] = "queued",
): OptimisticPrompt {
  optimisticPromptSeq += 1;
  const prompt: OptimisticPrompt = {
    clientId: `optimistic-${Date.now()}-${optimisticPromptSeq}`,
    session_id: sessionId,
    text,
    created_at_ms: Date.now(),
    status,
  };
  const existing = state.optimisticPrompts[sessionId] ?? [];
  state.optimisticPrompts[sessionId] = [...existing, prompt];
  return prompt;
}

export function removeOptimisticPrompt(sessionId: string, clientId: string): void {
  const existing = state.optimisticPrompts[sessionId];
  if (!existing) return;
  const next = existing.filter((p) => p.clientId !== clientId);
  if (next.length > 0) state.optimisticPrompts[sessionId] = next;
  else delete state.optimisticPrompts[sessionId];
}

export function clearOptimisticPrompts(sessionId: string): void {
  delete state.optimisticPrompts[sessionId];
}

export function reconcileOptimisticPrompts(
  sessionId: string,
  items: readonly { kind: string; text?: string; created_at?: string }[],
): void {
  const pending = state.optimisticPrompts[sessionId];
  if (!pending || pending.length === 0) return;

  const matchedIds = new Set<string>();
  const usedItemIndexes = new Set<number>();
  for (const prompt of pending) {
    const promptText = prompt.text.trim();
    for (let i = 0; i < items.length; i++) {
      if (usedItemIndexes.has(i)) continue;
      const item = items[i];
      if (item?.kind !== "user" || typeof item.text !== "string") continue;
      if (item.text.trim() !== promptText) continue;
      const createdMs = Date.parse(item.created_at ?? "");
      if (!Number.isNaN(createdMs) && createdMs < prompt.created_at_ms - 5_000) continue;
      matchedIds.add(prompt.clientId);
      usedItemIndexes.add(i);
      break;
    }
  }

  if (matchedIds.size === 0) return;
  const next = pending.filter((p) => !matchedIds.has(p.clientId));
  if (next.length > 0) state.optimisticPrompts[sessionId] = next;
  else delete state.optimisticPrompts[sessionId];
}

export function getOpenDiffFiles(sessionId: string | null): ReadonlySet<string> {
  if (!sessionId) return new Set<string>();
  return state.openDiffFilesBySession[sessionId] ?? new Set<string>();
}

export function setDiffFileOpen(sessionId: string | null, file: string, open: boolean): void {
  if (!sessionId) return;
  const existing = state.openDiffFilesBySession[sessionId] ?? new Set<string>();
  if (open === existing.has(file)) return;
  const next = new Set(existing);
  if (open) next.add(file);
  else next.delete(file);
  if (next.size > 0) state.openDiffFilesBySession[sessionId] = next;
  else delete state.openDiffFilesBySession[sessionId];
}

function applySessionsMetadata(payload: SessionsData): void {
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

export function applySessionsPayload(payload: SessionsData, append = false): void {
  const incoming = Array.isArray(payload.sessions) ? payload.sessions : [];
  if (append) {
    const existingIds = new Set(state.sessions.map((s) => s.session_id));
    state.sessions = [...state.sessions, ...incoming.filter((s) => !existingIds.has(s.session_id))];
  } else {
    state.sessions = incoming;
  }
  applySessionsMetadata(payload);
}

/**
 * Polling refresh: replace the freshly fetched leading page while preserving
 * additional pages the user loaded with "Load more" (the backend page limit
 * is 50, so a poll cannot re-fetch every loaded page).
 */
export function mergeSessionsPollingPayload(payload: SessionsData): void {
  const incoming = Array.isArray(payload.sessions) ? payload.sessions : [];
  const freshIds = new Set(incoming.map((s) => s.session_id));
  const preservedTail = state.sessions.filter((s) => !freshIds.has(s.session_id));
  state.sessions = [...incoming, ...preservedTail];
  applySessionsMetadata(payload);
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
