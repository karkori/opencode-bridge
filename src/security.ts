import { realpathSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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

export interface CwdValidationOptions {
  readonly allowedRoots?: readonly string[];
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

function isUncPath(pathValue: string): boolean {
  if (pathValue.startsWith("\\\\")) return true;
  return process.platform === "win32" && pathValue.startsWith("//");
}

function hasWindowsAlternateDataStream(pathValue: string): boolean {
  if (/^[A-Za-z]:/.test(pathValue)) {
    // Skip the drive prefix; any remaining colon denotes an NTFS ADS.
    return pathValue.slice(2).includes(":");
  }
  return process.platform === "win32" && pathValue.includes(":");
}

function isSensitiveDirectory(directoryPath: string): boolean {
  const segments = directoryPath
    .split(/[/\\]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
  return segments.some(
    (segment) => segment === ".ssh" || segment === ".aws" || segment === ".gnupg",
  );
}

function comparisonNormalize(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isPathWithin(childPath: string, rootPath: string): boolean {
  const child = comparisonNormalize(childPath);
  const root = comparisonNormalize(rootPath);
  const rel = relative(root, child);
  if (rel === "") return true;
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function canonicalizeRoot(rootPath: string): Promise<string> {
  const absolute = resolve(rootPath);
  try {
    return await realpath(absolute);
  } catch {
    return absolute;
  }
}

/**
 * Resolves a user-supplied `cwd` to its canonical real path, rejecting network
 * shares, NTFS alternate data streams, filesystem roots and — when
 * `allowedRoots` is configured — paths outside those roots. Symlinks are
 * followed before the containment check so a link cannot escape the policy.
 */
export async function resolveAndValidateCwd(
  cwd: string,
  options: CwdValidationOptions | readonly string[] = {},
): Promise<string> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }
  if (isUncPath(trimmed)) {
    throw new Error("cwd must not be a Windows UNC network path.");
  }
  if (hasWindowsAlternateDataStream(trimmed)) {
    throw new Error(
      'cwd must not use Windows Alternate Data Streams (":" after the drive prefix).',
    );
  }

  const absolutePath = resolve(trimmed);
  if (isUncPath(absolutePath)) {
    throw new Error("cwd must not be a Windows UNC network path.");
  }
  if (hasWindowsAlternateDataStream(absolutePath)) {
    throw new Error(
      'cwd must not use Windows Alternate Data Streams (":" after the drive prefix).',
    );
  }
  if (absolutePath === parse(absolutePath).root) {
    throw new Error(`cwd must be a project directory, not a filesystem root: ${absolutePath}`);
  }

  try {
    await lstat(absolutePath);
  } catch {
    throw new Error(`Directory does not exist or is not accessible: ${absolutePath}`);
  }

  let realPath: string;
  try {
    realPath = await realpath(absolutePath);
  } catch {
    throw new Error(`Directory does not exist or is not accessible: ${absolutePath}`);
  }

  const normalizedReal =
    process.platform === "win32" && realPath.startsWith("\\\\?\\")
      ? realPath.startsWith("\\\\?\\UNC\\")
        ? `\\\\${realPath.slice("\\\\?\\UNC\\".length)}`
        : realPath.slice("\\\\?\\".length)
      : realPath;

  if (isUncPath(normalizedReal)) {
    throw new Error("cwd must not be a Windows UNC network path.");
  }
  if (hasWindowsAlternateDataStream(normalizedReal)) {
    throw new Error(
      'cwd must not use Windows Alternate Data Streams (":" after the drive prefix).',
    );
  }
  if (normalizedReal === parse(normalizedReal).root) {
    throw new Error(`cwd must be a project directory, not a filesystem root: ${normalizedReal}`);
  }

  let info;
  try {
    info = await stat(realPath);
  } catch {
    throw new Error(`Directory does not exist or is not accessible: ${absolutePath}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Path is not a directory: ${realPath}`);
  }
  if (isSensitiveDirectory(normalizedReal)) {
    throw new Error(`cwd must not point inside a secrets directory: ${realPath}`);
  }

  const allowedRoots: readonly string[] = Array.isArray(options)
    ? (options as readonly string[])
    : ((options as CwdValidationOptions).allowedRoots ?? []);
  const roots = allowedRoots.filter((root) => root.trim().length > 0);
  if (roots.length > 0) {
    const canonicalRoots = await Promise.all(roots.map((root) => canonicalizeRoot(root)));
    if (!canonicalRoots.some((root) => isPathWithin(realPath, root))) {
      throw new Error(
        `cwd "${realPath}" is outside the configured OPENCODE_ALLOWED_ROOTS. ` +
          `Add the project root to OPENCODE_ALLOWED_ROOTS or choose a workspace inside an allowed root.`,
      );
    }
  }

  return realPath;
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

// Canonical action vocabulary shared by the static ruleset, session-mode
// inference and the runtime evaluator. Keeping one table closes the drift that
// previously let aliases such as `bash`, `write` and `patch` bypass readonly.
const WRITE_ACTIONS: ReadonlySet<string> = new Set(["edit", "write", "patch"]);
const EXEC_ACTIONS: ReadonlySet<string> = new Set(["shell", "execute", "bash"]);
const WRITE_OR_EXEC_ACTIONS: ReadonlySet<string> = new Set([...WRITE_ACTIONS, ...EXEC_ACTIONS]);
const WILDCARD_RESOURCES: ReadonlySet<string> = new Set(["*", "**"]);

/**
 * Infers whether an existing OpenCode session was created in `readonly` mode
 * from its persisted `permissions` ruleset, so server restarts never downgrade it.
 * Accepts both `*`/`**` resources and every write/exec action alias.
 */
export function inferSessionPermissionMode(
  permissions: readonly SessionPermissionRule[] | undefined,
  fallbackMode: PermissionMode,
): PermissionMode {
  if (!permissions || permissions.length === 0) return fallbackMode;
  const deniedWildcards = new Set(
    permissions
      .filter((rule) => rule.effect === "deny" && WILDCARD_RESOURCES.has(rule.resource.trim()))
      .map((rule) => rule.action.trim().toLowerCase()),
  );
  const deniesWrites = [...WRITE_ACTIONS].some((action) => deniedWildcards.has(action));
  const deniesExec = [...EXEC_ACTIONS].some((action) => deniedWildcards.has(action));
  return deniesWrites && deniesExec ? "readonly" : fallbackMode;
}

const SENSITIVE_RESOURCE_PATTERNS: readonly RegExp[] = [
  /(^|[/\\])\.env($|\.(?!example$).*)/i,
  /\.pem$/i,
  /\.key$/i,
  /(^|[/\\])id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /(^|[/\\])\.ssh([/\\]|$)/i,
  /(^|[/\\])\.gnupg([/\\]|$)/i,
  /(^|[/\\])\.aws[/\\]credentials$/i,
  /(^|[/\\])\.npmrc$/i,
  /(^|[/\\])\.netrc$/i,
  /(^|[/\\])\.git-credentials$/i,
  /(^|[/\\])opencode[/\\]service\.json$/i,
];

export function isSensitiveResourcePath(resource: string): boolean {
  return (
    resource.length > 0 && SENSITIVE_RESOURCE_PATTERNS.some((pattern) => pattern.test(resource))
  );
}

/**
 * Validates a Git branch name against strict ref-format rules to prevent Git
 * flag injection (e.g. `--orphan`, `-B`) or malformed ref traversal.
 */
export function assertValidGitBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    throw new Error("Git branch name must be a non-empty string up to 200 characters.");
  }
  if (
    trimmed.startsWith("-") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    trimmed.includes("..") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x20\x7f~^:?*[\\]/.test(trimmed)
  ) {
    throw new Error(`Invalid Git branch name "${trimmed}".`);
  }
  return trimmed;
}

const DANGEROUS_SHELL_PATTERNS: readonly RegExp[] = [
  /\brm\s+(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b[^\r\n]*(?:\s|^)(\/(?:\*|\s|$)|~(?:\/|\s|$))/i,
  /\bgit\s+(?:-[^\r\n\s]+\s+)*push\b[^\r\n]*(--force(?!-with-lease)|-f)\b/i,
  /\bgit\s+(?:-[^\r\n\s]+\s+)*reset\s+--hard\b/i,
  /\bmkfs(\.\w+)?\b/i,
  /\bdd\s+[^\r\n]*\bif=/i,
  /:\(\)\s*\{\s*:\|:\s*&\s*\}\s*;/,
];

const WINDOWS_DESTRUCTIVE_PATTERNS: readonly RegExp[] = [
  // del /f /s /q in any flag order (one destructive flag is enough to block).
  /\bdel(?:\.exe)?\s+[^\r\n]*\/[fsq]\b/i,
  // rd/rmdir /s targeting a drive root (C:\, D:\ ...).
  /\b(?:rd|rmdir)(?:\.exe)?\s+[^\r\n]*\/s\b[^\r\n]*\b[a-z]:[\\/]?["']?(?:\s|$)/i,
  /\b(?:rd|rmdir)(?:\.exe)?\s+[^\r\n]*\b[a-z]:[\\/]?["']?(?:\s|$)[^\r\n]*\/s\b/i,
  // format C: (any drive letter) only at command start to avoid matching `git log --format=... C:\repo`.
  /(?:^|[;&|\r\n])\s*format(?:\.com)?\s+[^\r\n]*\b[a-z]:/i,
  /\bdiskpart(?:\.exe)?\b/i,
  // Remove-Item -Recurse -Force (and aliases) in either flag order.
  /\b(?:remove-item|ri|rm)(?:\.exe)?\b[^\r\n]*-rec(?:urse)?\b[^\r\n]*-fo(?:rce)?\b/i,
  /\b(?:remove-item|ri|rm)(?:\.exe)?\b[^\r\n]*-fo(?:rce)?\b[^\r\n]*-rec(?:urse)?\b/i,
  /\bclear-disk\b/i,
  /\bbcdedit(?:\.exe)?\b/i,
];

const SENSITIVE_READ_COMMAND_PATTERN =
  /(?:^|[;&|()\s`/\\])(?:cat|head|tail|less|more|type|get-content|gc|cp|copy|scp|rsync|tar|zip|gzip|base64|xxd|od|strings|grep|egrep|fgrep|rg|sed|awk|cut|sort|uniq|tr|curl|wget|printenv|read)(?:[\s<]|$)/i;

const ENV_DUMP_COMMAND_PATTERN =
  /(?:^|[;&|\r\n])\s*(?:printenv\b|env(?:\s*$|\s*[;&|\r\n])|export\s+-p\b|(?:gci|dir|ls|get-childitem)\s+env:)/i;

const ALWAYS_BLOCKED_ACTIONS: ReadonlySet<string> = new Set(["question", "browser"]);

function splitShellTokens(segment: string): string[] {
  const matches = segment.match(/"[^"]*"|'[^']*'|[^\s<]+/g);
  if (!matches) return [];
  return matches
    .map((token) => token.replace(/^["']|["']$/g, ""))
    .filter((token) => token.length > 0);
}

function normalizeShellToken(token: string): string {
  let candidate = token;
  if (candidate.startsWith("--")) {
    const equalsIndex = candidate.indexOf("=");
    if (equalsIndex !== -1) candidate = candidate.slice(equalsIndex + 1);
  }
  if (candidate.startsWith("-d@")) candidate = candidate.slice(3);
  else if (candidate.startsWith("@")) candidate = candidate.slice(1);
  return candidate.replace(/^[<("'`]+/, "").replace(/[",;)|`]+$/, "");
}

function isSensitiveFileReadCommand(command: string): boolean {
  // printenv / env / export -p / gci env: dump process environment secrets.
  if (ENV_DUMP_COMMAND_PATTERN.test(command)) return true;
  if (!SENSITIVE_READ_COMMAND_PATTERN.test(command)) return false;
  for (const segment of command.split(/[;&|\r\n]+/)) {
    for (const token of splitShellTokens(segment)) {
      const candidate = normalizeShellToken(token);
      if (candidate.length > 0 && isSensitiveResourcePath(candidate)) return true;
    }
  }
  return false;
}

function isDangerousShellCommand(command: string): boolean {
  return [...DANGEROUS_SHELL_PATTERNS, ...WINDOWS_DESTRUCTIVE_PATTERNS].some((pattern) =>
    pattern.test(command),
  );
}

/**
 * Returns OpenCode's approved system temp directory prefixes (portable across macOS, Linux and Windows)
 * so headless runs can read/write OpenCode's own temp build logs while all other external
 * directories remain denied.
 */
export function getApprovedTempDirPrefixes(): string[] {
  const roots = new Set<string>();
  const rawTmp = tmpdir().replace(/[/\\]+$/, "");
  if (rawTmp.length > 0) {
    roots.add(rawTmp);
    try {
      roots.add(realpathSync(rawTmp).replace(/[/\\]+$/, ""));
    } catch {
      // ignore if tmpdir cannot be resolved
    }
  }
  if (process.platform !== "win32") {
    roots.add("/tmp");
    try {
      roots.add(realpathSync("/tmp").replace(/[/\\]+$/, ""));
    } catch {
      // ignore on platforms without /tmp
    }
  }

  const prefixes = new Set<string>();
  for (const root of roots) {
    prefixes.add(join(root, "opencode").replace(/\\/g, "/"));
  }
  return [...prefixes];
}

function resolveWithExistingAncestor(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk up until we find the deepest existing ancestor so a symlinked
    // directory inside /tmp/opencode cannot bypass containment for new files.
  }

  const tailSegments: string[] = [];
  let cursor = abs;
  for (;;) {
    const parent = resolve(cursor, "..");
    if (parent === cursor) {
      return abs;
    }
    const base = cursor.slice(parent.length).replace(/^[/\\]+/, "");
    if (base.length > 0) tailSegments.unshift(base);
    cursor = parent;
    try {
      const resolvedAncestor = realpathSync(cursor);
      return join(resolvedAncestor, ...tailSegments);
    } catch {
      // Keep walking up.
    }
  }
}

export function isApprovedOpenCodeTempPath(resourcePath: string): boolean {
  const trimmed = resourcePath.trim();
  if (trimmed.length === 0) return false;
  if (isUncPath(trimmed) || hasWindowsAlternateDataStream(trimmed)) return false;

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.length === 0) return false;
  // Reject traversal segments without rejecting legitimate names like foo..txt.
  if (normalized.split("/").includes("..")) return false;

  const candidate = resolveWithExistingAncestor(trimmed).replace(/\\/g, "/").replace(/\/+$/, "");
  const normalizedCandidate = comparisonNormalize(candidate);
  return getApprovedTempDirPrefixes().some((prefix) => {
    const normalizedPrefix = comparisonNormalize(prefix);
    return (
      normalizedCandidate === normalizedPrefix ||
      normalizedCandidate.startsWith(`${normalizedPrefix}/`)
    );
  });
}

const SENSITIVE_STATIC_RESOURCES: readonly string[] = [
  "*.env",
  "*.env.*",
  "*.pem",
  "*.key",
  "*id_rsa*",
  "*id_ed25519*",
  "*id_ecdsa*",
  "*.ssh/*",
  "*.ssh",
  "*.gnupg/*",
  "*.gnupg",
  "*.aws/*",
  "*.aws",
  "*.aws/credentials",
  "*.npmrc",
  "*.netrc",
  "*.git-credentials",
  "*opencode/service.json",
];

const SENSITIVE_STATIC_ACTIONS: readonly string[] = ["read", "grep", "edit", "write", "patch"];

/**
 * Builds deterministic OpenCode 2.x session permissions so headless sessions
 * never hang waiting for interactive UI approvals or read local secrets.
 */
export function buildSessionPermissions(mode: PermissionMode): SessionPermissionRule[] {
  const rules: SessionPermissionRule[] = [
    // Never block headless execution waiting for interactive questions or browser actions
    { action: "question", resource: "*", effect: "deny" },
    { action: "browser", resource: "*", effect: "deny" },
    // Deny arbitrary external directories; in non-readonly modes allow OpenCode's own temp log directory
    { action: "external_directory", resource: "*", effect: "deny" },
    ...(mode !== "readonly"
      ? getApprovedTempDirPrefixes().flatMap((prefix) => [
          { action: "external_directory", resource: prefix, effect: "allow" as const },
          { action: "external_directory", resource: `${prefix}/*`, effect: "allow" as const },
        ])
      : []),
    // Protect local secrets across read/grep/edit/write/patch while still allowing .env.example templates
    ...SENSITIVE_STATIC_ACTIONS.flatMap((action) =>
      SENSITIVE_STATIC_RESOURCES.map((resource): SessionPermissionRule => ({
        action,
        resource,
        effect: "deny",
      })),
    ),
    { action: "read", resource: "*.env.example", effect: "allow" },
    { action: "grep", resource: "*.env.example", effect: "allow" },
  ];

  if (mode === "safe" || mode === "readonly") {
    rules.push({ action: "skill", resource: "*@sha256:*", effect: "deny" });
  }

  if (mode === "readonly") {
    for (const action of WRITE_OR_EXEC_ACTIONS) {
      rules.push({ action, resource: "*", effect: "deny" });
    }
  }

  return rules;
}

export function evaluateRuntimePermission(
  request: { readonly action: string; readonly resources: readonly string[] },
  mode: PermissionMode,
): RuntimePermissionDecision {
  const action = request.action.trim().toLowerCase();

  if (ALWAYS_BLOCKED_ACTIONS.has(action)) {
    return {
      decision: "reject",
      reason: `Action "${request.action}" is disabled in headless mode.`,
    };
  }

  for (const resource of request.resources) {
    if (isSensitiveResourcePath(resource)) {
      return {
        decision: "reject",
        reason: `Access to sensitive resource "${resource}" is blocked by opencode-bridge security policy.`,
      };
    }
    if (EXEC_ACTIONS.has(action)) {
      if (isDangerousShellCommand(resource)) {
        return {
          decision: "reject",
          reason: `Potentially destructive shell command blocked by opencode-bridge security policy.`,
        };
      }
      if (isSensitiveFileReadCommand(resource)) {
        return {
          decision: "reject",
          reason: `Shell access to a local secret file is blocked by opencode-bridge security policy.`,
        };
      }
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
