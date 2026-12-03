import {
  app,
  handleAbortSession,
  handleDeleteSession,
  handleExportSession,
  handleForkSession,
  handleImportContext,
  handleRenameSession,
  handleReplyPermission,
  handleRevertSession,
  handleSendPrompt,
  handleSetSessionArchived,
  refreshSessions,
  stopSessionPolling,
} from "../api";
import { buildModelSelectorGrid } from "../components/model-selector";
import { buildPromptPresetChips } from "../components/prompt-presets";
import { buildSubagentInspector } from "../components/subagent-inspector";
import {
  copyToClipboard,
  createStatusPill,
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
  renderDiffPatch,
} from "../dom";
import { parseModelString, requestRender, state } from "../state";
import type { SessionStatusData } from "../types";

let mountedSessionId: string | null = null;
const openDiffFiles = new Set<string>();
let navSlot: HTMLElement | null = null;
let summarySlot: HTMLElement | null = null;
let jobsSlot: HTMLElement | null = null;
let permissionsSlot: HTMLElement | null = null;
let exportSlot: HTMLElement | null = null;
let diffsSlot: HTMLElement | null = null;
let messagesSlot: HTMLElement | null = null;

function buildDetailNav(detail: SessionStatusData): HTMLElement {
  const nav = el("div", "row");
  const backBtn = el("button", "btn", "← Sessions");
  backBtn.addEventListener("click", () => {
    stopSessionPolling();
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.exportedTranscript = null;
    state.notice = null;
    state.renamingSessionId = null;
    state.confirmDeleteSessionId = null;
    state.handoffFocusOpen = false;
    mountedSessionId = null;
    openDiffFiles.clear();
    void refreshSessions(true);
    requestRender();
  });

  const actions = el("div", "topbar-actions");
  const forkBtn = el("button", "btn btn-sm", "Fork");
  forkBtn.addEventListener("click", () => void handleForkSession(detail.session_id));
  actions.append(forkBtn);

  const exportBtn = el("button", "btn btn-sm", "Export");
  exportBtn.title = "Export clean Markdown transcript to clipboard";
  exportBtn.addEventListener("click", () => void handleExportSession(detail.session_id));
  actions.append(exportBtn);

  const renameBtn = el("button", "btn btn-sm", "Rename");
  renameBtn.addEventListener("click", () => {
    state.renamingSessionId =
      state.renamingSessionId === detail.session_id ? null : detail.session_id;
    state.renameDraft = detail.title;
    requestRender();
  });
  actions.append(renameBtn);

  const archBtn = el("button", "btn btn-sm", detail.archived ? "Unarchive" : "Archive");
  archBtn.addEventListener(
    "click",
    () => void handleSetSessionArchived(detail.session_id, !detail.archived),
  );
  actions.append(archBtn);

  if (state.confirmDeleteSessionId === detail.session_id) {
    const confirmBtn = el("button", "btn btn-sm btn-danger", "Confirm delete");
    confirmBtn.addEventListener("click", () => void handleDeleteSession(detail.session_id));
    const cancelBtn = el("button", "btn btn-sm", "Cancel");
    cancelBtn.addEventListener("click", () => {
      state.confirmDeleteSessionId = null;
      requestRender();
    });
    actions.append(confirmBtn, cancelBtn);
  } else {
    const delBtn = el("button", "btn btn-sm btn-danger", "Delete");
    delBtn.addEventListener("click", () => {
      state.confirmDeleteSessionId = detail.session_id;
      requestRender();
    });
    actions.append(delBtn);
  }

  if (detail.status === "running") {
    const abortBtn = el("button", "btn btn-sm btn-danger", "Abort");
    abortBtn.addEventListener("click", () => void handleAbortSession(detail.session_id));
    actions.append(abortBtn);
  }

  if (state.canUpdateContext) {
    const attachBtn = el("button", "btn btn-sm", "Attach ID");
    attachBtn.title =
      "Lightweight: attaches only this OpenCode session_id to your next Antigravity message.";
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
          requestRender();
        });
    });

    const importBtn = el(
      "button",
      "btn btn-sm btn-success",
      state.importingContext ? "Summarizing…" : "AI Summary → Chat",
    );
    importBtn.disabled = state.importingContext;
    importBtn.title =
      "Uses OpenCode's own model (non-mutating, without /compact) to distill this session into a concise engineering handoff brief.";
    importBtn.addEventListener("click", () => {
      state.handoffFocusOpen = !state.handoffFocusOpen;
      requestRender();
    });

    actions.append(attachBtn, importBtn);
  }

  if (state.canMessageHost) {
    const chatBtn = el("button", "btn btn-sm btn-primary", "Resume in OpenCode");
    chatBtn.title = "Tells Antigravity to continue working inside this exact OpenCode session.";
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
  return nav;
}

