import {
  app,
  handleDeleteSession,
  handleExportSession,
  handleForkSession,
  handleImportContext,
  handleRenameSession,
  handleSetSessionArchived,
} from "../../api";
import { buildOverflowButton } from "../../components/overflow-menu";
import { openPopover } from "../../components/popover";
import { openQuotaCockpit } from "../../components/quota-cockpit";
import { openSheet } from "../../components/sheet";
import { showToast } from "../../components/toast";
import { runSessionSlashCommand } from "../../api/sessions";
import {
  copyTextReliable,
  copyToClipboard,
  createStatusPill,
  el,
  formatCompactTokens,
  formatCostUsd,
  shortWorkspaceName,
} from "../../dom";
import { goHome } from "../../router";
import {
  getHandoffFocusDraft,
  parseModelString,
  requestRender,
  setHandoffFocusDraft,
  state,
} from "../../state";
import type { SessionStatusData } from "../../types";

export function openExportSheet(detail: SessionStatusData): void {
  const exported = state.exportedTranscript;
  if (!exported || exported.session_id !== detail.session_id) return;

  const preview = el("textarea", "textarea mono");
  preview.readOnly = true;
  preview.rows = 10;
  preview.value = exported.markdown;
  preview.addEventListener("focus", () => preview.select());

  const copyBtn = el("button", "btn btn-sm btn-primary", "Copy");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => copyToClipboard(exported.markdown, copyBtn, "Copy"));

  const saveBtn = el("button", "btn btn-sm", "Save .md");
  saveBtn.type = "button";
  saveBtn.title = "Save Markdown file into <cwd>/.opencode/exports/";
  saveBtn.addEventListener("click", () => {
    void handleExportSession(detail.session_id, true);
  });

  let closeSheetFn: (() => void) | null = null;
  const closeBtn = el("button", "btn btn-sm btn-ghost", "Close");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => {
    state.exportedTranscript = null;
    closeSheetFn?.();
  });

  closeSheetFn = openSheet({
    title: `Exported Markdown (${exported.message_count} messages)`,
    body: preview,
    actions: [copyBtn, saveBtn, closeBtn],
  });
}

function openDeleteConfirmSheet(detail: SessionStatusData): void {
  const body = el(
    "p",
    "muted",
    `Delete session "${detail.title}" (${detail.session_id})? This cannot be undone.`,
  );
  let closeFn: (() => void) | null = null;
  const cancelBtn = el("button", "btn btn-sm", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => closeFn?.());

  const deleteBtn = el("button", "btn btn-sm btn-danger", "Delete");
  deleteBtn.type = "button";
  deleteBtn.addEventListener("click", () => {
    closeFn?.();
    void handleDeleteSession(detail.session_id);
  });

  closeFn = openSheet({
    title: "Delete session?",
    body,
    actions: [cancelBtn, deleteBtn],
  });
}

function appendContextBar(container: HTMLElement, detail: SessionStatusData): void {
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
  container.append(bar);
}

/** Phase 11: opens the Context & Quota Cockpit with an explicit /compact action. */
export function openContextCockpit(detail: SessionStatusData): void {
  openQuotaCockpit({
    detail,
    modelsData: state.modelsData,
    onCompact: () => runSessionSlashCommand(detail.session_id, "compact"),
  });
}

function buildContextChip(detail: SessionStatusData): HTMLButtonElement | null {
  if (!detail.tokens || detail.tokens.total <= 0) return null;
  const chip = el(
    "button",
    "chip chat-context-chip",
    `${formatCompactTokens(detail.tokens.total)} tok`,
  );
  chip.type = "button";
  chip.title = "Open Context & Quota Cockpit (tokens, limits, /compact)";
  chip.setAttribute("aria-haspopup", "dialog");
  chip.addEventListener("click", () => openContextCockpit(detail));
  return chip;
}

