import { type LogLevel, redactSecrets } from "./config.js";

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

const SENSITIVE_KEYS = new Set([
  "password",
  "token",
  "secret",
  "authorization",
  "apikey",
  "api_key",
  "cookie",
]);

function sanitizeMeta(value: unknown, secrets: readonly (string | undefined)[]): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeMeta(item, secrets));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeMeta(v, secrets);
      }
    }
    return out;
  }
  return value;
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
    const secrets = options.getSecrets ? options.getSecrets() : [];
    const safeMessage = redactSecrets(message, secrets);
    const timestamp = new Date().toISOString();
    let suffix = "";
    if (meta && Object.keys(meta).length > 0) {
      const safeMeta = sanitizeMeta(meta, secrets);
      suffix = ` ${JSON.stringify(safeMeta)}`;
    }
    write(`[${timestamp}] [${level.toUpperCase()}] [opencode-bridge] ${safeMessage}${suffix}`);
  };

  return {
    error: (msg, meta) => log("error", msg, meta),
    warn: (msg, meta) => log("warn", msg, meta),
    info: (msg, meta) => log("info", msg, meta),
    debug: (msg, meta) => log("debug", msg, meta),
  };
}
