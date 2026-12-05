import { handleRetryWithModel, markSessionViewed, openSessionDetail } from "../../api";
import { buildViewHeader } from "../../components/view-header";
import { el } from "../../dom";
import { goHome, registerRouteCleanup } from "../../router";
import { state } from "../../state";
import type { RetryTurnEventDetail, SessionStatusData, TimelineItem } from "../../types";
import { buildChatComposer, clearComposerCaches, patchComposerDynamic } from "./composer";
import { buildChatHeader, chatHeaderSignature } from "./header";
import { buildLiveRow, buildTimelineContainer, clearTimelineOpenSteps } from "./timeline";

let mountedSessionId: string | null = null;
let lastHeaderSig = "";
let lastItemCount = 0;
let lastFirstItemId: string | null = null;
let lastLastItemId: string | null = null;

let chatRoot: HTMLElement | null = null;
let headerSlot: HTMLElement | null = null;
let timelineSlot: HTMLElement | null = null;
let liveSlot: HTMLElement | null = null;
let jumpBtn: HTMLButtonElement | null = null;

let detachRetryListener: (() => void) | null = null;

/** Removes the F7 retry listener from the previous chat root (no leaks). */
function disposeChatListeners(): void {
  detachRetryListener?.();
  detachRetryListener = null;
}

function resetMounted(): void {
  mountedSessionId = null;
  lastHeaderSig = "";
  lastItemCount = 0;
  lastFirstItemId = null;
  lastLastItemId = null;
  clearTimelineOpenSteps();
  clearComposerCaches();
}

/**
 * F7 — the timeline dispatches `opencode:retry-turn` (it is intentionally not
 * aware of the fork+prompt orchestration). This view owns the handler and
 * cleans it up both on rebuild and on route exit.
 */
function attachRetryListener(root: HTMLElement): void {
  const onRetryTurn = (event: Event): void => {
    const detail = (event as CustomEvent<RetryTurnEventDetail>).detail;
    if (!detail || typeof detail.sessionId !== "string") return;
    if (typeof detail.promptText !== "string" || typeof detail.model !== "string") return;
    if (detail.promptText.trim().length === 0 || detail.model.trim().length === 0) return;
    void handleRetryWithModel(detail.sessionId, detail.promptText, detail.model);
  };

  root.addEventListener("opencode:retry-turn", onRetryTurn);
  const unregisterRouteCleanup = registerRouteCleanup(() => {
    root.removeEventListener("opencode:retry-turn", onRetryTurn);
  });
  detachRetryListener = () => {
    root.removeEventListener("opencode:retry-turn", onRetryTurn);
    unregisterRouteCleanup();
  };
}

export type TimelineGrowth = "none" | "append" | "prepend";

/**
 * Distinguish "Load earlier messages" prepends from genuinely new messages at
 * the tail, so loading history never raises the "New messages" badge.
 */
export function detectTimelineGrowth(
  previousCount: number,
  previousFirstId: string | null,
  previousLastId: string | null,
  items: readonly TimelineItem[],
): TimelineGrowth {
  const nextCount = items.length;
  if (nextCount <= previousCount) return "none";
  if (previousCount === 0) return "append";

  const nextFirstId = items[0]?.id ?? null;
  const previousTailStillPresent =
    previousLastId !== null && items.some((item) => item.id === previousLastId);
  if (previousFirstId !== null && nextFirstId !== previousFirstId && previousTailStillPresent) {
    return "prepend";
  }
  return "append";
}

function getScrollParent(): HTMLElement | null {
  return timelineSlot;
}

function isNearBottom(sc: HTMLElement | null): boolean {
  if (!sc) return true;
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 80;
}

function scrollToBottom(sc: HTMLElement | null): void {
  if (!sc) return;
  sc.scrollTop = sc.scrollHeight;
  if (jumpBtn) jumpBtn.hidden = true;
}

function fillDynamic(detail: SessionStatusData): void {
  const sig = chatHeaderSignature(detail);
  if (sig !== lastHeaderSig && headerSlot) {
    lastHeaderSig = sig;
    headerSlot.replaceChildren(buildChatHeader(detail, resetMounted));
  }

  if (timelineSlot) {
    buildTimelineContainer(detail, timelineSlot);
  }

  if (liveSlot) {
    const live = buildLiveRow(detail);
    if (live) liveSlot.replaceChildren(live);
    else liveSlot.replaceChildren();
  }

  patchComposerDynamic(detail);
}

