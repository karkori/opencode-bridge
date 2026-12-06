import path from "node:path";
import type { OpenCodeClient, Project, WorktreeDirectory } from "@opencode/client";
import { type PermissionMode, redactSecrets } from "../config.js";
import {
  assertValidGitBranchName,
  assertValidSessionId,
  evaluateRuntimePermission,
  resolveAndValidateCwd,
} from "../security.js";

/**
 * Typed, redacted wrappers over the OpenCode 2.x worktree + VCS surface.
 *
 * Worktree endpoints are addressed by `projectID`, not by `cwd`, so every
 * helper first resolves the project that owns the requested directory through
 * `location.get` (falling back to `project.list` for older daemons).
 */

const MAX_BRANCHES = 50;
const DEFAULT_WORKTREE_NAME = "worktree";
const MAX_WORKTREE_NAME_CHARS = 64;
const START_COMMAND_TIMEOUT_MS = 30_000;

export interface WorktreeSummary {
  readonly directory: string;
  /** Display name derived from the worktree directory when the daemon omits one. */
  readonly name?: string;
  readonly strategy?: string;
  readonly branch?: string;
}

export interface CreateWorktreeInput {
  readonly cwd: string;
  readonly name?: string;
  readonly branch?: string;
  /**
   * Optional command to launch inside the freshly created worktree (for
   * example `npm run dev`). Started best-effort through `shell.create`; a
   * failure never rolls back the worktree itself.
   */
  readonly startCommand?: string;
  readonly allowedRoots?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

export interface CreateWorktreeStartCommandResult {
  readonly started: boolean;
  readonly shell_id?: string;
  readonly error?: string;
}

export interface CreateWorktreeResult {
  readonly directory: string;
  readonly name?: string;
  readonly strategy?: string;
  readonly start_command?: CreateWorktreeStartCommandResult;
}

export interface RemoveWorktreeInput {
  readonly cwd: string;
  readonly directory: string;
  /** Forwarded to the daemon; defaults to `false` so dirty worktrees are protected. */
  readonly force?: boolean;
  readonly allowedRoots?: readonly string[];
  readonly permissionMode?: PermissionMode;
}

export interface MoveSessionToDirectoryInput {
  readonly sessionID: string;
  readonly directory: string;
}

export interface MoveSessionToDirectoryResult {
  readonly session_id: string;
  readonly directory: string;
}

export interface WorkspaceVcsSnapshot {
  readonly branch?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly behind?: number;
  readonly branches?: readonly string[];
}

function asErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wrapWorktreeError(
  action: string,
  error: unknown,
  secrets: readonly (string | undefined)[],
): Error {
  return new Error(redactSecrets(`Failed to ${action}: ${asErrorMessage(error)}`, secrets));
}

function normalizeForCompare(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(normalizeForCompare(parent), normalizeForCompare(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function normalizeWorktreeName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw new Error("Worktree name must be a non-empty string.");
  }
  const normalized = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, MAX_WORKTREE_NAME_CHARS);
  return normalized.length > 0 ? normalized : DEFAULT_WORKTREE_NAME;
}

function readFiniteNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.trunc(value))
    : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Resolves the OpenCode project that owns `cwd`.
 *
 * `location.get` is authoritative; `project.list` is the compatibility
 * fallback for daemons that do not expose location routing for worktrees.
 */
async function resolveProjectID(
  client: OpenCodeClient,
  cwd: string,
  secrets: readonly (string | undefined)[],
): Promise<string> {
  const location = { directory: cwd };
  const locationApi = (
    client as unknown as {
      readonly location?: {
        readonly get?: (input: {
          readonly location: { readonly directory: string };
        }) => Promise<{ readonly project?: { readonly id?: unknown } }>;
      };
    }
  ).location;
  const locationInfo =
    typeof locationApi?.get === "function"
      ? await locationApi.get.call(client.location, { location }).catch(() => undefined)
      : undefined;
  const directId = locationInfo?.project?.id;
  if (typeof directId === "string" && directId.trim().length > 0) {
    return directId;
  }

  const listProjects = (
    client as unknown as {
      readonly project?: { readonly list?: () => Promise<readonly Project[]> };
    }
  ).project?.list;
  const projects =
    typeof listProjects === "function"
      ? await listProjects.call(client.project).catch(() => [] as readonly Project[])
      : [];

  const exact = projects.find(
    (project) => normalizeForCompare(project.canonical) === normalizeForCompare(cwd),
  );
  const enclosing =
    exact ??
    projects.find((project) => isPathInside(project.canonical, cwd)) ??
    projects.find((project) => isPathInside(cwd, project.canonical));

  if (enclosing === undefined) {
    throw wrapWorktreeError(
      `resolve the OpenCode project for "${cwd}"`,
      new Error("No project is registered for this directory."),
      secrets,
    );
  }
  return enclosing.id;
}

