import { handleCancelJob } from "../api";
import { app } from "../api/client";
import {
  copyToClipboard,
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
} from "../dom";
import { extractError } from "../state";
import type {
  ActiveBackgroundJob,
  CompactMessage,
  SessionStatusData,
  TimelineItem,
} from "../types";
import { buildCollapsible } from "./collapsible";
import { openSheet } from "./sheet";
import { showToast } from "./toast";

export interface SubagentExplorerOptions {
  readonly rootSessionId: string;
  readonly rootLabel: string;
  readonly childSessionId: string;
  readonly childLabel?: string;
}

export interface SubagentExplorerFrame {
  readonly sessionId: string;
  readonly label: string;
}

interface TimelinePayload {
  readonly items?: readonly TimelineItem[];
  readonly has_more?: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncateText(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function buildMessageRow(message: CompactMessage): HTMLElement {
  const item = el("div", "msg-item");
  const header = el("div", "row");
  const left = el("div", "inline-bar");
  left.append(el("span", "pill", message.role));
  if (message.model) left.append(el("span", "muted mono", message.model));
  header.append(left, el("span", "muted", formatRelativeTime(message.created_at)));
  item.append(header);
  item.append(el("div", "msg-body", truncateText(message.text, 600) || "(empty message)"));
  if (message.tools_used && message.tools_used.length > 0) {
    item.append(el("div", "muted mono", `Tools: ${message.tools_used.join(", ")}`));
  }
  if (message.error) item.append(el("div", "banner banner-error", message.error));
  if (message.truncated) item.append(el("div", "muted", "(message truncated)"));
  return item;
}

function buildTimelineRow(item: TimelineItem, key: string, openSet: Set<string>): HTMLElement {
  const row = el("div", "msg-item");
  const header = el("div", "row");
  const left = el("div", "inline-bar");
  const roleLabel = item.kind === "assistant" && item.model ? item.model : item.kind;
  left.append(el("span", "pill", roleLabel));
  if (item.kind === "assistant" && item.in_progress) {
    left.append(el("span", "pill pill-running", "live"));
  }
  if (item.kind === "shell") {
    const status = item.exit !== undefined ? `${item.status} (${item.exit})` : item.status;
    left.append(el("span", "pill", status));
  }
  if (item.kind === "compaction") left.append(el("span", "pill", item.status));
  header.append(left, el("span", "muted", formatRelativeTime(item.created_at)));
  row.append(header);

  if (item.kind === "user") {
    row.append(el("div", "msg-body", truncateText(item.text, 400) || "(empty prompt)"));
    return row;
  }

  if (item.kind === "assistant") {
    const text = item.text.trim();
    if (text.length > 0) {
      const preview = truncateText(text, 280);
      row.append(el("div", "msg-body", preview));
      if (text.length > preview.length) {
        row.append(
          buildCollapsible(
            `${key}:text`,
            "Full assistant message",
            () => el("div", "muted pre-wrap", item.text),
            openSet,
          ),
        );
      }
    }
    if (item.tools.length > 0) {
      const chips = el("div", "chip-row");
      for (const tool of item.tools.slice(0, 8)) {
        const glyph = tool.status === "completed" ? "✓" : tool.status === "error" ? "✗" : "⟳";
        chips.append(el("span", `chip tool-${tool.status}`, `${glyph} ${tool.name}`));
      }
      if (item.tools.length > 8) {
        chips.append(el("span", "muted", `+${item.tools.length - 8} more`));
      }
      row.append(chips);
    }
    if (item.reasoning.length > 0) {
      row.append(
        el(
          "div",
          "muted",
          `${item.reasoning.length} reasoning block${item.reasoning.length === 1 ? "" : "s"}`,
        ),
      );
    }
    if (item.error) row.append(el("div", "banner banner-error", item.error));
    return row;
  }

  if (item.kind === "shell") {
    row.append(el("div", "mono", `$ ${item.command}`));
    if (item.output_preview) {
      row.append(el("pre", "tool-output mono", truncateText(item.output_preview, 600)));
    }
    return row;
  }

  row.append(el("div", "muted", `Context compacted (${item.status})`));
  if (item.summary) {
    row.append(el("div", "muted pre-wrap", truncateText(item.summary, 400)));
  }
  return row;
}

/**
 * Opens a read-only Subagent Explorer sheet for a child session. Navigation
 * happens entirely inside the sheet (breadcrumb + recursive child jobs) and
 * never changes the parent chat route or selected session.
 */
export function openSubagentExplorer(options: SubagentExplorerOptions): () => void {
  const frames: SubagentExplorerFrame[] = [
    { sessionId: options.rootSessionId, label: options.rootLabel },
    {
      sessionId: options.childSessionId,
      label: options.childLabel ?? options.childSessionId,
    },
  ];
  let activeIndex = frames.length - 1;
  let generation = 0;
  const openSteps = new Set<string>();

  const breadcrumbHost = el("div", "inline-bar");
  breadcrumbHost.setAttribute("role", "navigation");
  breadcrumbHost.setAttribute("aria-label", "Subagent breadcrumb");
  breadcrumbHost.style.flexWrap = "wrap";

  const contentHost = el("div");
  contentHost.style.display = "flex";
  contentHost.style.flexDirection = "column";
  contentHost.style.gap = "10px";

  const body = el("div");
  body.style.display = "flex";
  body.style.flexDirection = "column";
  body.style.gap = "8px";
  body.append(breadcrumbHost, contentHost);

  const close = openSheet({ title: "Subagent Explorer", body });

  const renderLoadError = (message: string): void => {
    const card = el("div", "card");
    card.append(el("div", "banner banner-error", message));
    const retry = el("button", "btn btn-sm", "Retry");
    retry.type = "button";
    retry.addEventListener("click", () => {
      void loadActiveFrame();
    });
    card.append(retry);
    contentHost.replaceChildren(card);
  };

  const renderBreadcrumb = (): void => {
    breadcrumbHost.replaceChildren();
    frames.forEach((frame, index) => {
      if (index > 0) {
        const separator = el("span", "muted", ">");
        separator.setAttribute("aria-hidden", "true");
        breadcrumbHost.append(separator);
      }
      const isCurrent = index === activeIndex;
      const label = truncateText(frame.label, isCurrent ? 26 : 20);
      const title = `${frame.label} (${frame.sessionId})`;
      if (isCurrent) {
        const current = el("span", "mono", label);
        current.title = title;
        current.setAttribute("aria-current", "page");
        breadcrumbHost.append(current);
        return;
      }
      const button = el("button", "btn btn-sm btn-ghost", label);
      button.type = "button";
      button.title = title;
      button.addEventListener("click", () => {
        if (index === activeIndex) return;
        frames.splice(index + 1);
        activeIndex = index;
        void loadActiveFrame();
      });
      breadcrumbHost.append(button);
    });
  };

  const descend = (job: ActiveBackgroundJob): void => {
    const childId = job.child_session_id;
    if (!childId) return;
    const existing = frames.findIndex((frame) => frame.sessionId === childId);
    if (existing >= 0) {
      frames.splice(existing + 1);
      activeIndex = existing;
    } else {
      if (frames.length >= 8) {
        showToast("Subagent explorer depth limit reached.", "info");
        return;
      }
      frames.push({ sessionId: childId, label: `${job.kind}: ${job.label}` });
      activeIndex = frames.length - 1;
    }
    void loadActiveFrame();
  };

  const renderFrameContent = (
    detail: SessionStatusData,
    timelineItems: readonly TimelineItem[],
    timelineError: string | null,
  ): void => {
    contentHost.replaceChildren();

    const statusCard = el("div", "card");
    const statusTop = el("div", "row");
    const titleWrap = el("div", "inline-bar");
    titleWrap.append(
      el("span", "title-text", detail.title),
      el("span", `pill pill-${detail.status}`, detail.status),
    );
    const actions = el("div", "inline-bar");
    const refreshBtn = el("button", "btn btn-sm btn-ghost", "Refresh");
    refreshBtn.type = "button";
    refreshBtn.addEventListener("click", () => {
      void loadActiveFrame();
    });
    const copyIdBtn = el("button", "btn btn-sm btn-ghost", "Copy ID");
    copyIdBtn.type = "button";
    copyIdBtn.addEventListener("click", () => {
      copyToClipboard(detail.session_id, copyIdBtn, "Copy ID");
    });
    actions.append(refreshBtn, copyIdBtn);
    statusTop.append(titleWrap, actions);
    statusCard.append(statusTop);

    const meta: string[] = [];
    if (detail.model) meta.push(detail.model);
    if (detail.agent) meta.push(`agent ${detail.agent}`);
    if (detail.cost_usd !== undefined) meta.push(formatCostUsd(detail.cost_usd));
    if (detail.tokens) meta.push(`${formatCompactTokens(detail.tokens.total)} tok`);
    statusCard.append(el("div", "muted mono", meta.join(" · ") || "No model metadata"));
    statusCard.append(el("div", "muted", `Read-only child context · ${detail.session_id}`));
    statusCard.append(el("div", "muted", "The parent chat stays loaded while you explore."));

    const jobs = detail.active_background_jobs ?? [];
    if (jobs.length > 0) {
      const jobsCard = el("div", "card");
      jobsCard.append(el("div", "title-text", `Nested subagents (${jobs.length})`));
      for (const job of jobs) {
        const row = el("div", "row");
        const left = el("div", "inline-bar");
        left.append(el("span", "title-text", `${job.kind}: ${job.label}`));
        if (job.elapsed_seconds !== undefined) {
          left.append(el("span", "muted", `${job.elapsed_seconds}s`));
        }
        row.append(left);
        if (job.child_session_id) {
          const exploreBtn = el("button", "btn btn-sm", "Explore child");
          exploreBtn.type = "button";
          exploreBtn.title = `Open child session ${job.child_session_id} in this explorer`;
          exploreBtn.addEventListener("click", () => descend(job));
          row.append(exploreBtn);
        }
        jobsCard.append(row);
        if (job.current_activity) {
          jobsCard.append(el("div", "muted mono", `Activity: ${job.current_activity}`));
        }
      }
      contentHost.append(statusCard, jobsCard);
    } else {
      contentHost.append(statusCard);
    }

    const messages = Array.isArray(detail.recent_messages) ? detail.recent_messages : [];
    const messagesCard = el("div", "card");
    messagesCard.append(el("div", "title-text", `Recent messages (${messages.length})`));
    if (messages.length === 0) {
      messagesCard.append(el("div", "muted", "No recent messages reported."));
    } else {
      for (const message of messages) messagesCard.append(buildMessageRow(message));
    }
    contentHost.append(messagesCard);

    const timelineCard = el("div", "card");
    const timelineTop = el("div", "row");
    timelineTop.append(
      el(
        "span",
        "title-text",
        timelineError ? "Timeline unavailable" : `Timeline (${timelineItems.length} items)`,
      ),
    );
    timelineCard.append(timelineTop);
    if (timelineError) {
      timelineCard.append(el("div", "muted", timelineError));
    } else if (timelineItems.length === 0) {
      timelineCard.append(el("div", "muted", "No timeline items reported."));
    } else {
      const recent = timelineItems.slice(-30);
      const currentFrame = frames[activeIndex];
      const frameKey = `${currentFrame?.sessionId ?? "frame"}:${activeIndex}`;
      for (const item of recent) {
        timelineCard.append(buildTimelineRow(item, `${frameKey}:${item.id}`, openSteps));
      }
      if (timelineItems.length > recent.length) {
        timelineCard.append(
          el(
            "div",
            "muted",
            `Showing the latest ${recent.length} of ${timelineItems.length} items.`,
          ),
        );
      }
    }
    contentHost.append(timelineCard);
  };

  const loadActiveFrame = async (): Promise<void> => {
    const frame = frames[activeIndex];
    if (!frame) return;
    const request = ++generation;
    renderBreadcrumb();
    contentHost.replaceChildren(el("div", "muted", `Loading ${truncateText(frame.label, 60)}…`));

    try {
      const [statusRes, timelineRes] = await Promise.all([
        app.callServerTool({
          name: "opencode_session_status",
          arguments: {
            session_id: frame.sessionId,
            messages_limit: 20,
            include_diff: false,
          },
        }),
        app.callServerTool({
          name: "opencode_session_timeline",
          arguments: { session_id: frame.sessionId, limit: 40 },
        }),
      ]);
      if (generation !== request || !contentHost.isConnected) return;

      const statusError = extractError(statusRes);
      if (statusError) {
        renderLoadError(statusError);
        return;
      }
      const detail = statusRes.structuredContent as SessionStatusData | undefined;
      if (!detail) {
        renderLoadError("Session status payload was empty.");
        return;
      }

      const timelineError = extractError(timelineRes);
      const timelinePayload = timelineRes.structuredContent as TimelinePayload | undefined;
      const timelineItems = timelinePayload?.items ?? [];
      renderFrameContent(detail, timelineItems, timelineError);
    } catch (error) {
      if (generation !== request || !contentHost.isConnected) return;
      renderLoadError(errorMessage(error));
    }
  };

  void loadActiveFrame();

  return close;
}

export function buildSubagentInspector(detail: SessionStatusData): HTMLElement | null {
  const jobs = detail.active_background_jobs;
  if (!jobs || jobs.length === 0) return null;

  const wrapper = document.createElement("details");
  wrapper.className = "card card-highlight";
  wrapper.open = true;

  const summary = document.createElement("summary");
  summary.className = "workspace-summary";
  const left = el("div", "inline-bar");
  const titlePill = el("span", "pill pill-running");
  titlePill.append(el("span", "status-dot"), document.createTextNode(`${jobs.length} active`));
  left.append(el("span", "title-text", "Live Subagents & Background Jobs"), titlePill);
  summary.append(left);
  wrapper.append(summary);

  const list = el("div", "workspace-cards");
  for (const job of jobs) {
    const item = el("div", "msg-item");
    const header = el("div", "row");
    const badge = el("span", "pill pill-running");
    const elapsed = job.elapsed_seconds !== undefined ? ` (${job.elapsed_seconds}s)` : "";
    badge.append(
      el("span", "status-dot"),
      document.createTextNode(`${job.kind}: ${job.label}${elapsed}`),
    );

    const btns = el("div", "inline-bar");
    if (job.child_session_id) {
      const childId = job.child_session_id;
      const openExplorer = (): void => {
        openSubagentExplorer({
          rootSessionId: detail.session_id,
          rootLabel: detail.title || detail.session_id,
          childSessionId: childId,
          childLabel: `${job.kind}: ${job.label}`,
        });
      };
      const inspectBtn = el("button", "btn btn-sm", "Inspect");
      inspectBtn.type = "button";
      inspectBtn.title = `Explore child session ${childId} without leaving this chat`;
      inspectBtn.setAttribute("aria-haspopup", "dialog");
      inspectBtn.addEventListener("click", openExplorer);
      btns.append(inspectBtn);

      // Convenience: the whole job card is clickable, while the explicit
      // Inspect button stays the keyboard-accessible entry point.
      item.title = "Click to explore this subagent without leaving the chat";
      item.style.cursor = "pointer";
      item.addEventListener("click", (event) => {
        const target = event.target;
        if (target instanceof Element && target.closest("button")) return;
        openExplorer();
      });
    }
    const stopBtn = el("button", "btn btn-sm btn-danger", "Stop");
    stopBtn.type = "button";
    stopBtn.addEventListener(
      "click",
      () => void handleCancelJob(detail.session_id, job.id, job.child_session_id),
    );
    btns.append(stopBtn);

    header.append(badge, btns);
    item.append(header);
    if (job.current_activity) {
      item.append(el("div", "muted mono", `Activity: ${job.current_activity}`));
    }
    list.append(item);
  }
  wrapper.append(list);
  return wrapper;
}
