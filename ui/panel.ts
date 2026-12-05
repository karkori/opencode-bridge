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
import {
  getSessionsListContainer,
  requestRenderSessionCards,
  setPatchSessionDetailFn,
  setRenderFn,
  setRenderSessionCardsFn,
  state,
} from "./state";
import { renderNewSessionView } from "./views/new-session";
import { patchSessionDetail, renderSessionDetail } from "./views/chat";
import { renderSessionCardsInto, renderSessionsList } from "./views/sessions-list";
import { renderSettingsView } from "./views/settings-view";

let lastToastNotice: string | null = null;

interface ViewShell {
  readonly root: HTMLElement;
  readonly container: HTMLElement;
  readonly topbarSlot: HTMLElement;
  readonly bannerSlot: HTMLElement;
  readonly main: HTMLElement;
  topbarSig: string;
  bannerSig: string;
  viewKey: string | null;
}

let viewShell: ViewShell | null = null;

function ensureViewShell(root: HTMLElement): ViewShell {
  if (viewShell && viewShell.root === root && root.contains(viewShell.container)) {
    return viewShell;
  }

  root.replaceChildren();
  const container = el("div", "app-shell");
  const topbarSlot = el("div", "topbar-slot");
  const bannerSlot = el("div", "banner-slot");
  const main = el("main", "content");
  container.append(topbarSlot, bannerSlot, main);
  root.append(container);

  viewShell = {
    root,
    container,
    topbarSlot,
    bannerSlot,
    main,
    topbarSig: "",
    bannerSig: "",
    viewKey: null,
  };
  return viewShell;
}

function topbarSignature(): string {
  return [
    state.daemonConnected ? "1" : "0",
    state.serverVersion ?? "",
    state.activeCount,
    state.loading ? "1" : "0",
    state.route,
  ].join("\u0000");
}

function patchTopbar(shell: ViewShell): void {
  const sig = topbarSignature();
  if (sig === shell.topbarSig) return;
  shell.topbarSig = sig;
  shell.topbarSlot.replaceChildren(buildTopbar());
}

function patchBanner(shell: ViewShell): void {
  const sig = state.error ?? "";
  if (sig === shell.bannerSig) return;
  shell.bannerSig = sig;
  shell.bannerSlot.replaceChildren();
  if (!state.error) return;

  const errBanner = el("div", "banner banner-error banner-dismissible");
  errBanner.setAttribute("role", "alert");
  errBanner.append(el("span", undefined, state.error));
  const dismissBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
  dismissBtn.type = "button";
  dismissBtn.setAttribute("aria-label", "Dismiss error");
  dismissBtn.addEventListener("click", () => {
    state.error = null;
    render();
  });
  errBanner.append(dismissBtn);
  shell.bannerSlot.append(errBanner);
}

function activeViewKey(): string {
  return state.route === "chat" ? `chat:${state.selectedSessionId ?? ""}` : state.route;
}

function renderActiveView(shell: ViewShell): void {
  const viewKey = activeViewKey();
  const viewChanged = shell.viewKey !== viewKey;
  shell.viewKey = viewKey;

  if (state.route === "list") {
    const cards = getSessionsListContainer();
    if (!viewChanged && cards && cards.isConnected && shell.main.contains(cards)) {
      // Keep the toolbar/search input (and its focus) alive; patch cards only.
      requestRenderSessionCards(cards);
      return;
    }
    shell.main.replaceChildren();
    renderSessionsList(shell.main);
    return;
  }

  if (state.route === "chat") {
    if (
      state.sessionDetail &&
      state.selectedSessionId &&
      state.sessionDetail.session_id !== state.selectedSessionId
    ) {
      state.sessionDetail = null;
      state.timeline = null;
    }

    if (viewChanged) {
      shell.main.replaceChildren();
      renderSessionDetail(shell.main);
      return;
    }
    if (patchSessionDetail()) return;
    shell.main.replaceChildren();
    renderSessionDetail(shell.main);
    return;
  }

  shell.main.replaceChildren();
  if (state.route === "settings") {
    renderSettingsView(shell.main);
  } else {
    renderNewSessionView(shell.main);
  }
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

  const shell = ensureViewShell(root);
  patchTopbar(shell);
  patchBanner(shell);
  renderActiveView(shell);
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