function toWorktreeSummary(
  entry: WorktreeDirectory,
  secrets: readonly (string | undefined)[],
): WorktreeSummary {
  const directory = redactSecrets(entry.directory, secrets);
  const rawName = path.basename(entry.directory);
  return {
    directory,
    ...(rawName.length > 0 ? { name: redactSecrets(rawName, secrets) } : {}),
    ...(entry.strategy !== undefined && entry.strategy.trim().length > 0
      ? { strategy: redactSecrets(entry.strategy, secrets) }
      : {}),
  };
}

/** Lists every worktree registered for the project that owns `cwd`. */
export async function listWorktrees(
  client: OpenCodeClient,
  cwd: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<readonly WorktreeSummary[]> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    throw new Error("cwd must be a non-empty directory path.");
  }

  const projectID = await resolveProjectID(client, trimmed, secrets);
  const worktreeApi = client.worktree as unknown as {
    readonly list?: (input: {
      readonly projectID: string;
    }) => Promise<readonly WorktreeDirectory[]>;
  };
  if (typeof worktreeApi?.list !== "function") {
    throw wrapWorktreeError(
      "list OpenCode worktrees",
      new Error("The daemon does not expose worktree.list."),
      secrets,
    );
  }

  const worktrees = await worktreeApi.list
    .call(client.worktree, { projectID })
    .catch((error: unknown) => {
      throw wrapWorktreeError("list OpenCode worktrees", error, secrets);
    });

  return [...worktrees]
    .map((entry) => toWorktreeSummary(entry, secrets))
    .sort((a, b) => a.directory.localeCompare(b.directory));
}

/**
 * Creates a worktree for the project that owns `cwd`.
 *
 * `startCommand` is intentionally best-effort: a failing dev server must never
 * make a successfully created worktree look like a failed creation.
 */
export async function createWorktree(
  client: OpenCodeClient,
  input: CreateWorktreeInput,
  secrets: readonly (string | undefined)[] = [],
): Promise<CreateWorktreeResult> {
  const mode = input.permissionMode ?? "safe";
  if (mode === "readonly") {
    throw new Error("Creating a Git worktree is blocked in readonly permission mode.");
  }

  const allowedRoots = input.allowedRoots ?? [];
  const cwd = await resolveAndValidateCwd(input.cwd, { allowedRoots });
  const name = input.name?.trim();
  const normalizedName =
    name !== undefined && name.length > 0 ? normalizeWorktreeName(name) : undefined;
  const branch =
    input.branch !== undefined && input.branch.trim().length > 0
      ? assertValidGitBranchName(input.branch)
      : undefined;
  const startCommand = input.startCommand?.trim();

  if (startCommand !== undefined && startCommand.length > 0) {
    // Evaluate start_command against headless shell guardrails BEFORE creating
    // the worktree so destructive or secret-reading commands are never launched.
    const verdict = evaluateRuntimePermission({ action: "shell", resources: [startCommand] }, mode);
    if (verdict.decision !== "once") {
      throw new Error(`worktree.start_command rejected: ${verdict.reason}`);
    }
  }

  const projectID = await resolveProjectID(client, cwd, secrets);

  const worktreeApi = client.worktree as unknown as {
    readonly create?: (input: {
      readonly projectID: string;
      readonly name?: string;
      readonly branch?: string;
    }) => Promise<{ readonly directory: string }>;
  };
  if (typeof worktreeApi?.create !== "function") {
    throw wrapWorktreeError(
      "create an OpenCode worktree",
      new Error("The daemon does not expose worktree.create."),
      secrets,
    );
  }

  const created = await worktreeApi.create
    .call(client.worktree, {
      projectID,
      ...(normalizedName !== undefined ? { name: normalizedName } : {}),
      ...(branch !== undefined ? { branch } : {}),
    })
    .catch((error: unknown) => {
      throw wrapWorktreeError("create an OpenCode worktree", error, secrets);
    });

  const directory = await resolveAndValidateCwd(created.directory, { allowedRoots });
  const startResult =
    startCommand !== undefined && startCommand.length > 0
      ? await startWorktreeCommand(client, directory, startCommand, secrets)
      : undefined;

  return {
    directory: redactSecrets(directory, secrets),
    ...(normalizedName !== undefined ? { name: redactSecrets(normalizedName, secrets) } : {}),
    ...(startResult !== undefined ? { start_command: startResult } : {}),
  };
}

