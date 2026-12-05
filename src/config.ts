import { resolve } from "node:path";
import { z } from "zod";

export { SecretRegistry, redactSecrets } from "./secrets.js";

export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export const PERMISSION_MODES = ["safe", "readonly", "auto"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export interface BridgeConfig {
  readonly baseUrl: string | undefined;
  readonly username: string;
  readonly password: string | undefined;
  readonly serviceFile: string | undefined;
  readonly autoStart: boolean;
  readonly allowedModels: readonly string[];
  readonly blockedModels: readonly string[];
  readonly permissionMode: PermissionMode;
  readonly allowedRoots: readonly string[];
  readonly allowRemote: boolean;
  readonly promptTimeoutMs: number;
  readonly maxDiffChars: number;
  readonly maxMessageChars: number;
  readonly logLevel: LogLevel;
}

const DEFAULT_PROMPT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_DIFF_CHARS = 12_000;
const DEFAULT_MAX_MESSAGE_CHARS = 8_000;

function parseCommaList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseBoolean(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`Invalid boolean value: "${raw}"`);
}

function parsePositiveInt(
  raw: string | undefined,
  name: string,
  defaultValue: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") return defaultValue;
  const normalized = raw.trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

const envSchema = z.object({
  OPENCODE_BASE_URL: z.string().trim().optional(),
  OPENCODE_USERNAME: z.string().trim().optional(),
  OPENCODE_PASSWORD: z.string().optional(),
  OPENCODE_SERVICE_FILE: z.string().trim().optional(),
  OPENCODE_AUTO_START: z.string().optional(),
  OPENCODE_ALLOWED_MODELS: z.string().optional(),
  OPENCODE_BLOCKED_MODELS: z.string().optional(),
  OPENCODE_PERMISSION_MODE: z.enum(PERMISSION_MODES).optional(),
  OPENCODE_ALLOWED_ROOTS: z.string().optional(),
  OPENCODE_ALLOW_REMOTE: z.string().optional(),
  OPENCODE_PROMPT_TIMEOUT_MS: z.string().optional(),
  OPENCODE_MAX_DIFF_CHARS: z.string().optional(),
  OPENCODE_MAX_MESSAGE_CHARS: z.string().optional(),
  OPENCODE_LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
});

function normalizeOptionalString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeLowercaseOptionalString(value: string | undefined): string | undefined {
  return normalizeOptionalString(value)?.toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): BridgeConfig {
  const cleanedEnv: Record<string, string | undefined> = {
    OPENCODE_BASE_URL: normalizeOptionalString(env["OPENCODE_BASE_URL"]),
    OPENCODE_USERNAME: normalizeOptionalString(env["OPENCODE_USERNAME"]),
    OPENCODE_PASSWORD:
      env["OPENCODE_PASSWORD"] !== undefined && env["OPENCODE_PASSWORD"].length > 0
        ? env["OPENCODE_PASSWORD"]
        : undefined,
    OPENCODE_SERVICE_FILE: normalizeOptionalString(env["OPENCODE_SERVICE_FILE"]),
    OPENCODE_AUTO_START: env["OPENCODE_AUTO_START"],
    OPENCODE_ALLOWED_MODELS: env["OPENCODE_ALLOWED_MODELS"],
    OPENCODE_BLOCKED_MODELS: env["OPENCODE_BLOCKED_MODELS"],
    OPENCODE_PERMISSION_MODE: normalizeLowercaseOptionalString(env["OPENCODE_PERMISSION_MODE"]),
    OPENCODE_ALLOWED_ROOTS: env["OPENCODE_ALLOWED_ROOTS"],
    OPENCODE_ALLOW_REMOTE: env["OPENCODE_ALLOW_REMOTE"],
    OPENCODE_PROMPT_TIMEOUT_MS: env["OPENCODE_PROMPT_TIMEOUT_MS"],
    OPENCODE_MAX_DIFF_CHARS: env["OPENCODE_MAX_DIFF_CHARS"],
    OPENCODE_MAX_MESSAGE_CHARS: env["OPENCODE_MAX_MESSAGE_CHARS"],
    OPENCODE_LOG_LEVEL: normalizeLowercaseOptionalString(env["OPENCODE_LOG_LEVEL"]),
  };

  const parsed = envSchema.parse(cleanedEnv);

  let baseUrl: string | undefined;
  if (parsed.OPENCODE_BASE_URL !== undefined) {
    let url: URL;
    try {
      url = new URL(parsed.OPENCODE_BASE_URL);
    } catch {
      throw new Error("OPENCODE_BASE_URL must be a valid http(s) URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("OPENCODE_BASE_URL must use http:// or https://");
    }
    baseUrl = url.toString().replace(/\/+$/, "");
  }

  return {
    baseUrl,
    username: parsed.OPENCODE_USERNAME ?? "opencode",
    password: parsed.OPENCODE_PASSWORD,
    serviceFile: parsed.OPENCODE_SERVICE_FILE,
    autoStart: parseBoolean(parsed.OPENCODE_AUTO_START, false),
    allowedModels: parseCommaList(parsed.OPENCODE_ALLOWED_MODELS),
    blockedModels: parseCommaList(parsed.OPENCODE_BLOCKED_MODELS),
    permissionMode: parsed.OPENCODE_PERMISSION_MODE ?? "safe",
    allowedRoots: parseCommaList(parsed.OPENCODE_ALLOWED_ROOTS).map((root) => resolve(root)),
    allowRemote: parseBoolean(parsed.OPENCODE_ALLOW_REMOTE, false),
    promptTimeoutMs: parsePositiveInt(
      parsed.OPENCODE_PROMPT_TIMEOUT_MS,
      "OPENCODE_PROMPT_TIMEOUT_MS",
      DEFAULT_PROMPT_TIMEOUT_MS,
      5_000,
      540_000,
    ),
    maxDiffChars: parsePositiveInt(
      parsed.OPENCODE_MAX_DIFF_CHARS,
      "OPENCODE_MAX_DIFF_CHARS",
      DEFAULT_MAX_DIFF_CHARS,
      1_000,
      200_000,
    ),
    maxMessageChars: parsePositiveInt(
      parsed.OPENCODE_MAX_MESSAGE_CHARS,
      "OPENCODE_MAX_MESSAGE_CHARS",
      DEFAULT_MAX_MESSAGE_CHARS,
      500,
      100_000,
    ),
    logLevel: parsed.OPENCODE_LOG_LEVEL ?? "info",
  };
}
