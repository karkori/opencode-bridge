import { handleRetryWithModel, markSessionViewed, openSessionDetail } from "../../api";
import {
  buildTranscriptNavigator,
  filterTranscriptItems,
  type TranscriptFilterKind,
} from "../../components/transcript-nav";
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
let navSlot: HTMLElement | null = null;
let navToggle: HTMLButtonElement | null = null;
let timelineSlot: HTMLElement | null = null;
let liveSlot: HTMLElement | null = null;
let jumpBtn: HTMLButtonElement | null = null;

let navVisible = false;
let navFilter: TranscriptFilterKind = "all";
let navQuery = "";
let lastNavSig = "";

let detachRetryListener: (() => void) | null = null;

const CHAT_TURN_SELECTOR = ".turn-block, .msg-user-wrap, .turn";
const CHAT_TURN_HIGHLIGHT_CLASS = "is-jump-target";

/** Collects top-level user bubbles / assistant turn blocks in DOM order. */
function chatTurnNodes(container: HTMLElement): HTMLElement[] {
  const matches = [...container.querySelectorAll<HTMLElement>(CHAT_TURN_SELECTOR)];
  return matches.filter((node) => {
    const parent = node.parentElement;
    return parent === null || parent.closest(CHAT_TURN_SELECTOR) === null;
  });
}

function currentChatTurnIndex(nodes: readonly HTMLElement[]): number {
  const active = document.activeElement;
  if (active instanceof HTMLElement) {
    const focusedIndex = nodes.findIndex((node) => node.contains(active));
    if (focusedIndex >= 0) return focusedIndex;
  }
  return nodes.findIndex((node) => node.classList.contains(CHAT_TURN_HIGHLIGHT_CLASS));
}

/**
 * Phase 14: moves the turn cursor one rendered user/turn block up or down,
 * scrolling it into view and highlighting it. Returns `null` when the
 * timeline has no turn blocks. Exported for unit testing.
 */
export function jumpChatTurn(
  container: HTMLElement,
  direction: "prev" | "next",
): HTMLElement | null {
  const nodes = chatTurnNodes(container);
  if (nodes.length === 0) return null;

  const current = currentChatTurnIndex(nodes);
  const nextIndex =
    direction === "next"
      ? current < 0
        ? 0
        : Math.min(current + 1, nodes.length - 1)
      : current < 0
        ? nodes.length - 1
        : Math.max(current - 1, 0);

  const target = nodes[nextIndex];
  if (target === undefined) return null;

  for (const node of nodes) node.classList.remove(CHAT_TURN_HIGHLIGHT_CLASS);
  target.classList.add(CHAT_TURN_HIGHLIGHT_CLASS);
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.focus({ preventScroll: true });
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "nearest" });
  }
  return target;
}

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
  navVisible = false;
  navFilter = "all";
  navQuery = "";
  lastNavSig = "";
  clearTimelineOpenSteps();
  clearComposerCaches();
}

function timelineItems(detail: SessionStatusData): readonly TimelineItem[] {
  return state.timeline?.session_id === detail.session_id ? state.timeline.items : [];
}

/**
 * Phase 11: renders the timeline through the transcript filter when the
 * navigator is open and a search/filter is active. Unfiltered renders keep the
 * historical "Load earlier messages" behavior.
 */
function renderTimeline(detail: SessionStatusData): void {
  if (!timelineSlot) return;
  const all = timelineItems(detail);
  const filtering = navVisible && (navFilter !== "all" || navQuery.trim().length > 0);
  if (!filtering) {
    buildTimelineContainer(detail, timelineSlot);
    return;
  }
  buildTimelineContainer(detail, timelineSlot, filterTranscriptItems(all, navFilter, navQuery));
}

