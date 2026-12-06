import {
  app,
  handleAbortSession,
  handleForkSession,
  handleRevertSession,
  loadTimeline,
} from "../../api";
import { buildCollapsible } from "../../components/collapsible";
import { reconcileKeyed } from "../../components/keyed-list";
import { renderMarkdown } from "../../components/markdown";
import { buildOverflowButton } from "../../components/overflow-menu";
import { openPopover } from "../../components/popover";
import {
  copyToClipboard,
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
} from "../../dom";
import {
  getConfirmRevertMessageId,
  getOptimisticPrompts,
  isAbortInFlight,
  requestRender,
  setConfirmRevertMessageId,
  state,
} from "../../state";
import type {
  ModelItem,
  RetryTurnEventDetail,
  SessionStatusData,
  TimelineItem,
  TimelineTool,
} from "../../types";

const openSteps = new Set<string>();

export function clearTimelineOpenSteps(): void {
  openSteps.clear();
}

type AssistantItem = Extract<TimelineItem, { kind: "assistant" }>;

type TimelineBlock =
  | {
      readonly kind: "user";
      readonly key: string;
      readonly item: Extract<TimelineItem, { kind: "user" }>;
    }
  | {
      readonly kind: "turn";
      readonly key: string;
      readonly items: readonly AssistantItem[];
      readonly nextItemId?: string;
    }
  | {
      readonly kind: "shell";
      readonly key: string;
      readonly item: Extract<TimelineItem, { kind: "shell" }>;
    }
  | {
      readonly kind: "compaction";
      readonly key: string;
      readonly item: Extract<TimelineItem, { kind: "compaction" }>;
    };

function groupTimelineBlocks(items: readonly TimelineItem[]): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];
  let i = 0;
  while (i < items.length) {
    const cur = items[i];
    if (!cur) break;
    if (cur.kind === "assistant") {
      const group: AssistantItem[] = [cur];
      let j = i + 1;
      while (j < items.length && items[j]?.kind === "assistant") {
        group.push(items[j] as AssistantItem);
        j += 1;
      }
      const nextItem = items[j];
      blocks.push({
        kind: "turn",
        key: cur.id,
        items: group,
        ...(nextItem ? { nextItemId: nextItem.id } : {}),
      });
      i = j;
    } else if (cur.kind === "user") {
      blocks.push({ kind: "user", key: cur.id, item: cur });
      i += 1;
    } else if (cur.kind === "shell") {
      blocks.push({ kind: "shell", key: cur.id, item: cur });
      i += 1;
    } else {
      blocks.push({ kind: "compaction", key: cur.id, item: cur });
      i += 1;
    }
  }
  return blocks;
}

