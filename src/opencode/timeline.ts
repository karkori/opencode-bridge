import type {
  OpenCodeClient,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  ToolContent,
} from "@opencode/client";
import { redactSecrets } from "../config.js";
import { toIsoTimestamp, toolInputPreview, truncateText } from "../formatters.js";
import { sliceSafely } from "../formatters/truncation.js";
import { formatModelRef } from "../security.js";
import type {
  SessionTimelineResult,
  TimelineItem,
  TimelineReasoning,
  TimelineTokens,
  TimelineTool,
} from "./types.js";

export interface TimelineCaps {
  readonly userChars: number;
  readonly assistantChars: number;
  readonly reasoningChars: number;
  readonly toolOutputChars: number;
  readonly shellOutputChars: number;
}

export const DEFAULT_TIMELINE_CAPS: TimelineCaps = {
  userChars: 20_000,
  assistantChars: 20_000,
  reasoningChars: 4_000,
  toolOutputChars: 2_000,
  shellOutputChars: 4_000,
};

/** Hard cap on serialized `items` so one page cannot produce multi-MB payloads. */
export const DEFAULT_TIMELINE_MAX_BYTES = 180_000;

/** Bounded number of consecutive all-filtered pages we transparently skip. */
export const DEFAULT_TIMELINE_MAX_EMPTY_PAGE_ADVANCE = 5;

export interface TimelineFetchParams {
  readonly sessionID: string;
  readonly limit: number;
  readonly cursor?: string;
  /** Maximum UTF-8 bytes of serialized timeline items (default: 180_000). */
  readonly maxBytes?: number;
  /** Consecutive empty (system/idle/model-switched-only) pages to skip (default: 5). */
  readonly maxEmptyPageAdvance?: number;
}

function computeDurationMs(created?: number, completed?: number): number | undefined {
  if (
    typeof created === "number" &&
    typeof completed === "number" &&
    Number.isFinite(created) &&
    Number.isFinite(completed) &&
    completed >= created
  ) {
    return Math.round(completed - created);
  }
  return undefined;
}

function formatToolContent(content: readonly ToolContent[] | undefined): string {
  if (!content || content.length === 0) return "";
  const lines: string[] = [];
  for (const item of content) {
    if (item.type === "text" && item.text.length > 0) {
      lines.push(item.text);
    } else if (item.type === "file") {
      lines.push(`[file: ${item.name ?? item.uri}]`);
    }
  }
  return lines.join("\n").trim();
}

function mapToolPart(
  part: SessionMessageAssistantTool,
  secrets: readonly (string | undefined)[],
  outputCap: number,
): TimelineTool {
  const summary = toolInputPreview(part, secrets);
  const durationMs = computeDurationMs(part.time.created, part.time.completed);
  const state = part.state;

  let rawOutput = "";
  let errorText: string | undefined;
  if (state.status === "completed") {
    rawOutput = formatToolContent(state.content);
  } else if (state.status === "error") {
    errorText = redactSecrets(state.error.message, secrets);
    rawOutput = formatToolContent(state.content);
  }

  let outputPreview: string | undefined;
  let outputTruncated: boolean | undefined;
  if (rawOutput.length > 0) {
    const truncated = truncateText(redactSecrets(rawOutput, secrets), outputCap);
    outputPreview = truncated.text;
    outputTruncated = truncated.truncated;
  }

  return {
    id: part.id,
    name: part.name,
    status: state.status,
    ...(summary !== undefined ? { summary } : {}),
    ...(outputPreview !== undefined ? { output_preview: outputPreview } : {}),
    ...(outputTruncated !== undefined ? { output_truncated: outputTruncated } : {}),
    ...(errorText !== undefined ? { error: errorText } : {}),
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
  };
}

