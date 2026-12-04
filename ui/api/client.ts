import { App } from "@modelcontextprotocol/ext-apps";
import {
  applySessionsPayload,
  extractError,
  getSessionsListContainer,
  requestPatchSessionDetail,
  requestRender,
  requestRenderSessionCards,
  setSyncing,
  state,
} from "../state";
import type { SessionStatusData, SessionsData } from "../types";
import { refreshSessions } from "./sessions";
import { loadTimeline } from "./timeline";

export const app = new App({ name: "OpenCode Bridge", version: "0.2.0" }, {});

let sessionPollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let sessionsListPollTimer: ReturnType<typeof setInterval> | null = null;
let sessionsListPollInFlight = false;

export function stopSessionPolling(): void {
  if (sessionPollTimer !== null) {
    clearInterval(sessionPollTimer);
    sessionPollTimer = null;
  }
  pollInFlight = false;
}

export function stopSessionsListPolling(): void {
  if (sessionsListPollTimer !== null) {
    clearInterval(sessionsListPollTimer);
    sessionsListPollTimer = null;
  }
  sessionsListPollInFlight = false;
}

export function maybeStartSessionsListPolling(): void {
  const hasRunning = state.activeCount > 0 || state.sessions.some((s) => s.status === "running");
  if (!hasRunning || state.route !== "list" || state.selectedSessionId !== null) {
    stopSessionsListPolling();
    return;
  }
  if (sessionsListPollTimer !== null) return;

  sessionsListPollTimer = setInterval(() => {
    if (sessionsListPollInFlight) return;
    if (state.route !== "list" || state.selectedSessionId !== null) {
      stopSessionsListPolling();
      return;
    }
    sessionsListPollInFlight = true;
    setSyncing(true);
    void app
      .callServerTool({
        name: "opencode_list_sessions",
        arguments: {
          limit: 40,
          ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
          ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
        },
      })
      .then((res) => {
        if (state.route !== "list" || state.selectedSessionId !== null) return;
        const err = extractError(res);
        if (!err && res.structuredContent) {
          applySessionsPayload(res.structuredContent as unknown as SessionsData);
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
  const startedAt = Date.now();
  const prevAssistantCount = options.previousAssistantCount ?? -1;
  const waitForAutoTitle = options.waitForAutoTitle ?? false;
  let sawRunning = false;
  let idleTicksAfterFinish = 0;

  sessionPollTimer = setInterval(() => {
    if (pollInFlight) return;
    if (state.route !== "chat" || state.selectedSessionId !== sessionId) {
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
        if (state.selectedSessionId !== sessionId) return;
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
        pollInFlight = false;
        setSyncing(false);
      });
  }, 2_500);
}
