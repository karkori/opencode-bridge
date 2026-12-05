import type { OpenCodeClient, SessionMessageAssistant } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, redactSecrets } from "../config.js";
import {
  type ActiveBackgroundJob,
  type DeniedPermissionRecord,
  deriveSessionState,
  extractAssistantContent,
  formatCompactDiff,
  truncateText,
} from "../formatters.js";
import type { Logger } from "../logger.js";
import {
  evaluateRuntimePermission,
  formatModelRef,
  inferSessionPermissionMode,
} from "../security.js";
import { delay, listActiveBackgroundJobs } from "./jobs.js";
import type { PromptExecutionStatus, PromptProgressHooks, PromptSessionResult } from "./types.js";

const SSE_CONNECT_GRACE_MS = 1_500;

export function formatSafeError(error: unknown, secrets: readonly (string | undefined)[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw, secrets);
}

export interface WaiterDeps {
  readonly config: Pick<BridgeConfig, "maxDiffChars" | "maxMessageChars">;
  readonly logger: Logger;
  readonly getSecrets: () => readonly (string | undefined)[];
  readonly pollIntervalMs: number;
  readonly bgHandoffGraceMs: number;
}

interface WaitLoopOptions {
  readonly client: OpenCodeClient;
  readonly sessionID: string;
  readonly waitMs: number;
  readonly effectiveMode: PermissionMode;
  readonly hooks: PromptProgressHooks;
  readonly deps: WaiterDeps;
  readonly initialSawBackgroundJobs?: boolean;
  readonly initialLastAssistantId?: string;
  readonly initialBgClearedAt?: number;
  readonly initialChildIds?: readonly string[];
  readonly onEnqueued?: (
    signal: AbortSignal,
    resolveConnected: () => void,
  ) => Promise<{ readonly promptEnqueuedAt: number } | { readonly cancelledBeforeSend: true }>;
}

interface WaitLoopOutcome {
  readonly settled: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly outcome: PromptExecutionStatus;
  readonly executionError?: string;
  readonly promptEnqueuedAt: number;
  readonly deniedPermissions: DeniedPermissionRecord[];
  readonly latestActiveJobs: ActiveBackgroundJob[];
}

function createPermissionHandler(
  client: OpenCodeClient,
  effectiveMode: PermissionMode,
  deps: WaiterDeps,
  deniedPermissions: DeniedPermissionRecord[],
) {
  const handledIds = new Set<string>();
  const deniedIds = new Set<string>();
  return async (
    targetSessionID: string,
    req: {
      readonly id: string;
      readonly action: string;
      readonly resources: readonly string[];
    },
  ): Promise<void> => {
    if (handledIds.has(req.id)) return;
    handledIds.add(req.id);

    const verdict = evaluateRuntimePermission(req, effectiveMode);
    deps.logger.info("Resolving headless OpenCode permission request", {
      session_id: targetSessionID,
      action: req.action,
      decision: verdict.decision,
    });
    if (verdict.decision === "reject" && !deniedIds.has(req.id)) {
      deniedIds.add(req.id);
      deniedPermissions.push({
        action: req.action,
        resources: [...req.resources],
        reason: verdict.reason,
      });
    }
    await client.permission
      .reply({
        sessionID: targetSessionID,
        requestID: req.id,
        decision: verdict.decision,
        message: verdict.reason,
      })
      .catch((err: unknown) => {
        // Allow the next polling tick to retry instead of hanging the headless
        // run until timeout when the daemon briefly drops the reply request.
        handledIds.delete(req.id);
        deps.logger.warn("Failed to reply to OpenCode permission request", {
          session_id: targetSessionID,
          request_id: req.id,
          error: formatSafeError(err, deps.getSecrets()),
        });
      });
  };
}

async function countQueuedInboxItems(client: OpenCodeClient, sessionID: string): Promise<number> {
  const inbox = client.session.inbox;
  if (!inbox?.list) return 0;
  const items = await inbox.list({ sessionID }).catch(() => []);
  return items.length;
}

