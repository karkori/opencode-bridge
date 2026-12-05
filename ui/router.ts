import {
  loadModels,
  openSessionDetail,
  refreshSessions,
  stopSessionPolling,
  stopSessionsListPolling,
} from "./api";
import { closeAllOverlays } from "./components/overlay";
import { requestRender, state, syncDraftsFromDefaults } from "./state";
import type { Route } from "./types";

export interface NavEntry {
  readonly route: Route;
  readonly sessionId?: string | null;
}

export interface NavigateOptions {
  /** Replace the current view instead of pushing a new history entry. */
  readonly replace?: boolean;
  /** Keep the active session/detail cached while visiting a secondary view. */
  readonly preserveSession?: boolean;
  readonly sessionId?: string | null;
}

const navStack: NavEntry[] = [];
const cleanupHooks = new Set<() => void>();

/**
 * Register a cleanup hook that runs whenever the user leaves the current
 * route (search debounce, overlays, timers, polling, ...).
 */
export function registerRouteCleanup(fn: () => void): () => void {
  cleanupHooks.add(fn);
  return () => {
    cleanupHooks.delete(fn);
  };
}

function runCleanupHooks(): void {
  for (const fn of [...cleanupHooks]) {
    try {
      fn();
    } catch {
      // Cleanup hooks must never block navigation.
    }
  }
}

function stopRouteActivity(): void {
  runCleanupHooks();
  closeAllOverlays();
  stopSessionPolling();
  stopSessionsListPolling();
  // The previous view's in-flight loading indicator no longer applies.
  state.loading = false;
}

function currentEntry(): NavEntry {
  return {
    route: state.route,
    sessionId: state.route === "chat" ? state.selectedSessionId : null,
  };
}

function clearSessionViewState(): void {
  state.selectedSessionId = null;
  state.sessionDetail = null;
  state.timeline = null;
  state.exportedTranscript = null;
  state.renamingSessionId = null;
  state.renameDraft = "";
  state.handoffFocusOpen = false;
}

function ensureModelsLoaded(): void {
  if (!state.modelsData) void loadModels();
}

function applyListRoute(): void {
  clearSessionViewState();
  state.route = "list";
  state.error = null;
  void refreshSessions(true);
  requestRender();
}

function applySecondaryRoute(route: "settings" | "new"): void {
  state.route = route;
  state.error = null;
  ensureModelsLoaded();
  if (route === "new" && state.modelsData && !state.newSelFromCard) {
    syncDraftsFromDefaults(true);
  }
  requestRender();
}

function applyChatRoute(sessionId: string | null): void {
  if (!sessionId) {
    goHome();
    return;
  }
  state.route = "chat";
  state.selectedSessionId = sessionId;
  state.error = null;
  requestRender();
  void openSessionDetail(sessionId);
}

function sessionTitleFor(sessionId: string): string | null {
  if (state.sessionDetail?.session_id === sessionId) return state.sessionDetail.title;
  const summary = state.sessions.find((s) => s.session_id === sessionId);
  if (summary?.title) return summary.title;
  return null;
}

export function getNavigationHistory(): readonly NavEntry[] {
  return [...navStack];
}

/**
 * Label for the explicit "← Back" control. When the previous entry is a chat
 * session, it names that session so the user knows exactly where Back leads.
 */
export function getBackTargetLabel(): string {
  const previous = navStack[navStack.length - 1];
  if (previous?.route === "chat" && previous.sessionId) {
    const title = sessionTitleFor(previous.sessionId);
    return title ? `Back to ${title}` : "Back to session";
  }
  if (previous?.route === "settings") return "Back to settings";
  if (previous?.route === "new") return "Back to new session";
  return "Back to sessions";
}

export function navigateTo(route: Route, opts: NavigateOptions = {}): void {
  const targetSessionId =
    route === "chat" ? (opts.sessionId ?? state.selectedSessionId) : (opts.sessionId ?? null);

  if (route === state.route && (route !== "chat" || targetSessionId === state.selectedSessionId)) {
    if (route === "settings" || route === "new") ensureModelsLoaded();
    requestRender();
    return;
  }

  const previous = currentEntry();
  stopRouteActivity();

  if (!opts.replace) {
    navStack.push(previous);
  }

  const preserve = opts.preserveSession ?? (route === "settings" || route === "new");
  if (!preserve && route !== "chat") {
    clearSessionViewState();
  }

  if (route === "list") {
    applyListRoute();
  } else if (route === "chat") {
    applyChatRoute(targetSessionId);
  } else {
    applySecondaryRoute(route);
  }
}

/** Open a chat session from a session card or menu, tracking history. */
export function openChatRoute(sessionId: string): void {
  if (state.route === "chat" && state.selectedSessionId === sessionId) {
    void openSessionDetail(sessionId);
    return;
  }
  navigateTo("chat", { sessionId });
}

/**
 * Return to the previously visited view. Returning to a chat restores the
 * cached detail/timeline, per-session drafts, and restarts polling when the
 * session is still running.
 */
export function navigateBack(): void {
  const previous = navStack.pop();
  if (!previous) {
    goHome();
    return;
  }

  stopRouteActivity();
  state.error = null;

  if (previous.route === "chat" && previous.sessionId) {
    applyChatRoute(previous.sessionId);
    return;
  }
  if (previous.route === "settings") {
    applySecondaryRoute("settings");
    return;
  }
  if (previous.route === "new") {
    applySecondaryRoute("new");
    return;
  }
  applyListRoute();
}

/** Hard reset to the sessions list; used by the clickable topbar brand. */
export function goHome(): void {
  stopRouteActivity();
  navStack.length = 0;
  clearSessionViewState();
  state.route = "list";
  state.error = null;
  void refreshSessions(true);
  requestRender();
}