async function startWorktreeCommand(
  client: OpenCodeClient,
  directory: string,
  command: string,
  secrets: readonly (string | undefined)[],
): Promise<CreateWorktreeStartCommandResult> {
  const shellApi = client.shell as unknown as
    | {
        create?: (input: {
          location: { directory: string };
          command: string;
          cwd: string;
          timeout: number;
        }) => Promise<{ data?: { id?: string } }>;
      }
    | undefined;
  if (typeof shellApi?.create !== "function") {
    return { started: false, error: "The daemon does not expose shell.create." };
  }

  try {
    const created = await shellApi.create.call(client.shell, {
      location: { directory },
      command,
      cwd: directory,
      timeout: START_COMMAND_TIMEOUT_MS,
    });
    const shellID = created?.data?.id;
    return {
      started: true,
      ...(typeof shellID === "string" && shellID.length > 0
        ? { shell_id: redactSecrets(shellID, secrets) }
        : {}),
    };
  } catch (error) {
    return { started: false, error: redactSecrets(asErrorMessage(error), secrets) };
  }
}

/** Removes a worktree from the project that owns `cwd`. */
export async function removeWorktree(
  client: OpenCodeClient,
  input: RemoveWorktreeInput,
  secrets: readonly (string | undefined)[] = [],
): Promise<{ directory: string; removed: true }> {
  const mode = input.permissionMode ?? "safe";
  if (mode === "readonly") {
    throw new Error("Removing a Git worktree is blocked in readonly permission mode.");
  }

  const allowedRoots = input.allowedRoots ?? [];
  const cwd = await resolveAndValidateCwd(input.cwd, { allowedRoots });
  const directory = await resolveAndValidateCwd(input.directory, { allowedRoots });
  if (normalizeForCompare(directory) === normalizeForCompare(cwd)) {
    throw new Error("Refusing to remove the primary workspace directory as a worktree.");
  }
  const projectID = await resolveProjectID(client, cwd, secrets);

  const worktreeApi = client.worktree as unknown as {
    readonly list?: (input: {
      readonly projectID: string;
    }) => Promise<readonly WorktreeDirectory[]>;
    readonly remove?: (input: {
      readonly projectID: string;
      readonly directory: string;
      readonly force: boolean;
    }) => Promise<unknown>;
  };
  if (typeof worktreeApi?.remove !== "function") {
    throw wrapWorktreeError(
      `remove worktree "${directory}"`,
      new Error("The daemon does not expose worktree.remove."),
      secrets,
    );
  }

  if (typeof worktreeApi.list === "function") {
    const listed: readonly WorktreeDirectory[] | undefined = await worktreeApi.list
      .call(client.worktree, { projectID })
      .catch(() => undefined);
    if (
      listed !== undefined &&
      listed.length > 0 &&
      !listed.some(
        (entry) => normalizeForCompare(entry.directory) === normalizeForCompare(directory),
      )
    ) {
      throw new Error(
        `Refusing to remove "${directory}": directory is not a registered worktree for this project.`,
      );
    }
  }

  await worktreeApi.remove
    .call(client.worktree, { projectID, directory, force: input.force ?? false })
    .catch((error: unknown) => {
      throw wrapWorktreeError(`remove worktree "${directory}"`, error, secrets);
    });

  return { directory: redactSecrets(directory, secrets), removed: true };
}

