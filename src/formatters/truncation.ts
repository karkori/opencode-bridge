import { redactSecrets } from "../config.js";

const TRUNCATION_SUFFIX = "\n…[truncated]";
const MAX_DATE_MS = 8.64e15;

/**
 * Slices a string without leaving a dangling UTF-16 high surrogate at the end,
 * which would otherwise produce an invalid half-emoji.
 */
export function sliceSafely(text: string, end: number): string {
  const limit = Math.max(0, Math.min(end, text.length));
  if (limit === 0) return "";
  const lastCodeUnit = text.charCodeAt(limit - 1);
  const safeEnd = lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff ? limit - 1 : limit;
  return text.slice(0, safeEnd);
}

export function truncateText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (text.length <= limit) {
    return { text, truncated: false };
  }
  const marker = limit >= TRUNCATION_SUFFIX.length ? TRUNCATION_SUFFIX : limit > 0 ? "…" : "";
  const budget = Math.max(0, limit - marker.length);
  return {
    text: `${sliceSafely(text, budget).trimEnd()}${marker}`,
    truncated: true,
  };
}

export function toIsoTimestamp(epochMs: number | undefined): string {
  const epochFallback = new Date(0).toISOString();
  if (epochMs === undefined || !Number.isFinite(epochMs) || Math.abs(epochMs) > MAX_DATE_MS) {
    return epochFallback;
  }
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? epochFallback : date.toISOString();
}

export function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function summarizeInline(
  raw: string,
  maxLen: number,
  secrets: readonly (string | undefined)[],
): string {
  const redacted = redactSecrets(raw, secrets).replace(/\s+/g, " ").trim();
  if (redacted.length <= maxLen) return redacted;
  return `${sliceSafely(redacted, Math.max(0, maxLen - 1)).trimEnd()}…`;
}