function appendContextBar(summaryCard: HTMLElement, detail: SessionStatusData): void {
  if (!detail.tokens || detail.tokens.total <= 0) return;
  const baseModel = parseModelString(detail.model).model;
  const modelInfo = state.modelsData?.models.find((m) => m.model === baseModel);
  const ctxLimit = modelInfo?.context_limit ?? 0;
  if (ctxLimit <= 0) return;

  const pct = Math.min(100, Math.round((detail.tokens.input / ctxLimit) * 100));
  const bar = el("div", "ctx-bar");
  bar.title = `Context: ${formatCompactTokens(detail.tokens.input)} / ${formatCompactTokens(ctxLimit)} (${pct}%)`;
  const fill = el("div", `ctx-fill${pct >= 85 ? " is-danger" : pct >= 65 ? " is-warn" : ""}`);
  fill.style.width = `${pct}%`;
  bar.append(fill);
  summaryCard.append(bar);
}

function buildDetailSummary(detail: SessionStatusData): HTMLElement {
  const summaryCard = el("div", "card");
  const hRow = el("div", "row");

  if (state.renamingSessionId === detail.session_id) {
    const renameBar = el("div", "inline-bar");
    const input = el("input", "input input-grow");
    input.value = state.renameDraft;
    input.addEventListener("input", () => {
      state.renameDraft = input.value;
    });
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") void handleRenameSession(detail.session_id, state.renameDraft);
      if (ev.key === "Escape") {
        state.renamingSessionId = null;
        requestRender();
      }
    });
    const saveBtn = el("button", "btn btn-sm btn-primary", "Save");
    saveBtn.addEventListener(
      "click",
      () => void handleRenameSession(detail.session_id, state.renameDraft),
    );
    const cancelBtn = el("button", "btn btn-sm", "Cancel");
    cancelBtn.addEventListener("click", () => {
      state.renamingSessionId = null;
      requestRender();
    });
    renameBar.append(input, saveBtn, cancelBtn);
    hRow.append(renameBar);
  } else {
    hRow.append(el("span", "title-text", detail.title));
  }
  hRow.append(createStatusPill(detail.status));

  const meta = el("div", "meta-line");
  meta.append(el("span", "mono", detail.session_id));
  const copyIdBtn = el("button", "btn btn-sm", "Copy ID");
  copyIdBtn.addEventListener("click", () =>
    copyToClipboard(detail.session_id, copyIdBtn, "Copy ID"),
  );
  meta.append(copyIdBtn);

  if (detail.model) meta.append(el("span", undefined, `• ${detail.model}`));
  if (detail.agent) meta.append(el("span", undefined, `• ${detail.agent}`));
  if (detail.git_branch) meta.append(el("span", "pill mono", `git: ${detail.git_branch}`));
  if (detail.tokens && detail.tokens.total > 0) {
    meta.append(el("span", undefined, `• ${formatCompactTokens(detail.tokens.total)} tok`));
  }
  if (detail.cost_usd !== undefined && detail.cost_usd > 0) {
    meta.append(el("span", undefined, `• ${formatCostUsd(detail.cost_usd)}`));
  }

  summaryCard.append(hRow, meta, el("div", "muted mono", detail.cwd));
  appendContextBar(summaryCard, detail);

  if (state.handoffFocusOpen) {
    const focusBar = el("div", "inline-bar");
    const focusInput = el("input", "input input-grow");
    focusInput.placeholder = "Optional handoff focus (e.g. root cause & test results)…";
    focusInput.value = state.handoffFocusDraft;
    focusInput.addEventListener("input", () => {
      state.handoffFocusDraft = focusInput.value;
    });
    const goBtn = el("button", "btn btn-sm btn-success", "Generate & Attach");
    goBtn.disabled = state.importingContext;
    goBtn.addEventListener("click", () => {
      const focus = state.handoffFocusDraft;
      state.handoffFocusOpen = false;
      state.handoffFocusDraft = "";
      void handleImportContext(detail.session_id, focus);
    });
    const cancelFocusBtn = el("button", "btn btn-sm", "Cancel");
    cancelFocusBtn.addEventListener("click", () => {
      state.handoffFocusOpen = false;
      requestRender();
    });
    focusBar.append(focusInput, goBtn, cancelFocusBtn);
    summaryCard.append(focusBar);
  }

  return summaryCard;
}