export function chatHeaderSignature(detail: SessionStatusData): string {
  return JSON.stringify([
    detail.session_id,
    detail.title,
    detail.status,
    detail.model,
    detail.agent,
    detail.tokens?.total ?? 0,
    detail.tokens?.input ?? 0,
    detail.cost_usd ?? 0,
    detail.archived ?? false,
    detail.live_phase ?? "",
    detail.latest_milestone ?? "",
    // Phase 10 (F3): TODO + VCS changes must repaint the header chips.
    (detail.todos ?? []).map((t) => `${t.status}:${t.content}`).join("|"),
    detail.vcs
      ? [
          detail.vcs.branch ?? "",
          detail.vcs.dirty === true ? "dirty" : "clean",
          detail.vcs.ahead ?? 0,
          detail.vcs.behind ?? 0,
        ].join(":")
      : "",
    detail.queued_inbox_count ?? 0,
    detail.pending_forms_count ?? 0,
    state.renamingSessionId === detail.session_id,
    state.handoffFocusOpen,
    state.importingContext,
    state.canUpdateContext,
    state.canMessageHost,
  ]);
}

function buildLiveMilestoneBar(detail: SessionStatusData): HTMLElement | null {
  if (detail.status !== "running") return null;
  const phase = nonBlank(detail.live_phase);
  const milestone = nonBlank(detail.latest_milestone);
  if (!phase && !milestone) return null;

  const bar = el("div", "live-milestone-bar");
  bar.setAttribute("role", "status");
  bar.setAttribute("aria-live", "polite");
  if (phase) bar.append(el("span", "live-phase-badge", phase));
  if (milestone) {
    const text = el("span", "live-milestone-text", milestone);
    text.title = milestone;
    bar.append(text);
  }
  return bar;
}

function nonBlank(value: string | undefined): string {
  if (value === undefined) return "";
  return value.trim().length > 0 ? value : "";
}

/**
 * Phase 14: compact queue/forms pills keep pending work visible in the chat
 * header without opening a sheet. Counts are omitted when zero/undefined.
 */
function appendInboxIndicators(metaRow: HTMLElement, detail: SessionStatusData): void {
  const queued = detail.queued_inbox_count ?? 0;
  if (queued > 0) {
    const suffix = queued === 1 ? "" : "s";
    const pill = el("span", "pill pill-info chat-inbox-pill", `Queue: ${queued}`);
    pill.title = `${queued} message${suffix} queued for the agent`;
    pill.setAttribute("aria-label", `${queued} queued inbox message${suffix}`);
    metaRow.append(pill);
  }

  const forms = detail.pending_forms_count ?? 0;
  if (forms > 0) {
    const suffix = forms === 1 ? "" : "s";
    const pill = el("span", "pill pill-warn chat-forms-pill", `Forms: ${forms}`);
    pill.title = `${forms} form${suffix} awaiting your input`;
    pill.setAttribute("aria-label", `${forms} pending form${suffix}`);
    metaRow.append(pill);
  }
}

const TODO_DONE_STATUSES = new Set(["completed", "complete", "done"]);
const TODO_ACTIVE_STATUSES = new Set(["in_progress", "in-progress", "running", "active"]);

function normalizeTodoStatus(status: string): string {
  return status.trim().toLowerCase();
}

function todoStatusMarker(status: string): string {
  const normalized = normalizeTodoStatus(status);
  if (TODO_DONE_STATUSES.has(normalized)) return "✓";
  if (TODO_ACTIVE_STATUSES.has(normalized)) return "◐";
  return "○";
}

function todoStatusLabel(status: string): string {
  const normalized = normalizeTodoStatus(status);
  if (TODO_DONE_STATUSES.has(normalized)) return "completed";
  if (TODO_ACTIVE_STATUSES.has(normalized)) return "in progress";
  return "pending";
}

/** Phase 10 (F3): compact branch chip; dirty state is text (`*`), never color-only. */
function buildVcsChip(detail: SessionStatusData): HTMLElement | null {
  const branch = nonBlank(detail.vcs?.branch);
  if (!branch) return null;

  const dirty = detail.vcs?.dirty === true;
  const ahead = detail.vcs?.ahead ?? 0;
  const behind = detail.vcs?.behind ?? 0;

  const chip = el("span", "vcs-chip");
  chip.append(el("span", "vcs-chip-branch", branch));
  if (dirty) {
    const marker = el("span", "vcs-chip-dirty", "*");
    marker.setAttribute("aria-hidden", "true");
    chip.append(marker);
  }

  const labelParts = [`Branch ${branch}`];
  if (dirty) labelParts.push("uncommitted changes");
  if (ahead > 0) labelParts.push(`${ahead} ahead`);
  if (behind > 0) labelParts.push(`${behind} behind`);
  chip.title = labelParts.join(" · ");
  chip.setAttribute("aria-label", labelParts.join(", "));
  return chip;
}

