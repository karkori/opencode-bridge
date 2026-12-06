import { copyTextReliable } from "../dom";
import {
  addOptimisticPrompt,
  applySessionsPayload,
  clearOptimisticPrompts,
  composeModelString,
  extractError,
  getPromptDraft,
  isSendingPrompt,
  removeOptimisticPrompt,
  requestRender,
  selectionFromSpec,
  setAbortInFlight,
  setConfirmRevertMessageId,
  setPermissionReplyInFlight,
  setPromptDraft,
  setSendingPrompt,
  state,
  isAbortInFlight,
  isPermissionReplyInFlight,
} from "../state";
import type {
  CompactDiffSummary,
  SessionStatusData,
  SessionsData,
  WorkspaceCommandItem,
  WorkspaceSkillItem,
} from "../types";
import {
  app,
  beginListRequestGeneration,
  isListRequestCurrent,
  maybeStartSessionsListPolling,
  startSessionPolling,
  stopSessionPolling,
} from "./client";
import { loadModels } from "./models";
import { loadTimeline } from "./timeline";

let detailRequestGeneration = 0;
let listLoadingGeneration: number | null = null;

/**
 * Cheap identity for a session status payload. Polling only pays for the heavy
 * `include_diff: true` + timeline refresh when this signature moved.
 */
export function sessionDetailSignature(
  detail:
    | Pick<
        SessionStatusData,
        | "updated_at"
        | "status"
        | "pending_permissions"
        | "active_background_jobs"
        | "live_phase"
        | "latest_milestone"
        | "todos"
        | "queued_inbox_count"
        | "pending_forms_count"
      >
    | null
    | undefined,
): string | null {
  if (!detail) return null;
  const perms = (detail.pending_permissions ?? []).map((p) => p.id).join(",");
  const jobs = (detail.active_background_jobs ?? [])
    .map((j) => `${j.id}:${j.status}:${j.current_activity ?? ""}`)
    .join(",");
  const todos = (detail.todos ?? []).map((t) => `${t.status}:${t.content}`).join(",");
  return [
    detail.status,
    detail.updated_at,
    perms,
    jobs,
    detail.live_phase ?? "",
    detail.latest_milestone ?? "",
    todos,
    String(detail.queued_inbox_count ?? 0),
    String(detail.pending_forms_count ?? 0),
  ].join("\u0000");
}

export function hasSessionDetailChanged(
  previous:
    | Pick<
        SessionStatusData,
        | "updated_at"
        | "status"
        | "pending_permissions"
        | "active_background_jobs"
        | "live_phase"
        | "latest_milestone"
        | "todos"
        | "queued_inbox_count"
        | "pending_forms_count"
      >
    | null
    | undefined,
  next:
    | Pick<
        SessionStatusData,
        | "updated_at"
        | "status"
        | "pending_permissions"
        | "active_background_jobs"
        | "live_phase"
        | "latest_milestone"
        | "todos"
        | "queued_inbox_count"
        | "pending_forms_count"
      >
    | null
    | undefined,
): boolean {
  return sessionDetailSignature(previous) !== sessionDetailSignature(next);
}

function isViewingSession(sessionId: string): boolean {
  return state.route === "chat" && state.selectedSessionId === sessionId;
}

async function reopenSessionIfViewing(sessionId: string): Promise<void> {
  if (!isViewingSession(sessionId)) return;
  await openSessionDetail(sessionId);
}