export function patchSessionDetail(): boolean {
  const detail = state.sessionDetail;
  if (!detail || detail.session_id !== mountedSessionId) return false;
  if (!headerSlot?.isConnected || !timelineSlot?.isConnected || !liveSlot?.isConnected) {
    return false;
  }

  const sc = getScrollParent();
  const nearBottom = isNearBottom(sc);
  const previousScrollTop = sc?.scrollTop ?? 0;
  const previousScrollHeight = sc?.scrollHeight ?? 0;
  const prevCount = lastItemCount;
  const prevFirstId = lastFirstItemId;
  const prevLastId = lastLastItemId;

  fillDynamic(detail);

  const items = state.timeline?.session_id === detail.session_id ? state.timeline.items : [];
  const nextCount = items.length;
  const growth = detectTimelineGrowth(prevCount, prevFirstId, prevLastId, items);
  lastItemCount = nextCount;
  lastFirstItemId = items[0]?.id ?? null;
  lastLastItemId = items[items.length - 1]?.id ?? null;

  if (growth === "prepend") {
    // Loading history must not yank the reader to the bottom nor claim that
    // new messages arrived. Keep the previously visible message in place.
    if (sc) {
      const grownBy = Math.max(0, sc.scrollHeight - previousScrollHeight);
      sc.scrollTop = previousScrollTop + grownBy;
    }
  } else if (nearBottom) {
    scrollToBottom(sc);
  } else if (growth === "append" && jumpBtn) {
    jumpBtn.hidden = false;
  }

  return true;
}

function renderChatFallback(container: HTMLElement): void {
  const actions: HTMLElement[] = [];
  if (state.error && state.selectedSessionId) {
    const retryBtn = el("button", "btn btn-sm btn-primary", "Retry");
    retryBtn.type = "button";
    retryBtn.addEventListener("click", () => {
      if (state.selectedSessionId) void openSessionDetail(state.selectedSessionId);
    });
    actions.push(retryBtn);
  }

  container.append(
    buildViewHeader({
      title: state.error ? "Session unavailable" : "Loading session…",
      ...(state.error ? { subtitle: state.error } : {}),
      backLabel: "Back to sessions",
      onBack: goHome,
      titleClassName: "view-header-title chat-fallback-title",
      actions,
    }),
  );

  if (!state.error) {
    container.append(el("div", "empty-state", "Loading session…"));
  } else if (!state.selectedSessionId) {
    container.append(el("div", "empty-state", state.error));
  }
}

export function renderSessionDetail(container: HTMLElement): void {
  const detail = state.sessionDetail;
  if (!detail) {
    renderChatFallback(container);
    return;
  }

  if (mountedSessionId !== detail.session_id) {
    resetMounted();
    mountedSessionId = detail.session_id;
  }

  disposeChatListeners();
  // Best-effort read receipt: clears the F2 unread badge without blocking render.
  void markSessionViewed(detail.session_id);

  chatRoot = el("div", "chat");
  attachRetryListener(chatRoot);
  headerSlot = el("div");
  timelineSlot = el("div", "chat-timeline");
  liveSlot = el("div");
  lastHeaderSig = "";

  jumpBtn = el("button", "btn btn-sm btn-primary chat-jump-btn", "↓ New messages");
  jumpBtn.type = "button";
  jumpBtn.hidden = true;
  jumpBtn.addEventListener("click", () => scrollToBottom(getScrollParent()));

  const composer = buildChatComposer(detail);
  fillDynamic(detail);
  const initialItems = state.timeline?.session_id === detail.session_id ? state.timeline.items : [];
  lastItemCount = initialItems.length;
  lastFirstItemId = initialItems[0]?.id ?? null;
  lastLastItemId = initialItems[initialItems.length - 1]?.id ?? null;

  chatRoot.append(headerSlot, timelineSlot, liveSlot, jumpBtn, composer);
  container.append(chatRoot);

  scrollToBottom(getScrollParent());
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => scrollToBottom(getScrollParent()));
  }
}
