import { App } from "@modelcontextprotocol/ext-apps";
import {
  extractError,
  getSessionsListContainer,
  mergeSessionsPollingPayload,
  requestPatchSessionDetail,
  requestRender,
  requestRenderSessionCards,
  setSyncing,
  state,
} from "../state";
import type { SessionStatusData, SessionsData } from "../types";
import { hasSessionDetailChanged, refreshSessions } from "./sessions";
import { loadTimeline } from "./timeline";

declare const __BRIDGE_VERSION__: string | undefined;
const UI_CLIENT_VERSION = typeof __BRIDGE_VERSION__ === "string" ? __BRIDGE_VERSION__ : "1.0.0";

export const app = new App({ name: "OpenCode Bridge", version: UI_CLIENT_VERSION }, {});

const SESSION_POLL_INTERVAL_MS = 2_500;
const SESSIONS_LIST_POLL_INTERVAL_MS = 3_000;
const MAX_POLL_BACKOFF_MS = 30_000;

let sessionPollTimer: ReturnType<typeof setTimeout> | null = null;
let pollInFlight = false;
let sessionPollGeneration = 0;
let sessionPollCleanup: (() => void) | null = null;
let sessionsListPollTimer: ReturnType<typeof setTimeout> | null = null;
let sessionsListPollInFlight = false;
let sessionsListPollGeneration = 0;
let sessionsListPollCleanup: (() => void) | null = null;
let listRequestGeneration = 0;

const visibilityListeners = new Set<() => void>();
let visibilityListenerBound = false;

function bindVisibilityListener(): void {
  if (visibilityListenerBound) return;
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  visibilityListenerBound = true;
  document.addEventListener("visibilitychange", () => {
    for (const listener of [...visibilityListeners]) {
      try {
        listener();
      } catch {
        // A broken listener must never block the other poll loops.
      }
    }
  });
}

function subscribeVisibility(listener: () => void): () => void {
  bindVisibilityListener();
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
  };
}

/** Background polling pauses while the panel tab/iframe is hidden. */
export function isPollingPaused(): boolean {
  return typeof document !== "undefined" && document.hidden === true;
}

function backoffDelay(baseMs: number, consecutiveFailures: number): number {
  if (consecutiveFailures <= 0) return baseMs;
  return Math.min(baseMs * 2 ** consecutiveFailures, MAX_POLL_BACKOFF_MS);
}

/** Monotonic token shared by manual refreshes and the sessions-list poll. */
export function beginListRequestGeneration(): number {
  listRequestGeneration += 1;
  return listRequestGeneration;
}

export function isListRequestCurrent(generation: number): boolean {
  return generation === listRequestGeneration;
}

/** Discard any in-flight list/search/poll response (e.g. the search text changed). */
export function invalidateListRequests(): void {
  listRequestGeneration += 1;
}

export function stopSessionPolling(): void {
  if (sessionPollTimer !== null) {
    clearTimeout(sessionPollTimer);
    sessionPollTimer = null;
  }
  sessionPollCleanup?.();
  sessionPollCleanup = null;
  // Invalidate late responses, but keep pollInFlight until the request settles.
  sessionPollGeneration += 1;
}

export function stopSessionsListPolling(): void {
  if (sessionsListPollTimer !== null) {
    clearTimeout(sessionsListPollTimer);
    sessionsListPollTimer = null;
  }
  sessionsListPollCleanup?.();
  sessionsListPollCleanup = null;
  sessionsListPollGeneration += 1;
}

