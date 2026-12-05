import type { LogLevel } from "./config.js";
import { redactSecrets } from "./secrets.js";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

export interface Logger {
  error(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly getSecrets?: () => readonly (string | undefined)[];
  readonly write?: (line: string) => void;
}

const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|token|secret|authorization|(?:x[-_])?api[-_]?key|apikey|cookie|set[-_]?cookie|private[-_]?key|client[-_]?secret|access[-_]?token|refresh[-_]?token)$/i;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

function sanitizeMeta(
  value: unknown,
  secrets: readonly (string | undefined)[],
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      return value.map((item) => sanitizeMeta(item, secrets, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (isSensitiveKey(k)) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = sanitizeMeta(v, secrets, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

/**
 * Serializes log metadata without ever throwing (circular refs, BigInt, throwing getters).
 * Falls back to a fixed marker if JSON.stringify still cannot produce a string.
 */
function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    const serialized = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return item.toString();
      if (item !== null && typeof item === "object") {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    });
    return serialized ?? "null";
  } catch {
    return '"[unserializable metadata]"';
  }
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_PRIORITY[options.level];
  const write =
    options.write ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  const log = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LEVEL_PRIORITY[level] > threshold) return;
    try {
      const secrets = options.getSecrets ? options.getSecrets() : [];
      const safeMessage = redactSecrets(message, secrets);
      const timestamp = new Date().toISOString();
      let suffix = "";
      if (meta && Object.keys(meta).length > 0) {
        const safeMeta = sanitizeMeta(meta, secrets);
        suffix = ` ${safeStringify(safeMeta)}`;
      }
      write(`[${timestamp}] [${level.toUpperCase()}] [opencode-bridge] ${safeMessage}${suffix}`);
    } catch {
      // Logging must never throw, especially inside catch/uncaughtException handlers.
      try {
        write(
          `[${new Date().toISOString()}] [${level.toUpperCase()}] [opencode-bridge] [log entry could not be serialized]`,
        );
      } catch {
        // Give up silently: a failing writer cannot be reported anywhere else.
      }
    }
  };

  return {
    error: (msg, meta) => log("error", msg, meta),
    warn: (msg, meta) => log("warn", msg, meta),
    info: (msg, meta) => log("info", msg, meta),
    debug: (msg, meta) => log("debug", msg, meta),
  };
}
