import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { OpenCodeClient, SessionMessageAssistant, SessionPromptInput } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, redactSecrets } from "../config.js";
import {
  deriveSessionState,
  extractAssistantContent,
  formatCompactDiff,
  truncateText,
} from "../formatters.js";
import type { Logger } from "../logger.js";
import {
  formatModelRef,
  inferSessionPermissionMode,
  isSensitiveResourcePath,
} from "../security.js";
import { listActiveBackgroundJobs } from "./jobs.js";
import type { MilestoneSnapshot } from "./milestones.js";
import { superviseSession } from "./supervisor.js";
import type { PromptProgressHooks, PromptSessionResult } from "./types.js";

const TOOL_NAME_LIMIT_ERROR_RE = /`?name`?\s+must be at most 64 characters/i;

function buildErrorGuidanceNote(error: string | undefined): string | undefined {
  if (!error) return undefined;
  if (TOOL_NAME_LIMIT_ERROR_RE.test(error)) {
    return (
      "Provider rejected an MCP tool name exceeding 64 characters (e.g. a remote MCP server tool with a long prefix). " +
      "Stop and report this error to the user—do NOT switch models or retry in parallel without explicit user approval."
    );
  }
  return undefined;
}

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
  /** Extra settle wait used by the cost guardrail cascade abort. Defaults to 0. */
  readonly abortSettleMs?: number | undefined;
  /** Optional Tier-1 milestone stream (zero LLM cost). */
  readonly onMilestone?: ((milestone: MilestoneSnapshot) => void | Promise<void>) | undefined;
  /** Optional telemetry hook fired when the supervisor falls back / reconnects SSE. */
  readonly onSseFallback?: (() => void) | undefined;
  /** Optional telemetry hook fired when a supervised wait times out. */
  readonly onTimeout?: (() => void) | undefined;
}

/** Structured prompt attachments forwarded verbatim to `session.prompt`. */
export interface PromptAttachments {
  /** Local paths or `file:` URIs (bounded, deduplicated, policy-validated). */
  readonly files?: readonly string[];
  readonly skills?: readonly string[];
  readonly agents?: readonly string[];
}

export interface EnqueuePromptOptions {
  readonly sessionID: string;
  readonly promptText: string;
  readonly timeoutMs: number;
  readonly includeDiff: boolean;
  readonly effectiveMode: PermissionMode;
  readonly hooks: PromptProgressHooks;
  /** Optional session workspace directory used to resolve relative attachment paths. */
  readonly sessionCwd?: string;
  /** Optional OPENCODE_ALLOWED_ROOTS containment policy for file attachments. */
  readonly allowedRoots?: readonly string[];
  /** Optional cost guardrail forwarded to the supervisor (USD). */
  readonly maxCostUsd?: number;
  /** Optional client-supplied inbox/message id for idempotent prompts. */
  readonly promptId?: string;
  /** Optional delivery mode; omitted keeps the daemon default. */
  readonly delivery?: "steer" | "queue";
  /** Optional structured attachments; omitted keeps the legacy text-only prompt. */
  readonly attachments?: PromptAttachments;
}

const MAX_PROMPT_FILES = 20;
const MAX_PROMPT_SKILLS = 20;
const MAX_PROMPT_AGENTS = 10;
// Require at least 2 scheme characters so Windows drive prefixes (`C:\...`) are never
// misclassified as URI schemes.
const URI_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]+:/i;

type PromptFileInput = NonNullable<SessionPromptInput["files"]>[number];
type PromptSkillInput = NonNullable<SessionPromptInput["skills"]>[number];
type PromptAgentInput = NonNullable<SessionPromptInput["agents"]>[number];

interface PromptAttachmentFields {
  readonly files?: readonly PromptFileInput[];
  readonly skills?: readonly PromptSkillInput[];
  readonly agents?: readonly PromptAgentInput[];
}

function isUriLike(value: string): boolean {
  return URI_SCHEME_PATTERN.test(value);
}

