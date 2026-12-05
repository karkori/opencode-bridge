import type {
  JobInfo,
  OpenCodeClient,
  SessionInfo,
  SessionMessageAssistant,
} from "@opencode/client";
import { redactSecrets } from "../config.js";
import {
  type ActiveBackgroundJob,
  deriveSessionState,
  extractAssistantContent,
} from "../formatters.js";
import type { AbortSessionResult } from "./types.js";

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function formatJobInfo(
  job: JobInfo,
  secrets: readonly (string | undefined)[],
  now = Date.now(),
): ActiveBackgroundJob {
  const startedMs = job.time?.started;
  const elapsed_seconds =
    typeof startedMs === "number" && Number.isFinite(startedMs)
      ? Math.max(0, Math.round((now - startedMs) / 1000))
      : undefined;
  const elapsedProp = elapsed_seconds !== undefined ? { elapsed_seconds } : {};

  if (job.kind === "subagent") {
    const desc = job.description?.trim() || job.title?.trim() || "subagent task";
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      label: redactSecrets(`${job.agent}: ${desc}`, secrets),
      child_session_id: job.childSessionID,
      ...elapsedProp,
    };
  }
  if (job.kind === "shell") {
    const firstLine = job.command.split(/\r?\n/, 1)[0]?.trim() || job.title?.trim() || "shell";
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      label: redactSecrets(firstLine, secrets),
      ...elapsedProp,
    };
  }
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    label: redactSecrets(job.title?.trim() || job.kind, secrets),
    ...elapsedProp,
  };
}

export async function fetchChildSessionActivity(
  client: OpenCodeClient,
  childSessionID: string,
  secrets: readonly (string | undefined)[],
): Promise<string | undefined> {
  const res = await client.message
    .list({ sessionID: childSessionID, limit: 3, order: "desc" })
    .catch(() => undefined);
  const newestAssistant = res?.data.find(
    (m): m is SessionMessageAssistant => m.type === "assistant",
  );
  if (!newestAssistant) return undefined;

  const extracted = extractAssistantContent(newestAssistant, secrets);
  const activeTool =
    extracted.activeOrFailedToolSummaries[extracted.activeOrFailedToolSummaries.length - 1];
  if (activeTool) {
    return activeTool;
  }
  if (extracted.text.length > 0) {
    const compact = redactSecrets(extracted.text, secrets).replace(/\s+/g, " ").trim();
    return compact.length <= 140 ? compact : `${compact.slice(0, 139).trimEnd()}…`;
  }
  const lastTool = extracted.toolSummaries[extracted.toolSummaries.length - 1];
  if (lastTool) {
    return lastTool;
  }
  return newestAssistant.time.completed === undefined ? "thinking / streaming…" : undefined;
}

export const DEFAULT_CHILD_ACTIVITY_CONCURRENCY = 6;

/**
 * Runs an async mapper with a bounded number of in-flight operations while
 * preserving the exact input order in the returned array.
 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) continue;
      results[index] = await mapper(item, index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function listActiveBackgroundJobs(
  client: OpenCodeClient,
  sessionID: string,
  secrets: readonly (string | undefined)[],
  knownActiveMap?: Record<string, unknown>,
  includeChildActivity = false,
  childActivityConcurrency = DEFAULT_CHILD_ACTIVITY_CONCURRENCY,
): Promise<ActiveBackgroundJob[]> {
  const now = Date.now();
  const [jobsRaw, childrenRes, activeMap] = await Promise.all([
    client.experimental?.job
      ?.list({ sessionID, status: "running", descendants: true })
      .catch(() => [] as JobInfo[]) ?? Promise.resolve([] as JobInfo[]),
    client.session
      .list({ parentID: sessionID, limit: 20, archived: false })
      .catch(() => ({ data: [] })),
    knownActiveMap !== undefined
      ? Promise.resolve(knownActiveMap)
      : client.session.active().catch(() => ({})),
  ]);

  const result: ActiveBackgroundJob[] = [];
  const seenChildIds = new Set<string>();

  for (const job of jobsRaw) {
    if (job.status !== "running") continue;
    const formatted = formatJobInfo(job, secrets, now);
    result.push(formatted);
    if (formatted.child_session_id) {
      seenChildIds.add(formatted.child_session_id);
    }
  }

  for (const child of childrenRes.data) {
    if (seenChildIds.has(child.id)) continue;
    const childActive = Object.prototype.hasOwnProperty.call(activeMap, child.id);
    if (deriveSessionState(child, childActive) === "running") {
      seenChildIds.add(child.id);
      const startedMs = child.time.busy ?? child.time.created;
      const elapsed_seconds =
        typeof startedMs === "number" && Number.isFinite(startedMs)
          ? Math.max(0, Math.round((now - startedMs) / 1000))
          : undefined;
      result.push({
        id: child.id,
        kind: "subagent",
        status: "running",
        label: child.title?.trim() || "subagent",
        child_session_id: child.id,
        ...(elapsed_seconds !== undefined ? { elapsed_seconds } : {}),
      });
    }
  }

  if (!includeChildActivity || result.length === 0) {
    return result;
  }

  return mapWithConcurrency(result, childActivityConcurrency, async (job) => {
    if (!job.child_session_id) return job;
    const activity = await fetchChildSessionActivity(client, job.child_session_id, secrets);
    return activity !== undefined ? { ...job, current_activity: activity } : job;
  });
}

export interface CascadeAbortResult extends AbortSessionResult {
  /** Queued inbox items cancelled across the aborted session tree. */
  readonly cancelled_inbox_items?: number;
  /** Pending interactive forms cancelled across the aborted session tree. */
  readonly cancelled_forms?: number;
}

