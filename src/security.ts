import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BridgeConfig, PermissionMode } from "./config.js";

export interface ParsedModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface SessionPermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface RuntimePermissionDecision {
  readonly decision: "once" | "reject";
  readonly reason: string;
}

export const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]{4,128}$/;

export function assertValidSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid session_id "${sessionId}". Expected an explicit OpenCode session ID starting with "ses_".`,
    );
  }
  return trimmed;
}

export async function resolveAndValidateCwd(cwd: string): Promise<string> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }
  const absolutePath = resolve(trimmed);
  let info;
  try {
    info = await stat(absolutePath);
  } catch {
    throw new Error(`Directory does not exist or is not accessible: ${absolutePath}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Path is not a directory: ${absolutePath}`);
  }
  return absolutePath;
}

/**
 * Parses `provider/model` or `provider/model#variant`.
 * Splits ONLY on the first `/` so model IDs containing slashes
 * (e.g. `github-copilot/org/team/model-name`) are preserved intact.
 */
export function parseModelSpec(spec: string): ParsedModelRef {
  const trimmed = spec.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0 || slashIndex === trimmed.length - 1) {
    throw new Error(
      `Invalid model "${spec}". Expected "provider/model" or "provider/model#variant".`,
    );
  }

  const providerID = trimmed.slice(0, slashIndex).trim();
  const remainder = trimmed.slice(slashIndex + 1).trim();
  const hashIndex = remainder.indexOf("#");

  let id = remainder;
  let variant: string | undefined;

  if (hashIndex !== -1) {
    id = remainder.slice(0, hashIndex).trim();
    const rawVariant = remainder.slice(hashIndex + 1).trim();
    if (rawVariant.length === 0) {
      throw new Error(`Invalid model "${spec}": empty variant after "#".`);
    }
    variant = rawVariant;
  }

  if (providerID.length === 0 || id.length === 0) {
    throw new Error(
      `Invalid model "${spec}". Expected "provider/model" or "provider/model#variant".`,
    );
  }

  return variant !== undefined ? { providerID, id, variant } : { providerID, id };
}

export function formatModelRef(
  ref:
    | { readonly providerID: string; readonly id: string; readonly variant?: string | undefined }
    | undefined,
): string | undefined {
  if (!ref) return undefined;
  const base = `${ref.providerID}/${ref.id}`;
  return ref.variant && ref.variant.length > 0 ? `${base}#${ref.variant}` : base;
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function matchesModelPattern(modelSpec: string, pattern: string): boolean {
  const regex = globToRegExp(pattern.trim());
  const normalized = modelSpec.trim();
  if (regex.test(normalized)) return true;
  const hashIndex = normalized.indexOf("#");
  if (hashIndex !== -1) {
    return regex.test(normalized.slice(0, hashIndex));
  }
  return false;
}

export function isModelAllowed(
  modelSpec: string,
  policy: Pick<BridgeConfig, "allowedModels" | "blockedModels">,
): boolean {
  if (policy.blockedModels.some((pattern) => matchesModelPattern(modelSpec, pattern))) {
    return false;
  }
  if (policy.allowedModels.length > 0) {
    return policy.allowedModels.some((pattern) => matchesModelPattern(modelSpec, pattern));
  }
  return true;
}

export function assertModelAllowed(
  modelSpec: string,
  policy: Pick<BridgeConfig, "allowedModels" | "blockedModels">,
): void {
  if (!isModelAllowed(modelSpec, policy)) {
    throw new Error(
      `Model "${modelSpec}" is not permitted by the configured OPENCODE_ALLOWED_MODELS / OPENCODE_BLOCKED_MODELS policy.`,
    );
  }
}

const MODE_RANK: Record<PermissionMode, number> = {
  readonly: 0,
  safe: 1,
  auto: 2,
};

export function resolveEffectivePermissionMode(
  serverMode: PermissionMode,
  requested?: "safe" | "readonly",
): PermissionMode {
  if (requested === undefined) return serverMode;
  if (MODE_RANK[requested] > MODE_RANK[serverMode]) {
    throw new Error(
      `Requested permission_mode "${requested}" exceeds server policy OPENCODE_PERMISSION_MODE="${serverMode}".`,
    );
  }
  return requested;
}

/**
 * Infers whether an existing OpenCode session was created in `readonly` mode
 * from its persisted `permissions` ruleset, so server restarts never downgrade it.
 */
export function inferSessionPermissionMode(
  permissions: readonly SessionPermissionRule[] | undefined,
  fallbackMode: PermissionMode,
): PermissionMode {
  if (!permissions || permissions.length === 0) return fallbackMode;
  const deniedWildcards = new Set(
    permissions
      .filter((r) => r.effect === "deny" && r.resource === "*")
      .map((r) => r.action.toLowerCase()),
  );
  if (
    deniedWildcards.has("edit") &&
    deniedWildcards.has("shell") &&
    deniedWildcards.has("execute")
  ) {
    return "readonly";
  }
  return fallbackMode;
}

const SENSITIVE_RESOURCE_PATTERNS = [
  /(^|[/\\])\.env($|\.(?!example$).*)/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|[/\\])id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /(^|[/\\])\.ssh([/\\]|$)/i,
  /(^|[/\\])\.aws[/\\]credentials$/i,
  /(^|[/\\])\.npmrc$/i,
  /(^|[/\\])\.netrc$/i,
];

