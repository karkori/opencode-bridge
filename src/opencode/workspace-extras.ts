import type {
  FileSystemEntry,
  OpenCodeClient,
  SessionInboxInfo,
  SessionStatsInfo,
  TokenUsageInfo,
} from "@opencode/client";
import { redactSecrets } from "../config.js";
import { toIsoTimestamp, truncateText } from "../formatters.js";
import { assertValidSessionId } from "../security.js";

/**
 * Typed, redacted wrappers over OpenCode 2.x workspace + session "extras":
 * commands, skills, file search, session commands, todos, receipts, stats and
 * pending inbox/forms.
 *
 * Everything here is defensive: optional endpoints degrade to empty results
 * instead of failing a headless run, and every string that can reach a tool
 * payload is redacted.
 */

export const MAX_WORKSPACE_FILE_MATCHES = 50;
export const DEFAULT_WORKSPACE_FILE_MATCHES = 20;

const MAX_LISTED_ITEMS = 50;
const MAX_INBOX_PREVIEW_CHARS = 200;

export interface WorkspaceCommand {
  readonly name: string;
  readonly description?: string;
}

export interface WorkspaceSkill {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface WorkspaceFileMatch {
  readonly path: string;
  readonly type: "file" | "directory";
}

export interface SessionCommandRunResult {
  readonly session_id: string;
  readonly command: string;
  readonly queued: true;
}

export interface SessionTodoItem {
  readonly id?: string;
  readonly content: string;
  readonly status: string;
  readonly priority?: string;
}

export interface SessionTokenSnapshot {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cache_read: number;
  readonly cache_write: number;
  readonly total: number;
}

export interface WorkspaceUsageSnapshot {
  readonly sessions: number;
  readonly subagents: number;
  readonly prompts: number;
  readonly steps: number;
  readonly cost_usd: number;
  readonly total_tokens: number;
  readonly active_days: number;
  readonly streak_days: number;
}

export interface SessionUsageSnapshot {
  readonly session_id: string;
  readonly cost_usd?: number;
  readonly tokens?: SessionTokenSnapshot;
  readonly workspace?: WorkspaceUsageSnapshot;
}

export interface PendingInboxItem {
  readonly id: string;
  readonly type: string;
  readonly delivery: string;
  readonly created_at?: string;
  readonly text?: string;
}

export interface PendingFormSummary {
  readonly id: string;
  readonly title: string;
  readonly field_count: number;
}

export interface PendingInboxAndForms {
  readonly inboxCount: number;
  readonly inboxItems: readonly PendingInboxItem[];
  readonly formsCount: number;
  readonly forms: readonly PendingFormSummary[];
}

export interface FindWorkspaceFilesInput {
  readonly cwd: string;
  readonly query: string;
  /** Clamped to 1..50; defaults to 20. */
  readonly limit?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function finiteCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function resolveFileLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_WORKSPACE_FILE_MATCHES;
  }
  return Math.max(1, Math.min(MAX_WORKSPACE_FILE_MATCHES, Math.floor(limit)));
}

/** Lists the slash commands exposed for a workspace. */
export async function listWorkspaceCommands(
  client: OpenCodeClient,
  cwd: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<readonly WorkspaceCommand[]> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }

  const listCommands = (
    client.command as unknown as {
      readonly list?: (input: { readonly location: { readonly directory: string } }) => Promise<{
        readonly data: readonly {
          readonly name: string;
          readonly description?: string;
        }[];
      }>;
    }
  ).list;
  if (typeof listCommands !== "function") return [];

  const response = await listCommands.call(client.command, {
    location: { directory: trimmed },
  });
  const commands: WorkspaceCommand[] = [];
  const seen = new Set<string>();

  for (const command of response.data) {
    const name = redactSecrets(command.name.trim(), secrets);
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    const description = command.description?.trim();
    commands.push({
      name,
      ...(description !== undefined && description.length > 0
        ? { description: redactSecrets(description, secrets) }
        : {}),
    });
  }

  return commands.sort((a, b) => a.name.localeCompare(b.name));
}

