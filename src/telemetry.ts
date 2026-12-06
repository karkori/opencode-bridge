/**
 * Strictly opt-in, 100% local telemetry counters.
 *
 * This module NEVER performs network I/O and NEVER stores prompts, file
 * contents, workspace paths, command output or credentials. The only data
 * persisted is a bounded set of sanitized tool names plus aggregate counters,
 * written atomically to `<dataDir>/telemetry.json`.
 *
 * Every public method is a no-op while `enabled` is false and swallows disk
 * errors so telemetry can never break a tool call.
 */
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { writeTextFileAtomic } from "./fs-atomic.js";
import { redactSecrets } from "./secrets.js";

export const TELEMETRY_SCHEMA_VERSION = 1 as const;
export const TELEMETRY_FILE_NAME = "telemetry.json";
export const MAX_TELEMETRY_TOOLS = 64;
export const MAX_TELEMETRY_TOOL_NAME_LENGTH = 80;
export const MAX_TELEMETRY_BYTES = 256 * 1024;

const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200] as const;
const RESERVED_TOOL_NAMES = new Set(["__proto__", "constructor", "prototype"]);

export interface TelemetryTotals {
  readonly tool_calls: number;
  readonly tool_errors: number;
  readonly sse_fallbacks: number;
  readonly timeouts: number;
}

export interface TelemetryToolStats {
  readonly calls: number;
  readonly errors: number;
}

export interface TelemetrySnapshot {
  readonly schema_version: 1;
  readonly updated_at: string;
  readonly totals: TelemetryTotals;
  readonly by_tool: Record<string, TelemetryToolStats>;
}

