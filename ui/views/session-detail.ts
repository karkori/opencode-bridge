import {
  app,
  handleAbortSession,
  handleForkSession,
  handleImportContext,
  handleSendPrompt,
  refreshSessions,
  stopSessionPolling,
} from "../api";
import { buildModelSelectorGrid } from "../components/model-selector";
import { createStatusPill, el, formatRelativeTime } from "../dom";
import { requestRender, state } from "../state";
import type { SessionStatusData } from "../types";

function renderDetailNav(detail: SessionStatusData): HTMLElement {
  const nav = el("div", "row");
  const backBtn = el("button", "btn", "← Sessions");
  backBtn.addEventListener("click", () => {
    stopSessionPolling();
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.notice = null;
    void refreshSessions(true);
    requestRender();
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
  return nav;
}

function renderDetailSummary(detail: SessionStatusData): HTMLElement {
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
  return summaryCard;
}

function renderDetailComposer(detail: SessionStatusData): HTMLElement {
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
  return composer;
}

function renderDetailDiffs(detail: SessionStatusData): HTMLElement | null {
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
    const summaryEl = document.createElement("summary");
    summaryEl.className = "mono";
    summaryEl.textContent = `[${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`;
    detailsEl.append(summaryEl);
    if (f.patch) {
      detailsEl.append(el("pre", "diff-patch mono", f.patch));
    }
    diffCard.append(detailsEl);
  }
  return diffCard;
}

function renderDetailMessages(detail: SessionStatusData): HTMLElement {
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
    header.append(el("span", "pill", roleLabel));
    header.append(el("span", "muted", formatRelativeTime(m.created_at)));
    item.append(header, el("div", "msg-body", m.text));
    list.append(item);
  }
  msgsCard.append(list);
  return msgsCard;
}

export function renderSessionDetail(container: HTMLElement): void {
  const detail = state.sessionDetail;
  if (!detail) {
    container.append(el("div", "empty-state", "Loading session details…"));
    return;
  }

  container.append(
    renderDetailNav(detail),
    renderDetailSummary(detail),
    renderDetailComposer(detail),
  );
  const diffCard = renderDetailDiffs(detail);
  if (diffCard) container.append(diffCard);
  container.append(renderDetailMessages(detail));
}
