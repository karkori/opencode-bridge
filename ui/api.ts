import { App } from "@modelcontextprotocol/ext-apps";
import {
  applySessionsPayload,
  composeModelString,
  extractError,
  getSessionsListContainer,
  requestPatchSessionDetail,
  requestRender,
  requestRenderSessionCards,
  selectionFromSpec,
  setSyncing,
  state,
  syncDraftsFromDefaults,
} from "./state";
import type {
  CompactDiffSummary,
  ModelsData,
  PromptPreset,
  SessionStatusData,
  SessionsData,
} from "./types";

export const app = new App({ name: "OpenCode Bridge", version: "0.1.0" }, {});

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
  if (!hasRunning || state.tab !== "sessions" || state.selectedSessionId !== null) {
    stopSessionsListPolling();
    return;
  }
  if (sessionsListPollTimer !== null) return;

  sessionsListPollTimer = setInterval(() => {
    if (sessionsListPollInFlight) return;
    if (state.tab !== "sessions" || state.selectedSessionId !== null) {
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
        if (state.tab !== "sessions" || state.selectedSessionId !== null) return;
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
    if (state.tab !== "sessions" || state.selectedSessionId !== sessionId) {
      stopSessionPolling();
      return;
    }
    pollInFlight = true;
    setSyncing(true);
    void app
      .callServerTool({
        name: "opencode_session_status",
        arguments: { session_id: sessionId, messages_limit: 8, include_diff: true },
      })
      .then((res) => {
        if (state.selectedSessionId !== sessionId) return;
        const err = extractError(res);
        if (!err && res.structuredContent) {
          const detail = res.structuredContent as unknown as SessionStatusData;
          state.sessionDetail = detail;

          const assistantCount = detail.recent_messages.filter(
            (m) => m.role === "assistant",
          ).length;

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

export async function refreshSessions(silent = false, append = false): Promise<void> {
  if (append) {
    if (!state.nextCursor || state.loadingMore) return;
    state.loadingMore = true;
    requestRender();
  } else if (!silent) {
    state.loading = true;
    state.error = null;
    requestRender();
  }
  try {
    const res = await app.callServerTool({
      name: "opencode_list_sessions",
      arguments: {
        limit: 40,
        include_archived: state.showArchived,
        ...(append && state.nextCursor ? { cursor: state.nextCursor } : {}),
        ...(state.workspaceFilter ? { cwd: state.workspaceFilter } : {}),
        ...(state.searchQuery.trim() ? { search: state.searchQuery.trim() } : {}),
      },
    });
    const err = extractError(res);
    if (err) {
      state.daemonConnected = false;
      if (!silent) state.error = err;
    } else if (res.structuredContent) {
      state.daemonConnected = true;
      applySessionsPayload(res.structuredContent as unknown as SessionsData, append);
    }
  } catch (error) {
    state.daemonConnected = false;
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (append) state.loadingMore = false;
    else if (!silent) state.loading = false;
    maybeStartSessionsListPolling();
    requestRender();
  }
}

export function loadMoreSessions(): Promise<void> {
  return refreshSessions(false, true);
}

export async function loadModels(silent = false): Promise<void> {
  if (!silent) {
    state.loading = true;
    state.error = null;
    requestRender();
  }
  try {
    const args: Record<string, unknown> = { include_agents: true };
    if (state.newCwd.trim()) args["cwd"] = state.newCwd.trim();
    const res = await app.callServerTool({ name: "opencode_list_models", arguments: args });
    const err = extractError(res);
    if (err) {
      state.daemonConnected = false;
      if (!silent) state.error = err;
    } else if (res.structuredContent) {
      state.daemonConnected = true;
      const data = res.structuredContent as unknown as ModelsData;
      state.modelsData = data;
      state.bridgeDefaults = data.bridge_defaults ?? {};
      syncDraftsFromDefaults();
      if (!state.newCwd && data.cwd) {
        state.newCwd = data.cwd;
      }
    }
  } catch (error) {
    state.daemonConnected = false;
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (!silent) state.loading = false;
    requestRender();
  }
}

export async function saveBridgeDefaults(patch: {
  default_model?: string | null;
  default_agent?: string | null;
  default_permission_mode?: "safe" | "readonly" | null;
  prompt_presets?: PromptPreset[] | null;
}): Promise<void> {
  state.savingDefaults = true;
  state.error = null;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_set_defaults",
      arguments: patch,
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      state.bridgeDefaults = res.structuredContent;
      state.newSelFromCard = false;
      syncDraftsFromDefaults(true);
      state.notice = state.bridgeDefaults.default_model
        ? `Saved default for Antigravity & New Session: ${state.bridgeDefaults.default_model}`
        : "Cleared pinned default model (using OpenCode native default).";
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.savingDefaults = false;
    requestRender();
  }
}

export async function openSessionDetail(sessionId: string): Promise<void> {
  stopSessionPolling();
  state.selectedSessionId = sessionId;
  state.loading = true;
  state.error = null;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_session_status",
      arguments: { session_id: sessionId, messages_limit: 8, include_diff: true },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else if (res.structuredContent) {
      const detail = res.structuredContent as unknown as SessionStatusData;
      state.sessionDetail = detail;
      state.promptSel = selectionFromSpec(detail.model, detail.agent);
      if (detail.status === "running") {
        startSessionPolling(sessionId);
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
}

export async function handleSendPrompt(): Promise<void> {
  if (!state.selectedSessionId || !state.promptDraft.trim() || state.sendingPrompt) return;
  const targetSessionId = state.selectedSessionId;
  const previousAssistantCount =
    state.sessionDetail?.recent_messages.filter((m) => m.role === "assistant").length ?? 0;
  state.sendingPrompt = true;
  state.error = null;
  state.notice = null;
  requestRender();
  try {
    const chosenModel = composeModelString(state.promptSel);
    const args: Record<string, unknown> = {
      session_id: targetSessionId,
      prompt: state.promptDraft.trim(),
      wait: false,
    };
    if (chosenModel) args["model"] = chosenModel;
    if (state.promptSel.agent) args["agent"] = state.promptSel.agent;

    const res = await app.callServerTool({ name: "opencode_prompt", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
    } else {
      state.promptDraft = "";
      await openSessionDetail(targetSessionId);
      startSessionPolling(targetSessionId, {
        previousAssistantCount,
        waitForAutoTitle:
          state.sessionDetail?.title === "(untitled)" ||
          state.sessionDetail?.title === "(auto-titled)",
      });
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.sendingPrompt = false;
    requestRender();
  }
}

export async function handleForkSession(
  sessionId: string,
  beforeMessageId?: string,
): Promise<void> {
  state.loading = true;
  state.error = null;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_fork_session",
      arguments: {
        session_id: sessionId,
        ...(beforeMessageId ? { before_message_id: beforeMessageId } : {}),
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      const payload = res.structuredContent as Record<string, unknown> | undefined;
      const forkedId = typeof payload?.["session_id"] === "string" ? payload["session_id"] : null;
      if (forkedId) {
        state.notice = `Forked into ${forkedId}`;
        await refreshSessions();
        await openSessionDetail(forkedId);
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
}

export async function handleAbortSession(sessionId: string): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_abort",
      arguments: { session_id: sessionId },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.notice = `Abort requested for ${sessionId}.`;
      await openSessionDetail(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleReplyPermission(
  sessionId: string,
  requestId: string,
  decision: "once" | "reject",
): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: {
        action: "reply_permission",
        session_id: sessionId,
        request_id: requestId,
        decision,
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.notice =
        decision === "once"
          ? `Approved permission ${requestId} once.`
          : `Rejected permission ${requestId}.`;
      await openSessionDetail(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleRenameSession(sessionId: string, title: string): Promise<void> {
  const trimmed = title.trim();
  if (!trimmed) return;
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "rename", session_id: sessionId, title: trimmed },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.renamingSessionId = null;
      state.renameDraft = "";
      state.notice = `Renamed session to "${trimmed}".`;
      await Promise.all([openSessionDetail(sessionId), refreshSessions(true)]);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleSetSessionArchived(
  sessionId: string,
  archived: boolean,
): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: {
        action: archived ? "archive" : "unarchive",
        session_id: sessionId,
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.notice = archived ? `Archived ${sessionId}.` : `Unarchived ${sessionId}.`;
      await Promise.all([openSessionDetail(sessionId), refreshSessions(true)]);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleDeleteSession(sessionId: string): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "delete", session_id: sessionId },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      stopSessionPolling();
      state.confirmDeleteSessionId = null;
      state.selectedSessionId = null;
      state.sessionDetail = null;
      state.notice = `Deleted session ${sessionId}.`;
      await refreshSessions(true);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleReconnectDaemon(): Promise<void> {
  state.error = null;
  state.loading = true;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "reconnect" },
    });
    const err = extractError(res);
    if (err) {
      state.daemonConnected = false;
      state.error = err;
    } else {
      const payload = res.structuredContent as { version?: string } | undefined;
      state.daemonConnected = true;
      if (payload?.version) state.serverVersion = payload.version;
      state.notice = `Connected to OpenCode daemon${state.serverVersion ? ` v${state.serverVersion}` : ""}.`;
      await refreshSessions(true);
      await loadModels(true);
    }
  } catch (error) {
    state.daemonConnected = false;
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
}

export async function handleRevertSession(sessionId: string, messageId: string): Promise<void> {
  state.error = null;
  state.loading = true;
  requestRender();
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "revert", session_id: sessionId, message_id: messageId, files: true },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      const payload = res.structuredContent as { reverted_files?: number } | undefined;
      state.confirmRevertMessageId = null;
      state.notice = `Reverted ${payload?.reverted_files ?? 0} file(s) to ${messageId}.`;
      await openSessionDetail(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
}

export async function handleCancelJob(
  sessionId: string,
  jobId: string,
  childSessionId?: string,
): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: {
        action: "cancel_job",
        session_id: sessionId,
        job_id: jobId,
        ...(childSessionId ? { child_session_id: childSessionId } : {}),
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      state.notice = `Stopped background job ${jobId}.`;
      await openSessionDetail(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  }
  requestRender();
}

export async function handleImportContext(sessionId: string, focus?: string): Promise<void> {
  if (state.importingContext) return;
  state.importingContext = true;
  state.error = null;
  state.notice = `Generating non-mutating AI handoff summary via OpenCode for ${sessionId}…`;
  requestRender();
  try {
    const trimmedFocus = focus?.trim();
    const res = await app.callServerTool(
      {
        name: "opencode_summarize_session",
        arguments: {
          session_id: sessionId,
          ...(trimmedFocus ? { focus: trimmedFocus } : {}),
        },
      },
      { timeout: 120_000 },
    );
    const err = extractError(res);
    if (err || !res.structuredContent) {
      state.error = err ?? "Failed to generate OpenCode session handoff summary.";
      state.notice = null;
      return;
    }

    const data = res.structuredContent as {
      session_id: string;
      title: string;
      cwd: string;
      model?: string;
      agent?: string;
      summary: string;
      generated_by_model: boolean;
      diff?: CompactDiffSummary;
    };

    const sections: string[] = [
      `## OpenCode Session Handoff (${data.session_id})`,
      `- Title: ${data.title}`,
      `- Workspace: ${data.cwd}`,
      `- Model: ${data.model ?? "(default)"} | Agent: ${data.agent ?? "(default)"}`,
      `- Generated via: ${data.generated_by_model ? "OpenCode AI summary (non-mutating)" : "Compact transcript fallback"}`,
      `- Orchestration note: Use this handoff context in Antigravity, or delegate follow-up work back to OpenCode with explicit session_id="${data.session_id}".`,
      "",
      data.summary,
    ];

    if (data.diff && data.diff.files_changed > 0) {
      sections.push(
        "",
        `### Modified Files (${data.diff.files_changed}, +${data.diff.total_additions}/-${data.diff.total_deletions})`,
      );
      for (const f of data.diff.files) {
        sections.push(`- [${f.status}] ${f.file} (+${f.additions}/-${f.deletions})`);
        if (f.patch) {
          sections.push("```diff", f.patch, "```");
        }
      }
    }

    const MAX_IMPORT_CHARS = 16_000;
    let payloadText = sections.join("\n");
    if (payloadText.length > MAX_IMPORT_CHARS) {
      payloadText = `${payloadText.slice(0, MAX_IMPORT_CHARS - 45).trimEnd()}\n…[handoff truncated to fit Antigravity budget]`;
    }

    await app.updateModelContext({
      content: [{ type: "text", text: payloadText }],
    });

    state.notice = data.generated_by_model
      ? `AI handoff summary for ${data.session_id} attached to your next Antigravity message (OpenCode session untouched).`
      : `Compact handoff excerpt for ${data.session_id} attached to your next Antigravity message.`;
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.importingContext = false;
    requestRender();
  }
}

export async function handleCreateSession(sendInitialPrompt: boolean): Promise<void> {
  const cwd = state.newCwd.trim();
  const initialPrompt = state.newPrompt.trim();
  const explicitTitle = state.newTitle.trim();

  if (!cwd) {
    state.error = "Select or enter a workspace directory (cwd).";
    requestRender();
    return;
  }
  if (sendInitialPrompt && !initialPrompt) {
    state.error = "Write an initial prompt first, or click 'Create Empty Session'.";
    requestRender();
    return;
  }

  state.loading = true;
  state.error = null;
  state.notice = sendInitialPrompt ? "Creating session and sending prompt…" : "Creating session…";
  requestRender();

  try {
    const chosenModel = composeModelString(state.newSel);
    const createArgs: Record<string, unknown> = {
      cwd,
      permission_mode: state.newPermissionMode,
    };
    if (explicitTitle) createArgs["title"] = explicitTitle;
    if (chosenModel) createArgs["model"] = chosenModel;
    if (state.newSel.agent) createArgs["agent"] = state.newSel.agent;

    const createRes = await app.callServerTool({
      name: "opencode_create_session",
      arguments: createArgs,
    });
    const err = extractError(createRes);
    if (err) {
      state.error = err;
      state.notice = null;
      return;
    }

    const payload = createRes.structuredContent as Record<string, unknown> | undefined;
    const createdId = typeof payload?.["session_id"] === "string" ? payload["session_id"] : null;
    if (!createdId) {
      state.error = "Session created but no session_id was returned.";
      return;
    }

    if (sendInitialPrompt) {
      const promptRes = await app.callServerTool({
        name: "opencode_prompt",
        arguments: {
          session_id: createdId,
          prompt: initialPrompt,
          wait: false,
        },
      });
      const promptErr = extractError(promptRes);
      if (promptErr) {
        state.error = promptErr;
      }
    }

    state.newTitle = "";
    state.newPrompt = "";
    state.tab = "sessions";
    state.notice = null;
    await refreshSessions(true);
    await openSessionDetail(createdId);
    if (sendInitialPrompt) {
      startSessionPolling(createdId, {
        previousAssistantCount: 0,
        waitForAutoTitle: explicitTitle.length === 0,
      });
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.loading = false;
    requestRender();
  }
}
