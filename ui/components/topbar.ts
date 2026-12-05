import { handleReconnectDaemon, loadModels, openSessionDetail, refreshSessions } from "../api";
import { createRefreshIcon, createSettingsIcon, el } from "../dom";
import { goHome, navigateTo } from "../router";
import { setRefreshButton, state } from "../state";

export function buildTopbar(): HTMLElement {
  const topbar = el("header", "topbar");

  const brand = el("button", "brand brand-btn");
  brand.type = "button";
  brand.setAttribute("aria-label", "OpenCode — Back to sessions");
  brand.title = "Sessions home";
  brand.addEventListener("click", goHome);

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

  const topActions = el("div", "topbar-actions");

  if (!state.daemonConnected) {
    const reconnectBtn = el("button", "btn btn-sm btn-danger", "Reconnect");
    reconnectBtn.type = "button";
    reconnectBtn.disabled = state.loading;
    reconnectBtn.addEventListener("click", () => void handleReconnectDaemon());
    topActions.append(reconnectBtn);
  }
  if (state.activeCount > 0) {
    topActions.append(el("span", "pill pill-running", `${state.activeCount} running`));
  }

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
  if (state.route === "settings") settingsBtn.setAttribute("aria-current", "page");
  settingsBtn.append(createSettingsIcon());
  settingsBtn.addEventListener("click", () => navigateTo("settings"));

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
