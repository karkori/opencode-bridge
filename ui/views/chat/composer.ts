import { handleAbortSession, handleReplyPermission, handleSendPrompt } from "../../api";
import { buildAgentChip, buildModelChip } from "../../components/model-picker";
import { openPopover } from "../../components/popover";
import { BUILTIN_PROMPT_PRESETS } from "../../components/prompt-presets";
import { buildSubagentInspector } from "../../components/subagent-inspector";
import { el, renderDiffPatch } from "../../dom";
import {
  getOpenDiffFiles,
  getPromptDraft,
  isAbortInFlight,
  isPermissionReplyInFlight,
  isSendingPrompt,
  setDiffFileOpen,
  setPromptDraft,
  state,
} from "../../state";
import type { SessionStatusData } from "../../types";

let permsSlot: HTMLElement | null = null;
let jobsSlot: HTMLElement | null = null;
let changesSlot: HTMLElement | null = null;
let actionsSlot: HTMLElement | null = null;

let lastPermsSignature = "";
let lastJobsSignature = "";
let lastChangesSignature = "";
let lastActionsSignature = "";

export function clearComposerCaches(): void {
  permsSlot = null;
  jobsSlot = null;
  changesSlot = null;
  actionsSlot = null;
  lastPermsSignature = "";
  lastJobsSignature = "";
  lastChangesSignature = "";
  lastActionsSignature = "";
}

function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function permissionsSignature(detail: SessionStatusData): string {
  const perms = detail.pending_permissions
    .map((perm) =>
      [
        perm.id,
        perm.action,
        perm.resources.join(","),
        isPermissionReplyInFlight(detail.session_id, perm.id) ? "1" : "0",
      ].join(":"),
    )
    .join("|");
  return `${detail.session_id}|${perms}`;
}

function subagentsSignature(detail: SessionStatusData): string {
  const jobs = (detail.active_background_jobs ?? [])
    .map((job) =>
      [
        job.id,
        job.kind,
        job.status,
        job.label,
        job.child_session_id ?? "",
        job.elapsed_seconds ?? "",
        job.current_activity ?? "",
      ].join(":"),
    )
    .join("|");
  return `${detail.session_id}|${jobs}`;
}

function changesSignature(detail: SessionStatusData): string {
  const diff = detail.diff;
  if (!diff || diff.files_changed === 0) return `${detail.session_id}|`;
  const files = diff.files
    .map((file) =>
      [
        file.file,
        file.status,
        file.additions,
        file.deletions,
        file.patch ? hashText(file.patch) : "",
      ].join(":"),
    )
    .join("|");
  return `${detail.session_id}|${diff.files_changed}:${diff.total_additions}:${diff.total_deletions}|${files}`;
}

function actionsSignature(detail: SessionStatusData): string {
  return [
    detail.session_id,
    detail.status,
    isSendingPrompt(detail.session_id) ? "1" : "0",
    isAbortInFlight(detail.session_id) ? "1" : "0",
  ].join("|");
}

function buildPendingPermissionsBar(detail: SessionStatusData): HTMLElement | null {
  if (detail.pending_permissions.length === 0) return null;
  const wrap = el("div", "composer-perms");
  for (const perm of detail.pending_permissions) {
    const row = el("div", "perm-bar");
    const info = el("div", "perm-info");
    info.append(el("span", "pill pill-running", perm.action));
    if (perm.resources.length > 0) {
      info.append(el("span", "muted mono", perm.resources.join(", ")));
    }
    const btns = el("div", "inline-bar");
    const replyInFlight = isPermissionReplyInFlight(detail.session_id, perm.id);
    const allowBtn = el(
      "button",
      "btn btn-sm btn-primary",
      replyInFlight ? "Replying…" : "Allow once",
    );
    allowBtn.type = "button";
    allowBtn.disabled = replyInFlight;
    allowBtn.addEventListener(
      "click",
      () => void handleReplyPermission(detail.session_id, perm.id, "once"),
    );
    const rejectBtn = el("button", "btn btn-sm btn-danger", "Reject");
    rejectBtn.type = "button";
    rejectBtn.disabled = replyInFlight;
    rejectBtn.addEventListener(
      "click",
      () => void handleReplyPermission(detail.session_id, perm.id, "reject"),
    );
    btns.append(allowBtn, rejectBtn);
    row.append(info, btns);
    wrap.append(row);
  }
  return wrap;
}

