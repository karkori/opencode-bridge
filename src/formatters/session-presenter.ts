import type {
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  TokenUsageInfo,
} from "@opencode/client";
import { redactSecrets } from "../config.js";
import { formatModelRef } from "../security.js";
import { asNonEmptyString, summarizeInline, toIsoTimestamp, truncateText } from "./truncation.js";

export interface ActiveBackgroundJob {
  readonly id: string;
  readonly kind: string;
  readonly status: string;
  readonly label: string;
  readonly child_session_id?: string;
  readonly elapsed_seconds?: number;
  readonly current_activity?: string;
}

export interface CompactMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "shell" | "compaction";
  readonly text: string;
  readonly truncated: boolean;
  readonly model?: string;
  readonly agent?: string;
  readonly finish?: string;
  readonly error?: string;
  readonly tools_used?: readonly string[];
  readonly created_at: string;
}

export interface FormatCompactMessagesOptions {
  readonly maxTotalChars?: number;
  readonly secrets?: readonly (string | undefined)[];
  readonly collapseToolSteps?: boolean;
}

export interface DeniedPermissionRecord {
  readonly action: string;
  readonly resources: readonly string[];
  readonly reason: string;
}

export type SessionRunState = "running" | "idle" | "failed" | "interrupted";

export interface CompactTokenUsage {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly total: number;
}

/** Largest epoch millisecond value a JS `Date` can represent (mirrors `truncation.ts`). */
const MAX_VALID_EPOCH_MS = 8.64e15;

/**
 * F2 — attention metadata derived from `SessionInfo.time.viewed`.
 *
 * Both fields are strictly optional so older daemons (or sessions the user has
 * never opened) produce byte-identical summaries to previous releases.
 */
export interface SessionAttention {
  /** ISO timestamp of the last time the user viewed the session. */
  readonly viewed_at?: string;
  /** `true` only when the session settled with newer activity than `viewed_at`. */
  readonly unread?: boolean;
}

export interface CompactSessionSummary extends SessionAttention {
  readonly session_id: string;
  readonly title: string;
  readonly status: SessionRunState;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly cost_usd?: number;
  readonly tokens?: CompactTokenUsage;
  readonly archived?: boolean;
  readonly live_phase?: string;
  readonly latest_milestone?: string;
  readonly updated_at: string;
  readonly created_at: string;
}

export function formatTokenUsage(
  tokens: TokenUsageInfo | undefined,
): CompactTokenUsage | undefined {
  if (!tokens) return undefined;
  const input = Number.isFinite(tokens.input) ? tokens.input : 0;
  const output = Number.isFinite(tokens.output) ? tokens.output : 0;
  const reasoning = Number.isFinite(tokens.reasoning) ? tokens.reasoning : 0;
  const cache_read = Number.isFinite(tokens.cache?.read) ? tokens.cache.read : 0;
  const cache_write = Number.isFinite(tokens.cache?.write) ? tokens.cache.write : 0;
  const total = input + output + reasoning + cache_read + cache_write;
  if (total <= 0) return undefined;
  return { input, output, reasoning, cache_read, cache_write, total };
}

export function deriveSessionState(
  session: SessionInfo,
  isActive: boolean,
  hasActiveBackgroundJobs = false,
): SessionRunState {
  const busyWithoutIdle =
    session.time.busy !== undefined &&
    (session.time.idle === undefined || session.time.busy > session.time.idle);
  if (isActive || hasActiveBackgroundJobs || busyWithoutIdle) return "running";
  if (session.outcome === "failed") return "failed";
  if (session.outcome === "interrupted") return "interrupted";
  return "idle";
}

function validEpochMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (Math.abs(value) > MAX_VALID_EPOCH_MS) return undefined;
  return Number.isNaN(new Date(value).getTime()) ? undefined : value;
}

/**
 * F2 — computes the attention badge from `SessionInfo.time.viewed`.
 *
 * `viewed_at` is emitted only for a real timestamp, and `unread` only when the
 * session has newer activity than the last view *and* is not still running
 * (a running session is "in progress", not "unread"). Everything else is
 * omitted rather than sent as `false`, keeping existing payloads unchanged.
 */
export function deriveSessionAttention(
  session: SessionInfo,
  status: SessionRunState,
): SessionAttention {
  const viewed = validEpochMs(session.time.viewed);
  if (viewed === undefined) return {};

  const updated = validEpochMs(session.time.updated);
  const unread = status !== "running" && updated !== undefined && updated > viewed;

  return {
    viewed_at: toIsoTimestamp(viewed),
    ...(unread ? { unread: true } : {}),
  };
}