function buildPendingPermissionsCard(detail: SessionStatusData): HTMLElement | null {
  if (detail.pending_permissions.length === 0) return null;
  const card = el("div", "card card-highlight");
  card.append(
    el("div", "title-text", `Pending runtime permissions (${detail.pending_permissions.length})`),
  );
  for (const perm of detail.pending_permissions) {
    const row = el("div", "row");
    const info = el("div");
    info.append(el("span", "pill pill-running", perm.action));
    if (perm.resources.length > 0) {
      info.append(el("div", "muted mono", perm.resources.join(", ")));
    }
    const btns = el("div", "topbar-actions");
    const allowBtn = el("button", "btn btn-sm btn-success", "Allow once");
    allowBtn.addEventListener(
      "click",
      () => void handleReplyPermission(detail.session_id, perm.id, "once"),
    );
    const rejectBtn = el("button", "btn btn-sm btn-danger", "Reject");
    rejectBtn.addEventListener(
      "click",
      () => void handleReplyPermission(detail.session_id, perm.id, "reject"),
    );
    btns.append(allowBtn, rejectBtn);
    row.append(info, btns);
    card.append(row);
  }
  return card;
}

function buildDetailComposer(detail: SessionStatusData): HTMLElement {
  const composer = el("div", "card");
  composer.append(el("div", "title-text", "Send prompt to this OpenCode session"));

  composer.append(
    buildModelSelectorGrid(
      state.promptSel,
      (next) => {
        state.promptSel = next;
        requestRender();
      },
      { allowInherit: true, inheritLabel: "(Keep session model)" },
    ),
  );

  const textarea = el("textarea", "textarea");
  textarea.placeholder = "Write a follow-up prompt for OpenCode… (Cmd/Ctrl+Enter to send)";
  textarea.value = state.promptDraft;
  textarea.addEventListener("input", () => {
    state.promptDraft = textarea.value;
  });
  textarea.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && !state.sendingPrompt) {
      ev.preventDefault();
      void handleSendPrompt();
    }
  });

  const sendRow = el("div", "row");
  sendRow.append(el("span", "muted mono", `Session: ${detail.session_id}`));
  const sendBtn = el("button", "btn btn-primary", state.sendingPrompt ? "Running…" : "Send Prompt");
  sendBtn.disabled = state.sendingPrompt;
  sendBtn.addEventListener("click", () => void handleSendPrompt());
  sendRow.append(sendBtn);

  composer.append(
    buildPromptPresetChips((preset) => {
      state.promptDraft = preset.prompt;
      textarea.value = preset.prompt;
      textarea.focus();
    }),
    textarea,
    sendRow,
  );
  return composer;
}

function buildDetailDiffs(detail: SessionStatusData): HTMLElement | null {
  if (!detail.diff || detail.diff.files_changed === 0) return null;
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
    detailsEl.open = openDiffFiles.has(f.file);
    detailsEl.addEventListener("toggle", () => {
      if (detailsEl.open) openDiffFiles.add(f.file);
      else openDiffFiles.delete(f.file);
    });
    const summaryEl = document.createElement("summary");
    summaryEl.className = "mono";
    summaryEl.textContent = `[${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`;
    detailsEl.append(summaryEl);
    if (f.patch) {
      detailsEl.append(renderDiffPatch(f.patch));
    }
    diffCard.append(detailsEl);
  }
  return diffCard;
}

function buildDetailMessages(detail: SessionStatusData): HTMLElement {
  const msgsCard = el("div", "card");
  msgsCard.append(el("div", "title-text", `Recent messages (${detail.recent_messages.length})`));
  if (detail.recent_messages.length === 0) {
    msgsCard.append(el("div", "muted", "No messages yet in this session."));
    return msgsCard;
  }

  const list = el("div", "msg-list");
  for (const m of detail.recent_messages) {
    const item = el("div", "msg-item");
    const header = el("div", "row");
    const roleLabel =
      m.tools_used && m.tools_used.length > 0
        ? `${m.role} • tools: ${m.tools_used.join(", ")}`
        : m.role;
    const left = el("div", "inline-bar");
    left.append(el("span", "pill", roleLabel));
    if (m.error) {
      left.append(el("span", "pill pill-failed", "error"));
    }

    const right = el("div", "inline-bar");
    right.append(el("span", "muted", formatRelativeTime(m.created_at)));
    if (m.role === "assistant" && m.text.trim().length > 0) {
      const copyBtn = el("button", "btn btn-sm", "Copy");
      copyBtn.addEventListener("click", () => copyToClipboard(m.text, copyBtn, "Copy"));
      right.append(copyBtn);
    }
    const forkHereBtn = el("button", "btn btn-sm", "Fork here");
    forkHereBtn.title = "Fork session before this message";
    forkHereBtn.addEventListener("click", () => void handleForkSession(detail.session_id, m.id));
    right.append(forkHereBtn);

    if (detail.diff && detail.diff.files_changed > 0) {
      if (state.confirmRevertMessageId === m.id) {
        const confirmRevBtn = el("button", "btn btn-sm btn-danger", "Confirm revert");
        confirmRevBtn.addEventListener(
          "click",
          () => void handleRevertSession(detail.session_id, m.id),
        );
        const cancelRevBtn = el("button", "btn btn-sm", "Cancel");
        cancelRevBtn.addEventListener("click", () => {
          state.confirmRevertMessageId = null;
          requestRender();
        });
        right.append(confirmRevBtn, cancelRevBtn);
      } else {
        const revertBtn = el("button", "btn btn-sm btn-danger", "Revert");
        revertBtn.title = "Revert file changes to this message";
        revertBtn.addEventListener("click", () => {
          state.confirmRevertMessageId = m.id;
          requestRender();
        });
        right.append(revertBtn);
      }
    }

    header.append(left, right);
    item.append(header);
    if (m.error) {
      item.append(el("div", "banner banner-error", m.error));
    }
    item.append(el("div", "msg-body", m.text));
    list.append(item);
  }
  msgsCard.append(list);
  return msgsCard;
}

