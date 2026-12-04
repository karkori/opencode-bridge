import { el } from "../../dom";
import { state } from "../../state";
import type { SessionStatusData } from "../../types";
import { buildChatComposer, clearComposerCaches, patchComposerDynamic } from "./composer";
import { buildChatHeader, chatHeaderSignature } from "./header";
import { buildLiveRow, buildTimelineContainer, clearTimelineOpenSteps } from "./timeline";

let mountedSessionId: string | null = null;
let lastHeaderSig = "";
let lastItemCount = 0;

let chatRoot: HTMLElement | null = null;
let headerSlot: HTMLElement | null = null;
let timelineSlot: HTMLElement | null = null;
let liveSlot: HTMLElement | null = null;
let jumpBtn: HTMLButtonElement | null = null;

function resetMounted(): void {
  mountedSessionId = null;
  lastHeaderSig = "";
  lastItemCount = 0;
  clearTimelineOpenSteps();
  clearComposerCaches();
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
  const prevCount = lastItemCount;

  fillDynamic(detail);

  const nextCount =
    state.timeline?.session_id === detail.session_id ? state.timeline.items.length : 0;
  lastItemCount = nextCount;

  if (nearBottom) {
    scrollToBottom(sc);
  } else if (nextCount > prevCount && jumpBtn) {
    jumpBtn.hidden = false;
  }

  return true;
}

export function renderSessionDetail(container: HTMLElement): void {
  const detail = state.sessionDetail;
  if (!detail) {
    container.append(el("div", "empty-state", "Loading session…"));
    return;
  }

  if (mountedSessionId !== detail.session_id) {
    resetMounted();
    mountedSessionId = detail.session_id;
  }

  chatRoot = el("div", "chat");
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
  lastItemCount =
    state.timeline?.session_id === detail.session_id ? state.timeline.items.length : 0;

  chatRoot.append(headerSlot, timelineSlot, liveSlot, jumpBtn, composer);
  container.append(chatRoot);

  scrollToBottom(getScrollParent());
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => scrollToBottom(getScrollParent()));
  }
}