function buildSubagentsCollapsible(detail: SessionStatusData): HTMLElement | null {
  const inspector = buildSubagentInspector(detail);
  if (!inspector) return null;
  const count = detail.active_background_jobs?.length ?? 0;
  const det = document.createElement("details");
  det.className = "step";
  const sum = document.createElement("summary");
  sum.textContent = count === 1 ? "1 subagent running" : `${count} subagents running`;
  det.append(sum, inspector);
  return det;
}

function buildChangesCollapsible(detail: SessionStatusData): HTMLElement | null {
  if (!detail.diff || detail.diff.files_changed === 0) return null;
  const det = document.createElement("details");
  det.className = "step";
  const sum = document.createElement("summary");
  sum.textContent = `◧ ${detail.diff.files_changed} files changed +${detail.diff.total_additions} −${detail.diff.total_deletions}`;
  det.append(sum);

  const list = el("div", "step-body");
  const openDiffFiles = getOpenDiffFiles(detail.session_id);
  for (const f of detail.diff.files) {
    const fileDet = document.createElement("details");
    fileDet.open = openDiffFiles.has(f.file);
    fileDet.addEventListener("toggle", () => {
      setDiffFileOpen(detail.session_id, f.file, fileDet.open);
    });
    const fileSum = document.createElement("summary");
    fileSum.className = "mono";
    fileSum.textContent = `[${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`;
    fileDet.append(fileSum);
    if (f.patch) {
      fileDet.append(renderDiffPatch(f.patch));
    }
    list.append(fileDet);
  }
  det.append(list);
  return det;
}

function openPresetsPopover(
  anchor: HTMLElement,
  textarea: HTMLTextAreaElement,
  sessionId: string,
): void {
  const allPresets = [...BUILTIN_PROMPT_PRESETS, ...(state.bridgeDefaults.prompt_presets ?? [])];
  const menu = el("div", "menu");
  let closeFn: (() => void) | null = null;
  for (const preset of allPresets) {
    const btn = el("button", "menu-item", preset.label);
    btn.type = "button";
    btn.title = preset.prompt;
    btn.addEventListener("click", () => {
      setPromptDraft(sessionId, preset.prompt);
      textarea.value = preset.prompt;
      autoGrowTextarea(textarea);
      textarea.focus();
      closeFn?.();
    });
    menu.append(btn);
  }
  closeFn = openPopover(anchor, menu, { placement: "up" });
}

function autoGrowTextarea(ta: HTMLTextAreaElement): void {
  ta.style.height = "auto";
  const maxPx = 200;
  ta.style.height = `${Math.min(maxPx, Math.max(44, ta.scrollHeight))}px`;
}

function renderComposerActions(detail: SessionStatusData): void {
  if (!actionsSlot) return;
  const isRunning = detail.status === "running";
  const sending = isSendingPrompt(detail.session_id);
  const sendBtn = el(
    "button",
    "btn btn-sm btn-primary",
    sending ? "Sending…" : isRunning ? "Queue" : "Send",
  );
  sendBtn.type = "button";
  sendBtn.disabled = sending;
  sendBtn.addEventListener("click", () => void handleSendPrompt());

  const nodes: HTMLElement[] = [];
  if (isRunning) {
    const aborting = isAbortInFlight(detail.session_id);
    const stopBtn = el("button", "btn btn-sm btn-danger", aborting ? "Stopping…" : "Stop");
    stopBtn.type = "button";
    stopBtn.disabled = aborting;
    stopBtn.addEventListener("click", () => void handleAbortSession(detail.session_id));
    nodes.push(stopBtn);
  }
  nodes.push(sendBtn);
  actionsSlot.replaceChildren(...nodes);
}

