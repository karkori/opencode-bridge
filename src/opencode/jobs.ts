import type { JobInfo, OpenCodeClient, SessionMessageAssistant } from "@opencode/client";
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

export async function cascadeAbortSession(
  client: OpenCodeClient,
  sessionID: string,
  abortSettleMs: number,
): Promise<AbortSessionResult> {
  const [runningJobs, childrenRes, activeMap] = await Promise.all([
    client.experimental?.job
      ?.list({ sessionID, status: "running", descendants: true })
      .catch(() => [] as JobInfo[]) ?? Promise.resolve([] as JobInfo[]),
    client.session
      .list({ parentID: sessionID, limit: 20, archived: false })
      .catch(() => ({ data: [] })),
    client.session.active().catch(() => ({})),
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

  for (const child of childrenRes.data) {
    const childActive = Object.prototype.hasOwnProperty.call(activeMap, child.id);
    if (deriveSessionState(child, childActive) === "running") {
      childSessionIds.add(child.id);
    }
  }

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
  };
}