export async function refreshSessions(silent = false, append = false): Promise<void> {
  if (append && (!state.nextCursor || state.loadingMore)) return;
  const requestGeneration = beginListRequestGeneration();
  if (append) {
    state.loadingMore = true;
    // An append/silent refresh supersedes an older foreground request and must
    // eventually release its loading flag if that older request is discarded.
    if (listLoadingGeneration !== null) listLoadingGeneration = requestGeneration;
    requestRender();
  } else {
    state.loadingMore = false;
    if (!silent) {
      state.loading = true;
      listLoadingGeneration = requestGeneration;
      state.error = null;
      requestRender();
    } else if (listLoadingGeneration !== null) {
      listLoadingGeneration = requestGeneration;
    }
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
    if (!isListRequestCurrent(requestGeneration)) return;
    const err = extractError(res);
    if (err) {
      state.daemonConnected = false;
      if (!silent) state.error = err;
    } else if (res.structuredContent) {
      state.daemonConnected = true;
      applySessionsPayload(res.structuredContent as unknown as SessionsData, append);
    }
  } catch (error) {
    if (!isListRequestCurrent(requestGeneration)) return;
    state.daemonConnected = false;
    if (!silent) {
      state.error = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (isListRequestCurrent(requestGeneration)) {
      if (append) state.loadingMore = false;
      else if (!silent) state.loading = false;
      if (listLoadingGeneration === requestGeneration) {
        state.loading = false;
        listLoadingGeneration = null;
      }
      maybeStartSessionsListPolling();
      requestRender();
    }
  }
}

export function loadMoreSessions(): Promise<void> {
  return refreshSessions(false, true);
}

export async function openSessionDetail(sessionId: string): Promise<void> {
  const requestGeneration = ++detailRequestGeneration;
  stopSessionPolling();
  if (state.selectedSessionId !== sessionId) {
    state.exportedTranscript = null;
    state.timeline = null;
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
    if (
      requestGeneration !== detailRequestGeneration ||
      state.route !== "chat" ||
      state.selectedSessionId !== sessionId
    ) {
      return;
    }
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
    if (requestGeneration !== detailRequestGeneration) return;
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    if (requestGeneration === detailRequestGeneration) {
      // Never clear a loading flag owned by a newer navigation/view.
      if (state.route === "chat" && state.selectedSessionId === sessionId) {
        state.loading = false;
      }
      requestRender();
    }
  }
}

export type PromptDelivery = "steer" | "queue";

export async function handleSendPrompt(delivery?: PromptDelivery): Promise<void> {
  const targetSessionId = state.selectedSessionId;
  if (!targetSessionId) return;
  const promptText = getPromptDraft(targetSessionId).trim();
  if (!promptText || isSendingPrompt(targetSessionId)) return;

  const previousAssistantCount =
    state.timeline?.session_id === targetSessionId
      ? state.timeline.items.filter((m) => m.kind === "assistant").length
      : (state.sessionDetail?.recent_messages.filter((m) => m.role === "assistant").length ?? 0);
  setSendingPrompt(targetSessionId, true);
  state.error = null;
  state.notice = null;
  const optimistic = addOptimisticPrompt(targetSessionId, promptText, "sending");
  setPromptDraft(targetSessionId, "");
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
    if (delivery) args["delivery"] = delivery;

    const res = await app.callServerTool({ name: "opencode_prompt", arguments: args });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
      removeOptimisticPrompt(targetSessionId, optimistic.clientId);
      setPromptDraft(targetSessionId, promptText);
    } else {
      if (isViewingSession(targetSessionId)) {
        await openSessionDetail(targetSessionId);
      }
      if (isViewingSession(targetSessionId)) {
        startSessionPolling(targetSessionId, {
          previousAssistantCount,
          waitForAutoTitle:
            state.sessionDetail?.title === "(untitled)" ||
            state.sessionDetail?.title === "(auto-titled)",
        });
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
    removeOptimisticPrompt(targetSessionId, optimistic.clientId);
    setPromptDraft(targetSessionId, promptText);
  } finally {
    setSendingPrompt(targetSessionId, false);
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
          setPromptDraft(forkedId, prefillText);
        }
        await refreshSessions();
        const stillRelevant =
          state.route === "list" ||
          (state.route === "chat" && state.selectedSessionId === sessionId);
        if (stillRelevant) {
          await openSessionDetail(forkedId);
        }
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
}

/**
 * F7 "Retry with model": forks the session at its current head, switches the
 * panel to the forked session and enqueues the same prompt with a model
 * override — never mutating the original session's transcript.
 */
export async function handleRetryWithModel(
  sessionId: string,
  promptText: string,
  model: string,
): Promise<void> {
  const text = promptText.trim();
  const chosenModel = model.trim();
  if (!text || !chosenModel) return;
  state.error = null;
  state.notice = `Forking ${sessionId} to retry with ${chosenModel}…`;
  requestRender();

  let forkedId: string | null = null;
  try {
    const forkRes = await app.callServerTool({
      name: "opencode_fork_session",
      arguments: { session_id: sessionId },
    });
    const forkErr = extractError(forkRes);
    if (forkErr) {
      state.error = forkErr;
      state.notice = null;
      return;
    }
    const forkPayload = forkRes.structuredContent as Record<string, unknown> | undefined;
    forkedId = typeof forkPayload?.["session_id"] === "string" ? forkPayload["session_id"] : null;
    if (!forkedId) {
      state.error = "Fork succeeded but no session_id was returned.";
      state.notice = null;
      return;
    }

    await refreshSessions(true);
    const stillRelevant =
      state.route === "list" || (state.route === "chat" && state.selectedSessionId === sessionId);
    if (stillRelevant) {
      await openSessionDetail(forkedId);
    }

    const previousAssistantCount =
      state.timeline?.session_id === forkedId
        ? state.timeline.items.filter((m) => m.kind === "assistant").length
        : 0;
    const optimistic = addOptimisticPrompt(forkedId, text, "sending");
    setSendingPrompt(forkedId, true);
    state.notice = `Retrying with ${chosenModel}…`;
    requestRender();

    const promptRes = await app.callServerTool({
      name: "opencode_prompt",
      arguments: {
        session_id: forkedId,
        prompt: text,
        model: chosenModel,
        wait: false,
      },
    });
    const promptErr = extractError(promptRes);
    if (promptErr) {
      removeOptimisticPrompt(forkedId, optimistic.clientId);
      state.error = promptErr;
      state.notice = null;
      return;
    }

    state.notice = `Retrying in forked session ${forkedId} with ${chosenModel}.`;
    if (isViewingSession(forkedId)) {
      await openSessionDetail(forkedId);
      if (isViewingSession(forkedId)) {
        startSessionPolling(forkedId, { previousAssistantCount });
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    if (forkedId) setSendingPrompt(forkedId, false);
    requestRender();
  }
}

export async function handleAbortSession(sessionId: string): Promise<void> {
  if (isAbortInFlight(sessionId)) return;
  setAbortInFlight(sessionId, true);
  state.error = null;
  requestRender();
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
      clearOptimisticPrompts(sessionId);
      await reopenSessionIfViewing(sessionId);
      if (state.route === "list") void refreshSessions(true);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    setAbortInFlight(sessionId, false);
    requestRender();
  }
}

export async function handleReplyPermission(
  sessionId: string,
  requestId: string,
  decision: "once" | "reject",
): Promise<void> {
  if (isPermissionReplyInFlight(sessionId, requestId)) return;
  setPermissionReplyInFlight(sessionId, requestId, true);
  state.error = null;
  requestRender();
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
      await reopenSessionIfViewing(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    setPermissionReplyInFlight(sessionId, requestId, false);
    requestRender();
  }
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
      await Promise.all([reopenSessionIfViewing(sessionId), refreshSessions(true)]);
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
      if (isViewingSession(sessionId)) {
        await Promise.all([reopenSessionIfViewing(sessionId), refreshSessions(true)]);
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
      clearOptimisticPrompts(sessionId);
      if (state.selectedSessionId === sessionId) {
        stopSessionPolling();
        state.selectedSessionId = null;
        state.sessionDetail = null;
        state.timeline = null;
        state.exportedTranscript = null;
        if (state.route === "chat") state.route = "list";
      }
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

export async function handleRevertSession(sessionId: string, messageId: string): Promise<boolean> {
  state.error = null;
  state.loading = true;
  requestRender();
  let ok = false;
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "revert", session_id: sessionId, message_id: messageId, files: true },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
    } else {
      ok = true;
      const payload = res.structuredContent as { reverted_files?: number } | undefined;
      setConfirmRevertMessageId(sessionId, null);
      state.notice = `Reverted ${payload?.reverted_files ?? 0} file(s) to ${messageId}.`;
      await reopenSessionIfViewing(sessionId);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
  } finally {
    state.loading = false;
    requestRender();
  }
  return ok;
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
      await reopenSessionIfViewing(sessionId);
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

    state.route = "chat";
    state.selectedSessionId = createdId;
    state.sessionDetail = null;
    state.timeline = null;

    let enqueueFailed = false;
    if (sendInitialPrompt) {
      const optimistic = addOptimisticPrompt(createdId, initialPrompt, "sending");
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
        enqueueFailed = true;
        removeOptimisticPrompt(createdId, optimistic.clientId);
        // Preserve the enqueue error: openSessionDetail would clear it.
        state.error = promptErr;
        state.notice = null;
      }
    } else {
      requestRender();
    }

    await refreshSessions(true);
    if (enqueueFailed) {
      requestRender();
      return;
    }

    if (state.route === "chat" && state.selectedSessionId === createdId) {
      await openSessionDetail(createdId);
      if (sendInitialPrompt) {
        startSessionPolling(createdId, {
          previousAssistantCount: 0,
          waitForAutoTitle: explicitTitle.length === 0,
        });
      }
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    state.loading = false;
    requestRender();
  }
}

/* ------------------------------------------------------------------------- *
 * App-only `opencode_manage_session` helpers (F5 slash commands + @mentions).
 * These actions are UI-facing: they intentionally swallow discovery errors so
 * autocomplete never hijacks the panel banner mid-typing.
 * ------------------------------------------------------------------------- */

export interface WorkspaceSuggestion {
  name: string;
  description?: string;
}

const SUGGESTION_LIST_KEYS: Record<string, readonly string[]> = {
  commands: ["commands", "items", "results"],
  skills: ["skills", "items", "results"],
};

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toWorkspaceSuggestion(value: unknown): WorkspaceSuggestion | null {
  const direct = trimmedString(value);
  if (direct) return { name: direct };
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const name = trimmedString(record["name"]) ?? trimmedString(record["id"]);
  if (!name) return null;
  const description = trimmedString(record["description"]);
  return description ? { name, description } : { name };
}

function extractSuggestionList(payload: unknown, key: string): WorkspaceSuggestion[] {
  const keys = SUGGESTION_LIST_KEYS[key] ?? [key, "items"];
  let raw: unknown = payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    const match = keys.map((candidate) => record[candidate]).find((value) => Array.isArray(value));
    raw = match ?? [];
  }
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceSuggestion[] = [];
  for (const entry of raw) {
    const suggestion = toWorkspaceSuggestion(entry);
    if (suggestion) out.push(suggestion);
  }
  return out;
}