export interface DescendantPermissionRequest {
  /** Session that owns the pending request (child or grandchild). */
  readonly session_id: string;
  readonly id: string;
  readonly action: string;
  readonly resources: readonly string[];
}

const MAX_CASCADE_TREE_DEPTH = 3;
const MAX_CASCADE_TREE_SESSIONS = 60;
const MAX_CHILD_SESSIONS_PER_LEVEL = 20;
const MAX_CANCELLED_ITEMS_PER_SESSION = 50;

interface SessionTreeEntry {
  readonly sessionID: string;
  readonly depth: number;
  readonly info?: SessionInfo;
}

interface SessionListApiLike {
  readonly list?: (input: {
    readonly parentID: string;
    readonly limit: number;
    readonly archived: boolean;
  }) => Promise<{ readonly data?: unknown }>;
}

async function listChildSessions(
  client: OpenCodeClient,
  parentID: string,
): Promise<readonly SessionInfo[]> {
  const listApi = (client.session as unknown as SessionListApiLike).list;
  if (typeof listApi !== "function") return [];
  const response = await listApi
    .call(client.session, {
      parentID,
      limit: MAX_CHILD_SESSIONS_PER_LEVEL,
      archived: false,
    })
    .catch(() => undefined);
  const data = response?.data;
  if (!Array.isArray(data)) return [];
  return data.filter((entry): entry is SessionInfo => entry !== null && typeof entry === "object");
}

/**
 * Breadth-first walk of a session tree (root + descendants) bounded by depth,
 * per-level page size and a global session cap. Transient `session.list`
 * failures degrade to the subtree discovered so far.
 */
async function collectSessionTree(
  client: OpenCodeClient,
  rootSessionID: string,
  maxDepth: number,
): Promise<SessionTreeEntry[]> {
  const entries: SessionTreeEntry[] = [{ sessionID: rootSessionID, depth: 0 }];
  const seen = new Set<string>([rootSessionID]);
  const depthLimit = Math.max(0, Math.floor(maxDepth));
  let frontier: readonly string[] = [rootSessionID];

  for (let depth = 1; depth <= depthLimit; depth += 1) {
    if (frontier.length === 0 || entries.length >= MAX_CASCADE_TREE_SESSIONS) break;

    const childLists = await Promise.all(
      frontier.map((parentID) => listChildSessions(client, parentID)),
    );

    const nextFrontier: string[] = [];
    for (const children of childLists) {
      for (const child of children) {
        if (entries.length >= MAX_CASCADE_TREE_SESSIONS) break;
        const childID = typeof child.id === "string" ? child.id : "";
        if (childID.length === 0 || seen.has(childID)) continue;
        seen.add(childID);
        entries.push({ sessionID: childID, depth, info: child });
        nextFrontier.push(childID);
      }
    }
    frontier = nextFrontier;
  }

  return entries;
}

interface SessionInboxApiLike {
  readonly list?: (input: {
    readonly sessionID: string;
  }) => Promise<readonly { readonly id?: unknown }[]>;
  readonly cancel?: (input: {
    readonly sessionID: string;
    readonly inboxID: string;
  }) => Promise<unknown>;
  readonly remove?: (input: {
    readonly sessionID: string;
    readonly inboxID: string;
  }) => Promise<unknown>;
}