function resolveAttachmentRealPath(absPath: string): string {
  try {
    return realpathSync(absPath);
  } catch {
    // Walk up to deepest existing ancestor so symlinks cannot escape allowedRoots
    // even for files that do not exist yet.
    const tail: string[] = [];
    let cursor = absPath;
    for (;;) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return absPath;
      tail.unshift(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(realpathSync(cursor), ...tail);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isPathWithinRoot(candidate: string, root: string): boolean {
  const norm = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const rel = path.relative(norm(root), norm(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveSafeAttachmentFile(
  raw: string,
  sessionCwd: string | undefined,
  allowedRoots: readonly string[] | undefined,
): { readonly uri: string; readonly name?: string } {
  let localPath: string;
  if (isUriLike(raw)) {
    if (!/^file:/i.test(raw)) {
      throw new Error(
        `Attachment URI scheme is not permitted ("${raw.slice(0, 32)}"): only local file paths and file:// URIs are allowed.`,
      );
    }
    try {
      localPath = fileURLToPath(raw);
    } catch {
      throw new Error(`Invalid file:// attachment URI.`);
    }
  } else {
    localPath =
      sessionCwd !== undefined && sessionCwd.trim().length > 0
        ? path.resolve(sessionCwd, raw)
        : path.resolve(raw);
  }

  const canonical = resolveAttachmentRealPath(localPath);
  if (isSensitiveResourcePath(localPath) || isSensitiveResourcePath(canonical)) {
    throw new Error(`Attachment "${raw}" targets a sensitive file blocked by security policy.`);
  }

  const roots = (allowedRoots ?? []).filter((root) => root.trim().length > 0);
  if (roots.length > 0) {
    const canonicalRoots = roots.map((root) => resolveAttachmentRealPath(path.resolve(root)));
    if (!canonicalRoots.some((root) => isPathWithinRoot(canonical, root))) {
      throw new Error(
        `Attachment "${raw}" resolves outside the configured OPENCODE_ALLOWED_ROOTS.`,
      );
    }
  }

  const uri = pathToFileURL(canonical).href;
  const name = path.basename(canonical);
  return name.length > 0 ? { uri, name } : { uri };
}

/**
 * Converts caller-friendly attachment strings into the exact 2.x prompt shape.
 * Local paths and `file://` URIs are validated against sensitive-file and
 * `OPENCODE_ALLOWED_ROOTS` policies; remote/non-file schemes are rejected.
 */
function buildPromptAttachmentFields(
  attachments: PromptAttachments | undefined,
  sessionCwd: string | undefined,
  allowedRoots: readonly string[] | undefined,
): PromptAttachmentFields {
  if (attachments === undefined) return {};

  const files: PromptFileInput[] = [];
  const seenFiles = new Set<string>();
  for (const raw of attachments.files ?? []) {
    const value = raw.trim();
    if (value.length === 0) continue;
    const resolved = resolveSafeAttachmentFile(value, sessionCwd, allowedRoots);
    if (seenFiles.has(resolved.uri)) continue;
    seenFiles.add(resolved.uri);
    files.push({
      uri: resolved.uri,
      source: { type: "uri", uri: resolved.uri },
      ...(resolved.name !== undefined ? { name: resolved.name } : {}),
    });
    if (files.length >= MAX_PROMPT_FILES) break;
  }

  const skills: PromptSkillInput[] = [];
  const seenSkills = new Set<string>();
  for (const raw of attachments.skills ?? []) {
    const id = raw.trim();
    if (id.length === 0 || seenSkills.has(id)) continue;
    seenSkills.add(id);
    skills.push({ id });
    if (skills.length >= MAX_PROMPT_SKILLS) break;
  }

  const agents: PromptAgentInput[] = [];
  const seenAgents = new Set<string>();
  for (const raw of attachments.agents ?? []) {
    const name = raw.trim();
    if (name.length === 0 || seenAgents.has(name)) continue;
    seenAgents.add(name);
    agents.push({ name });
    if (agents.length >= MAX_PROMPT_AGENTS) break;
  }

  return {
    ...(files.length > 0 ? { files } : {}),
    ...(skills.length > 0 ? { skills } : {}),
    ...(agents.length > 0 ? { agents } : {}),
  };
}

/**
 * Builds the exact `SessionPromptInput` for both blocking and `wait: false`
 * prompts so idempotency ids, delivery and attachments never diverge.
 */
export function buildSessionPromptInput(options: EnqueuePromptOptions): SessionPromptInput {
  const promptID = options.promptId?.trim();
  return {
    sessionID: options.sessionID,
    text: options.promptText,
    ...(promptID !== undefined && promptID.length > 0 ? { id: promptID } : {}),
    ...(options.delivery !== undefined ? { delivery: options.delivery } : {}),
    ...buildPromptAttachmentFields(options.attachments, options.sessionCwd, options.allowedRoots),
  };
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
  options: EnqueuePromptOptions,
  deps: WaiterDeps,
): Promise<PromptSessionResult> {
  const { sessionID, timeoutMs, includeDiff, effectiveMode, hooks, maxCostUsd } = options;
  const promptInput = buildSessionPromptInput(options);

  let promptSent = false;
  const loop = await superviseSession({
    client,
    sessionID,
    waitMs: timeoutMs,
    effectiveMode,
    hooks,
    deps,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(deps.onMilestone !== undefined ? { onMilestone: deps.onMilestone } : {}),
    onEnqueued: async () => {
      const inboxItem = await client.session.prompt(promptInput);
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
    (loop.outcome === "completed"
      ? messagesRes.data.find((message): message is SessionMessageAssistant => {
          return message.type === "assistant";
        })
      : undefined);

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
  const errorNote = buildErrorGuidanceNote(executionError);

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
    ...(errorNote !== undefined ? { note: errorNote } : {}),
    ...(loop.costLimitExceeded ? { cost_limit_exceeded: true } : {}),
  };
}

export async function waitUntilSessionSettles(
  client: OpenCodeClient,
  sessionID: string,
  waitMs: number,
  effectiveMode: PermissionMode,
  hooks: PromptProgressHooks,
  deps: WaiterDeps,
  maxCostUsd?: number,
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
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(deps.onMilestone !== undefined ? { onMilestone: deps.onMilestone } : {}),
    initialState: {
      sawBackgroundJobs: initialJobs.length > 0,
      ...(initialLastAssistantId !== undefined ? { lastAssistantId: initialLastAssistantId } : {}),
      ...(initialChildIds.length > 0 ? { childIds: initialChildIds } : {}),
      activeJobs: initialJobs,
    },
  });
}
