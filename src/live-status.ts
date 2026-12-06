/**
 * Atomic, strictly redacted `live-status.json` snapshot store.
 *
 * The store is deliberately dependency-light: it only depends on Node built-ins
 * plus the shared redactor. It is written by the SessionSupervisor/watch flow
 * and read synchronously by the ultra-fast `PreInvocation` hook.
 *
 * Writes use the shared `fs-atomic` helper (exclusive temp file + Windows-safe
 * rename retries) unless custom filesystem operations are injected, and are
 * serialized through an in-process write queue.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeTextFileAtomic } from "./fs-atomic.js";
import { redactSecrets } from "./secrets.js";

export const LIVE_STATUS_SCHEMA_VERSION = 1 as const;
export const LIVE_STATUS_FILE_NAME = "live-status.json";
export const DEFAULT_LIVE_STATUS_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_RECENT_COMPLETED_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_LIVE_STATUS_SESSIONS = 32;
export const DEFAULT_MAX_LIVE_STATUS_BYTES = 32 * 1024;
export const MAX_LIVE_STATUS_TITLE_LENGTH = 120;
export const MAX_LIVE_STATUS_PHASE_LENGTH = 32;
export const MAX_LIVE_STATUS_MILESTONE_LENGTH = 200;
export const MAX_LIVE_STATUS_SESSION_ID_LENGTH = 128;
export const MAX_LIVE_STATUS_MESSAGE_LENGTH = 600;

const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;
const MIN_STORED_BYTES = 64;

export type LiveSessionStatus = "running" | "completed" | "failed" | "interrupted";

export interface LiveSessionEntry {
  readonly session_id: string;
  readonly title: string;
  readonly status: LiveSessionStatus;
  readonly phase: string;
  readonly latest_milestone: string;
  readonly updated_at: string;
  readonly cost_usd?: number;
  readonly completed_at?: string;
}

export interface LiveStatusSnapshot {
  readonly schema_version: 1;
  readonly sessions: Record<string, LiveSessionEntry>;
}

/** Minimal handle surface used by the atomic writer (injectable for tests). */
export interface LiveStatusFileHandle {
  writeFile(data: string, encoding: "utf8"): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Filesystem operations used by the async store (injectable for deterministic tests). */
export interface LiveStatusFsOps {
  readonly mkdir: (
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ) => Promise<unknown>;
  readonly open: (path: string, flags: string, mode: number) => Promise<LiveStatusFileHandle>;
  readonly readFile: (path: string, encoding: "utf8") => Promise<string>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly stat: (path: string) => Promise<{ readonly size: number; readonly mtimeMs?: number }>;
  readonly unlink: (path: string) => Promise<void>;
}

export interface LiveStatusStoreOptions {
  /** Entries whose latest timestamp is older than this are discarded. Default: 30 minutes. */
  readonly ttlMs?: number;
  /** Maximum number of stored sessions kept (most recently updated). Default: 32. */
  readonly maxSessions?: number;
  /** Maximum serialized JSON size in bytes. Default: 32 KiB. */
  readonly maxBytes?: number;
  /** Test/ops override for the Windows-safe rename retry backoff. */
  readonly renameRetryDelaysMs?: readonly number[];
  /** Partial filesystem overrides, mainly for deterministic unit tests. */
  readonly fsOps?: Partial<LiveStatusFsOps>;
}

export interface ReadLiveStatusSyncOptions {
  readonly maxBytes?: number;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export interface FormatLiveStatusOptions {
  readonly nowMs?: number;
  readonly ttlMs?: number;
  /**
   * Also include recently completed/failed/interrupted sessions.
   * Default: false — the PreInvocation hook only injects actively running work.
   */
  readonly includeTerminal?: boolean;
  readonly recentCompletedWindowMs?: number;
  /** Maximum total lines in the injected message (default: 3). */
  readonly maxLines?: number;
}

const defaultFsOps: LiveStatusFsOps = {
  mkdir: async (path, options) => mkdir(path, options),
  open: (path, flags, mode) => open(path, flags, mode),
  readFile: (path, encoding) => readFile(path, encoding),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  stat: async (path) => {
    const info = await stat(path);
    return { size: info.size, mtimeMs: info.mtimeMs };
  },
  unlink: (path) => unlink(path),
};

function isErrnoCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  return (error as { readonly code?: unknown }).code === code;
}

function isRetryableRenameError(error: unknown): boolean {
  return isErrnoCode(error, "EPERM") || isErrnoCode(error, "EBUSY") || isErrnoCode(error, "EACCES");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, Math.max(0, ms)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLiveSessionStatus(value: unknown): value is LiveSessionStatus {
  return (
    value === "running" || value === "completed" || value === "failed" || value === "interrupted"
  );
}

function expandDataDir(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/**
 * Mirrors `resolveDefaultDataDir` from `src/preferences.ts` for the hook path.
 * It is intentionally inlined: importing `preferences.ts` pulls zod/config into
 * the `PreInvocation` bundle (verified ~758 KB) and violates the <10 ms goal.
 */
function resolvePlatformDefaultDataDir(env: NodeJS.ProcessEnv): string {
  if (process.platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    if (localAppData !== undefined && localAppData.length > 0) {
      return join(localAppData, "opencode-bridge");
    }
    const appData = env["APPDATA"]?.trim();
    if (appData !== undefined && appData.length > 0) {
      return join(appData, "opencode-bridge");
    }
    return join(homedir(), "AppData", "Local", "opencode-bridge");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "opencode-bridge");
  }
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  if (xdgState !== undefined && xdgState.length > 0) {
    return join(expandDataDir(xdgState), "opencode-bridge");
  }
  return join(homedir(), ".local", "state", "opencode-bridge");
}

/**
 * Resolves the directory holding `live-status.json`.
 *
 * `PLUGIN_DATA` (Antigravity hook environment) wins, followed by the bridge's
 * explicit `OPENCODE_BRIDGE_DATA_DIR` override, then OS-native defaults.
 */
export function resolveLiveStatusDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const pluginData = env["PLUGIN_DATA"]?.trim();
  if (pluginData !== undefined && pluginData.length > 0) {
    return expandDataDir(pluginData);
  }
  const bridgeData = env["OPENCODE_BRIDGE_DATA_DIR"]?.trim();
  if (bridgeData !== undefined && bridgeData.length > 0) {
    return expandDataDir(bridgeData);
  }
  return resolvePlatformDefaultDataDir(env);
}

function clampInteger(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function normalizeNow(nowMs: number | undefined): number {
  return nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function normalizeTtl(ttlMs: number | undefined): number {
  return clampInteger(ttlMs, DEFAULT_LIVE_STATUS_TTL_MS, 0);
}

function normalizeByteCap(maxBytes: number | undefined, minimum = 0): number {
  return clampInteger(maxBytes, DEFAULT_MAX_LIVE_STATUS_BYTES, minimum);
}

function isControlOrUnsafeFormatCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x1f ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    // Zero-width and BOM invisible characters
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    codePoint === 0xfeff ||
    // Unicode bidirectional override / isolate characters (Trojan Source / prompt spoofing)
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

function stripControlCharacters(value: string): string {
  let withoutControls = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    withoutControls += isControlOrUnsafeFormatCodePoint(codePoint) ? " " : character;
  }
  // Newlines/tabs/control/bidi characters must never break the one-line hook contract.
  return withoutControls.replace(/\s+/g, " ").trim();
}

function sanitizeText(
  value: unknown,
  maxLength: number,
  secrets: readonly (string | undefined)[] = [],
): string {
  if (typeof value !== "string" || value.length === 0) return "";
  const redacted = redactSecrets(value, secrets);
  const cleaned = stripControlCharacters(redacted);
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, Math.max(0, maxLength));
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

const LIVE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

function sanitizeSessionId(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = stripControlCharacters(value).slice(0, MAX_LIVE_STATUS_SESSION_ID_LENGTH);
  return LIVE_SESSION_ID_PATTERN.test(cleaned) ? cleaned : "";
}

function parseTimestamp(value: unknown): number {
  if (typeof value !== "string" || value.length === 0) return Number.NaN;
  return Date.parse(value);
}

function normalizeTimestamp(value: unknown, fallbackMs: number | undefined): string | undefined {
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return value;
  return fallbackMs !== undefined && Number.isFinite(fallbackMs)
    ? new Date(fallbackMs).toISOString()
    : undefined;
}

function sanitizeCost(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 1_000_000) / 1_000_000;
}

function sanitizeEntry(
  entry: LiveSessionEntry,
  secrets: readonly (string | undefined)[],
): LiveSessionEntry {
  const sessionId = sanitizeSessionId(entry.session_id);
  if (sessionId.length === 0) {
    throw new Error("LiveSessionEntry.session_id must be a non-empty string");
  }
  const status = isLiveSessionStatus(entry.status) ? entry.status : "running";
  const updatedAt = normalizeTimestamp(entry.updated_at, Date.now());
  if (updatedAt === undefined) {
    throw new Error("LiveSessionEntry.updated_at must be a valid timestamp");
  }
  const completedAt =
    status !== "running" ? normalizeTimestamp(entry.completed_at, undefined) : undefined;
  const cost = sanitizeCost(entry.cost_usd);
  return {
    session_id: sessionId,
    title: sanitizeText(entry.title, MAX_LIVE_STATUS_TITLE_LENGTH, secrets),
    status,
    phase: sanitizeText(entry.phase, MAX_LIVE_STATUS_PHASE_LENGTH, secrets),
    latest_milestone: sanitizeText(
      entry.latest_milestone,
      MAX_LIVE_STATUS_MILESTONE_LENGTH,
      secrets,
    ),
    updated_at: updatedAt,
    ...(cost !== undefined ? { cost_usd: cost } : {}),
    ...(completedAt !== undefined ? { completed_at: completedAt } : {}),
  };
}

function entryFreshnessMs(entry: LiveSessionEntry): number {
  const updated = parseTimestamp(entry.updated_at);
  const completed =
    entry.completed_at !== undefined ? parseTimestamp(entry.completed_at) : Number.NaN;
  const values = [updated, completed].filter((value) => Number.isFinite(value));
  return values.length > 0 ? Math.max(...values) : 0;
}

/** Canonical timestamp for display/window filtering: completion time for terminal entries. */
function entryStatusTimestampMs(entry: LiveSessionEntry): number {
  if (entry.status === "running") return entryFreshnessMs(entry);
  const completed =
    entry.completed_at !== undefined ? parseTimestamp(entry.completed_at) : Number.NaN;
  return Number.isFinite(completed) ? completed : entryFreshnessMs(entry);
}

function snapshotFromEntries(entries: readonly LiveSessionEntry[]): LiveStatusSnapshot {
  const sessions: Record<string, LiveSessionEntry> = {};
  for (const entry of entries) {
    // defineProperty avoids the `__proto__` setter for tampered/crafted files.
    Object.defineProperty(sessions, entry.session_id, {
      value: entry,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { schema_version: LIVE_STATUS_SCHEMA_VERSION, sessions };
}

function serializeSnapshot(snapshot: LiveStatusSnapshot): string {
  return `${JSON.stringify(snapshot)}\n`;
}

function sortByFreshness(entries: readonly LiveSessionEntry[]): LiveSessionEntry[] {
  return [...entries].sort((a, b) => entryFreshnessMs(b) - entryFreshnessMs(a));
}

function capByBytes(entries: readonly LiveSessionEntry[], maxBytes: number): LiveSessionEntry[] {
  const remaining = [...entries];
  while (remaining.length > 0) {
    if (Buffer.byteLength(serializeSnapshot(snapshotFromEntries(remaining)), "utf8") <= maxBytes) {
      return remaining;
    }
    let victimIndex = 0;
    let victimFreshness = Number.POSITIVE_INFINITY;
    for (let index = 0; index < remaining.length; index += 1) {
      const candidate = remaining[index];
      if (candidate === undefined) continue;
      const freshness = entryFreshnessMs(candidate);
      if (freshness < victimFreshness) {
        victimFreshness = freshness;
        victimIndex = index;
      }
    }
    remaining.splice(victimIndex, 1);
  }
  return remaining;
}

function finalizeSnapshot(
  sessions: Readonly<Record<string, LiveSessionEntry>>,
  nowMs: number,
  ttlMs: number,
  maxSessions: number,
  maxBytes: number,
): LiveStatusSnapshot {
  const cutoff = nowMs - ttlMs;
  const fresh = Object.values(sessions).filter((entry) => entryFreshnessMs(entry) >= cutoff);
  const capped = sortByFreshness(fresh).slice(0, maxSessions);
  return snapshotFromEntries(capByBytes(capped, maxBytes));
}

function stripUtf8Bom(value: string): string {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

function parseSnapshot(raw: string, maxSessions: number): LiveStatusSnapshot | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripUtf8Bom(raw));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed["schema_version"] !== LIVE_STATUS_SCHEMA_VERSION) {
    return undefined;
  }
  const rawSessions = parsed["sessions"];
  if (!isRecord(rawSessions)) return undefined;

  const entries: LiveSessionEntry[] = [];
  for (const [key, value] of Object.entries(rawSessions)) {
    if (!isRecord(value)) continue;
    const status = value["status"];
    if (!isLiveSessionStatus(status)) continue;
    const sessionId = sanitizeSessionId(value["session_id"] ?? key);
    if (sessionId.length === 0) continue;
    const updatedAt = normalizeTimestamp(value["updated_at"], undefined);
    if (updatedAt === undefined) continue;
    const completedAt =
      status !== "running" ? normalizeTimestamp(value["completed_at"], undefined) : undefined;
    const cost = sanitizeCost(value["cost_usd"]);
    entries.push({
      session_id: sessionId,
      title: sanitizeText(value["title"], MAX_LIVE_STATUS_TITLE_LENGTH),
      status,
      phase: sanitizeText(value["phase"], MAX_LIVE_STATUS_PHASE_LENGTH),
      latest_milestone: sanitizeText(value["latest_milestone"], MAX_LIVE_STATUS_MILESTONE_LENGTH),
      updated_at: updatedAt,
      ...(cost !== undefined ? { cost_usd: cost } : {}),
      ...(completedAt !== undefined ? { completed_at: completedAt } : {}),
    });
  }
  return snapshotFromEntries(sortByFreshness(entries).slice(0, maxSessions));
}

export function createEmptyLiveStatusSnapshot(): LiveStatusSnapshot {
  return { schema_version: LIVE_STATUS_SCHEMA_VERSION, sessions: {} };
}

/**
 * Fast, never-throwing synchronous reader used by the `PreInvocation` hook.
 * Missing, oversized, malformed and unreadable files all yield an empty snapshot.
 */
export function readLiveStatusSync(
  dataDir: string,
  options: ReadLiveStatusSyncOptions = {},
): LiveStatusSnapshot {
  try {
    const maxBytes = normalizeByteCap(options.maxBytes);
    const nowMs = normalizeNow(options.nowMs);
    const ttlMs = normalizeTtl(options.ttlMs);
    const filePath = join(resolve(dataDir), LIVE_STATUS_FILE_NAME);
    const info = statSync(filePath);
    if (!info.isFile() || info.size > maxBytes) return createEmptyLiveStatusSnapshot();
    const raw = readFileSync(filePath, "utf8");
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      return createEmptyLiveStatusSnapshot();
    }
    const parsed = parseSnapshot(raw, DEFAULT_MAX_LIVE_STATUS_SESSIONS);
    if (parsed === undefined) return createEmptyLiveStatusSnapshot();
    return finalizeSnapshot(
      parsed.sessions,
      nowMs,
      ttlMs,
      DEFAULT_MAX_LIVE_STATUS_SESSIONS,
      maxBytes,
    );
  } catch {
    return createEmptyLiveStatusSnapshot();
  }
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h${remainingMinutes}m` : `${hours}h`;
}

function formatCost(costUsd: number | undefined): string | undefined {
  if (costUsd === undefined) return undefined;
  return `$${costUsd.toFixed(2)}`;
}

const COST_SEGMENT_PATTERN = /\$\d/;

function buildSessionLine(entry: LiveSessionEntry, nowMs: number): string {
  const title = entry.title.length > 0 ? ` ("${entry.title.replaceAll('"', "'")}")` : "";
  const phase = entry.phase.length > 0 ? ` · ${entry.phase}` : "";
  const milestone = entry.latest_milestone.length > 0 ? ` ${entry.latest_milestone}` : "";
  // MilestoneTracker already embeds `· <elapsed> · $<cost>`; appending it again
  // produced lines like `Step 2 · completed · 4s · $0.00 · 8s · $0.00`.
  const cost = COST_SEGMENT_PATTERN.test(entry.latest_milestone)
    ? undefined
    : formatCost(entry.cost_usd);
  const costSuffix = cost !== undefined ? ` · ${cost}` : "";
  const ageSuffix =
    entry.status === "running"
      ? ` (updated ${formatElapsed(nowMs - entryFreshnessMs(entry))} ago)`
      : "";
  return `- ${entry.session_id}${title} [${entry.status}${phase}]${milestone}${costSuffix}${ageSuffix}`;
}

function truncate(value: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  if (value.length <= maxLength) return value;
  if (maxLength === 1) return "…";
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function describeHeader(runningCount: number, completedCount: number): string {
  if (runningCount > 0 && completedCount > 0) {
    return `[OpenCode live status] ${runningCount} active, ${completedCount} recently completed:`;
  }
  if (runningCount > 0) {
    return `[OpenCode live status] ${runningCount} active session${runningCount === 1 ? "" : "s"}:`;
  }
  return `[OpenCode live status] ${completedCount} recently completed session${
    completedCount === 1 ? "" : "s"
  }:`;
}

/**
 * Builds the concise (1–3 line, ≤600 character) system message injected before
 * an Antigravity turn. By default it only reports actively `running` sessions
 * and returns `undefined` when none are active, even if terminal
 * (completed/failed/interrupted) entries are still persisted. Pass
 * `includeTerminal: true` to opt into the recent-terminal view.
 */
export function formatLiveStatusSystemMessage(
  snapshot: LiveStatusSnapshot,
  options: FormatLiveStatusOptions = {},
): string | undefined {
  const nowMs = normalizeNow(options.nowMs);
  const ttlMs = normalizeTtl(options.ttlMs);
  const recentWindowMs = clampInteger(
    options.recentCompletedWindowMs,
    DEFAULT_RECENT_COMPLETED_WINDOW_MS,
    0,
  );
  const maxLines = clampInteger(options.maxLines, 3, 1);
  const activeCutoff = nowMs - ttlMs;
  const completedCutoff = nowMs - recentWindowMs;

  const entries = Object.values(snapshot.sessions);
  const running = entries
    .filter((entry) => entry.status === "running" && entryFreshnessMs(entry) >= activeCutoff)
    .sort((a, b) => entryFreshnessMs(b) - entryFreshnessMs(a));
  if (running.length === 0 && options.includeTerminal !== true) return undefined;

  const completed =
    options.includeTerminal === true
      ? entries
          .filter(
            (entry) =>
              entry.status !== "running" &&
              entryStatusTimestampMs(entry) >= completedCutoff &&
              entryStatusTimestampMs(entry) >= activeCutoff,
          )
          .sort((a, b) => entryStatusTimestampMs(b) - entryStatusTimestampMs(a))
      : [];

  const ordered = [...running, ...completed];
  if (ordered.length === 0) return undefined;

  // The header is one line; the remaining budget is used for session bullets.
  const selected = ordered.slice(0, Math.max(0, maxLines - 1));
  let message = describeHeader(running.length, completed.length);

  for (const entry of selected) {
    const line = buildSessionLine(entry, nowMs);
    const candidate = `${message}\n${line}`;
    if (candidate.length <= MAX_LIVE_STATUS_MESSAGE_LENGTH) {
      message = candidate;
      continue;
    }
    const room = MAX_LIVE_STATUS_MESSAGE_LENGTH - message.length - 1;
    if (room > 1) {
      message = `${message}\n${truncate(line, room)}`;
    }
    break;
  }

  const redacted = redactSecrets(message);
  return truncate(redacted, MAX_LIVE_STATUS_MESSAGE_LENGTH);
}

/**
 * Async snapshot store. Writes are serialized in-process and become visible
 * atomically via temp-file + fsync + rename; readers never observe partial JSON.
 */
export class LiveStatusStore {
  private readonly filePath: string;
  private readonly ttlMs: number;
  private readonly maxSessions: number;
  private readonly maxBytes: number;
  private readonly renameRetryDelaysMs: readonly number[];
  private readonly fsOps: LiveStatusFsOps;
  private readonly usesDefaultFsOps: boolean;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options: LiveStatusStoreOptions = {}) {
    this.filePath = join(resolve(dataDir), LIVE_STATUS_FILE_NAME);
    this.ttlMs = normalizeTtl(options.ttlMs);
    this.maxSessions = clampInteger(options.maxSessions, DEFAULT_MAX_LIVE_STATUS_SESSIONS, 0);
    this.maxBytes = normalizeByteCap(options.maxBytes, MIN_STORED_BYTES);
    this.renameRetryDelaysMs =
      options.renameRetryDelaysMs !== undefined
        ? options.renameRetryDelaysMs.map((ms) => Math.max(0, Math.floor(ms)))
        : [...DEFAULT_RENAME_RETRY_DELAYS_MS];
    this.usesDefaultFsOps = options.fsOps === undefined;
    this.fsOps = {
      mkdir: options.fsOps?.mkdir ?? defaultFsOps.mkdir,
      open: options.fsOps?.open ?? defaultFsOps.open,
      readFile: options.fsOps?.readFile ?? defaultFsOps.readFile,
      rename: options.fsOps?.rename ?? defaultFsOps.rename,
      stat: options.fsOps?.stat ?? defaultFsOps.stat,
      unlink: options.fsOps?.unlink ?? defaultFsOps.unlink,
    };
  }

  getPath(): string {
    return this.filePath;
  }

  async read(): Promise<LiveStatusSnapshot> {
    await this.writeQueue;
    const raw = await this.readSnapshot();
    return finalizeSnapshot(raw.sessions, Date.now(), this.ttlMs, this.maxSessions, this.maxBytes);
  }

  async upsert(
    entry: LiveSessionEntry,
    secrets: readonly (string | undefined)[] = [],
  ): Promise<LiveStatusSnapshot> {
    return this.enqueueWrite(async () => {
      const current = await this.readSnapshot();
      const sanitized = sanitizeEntry(entry, secrets);
      const next = { ...current.sessions, [sanitized.session_id]: sanitized };
      const snapshot = finalizeSnapshot(
        next,
        Date.now(),
        this.ttlMs,
        this.maxSessions,
        this.maxBytes,
      );
      await this.writeSnapshot(snapshot);
      return snapshot;
    });
  }

  async remove(sessionId: string): Promise<LiveStatusSnapshot> {
    return this.enqueueWrite(async () => {
      const current = await this.readSnapshot();
      const target = sanitizeSessionId(sessionId);
      const next = { ...current.sessions };
      if (target.length > 0) {
        delete next[target];
      }
      const snapshot = finalizeSnapshot(
        next,
        Date.now(),
        this.ttlMs,
        this.maxSessions,
        this.maxBytes,
      );
      await this.writeSnapshot(snapshot);
      return snapshot;
    });
  }

  async prune(nowMs?: number): Promise<LiveStatusSnapshot> {
    return this.enqueueWrite(async () => {
      const current = await this.readSnapshot();
      const snapshot = finalizeSnapshot(
        current.sessions,
        normalizeNow(nowMs),
        this.ttlMs,
        this.maxSessions,
        this.maxBytes,
      );
      await this.writeSnapshot(snapshot);
      return snapshot;
    });
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readSnapshot(): Promise<LiveStatusSnapshot> {
    let info: { readonly size: number };
    try {
      info = await this.fsOps.stat(this.filePath);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return createEmptyLiveStatusSnapshot();
      throw error;
    }
    if (info.size > this.maxBytes) return createEmptyLiveStatusSnapshot();

    let raw: string;
    try {
      raw = await this.fsOps.readFile(this.filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return createEmptyLiveStatusSnapshot();
      throw error;
    }
    if (Buffer.byteLength(raw, "utf8") > this.maxBytes) {
      return createEmptyLiveStatusSnapshot();
    }
    const parsed = parseSnapshot(raw, this.maxSessions);
    if (parsed === undefined) return createEmptyLiveStatusSnapshot();
    // No TTL filtering here: read()/upsert()/remove() apply the current clock,
    // while prune(nowMs) must honour the caller-supplied deterministic clock.
    return snapshotFromEntries(capByBytes(Object.values(parsed.sessions), this.maxBytes));
  }

  private async writeSnapshot(snapshot: LiveStatusSnapshot): Promise<void> {
    const contents = serializeSnapshot(snapshot);
    if (this.usesDefaultFsOps) {
      await writeTextFileAtomic(this.filePath, contents, { mode: 0o600, dirMode: 0o700 });
      return;
    }
    await this.fsOps.mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    let handle: LiveStatusFileHandle | undefined;
    try {
      handle = await this.fsOps.open(tmpPath, "w", 0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.renameWithRetry(tmpPath);
    } catch (error) {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined);
      }
      await this.fsOps.unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  private async renameWithRetry(tmpPath: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.fsOps.rename(tmpPath, this.filePath);
        return;
      } catch (error) {
        if (!isRetryableRenameError(error) || attempt >= this.renameRetryDelaysMs.length) {
          throw error;
        }
        await delay(this.renameRetryDelaysMs[attempt] ?? 0);
      }
    }
  }
}