/** Phase 10 (F3): `TODOs done/total` chip that opens a lightweight TODO list popover. */
function buildTodoChip(detail: SessionStatusData): HTMLElement | null {
  const todos = detail.todos ?? [];
  if (todos.length === 0) return null;

  const done = todos.filter((t) => TODO_DONE_STATUSES.has(normalizeTodoStatus(t.status))).length;
  const chip = el("button", "todo-chip", `TODOs ${done}/${todos.length}`);
  chip.type = "button";
  chip.setAttribute("aria-haspopup", "dialog");
  chip.setAttribute("aria-expanded", "false");
  chip.setAttribute("aria-label", `Agent TODOs: ${done} of ${todos.length} completed`);
  chip.title = "Agent TODOs";

  chip.addEventListener("click", () => {
    const body = el("div", "picker");
    body.append(el("div", "picker-group", `Agent TODOs (${done}/${todos.length})`));
    const list = el("div", "todo-list");
    list.setAttribute("role", "list");
    for (const todo of todos) {
      const markerText = todoStatusMarker(todo.status);
      const statusLabel = todoStatusLabel(todo.status);
      const row = el("div", "todo-row");
      row.setAttribute("role", "listitem");
      row.setAttribute("aria-label", `${statusLabel}: ${todo.content}`);
      const marker = el("span", "todo-marker", markerText);
      marker.setAttribute("aria-hidden", "true");
      const text = el("div", "todo-body");
      text.append(el("span", "todo-text", todo.content));
      const hintParts = [statusLabel];
      const priority = nonBlank(todo.priority);
      if (priority) hintParts.push(priority);
      text.append(el("span", "todo-hint muted", hintParts.join(" · ")));
      row.append(marker, text);
      list.append(row);
    }
    body.append(list);
    openPopover(chip, body, { placement: "down", ariaLabel: "Agent TODOs" });
  });

  return chip;
}

