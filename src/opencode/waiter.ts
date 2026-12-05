import type { OpenCodeClient, SessionMessageAssistant } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, redactSecrets } from "../config.js";
import {
  deriveSessionState,
  extractAssistantContent,
  formatCompactDiff,
  truncateText,
} from "../formatters.js";
import type { Logger } from "../logger.js";
import { formatModelRef, inferSessionPermissionMode } from "../security.js";
import { listActiveBackgroundJobs } from "./jobs.js";
import type { MilestoneSnapshot } from "./milestones.js";
import { superviseSession } from "./supervisor.js";
import type { PromptProgressHooks, PromptSessionResult } from "./types.js";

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
  /** Optional Tier-1 milestone stream (zero LLM cost). */
  readonly onMilestone?: ((milestone: MilestoneSnapshot) => void | Promise<void>) | undefined;
}

async function countQueuedInboxItems(client: OpenCodeClient, sessionID: string): Promise<number> {
  const inbox = client.session.inbox as unknown as
    { list?: (input: { sessionID: string }) => Promise<readonly unknown[]> } | undefined;
  if (!inbox?.list) return 0;
  const items = await inbox.list({ sessionID }).catch(() => []);
  return items.length;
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
  const loop = await superviseSession({
    client,
    sessionID,
    waitMs: timeoutMs,
    effectiveMode,
    hooks,
    deps,
    ...(deps.onMilestone !== undefined ? { onMilestone: deps.onMilestone } : {}),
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
        ? ` (${activeJobs.length} active background job${activeJobs.length === 1 ? "" : "s"}: ${activeJobs.map((job) => `[${job.kind}] ${job.label}${job.current_activity ? ` — ${job.current_activity}` : ""}`).join("; ")})`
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
    (message): message is SessionMessageAssistant =>
      message.type === "assistant" && message.time.created >= loop.promptEnqueuedAt,
  );

  const aggregatedTools = new Set<string>();
  for (const message of [...turnAssistantsDesc].reverse()) {
    for (const toolName of extractAssistantContent(message, secrets).toolsUsed) {
      aggregatedTools.add(toolName);
    }
  }

  const finalAssistant =
    turnAssistantsDesc.find(
      (message) =>
        message.error === undefined &&
        message.time.completed !== undefined &&
        extractAssistantContent(message, secrets).text.length > 0,
    ) ??
    turnAssistantsDesc[0] ??
    messagesRes.data.find((message): message is SessionMessageAssistant => {
      return message.type === "assistant";
    });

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
    // new secret was registered after the supervisor captured the message.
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
    const snapshot = await client.message
      .list({ sessionID, limit: 6, order: "desc" })
      .catch(() => ({ data: [] }));
    const lastAssistant = snapshot.data.find(
      (message): message is SessionMessageAssistant => message.type === "assistant",
    );
    initialLastAssistantId = lastAssistant?.id;
  }

  const resolvedMode = inferSessionPermissionMode(initialInfo.permissions, effectiveMode);
  const initialChildIds = initialJobs
    .map((job) => job.child_session_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);

  await superviseSession({
    client,
    sessionID,
    waitMs,
    effectiveMode: resolvedMode,
    hooks,
    deps,
    ...(deps.onMilestone !== undefined ? { onMilestone: deps.onMilestone } : {}),
    initialState: {
      sawBackgroundJobs: initialJobs.length > 0,
      ...(initialLastAssistantId !== undefined ? { lastAssistantId: initialLastAssistantId } : {}),
      ...(initialChildIds.length > 0 ? { childIds: initialChildIds } : {}),
      activeJobs: initialJobs,
    },
  });
}
