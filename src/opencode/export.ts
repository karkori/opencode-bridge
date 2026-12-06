import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import type {
  ExperimentalSessionImportInput,
  OpenCodeClient,
  SessionInfo,
  SessionMessageInfo,
} from "@opencode/client";
import { type PermissionMode, redactSecrets } from "../config.js";
import { formatCompactMessages } from "../formatters.js";
import {
  assertValidSessionId,
  buildSessionPermissions,
  formatModelRef,
  isSensitiveResourcePath,
  resolveAndValidateCwd,
} from "../security.js";
import type { ExportSessionResult } from "./types.js";

const EXPORT_MAX_MESSAGE_CHARS = 32_000;

/** Upper bound for cursor pagination of the `session.get` + `message.list` fallback. */
export const EXPORT_MAX_PAGED_MESSAGES = 2_000;
/** Page size used while walking `message.list` cursors. */
export const EXPORT_FALLBACK_PAGE_SIZE = 200;
/** Default cap for the Markdown preview returned to the caller (the full file is still saved). */
export const EXPORT_DEFAULT_PREVIEW_MAX_CHARS = 100_000;
/** Hard ceiling so a hostile configuration cannot re-create an unbounded preview. */
const EXPORT_HARD_PREVIEW_MAX_CHARS = 1_000_000;
const SAFE_EXPORT_FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface ExportSessionOptions {
  /** Maximum characters returned in `markdown` (clamped to 1..1,000,000). Defaults to 100k. */
  readonly maxPreviewChars?: number;
  readonly allowedRoots?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

function formatRoleHeading(role: string): string {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "compaction":
      return "Compaction";
    default:
      return role;
  }
}

/**
 * Builds a Windows- and traversal-safe file name component for daemon-supplied IDs.
 * Only `[A-Za-z0-9_-]` survives; everything else is collapsed into `-`.
 */
function sanitizeExportFileId(rawId: string): string {
  const trimmed = rawId.trim();
  if (SAFE_EXPORT_FILE_ID.test(trimmed)) {
    return trimmed;
  }
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 128);
  return sanitized.length > 0 ? sanitized : "session";
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/**
 * Creates `<cwd>/.opencode/exports` and verifies with `realpath` that neither
 * `.opencode` nor `.opencode/exports` is a symlink escaping the real workspace.
 */
async function resolveExportDirectory(workspace: string): Promise<string> {
  const workspacePath = path.resolve(workspace);
  const workspaceReal = await realpath(workspacePath);

  const opencodePath = path.join(workspacePath, ".opencode");
  await mkdir(opencodePath, { recursive: true, mode: 0o700 });
  const opencodeReal = await realpath(opencodePath);
  if (!isPathInside(workspaceReal, opencodeReal)) {
    throw new Error(
      `Refusing to export: ${opencodePath} resolves outside the workspace (${opencodeReal}). Remove the symlink or choose a workspace-local export directory.`,
    );
  }

  const exportsPath = path.join(opencodePath, "exports");
  await mkdir(exportsPath, { recursive: true, mode: 0o700 });
  const exportsReal = await realpath(exportsPath);
  if (!isPathInside(workspaceReal, exportsReal)) {
    throw new Error(
      `Refusing to export: ${exportsPath} resolves outside the workspace (${exportsReal}). Remove the symlink or choose a workspace-local export directory.`,
    );
  }

  return exportsPath;
}

interface PagedMessages {
  readonly messages: readonly SessionMessageInfo[];
  readonly capped: boolean;
}

/**
 * Walks `message.list` cursors up to `EXPORT_MAX_PAGED_MESSAGES` instead of
 * silently truncating the transcript at a single 200-message page.
 */