export function formatSessionSummary(
  session: SessionInfo,
  isActive: boolean,
  hasActiveBackgroundJobs = false,
): CompactSessionSummary {
  const model = formatModelRef(session.model);
  const tokens = formatTokenUsage(session.tokens);
  const costUsd =
    typeof session.cost === "number" && Number.isFinite(session.cost) && session.cost > 0
      ? session.cost
      : undefined;
  const archived = session.time.archived !== undefined ? true : undefined;
  const status = deriveSessionState(session, isActive, hasActiveBackgroundJobs);
  return {
    session_id: session.id,
    title: session.title?.trim() || "(untitled)",
    status,
    cwd: session.location.directory,
    ...(model !== undefined ? { model } : {}),
    ...(session.agent !== undefined ? { agent: session.agent } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(archived !== undefined ? { archived } : {}),
    ...deriveSessionAttention(session, status),
    updated_at: toIsoTimestamp(session.time.updated),
    created_at: toIsoTimestamp(session.time.created),
  };
}

export function toolInputPreview(
  part: SessionMessageAssistantTool,
  secrets: readonly (string | undefined)[] = [],
): string | undefined {
  const status = part.state.status;
  let preview: string | undefined;

  if (status !== "streaming" && typeof part.state.input === "object" && part.state.input !== null) {
    const input = part.state.input as Record<string, unknown>;
    const toolName = part.name.toLowerCase();

    if (toolName === "subagent") {
      const agent = asNonEmptyString(input["agent"]);
      const desc = asNonEmptyString(input["description"]) ?? asNonEmptyString(input["title"]);
      if (agent && desc) {
        preview = `${agent} — "${desc}"`;
      } else {
        preview = agent ?? desc;
      }
    } else if (toolName === "shell" || toolName === "execute" || toolName === "bash") {
      const cmd = asNonEmptyString(input["command"]) ?? asNonEmptyString(input["cmd"]);
      if (cmd) {
        const firstLine = cmd.split(/\r?\n/, 1)[0]?.trim() ?? cmd;
        preview = firstLine;
      }
    } else if (
      toolName === "read" ||
      toolName === "edit" ||
      toolName === "write" ||
      toolName === "delete"
    ) {
      preview =
        asNonEmptyString(input["path"]) ??
        asNonEmptyString(input["filePath"]) ??
        asNonEmptyString(input["file"]);
    } else if (toolName === "grep" || toolName === "glob" || toolName === "search") {
      preview = asNonEmptyString(input["pattern"]) ?? asNonEmptyString(input["query"]);
    } else if (toolName === "webfetch" || toolName === "websearch") {
      preview = asNonEmptyString(input["url"]) ?? asNonEmptyString(input["query"]);
    } else {
      preview =
        asNonEmptyString(input["description"]) ??
        asNonEmptyString(input["command"]) ??
        asNonEmptyString(input["path"]) ??
        asNonEmptyString(input["query"]) ??
        asNonEmptyString(input["url"]);
    }
  }

  return preview ? summarizeInline(preview, 85, secrets) : undefined;
}

export function summarizeToolPart(
  part: SessionMessageAssistantTool,
  secrets: readonly (string | undefined)[] = [],
): string {
  const status = part.state.status;
  const preview = toolInputPreview(part, secrets);

  if (status === "error") {
    const errMsg = summarizeInline(part.state.error.message, 60, secrets);
    return preview
      ? `${part.name}(error): ${summarizeInline(preview, 60, secrets)} — ${errMsg}`
      : `${part.name}(error): ${errMsg}`;
  }

  if (preview) {
    return status === "completed"
      ? `${part.name}: ${preview}`
      : `${part.name}(${status}): ${preview}`;
  }

  return status === "completed" ? part.name : `${part.name}(${status})`;
}

export function extractAssistantContent(
  message: SessionMessageAssistant,
  secrets: readonly (string | undefined)[] = [],
): {
  readonly text: string;
  readonly toolsUsed: readonly string[];
  readonly toolSummaries: readonly string[];
  readonly activeOrFailedToolSummaries: readonly string[];
} {
  const textBlocks: string[] = [];
  const tools = new Set<string>();
  const toolSummaries: string[] = [];
  const activeOrFailedToolSummaries: string[] = [];

  for (const part of message.content) {
    if (part.type === "text" && part.text.trim().length > 0) {
      textBlocks.push(part.text.trim());
    } else if (part.type === "tool") {
      tools.add(part.name);
      const summary = summarizeToolPart(part, secrets);
      toolSummaries.push(summary);
      if (part.state.status !== "completed") {
        activeOrFailedToolSummaries.push(summary);
      }
    }
  }

  return {
    text: textBlocks.join("\n\n"),
    toolsUsed: [...tools],
    toolSummaries,
    activeOrFailedToolSummaries,
  };
}

interface InternalCompactEntry {
  message: CompactMessage;
  isPureToolStep: boolean;
  toolStepCount: number;
  toolStepSummaries: string[];
  isErroredDraft: boolean;
  isCompletedSuccessAssistant: boolean;
}

function formatCollapsedToolSteps(summaries: readonly string[], stepCount: number): string {
  const recent = summaries.slice(-3);
  if (stepCount <= 1) {
    return `[${recent.join("; ")}]`;
  }
  const prefix = `${stepCount} tool steps`;
  return recent.length > 0 ? `[${prefix}; latest: ${recent.join("; ")}]` : `[${prefix}]`;
}

export function formatCompactMessages(
  messages: readonly SessionMessageInfo[],
  maxMessageChars: number,
  limit?: number,
  options: FormatCompactMessagesOptions = {},
): CompactMessage[] {
  const secrets = options.secrets ?? [];
  const collapseToolSteps = options.collapseToolSteps ?? true;
  const entries: InternalCompactEntry[] = [];

  for (const msg of messages) {
    if (msg.type === "user") {
      const { text, truncated } = truncateText(
        redactSecrets(msg.text.trim(), secrets),
        maxMessageChars,
      );
      entries.push({
        message: {
          id: msg.id,
          role: "user",
          text,
          truncated,
          created_at: toIsoTimestamp(msg.time.created),
        },
        isPureToolStep: false,
        toolStepCount: 0,
        toolStepSummaries: [],
        isErroredDraft: false,
        isCompletedSuccessAssistant: false,
      });
    } else if (msg.type === "assistant") {
      const {
        text: rawText,
        toolsUsed,
        toolSummaries,
        activeOrFailedToolSummaries,
      } = extractAssistantContent(msg, secrets);
      const isInProgress = msg.time.completed === undefined;
      const isPureToolStep =
        rawText.length === 0 && msg.error === undefined && toolsUsed.length > 0;
      const safeError =
        msg.error !== undefined ? redactSecrets(msg.error.message, secrets) : undefined;

      if (collapseToolSteps && isPureToolStep) {
        const prev = entries[entries.length - 1];
        if (prev && prev.isPureToolStep) {
          const mergedTools = [...new Set([...(prev.message.tools_used ?? []), ...toolsUsed])];
          prev.toolStepCount += 1;
          prev.toolStepSummaries.push(...toolSummaries);
          const mergedRaw = formatCollapsedToolSteps(prev.toolStepSummaries, prev.toolStepCount);
          const { text, truncated } = truncateText(mergedRaw, maxMessageChars);
          const model = formatModelRef(msg.model) ?? prev.message.model;
          prev.message = {
            id: msg.id,
            role: "assistant",
            text,
            truncated,
            ...(model !== undefined ? { model } : {}),
            agent: msg.agent,
            ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
            ...(mergedTools.length > 0 ? { tools_used: mergedTools } : {}),
            created_at: toIsoTimestamp(msg.time.created),
          };
          continue;
        }
      }

      let composedText: string;
      if (safeError !== undefined) {
        composedText =
          rawText.length > 0
            ? `[aborted with error: ${safeError}]\n\n${redactSecrets(rawText, secrets)}`
            : `[error: ${safeError}]`;
      } else if (rawText.length > 0) {
        const safeText = redactSecrets(rawText, secrets);
        composedText =
          activeOrFailedToolSummaries.length > 0
            ? `${safeText}\n[${activeOrFailedToolSummaries.join("; ")}]`
            : safeText;
      } else if (toolSummaries.length > 0) {
        composedText = formatCollapsedToolSteps(toolSummaries, 1);
      } else if (isInProgress) {
        composedText = "[thinking / streaming…]";
      } else {
        composedText = "[empty assistant response]";
      }

      const { text, truncated } = truncateText(composedText, maxMessageChars);
      const model = formatModelRef(msg.model);
      entries.push({
        message: {
          id: msg.id,
          role: "assistant",
          text,
          truncated,
          ...(model !== undefined ? { model } : {}),
          agent: msg.agent,
          ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
          ...(safeError !== undefined ? { error: safeError } : {}),
          ...(toolsUsed.length > 0 ? { tools_used: toolsUsed } : {}),
          created_at: toIsoTimestamp(msg.time.created),
        },
        isPureToolStep,
        toolStepCount: isPureToolStep ? 1 : 0,
        toolStepSummaries: isPureToolStep ? [...toolSummaries] : [],
        isErroredDraft: safeError !== undefined,
        isCompletedSuccessAssistant: safeError === undefined && !isInProgress && rawText.length > 0,
      });
    } else if (msg.type === "shell") {
      const raw = `$ ${redactSecrets(msg.command, secrets)} (status: ${msg.status}${msg.exit !== undefined ? `, exit: ${msg.exit}` : ""})`;
      const { text, truncated } = truncateText(raw, maxMessageChars);
      entries.push({
        message: {
          id: msg.id,
          role: "shell",
          text,
          truncated,
          created_at: toIsoTimestamp(msg.time.created),
        },
        isPureToolStep: false,
        toolStepCount: 0,
        toolStepSummaries: [],
        isErroredDraft: false,
        isCompletedSuccessAssistant: false,
      });
    } else if (msg.type === "compaction") {
      entries.push({
        message: {
          id: msg.id,
          role: "compaction",
          text: `[compaction: ${msg.status}]`,
          truncated: false,
          created_at: toIsoTimestamp(msg.time.created),
        },
        isPureToolStep: false,
        toolStepCount: 0,
        toolStepSummaries: [],
        isErroredDraft: false,
        isCompletedSuccessAssistant: false,
      });
    }
  }

  const sliced =
    limit !== undefined && entries.length > limit ? entries.slice(entries.length - limit) : entries;

  if (options.maxTotalChars === undefined || sliced.length === 0) {
    return sliced.map((e) => e.message);
  }

  const maxTotal = Number.isFinite(options.maxTotalChars)
    ? Math.max(0, Math.floor(options.maxTotalChars))
    : 0;
  const totalLen = sliced.reduce((sum, e) => sum + e.message.text.length, 0);
  if (totalLen <= maxTotal) {
    return sliced.map((e) => e.message);
  }
  if (maxTotal === 0) {
    return [];
  }

  // Prioritize the newest completed non-error assistant message so the final answer stays intact
  let primaryIdx = -1;
  for (let i = sliced.length - 1; i >= 0; i--) {
    if (sliced[i]?.isCompletedSuccessAssistant) {
      primaryIdx = i;
      break;
    }
  }
  if (primaryIdx === -1) {
    primaryIdx = sliced.length - 1;
  }

  const primaryEntry = sliced[primaryIdx];
  if (!primaryEntry) {
    return [];
  }

  const messageCharCap = Number.isFinite(maxMessageChars)
    ? Math.max(0, Math.floor(maxMessageChars))
    : maxTotal;
  const primaryCap = Math.min(messageCharCap, maxTotal, Math.max(500, Math.floor(maxTotal * 0.72)));
  const primaryResult = truncateText(primaryEntry.message.text, primaryCap);
  let remainingBudget = Math.max(0, maxTotal - primaryResult.text.length);

  // Allocate budgets from newest to oldest so recent context survives, while never
  // exceeding the remaining global budget (no per-message minimum may overflow it).
  const capped = new Map<number, { readonly text: string; readonly truncated: boolean }>();
  capped.set(primaryIdx, primaryResult);

  const otherIndexes: number[] = [];
  for (let i = 0; i < sliced.length; i++) {
    if (i !== primaryIdx) otherIndexes.push(i);
  }

  for (let pos = otherIndexes.length - 1; pos >= 0; pos--) {
    if (remainingBudget <= 0) break;
    const idx = otherIndexes[pos];
    if (idx === undefined) continue;
    const entry = sliced[idx];
    if (!entry) continue;

    const remainingCount = pos + 1;
    const fairShare = Math.floor(remainingBudget / remainingCount);
    const baseCap = entry.isErroredDraft ? Math.min(450, fairShare) : Math.max(180, fairShare);
    const cap = Math.min(baseCap, remainingBudget);
    if (cap <= 0) continue;

    const result = truncateText(entry.message.text, cap);
    capped.set(idx, result);
    remainingBudget = Math.max(0, remainingBudget - result.text.length);
  }

  const output: CompactMessage[] = [];
  for (let i = 0; i < sliced.length; i++) {
    const entry = sliced[i];
    const replacement = capped.get(i);
    if (!entry || !replacement) continue;
    output.push(
      replacement.truncated
        ? { ...entry.message, text: replacement.text, truncated: true }
        : entry.message,
    );
  }
  return output;
}