/** Clamps one token counter to a finite, non-negative integer. */
function tokenCount(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * F8 — per-turn token usage. Returns `undefined` when the assistant message
 * carries no usable counters, so the timeline never emits an all-zero block.
 */
function mapAssistantTokens(msg: SessionMessageAssistant): TimelineTokens | undefined {
  const t = msg.tokens;
  if (!t) return undefined;
  const input = tokenCount(t.input);
  const output = tokenCount(t.output);
  const reasoning = tokenCount(t.reasoning);
  const cacheRead = tokenCount(t.cache?.read);
  const cacheWrite = tokenCount(t.cache?.write);
  const total = input + output + reasoning + cacheRead + cacheWrite;
  if (total <= 0) return undefined;
  return { input, output, reasoning, total };
}

function mapAssistantMessage(
  msg: SessionMessageAssistant,
  secrets: readonly (string | undefined)[],
  caps: TimelineCaps,
): TimelineItem {
  const textBlocks: string[] = [];
  const reasoningList: TimelineReasoning[] = [];
  const toolsList: TimelineTool[] = [];

  for (const part of msg.content) {
    if (part.type === "text") {
      if (part.text.trim().length > 0) {
        textBlocks.push(part.text.trim());
      }
    } else if (part.type === "reasoning") {
      const trimmed = part.text.trim();
      if (trimmed.length === 0) continue;
      const safe = truncateText(redactSecrets(trimmed, secrets), caps.reasoningChars);
      const durationMs = computeDurationMs(part.time?.created, part.time?.completed);
      reasoningList.push({
        text: safe.text,
        truncated: safe.truncated,
        ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
      });
    } else if (part.type === "tool") {
      toolsList.push(mapToolPart(part, secrets, caps.toolOutputChars));
    }
  }

  const joinedText = redactSecrets(textBlocks.join("\n\n"), secrets);
  const { text, truncated: textTruncated } = truncateText(joinedText, caps.assistantChars);
  const model = formatModelRef(msg.model);
  const safeError = msg.error !== undefined ? redactSecrets(msg.error.message, secrets) : undefined;
  // F8 — per-turn cost is only surfaced when the daemon reports a real spend.
  const costUsd =
    typeof msg.cost === "number" && Number.isFinite(msg.cost) && msg.cost > 0
      ? msg.cost
      : undefined;
  const tokens = mapAssistantTokens(msg);
  const completedAt =
    msg.time.completed !== undefined ? toIsoTimestamp(msg.time.completed) : undefined;

  return {
    kind: "assistant",
    id: msg.id,
    created_at: toIsoTimestamp(msg.time.created),
    ...(completedAt !== undefined ? { completed_at: completedAt } : {}),
    in_progress: msg.time.completed === undefined,
    ...(model !== undefined ? { model } : {}),
    agent: msg.agent,
    ...(msg.finish !== undefined ? { finish: msg.finish } : {}),
    ...(safeError !== undefined ? { error: safeError } : {}),
    ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    reasoning: reasoningList,
    tools: toolsList,
    text,
    text_truncated: textTruncated,
  };
}

export function buildTimelineItems(
  messages: readonly SessionMessageInfo[],
  secrets: readonly (string | undefined)[] = [],
  caps: TimelineCaps = DEFAULT_TIMELINE_CAPS,
): TimelineItem[] {
  const items: TimelineItem[] = [];

  for (const msg of messages) {
    if (msg.type === "user") {
      const safe = truncateText(redactSecrets(msg.text.trim(), secrets), caps.userChars);
      items.push({
        kind: "user",
        id: msg.id,
        created_at: toIsoTimestamp(msg.time.created),
        text: safe.text,
        truncated: safe.truncated,
      });
    } else if (msg.type === "assistant") {
      items.push(mapAssistantMessage(msg, secrets, caps));
    } else if (msg.type === "shell") {
      const rawOut = msg.output?.output ?? "";
      let outputPreview: string | undefined;
      let outputTruncated: boolean | undefined;
      if (rawOut.length > 0) {
        const truncated = truncateText(redactSecrets(rawOut, secrets), caps.shellOutputChars);
        outputPreview = truncated.text;
        outputTruncated = truncated.truncated;
      }
      const exitCode =
        typeof msg.exit === "number" && Number.isFinite(msg.exit) ? msg.exit : undefined;
      items.push({
        kind: "shell",
        id: msg.id,
        created_at: toIsoTimestamp(msg.time.created),
        command: redactSecrets(msg.command, secrets),
        status: msg.status,
        ...(exitCode !== undefined ? { exit: exitCode } : {}),
        ...(outputPreview !== undefined ? { output_preview: outputPreview } : {}),
        ...(outputTruncated !== undefined ? { output_truncated: outputTruncated } : {}),
      });
    } else if (msg.type === "compaction") {
      const rawSummary = msg.status === "completed" ? msg.summary.trim() : "";
      const safeSummary =
        rawSummary.length > 0
          ? truncateText(redactSecrets(rawSummary, secrets), caps.reasoningChars).text
          : undefined;
      items.push({
        kind: "compaction",
        id: msg.id,
        created_at: toIsoTimestamp(msg.time.created),
        status: msg.status,
        ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
      });
    }
  }

  return items;
}

type MessageListResponse = Awaited<ReturnType<OpenCodeClient["message"]["list"]>>;

interface TimelinePage {
  readonly response: MessageListResponse;
  readonly items: TimelineItem[];
}

const utf8Encoder = new TextEncoder();

function jsonUtf8Bytes(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value) ?? "").byteLength;
}

function timelineItemsByteSize(items: readonly TimelineItem[]): number {
  let total = 0;
  for (const item of items) {
    total += jsonUtf8Bytes(item);
  }
  return total;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

interface StringSlot {
  readonly parent: Record<string, unknown> | unknown[];
  readonly key: string | number;
  readonly length: number;
}

const SHRINKABLE_CONTENT_KEYS: ReadonlySet<string> = new Set([
  "text",
  "output_preview",
  "summary",
  "error",
  "command",
]);

function collectStringSlots(value: unknown, out: StringSlot[], parentKey?: string): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      const entry: unknown = value[index];
      if (typeof entry === "string" && parentKey === "reasoning") {
        out.push({ parent: value, key: index, length: entry.length });
      } else if (entry !== null && typeof entry === "object") {
        collectStringSlots(entry, out, parentKey);
      }
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry === "string" && SHRINKABLE_CONTENT_KEYS.has(key)) {
      out.push({ parent: record, key, length: entry.length });
    } else if (entry !== null && typeof entry === "object") {
      collectStringSlots(entry, out, key);
    }
  }
}

