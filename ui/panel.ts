import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  app,
  handleReconnectDaemon,
  loadModels,
  openSessionDetail,
  refreshSessions,
  stopSessionPolling,
  stopSessionsListPolling,
} from "./api";
import { closeAllOverlays, hasOpenOverlay } from "./components/overlay";
import { showToast } from "./components/toast";
import { createRefreshIcon, createSettingsIcon, el } from "./dom";
import {
  applySessionsPayload,
  extractError,
  setPatchSessionDetailFn,
  setRefreshButton,
  setRenderFn,
  setRenderSessionCardsFn,
  state,
  syncDraftsFromDefaults,
} from "./state";
import type { Route, SessionsData } from "./types";
import { renderNewSessionView } from "./views/new-session";
import { patchSessionDetail, renderSessionDetail } from "./views/session-detail";
import { renderSessionCardsInto, renderSessionsList } from "./views/sessions-list";
import { renderSettingsView } from "./views/settings-view";

let lastToastNotice: string | null = null;

function navigateTo(route: Route): void {
  closeAllOverlays();
  stopSessionPolling();
  stopSessionsListPolling();
  state.route = route;
  state.error = null;
  if (route === "list") {
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.timeline = null;
    state.optimisticPrompt = null;
    void refreshSessions(true);
  } else if (route === "new") {
    if (!state.modelsData) void loadModels();
    else if (!state.newSelFromCard) syncDraftsFromDefaults(true);
  } else if (route === "settings") {
    if (!state.modelsData) void loadModels();
  }
  render();
}

function buildTopbar(): HTMLElement {
  const topbar = el("header", "topbar");
  const brand = el("div", "brand");

  const dot = el("span", `brand-dot${state.daemonConnected ? "" : " is-offline"}`);
  dot.title = state.daemonConnected
    ? `Connected to OpenCode daemon${state.serverVersion ? ` v${state.serverVersion}` : ""}`
    : "OpenCode daemon unreachable — click Reconnect";
  brand.append(dot);

  const titleEl = el("span", "brand-title", "OpenCode");
  if (state.daemonConnected && state.serverVersion) {
    titleEl.title = `OpenCode Bridge v${state.serverVersion}`;
  }
  brand.append(titleEl);

  if (!state.daemonConnected) {
    const reconnectBtn = el("button", "btn btn-sm btn-danger", "Reconnect");
    reconnectBtn.disabled = state.loading;
    reconnectBtn.addEventListener("click", () => void handleReconnectDaemon());
    brand.append(reconnectBtn);
  }
  if (state.activeCount > 0) {
    brand.append(el("span", "pill pill-running", `${state.activeCount} running`));
  }

  const topActions = el("div", "topbar-actions");

  const newBtn = el("button", "btn btn-sm btn-primary", "+ New");
  newBtn.type = "button";
  newBtn.addEventListener("click", () => navigateTo("new"));

  const settingsBtn = el(
    "button",
    `btn btn-sm btn-ghost btn-icon${state.route === "settings" ? " active" : ""}`,
  );
  settingsBtn.type = "button";
  settingsBtn.title = "Settings & Defaults";
  settingsBtn.setAttribute("aria-label", "Settings");
  settingsBtn.append(createSettingsIcon());
  settingsBtn.addEventListener("click", () => {
    navigateTo(state.route === "settings" ? "list" : "settings");
  });

  const refreshBtn = el(
    "button",
    `btn btn-sm btn-ghost btn-icon${state.loading || state.syncing ? " is-spinning" : ""}`,
  );
  refreshBtn.type = "button";
  refreshBtn.title = "Refresh";
  refreshBtn.setAttribute("aria-label", "Refresh");
  refreshBtn.disabled = state.loading;
  refreshBtn.append(createRefreshIcon());
  refreshBtn.addEventListener("click", () => {
    if (state.route === "settings") void loadModels();
    else if (state.route === "chat" && state.selectedSessionId) {
      void openSessionDetail(state.selectedSessionId);
    } else {
      void refreshSessions();
    }
  });
  setRefreshButton(refreshBtn);

  topActions.append(newBtn, settingsBtn, refreshBtn);
  topbar.append(brand, topActions);
  return topbar;
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;

  if (state.notice && state.notice !== lastToastNotice) {
    lastToastNotice = state.notice;
    showToast(state.notice, "info");
  } else if (!state.notice) {
    lastToastNotice = null;
  }

  root.replaceChildren();

  const shell = el("div", "app-shell");
  const content = el("main", `content${state.route === "chat" ? " content-chat" : ""}`);

  if (state.error) {
    const errBanner = el("div", "banner banner-error banner-dismissible");
    errBanner.append(el("span", undefined, state.error));
    const dismissBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
    dismissBtn.type = "button";
    dismissBtn.setAttribute("aria-label", "Dismiss error");
    dismissBtn.addEventListener("click", () => {
      state.error = null;
      render();
    });
    errBanner.append(dismissBtn);
    content.append(errBanner);
  }

  if (state.route === "chat" && state.selectedSessionId) {
    renderSessionDetail(content);
  } else if (state.route === "settings") {
    renderSettingsView(content);
  } else if (state.route === "new") {
    renderNewSessionView(content);
  } else {
    renderSessionsList(content);
  }

  shell.append(buildTopbar(), content);
  root.append(shell);
}

document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape") return;
  if (hasOpenOverlay()) return;
  const active = document.activeElement?.tagName;
  if (active === "INPUT" || active === "TEXTAREA" || active === "SELECT") return;
  if (state.route !== "list") {
    ev.preventDefault();
    navigateTo("list");
  }
});

setRenderFn(render);
setRenderSessionCardsFn(renderSessionCardsInto);
setPatchSessionDetailFn(patchSessionDetail);

app.ontoolinput = () => {
  state.loading = true;
  render();
};

app.ontoolresult = (result) => {
  state.loading = false;
  const err = extractError(result);
  if (err) {
    state.error = err;
  } else if (result.structuredContent) {
    applySessionsPayload(result.structuredContent as unknown as SessionsData);
  }
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
};

async function boot(): Promise<void> {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);

  const caps = app.getHostCapabilities();
  state.canMessageHost = Boolean(caps?.message);
  state.canUpdateContext = Boolean(caps?.updateModelContext);

  if (state.sessions.length === 0 && !state.error) {
    await refreshSessions();
  }
  await loadModels(true);
  render();
}

void boot();
