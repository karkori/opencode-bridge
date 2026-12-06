import {
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  app,
  handleAbortSession,
  handleExportSession,
  handleForkSession,
  loadModels,
  openSessionDetail,
  refreshSessions,
  runSessionSlashCommand,
} from "./api";
import {
  installCommandPaletteShortcut,
  type CommandPaletteItem,
} from "./components/command-palette";
import { hasOpenOverlay } from "./components/overlay";
import { BUILTIN_PROMPT_PRESETS } from "./components/prompt-presets";
import { showToast } from "./components/toast";
import { buildTopbar } from "./components/topbar";
import { el } from "./dom";
import { handleToolInput, handleToolResult } from "./panel-handlers";
import { navigateTo, navigateBack } from "./router";
import {
  extractError,
  getSessionsListContainer,
  parseModelString,
  requestRenderSessionCards,
  setPatchSessionDetailFn,
  setPromptDraft,
  setRenderFn,
  setRenderSessionCardsFn,
  state,
} from "./state";
import type { SessionTemplate } from "./types";
import { renderNewSessionView } from "./views/new-session";
import { patchSessionDetail, renderSessionDetail } from "./views/chat";
import { openExportSheet } from "./views/chat/header";
import {
  renderSessionCard,
  renderSessionCardsInto,
  renderSessionsList,
} from "./views/sessions-list";
import { renderSettingsView } from "./views/settings-view";

let lastToastNotice: string | null = null;

interface WorkspaceShell {
  readonly layout: HTMLElement;
  readonly rail: HTMLElement;
  readonly main: HTMLElement;
  railSig: string;
}