function setStringSlot(slot: StringSlot, value: string): void {
  if (Array.isArray(slot.parent)) {
    slot.parent[slot.key as number] = value;
    return;
  }
  slot.parent[slot.key as string] = value;
}

/**
 * Last-resort guard for a single item larger than the whole page budget:
 * progressively shortens its longest content string field (surrogate-safe)
 * without ever mutating structural schema fields (`kind`, `id`, `status`).
 */
function shrinkTimelineItemToBudget(item: TimelineItem, maxBytes: number): TimelineItem {
  let candidate = item;
  for (let attempt = 0; attempt < 24 && jsonUtf8Bytes(candidate) > maxBytes; attempt++) {
    const clone = JSON.parse(JSON.stringify(candidate)) as unknown;
    if (clone === null || typeof clone !== "object") break;

    const slots: StringSlot[] = [];
    collectStringSlots(clone, slots);
    let longest = slots[0];
    if (longest === undefined) break;
    for (const slot of slots) {
      if (slot.length > longest.length) longest = slot;
    }
    if (longest.length === 0) break;

    const overflow = Math.max(1, jsonUtf8Bytes(candidate) - maxBytes);
    const keep = Math.max(0, longest.length - overflow - 4);
    const current = Array.isArray(longest.parent)
      ? longest.parent[longest.key as number]
      : longest.parent[longest.key as string];
    const text = typeof current === "string" ? current : "";
    setStringSlot(longest, `${sliceSafely(text, keep)}…`);
    candidate = clone as unknown as TimelineItem;
  }
  return candidate;
}

async function fetchTimelinePage(
  client: OpenCodeClient,
  sessionID: string,
  limit: number,
  cursor: string | undefined,
  secrets: readonly (string | undefined)[],
): Promise<TimelinePage> {
  const response = await client.message.list({
    sessionID,
    limit,
    order: "desc",
    ...(cursor !== undefined ? { cursor } : {}),
  });
  const items = buildTimelineItems([...response.data].reverse(), secrets);
  return { response, items };
}

/**
 * Fetches one page and, when its formatted items exceed the byte budget,
 * re-fetches the *same start cursor* with a smaller limit. That keeps
 * `cursor.next` accurate (no messages are skipped) instead of blindly cutting
 * a page and losing the omitted tail.
 */
async function fetchTimelinePageWithinBudget(
  client: OpenCodeClient,
  sessionID: string,
  limit: number,
  cursor: string | undefined,
  secrets: readonly (string | undefined)[],
  maxBytes: number,
): Promise<TimelinePage> {
  const initial = await fetchTimelinePage(client, sessionID, limit, cursor, secrets);
  if (initial.items.length === 0 || timelineItemsByteSize(initial.items) <= maxBytes) {
    return initial;
  }

  const firstItem = initial.items[0];
  if (initial.items.length === 1) {
    return firstItem === undefined
      ? initial
      : { response: initial.response, items: [shrinkTimelineItemToBudget(firstItem, maxBytes)] };
  }

  let low = 1;
  let high = Math.max(1, initial.response.data.length - 1);
  let best: TimelinePage | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = await fetchTimelinePage(client, sessionID, mid, cursor, secrets);
    if (timelineItemsByteSize(candidate.items) <= maxBytes) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best !== undefined) return best;

  const single = await fetchTimelinePage(client, sessionID, 1, cursor, secrets);
  const singleItem = single.items[0];
  return singleItem === undefined
    ? single
    : { response: single.response, items: [shrinkTimelineItemToBudget(singleItem, maxBytes)] };
}

export async function fetchSessionTimeline(
  client: OpenCodeClient,
  params: TimelineFetchParams,
  secrets: readonly (string | undefined)[] = [],
): Promise<SessionTimelineResult> {
  const maxBytes = positiveInteger(params.maxBytes, DEFAULT_TIMELINE_MAX_BYTES);
  const maxEmptyPageAdvance = nonNegativeInteger(
    params.maxEmptyPageAdvance,
    DEFAULT_TIMELINE_MAX_EMPTY_PAGE_ADVANCE,
  );
  let cursor = params.cursor;
  let emptyAdvance = 0;

  for (;;) {
    const page = await fetchTimelinePageWithinBudget(
      client,
      params.sessionID,
      params.limit,
      cursor,
      secrets,
      maxBytes,
    );
    const nextCursor = page.response.cursor?.next ?? undefined;

    if (page.items.length > 0) {
      return {
        session_id: params.sessionID,
        items: page.items,
        ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
        has_more: nextCursor !== undefined,
      };
    }

    // The page contained only messages the timeline does not render (system,
    // idle, model/agent/location switches). Skip up to a bounded number of
    // pages so callers never receive an empty page in the middle of history.
    if (nextCursor === undefined || emptyAdvance >= maxEmptyPageAdvance) {
      return {
        session_id: params.sessionID,
        items: [],
        ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
        has_more: nextCursor !== undefined,
      };
    }
    cursor = nextCursor;
    emptyAdvance += 1;
  }
}
