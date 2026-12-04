import type {
  FileDiffInfo,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  TokenUsageInfo,
} from "@opencode/client";
import { redactSecrets } from "./config.js";
import { formatModelRef } from "./security.js";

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

export interface CompactDiffFile {
  readonly file: string;
  readonly status: "added" | "deleted" | "modified";
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
  readonly truncated?: boolean;
}

export interface CompactDiffSummary {
  readonly files_changed: number;
  readonly total_additions: number;
  readonly total_deletions: number;
  readonly truncated: boolean;
  readonly files: readonly CompactDiffFile[];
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

export interface CompactSessionSummary {
  readonly session_id: string;
  readonly title: string;
  readonly status: SessionRunState;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly cost_usd?: number;
  readonly tokens?: CompactTokenUsage;
  readonly archived?: boolean;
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

export function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  const suffix = "\n…[truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return {
    text: `${text.slice(0, budget).trimEnd()}${suffix}`,
    truncated: true,
  };
}

export function toIsoTimestamp(epochMs: number | undefined): string {
  if (epochMs === undefined || !Number.isFinite(epochMs)) {
    return new Date(0).toISOString();
  }
  return new Date(epochMs).toISOString();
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
  return {
    session_id: session.id,
    title: session.title?.trim() || "(untitled)",
    status: deriveSessionState(session, isActive, hasActiveBackgroundJobs),
    cwd: session.location.directory,
    ...(model !== undefined ? { model } : {}),
    ...(session.agent !== undefined ? { agent: session.agent } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(archived !== undefined ? { archived } : {}),
    updated_at: toIsoTimestamp(session.time.updated),
    created_at: toIsoTimestamp(session.time.created),
  };
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function summarizeInline(
  raw: string,
  maxLen: number,
  secrets: readonly (string | undefined)[],
): string {
  const redacted = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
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

  const maxTotal = options.maxTotalChars;
  const totalLen = sliced.reduce((sum, e) => sum + e.message.text.length, 0);
  if (totalLen <= maxTotal) {
    return sliced.map((e) => e.message);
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
  const primaryCap = Math.min(maxMessageChars, Math.max(500, Math.floor(maxTotal * 0.72)));
  const primaryLen = Math.min(primaryEntry ? primaryEntry.message.text.length : 0, primaryCap);
  let remainingBudget = Math.max(0, maxTotal - primaryLen);
  const otherCount = Math.max(1, sliced.length - 1);

  return sliced.map((entry, idx) => {
    if (idx === primaryIdx) {
      const { text, truncated } = truncateText(entry.message.text, primaryCap);
      return truncated ? { ...entry.message, text, truncated: true } : entry.message;
    }
    const baseCap = entry.isErroredDraft
      ? Math.min(450, Math.floor(remainingBudget / otherCount))
      : Math.max(180, Math.floor(remainingBudget / otherCount));
    const cap = Math.min(baseCap, remainingBudget);
    const { text, truncated } = truncateText(entry.message.text, Math.max(80, cap));
    remainingBudget = Math.max(0, remainingBudget - text.length);
    return truncated ? { ...entry.message, text, truncated: true } : entry.message;
  });
}

export function formatCompactDiff(
  diffs: readonly FileDiffInfo[],
  maxDiffChars: number,
  secrets: readonly (string | undefined)[] = [],
): CompactDiffSummary {
  let totalAdditions = 0;
  let totalDeletions = 0;
  let remainingBudget = maxDiffChars;
  let anyTruncated = false;

  const files: CompactDiffFile[] = [];

  for (const item of diffs) {
    totalAdditions += item.additions;
    totalDeletions += item.deletions;

    const patchText = redactSecrets(item.patch.trim(), secrets);
    if (patchText.length === 0) {
      files.push({
        file: item.file,
        status: item.status,
        additions: item.additions,
        deletions: item.deletions,
      });
      continue;
    }

    if (remainingBudget <= 0) {
      anyTruncated = true;
      files.push({
        file: item.file,
        status: item.status,
        additions: item.additions,
        deletions: item.deletions,
        truncated: true,
      });
      continue;
    }

    const perFileCap = Math.min(
      remainingBudget,
      Math.max(800, Math.floor(maxDiffChars / Math.max(1, diffs.length))),
    );
    const { text, truncated } = truncateText(patchText, perFileCap);
    remainingBudget = Math.max(0, remainingBudget - text.length);
    if (truncated || item.more) {
      anyTruncated = true;
    }

    files.push({
      file: item.file,
      status: item.status,
      additions: item.additions,
      deletions: item.deletions,
      patch: text,
      ...(truncated || item.more ? { truncated: true } : {}),
    });
  }

  return {
    files_changed: diffs.length,
    total_additions: totalAdditions,
    total_deletions: totalDeletions,
    truncated: anyTruncated,
    files,
  };
}

export function renderDiffMarkdown(diff: CompactDiffSummary | undefined): string {
  if (!diff || diff.files_changed === 0) {
    return "No file changes.";
  }
  const header = `Files changed (${diff.files_changed}, +${diff.total_additions}/-${diff.total_deletions})${diff.truncated ? " [truncated]" : ""}:`;
  const lines = diff.files.map(
    (f) =>
      `- [${f.status}] ${f.file} (+${f.additions}/-${f.deletions})${f.truncated ? " (patch truncated)" : ""}`,
  );
  return [header, ...lines].join("\n");
}