async function fetchAllMessages(client: OpenCodeClient, sessionID: string): Promise<PagedMessages> {
  const messages: SessionMessageInfo[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let capped = false;

  for (;;) {
    const room = EXPORT_MAX_PAGED_MESSAGES - messages.length;
    if (room <= 0) {
      capped = true;
      break;
    }
    const limit = Math.min(EXPORT_FALLBACK_PAGE_SIZE, room);
    const response = await client.message.list({
      sessionID,
      limit,
      order: "asc",
      ...(cursor !== undefined ? { cursor } : {}),
    });
    const page = Array.isArray(response.data) ? response.data : [];
    if (page.length === 0) {
      break;
    }
    if (page.length > room) {
      messages.push(...page.slice(0, room));
      capped = true;
      break;
    }
    messages.push(...page);
    const next = response.cursor?.next?.trim();
    if (next === undefined || next.length === 0 || seenCursors.has(next)) {
      break;
    }
    if (messages.length >= EXPORT_MAX_PAGED_MESSAGES) {
      capped = true;
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }

  return { messages, capped };
}

function normalizePreviewLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return EXPORT_DEFAULT_PREVIEW_MAX_CHARS;
  }
  return Math.max(1, Math.min(Math.floor(value), EXPORT_HARD_PREVIEW_MAX_CHARS));
}

function truncateAtSafeBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  let end = Math.min(maxChars, text.length);
  const lastCodeUnit = text.charCodeAt(end - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Returns at most `maxPreviewChars` characters, never splitting a surrogate pair. */
function boundMarkdownPreview(
  markdown: string,
  maxPreviewChars: number | undefined,
  savedToFile: boolean,
): string {
  const limit = normalizePreviewLimit(maxPreviewChars);
  if (markdown.length <= limit) {
    return markdown;
  }
  const suffix = savedToFile
    ? "\n\n…[preview truncated; full transcript saved to disk]"
    : "\n\n…[preview truncated]";
  if (limit <= suffix.length) {
    return truncateAtSafeBoundary(suffix, limit);
  }
  const budget = limit - suffix.length;
  return `${truncateAtSafeBoundary(markdown, budget)}${suffix}`;
}

/**
 * Exports a complete OpenCode session transcript as sanitized Markdown.
 * Prefers `client.experimental.session.export` and falls back to a cursor-paginated
 * `session.get` + `message.list` transcript builder when the experimental API is
 * missing or fails at runtime.
 */
export async function exportSessionMarkdown(
  client: OpenCodeClient,
  sessionId: string,
  secrets: readonly (string | undefined)[],
  saveToFile = false,
  options: ExportSessionOptions = {},
): Promise<ExportSessionResult> {
  const sessionID = assertValidSessionId(sessionId);

  let info: SessionInfo | undefined;
  let messages: readonly SessionMessageInfo[] = [];
  let capped = false;

  const experimentalExport = client.experimental?.session?.export;
  if (typeof experimentalExport === "function") {
    try {
      const transfer = await experimentalExport({ sessionID });
      if (transfer.info !== undefined && Array.isArray(transfer.messages)) {
        info = transfer.info;
        messages = transfer.messages;
      }
    } catch {
      // Runtime failure of the experimental API must never abort the export.
      info = undefined;
      messages = [];
    }
  }

  if (info === undefined) {
    const [sessionInfo, paged] = await Promise.all([
      client.session.get({ sessionID }),
      fetchAllMessages(client, sessionID),
    ]);
    info = sessionInfo;
    messages = paged.messages;
    capped = paged.capped;
  }

  const title = info.title?.trim() || "(untitled)";
  const modelStr = formatModelRef(info.model);
  const compact = formatCompactMessages(messages, EXPORT_MAX_MESSAGE_CHARS, undefined, {
    secrets,
  });

  const lines: string[] = [
    `# ${title}`,
    "",
    `- **Session ID:** \`${info.id}\``,
    `- **Workspace:** \`${info.location.directory}\``,
    `- **Model:** ${modelStr ? `\`${modelStr}\`` : "(default)"}`,
    ...(info.agent ? [`- **Agent:** \`${info.agent}\``] : []),
    `- **Exported at:** ${new Date().toISOString()}`,
    "",
    "---",
  ];

  if (capped) {
    lines.push(
      "",
      `> **Note:** Transcript pagination was capped at ${EXPORT_MAX_PAGED_MESSAGES} messages; older messages are not included.`,
    );
  }

  if (compact.length === 0) {
    lines.push("", "_No messages in this session._");
  } else {
    for (const msg of compact) {
      lines.push("", `## ${formatRoleHeading(msg.role)}`);
      if (msg.created_at) {
        lines.push(`_${msg.created_at}_`);
      }
      if (msg.tools_used && msg.tools_used.length > 0) {
        lines.push(`Tools: \`${msg.tools_used.join("`, `")}\``);
      }
      if (msg.error) {
        lines.push("", `> **Error:** ${msg.error}`);
      }
      if (msg.text) {
        lines.push("", msg.text);
      }
    }
  }

  const fullMarkdown = redactSecrets(lines.join("\n"), secrets);
  let savedPath: string | undefined;
  if (saveToFile) {
    if (options.permissionMode === "readonly") {
      throw new Error("Saving session exports to disk is blocked in readonly permission mode.");
    }
    const workspaceDir =
      options.allowedRoots !== undefined && options.allowedRoots.length > 0
        ? await resolveAndValidateCwd(info.location.directory, {
            allowedRoots: options.allowedRoots,
          })
        : info.location.directory;
    const exportsDir = await resolveExportDirectory(workspaceDir);
    const fileName = `opencode-${sanitizeExportFileId(info.id)}.md`;
    savedPath = path.join(exportsDir, fileName);
    try {
      const existing = await lstat(savedPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(
          `Refusing to export: target path ${savedPath} is a symlink or non-regular file.`,
        );
      }
    } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") {
        throw error;
      }
    }
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const handle = await open(
      savedPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollow,
      0o600,
    );
    try {
      await handle.writeFile(fullMarkdown, "utf8");
    } finally {
      await handle.close();
    }
  }

  const markdown = boundMarkdownPreview(
    fullMarkdown,
    options.maxPreviewChars,
    savedPath !== undefined,
  );

  return {
    session_id: info.id,
    title: redactSecrets(title, secrets),
    message_count: compact.length,
    markdown,
    ...(savedPath !== undefined ? { saved_path: redactSecrets(savedPath, secrets) } : {}),
  };
}