async function cancelPendingForms(
  client: OpenCodeClient,
  sessionID: string,
  deps: WaiterDeps,
): Promise<void> {
  const formApi = client.session.form;
  if (!formApi?.list) return;
  const pendingForms = await formApi.list({ sessionID }).catch(() => []);
  for (const form of pendingForms) {
    deps.logger.info("Cancelling interactive OpenCode form in headless mode", {
      session_id: form.sessionID,
      form_id: form.id,
    });
    const cancel = formApi.cancel;
    if (cancel) {
      await cancel({ sessionID: form.sessionID, formID: form.id }).catch(() => undefined);
    }
  }
}

function createBackgroundTracker(
  client: OpenCodeClient,
  sessionID: string,
  initial: {
    sawBackgroundJobs: boolean;
    lastAssistantId: string | undefined;
    bgClearedAt: number | undefined;
    childIds?: readonly string[];
  },
) {
  let sawBackgroundJobs = initial.sawBackgroundJobs;
  let lastAssistantIdAtBgStart = initial.lastAssistantId;
  let backgroundJobsClearedAt = initial.bgClearedAt;
  let latestActiveJobs: ActiveBackgroundJob[] = [];
  const knownChildSessionIds = new Set<string>(initial.childIds ?? []);

  return {
    async record(jobs: ActiveBackgroundJob[]): Promise<void> {
      latestActiveJobs = jobs;
      for (const job of jobs) {
        if (job.child_session_id) {
          knownChildSessionIds.add(job.child_session_id);
        }
      }
      if (jobs.length > 0) {
        if (!sawBackgroundJobs) {
          const snap = await client.message
            .list({ sessionID, limit: 6, order: "desc" })
            .catch(() => ({ data: [] }));
          const lastAsst = snap.data.find(
            (m): m is SessionMessageAssistant => m.type === "assistant",
          );
          lastAssistantIdAtBgStart = lastAsst?.id;
        }
        sawBackgroundJobs = true;
        backgroundJobsClearedAt = undefined;
      } else if (sawBackgroundJobs && backgroundJobsClearedAt === undefined) {
        backgroundJobsClearedAt = Date.now();
      }
    },
    isTrackedSession(id: string): boolean {
      return id === sessionID || knownChildSessionIds.has(id);
    },
    getChildSessionIds(): string[] {
      return [...knownChildSessionIds];
    },
    isWithinGraceWindow(graceMs: number): boolean {
      return (
        sawBackgroundJobs &&
        backgroundJobsClearedAt !== undefined &&
        Date.now() - backgroundJobsClearedAt < graceMs
      );
    },
    isInHandoffGrace(
      newestAssistant: SessionMessageAssistant | undefined,
      graceMs: number,
    ): boolean {
      return (
        sawBackgroundJobs &&
        newestAssistant !== undefined &&
        newestAssistant.id === lastAssistantIdAtBgStart &&
        backgroundJobsClearedAt !== undefined &&
        Date.now() - backgroundJobsClearedAt < graceMs
      );
    },
    getLatestJobs(): ActiveBackgroundJob[] {
      return latestActiveJobs;
    },
  };
}