const DANGEROUS_SHELL_PATTERNS = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/i,
  /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(\s|$)/i,
  /\bgit\s+push\b[^\n]*(--force|-f)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;/,
];

const ALWAYS_BLOCKED_ACTIONS = new Set(["question", "browser"]);
const WRITE_OR_EXEC_ACTIONS = new Set(["edit", "shell", "execute"]);

/**
 * Returns OpenCode's approved system temp directory prefixes (portable across macOS & Linux)
 * so headless runs can read/write OpenCode's own temp build logs while all other external
 * directories remain denied.
 */
export function getApprovedTempDirPrefixes(): string[] {
  const roots = new Set<string>();
  const rawTmp = tmpdir().replace(/\/+$/, "");
  if (rawTmp.length > 0) {
    roots.add(rawTmp);
    try {
      roots.add(realpathSync(rawTmp).replace(/\/+$/, ""));
    } catch {
      // ignore if tmpdir cannot be resolved
    }
  }
  roots.add("/tmp");
  try {
    roots.add(realpathSync("/tmp").replace(/\/+$/, ""));
  } catch {
    // ignore on platforms without /tmp
  }

  const prefixes = new Set<string>();
  for (const root of roots) {
    prefixes.add(join(root, "opencode").replace(/\\/g, "/"));
  }
  return [...prefixes];
}

export function isApprovedOpenCodeTempPath(resourcePath: string): boolean {
  const normalized = resourcePath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.length === 0) return false;
  if (normalized.includes("..")) return false;
  return getApprovedTempDirPrefixes().some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/**
 * Builds deterministic OpenCode 2.x session permissions so headless sessions
 * never hang waiting for interactive UI approvals or read local secrets.
 */
export function buildSessionPermissions(mode: PermissionMode): SessionPermissionRule[] {
  const rules: SessionPermissionRule[] = [
    // Never block headless execution waiting for interactive questions or browser actions
    { action: "question", resource: "*", effect: "deny" },
    { action: "browser", resource: "*", effect: "deny" },
    // Deny arbitrary external directories, but allow OpenCode's own temp log directory
    { action: "external_directory", resource: "*", effect: "deny" },
    ...getApprovedTempDirPrefixes().flatMap((prefix) => [
      { action: "external_directory", resource: prefix, effect: "allow" as const },
      { action: "external_directory", resource: `${prefix}/*`, effect: "allow" as const },
    ]),
    // Protect local secrets while still allowing .env.example templates
    { action: "read", resource: "*.env", effect: "deny" },
    { action: "read", resource: "*.env.*", effect: "deny" },
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "read", resource: "*.pem", effect: "deny" },
    { action: "read", resource: "*.key", effect: "deny" },
    { action: "read", resource: "*id_rsa*", effect: "deny" },
    { action: "read", resource: "*id_ed25519*", effect: "deny" },
  ];

  if (mode === "safe" || mode === "readonly") {
    rules.push({ action: "skill", resource: "*@sha256:*", effect: "deny" });
  }

  if (mode === "readonly") {
    rules.push(
      { action: "edit", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "deny" },
      { action: "execute", resource: "*", effect: "deny" },
    );
  }

  return rules;
}

export function evaluateRuntimePermission(
  request: { readonly action: string; readonly resources: readonly string[] },
  mode: PermissionMode,
): RuntimePermissionDecision {
  const action = request.action.toLowerCase();

  if (ALWAYS_BLOCKED_ACTIONS.has(action)) {
    return {
      decision: "reject",
      reason: `Action "${request.action}" is disabled in headless mode.`,
    };
  }

  for (const resource of request.resources) {
    if (SENSITIVE_RESOURCE_PATTERNS.some((pattern) => pattern.test(resource))) {
      return {
        decision: "reject",
        reason: `Access to sensitive resource "${resource}" is blocked by opencode-bridge security policy.`,
      };
    }
    if (
      (action === "shell" || action === "execute") &&
      DANGEROUS_SHELL_PATTERNS.some((pattern) => pattern.test(resource))
    ) {
      return {
        decision: "reject",
        reason: `Potentially destructive shell command blocked by opencode-bridge security policy.`,
      };
    }
  }

  if (action === "external_directory") {
    if (
      mode !== "readonly" &&
      request.resources.length > 0 &&
      request.resources.every((res) => isApprovedOpenCodeTempPath(res))
    ) {
      return {
        decision: "once",
        reason: "Approved access to OpenCode temporary directory.",
      };
    }
    return {
      decision: "reject",
      reason: `Action "${request.action}" outside the workspace is blocked in headless mode.`,
    };
  }

  if (mode === "readonly" && WRITE_OR_EXEC_ACTIONS.has(action)) {
    return {
      decision: "reject",
      reason: `Action "${request.action}" is blocked in readonly permission mode.`,
    };
  }

  if (mode === "auto") {
    return {
      decision: "once",
      reason: `Approved once under OPENCODE_PERMISSION_MODE=auto.`,
    };
  }

  return {
    decision: "reject",
    reason: `Unexpected approval request for "${request.action}" rejected under headless "${mode}" policy to prevent hanging.`,
  };
}