export function buildChatHeader(detail: SessionStatusData, onBack: () => void): HTMLElement {
  const header = el("div", "chat-header");

  const row1 = el("div", "chat-header-row");
  const left = el("div", "chat-header-left");

  const backBtn = el("button", "btn btn-sm btn-ghost btn-icon", "←");
  backBtn.type = "button";
  backBtn.title = "Back to sessions";
  backBtn.setAttribute("aria-label", "Back to sessions");
  backBtn.addEventListener("click", () => {
    onBack();
    goHome();
  });
  left.append(backBtn);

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
        ev.stopPropagation();
        state.renamingSessionId = null;
        requestRender();
      }
    });
    const saveBtn = el("button", "btn btn-sm btn-primary", "Save");
    saveBtn.type = "button";
    saveBtn.addEventListener(
      "click",
      () => void handleRenameSession(detail.session_id, state.renameDraft),
    );
    const cancelBtn = el("button", "btn btn-sm btn-ghost", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      state.renamingSessionId = null;
      requestRender();
    });
    renameBar.append(input, saveBtn, cancelBtn);
    left.append(renameBar);
  } else {
    const titleBtn = el("button", "chat-title-btn", detail.title);
    titleBtn.type = "button";
    titleBtn.title = "Click to rename session";
    titleBtn.addEventListener("click", () => {
      state.renamingSessionId = detail.session_id;
      state.renameDraft = detail.title;
      requestRender();
    });
    left.append(titleBtn);
  }

  const right = el("div", "inline-bar");
  right.append(createStatusPill(detail.status));

  const overflowBtn = buildOverflowButton([
    {
      label: "Copy session ID",
      onSelect: () => {
        void copyTextReliable(detail.session_id).then((ok) => {
          if (ok) showToast(`Copied ${detail.session_id}`);
        });
      },
    },
    {
      label: "Rename",
      onSelect: () => {
        state.renamingSessionId = detail.session_id;
        state.renameDraft = detail.title;
        requestRender();
      },
    },
    {
      label: "Fork session",
      onSelect: () => void handleForkSession(detail.session_id),
    },
    {
      label: "Export Markdown…",
      onSelect: () => {
        void handleExportSession(detail.session_id).then(() => {
          openExportSheet(detail);
        });
      },
    },
    {
      label: state.importingContext ? "Summarizing…" : "Send summary to chat",
      hidden: !state.canUpdateContext,
      onSelect: () => {
        state.handoffFocusOpen = !state.handoffFocusOpen;
        requestRender();
      },
    },
    {
      label: "Attach ID to chat",
      hidden: !state.canUpdateContext,
      onSelect: () => {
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
      },
    },
    {
      label: "Resume in OpenCode",
      hidden: !state.canMessageHost,
      onSelect: () => {
        void app.sendMessage({
          role: "user",
          content: [
            {
              type: "text",
              text: `/opencode Inspect and stay bound to existing OpenCode session ${detail.session_id} ("${detail.title}" in ${detail.cwd}) using opencode_session_status so we can continue working in that same OpenCode session.`,
            },
          ],
        });
      },
    },
    {
      label: detail.archived ? "Unarchive" : "Archive",
      onSelect: () => void handleSetSessionArchived(detail.session_id, !detail.archived),
    },
    {
      label: "Delete…",
      danger: true,
      onSelect: () => openDeleteConfirmSheet(detail),
    },
  ]);

  right.append(overflowBtn);
  row1.append(left, right);

  const metaParts: string[] = [shortWorkspaceName(detail.cwd)];
  if (detail.model) metaParts.push(detail.model);
  if (detail.agent) metaParts.push(detail.agent);
  if (detail.tokens && detail.tokens.total > 0) {
    metaParts.push(`${formatCompactTokens(detail.tokens.total)} tok`);
  }
  if (detail.cost_usd !== undefined && detail.cost_usd > 0) {
    metaParts.push(formatCostUsd(detail.cost_usd));
  }
  const metaRow = el("div", "chat-header-meta muted");
  metaRow.title = `${detail.session_id} · ${detail.cwd}`;
  metaRow.append(el("span", "chat-header-meta-text", metaParts.join(" · ")));

  const contextChip = buildContextChip(detail);
  if (contextChip) metaRow.append(contextChip);

  const vcsChip = buildVcsChip(detail);
  if (vcsChip) metaRow.append(vcsChip);
  const todoChip = buildTodoChip(detail);
  if (todoChip) metaRow.append(todoChip);
  appendInboxIndicators(metaRow, detail);

  header.append(row1);
  const liveBar = buildLiveMilestoneBar(detail);
  if (liveBar) header.append(liveBar);
  header.append(metaRow);
  appendContextBar(header, detail);

  if (state.handoffFocusOpen) {
    const focusBar = el("div", "inline-bar");
    const focusInput = el("input", "input input-grow");
    focusInput.placeholder = "Optional handoff focus (e.g. root cause & test results)…";
    focusInput.value = getHandoffFocusDraft(detail.session_id);
    focusInput.addEventListener("input", () => {
      setHandoffFocusDraft(detail.session_id, focusInput.value);
    });
    const goBtn = el("button", "btn btn-sm btn-primary", "Generate & Attach");
    goBtn.type = "button";
    goBtn.disabled = state.importingContext;
    goBtn.addEventListener("click", () => {
      const focus = getHandoffFocusDraft(detail.session_id);
      state.handoffFocusOpen = false;
      setHandoffFocusDraft(detail.session_id, "");
      void handleImportContext(detail.session_id, focus);
    });
    const cancelFocusBtn = el("button", "btn btn-sm btn-ghost", "Cancel");
    cancelFocusBtn.type = "button";
    cancelFocusBtn.addEventListener("click", () => {
      state.handoffFocusOpen = false;
      requestRender();
    });
    focusBar.append(focusInput, goBtn, cancelFocusBtn);
    header.append(focusBar);
  }

  return header;
}