async function runUnifiedWaitLoop(options: WaitLoopOptions): Promise<WaitLoopOutcome> {
  const { client, sessionID, waitMs, effectiveMode, hooks, deps } = options;
  const waitController = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let settled = false;
  let outcome: PromptExecutionStatus = "completed";
  let executionError: string | undefined;
  const deniedPermissions: DeniedPermissionRecord[] = [];
  const resolvePermission = createPermissionHandler(client, effectiveMode, deps, deniedPermissions);
  const bgTracker = createBackgroundTracker(client, sessionID, {
    sawBackgroundJobs: options.initialSawBackgroundJobs ?? false,
    lastAssistantId: options.initialLastAssistantId,
    bgClearedAt: options.initialBgClearedAt,
    ...(options.initialChildIds ? { childIds: options.initialChildIds } : {}),
  });

  const onExternalAbort = (): void => {
    cancelled = true;
    waitController.abort();
  };
  if (hooks.signal) {
    if (hooks.signal.aborted) {
      cancelled = true;
      waitController.abort();
    } else {
      hooks.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    waitController.abort();
  }, waitMs);

  let promptEnqueuedAt = Date.now();
  let sawRunningOrEnqueued = options.onEnqueued === undefined;

  const stream = client.event.subscribe({
    types: [
      "session.idle",
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
      "permission.asked",
      "form.created",
    ],
    signal: waitController.signal,
  });

  let resolveConnected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    resolveConnected = resolve;
  });
  const connectGraceHandle = setTimeout(resolveConnected, SSE_CONNECT_GRACE_MS);

  const eventLoopPromise = (async (): Promise<void> => {
    try {
      for await (const event of stream) {
        if (event.type === "server.connected") {
          resolveConnected();
          continue;
        }
        if (event.type === "permission.asked") {
          if (bgTracker.isTrackedSession(event.data.sessionID)) {
            await resolvePermission(event.data.sessionID, event.data);
          }
          continue;
        }
        if (event.type === "form.created") {
          if (bgTracker.isTrackedSession(event.data.form.sessionID)) {
            deps.logger.info("Cancelling interactive OpenCode form in headless mode", {
              session_id: event.data.form.sessionID,
              form_id: event.data.form.id,
            });
            await client.session.form
              .cancel({ sessionID: event.data.form.sessionID, formID: event.data.form.id })
              .catch(() => undefined);
          }
          continue;
        }
        if (event.data.sessionID !== sessionID || !sawRunningOrEnqueued) continue;

        if (event.type === "session.execution.succeeded" || event.type === "session.idle") {
          const activeJobs = await listActiveBackgroundJobs(client, sessionID, deps.getSecrets());
          await bgTracker.record(activeJobs);
          if (activeJobs.length > 0 || bgTracker.isWithinGraceWindow(deps.bgHandoffGraceMs)) {
            deps.logger.info(
              "OpenCode session went idle while background jobs or handoff grace window active; continuing to wait",
              { session_id: sessionID, active_jobs: activeJobs.length },
            );
            continue;
          }
          if ((await countQueuedInboxItems(client, sessionID)) > 0) {
            deps.logger.info(
              "OpenCode session went idle with queued inbox items; continuing to wait",
              { session_id: sessionID },
            );
            continue;
          }
          outcome = "completed";
          settled = true;
          waitController.abort();
          break;
        }
        if (event.type === "session.execution.failed") {
          outcome = "failed";
          executionError = redactSecrets(event.data.error.message, deps.getSecrets());
          settled = true;
          waitController.abort();
          break;
        }
        if (event.type === "session.execution.interrupted") {
          outcome = "interrupted";
          settled = true;
          waitController.abort();
          break;
        }
      }
    } catch (error) {
      if (!waitController.signal.aborted) {
        deps.logger.warn("OpenCode SSE stream ended unexpectedly; falling back to polling", {
          session_id: sessionID,
          error: formatSafeError(error, deps.getSecrets()),
        });
      }
    }
  })();

  let pollLoopPromise: Promise<void> | undefined;
  try {
    if (options.onEnqueued) {
      await connectedPromise;
      clearTimeout(connectGraceHandle);
      if (cancelled) {
        return {
          settled: false,
          timedOut: false,
          cancelled: true,
          outcome: "cancelled",
          promptEnqueuedAt,
          deniedPermissions,
          latestActiveJobs: [],
        };
      }
      const enq = await options.onEnqueued(waitController.signal, resolveConnected);
      if ("cancelledBeforeSend" in enq) {
        return {
          settled: false,
          timedOut: false,
          cancelled: true,
          outcome: "cancelled",
          promptEnqueuedAt,
          deniedPermissions,
          latestActiveJobs: [],
        };
      }
      promptEnqueuedAt = enq.promptEnqueuedAt;
      sawRunningOrEnqueued = true;
    } else {
      clearTimeout(connectGraceHandle);
    }

    let tick = 0;
    const startedAt = Date.now();
    const requireTurnAssistant = options.onEnqueued !== undefined;

    pollLoopPromise = (async (): Promise<void> => {
      while (!waitController.signal.aborted && !settled) {
        await delay(deps.pollIntervalMs, waitController.signal);
        if (waitController.signal.aborted || settled) break;
        tick++;

        try {
          const trackedSessions = [sessionID, ...bgTracker.getChildSessionIds()];
          await Promise.all(
            trackedSessions.map(async (targetSid) => {
              const pendingPerms = await client.permission
                .list({ sessionID: targetSid })
                .catch(() => []);
              for (const req of pendingPerms) {
                await resolvePermission(targetSid, req);
              }
              // Forms created while SSE was down must not block headless runs.
              await cancelPendingForms(client, targetSid, deps);
            }),
          );

          const activeMap = await client.session.active();
          const isStillActive = Object.prototype.hasOwnProperty.call(activeMap, sessionID);
          const activeJobs = await listActiveBackgroundJobs(
            client,
            sessionID,
            deps.getSecrets(),
            activeMap,
          );
          await bgTracker.record(activeJobs);

          if (hooks.onProgress) {
            const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
            const bgHint =
              activeJobs.length > 0
                ? ` (${activeJobs.length} background job${activeJobs.length === 1 ? "" : "s"}: ${activeJobs[0]?.label ?? "running"})`
                : "";
            const prefix = requireTurnAssistant
              ? `OpenCode session ${sessionID} still running`
              : `Waiting for OpenCode session ${sessionID}`;
            await hooks.onProgress(tick, `${prefix}${bgHint} (${elapsedSec}s elapsed)…`);
          }

          if (!isStillActive && activeJobs.length === 0) {
            const [sessionSnap, recent] = await Promise.all([
              client.session.get({ sessionID }),
              client.message.list({ sessionID, limit: 10, order: "desc" }),
            ]);
            if (deriveSessionState(sessionSnap, false, false) === "running") {
              continue;
            }
            if ((await countQueuedInboxItems(client, sessionID)) > 0) {
              continue;
            }
            const newestAssistant = recent.data.find(
              (m): m is SessionMessageAssistant =>
                m.type === "assistant" &&
                (!requireTurnAssistant || m.time.created >= promptEnqueuedAt),
            );
            if (bgTracker.isInHandoffGrace(newestAssistant, deps.bgHandoffGraceMs)) {
              continue;
            }
            if (!requireTurnAssistant && newestAssistant === undefined) {
              settled = true;
              waitController.abort();
              break;
            }
            if (
              newestAssistant !== undefined &&
              newestAssistant.time.completed !== undefined &&
              newestAssistant.finish !== "tool-calls" &&
              newestAssistant.retry === undefined
            ) {
              if (newestAssistant.error !== undefined) {
                if (requireTurnAssistant && sessionSnap.outcome !== "failed") {
                  continue;
                }
                outcome = "failed";
                executionError = redactSecrets(newestAssistant.error.message, deps.getSecrets());
              } else {
                outcome = "completed";
              }
              settled = true;
              waitController.abort();
              break;
            }
          }
        } catch (error) {
          deps.logger.debug("Polling heartbeat check encountered transient error", {
            session_id: sessionID,
            error: formatSafeError(error, deps.getSecrets()),
          });
        }
      }
    })();

    await Promise.allSettled([eventLoopPromise, pollLoopPromise]);

    return {
      settled,
      timedOut,
      cancelled,
      outcome,
      ...(executionError !== undefined ? { executionError } : {}),
      promptEnqueuedAt,
      deniedPermissions,
      latestActiveJobs: bgTracker.getLatestJobs(),
    };
  } finally {
    clearTimeout(timeoutHandle);
    clearTimeout(connectGraceHandle);
    hooks.signal?.removeEventListener("abort", onExternalAbort);
    if (!waitController.signal.aborted) {
      waitController.abort();
    }
    await Promise.allSettled(
      pollLoopPromise === undefined ? [eventLoopPromise] : [eventLoopPromise, pollLoopPromise],
    );
  }
}