function buildExportCard(detail: SessionStatusData): HTMLElement | null {
  const exported = state.exportedTranscript;
  if (!exported || exported.session_id !== detail.session_id) return null;

  const card = el("div", "card card-highlight");
  const header = el("div", "row");
  header.append(el("span", "title-text", `Exported Markdown (${exported.message_count} messages)`));

  const btns = el("div", "inline-bar");
  const copyBtn = el("button", "btn btn-sm btn-primary", "Copy");
  copyBtn.addEventListener("click", () => copyToClipboard(exported.markdown, copyBtn, "Copy"));

  const downloadBtn = el("button", "btn btn-sm", "Download .md");
  downloadBtn.addEventListener("click", () => {
    const blob = new Blob([exported.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `opencode-${exported.session_id}.md`;
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  const closeBtn = el("button", "btn btn-sm", "Close");
  closeBtn.addEventListener("click", () => {
    state.exportedTranscript = null;
    requestRender();
  });

  btns.append(copyBtn, downloadBtn, closeBtn);
  header.append(btns);

  const preview = el("textarea", "textarea mono");
  preview.readOnly = true;
  preview.rows = 8;
  preview.value = exported.markdown;
  preview.addEventListener("focus", () => preview.select());

  card.append(header, preview);
  return card;
}

function fillDynamicSlots(detail: SessionStatusData): void {
  navSlot?.replaceChildren(buildDetailNav(detail));
  summarySlot?.replaceChildren(buildDetailSummary(detail));
  const inspectorCard = buildSubagentInspector(detail);
  if (inspectorCard) jobsSlot?.replaceChildren(inspectorCard);
  else jobsSlot?.replaceChildren();
  const permsCard = buildPendingPermissionsCard(detail);
  if (permsCard) permissionsSlot?.replaceChildren(permsCard);
  else permissionsSlot?.replaceChildren();
  const exportCard = buildExportCard(detail);
  if (exportCard) exportSlot?.replaceChildren(exportCard);
  else exportSlot?.replaceChildren();
  const diffCard = buildDetailDiffs(detail);
  if (diffCard) diffsSlot?.replaceChildren(diffCard);
  else diffsSlot?.replaceChildren();
  messagesSlot?.replaceChildren(buildDetailMessages(detail));
}

export function patchSessionDetail(): boolean {
  const detail = state.sessionDetail;
  if (!detail || detail.session_id !== mountedSessionId) return false;
  if (
    !navSlot?.isConnected ||
    !summarySlot?.isConnected ||
    !jobsSlot?.isConnected ||
    !permissionsSlot?.isConnected ||
    !exportSlot?.isConnected ||
    !diffsSlot?.isConnected ||
    !messagesSlot?.isConnected
  ) {
    return false;
  }
  fillDynamicSlots(detail);
  return true;
}

export function renderSessionDetail(container: HTMLElement): void {
  const detail = state.sessionDetail;
  if (!detail) {
    container.append(el("div", "empty-state", "Loading session details…"));
    return;
  }

  if (mountedSessionId !== detail.session_id) {
    mountedSessionId = detail.session_id;
    openDiffFiles.clear();
  }

  navSlot = el("div");
  summarySlot = el("div");
  jobsSlot = el("div");
  permissionsSlot = el("div");
  exportSlot = el("div");
  diffsSlot = el("div");
  messagesSlot = el("div");

  fillDynamicSlots(detail);
  container.append(
    navSlot,
    summarySlot,
    jobsSlot,
    permissionsSlot,
    exportSlot,
    buildDetailComposer(detail),
    diffsSlot,
    messagesSlot,
  );
}