/** Lists the skills available to a workspace (metadata only, never content). */
export async function listWorkspaceSkills(
  client: OpenCodeClient,
  cwd: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<readonly WorkspaceSkill[]> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }

  const listSkills = (
    client.skill as unknown as {
      readonly list?: (input: { readonly location: { readonly directory: string } }) => Promise<{
        readonly data: readonly {
          readonly id: string;
          readonly name: string;
          readonly description?: string;
        }[];
      }>;
    }
  ).list;
  if (typeof listSkills !== "function") return [];

  const response = await listSkills.call(client.skill, {
    location: { directory: trimmed },
  });
  const skills: WorkspaceSkill[] = [];
  const seen = new Set<string>();

  for (const skill of response.data) {
    const id = redactSecrets(skill.id.trim(), secrets);
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    const description = skill.description?.trim();
    skills.push({
      id,
      name: redactSecrets(skill.name.trim(), secrets) || id,
      ...(description !== undefined && description.length > 0
        ? { description: redactSecrets(description, secrets) }
        : {}),
    });
  }

  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

/** Searches workspace files with a bounded result count. */
export async function findWorkspaceFiles(
  client: OpenCodeClient,
  input: FindWorkspaceFilesInput,
  secrets: readonly (string | undefined)[] = [],
): Promise<readonly WorkspaceFileMatch[]> {
  const cwd = input.cwd.trim();
  const query = input.query.trim();
  if (cwd.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }
  if (query.length === 0) {
    return [];
  }

  const limit = resolveFileLimit(input.limit);
  const findFiles = (
    client.file as unknown as {
      readonly find?: (input: {
        readonly location: { readonly directory: string };
        readonly query: string;
        readonly type: "file";
        readonly limit: number;
      }) => Promise<{ readonly data: readonly FileSystemEntry[] }>;
    }
  ).find;
  if (typeof findFiles !== "function") return [];

  const response = await findFiles.call(client.file, {
    location: { directory: cwd },
    query,
    type: "file",
    limit,
  });

  const matches: WorkspaceFileMatch[] = [];
  const seen = new Set<string>();

  for (const entry of response.data.slice(0, limit)) {
    const match = toFileMatch(entry, secrets);
    if (match === undefined || seen.has(match.path)) continue;
    seen.add(match.path);
    matches.push(match);
  }

  return matches;
}

function toFileMatch(
  entry: FileSystemEntry,
  secrets: readonly (string | undefined)[],
): WorkspaceFileMatch | undefined {
  const filePath = typeof entry.path === "string" ? entry.path.trim() : "";
  if (filePath.length === 0) return undefined;
  return {
    path: redactSecrets(filePath, secrets),
    type: entry.type === "directory" ? "directory" : "file",
  };
}

/** Enqueues a slash command against a session. */
export async function runSessionCommand(
  client: OpenCodeClient,
  input: {
    readonly sessionID: string;
    readonly command: string;
    readonly arguments?: string | readonly string[];
  },
  secrets: readonly (string | undefined)[] = [],
): Promise<SessionCommandRunResult> {
  const sessionID = assertValidSessionId(input.sessionID);
  const name = redactSecrets(input.command.trim(), secrets).replace(/^\/+/, "");
  if (name.length === 0) {
    throw new Error("command must be a non-empty slash-command name.");
  }

  const runCommand = (
    client.session as unknown as {
      readonly command?: (input: {
        readonly sessionID: string;
        readonly name: string;
        readonly text: string;
      }) => Promise<unknown>;
    }
  ).command;
  if (typeof runCommand !== "function") {
    throw new Error("The daemon does not expose session.command.");
  }

  const rawArgs = input.arguments;
  const text = Array.isArray(rawArgs)
    ? rawArgs.filter((value): value is string => typeof value === "string").join(" ")
    : typeof rawArgs === "string"
      ? rawArgs
      : "";

  await runCommand.call(client.session, { sessionID, name, text });
  return { session_id: sessionID, command: name, queued: true };
}

/**
 * Reads the session todo list when the daemon exposes one. The current 2.x
 * surface has no first-class todo API, so this returns `[]` instead of
 * failing when the endpoint is absent.
 */