function formatDurationMs(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  const sec = Math.round(ms / 1_000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

/** Phase 10 (F8): compact per-turn cost/token badge for the turn metadata row. */
function buildTurnCostMeta(items: readonly AssistantItem[]): HTMLElement | null {
  const totalCost = items.reduce((sum, it) => sum + (it.cost_usd ?? 0), 0);
  const totalTokens = items.reduce((sum, it) => sum + (it.tokens?.total ?? 0), 0);
  const parts: string[] = [];
  if (totalCost > 0) parts.push(formatCostUsd(totalCost));
  if (totalTokens > 0) parts.push(`${formatCompactTokens(totalTokens)} tok`);
  if (parts.length === 0) return null;

  const badge = el("span", "turn-cost-meta", parts.join(" · "));
  badge.title = "Turn cost and token usage";
  return badge;
}

/**
 * Phase 10 (F7): dispatches the model-specific retry intent. Wave 2 listens for
 * `opencode:retry-turn` in chat/index.ts, so the timeline never imports it.
 */
function dispatchRetryTurn(
  source: HTMLElement,
  detail: SessionStatusData,
  promptText: string,
  model: string,
): void {
  const eventDetail: RetryTurnEventDetail = {
    sessionId: detail.session_id,
    promptText,
    model,
  };
  source.dispatchEvent(
    new CustomEvent<RetryTurnEventDetail>("opencode:retry-turn", {
      bubbles: true,
      detail: eventDetail,
    }),
  );
}

function openRetryModelPicker(
  anchor: HTMLElement,
  detail: SessionStatusData,
  promptText: string,
): void {
  const content = el("div", "picker");
  content.append(el("div", "picker-group", "Retry turn with model"));
  const list = el("div", "picker-list");
  const models = state.modelsData?.models ?? [];
  let closeFn: (() => void) | null = null;

  if (models.length === 0) {
    list.append(el("div", "muted", "No models available."));
  } else {
    const byProvider = new Map<string, ModelItem[]>();
    for (const m of models) {
      const group = byProvider.get(m.provider) ?? [];
      group.push(m);
      byProvider.set(m.provider, group);
    }

    for (const [provider, items] of byProvider.entries()) {
      list.append(el("div", "picker-group", provider));
      for (const m of items) {
        const row = el("button", "menu-item picker-row");
        row.type = "button";
        const main = el("div", "picker-row-main");
        main.append(el("span", undefined, m.name));
        if (m.context_limit > 0) {
          main.append(el("span", "muted", `ctx ${formatCompactTokens(m.context_limit)}`));
        }
        row.append(main, el("div", "muted mono picker-row-id", m.model));
        row.addEventListener("click", () => {
          closeFn?.();
          dispatchRetryTurn(anchor, detail, promptText, m.model);
        });
        list.append(row);
      }
    }
  }

  content.append(list);
  closeFn = openPopover(anchor, content, {
    placement: "up",
    ariaLabel: "Retry with another model",
  });
}

function buildRetryButton(detail: SessionStatusData, promptText: string): HTMLButtonElement | null {
  if (promptText.trim().length === 0) return null;
  const btn = el("button", "btn btn-ghost btn-xs", "Retry with model…");
  btn.type = "button";
  btn.title = "Retry this prompt on another model";
  btn.addEventListener("click", () => openRetryModelPicker(btn, detail, promptText));
  return btn;
}

function buildStepsSummary(items: readonly AssistantItem[], inProgress: boolean): HTMLElement {
  const wrap = el("span", "step-summary");
  const allTools = items.flatMap((it) => it.tools);
  const allReasoning = items.flatMap((it) => it.reasoning);

  if (inProgress) {
    const activeTool = [...allTools]
      .reverse()
      .find((t) => t.status === "running" || t.status === "streaming");
    const dot = el("span", "status-dot");
    dot.style.marginRight = "6px";
    wrap.append(dot);
    if (activeTool) {
      wrap.append(
        document.createTextNode(
          `Running ${activeTool.name}${activeTool.summary ? `: ${activeTool.summary}` : "…"}`,
        ),
      );
    } else {
      wrap.append(document.createTextNode("Thinking…"));
    }
    return wrap;
  }

  const parts: string[] = [];
  if (allReasoning.length > 0) {
    parts.push(allReasoning.length === 1 ? "1 thought" : `${allReasoning.length} thoughts`);
  }
  if (allTools.length > 0) {
    parts.push(allTools.length === 1 ? "1 tool call" : `${allTools.length} tool calls`);
    const counts = new Map<string, number>();
    for (const t of allTools) {
      counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    }
    const topTools = [...counts.entries()]
      .slice(0, 3)
      .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
    if (topTools.length > 0) parts.push(topTools.join(" · "));
  }

  const firstStart = Date.parse(items[0]?.created_at ?? "");
  const lastEnd = Date.parse(items[items.length - 1]?.completed_at ?? "");
  if (!Number.isNaN(firstStart) && !Number.isNaN(lastEnd) && lastEnd >= firstStart) {
    parts.push(formatDurationMs(lastEnd - firstStart));
  }

  wrap.append(document.createTextNode(parts.join(" · ") || "Steps"));

  const failedCount = allTools.filter((t) => t.status === "error").length;
  if (failedCount > 0) {
    wrap.append(el("span", "step-failed", ` · ${failedCount} failed`));
  }
  return wrap;
}

function buildToolRow(turnKey: string, tool: TimelineTool): HTMLElement {
  const summary = el("span", "tool-row-summary");
  const iconText = tool.status === "completed" ? "✓" : tool.status === "error" ? "✗" : "⟳";
  const icon = el("span", `tool-icon tool-${tool.status}`, iconText);
  summary.append(icon, el("span", "mono", tool.name));
  if (tool.summary) {
    summary.append(el("span", "muted mono tool-arg", tool.summary));
  }
  if (tool.duration_ms !== undefined) {
    summary.append(el("span", "muted", formatDurationMs(tool.duration_ms)));
  }

  return buildCollapsible(
    `${turnKey}:tool:${tool.id}`,
    summary,
    () => {
      const box = el("div", "tool-detail");
      if (tool.error) {
        box.append(el("div", "banner banner-error", tool.error));
      }
      if (tool.output_preview) {
        box.append(el("pre", "tool-output mono", tool.output_preview));
        if (tool.output_truncated) {
          box.append(el("div", "muted", "(output truncated)"));
        }
      } else if (!tool.error) {
        box.append(el("div", "muted", "(no output)"));
      }
      return box;
    },
    openSteps,
  );
}

function buildUserBubble(
  detail: SessionStatusData,
  item: Extract<TimelineItem, { kind: "user" }>,
): HTMLElement {
  const wrap = el("div", "msg-user-wrap");
  wrap.dataset["timelineId"] = item.id;
  const bubble = el("div", "msg-user");
  bubble.append(el("div", "msg-body", item.text));
  if (item.truncated) {
    bubble.append(el("div", "muted", "(truncated)"));
  }

  const actions = el("div", "msg-hover-actions");
  const copyBtn = el("button", "btn btn-sm btn-ghost", "Copy");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", () => copyToClipboard(item.text, copyBtn, "Copy"));

  const editForkBtn = el("button", "btn btn-sm btn-ghost", "Edit & fork");
  editForkBtn.type = "button";
  editForkBtn.title = "Fork session before this message and edit prompt";
  editForkBtn.addEventListener(
    "click",
    () => void handleForkSession(detail.session_id, item.id, item.text),
  );
  actions.append(copyBtn, editForkBtn);

  wrap.append(bubble, actions);
  return wrap;
}

function buildTurnBlock(
  detail: SessionStatusData,
  block: Extract<TimelineBlock, { kind: "turn" }>,
  isLast: boolean,
  promptText: string,
): HTMLElement {
  const turn = el("div", `turn${isLast ? " is-last" : ""}`);
  const first = block.items[0]!;
  const last = block.items[block.items.length - 1]!;
  const inProgress = block.items.some((it) => it.in_progress);
  turn.dataset["timelineId"] = first.id;
  turn.dataset["timelineIds"] = block.items.map((item) => item.id).join(" ");

  const hasSteps = block.items.some((it) => it.reasoning.length > 0 || it.tools.length > 0);
  if (hasSteps) {
    const stepsEl = buildCollapsible(
      `${block.key}:steps`,
      buildStepsSummary(block.items, inProgress),
      () => {
        const body = el("div", "steps-list");
        let rIdx = 0;
        for (const it of block.items) {
          for (const r of it.reasoning) {
            const label =
              r.duration_ms !== undefined
                ? `Thought for ${formatDurationMs(r.duration_ms)}`
                : "Thought";
            body.append(
              buildCollapsible(
                `${block.key}:reasoning:${rIdx++}`,
                label,
                () => el("div", "muted pre-wrap", r.text),
                openSteps,
              ),
            );
          }
          for (const t of it.tools) {
            body.append(buildToolRow(block.key, t));
          }
        }
        return body;
      },
      openSteps,
    );
    turn.append(stepsEl);
  }

  const texts: string[] = [];
  for (const it of block.items) {
    if (it.text.trim().length > 0) {
      texts.push(it.text);
      turn.append(
        renderMarkdown(it.text, {
          onLink: (url) => {
            void app.openLink({ url });
          },
        }),
      );
      if (it.text_truncated) {
        turn.append(el("div", "muted", "(message truncated)"));
      }
    }
    if (it.error) {
      turn.append(el("div", "banner banner-error", it.error));
    }
  }

  const meta = el("div", "turn-meta");
  const metaLeft = el("div", "inline-bar muted");
  const metaParts: string[] = [formatRelativeTime(last.created_at)];

  const startMs = Date.parse(first.created_at);
  const endMs = Date.parse(last.completed_at ?? "");
  if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
    metaParts.push(formatDurationMs(endMs - startMs));
  }

  metaLeft.append(el("span", undefined, metaParts.join(" · ")));
  const costMeta = buildTurnCostMeta(block.items);
  if (costMeta) metaLeft.append(costMeta);

  const metaRight = el("div", "inline-bar");
  const fullText = texts.join("\n\n");
  if (fullText.trim().length > 0) {
    const copyBtn = el("button", "btn btn-sm btn-ghost", "Copy");
    copyBtn.type = "button";
    copyBtn.addEventListener("click", () => copyToClipboard(fullText, copyBtn, "Copy"));
    metaRight.append(copyBtn);
  }
  const retryBtn = buildRetryButton(detail, promptText);
  if (retryBtn) metaRight.append(retryBtn);

  const canRevert = Boolean(detail.diff && detail.diff.files_changed > 0);
  if (canRevert && getConfirmRevertMessageId(detail.session_id) === first.id) {
    const confirmRev = el("button", "btn btn-sm btn-danger", "Confirm revert");
    confirmRev.type = "button";
    confirmRev.addEventListener(
      "click",
      () => void handleRevertSession(detail.session_id, first.id),
    );
    const cancelRev = el("button", "btn btn-sm btn-ghost", "Cancel");
    cancelRev.type = "button";
    cancelRev.addEventListener("click", () => {
      setConfirmRevertMessageId(detail.session_id, null);
      requestRender();
    });
    metaRight.append(confirmRev, cancelRev);
  } else {
    const turnMenu = buildOverflowButton([
      {
        label: "Fork after this turn",
        onSelect: () => void handleForkSession(detail.session_id, block.nextItemId),
      },
      {
        label: "Revert to here",
        danger: true,
        hidden: !canRevert,
        onSelect: () => {
          setConfirmRevertMessageId(detail.session_id, first.id);
          requestRender();
        },
      },
    ]);
    metaRight.append(turnMenu);
  }

  meta.append(metaLeft, metaRight);
  turn.append(meta);
  return turn;
}

function buildShellRow(item: Extract<TimelineItem, { kind: "shell" }>): HTMLElement {
  const row = el("div", "shell-row");
  row.dataset["timelineId"] = item.id;
  const header = el("div", "inline-bar");
  header.append(el("span", "mono", `$ ${item.command}`));
  const statusLabel = item.exit !== undefined ? `${item.status} (${item.exit})` : item.status;
  header.append(el("span", "pill", statusLabel));
  row.append(header);

  if (item.output_preview) {
    row.append(
      buildCollapsible(
        `shell:${item.id}`,
        "Shell output",
        () => el("pre", "tool-output mono", item.output_preview ?? ""),
        openSteps,
      ),
    );
  }
  return row;
}

function buildCompactionRow(item: Extract<TimelineItem, { kind: "compaction" }>): HTMLElement {
  const wrap = el("div", "compaction-row");
  wrap.dataset["timelineId"] = item.id;
  const label = `— Context compacted (${item.status}) —`;
  if (item.summary) {
    wrap.append(
      buildCollapsible(
        `compaction:${item.id}`,
        label,
        () => el("div", "muted pre-wrap", item.summary ?? ""),
        openSteps,
      ),
    );
  } else {
    wrap.append(el("div", "muted", label));
  }
  return wrap;
}

export function buildTimelineContainer(
  detail: SessionStatusData,
  container: HTMLElement,
  itemsOverride?: readonly TimelineItem[],
): void {
  const tl = state.timeline?.session_id === detail.session_id ? state.timeline : null;
  const filtered = itemsOverride !== undefined;
  const items = itemsOverride ?? tl?.items ?? [];

  // Load earlier button
  let loadMoreWrap = container.querySelector<HTMLElement>(".timeline-load-more");
  if (tl?.has_more && !filtered) {
    if (!loadMoreWrap) {
      loadMoreWrap = el("div", "timeline-load-more");
      container.prepend(loadMoreWrap);
    }
    const btn = el(
      "button",
      "btn btn-sm btn-ghost",
      tl.loading_older ? "Loading…" : "Load earlier messages",
    );
    btn.type = "button";
    btn.disabled = tl.loading_older;
    btn.addEventListener("click", () => void loadTimeline(detail.session_id, { older: true }));
    loadMoreWrap.replaceChildren(btn);
  } else {
    loadMoreWrap?.remove();
  }

  let listEl = container.querySelector<HTMLElement>(".timeline-items");
  if (!listEl) {
    listEl = el("div", "timeline-items");
    container.append(listEl);
  }
  listEl.setAttribute("role", "log");
  listEl.setAttribute("aria-live", "polite");
  listEl.setAttribute("aria-relevant", "additions text");
  listEl.setAttribute("aria-label", "Conversation timeline");

  const blocks = groupTimelineBlocks(items);
  const pendingPrompts = getOptimisticPrompts(detail.session_id).filter(
    (opt) =>
      !items.some(
        (it) =>
          it.kind === "user" &&
          it.text.trim() === opt.text.trim() &&
          Date.parse(it.created_at) >= opt.created_at_ms - 5_000,
      ),
  );

  for (const stale of container.querySelectorAll(".msg-user-optimistic")) {
    stale.remove();
  }

  if (blocks.length === 0 && pendingPrompts.length === 0) {
    listEl.replaceChildren(
      el("div", "empty-state", "No messages yet — send the first prompt below."),
    );
  } else {
    const canRevert = Boolean(detail.diff && detail.diff.files_changed > 0);
    const confirmMessageId = getConfirmRevertMessageId(detail.session_id);

    // Phase 10 (F7): remember the user prompt that started each assistant turn so
    // "Retry with model…" can replay the exact text.
    const promptTextByTurn = new Map<TimelineBlock, string>();
    let precedingPrompt = "";
    for (const b of blocks) {
      if (b.kind === "user") {
        precedingPrompt = b.item.text;
      } else if (b.kind === "turn") {
        promptTextByTurn.set(b, precedingPrompt);
      }
    }

    reconcileKeyed(
      listEl,
      blocks,
      (b) => b.key,
      (b) => {
        const isLast = b === blocks[blocks.length - 1];
        const confirmId =
          b.kind === "turn" && confirmMessageId === b.items[0]?.id ? confirmMessageId : "";
        const promptText = b.kind === "turn" ? (promptTextByTurn.get(b) ?? "") : "";
        let blockSig: string;
        if (b.kind === "turn") {
          blockSig = b.items
            .map(
              (item) =>
                `${item.id}:${item.in_progress ? "1" : "0"}:${item.completed_at ?? ""}:${item.text.length}:${item.error?.length ?? 0}:${item.tools.map((t) => `${t.name}:${t.status}`).join(",")}:${item.reasoning.length}:${item.finish ?? ""}`,
            )
            .join(";");
        } else if (b.kind === "user") {
          blockSig = `${b.item.id}:${b.item.text.length}:${b.item.truncated ? "1" : "0"}`;
        } else if (b.kind === "shell") {
          blockSig = `${b.item.id}:${b.item.status}:${b.item.exit ?? ""}:${b.item.output_preview?.length ?? 0}`;
        } else {
          blockSig = `${b.item.id}:${b.item.created_at}`;
        }
        return `${b.kind}|${blockSig}|${isLast ? "1" : "0"}|${canRevert ? "1" : "0"}|${confirmId}|${promptText.length}`;
      },
      (b) => {
        const isLast = b === blocks[blocks.length - 1];
        if (b.kind === "user") return buildUserBubble(detail, b.item);
        if (b.kind === "turn")
          return buildTurnBlock(detail, b, isLast, promptTextByTurn.get(b) ?? "");
        if (b.kind === "shell") return buildShellRow(b.item);
        return buildCompactionRow(b.item);
      },
    );

    for (const opt of pendingPrompts) {
      const optEl = el("div", "msg-user-wrap msg-user-optimistic");
      optEl.dataset["text"] = opt.text;
      const bubble = el("div", "msg-user is-pending");
      bubble.append(el("div", "msg-body", opt.text));
      optEl.append(bubble);
      listEl.append(optEl);
    }
  }
}

export function buildLiveRow(detail: SessionStatusData): HTMLElement | null {
  if (detail.status !== "running") return null;
  const items = state.timeline?.session_id === detail.session_id ? state.timeline.items : [];
  let activity = "Thinking…";
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.kind === "assistant") {
      const activeTool = [...it.tools]
        .reverse()
        .find((t) => t.status === "running" || t.status === "streaming");
      if (activeTool) {
        activity = `Running ${activeTool.name}${activeTool.summary ? `: ${activeTool.summary}` : "…"}`;
      }
      break;
    }
  }

  let elapsedStr = "";
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it?.kind === "user") {
      const startMs = Date.parse(it.created_at);
      if (!Number.isNaN(startMs)) {
        elapsedStr = formatDurationMs(Math.max(0, Date.now() - startMs));
      }
      break;
    }
  }

  const row = el("div", "live-row");
  const left = el("div", "inline-bar");
  left.append(el("span", "status-dot"), el("span", undefined, activity));
  if (elapsedStr) left.append(el("span", "muted", elapsedStr));

  const aborting = isAbortInFlight(detail.session_id);
  const stopBtn = el("button", "btn btn-sm btn-danger", aborting ? "Stopping…" : "Stop");
  stopBtn.type = "button";
  stopBtn.disabled = aborting;
  stopBtn.addEventListener("click", () => void handleAbortSession(detail.session_id));

  row.append(left, stopBtn);
  return row;
}