export function maybeStartSessionsListPolling(): void {
  const hasRunning = state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
  if (!hasRunning || state.route !== "list" || state.selectedSessionId !== null) {
    stopSessionsListPolling();
    return;
  }
  // A loop is already active (it may simply be paused while the tab is hidden).
  if (sessionsListPollCleanup !== null) return;

  const pollGeneration = ++sessionsListPollGeneration;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      sessionsListPollTimer = null;
    }
  };

  const scheduleNext = (): void => {
    clearTimer();
    if (stopped || pollGeneration !== sessionsListPollGeneration) return;
    if (isPollingPaused()) return;
    timer = setTimeout(
      () => {
        timer = null;
        sessionsListPollTimer = null;
        void tick();
      },
      backoffDelay(SESSIONS_LIST_POLL_INTERVAL_MS, consecutiveFailures),
    );
    sessionsListPollTimer = timer;
  };

  const tick = async (): Promise<void> => {
    if (stopped || pollGeneration !== sessionsListPollGeneration) return;
    if (isPollingPaused()) return;
    if (sessionsListPollInFlight) {
      scheduleNext();
      return;
    }
    if (state.route !== "list" || state.selectedSessionId !== null) {
      stopSessionsListPolling();
      return;
    }
    sessionsListPollInFlight = true;
    setSyncing(true);
    const requestGeneration = beginListRequestGeneration();
    try {
      const res = await app.callServerTool({
        name: "opencode_list_sessions",
        arguments: {
          limit: Math.min(50, Math.max(40, state.sessions.length)),
          include_archived: state.showArchived,
          ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
          ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
        },
      });
      if (stopped || pollGeneration !== sessionsListPollGeneration) return;
      if (
        !isListRequestCurrent(requestGeneration) ||
        state.route !== "list" ||
        state.selectedSessionId !== null
      ) {
        return;
      }
      const err = extractError(res);
      if (err || !res.structuredContent) {
        consecutiveFailures += 1;
        return;
      }
      consecutiveFailures = 0;
      mergeSessionsPollingPayload(res.structuredContent as unknown as SessionsData);
      const container = getSessionsListContainer();
      if (container && container.isConnected) {
        requestRenderSessionCards(container);
      } else {
        requestRender();
      }
      const stillRunning =
        state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
      if (!stillRunning) {
        stopSessionsListPolling();
        requestRender();
      }
    } catch {
      consecutiveFailures += 1;
    } finally {
      sessionsListPollInFlight = false;
      // stopSessionsListPolling() may have invalidated the generation when the
      // last running session finished; still clear this request's spinner.
      setSyncing(false);
      if (!stopped && pollGeneration === sessionsListPollGeneration) {
        scheduleNext();
      }
    }
  };

  const unsubscribe = subscribeVisibility(() => {
    if (stopped || pollGeneration !== sessionsListPollGeneration) return;
    if (isPollingPaused()) {
      clearTimer();
      return;
    }
    if (timer === null) {
      // If a request from a previous generation is still settling, retry with
      // the normal backoff instead of stalling the resumed loop.
      if (sessionsListPollInFlight) scheduleNext();
      else void tick();
    }
  });

  sessionsListPollCleanup = () => {
    stopped = true;
    clearTimer();
    unsubscribe();
  };

  scheduleNext();
}

export interface SessionPollOptions {
  readonly previousAssistantCount?: number;
  readonly waitForAutoTitle?: boolean;
}