/** Hard cap for imported transfer payloads (serialized character count). */
export const IMPORT_MAX_TRANSFER_CHARS = 32 * 1024 * 1024;
/** Depth guard for defensive deep redaction of caller-supplied JSON. */
const IMPORT_MAX_REDACTION_DEPTH = 64;
const FORBIDDEN_IMPORT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** Minimal structural shape accepted by `experimental.session.import`. */
export interface SessionTransferPayload {
  readonly info: ExperimentalSessionImportInput["info"];
  readonly messages: ExperimentalSessionImportInput["messages"];
}

export interface ImportSessionTransferInput {
  readonly data: SessionTransferPayload;
  /** Optional target workspace directory for the imported session. */
  readonly cwd?: string;
  readonly allowedRoots?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

export interface ImportedSessionTransfer {
  readonly session_id: string;
  readonly parent_session_id?: string;
  readonly title: string;
  readonly cwd: string;
  readonly message_count: number;
  /** True when at least one imported string was rewritten by secret redaction. */
  readonly redacted: boolean;
}

interface RedactionResult {
  readonly value: unknown;
  readonly redacted: boolean;
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Redacts every string leaf in a transfer payload without touching its shape.
 * Depth-bounded and fail-closed so a hostile deeply-nested payload cannot
 * smuggle unredacted secrets past the depth cap.
 */
function redactTransferValue(
  value: unknown,
  secrets: readonly (string | undefined)[],
  depth = 0,
): RedactionResult {
  if (typeof value === "string") {
    const redacted = redactSecrets(value, secrets);
    return { value: redacted, redacted: redacted !== value };
  }
  if (depth >= IMPORT_MAX_REDACTION_DEPTH) {
    throw new Error(
      `Session transfer payload exceeds maximum nesting depth (${IMPORT_MAX_REDACTION_DEPTH}).`,
    );
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = redactTransferValue(item, secrets, depth + 1);
      if (result.redacted) changed = true;
      return result.value;
    });
    return { value: next, redacted: changed };
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_IMPORT_KEYS.has(key)) continue;
      const result = redactTransferValue(item, secrets, depth + 1);
      if (result.redacted) changed = true;
      next[key] = result.value;
    }
    return { value: next, redacted: changed };
  }
  return { value, redacted: false };
}

function measureTransferChars(
  data: SessionTransferPayload,
  secrets: readonly (string | undefined)[],
): number {
  try {
    return JSON.stringify(data).length;
  } catch (error) {
    throw new Error(
      redactSecrets(
        `Session transfer payload is not JSON-serializable: ${asErrorMessage(error)}`,
        secrets,
      ),
    );
  }
}