export async function enqueueAndWaitForPrompt(
  client: OpenCodeClient,
  options: {
    readonly sessionID: string;
    readonly promptText: string;
    readonly timeoutMs: number;
    readonly includeDiff: boolean;
    readonly effectiveMode: PermissionMode;
    readonly hooks: PromptProgressHooks;
  },
  deps: WaiterDeps,
): Promise<PromptSessionResult> {
  const { sessionID, promptText, timeoutMs, includeDiff, effectiveMode, hooks } = options;

  let promptSent = false;
  const loop = await runUnifiedWaitLoop({
    client,
    sessionID,
    waitMs: timeoutMs,
    effectiveMode,
    hooks,
    deps,
    onEnqueued: async () => {
      const inboxItem = await client.session.prompt({ sessionID, text: promptText });
      promptSent = true;
      return { promptEnqueuedAt: inboxItem.time.created };
    },
  });

  if (loop.cancelled && !loop.settled) {
    return {
      session_id: sessionID,
      status: "cancelled",
      ...(loop.deniedPermissions.length > 0 ? { denied_permissions: loop.deniedPermissions } : {}),
      note: promptSent
        ? "MCP client cancelled waiting. The OpenCode session may still be running; use opencode_session_status or opencode_abort."
        : "Request cancelled before prompt was sent.",
    };
  }

  if (loop.timedOut && !loop.settled) {
    const [currentSession, activeJobs] = await Promise.all([
      client.session.get({ sessionID }).catch(() => undefined),
      listActiveBackgroundJobs(client, sessionID, deps.getSecrets(), undefined, true).catch(
        () => loop.latestActiveJobs,
      ),
    ]);
    const modelStr = formatModelRef(currentSession?.model);
    const bgDetail =
      activeJobs.length > 0
        ? ` (${activeJobs.length} active background job${activeJobs.length === 1 ? "" : "s"}: ${activeJobs.map((j) => `[${j.kind}] ${j.label}${j.current_activity ? ` — ${j.current_activity}` : ""}`).join("; ")})`
        : "";
    return {
      session_id: sessionID,
      status: "running",
      ...(modelStr !== undefined ? { model: modelStr } : {}),
      ...(currentSession?.agent !== undefined ? { agent: currentSession.agent } : {}),
      ...(loop.deniedPermissions.length > 0 ? { denied_permissions: loop.deniedPermissions } : {}),
      ...(activeJobs.length > 0 ? { active_background_jobs: activeJobs } : {}),
      note: `OpenCode is still processing after ${Math.round(timeoutMs / 1000)}s${bgDetail} and was NOT aborted. Call opencode_session_status with session_id="${sessionID}" and wait_ms (e.g. 240000) to wait silently until completion (returns immediately when done; do not send a duplicate prompt), or call opencode_abort to stop it.`,
    };
  }

  const [sessionInfo, messagesRes, diffRaw] = await Promise.all([
    client.session.get({ sessionID }),
    client.message.list({ sessionID, limit: 30, order: "desc" }),
    includeDiff ? client.session.diff({ sessionID }).catch(() => []) : Promise.resolve(undefined),
  ]);

  const secrets = deps.getSecrets();
  const turnAssistantsDesc = messagesRes.data.filter(
    (m): m is SessionMessageAssistant =>
      m.type === "assistant" && m.time.created >= loop.promptEnqueuedAt,
  );

  const aggregatedTools = new Set<string>();
  for (const msg of [...turnAssistantsDesc].reverse()) {
    for (const toolName of extractAssistantContent(msg, secrets).toolsUsed) {
      aggregatedTools.add(toolName);
    }
  }

  const finalAssistant =
    turnAssistantsDesc.find(
      (m) =>
        m.error === undefined &&
        m.time.completed !== undefined &&
        extractAssistantContent(m, secrets).text.length > 0,
    ) ??
    turnAssistantsDesc[0] ??
    messagesRes.data.find((m): m is SessionMessageAssistant => m.type === "assistant");

  let responseText: string | undefined;
  let responseTruncated: boolean | undefined;
  let outcome = loop.outcome;
  let executionError = loop.executionError;
  const toolsUsed: readonly string[] | undefined =
    aggregatedTools.size > 0 ? [...aggregatedTools] : undefined;

  if (finalAssistant !== undefined) {
    const extracted = extractAssistantContent(finalAssistant, secrets);
    const safeText = redactSecrets(extracted.text, secrets);
    const truncated = truncateText(safeText, deps.config.maxMessageChars);
    responseText = truncated.text;
    responseTruncated = truncated.truncated;
    if (executionError === undefined && finalAssistant.error !== undefined) {
      executionError = redactSecrets(finalAssistant.error.message, secrets);
      outcome = "failed";
    }
  }
  if (executionError !== undefined) {
    // Defensive final pass: never return unredacted provider errors even if a
    // new secret was registered after the waiter captured the message.
    executionError = redactSecrets(executionError, secrets);
  }

  const diffSummary =
    diffRaw !== undefined
      ? formatCompactDiff(diffRaw, deps.config.maxDiffChars, secrets)
      : undefined;
  const modelStr = formatModelRef(finalAssistant?.model ?? sessionInfo.model);
  const agentStr = finalAssistant?.agent ?? sessionInfo.agent;

  return {
    session_id: sessionID,
    status: outcome,
    ...(modelStr !== undefined ? { model: modelStr } : {}),
    ...(agentStr !== undefined ? { agent: agentStr } : {}),
    ...(responseText !== undefined ? { response: responseText } : {}),
    ...(responseTruncated !== undefined ? { response_truncated: responseTruncated } : {}),
    ...(toolsUsed !== undefined ? { tools_used: toolsUsed } : {}),
    ...(executionError !== undefined ? { error: executionError } : {}),
    ...(loop.deniedPermissions.length > 0 ? { denied_permissions: loop.deniedPermissions } : {}),
    ...(diffSummary !== undefined ? { diff: diffSummary } : {}),
  };
}

