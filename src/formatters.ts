import type {
  FileDiffInfo,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageInfo,
} from "@opencode/client";
import { formatModelRef } from "./security.js";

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

export interface CompactSessionSummary {
  readonly session_id: string;
  readonly title: string;
  readonly status: SessionRunState;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly updated_at: string;
  readonly created_at: string;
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
): SessionRunState {
  const busyWithoutIdle =
    session.time.busy !== undefined &&
    (session.time.idle === undefined || session.time.busy > session.time.idle);
  if (isActive || busyWithoutIdle) return "running";
  if (session.outcome === "failed") return "failed";
  if (session.outcome === "interrupted") return "interrupted";
  return "idle";
}

export function formatSessionSummary(
  session: SessionInfo,
  isActive: boolean,
): CompactSessionSummary {
  const model = formatModelRef(session.model);
  return {
    session_id: session.id,
    title: session.title?.trim() || "(untitled)",
    status: deriveSessionState(session, isActive),
    cwd: session.location.directory,
    ...(model !== undefined ? { model } : {}),
    ...(session.agent !== undefined ? { agent: session.agent } : {}),
    updated_at: toIsoTimestamp(session.time.updated),
    created_at: toIsoTimestamp(session.time.created),
  };
}

export function extractAssistantContent(message: SessionMessageAssistant): {
  readonly text: string;
  readonly toolsUsed: readonly string[];
} {
  const textBlocks: string[] = [];
  const tools = new Set<string>();

  for (const part of message.content) {
    if (part.type === "text" && part.text.trim().length > 0) {
      textBlocks.push(part.text.trim());
    } else if (part.type === "tool") {
      tools.add(part.name);
    }
  }

  return {
    text: textBlocks.join("\n\n"),
    toolsUsed: [...tools],
  };
}

export function formatCompactMessages(
  messages: readonly SessionMessageInfo[],
  maxMessageChars: number,
  limit?: number,
): CompactMessage[] {
  const compact: CompactMessage[] = [];

  for (const msg of messages) {
    if (msg.type === "user") {
      const { text, truncated } = truncateText(msg.text.trim(), maxMessageChars);
      compact.push({
        id: msg.id,
        role: "user",
        text,
        truncated,
        created_at: toIsoTimestamp(msg.time.created),
      });
    } else if (msg.type === "assistant") {
      const { text: rawText, toolsUsed } = extractAssistantContent(msg);
      const fallbackText =
        rawText.length > 0
          ? rawText
          : msg.error
            ? `[error: ${msg.error.message}]`
            : toolsUsed.length > 0
              ? `[executed tools: ${toolsUsed.join(", ")}]`
              : "[empty assistant response]";
      const { text, truncated } = truncateText(fallbackText, maxMessageChars);
      const model = formatModelRef(msg.model);
      compact.push({
        id: msg.id,
        role: "assistant",
        text,
        truncated,
        ...(model !== undefined ? { model } : {}),
        agent: msg.agent,
        ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
        ...(msg.error !== undefined ? { error: msg.error.message } : {}),
        ...(toolsUsed.length > 0 ? { tools_used: toolsUsed } : {}),
        created_at: toIsoTimestamp(msg.time.created),
      });
    } else if (msg.type === "shell") {
      const raw = `$ ${msg.command} (status: ${msg.status}${msg.exit !== undefined ? `, exit: ${msg.exit}` : ""})`;
      const { text, truncated } = truncateText(raw, maxMessageChars);
      compact.push({
        id: msg.id,
        role: "shell",
        text,
        truncated,
        created_at: toIsoTimestamp(msg.time.created),
      });
    } else if (msg.type === "compaction") {
      compact.push({
        id: msg.id,
        role: "compaction",
        text: `[compaction: ${msg.status}]`,
        truncated: false,
        created_at: toIsoTimestamp(msg.time.created),
      });
    }
  }

  if (limit !== undefined && compact.length > limit) {
    return compact.slice(compact.length - limit);
  }
  return compact;
}

export function formatCompactDiff(
  diffs: readonly FileDiffInfo[],
  maxDiffChars: number,
): CompactDiffSummary {
  let totalAdditions = 0;
  let totalDeletions = 0;
  let remainingBudget = maxDiffChars;
  let anyTruncated = false;

  const files: CompactDiffFile[] = [];

  for (const item of diffs) {
    totalAdditions += item.additions;
    totalDeletions += item.deletions;

    const patchText = item.patch.trim();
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

    const perFileCap = Math.min(remainingBudget, Math.max(800, Math.floor(maxDiffChars / Math.max(1, diffs.length))));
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
    (f) => `- [${f.status}] ${f.file} (+${f.additions}/-${f.deletions})${f.truncated ? " (patch truncated)" : ""}`,
  );
  return [header, ...lines].join("\n");
}