function jumpToTimelineItem(itemId: string): void {
  if (!timelineSlot) return;
  const nodes = [...timelineSlot.querySelectorAll<HTMLElement>("[data-timeline-id]")];
  const target =
    nodes.find((node) => node.dataset["timelineId"] === itemId) ??
    nodes.find((node) => (node.dataset["timelineIds"] ?? "").split(" ").includes(itemId));
  if (!target) return;
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ block: "center" });
  }
  target.classList.add("is-jump-target");
  setTimeout(() => target.classList.remove("is-jump-target"), 1200);
}

function maybeRebuildNavigator(detail: SessionStatusData, force = false): void {
  if (!navSlot) return;
  if (!navVisible) {
    navSlot.replaceChildren();
    lastNavSig = "";
    return;
  }
  const items = timelineItems(detail);
  const sig = `${items.length}|${items[items.length - 1]?.id ?? ""}|${navFilter}|${navQuery}`;
  if (!force && sig === lastNavSig) return;
  // Never steal focus from the search box while the user is typing.
  if (!force && navSlot.contains(document.activeElement)) return;
  lastNavSig = sig;

  navSlot.replaceChildren(
    buildTranscriptNavigator({
      items,
      activeFilter: navFilter,
      searchQuery: navQuery,
      onFilterChange: (filter) => {
        navFilter = filter;
        renderTimeline(detail);
      },
      onSearchChange: (query) => {
        navQuery = query;
        renderTimeline(detail);
      },
      onJumpToItem: (itemId) => jumpToTimelineItem(itemId),
    }),
  );
}

function syncNavToggle(): void {
  if (!navToggle) return;
  navToggle.setAttribute("aria-pressed", navVisible ? "true" : "false");
  navToggle.classList.toggle("active", navVisible);
}

function toggleNavigator(): void {
  const detail = state.sessionDetail;
  if (!detail || !navSlot) return;
  navVisible = !navVisible;
  syncNavToggle();
  if (!navVisible) {
    // Closing the navigator always restores the full transcript.
    navFilter = "all";
    navQuery = "";
    lastNavSig = "";
    renderTimeline(detail);
    maybeRebuildNavigator(detail, true);
    return;
  }
  maybeRebuildNavigator(detail, true);
  const search = navSlot.querySelector<HTMLInputElement>("input[type='search']");
  search?.focus();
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

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;

    // Phase 14: Alt+ArrowUp/Down walks the rendered transcript turn by turn.
    if (
      event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      if (!timelineSlot) return;
      event.preventDefault();
      jumpChatTurn(timelineSlot, event.key === "ArrowDown" ? "next" : "prev");
      return;
    }

    if (event.key !== "F9") return;
    event.preventDefault();
    toggleNavigator();
  };

  root.addEventListener("opencode:retry-turn", onRetryTurn);
  root.addEventListener("keydown", onKeyDown);
  const unregisterRouteCleanup = registerRouteCleanup(() => {
    root.removeEventListener("opencode:retry-turn", onRetryTurn);
    root.removeEventListener("keydown", onKeyDown);
  });
  detachRetryListener = () => {
    root.removeEventListener("opencode:retry-turn", onRetryTurn);
    root.removeEventListener("keydown", onKeyDown);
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

  renderTimeline(detail);
  maybeRebuildNavigator(detail);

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
  navSlot = el("div", "chat-nav-slot");
  timelineSlot = el("div", "chat-timeline");
  liveSlot = el("div");
  lastHeaderSig = "";
  lastNavSig = "";

  const navBar = el("div", "inline-bar chat-nav-bar");
  navToggle = el("button", "btn btn-sm btn-ghost chat-nav-toggle", "Search & filter (F9)");
  navToggle.type = "button";
  navToggle.title = "Toggle the in-session transcript navigator (F9)";
  navToggle.setAttribute("aria-pressed", "false");
  navToggle.addEventListener("click", () => toggleNavigator());
  navBar.append(navToggle);
  syncNavToggle();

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

  chatRoot.append(headerSlot, navBar, navSlot, timelineSlot, liveSlot, jumpBtn, composer);
  container.append(chatRoot);

  scrollToBottom(getScrollParent());
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => scrollToBottom(getScrollParent()));
  }
}
