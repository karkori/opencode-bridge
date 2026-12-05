import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import { app, loadModels, refreshSessions } from "./api";
import { hasOpenOverlay } from "./components/overlay";
import { showToast } from "./components/toast";
import { buildTopbar } from "./components/topbar";
import { el } from "./dom";
import { handleToolInput, handleToolResult } from "./panel-handlers";
import { navigateBack } from "./router";
import { setPatchSessionDetailFn, setRenderFn, setRenderSessionCardsFn, state } from "./state";
import { renderNewSessionView } from "./views/new-session";
import { patchSessionDetail, renderSessionDetail } from "./views/chat";
import { renderSessionCardsInto, renderSessionsList } from "./views/sessions-list";
import { renderSettingsView } from "./views/settings-view";

let lastToastNotice: string | null = null;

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
    navigateBack();
  }
});

setRenderFn(render);
setRenderSessionCardsFn(renderSessionCardsInto);
setPatchSessionDetailFn(patchSessionDetail);

app.ontoolinput = () => {
  handleToolInput();
};

app.ontoolresult = (result) => {
  handleToolResult(result);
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