export async function getSessionTodos(
  client: OpenCodeClient,
  sessionID: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<readonly SessionTodoItem[]> {
  const id = assertValidSessionId(sessionID);
  const sessionApi = client.session as unknown as {
    readonly todo?:
      | ((input: { readonly sessionID: string }) => Promise<unknown>)
      | { readonly list?: (input: { readonly sessionID: string }) => Promise<unknown> };
  };
  const todoApi = sessionApi.todo;
  if (todoApi === undefined) return [];

  let raw: unknown;
  if (typeof todoApi === "function") {
    raw = await todoApi({ sessionID: id }).catch(() => undefined);
  } else if (typeof todoApi.list === "function") {
    raw = await todoApi.list({ sessionID: id }).catch(() => undefined);
  } else {
    return [];
  }

  const dataField = asRecord(raw)?.data;
  const list = Array.isArray(raw) ? raw : Array.isArray(dataField) ? dataField : [];
  const todos: SessionTodoItem[] = [];

  for (const item of list.slice(0, MAX_LISTED_ITEMS)) {
    const todo = normalizeTodo(item, secrets);
    if (todo !== undefined) todos.push(todo);
  }

  return todos;
}

function normalizeTodo(
  raw: unknown,
  secrets: readonly (string | undefined)[],
): SessionTodoItem | undefined {
  const record = asRecord(raw);
  if (record === undefined) return undefined;

  const content =
    readString(record, "content") ?? readString(record, "text") ?? readString(record, "title");
  if (content === undefined) return undefined;

  const id = readString(record, "id");
  const priority = readString(record, "priority");
  return {
    ...(id !== undefined ? { id: redactSecrets(id, secrets) } : {}),
    content: redactSecrets(content, secrets),
    status: readString(record, "status") ?? "pending",
    ...(priority !== undefined ? { priority } : {}),
  };
}

/**
 * Marks a session as viewed (read receipt) when the daemon exposes a receipt
 * endpoint. Returns `false` when no such endpoint exists.
 */
export async function markSessionViewed(
  client: OpenCodeClient,
  sessionID: string,
): Promise<boolean> {
  const id = assertValidSessionId(sessionID);
  const sessionApi = client.session as unknown as {
    readonly viewed?: (input: { readonly sessionID: string }) => Promise<unknown>;
    readonly markViewed?: (input: { readonly sessionID: string }) => Promise<unknown>;
    readonly view?: (input: {
      readonly sessionID: string;
      readonly idle: number;
    }) => Promise<unknown>;
  };

  try {
    if (typeof sessionApi.viewed === "function") {
      await sessionApi.viewed({ sessionID: id });
      return true;
    }
    if (typeof sessionApi.markViewed === "function") {
      await sessionApi.markViewed({ sessionID: id });
      return true;
    }
    if (typeof sessionApi.view === "function") {
      // `session.view` emits `session.viewed` with the supplied idle marker.
      await sessionApi.view({ sessionID: id, idle: Date.now() });
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Combines per-session cost/tokens with the workspace-wide usage aggregate. */
export async function getSessionStats(
  client: OpenCodeClient,
  sessionID: string,
): Promise<SessionUsageSnapshot> {
  const id = assertValidSessionId(sessionID);
  const [info, stats] = await Promise.all([
    client.session.get({ sessionID: id }).catch(() => undefined),
    fetchWorkspaceStats(client),
  ]);

  const tokens = normalizeTokenUsage(info?.tokens);
  const workspace = stats !== undefined ? mapWorkspaceStats(stats) : undefined;

  return {
    session_id: id,
    ...(info !== undefined && Number.isFinite(info.cost) ? { cost_usd: info.cost } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
  };
}

async function fetchWorkspaceStats(client: OpenCodeClient): Promise<SessionStatsInfo | undefined> {
  const statsApi = client.experimental?.session?.stats;
  if (typeof statsApi === "function") {
    return client.experimental.session.stats({ tools: "none" }).catch(() => undefined);
  }

  const legacyStats = (
    client.session as unknown as {
      readonly stats?: (input?: { readonly tools?: "none" }) => Promise<SessionStatsInfo>;
    }
  ).stats;
  if (typeof legacyStats === "function") {
    return legacyStats.call(client.session, { tools: "none" }).catch(() => undefined);
  }
  return undefined;
}

function normalizeTokenUsage(tokens: TokenUsageInfo | undefined): SessionTokenSnapshot | undefined {
  if (tokens === undefined) return undefined;
  const cacheRead = finiteCount(tokens.cache?.read);
  const cacheWrite = finiteCount(tokens.cache?.write);
  const input = finiteCount(tokens.input);
  const output = finiteCount(tokens.output);
  const reasoning = finiteCount(tokens.reasoning);
  return {
    input,
    output,
    reasoning,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
  };
}

function mapWorkspaceStats(stats: SessionStatsInfo): WorkspaceUsageSnapshot {
  const tokens = normalizeTokenUsage(stats.tokens);
  return {
    sessions: finiteCount(stats.sessions),
    subagents: finiteCount(stats.subagents),
    prompts: finiteCount(stats.prompts),
    steps: finiteCount(stats.steps),
    cost_usd: finiteCount(stats.cost),
    total_tokens: tokens?.total ?? 0,
    active_days: finiteCount(stats.activeDays),
    streak_days: finiteCount(stats.streak),
  };
}

interface PendingFormLike {
  readonly id: string;
  readonly title?: string;
  readonly fields?: readonly unknown[];
}

/** Returns queued inbox items and pending interactive forms for a session. */
export async function listPendingInboxAndForms(
  client: OpenCodeClient,
  sessionID: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<PendingInboxAndForms> {
  const id = assertValidSessionId(sessionID);
  const inboxApi = (
    client.session as unknown as {
      readonly inbox?: {
        readonly list?: (input: {
          readonly sessionID: string;
        }) => Promise<readonly SessionInboxInfo[]>;
      };
    }
  ).inbox;
  const formApi = (
    client.session as unknown as {
      readonly form?: {
        readonly list?: (input: {
          readonly sessionID: string;
        }) => Promise<readonly PendingFormLike[]>;
      };
    }
  ).form;

  const inboxPromise: Promise<readonly SessionInboxInfo[]> =
    typeof inboxApi?.list === "function"
      ? inboxApi.list.call(inboxApi, { sessionID: id }).catch(() => [])
      : Promise.resolve([]);
  const formsPromise: Promise<readonly PendingFormLike[]> =
    typeof formApi?.list === "function"
      ? formApi.list.call(formApi, { sessionID: id }).catch(() => [])
      : Promise.resolve([]);

  const [inbox, forms] = await Promise.all([inboxPromise, formsPromise]);

  const inboxItems: PendingInboxItem[] = [];
  for (const item of inbox.slice(0, MAX_LISTED_ITEMS)) {
    const mapped = mapInboxItem(item, secrets);
    if (mapped !== undefined) inboxItems.push(mapped);
  }

  const pendingForms: PendingFormSummary[] = [];
  for (const form of forms.slice(0, MAX_LISTED_ITEMS)) {
    const formID = typeof form.id === "string" ? form.id.trim() : "";
    if (formID.length === 0) continue;
    pendingForms.push({
      id: redactSecrets(formID, secrets),
      title: redactSecrets(form.title?.trim() || "(untitled form)", secrets),
      field_count: Array.isArray(form.fields) ? form.fields.length : 0,
    });
  }

  return {
    inboxCount: inboxItems.length,
    inboxItems,
    formsCount: pendingForms.length,
    forms: pendingForms,
  };
}

function mapInboxItem(
  item: SessionInboxInfo,
  secrets: readonly (string | undefined)[],
): PendingInboxItem | undefined {
  const itemID = typeof item.id === "string" ? item.id.trim() : "";
  if (itemID.length === 0) return undefined;

  const payload = asRecord(item.payload);
  const text = readString(payload, "text");
  const preview =
    text !== undefined
      ? truncateText(redactSecrets(text, secrets), MAX_INBOX_PREVIEW_CHARS).text
      : undefined;

  return {
    id: redactSecrets(itemID, secrets),
    type: item.type,
    delivery: item.delivery,
    ...(typeof item.time?.created === "number" && Number.isFinite(item.time.created)
      ? { created_at: toIsoTimestamp(item.time.created) }
      : {}),
    ...(preview !== undefined && preview.length > 0 ? { text: preview } : {}),
  };
}