export async function waitUntilSessionSettles(
  client: OpenCodeClient,
  sessionID: string,
  waitMs: number,
  effectiveMode: PermissionMode,
  hooks: PromptProgressHooks,
  deps: WaiterDeps,
): Promise<void> {
  if (hooks.signal?.aborted) return;

  const [initialInfo, initialActive] = await Promise.all([
    client.session.get({ sessionID }),
    client.session.active(),
  ]);
  const initialJobs = await listActiveBackgroundJobs(
    client,
    sessionID,
    deps.getSecrets(),
    initialActive,
  );
  const initialIsActive = Object.prototype.hasOwnProperty.call(initialActive, sessionID);
  const queuedInboxItems = await countQueuedInboxItems(client, sessionID);
  if (
    queuedInboxItems === 0 &&
    deriveSessionState(initialInfo, initialIsActive, initialJobs.length > 0) !== "running"
  ) {
    return;
  }

  let initialLastAssistantId: string | undefined;
  if (initialJobs.length > 0) {
    const snap = await client.message
      .list({ sessionID, limit: 6, order: "desc" })
      .catch(() => ({ data: [] }));
    const lastAsst = snap.data.find((m): m is SessionMessageAssistant => m.type === "assistant");
    initialLastAssistantId = lastAsst?.id;
  }

  const resolvedMode = inferSessionPermissionMode(initialInfo.permissions, effectiveMode);
  const initialChildIds = initialJobs
    .map((j) => j.child_session_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  await runUnifiedWaitLoop({
    client,
    sessionID,
    waitMs,
    effectiveMode: resolvedMode,
    hooks,
    deps,
    initialSawBackgroundJobs: initialJobs.length > 0,
    ...(initialLastAssistantId !== undefined ? { initialLastAssistantId } : {}),
    ...(initialChildIds.length > 0 ? { initialChildIds } : {}),
  });
}