function extractFileList(payload: unknown): string[] {
  let raw: unknown = payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    for (const key of ["files", "matches", "items", "results"]) {
      const candidate = record[key];
      if (Array.isArray(candidate)) {
        raw = candidate;
        break;
      }
    }
    if (raw === payload) raw = [];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    const direct = trimmedString(entry);
    if (direct) {
      out.push(direct);
      continue;
    }
    if (entry && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      const path = trimmedString(record["path"]) ?? trimmedString(record["file"]);
      if (path) out.push(path);
    }
  }
  return out;
}

/** Lists workspace slash commands (`opencode_manage_session.list_commands`). */
export async function fetchWorkspaceCommands(cwd: string): Promise<WorkspaceCommandItem[]> {
  const root = cwd.trim();
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "list_commands", ...(root ? { cwd: root } : {}) },
    });
    if (extractError(res)) return [];
    return extractSuggestionList(res.structuredContent, "commands");
  } catch {
    return [];
  }
}

/** Lists workspace skills (`opencode_manage_session.list_skills`). */
export async function fetchWorkspaceSkills(cwd: string): Promise<WorkspaceSkillItem[]> {
  const root = cwd.trim();
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "list_skills", ...(root ? { cwd: root } : {}) },
    });
    if (extractError(res)) return [];
    return extractSuggestionList(res.structuredContent, "skills");
  } catch {
    return [];
  }
}