export function startSessionPolling(sessionId: string, options: SessionPollOptions = {}): void {
  stopSessionPolling();
  const pollGeneration = ++sessionPollGeneration;
  const startedAt = Date.now();
  const prevAssistantCount = options.previousAssistantCount ?? -1;
  const waitForAutoTitle = options.waitForAutoTitle ?? false;
  let sawRunning = false;
  let idleTicksAfterFinish = 0;
  let consecutiveFailures = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let halt = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
      sessionPollTimer = null;
    }
  };

  const isUnmounted = (): boolean =>
    pollGeneration !== sessionPollGeneration ||
    state.route !== "chat" ||
    state.selectedSessionId !== sessionId;

  const scheduleNext = (): void => {
    clearTimer();
    if (stopped || pollGeneration !== sessionPollGeneration) return;
    if (isPollingPaused()) return;
    timer = setTimeout(
      () => {
        timer = null;
        sessionPollTimer = null;
        void tick();
      },
      backoffDelay(SESSION_POLL_INTERVAL_MS, consecutiveFailures),
    );
    sessionPollTimer = timer;
  };

  const applyDetail = (detail: SessionStatusData, changed: boolean): void => {
    if (changed) {
      state.sessionDetail = detail;
      if (!requestPatchSessionDetail()) requestRender();
    }

    const assistantCount =
      state.timeline?.session_id === sessionId
        ? state.timeline.items.filter((m) => m.kind === "assistant").length
        : (state.sessionDetail?.recent_messages.filter((m) => m.role === "assistant").length ?? 0);

    if (detail.status === "running") {
      sawRunning = true;
      idleTicksAfterFinish = 0;
      return;
    }

    const withinStartupGrace = Date.now() - startedAt < 15_000;
    const gotNewReply = prevAssistantCount >= 0 && assistantCount > prevAssistantCount;
    if (!sawRunning && prevAssistantCount >= 0 && !gotNewReply && withinStartupGrace) {
      return;
    }

    const titleStillPending =
      waitForAutoTitle &&
      (detail.title === "(untitled)" || detail.title === "(auto-titled)") &&
      idleTicksAfterFinish < 4;

    if (titleStillPending) {
      idleTicksAfterFinish++;
      return;
    }

    halt = true;
    state.notice = null;
    void refreshSessions(true);
    requestRender();
  };

  const runPoll = async (): Promise<void> => {
    const previousDetail =
      state.sessionDetail?.session_id === sessionId ? state.sessionDetail : null;

    if (previousDetail === null) {
      // Cold load: only the heavy payload can populate diff/timeline for the view.
      const [res] = await Promise.all([
        app.callServerTool({
          name: "opencode_session_status",
          arguments: { session_id: sessionId, messages_limit: 2, include_diff: true },
        }),
        loadTimeline(sessionId),
      ]);
      if (isUnmounted()) return;
      const err = extractError(res);
      if (err || !res.structuredContent) {
        consecutiveFailures += 1;
        return;
      }
      consecutiveFailures = 0;
      applyDetail(res.structuredContent as unknown as SessionStatusData, true);
      return;
    }

    // Warm poll: a lightweight status probe detects changes without paying for
    // include_diff + timeline when nothing moved since the last poll.
    const lightRes = await app.callServerTool({
      name: "opencode_session_status",
      arguments: { session_id: sessionId, messages_limit: 1, include_diff: false },
    });
    if (isUnmounted()) return;
    const lightErr = extractError(lightRes);
    if (lightErr || !lightRes.structuredContent) {
      consecutiveFailures += 1;
      return;
    }
    consecutiveFailures = 0;
    const light = lightRes.structuredContent as unknown as SessionStatusData;

    if (!hasSessionDetailChanged(previousDetail, light)) {
      applyDetail(light, false);
      return;
    }

    const [res] = await Promise.all([
      app.callServerTool({
        name: "opencode_session_status",
        arguments: { session_id: sessionId, messages_limit: 2, include_diff: true },
      }),
      loadTimeline(sessionId),
    ]);
    if (isUnmounted()) return;
    const err = extractError(res);
    if (err || !res.structuredContent) {
      consecutiveFailures += 1;
      return;
    }
    consecutiveFailures = 0;
    applyDetail(res.structuredContent as unknown as SessionStatusData, true);
  };

  const tick = async (): Promise<void> => {
    if (stopped || pollGeneration !== sessionPollGeneration) return;
    if (isPollingPaused()) return;
    if (pollInFlight) {
      scheduleNext();
      return;
    }
    if (state.route !== "chat" || state.selectedSessionId !== sessionId) {
      stopSessionPolling();
      return;
    }
    pollInFlight = true;
    setSyncing(true);
    try {
      await runPoll();
    } catch {
      consecutiveFailures += 1;
    } finally {
      // The request itself settles regardless of generation; a newer poll may
      // only start once this one is no longer in flight.
      pollInFlight = false;
      setSyncing(false);
      if (!stopped && pollGeneration === sessionPollGeneration) {
        if (halt) {
          stopSessionPolling();
        } else {
          scheduleNext();
        }
      }
    }
  };

  const unsubscribe = subscribeVisibility(() => {
    if (stopped || pollGeneration !== sessionPollGeneration) return;
    if (isPollingPaused()) {
      clearTimer();
      return;
    }
    if (timer === null) {
      // If a request from a previous generation is still settling, retry with
      // the normal backoff instead of stalling the resumed loop.
      if (pollInFlight) scheduleNext();
      else void tick();
    }
  });

  sessionPollCleanup = () => {
    stopped = true;
    clearTimer();
    unsubscribe();
  };

  scheduleNext();
}
