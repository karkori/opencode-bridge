import { copyTextReliable } from "../dom";
import {
  applySessionsPayload,
  composeModelString,
  extractError,
  requestRender,
  selectionFromSpec,
  state,
} from "../state";
import type { CompactDiffSummary, SessionStatusData, SessionsData } from "../types";
import {
  app,
  maybeStartSessionsListPolling,
  startSessionPolling,
  stopSessionPolling,
} from "./client";
import { loadModels } from "./models";
import { loadTimeline } from "./timeline";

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

export async function openSessionDetail(sessionId: string): Promise<void> {
  stopSessionPolling();
  if (state.selectedSessionId !== sessionId) {
    state.exportedTranscript = null;
    state.timeline = null;
    state.optimisticPrompt = null;
  }
  state.route = "chat";
  state.selectedSessionId = sessionId;
  state.loading = true;
  state.error = null;
  requestRender();
  try {
    const [res] = await Promise.all([
      app.callServerTool({
        name: "opencode_session_status",
        arguments: { session_id: sessionId, messages_limit: 2, include_diff: true },
      }),
      loadTimeline(sessionId),
    ]);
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
  const promptText = state.promptDraft.trim();
  const previousAssistantCount =
    state.timeline?.session_id === targetSessionId
      ? state.timeline.items.filter((m) => m.kind === "assistant").length
      : (state.sessionDetail?.recent_messages.filter((m) => m.role === "assistant").length ?? 0);
  state.sendingPrompt = true;
  state.error = null;
  state.notice = null;
  state.optimisticPrompt = {
    session_id: targetSessionId,
    text: promptText,
    created_at_ms: Date.now(),
  };
  state.promptDraft = "";
  requestRender();
  try {
    const chosenModel = composeModelString(state.promptSel);
    const args: Record<string, unknown> = {
      session_id: targetSessionId,
      prompt: promptText,
      wait: false,
    };
    if (chosenModel) args["model"] = chosenModel;
    if (state.promptSel.agent) args["agent"] = state.promptSel.agent;

    const res = await app.callServerTool({ name: "opencode_prompt", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
      state.optimisticPrompt = null;
      state.promptDraft = promptText;
    } else {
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
    state.optimisticPrompt = null;
    state.promptDraft = promptText;
  } finally {
    state.sendingPrompt = false;
    requestRender();
  }
}

export async function handleForkSession(
  sessionId: string,
  beforeMessageId?: string,
  prefillText?: string,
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
        if (prefillText !== undefined) {
          state.promptDraft = prefillText;
        }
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
      if (state.selectedSessionId === sessionId) {
        await Promise.all([openSessionDetail(sessionId), refreshSessions(true)]);
      } else {
        await refreshSessions(true);
      }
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
      state.timeline = null;
      state.optimisticPrompt = null;
      state.exportedTranscript = null;
      if (state.route === "chat") state.route = "list";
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

export async function handleExportSession(sessionId: string, saveToFile = false): Promise<void> {
  state.error = null;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: {
        action: "export",
        session_id: sessionId,
        ...(saveToFile ? { save_to_file: true } : {}),
      },
    });
    const err = extractError(res);
    if (err || !res.structuredContent) {
      state.error = err ?? "Failed to export session transcript.";
    } else {
      const payload = res.structuredContent as {
        title?: string;
        message_count?: number;
        markdown?: string;
        saved_path?: string;
      };
      const markdown = payload.markdown ?? "";
      const count = payload.message_count ?? 0;
      const title = payload.title ?? sessionId;
      state.exportedTranscript = {
        session_id: sessionId,
        title,
        message_count: count,
        markdown,
      };
      if (saveToFile && payload.saved_path) {
        state.notice = `Saved Markdown export to ${payload.saved_path}`;
      } else {
        const copied = markdown ? await copyTextReliable(markdown) : false;
        state.notice = copied
          ? `Exported ${count} message(s) — copied to clipboard (preview open below).`
          : `Exported ${count} message(s) — use Copy, Save .md, or Cmd+C below.`;
      }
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

    state.newTitle = "";
    state.newPrompt = "";
    state.notice = null;

    if (sendInitialPrompt) {
      state.optimisticPrompt = {
        session_id: createdId,
        text: initialPrompt,
        created_at_ms: Date.now(),
      };
      state.route = "chat";
      state.selectedSessionId = createdId;
      state.sessionDetail = null;
      state.timeline = null;
      requestRender();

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
        state.optimisticPrompt = null;
        state.error = promptErr;
      }
    }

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