export function patchComposerDynamic(detail: SessionStatusData): void {
  const permsSig = permissionsSignature(detail);
  if (permsSig !== lastPermsSignature) {
    lastPermsSignature = permsSig;
    const perms = buildPendingPermissionsBar(detail);
    if (perms) permsSlot?.replaceChildren(perms);
    else permsSlot?.replaceChildren();
  }

  const jobsSig = subagentsSignature(detail);
  if (jobsSig !== lastJobsSignature) {
    lastJobsSignature = jobsSig;
    const jobs = buildSubagentsCollapsible(detail);
    if (jobs) jobsSlot?.replaceChildren(jobs);
    else jobsSlot?.replaceChildren();
  }

  const changesSig = changesSignature(detail);
  if (changesSig !== lastChangesSignature) {
    lastChangesSignature = changesSig;
    const changes = buildChangesCollapsible(detail);
    if (changes) changesSlot?.replaceChildren(changes);
    else changesSlot?.replaceChildren();
  }

  const actionsSig = actionsSignature(detail);
  if (actionsSig !== lastActionsSignature) {
    lastActionsSignature = actionsSig;
    renderComposerActions(detail);
  }
}

export function buildChatComposer(detail: SessionStatusData): HTMLElement {
  lastPermsSignature = "";
  lastJobsSignature = "";
  lastChangesSignature = "";
  lastActionsSignature = "";
  const composer = el("div", "chat-composer");

  permsSlot = el("div");
  jobsSlot = el("div");
  changesSlot = el("div");
  actionsSlot = el("div", "inline-bar");

  const box = el("div", "composer-box");
  const textarea = el("textarea", "textarea composer-textarea");
  textarea.rows = 2;
  textarea.placeholder = "Message OpenCode… (Enter to send, Shift+Enter for newline)";
  textarea.value = getPromptDraft(detail.session_id);

  textarea.addEventListener("input", () => {
    const prev = getPromptDraft(detail.session_id);
    setPromptDraft(detail.session_id, textarea.value);
    autoGrowTextarea(textarea);
    if (prev.length === 0 && textarea.value === "/") {
      openPresetsPopover(presetsBtn, textarea, detail.session_id);
    }
  });

  textarea.addEventListener("keydown", (ev) => {
    if (
      ev.key === "Enter" &&
      !ev.shiftKey &&
      !ev.isComposing &&
      !isSendingPrompt(detail.session_id)
    ) {
      ev.preventDefault();
      void handleSendPrompt();
    }
  });

  const chipsRow = el("div", "composer-chips");
  const leftChips = el("div", "inline-bar");
  const pickerSlot = el("div", "inline-bar");

  const renderPickers = (): void => {
    const modelChip = buildModelChip(
      state.promptSel,
      (next) => {
        state.promptSel = next;
        renderPickers();
      },
      {
        allowInherit: true,
        inheritLabel: detail.model || "Keep model",
        placement: "up",
      },
    );
    const agentChip = buildAgentChip(
      state.promptSel,
      (next) => {
        state.promptSel = next;
        renderPickers();
      },
      { inheritLabel: detail.agent || "Default agent", placement: "up" },
    );
    pickerSlot.replaceChildren(modelChip, agentChip);
  };
  renderPickers();

  const presetsBtn = el("button", "chip", "Presets ▾");
  presetsBtn.type = "button";
  presetsBtn.addEventListener("click", () =>
    openPresetsPopover(presetsBtn, textarea, detail.session_id),
  );

  leftChips.append(pickerSlot, presetsBtn);
  chipsRow.append(leftChips, actionsSlot);

  box.append(textarea, chipsRow);
  composer.append(permsSlot, jobsSlot, changesSlot, box);

  patchComposerDynamic(detail);
  return composer;
}
