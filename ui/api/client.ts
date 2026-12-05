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
import { refreshSessions } from "./sessions";
import { loadTimeline } from "./timeline";

declare const __BRIDGE_VERSION__: string | undefined;
const UI_CLIENT_VERSION = typeof __BRIDGE_VERSION__ === "string" ? __BRIDGE_VERSION__ : "0.5.1";

export const app = new App({ name: "OpenCode Bridge", version: UI_CLIENT_VERSION }, {});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let sessionPollGeneration = 0;
let sessionsListPollTimer: ReturnType<typeof setInterval> | null = null;
let sessionsListPollInFlight = false;
let sessionsListPollGeneration = 0;
let listRequestGeneration = 0;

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
    clearInterval(sessionPollTimer);
    sessionPollTimer = null;
  }
  // Invalidate late responses, but keep pollInFlight until the request settles.
  sessionPollGeneration += 1;
}

export function stopSessionsListPolling(): void {
  if (sessionsListPollTimer !== null) {
    clearInterval(sessionsListPollTimer);
    sessionsListPollTimer = null;
  }
  sessionsListPollGeneration += 1;
}

export function maybeStartSessionsListPolling(): void {
  const hasRunning = state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
  if (!hasRunning || state.route !== "list" || state.selectedSessionId !== null) {
    stopSessionsListPolling();
    return;
  }
  if (sessionsListPollTimer !== null) return;

  const pollGeneration = ++sessionsListPollGeneration;

  sessionsListPollTimer = setInterval(() => {
    if (sessionsListPollInFlight) return;
    if (
      pollGeneration !== sessionsListPollGeneration ||
      state.route !== "list" ||
      state.selectedSessionId !== null
    ) {
      stopSessionsListPolling();
      return;
    }
    sessionsListPollInFlight = true;
    setSyncing(true);
    const requestGeneration = beginListRequestGeneration();
    void app
      .callServerTool({
        name: "opencode_list_sessions",
        arguments: {
          limit: Math.min(50, Math.max(40, state.sessions.length)),
          include_archived: state.showArchived,
          ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
          ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
        },
      })
      .then((res) => {
        if (
          pollGeneration !== sessionsListPollGeneration ||
          !isListRequestCurrent(requestGeneration) ||
          state.route !== "list" ||
          state.selectedSessionId !== null
        ) {
          return;
        }
        const err = extractError(res);
        if (!err && res.structuredContent) {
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
        }
      })
      .catch(() => undefined)
      .finally(() => {
        sessionsListPollInFlight = false;
        // stopSessionsListPolling() may have invalidated the generation when
        // the last running session finished; still clear this request's spinner.
        setSyncing(false);
      });
  }, 3_000);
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

  sessionPollTimer = setInterval(() => {
    if (pollInFlight) return;
    if (
      pollGeneration !== sessionPollGeneration ||
      state.route !== "chat" ||
      state.selectedSessionId !== sessionId
    ) {
      stopSessionPolling();
      return;
    }
    pollInFlight = true;
    setSyncing(true);
    void Promise.all([
      app.callServerTool({
        name: "opencode_session_status",
        arguments: { session_id: sessionId, messages_limit: 2, include_diff: true },
      }),
      loadTimeline(sessionId),
    ])
      .then(([res]) => {
        if (
          pollGeneration !== sessionPollGeneration ||
          state.route !== "chat" ||
          state.selectedSessionId !== sessionId
        ) {
          return;
        }
        const err = extractError(res);
        if (!err && res.structuredContent) {
          const detail = res.structuredContent as unknown as SessionStatusData;
          state.sessionDetail = detail;

          const assistantCount =
            state.timeline?.session_id === sessionId
              ? state.timeline.items.filter((m) => m.kind === "assistant").length
              : detail.recent_messages.filter((m) => m.role === "assistant").length;

          if (detail.status === "running") {
            sawRunning = true;
            idleTicksAfterFinish = 0;
            if (!requestPatchSessionDetail()) requestRender();
            return;
          }

          const withinStartupGrace = Date.now() - startedAt < 15_000;
          const gotNewReply = prevAssistantCount >= 0 && assistantCount > prevAssistantCount;
          if (!sawRunning && prevAssistantCount >= 0 && !gotNewReply && withinStartupGrace) {
            if (!requestPatchSessionDetail()) requestRender();
            return;
          }

          const titleStillPending =
            waitForAutoTitle &&
            (detail.title === "(untitled)" || detail.title === "(auto-titled)") &&
            idleTicksAfterFinish < 4;

          if (titleStillPending) {
            idleTicksAfterFinish++;
            if (!requestPatchSessionDetail()) requestRender();
            return;
          }

          stopSessionPolling();
          state.notice = null;
          void refreshSessions(true);
          requestRender();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        // The request itself settles regardless of generation; a newer poll may
        // only start once this one is no longer in flight.
        pollInFlight = false;
        setSyncing(false);
      });
  }, 2_500);
}