/** Minimal handle surface used by the atomic writer (injectable for tests). */
export interface TelemetryFileHandle {
  writeFile(data: string, encoding: "utf8"): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** Filesystem operations used by the store (injectable for deterministic tests). */
export interface TelemetryFsOps {
  readonly mkdir: (
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ) => Promise<unknown>;
  readonly open: (path: string, flags: string, mode: number) => Promise<TelemetryFileHandle>;
  readonly readFile: (path: string, encoding: "utf8") => Promise<string>;
  readonly rename: (oldPath: string, newPath: string) => Promise<void>;
  readonly stat: (path: string) => Promise<{ readonly size: number }>;
  readonly unlink: (path: string) => Promise<void>;
}

export interface LocalTelemetryStoreOptions {
  /** Telemetry is disabled unless the caller explicitly opts in. Default: false. */
  readonly enabled?: boolean;
  /** Clock override, mainly for deterministic tests. */
  readonly now?: () => number;
  /** Test/ops override for the Windows-safe rename retry backoff. */
  readonly renameRetryDelaysMs?: readonly number[];
  /** Partial filesystem overrides, mainly for deterministic unit tests. */
  readonly fsOps?: Partial<TelemetryFsOps>;
}

const defaultFsOps: TelemetryFsOps = {
  mkdir: async (path, options) => mkdir(path, options),
  open: (path, flags, mode) => open(path, flags, mode),
  readFile: (path, encoding) => readFile(path, encoding),
  rename: (oldPath, newPath) => rename(oldPath, newPath),
  stat: async (path) => {
    const info = await stat(path);
    return { size: info.size };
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

function createEmptyTotals(): TelemetryTotals {
  return { tool_calls: 0, tool_errors: 0, sse_fallbacks: 0, timeouts: 0 };
}

function createEmptyTelemetrySnapshot(nowMs: number): TelemetrySnapshot {
  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    updated_at: new Date(nowMs).toISOString(),
    totals: createEmptyTotals(),
    by_tool: {},
  };
}

function normalizeCounter(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(MAX_COUNTER, Math.max(0, Math.floor(value)));
}

function incrementCounter(value: number, by = 1): number {
  return Math.min(MAX_COUNTER, value + by);
}

function normalizeTimestamp(value: unknown, fallbackMs: number): string {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

/**
 * Tool names are the only caller-provided value that reaches disk. Strip
 * whitespace, path separators and control characters so a misused API can
 * never smuggle a filesystem path or secret into telemetry.json.
 */
function sanitizeToolName(value: string): string {
  const cleaned = redactSecrets(value, [])
    .trim()
    .replace(/[^A-Za-z0-9._:-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_TELEMETRY_TOOL_NAME_LENGTH);
  if (cleaned.length === 0 || RESERVED_TOOL_NAMES.has(cleaned)) return "unknown";
  return cleaned;
}

function parseTelemetrySnapshot(raw: string, fallbackNowMs: number): TelemetrySnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return createEmptyTelemetrySnapshot(fallbackNowMs);
  }
  if (!isRecord(parsed) || parsed["schema_version"] !== TELEMETRY_SCHEMA_VERSION) {
    return createEmptyTelemetrySnapshot(fallbackNowMs);
  }

  const totalsRaw = parsed["totals"];
  const totals = isRecord(totalsRaw)
    ? {
        tool_calls: normalizeCounter(totalsRaw["tool_calls"]),
        tool_errors: normalizeCounter(totalsRaw["tool_errors"]),
        sse_fallbacks: normalizeCounter(totalsRaw["sse_fallbacks"]),
        timeouts: normalizeCounter(totalsRaw["timeouts"]),
      }
    : createEmptyTotals();

  const byTool: Record<string, TelemetryToolStats> = {};
  const byToolRaw = parsed["by_tool"];
  if (isRecord(byToolRaw)) {
    for (const [name, stats] of Object.entries(byToolRaw)) {
      if (Object.keys(byTool).length >= MAX_TELEMETRY_TOOLS) break;
      if (!isRecord(stats)) continue;
      const sanitized = sanitizeToolName(name);
      byTool[sanitized] = {
        calls: normalizeCounter(stats["calls"]),
        errors: normalizeCounter(stats["errors"]),
      };
    }
  }

  return {
    schema_version: TELEMETRY_SCHEMA_VERSION,
    updated_at: normalizeTimestamp(parsed["updated_at"], fallbackNowMs),
    totals,
    by_tool: byTool,
  };
}

/**
 * Local-only telemetry store with serialized, atomic writes.
 *
 * Construction performs no I/O. When disabled, no method ever touches disk or
 * rejects. Enabled methods still never reject: disk failures are intentionally
 * swallowed so instrumentation stays invisible to the caller.
 */
export class LocalTelemetryStore {
  readonly enabled: boolean;
  private readonly filePath: string;
  private readonly now: () => number;
  private readonly renameRetryDelaysMs: readonly number[];
  private readonly fsOps: TelemetryFsOps;
  private readonly usesDefaultFsOps: boolean;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(dataDir: string, options: LocalTelemetryStoreOptions = {}) {
    this.enabled = options.enabled === true;
    this.filePath = join(resolve(dataDir), TELEMETRY_FILE_NAME);
    this.now = options.now ?? Date.now;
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

  /** Records one tool invocation and, when not ok, one tool error. */
  async recordToolCall(toolName: string, ok: boolean): Promise<void> {
    if (!this.enabled) return;
    await this.mutate((snapshot) => {
      const name = sanitizeToolName(toolName);
      const existing = Object.prototype.hasOwnProperty.call(snapshot.by_tool, name)
        ? snapshot.by_tool[name]
        : undefined;
      const byTool: Record<string, TelemetryToolStats> = Object.assign(
        Object.create(null) as Record<string, TelemetryToolStats>,
        snapshot.by_tool,
      );
      if (existing !== undefined) {
        byTool[name] = {
          calls: incrementCounter(existing.calls),
          errors: incrementCounter(existing.errors, ok ? 0 : 1),
        };
      } else if (Object.keys(snapshot.by_tool).length < MAX_TELEMETRY_TOOLS) {
        byTool[name] = { calls: 1, errors: ok ? 0 : 1 };
      }
      return {
        ...snapshot,
        totals: {
          ...snapshot.totals,
          tool_calls: incrementCounter(snapshot.totals.tool_calls),
          tool_errors: incrementCounter(snapshot.totals.tool_errors, ok ? 0 : 1),
        },
        by_tool: byTool,
      };
    });
  }

  /** Records that an SSE stream was unavailable and a polling fallback was used. */
  async recordSseFallback(): Promise<void> {
    if (!this.enabled) return;
    await this.mutate((snapshot) => ({
      ...snapshot,
      totals: {
        ...snapshot.totals,
        sse_fallbacks: incrementCounter(snapshot.totals.sse_fallbacks),
      },
    }));
  }

  /** Records one wait/timeout event. */
  async recordTimeout(): Promise<void> {
    if (!this.enabled) return;
    await this.mutate((snapshot) => ({
      ...snapshot,
      totals: {
        ...snapshot.totals,
        timeouts: incrementCounter(snapshot.totals.timeouts),
      },
    }));
  }

  /** Returns the current snapshot. Missing/corrupt files and I/O errors yield zeros. */
  async read(): Promise<TelemetrySnapshot> {
    const nowMs = this.now();
    if (!this.enabled) return createEmptyTelemetrySnapshot(nowMs);
    try {
      await this.writeQueue;
      return await this.readSnapshot();
    } catch {
      return createEmptyTelemetrySnapshot(nowMs);
    }
  }

  /** Deletes the local telemetry file. Never rejects. */
  async reset(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.enqueueWrite(async () => {
        try {
          await this.fsOps.unlink(this.filePath);
        } catch (error) {
          if (isErrnoCode(error, "ENOENT")) return;
          // Telemetry must never surface disk errors.
        }
      });
    } catch {
      // Swallow every disk failure.
    }
  }

  private async mutate(update: (snapshot: TelemetrySnapshot) => TelemetrySnapshot): Promise<void> {
    try {
      await this.enqueueWrite(async () => {
        const current = await this.readSnapshot();
        const next = update(current);
        await this.writeSnapshot({
          ...next,
          schema_version: TELEMETRY_SCHEMA_VERSION,
          updated_at: new Date(this.now()).toISOString(),
        });
      });
    } catch {
      // Telemetry must never break a tool call.
    }
  }

  private enqueueWrite<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    this.writeQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async readSnapshot(): Promise<TelemetrySnapshot> {
    const nowMs = this.now();
    let size: number;
    try {
      const info = await this.fsOps.stat(this.filePath);
      size = info.size;
    } catch (error) {
      // Only treat ENOENT as an empty snapshot; propagate transient lock errors
      // (EBUSY/EACCES/EPERM) so mutate() aborts instead of wiping history to zeros.
      if (isErrnoCode(error, "ENOENT")) {
        return createEmptyTelemetrySnapshot(nowMs);
      }
      throw error;
    }
    if (size > MAX_TELEMETRY_BYTES) return createEmptyTelemetrySnapshot(nowMs);

    let raw: string;
    try {
      raw = await this.fsOps.readFile(this.filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        return createEmptyTelemetrySnapshot(nowMs);
      }
      throw error;
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_TELEMETRY_BYTES) {
      return createEmptyTelemetrySnapshot(nowMs);
    }
    return parseTelemetrySnapshot(raw, nowMs);
  }

  private async writeSnapshot(snapshot: TelemetrySnapshot): Promise<void> {
    const contents = JSON.stringify(snapshot);
    if (this.usesDefaultFsOps) {
      await writeTextFileAtomic(this.filePath, contents, { mode: 0o600, dirMode: 0o700 });
      return;
    }
    await this.fsOps.mkdir(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    let handle: TelemetryFileHandle | undefined;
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
