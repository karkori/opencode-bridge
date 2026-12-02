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
import { createRefreshIcon, el } from "./dom";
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
import type { ActiveTab, SessionsData } from "./types";
import { renderModelsView } from "./views/models-view";
import { renderNewSessionView } from "./views/new-session";
import { patchSessionDetail, renderSessionDetail } from "./views/session-detail";
import { renderSessionCardsInto, renderSessionsList } from "./views/sessions-list";

function buildTopbar(): HTMLElement {
  const topbar = el("header", "topbar");
  const brand = el("div", "brand");
  const dot = el("span", `brand-dot${state.daemonConnected ? "" : " is-offline"}`);
  dot.title = state.daemonConnected
    ? `Connected to OpenCode daemon${state.serverVersion ? ` v${state.serverVersion}` : ""}`
    : "OpenCode daemon unreachable";
  brand.append(dot);
  brand.append(el("span", "brand-title", "OpenCode Bridge"));
  if (state.daemonConnected && state.serverVersion) {
    brand.append(el("span", "muted mono", `v${state.serverVersion}`));
  }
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
  const defaultLabel = state.bridgeDefaults.default_model
    ? `★ ${state.bridgeDefaults.default_model}`
    : "Default: OpenCode native";
  const defaultChip = el("button", "default-chip", defaultLabel);
  defaultChip.title = "Click to change default model & effort level for new Antigravity sessions";
  defaultChip.addEventListener("click", () => {
    state.tab = "models";
    if (!state.modelsData) void loadModels();
    render();
  });

  const refreshBtn = el(
    "button",
    `btn btn-sm btn-icon${state.loading || state.syncing ? " is-spinning" : ""}`,
  );
  refreshBtn.type = "button";
  refreshBtn.title = "Refresh";
  refreshBtn.setAttribute("aria-label", "Refresh");
  refreshBtn.disabled = state.loading;
  refreshBtn.append(createRefreshIcon());
  refreshBtn.addEventListener("click", () => {
    if (state.tab === "models") void loadModels();
    else if (state.selectedSessionId) void openSessionDetail(state.selectedSessionId);
    else void refreshSessions();
  });
  setRefreshButton(refreshBtn);

  topActions.append(defaultChip, refreshBtn);
  topbar.append(brand, topActions);
  return topbar;
}

function buildTabs(): HTMLElement {
  const tabs = el("nav", "tabs");
  const tabDefs: Array<{ id: ActiveTab; label: string }> = [
    { id: "sessions", label: `Sessions (${state.sessions.length})` },
    { id: "models", label: "Models & Defaults" },
    { id: "new", label: "+ New Session" },
  ];
  for (const t of tabDefs) {
    const btn = el("button", `tab-btn${state.tab === t.id ? " active" : ""}`, t.label);
    btn.addEventListener("click", () => {
      stopSessionPolling();
      stopSessionsListPolling();
      state.tab = t.id;
      state.error = null;
      if (t.id === "sessions") {
        state.selectedSessionId = null;
      } else if (t.id === "new") {
        if (!state.modelsData) void loadModels();
        else if (!state.newSelFromCard) syncDraftsFromDefaults(true);
      } else if (!state.modelsData) {
        void loadModels();
      }
      render();
    });
    tabs.append(btn);
  }
  return tabs;
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.replaceChildren();

  const shell = el("div", "app-shell");
  const content = el("main", "content");
  if (state.error) {
    content.append(el("div", "banner banner-error", state.error));
  }
  if (state.notice) {
    content.append(el("div", "banner banner-info", state.notice));
  }

  if (state.tab === "sessions") {
    if (state.selectedSessionId) renderSessionDetail(content);
    else renderSessionsList(content);
  } else if (state.tab === "models") {
    renderModelsView(content);
  } else {
    renderNewSessionView(content);
  }

  shell.append(buildTopbar(), buildTabs(), content);
  root.append(shell);
}

setRenderFn(render);
setRenderSessionCardsFn(renderSessionCardsInto);
setPatchSessionDetailFn(patchSessionDetail);

// Register handlers BEFORE connect() so no initial notification is missed.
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

  // Fetch sessions first so state.newCwd reflects a real user workspace before loading models
  if (state.sessions.length === 0 && !state.error) {
    await refreshSessions();
  }
  await loadModels(true);
  render();
}

void boot();