interface ViewShell {
  readonly root: HTMLElement;
  readonly container: HTMLElement;
  readonly topbarSlot: HTMLElement;
  readonly bannerSlot: HTMLElement;
  readonly main: HTMLElement;
  workspace: WorkspaceShell | null;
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
    workspace: null,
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

/**
 * Phase 11 dual-mode workspace: at >=780px the container query turns this into
 * a 2-column grid with a persistent session rail; below 780px the rail is
 * hidden and the chat renders as the original single compact column.
 */
function buildWorkspace(shell: ViewShell): WorkspaceShell {
  const layout = el("div", "workspace-layout");
  const rail = el("aside", "workspace-rail");
  rail.setAttribute("aria-label", "Sessions rail");
  const main = el("div", "workspace-main");
  layout.append(rail, main);
  shell.main.replaceChildren(layout);
  const workspace: WorkspaceShell = { layout, rail, main, railSig: "" };
  shell.workspace = workspace;
  return workspace;
}

function renderSessionRail(workspace: WorkspaceShell): void {
  const sessions = state.sessions.filter((session) => state.showArchived || !session.archived);
  const signature = [
    state.selectedSessionId ?? "",
    state.activeCount,
    sessions
      .map((session) =>
        [
          session.session_id,
          session.title,
          session.status,
          session.updated_at,
          session.unread === true ? "1" : "0",
        ].join(":"),
      )
      .join("|"),
  ].join("\u0000");
  if (signature === workspace.railSig) return;
  workspace.railSig = signature;

  const header = el("div", "row");
  const heading = el("div", "inline-bar");
  heading.append(
    el("span", "title-text", "Sessions"),
    el("span", "muted", String(sessions.length)),
  );
  const newBtn = el("button", "btn btn-sm btn-primary", "＋ New");
  newBtn.type = "button";
  newBtn.title = "Start a new OpenCode session";
  newBtn.addEventListener("click", () => navigateTo("new"));
  header.append(heading, newBtn);

  const list = el("div", "workspace-cards rail-session-list");
  if (sessions.length === 0) {
    list.append(el("div", "muted", "No sessions yet."));
  } else {
    for (const session of sessions.slice(0, 60)) {
      list.append(renderSessionCard(session, false));
    }
    if (sessions.length > 60) {
      list.append(el("div", "muted", `…and ${sessions.length - 60} more (open the list view).`));
    }
  }
  workspace.rail.replaceChildren(header, list);
}

function renderActiveView(shell: ViewShell): void {
  const viewKey = activeViewKey();
  const viewChanged = shell.viewKey !== viewKey;
  shell.viewKey = viewKey;

  if (state.route === "list") {
    shell.workspace = null;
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

    const workspace = shell.workspace ?? buildWorkspace(shell);
    renderSessionRail(workspace);

    if (viewChanged) {
      workspace.main.replaceChildren();
      renderSessionDetail(workspace.main);
      return;
    }
    if (patchSessionDetail()) return;
    workspace.main.replaceChildren();
    renderSessionDetail(workspace.main);
    return;
  }

  shell.workspace = null;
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

function applyTemplateFromPalette(template: SessionTemplate): void {
  if (template.cwd) {
    state.newWorkspaceMode = "custom";
    state.newCwd = template.cwd;
  }
  if (template.model || template.agent) {
    const parsed = parseModelString(template.model);
    state.newSel = {
      provider: parsed.provider || state.newSel.provider,
      model: parsed.model || state.newSel.model,
      variant: parsed.variant || state.newSel.variant,
      agent: template.agent ?? state.newSel.agent,
    };
    state.newSelFromCard = true;
  }
  if (template.permission_mode) state.newPermissionMode = template.permission_mode;
  navigateTo("new");
  if (template.cwd) void loadModels(template.cwd);
}

function applyPresetPrompt(prompt: string, permissionMode?: "safe" | "readonly"): void {
  const sessionId = state.route === "chat" ? state.selectedSessionId : null;
  if (sessionId) {
    setPromptDraft(sessionId, prompt);
    const textarea = document.querySelector<HTMLTextAreaElement>(".composer-textarea");
    if (textarea) textarea.value = prompt;
    showToast("Preset placed in the composer.", "info");
    return;
  }
  state.newPrompt = prompt;
  if (permissionMode) state.newPermissionMode = permissionMode;
  navigateTo("new");
}

async function runPaletteHealthCheck(): Promise<void> {
  showToast("Running bridge diagnostics…", "info");
  const result = await app.callServerTool({
    name: "opencode_manage_session",
    arguments: { action: "health" },
  });
  const error = extractError(result);
  if (error) {
    showToast(`Health check failed: ${error}`, "error");
    return;
  }
  const report = result.structuredContent as
    { ok?: boolean; checks?: Array<{ status?: string }> } | undefined;
  const checks = report?.checks ?? [];
  const failed = checks.filter((check) => check.status === "fail").length;
  const warned = checks.filter((check) => check.status === "warn").length;
  showToast(
    report?.ok === false
      ? `Bridge health: FAILED (${failed} fail, ${warned} warn)`
      : `Bridge health: OK (${warned} warn)`,
    report?.ok === false ? "error" : "info",
  );
}

function buildCommandPaletteItems(): CommandPaletteItem[] {
  const items: CommandPaletteItem[] = [];
  const sessionId = state.selectedSessionId;

  items.push({
    id: "action-new",
    group: "Actions",
    label: "New session",
    subtitle: "Open the + New form",
    keywords: ["create", "start", "prompt"],
    onSelect: () => navigateTo("new"),
  });
  if (sessionId) {
    const id = sessionId;
    items.push(
      {
        id: "action-fork",
        group: "Actions",
        label: "Fork current session",
        subtitle: id,
        keywords: ["branch", "duplicate"],
        onSelect: () => handleForkSession(id),
      },
      {
        id: "action-abort",
        group: "Actions",
        label: "Abort running turn",
        subtitle: id,
        keywords: ["stop", "cancel", "interrupt"],
        onSelect: () => handleAbortSession(id),
      },
      {
        id: "action-export",
        group: "Actions",
        label: "Export session Markdown",
        subtitle: id,
        keywords: ["markdown", "download", "save"],
        onSelect: async () => {
          await handleExportSession(id);
          const detail = state.sessionDetail;
          if (detail?.session_id === id) openExportSheet(detail);
        },
      },
      {
        id: "action-compact",
        group: "Actions",
        label: "Compact context (/compact)",
        subtitle: id,
        keywords: ["context", "summarize", "tokens"],
        onSelect: async () => {
          await runSessionSlashCommand(id, "compact");
        },
      },
    );
  }
  items.push(
    {
      id: "action-settings",
      group: "Actions",
      label: "Open settings",
      subtitle: "Defaults, templates, health",
      keywords: ["preferences", "config"],
      onSelect: () => navigateTo("settings"),
    },
    {
      id: "action-health",
      group: "Actions",
      label: "Run bridge health check",
      subtitle: "Doctor diagnostics",
      keywords: ["doctor", "diagnostics", "verify"],
      onSelect: runPaletteHealthCheck,
    },
  );

  for (const session of state.sessions) {
    const id = session.session_id;
    items.push({
      id: `session-${id}`,
      group: "Sessions",
      label: session.title,
      subtitle: `${session.status} · ${session.cwd}`,
      keywords: [id, session.model ?? "", session.cwd],
      onSelect: () => openSessionDetail(id),
    });
  }

  const workspaces = new Set<string>(state.knownWorkspaces);
  for (const session of state.sessions) if (session.cwd) workspaces.add(session.cwd);
  for (const cwd of workspaces) {
    items.push({
      id: `workspace-${cwd}`,
      group: "Workspaces",
      label: cwd,
      subtitle: "Start here",
      keywords: ["folder", "directory"],
      onSelect: () => {
        state.newWorkspaceMode = "custom";
        state.newCwd = cwd;
        navigateTo("new");
        void loadModels(cwd);
      },
    });
  }

  for (const model of state.modelsData?.models ?? []) {
    items.push({
      id: `model-${model.model}`,
      group: "Models",
      label: model.model,
      subtitle: `${model.provider} · ${model.status}`,
      keywords: [model.name, model.provider, ...model.variants],
      onSelect: () => {
        state.promptSel = {
          provider: model.provider,
          model: model.model,
          variant: model.variants[0] ?? "",
          agent: state.promptSel.agent,
        };
        showToast(`Model ${model.model} selected for the next prompt.`, "info");
      },
    });
  }

  const presets = [...BUILTIN_PROMPT_PRESETS, ...(state.bridgeDefaults.prompt_presets ?? [])];
  for (const preset of presets) {
    items.push({
      id: `preset-${preset.id}`,
      group: "Presets",
      label: preset.label,
      subtitle: preset.prompt,
      keywords: [preset.prompt],
      onSelect: () => applyPresetPrompt(preset.prompt, preset.permission_mode),
    });
  }

  for (const template of state.bridgeDefaults.session_templates ?? []) {
    const summary = [template.cwd, template.model, template.agent, template.permission_mode]
      .filter(Boolean)
      .join(" · ");
    items.push({
      id: `template-${template.id}`,
      group: "Templates",
      label: template.name,
      subtitle: summary || "Session template",
      keywords: ["template", summary],
      onSelect: () => applyTemplateFromPalette(template),
    });
  }

  return items;
}

installCommandPaletteShortcut(buildCommandPaletteItems);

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
  try {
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
  } catch (error) {
    state.loading = false;
    state.daemonConnected = false;
    state.error = error instanceof Error ? error.message : String(error);
  }
  render();
}

void boot();