async function runSessionImport(
  client: OpenCodeClient,
  input: ExperimentalSessionImportInput,
): Promise<SessionInfo> {
  const experimentalImport = client.experimental?.session?.import;
  if (typeof experimentalImport === "function") {
    return client.experimental.session.import(input);
  }
  // `session.import` is deprecated but still the only path on older daemons.
  return client.session.import(input);
}

/**
 * Imports a session transfer payload (`{ info, messages }`, e.g. the output of
 * `exportSessionMarkdown`'s experimental export) through `session.import`.
 *
 * Safety:
 * - Rejects payloads above `IMPORT_MAX_TRANSFER_CHARS` or depth `IMPORT_MAX_REDACTION_DEPTH`.
 * - Deep-redacts every string leaf before the daemon sees it.
 * - Enforces `allowedRoots` and overwrites `info.permissions` with the bridge's
 *   deterministic headless permission ruleset.
 */
export async function importSessionTransfer(
  client: OpenCodeClient,
  input: ImportSessionTransferInput,
  secrets: readonly (string | undefined)[] = [],
): Promise<ImportedSessionTransfer> {
  const data = input.data;
  if (data === null || typeof data !== "object") {
    throw new Error("Session transfer payload must be an object with `info` and `messages`.");
  }
  const info = data.info;
  if (info === null || typeof info !== "object" || typeof info.id !== "string") {
    throw new Error("Session transfer payload is missing a valid `info.id`.");
  }
  if (!Array.isArray(data.messages)) {
    throw new Error("Session transfer payload is missing a `messages` array.");
  }

  const size = measureTransferChars(data, secrets);
  if (size > IMPORT_MAX_TRANSFER_CHARS) {
    throw new Error(
      `Session transfer payload is too large (${size} chars > ${IMPORT_MAX_TRANSFER_CHARS} chars).`,
    );
  }

  const allowedRoots = input.allowedRoots ?? [];
  const targetCwd = input.cwd?.trim();
  const embeddedDir =
    typeof (info as { location?: { directory?: unknown } }).location?.directory === "string"
      ? (info as { location: { directory: string } }).location.directory.trim()
      : undefined;

  if (embeddedDir !== undefined && embeddedDir.length > 0 && isSensitiveResourcePath(embeddedDir)) {
    throw new Error(`Refusing to import session targeting sensitive directory: ${embeddedDir}`);
  }

  let location: { directory: string } | undefined;
  if (targetCwd !== undefined && targetCwd.length > 0) {
    location = { directory: await resolveAndValidateCwd(targetCwd, { allowedRoots }) };
  } else if (allowedRoots.length > 0) {
    if (embeddedDir === undefined || embeddedDir.length === 0) {
      throw new Error(
        "Session import requires a valid workspace directory when OPENCODE_ALLOWED_ROOTS is configured.",
      );
    }
    location = { directory: await resolveAndValidateCwd(embeddedDir, { allowedRoots }) };
  }

  const redacted = redactTransferValue({ info, messages: data.messages }, secrets);
  const payload = redacted.value as SessionTransferPayload;
  const effectivePermissions = buildSessionPermissions(input.permissionMode ?? "safe");
  const safeInfo = {
    ...payload.info,
    permissions: effectivePermissions,
  } as ExperimentalSessionImportInput["info"];

  const importInput: ExperimentalSessionImportInput = {
    ...(location !== undefined ? { location } : {}),
    info: safeInfo,
    messages: payload.messages,
  };

  let imported: SessionInfo;
  try {
    imported = await runSessionImport(client, importInput);
  } catch (error) {
    throw new Error(
      redactSecrets(
        `Failed to import OpenCode session transfer: ${asErrorMessage(error)}`,
        secrets,
      ),
    );
  }

  return {
    session_id: imported.id,
    ...(typeof imported.parentID === "string" && imported.parentID.length > 0
      ? { parent_session_id: imported.parentID }
      : {}),
    title: redactSecrets(imported.title?.trim() || "(untitled)", secrets),
    cwd: redactSecrets(imported.location.directory, secrets),
    message_count: Array.isArray(importInput.messages) ? importInput.messages.length : 0,
    redacted: redacted.redacted,
  };
}