/** Finds workspace files for `@file` mentions (`opencode_manage_session.find_files`). */
export async function findWorkspaceFiles(cwd: string, query: string): Promise<string[]> {
  const root = cwd.trim();
  if (!root) return [];
  const term = query.trim();
  try {
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "find_files", cwd: root, ...(term ? { query: term } : {}) },
    });
    if (extractError(res)) return [];
    return extractFileList(res.structuredContent);
  } catch {
    return [];
  }
}

/**
 * Executes an OpenCode slash command inside the session
 * (`opencode_manage_session.run_command`). The command name is normalized
 * without its leading slash; free-form arguments are forwarded as `arguments`.
 */
export async function runSessionSlashCommand(
  sessionId: string,
  command: string,
  args?: string,
): Promise<boolean> {
  const name = command.trim().replace(/^\/+/, "");
  if (!sessionId || !name) return false;
  const trimmedArgs = args?.trim() ?? "";
  const label = trimmedArgs ? `/${name} ${trimmedArgs}` : `/${name}`;
  state.error = null;
  state.notice = `Running ${label}…`;
  requestRender();
  let ok = false;
  try {
    const previousAssistantCount =
      state.timeline?.session_id === sessionId
        ? state.timeline.items.filter((m) => m.kind === "assistant").length
        : state.sessionDetail?.session_id === sessionId
          ? state.sessionDetail.recent_messages.filter((m) => m.role === "assistant").length
          : 0;
    const res = await app.callServerTool({
      name: "opencode_manage_session",
      arguments: {
        action: "run_command",
        session_id: sessionId,
        command: name,
        ...(trimmedArgs ? { arguments: trimmedArgs } : {}),
      },
    });
    const err = extractError(res);
    if (err) {
      state.error = err;
      state.notice = null;
      return false;
    }
    ok = true;
    state.notice = `Ran ${label}.`;
    if (isViewingSession(sessionId)) {
      await openSessionDetail(sessionId);
      if (isViewingSession(sessionId)) {
        startSessionPolling(sessionId, { previousAssistantCount });
      }
    } else {
      await refreshSessions(true);
    }
  } catch (error) {
    state.error = error instanceof Error ? error.message : String(error);
    state.notice = null;
  } finally {
    requestRender();
  }
  return ok;
}

/** Best-effort `mark_viewed` so unread badges clear without surfacing errors. */
export async function markSessionViewed(sessionId: string): Promise<void> {
  if (!sessionId) return;
  try {
    await app.callServerTool({
      name: "opencode_manage_session",
      arguments: { action: "mark_viewed", session_id: sessionId },
    });
  } catch {
    // Best effort: severity is stale metadata, not a user-facing failure.
  }
}