interface SessionFormApiLike {
  readonly list?: (input: {
    readonly sessionID: string;
  }) => Promise<readonly { readonly id?: unknown }[]>;
  readonly cancel?: (input: {
    readonly sessionID: string;
    readonly formID: string;
    readonly message?: string;
  }) => Promise<unknown>;
}

async function cancelQueuedInboxItems(client: OpenCodeClient, sessionID: string): Promise<number> {
  const inboxApi = (client.session as unknown as { readonly inbox?: SessionInboxApiLike }).inbox;
  if (typeof inboxApi?.list !== "function") return 0;

  const listInbox = inboxApi.list.bind(inboxApi);
  const cancelInbox =
    typeof inboxApi.cancel === "function"
      ? inboxApi.cancel.bind(inboxApi)
      : typeof inboxApi.remove === "function"
        ? inboxApi.remove.bind(inboxApi)
        : undefined;
  if (cancelInbox === undefined) return 0;

  const items = await listInbox({ sessionID }).catch(() => []);
  let cancelled = 0;

  for (const item of items.slice(0, MAX_CANCELLED_ITEMS_PER_SESSION)) {
    const inboxID = typeof item.id === "string" ? item.id.trim() : "";
    if (inboxID.length === 0) continue;
    const ok = await cancelInbox({ sessionID, inboxID })
      .then(() => true)
      .catch(() => false);
    if (ok) cancelled += 1;
  }

  return cancelled;
}

async function cancelPendingSessionForms(
  client: OpenCodeClient,
  sessionID: string,
): Promise<number> {
  const formApi = (client.session as unknown as { readonly form?: SessionFormApiLike }).form;
  if (typeof formApi?.list !== "function" || typeof formApi.cancel !== "function") {
    return 0;
  }
  const listForms = formApi.list.bind(formApi);
  const cancelForm = formApi.cancel.bind(formApi);
  const forms = await listForms({ sessionID }).catch(() => []);
  let cancelled = 0;

  for (const form of forms.slice(0, MAX_CANCELLED_ITEMS_PER_SESSION)) {
    const formID = typeof form.id === "string" ? form.id.trim() : "";
    if (formID.length === 0) continue;
    const ok = await cancelForm({ sessionID, formID, message: "Cancelled by opencode_abort." })
      .then(() => true)
      .catch(() => false);
    if (ok) cancelled += 1;
  }

  return cancelled;
}

/**
 * Walks child + grandchild (up to `maxDepth`) subagent sessions of
 * `rootSessionID` and returns every pending permission request with the
 * session that owns it.
 *
 * The root session itself is intentionally excluded: callers already track its
 * own pending requests. Results are deduplicated by request id and redacted.
 */
export async function collectDescendantPermissions(
  client: OpenCodeClient,
  rootSessionID: string,
  secrets: readonly (string | undefined)[] = [],
  maxDepth = 3,
): Promise<readonly DescendantPermissionRequest[]> {
  const tree = await collectSessionTree(client, rootSessionID, maxDepth);
  const descendants = tree.filter((entry) => entry.depth > 0);
  if (descendants.length === 0) return [];

  const permissionApi = client.permission as unknown as
    | {
        readonly list?: (input: { readonly sessionID: string }) => Promise<
          readonly {
            readonly id: string;
            readonly action: string;
            readonly resources: readonly string[];
          }[]
        >;
      }
    | undefined;
  if (typeof permissionApi?.list !== "function") return [];
  const listPending = permissionApi.list.bind(client.permission);

  const results: DescendantPermissionRequest[] = [];
  const seen = new Set<string>();

  await mapWithConcurrency(descendants, DEFAULT_CHILD_ACTIVITY_CONCURRENCY, async (entry) => {
    const pending = await listPending({ sessionID: entry.sessionID }).catch(() => []);
    for (const request of pending) {
      const requestID = typeof request.id === "string" ? request.id.trim() : "";
      if (requestID.length === 0 || seen.has(requestID)) continue;
      seen.add(requestID);
      const action = typeof request.action === "string" ? request.action : "unknown";
      const resources = Array.isArray(request.resources)
        ? request.resources.filter((value): value is string => typeof value === "string")
        : [];
      results.push({
        session_id: entry.sessionID,
        id: requestID,
        action: redactSecrets(action, secrets),
        resources: resources.map((resource) => redactSecrets(resource, secrets)),
      });
    }
  });

  return results.sort(
    (a, b) => a.session_id.localeCompare(b.session_id) || a.id.localeCompare(b.id),
  );
}