/** Moves an existing session into another worktree/local directory. */
export async function moveSessionToDirectory(
  client: OpenCodeClient,
  input: MoveSessionToDirectoryInput,
  secrets: readonly (string | undefined)[] = [],
): Promise<MoveSessionToDirectoryResult> {
  const sessionID = assertValidSessionId(input.sessionID);
  const directory = await resolveAndValidateCwd(input.directory);

  const moveSession = (
    client.session as unknown as {
      readonly move?: (input: {
        readonly sessionID: string;
        readonly directory: string;
      }) => Promise<unknown>;
    }
  ).move;
  if (typeof moveSession !== "function") {
    throw wrapWorktreeError(
      `move session "${sessionID}" to "${directory}"`,
      new Error("The daemon does not expose session.move."),
      secrets,
    );
  }

  await moveSession.call(client.session, { sessionID, directory }).catch((error: unknown) => {
    throw wrapWorktreeError(`move session "${sessionID}" to "${directory}"`, error, secrets);
  });

  return { session_id: sessionID, directory: redactSecrets(directory, secrets) };
}

/**
 * Best-effort VCS snapshot for a workspace.
 *
 * Returns `undefined` when the daemon exposes no VCS provider (or the
 * workspace is not a git repository), and always degrades to partial data
 * instead of throwing when only one of the VCS endpoints is available.
 */
export async function getVcsSnapshot(
  client: OpenCodeClient,
  cwd: string,
  secrets: readonly (string | undefined)[] = [],
): Promise<WorkspaceVcsSnapshot | undefined> {
  const trimmed = cwd.trim();
  if (trimmed.length === 0) return undefined;

  const location = { directory: trimmed };
  const vcsApi = client.vcs as unknown as
    | {
        readonly get?: (input: {
          readonly location: { readonly directory: string };
        }) => Promise<{ readonly data?: unknown }>;
        readonly status?: (input: {
          readonly location: { readonly directory: string };
        }) => Promise<{ readonly data?: unknown }>;
        readonly branch?: {
          readonly list?: (input: {
            readonly location: { readonly directory: string };
            readonly limit?: number;
          }) => Promise<{ readonly data?: unknown }>;
        };
      }
    | undefined;
  if (vcsApi === undefined) return undefined;

  const getInfo = typeof vcsApi.get === "function" ? vcsApi.get.bind(client.vcs) : undefined;
  const getStatus =
    typeof vcsApi.status === "function" ? vcsApi.status.bind(client.vcs) : undefined;
  const listBranches =
    typeof vcsApi.branch?.list === "function" ? vcsApi.branch.list.bind(vcsApi.branch) : undefined;

  const [infoRes, statusRes, branchesRes] = await Promise.all([
    getInfo !== undefined
      ? getInfo({ location }).catch(() => undefined)
      : Promise.resolve(undefined),
    getStatus !== undefined
      ? getStatus({ location }).catch(() => undefined)
      : Promise.resolve(undefined),
    listBranches !== undefined
      ? listBranches({ location, limit: MAX_BRANCHES }).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);

  if (infoRes === undefined && statusRes === undefined && branchesRes === undefined) {
    return undefined;
  }

  const infoRecord = asRecord(infoRes?.data);
  const branchRecord = asRecord(infoRecord?.branch);
  const rawBranch =
    typeof branchRecord?.current === "string" && branchRecord.current.trim().length > 0
      ? branchRecord.current
      : typeof branchRecord?.default === "string" && branchRecord.default.trim().length > 0
        ? branchRecord.default
        : undefined;

  const branches = Array.isArray(branchesRes?.data)
    ? branchesRes.data
        .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
        .slice(0, MAX_BRANCHES)
        .map((value) => redactSecrets(value, secrets))
    : undefined;

  const dirty =
    statusRes !== undefined && Array.isArray(statusRes.data)
      ? statusRes.data.length > 0
      : undefined;

  // `ahead`/`behind` are not part of the public 2.x type yet; read them
  // structurally so a richer daemon payload is surfaced without a cast lie.
  const ahead = readFiniteNumber(infoRecord, "ahead") ?? readFiniteNumber(branchRecord, "ahead");
  const behind = readFiniteNumber(infoRecord, "behind") ?? readFiniteNumber(branchRecord, "behind");

  const branch = rawBranch !== undefined ? redactSecrets(rawBranch, secrets) : undefined;
  const snapshot: WorkspaceVcsSnapshot = {
    ...(branch !== undefined ? { branch } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
    ...(branches !== undefined && branches.length > 0 ? { branches } : {}),
  };

  return Object.keys(snapshot).length > 0 ? snapshot : undefined;
}