export async function cascadeAbortSession(
  client: OpenCodeClient,
  sessionID: string,
  abortSettleMs: number,
): Promise<CascadeAbortResult> {
  const [runningJobs, activeMap, sessionTree] = await Promise.all([
    client.experimental?.job
      ?.list({ sessionID, status: "running", descendants: true })
      .catch(() => [] as JobInfo[]) ?? Promise.resolve([] as JobInfo[]),
    client.session.active().catch(() => ({})),
    collectSessionTree(client, sessionID, MAX_CASCADE_TREE_DEPTH),
  ]);

  const childSessionIds = new Set<string>();
  const jobsToCancel: JobInfo[] = [];

  for (const job of runningJobs) {
    if (job.status !== "running") continue;
    jobsToCancel.push(job);
    if (job.kind === "subagent") {
      childSessionIds.add(job.childSessionID);
    }
  }

  const directChildren = sessionTree.flatMap((entry) =>
    entry.depth === 1 && entry.info !== undefined ? [entry.info] : [],
  );
  for (const child of directChildren) {
    const childActive = Object.prototype.hasOwnProperty.call(activeMap, child.id);
    if (deriveSessionState(child, childActive) === "running") {
      childSessionIds.add(child.id);
    }
  }

  // Cancel queued work (inbox items + interactive forms) across the whole
  // subtree BEFORE interrupting, so nothing queued can immediately re-wake a
  // session that is about to be interrupted.
  const cleanupSessionIds = new Set<string>([sessionID, ...childSessionIds]);
  for (const entry of sessionTree) cleanupSessionIds.add(entry.sessionID);

  let cancelledInboxItems = 0;
  let cancelledForms = 0;
  await Promise.all(
    [...cleanupSessionIds].map(async (targetSessionID) => {
      const [inbox, forms] = await Promise.all([
        cancelQueuedInboxItems(client, targetSessionID),
        cancelPendingSessionForms(client, targetSessionID),
      ]);
      cancelledInboxItems += inbox;
      cancelledForms += forms;
    }),
  );

  let cancelledJobsCount = 0;
  const interruptedChildren: string[] = [];

  const [parentResult] = await Promise.all([
    client.session.interrupt({ sessionID }),
    ...jobsToCancel.map(async (job) => {
      const ok = await client.experimental?.job
        ?.cancel({ id: job.id })
        .then(() => true)
        .catch(() => false);
      if (ok) cancelledJobsCount++;
    }),
    ...[...childSessionIds].map(async (childId) => {
      const res = await client.session
        .interrupt({ sessionID: childId })
        .catch(() => ({ interrupted: false }));
      if (res.interrupted) {
        interruptedChildren.push(childId);
      }
    }),
  ]);

  let parentInterrupted = parentResult.interrupted;

  // Cancelling a child subagent can inject <background-result state="cancelled"> into
  // the parent session and wake it back up. Wait briefly and interrupt again if needed.
  if (cancelledJobsCount > 0 || interruptedChildren.length > 0) {
    if (abortSettleMs > 0) {
      await delay(abortSettleMs);
    }
    const [postActiveMap, postSession] = await Promise.all([
      client.session.active().catch(() => ({})),
      client.session.get({ sessionID }).catch(() => undefined),
    ]);
    const parentWokeUp =
      Object.prototype.hasOwnProperty.call(postActiveMap, sessionID) ||
      (postSession !== undefined && deriveSessionState(postSession, false) === "running");
    if (parentWokeUp) {
      const second = await client.session
        .interrupt({ sessionID })
        .catch(() => ({ interrupted: false }));
      if (second.interrupted) {
        parentInterrupted = true;
      }
    }
  }

  const interrupted = parentInterrupted || cancelledJobsCount > 0 || interruptedChildren.length > 0;

  return {
    session_id: sessionID,
    interrupted,
    ...(cancelledJobsCount > 0 ? { cancelled_jobs: cancelledJobsCount } : {}),
    ...(interruptedChildren.length > 0 ? { interrupted_children: interruptedChildren } : {}),
    ...(cancelledInboxItems > 0 ? { cancelled_inbox_items: cancelledInboxItems } : {}),
    ...(cancelledForms > 0 ? { cancelled_forms: cancelledForms } : {}),
  };
}
