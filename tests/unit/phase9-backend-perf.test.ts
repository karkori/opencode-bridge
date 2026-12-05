import type { OpenCodeClient } from "@opencode/client";
import { describe, expect, it, vi } from "vitest";
import type { BridgeConfig } from "../../src/config.js";
import * as barrel from "../../src/formatters.js";
import * as diffFormatter from "../../src/formatters/diff-formatter.js";
import * as sessionPresenter from "../../src/formatters/session-presenter.js";
import * as truncation from "../../src/formatters/truncation.js";
import { createLogger } from "../../src/logger.js";
import { DEFAULT_HANDOFF_TIMEOUT_MS, generateSessionSummary } from "../../src/opencode/handoff.js";
import {
  DEFAULT_CHILD_ACTIVITY_CONCURRENCY,
  listActiveBackgroundJobs,
} from "../../src/opencode/jobs.js";
import {
  DEFAULT_MODEL_CATALOG_CACHE_TTL_MS,
  ModelCatalogCache,
  invalidateModelsCatalogCache,
  listModelsCatalog,
} from "../../src/opencode/models.js";
import { DEFAULT_TIMELINE_MAX_BYTES, fetchSessionTimeline } from "../../src/opencode/timeline.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });
const SECRET = "sk-phase9-secret-12345";

// ---------------------------------------------------------------------------
// Formatters barrel parity
// ---------------------------------------------------------------------------

describe("formatters barrel", () => {
  it("re-exports every existing public function with identical identity", () => {
    const exportedFunctions = [
      "deriveSessionState",
      "extractAssistantContent",
      "formatCompactDiff",
      "formatCompactMessages",
      "formatSessionSummary",
      "formatTokenUsage",
      "renderDiffMarkdown",
      "summarizeToolPart",
      "toIsoTimestamp",
      "toolInputPreview",
      "truncateText",
    ] as const;
    const runtimeBarrel = barrel as unknown as Record<string, unknown>;
    for (const name of exportedFunctions) {
      expect(typeof runtimeBarrel[name]).toBe("function");
    }

    expect(barrel.truncateText).toBe(truncation.truncateText);
    expect(barrel.toIsoTimestamp).toBe(truncation.toIsoTimestamp);
    expect(barrel.formatCompactDiff).toBe(diffFormatter.formatCompactDiff);
    expect(barrel.renderDiffMarkdown).toBe(diffFormatter.renderDiffMarkdown);
    expect(barrel.formatCompactMessages).toBe(sessionPresenter.formatCompactMessages);
    expect(barrel.deriveSessionState).toBe(sessionPresenter.deriveSessionState);
    expect(barrel.formatSessionSummary).toBe(sessionPresenter.formatSessionSummary);
    expect(barrel.formatTokenUsage).toBe(sessionPresenter.formatTokenUsage);
    expect(barrel.toolInputPreview).toBe(sessionPresenter.toolInputPreview);
    expect(barrel.summarizeToolPart).toBe(sessionPresenter.summarizeToolPart);
    expect(barrel.extractAssistantContent).toBe(sessionPresenter.extractAssistantContent);
  });
});

// ---------------------------------------------------------------------------
// Model catalog TTL cache
// ---------------------------------------------------------------------------

function catalogModel() {
  return {
    providerID: "opencode-go",
    modelID: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    status: "active",
    enabled: true,
    variants: [{ id: "high" }],
    limit: { context: 200_000, output: 32_000 },
  };
}

function makeCatalogClient(empty = false) {
  const modelList = vi.fn().mockResolvedValue({
    data: empty ? [] : [catalogModel()],
    location: { directory: "/workspace/app" },
  });
  const providerList = vi.fn().mockResolvedValue({
    data: empty ? [] : [{ id: "opencode-go", name: "OpenCode Go", activation: "active" }],
  });
  const agentList = vi.fn().mockResolvedValue({ data: [] });
  const modelDefault = vi.fn().mockResolvedValue({
    data: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
  });
  const client = {
    model: { list: modelList, default: modelDefault },
    provider: { list: providerList },
    agent: { list: agentList },
  } as unknown as OpenCodeClient;
  return { client, modelList, providerList, agentList, modelDefault };
}

function modelDeps() {
  return {
    cwd: "/workspace/app",
    config: { allowedModels: [], blockedModels: [] } as unknown as BridgeConfig,
    logger: silentLogger,
    modelListRetryDelayMs: 0,
    getBridgeDefaults: vi.fn().mockResolvedValue({}),
  };
}

describe("listModelsCatalog cache", () => {
  it("reuses a warm catalog, expires at the TTL boundary, and supports invalidation", async () => {
    let now = 1_000;
    const cache = new ModelCatalogCache({ now: () => now });
    const { client, modelList } = makeCatalogClient();
    const deps = modelDeps();

    const first = await listModelsCatalog(client, { include_agents: true }, deps, { cache });
    expect(modelList).toHaveBeenCalledTimes(1);
    expect(first.models).toHaveLength(1);

    now += DEFAULT_MODEL_CATALOG_CACHE_TTL_MS - 1;
    const second = await listModelsCatalog(client, { include_agents: true }, deps, { cache });
    expect(modelList).toHaveBeenCalledTimes(1);
    expect(second.models).toEqual(first.models);

    now += 1;
    await listModelsCatalog(client, { include_agents: true }, deps, { cache });
    expect(modelList).toHaveBeenCalledTimes(2);

    cache.invalidate("/workspace/app");
    await listModelsCatalog(client, { include_agents: true }, deps, { cache });
    expect(modelList).toHaveBeenCalledTimes(3);
  });

  it("never caches a cold-start empty catalog", async () => {
    const cache = new ModelCatalogCache({ now: () => 0 });
    const { client, modelList } = makeCatalogClient(true);
    const deps = modelDeps();

    const first = await listModelsCatalog(client, { include_agents: false }, deps, { cache });
    const second = await listModelsCatalog(client, { include_agents: false }, deps, { cache });

    expect(first.models).toEqual([]);
    expect(second.models).toEqual([]);
    expect(cache.size).toBe(0);
    // 1 initial fetch + 2 bounded cold-start retries, on each of the two calls.
    expect(modelList).toHaveBeenCalledTimes(6);
  });

  it("supports an explicit bypass and exposes the module invalidation helper", async () => {
    const { client, modelList } = makeCatalogClient();
    const deps = modelDeps();

    await listModelsCatalog(client, {}, deps, { cache: false });
    await listModelsCatalog(client, {}, deps, { cache: false });
    expect(modelList).toHaveBeenCalledTimes(2);
    expect(typeof invalidateModelsCatalogCache("/workspace/app")).toBe("number");
    expect(typeof invalidateModelsCatalogCache()).toBe("number");
  });
});

// ---------------------------------------------------------------------------
// jobs.ts bounded parallel child reads
// ---------------------------------------------------------------------------

function childActivityMessage(sessionID: string): Record<string, unknown> {
  return {
    id: `msg_${sessionID}`,
    type: "assistant",
    agent: "runner",
    model: { providerID: "p", id: "m" },
    time: { created: 1_000, completed: 1_200 },
    content: [{ type: "text", text: `activity ${sessionID}` }],
  };
}

describe("listActiveBackgroundJobs child reads", () => {
  it("loads child activities with bounded parallelism while preserving order", async () => {
    const childIds = Array.from({ length: 9 }, (_, index) => `ses_child${index}`);
    const jobList = vi.fn().mockResolvedValue(
      childIds.map((childId, index) => ({
        kind: "subagent",
        id: `job_${index}`,
        sessionID: "ses_parent1234",
        status: "running",
        agent: "runner",
        description: `task ${index}`,
        childSessionID: childId,
        time: { created: 1_000, started: 1_000 },
      })),
    );
    const sessionList = vi.fn().mockResolvedValue({ data: [], cursor: {} });
    const sessionActive = vi.fn().mockResolvedValue({});

    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const messageList = vi.fn().mockImplementation((input: { sessionID: string }) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        releases.push(() => {
          inFlight -= 1;
          resolve({ data: [childActivityMessage(input.sessionID)], cursor: {} });
        });
      });
    });

    const fakeClient = {
      session: { list: sessionList, active: sessionActive },
      message: { list: messageList },
      experimental: { job: { list: jobList } },
    } as unknown as OpenCodeClient;

    const pending = listActiveBackgroundJobs(
      fakeClient,
      "ses_parent1234",
      [SECRET],
      undefined,
      true,
    );

    await vi.waitFor(() =>
      expect(messageList).toHaveBeenCalledTimes(DEFAULT_CHILD_ACTIVITY_CONCURRENCY),
    );
    expect(maxInFlight).toBe(DEFAULT_CHILD_ACTIVITY_CONCURRENCY);

    const flush = async (): Promise<void> => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    };
    while (releases.length > 0) {
      const release = releases.shift();
      release?.();
      await flush();
    }

    const jobs = await pending;
    expect(maxInFlight).toBeLessThanOrEqual(DEFAULT_CHILD_ACTIVITY_CONCURRENCY);
    expect(jobs.map((job) => job.id)).toEqual(childIds.map((_, index) => `job_${index}`));
    expect(jobs.map((job) => job.current_activity)).toEqual(
      childIds.map((childId) => `activity ${childId}`),
    );
    expect(messageList).toHaveBeenCalledTimes(childIds.length);
  });
});

// ---------------------------------------------------------------------------
// handoff.ts timeout / AbortSignal
// ---------------------------------------------------------------------------

function handoffSession() {
  return {
    id: "ses_handoff1234",
    projectID: "proj_1",
    title: "Release prep",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    outcome: "succeeded" as const,
    location: { directory: "/workspace/app" },
  };
}

function handoffDeps() {
  return {
    config: { maxDiffChars: 4_000, maxMessageChars: 2_000 },
    logger: silentLogger,
    getSecrets: () => [SECRET],
  };
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("handoff aborted");
}

function hangingGenerateClient(messageList: ReturnType<typeof vi.fn> = vi.fn()) {
  const prompt = vi.fn();
  const compact = vi.fn();
  const interrupt = vi.fn();
  const generate = vi.fn().mockImplementation(
    (_input: unknown, options?: { readonly signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        const signal = options?.signal;
        if (signal === undefined) {
          reject(new Error("missing AbortSignal"));
          return;
        }
        if (signal.aborted) {
          reject(abortReason(signal));
          return;
        }
        signal.addEventListener("abort", () => reject(abortReason(signal)), { once: true });
      }),
  );
  const client = {
    session: {
      get: vi.fn().mockResolvedValue(handoffSession()),
      diff: vi.fn().mockResolvedValue([]),
      generate,
      prompt,
      compact,
      interrupt,
    },
    message: { list: messageList },
  } as unknown as OpenCodeClient;
  return { client, generate, prompt, compact, interrupt };
}

describe("generateSessionSummary cancellation", () => {
  it("defaults to a 50s budget and aborts session.generate without a fallback call", async () => {
    expect(DEFAULT_HANDOFF_TIMEOUT_MS).toBe(50_000);
    const messageList = vi.fn();
    const { client, generate, prompt, compact } = hangingGenerateClient(messageList);

    await expect(
      generateSessionSummary(client, { session_id: "ses_handoff1234" }, handoffDeps(), {
        timeoutMs: 25,
      }),
    ).rejects.toMatchObject({ name: "TimeoutError" });

    expect(generate).toHaveBeenCalledTimes(1);
    const requestOptions = generate.mock.calls[0]?.[1] as
      { readonly signal?: AbortSignal } | undefined;
    expect(requestOptions?.signal).toBeInstanceOf(AbortSignal);
    // Timed-out handoffs must not fall back to another SDK read or mutate the session.
    expect(messageList).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(compact).not.toHaveBeenCalled();
  });

  it("propagates an external AbortSignal reason and skips the model call", async () => {
    const messageList = vi.fn();
    const { client, generate } = hangingGenerateClient(messageList);
    const controller = new AbortController();
    const reason = new Error("superseded handoff");

    const pending = generateSessionSummary(
      client,
      { session_id: "ses_handoff1234" },
      handoffDeps(),
      { signal: controller.signal, timeoutMs: 0 },
    );
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(messageList).not.toHaveBeenCalled();
    for (const call of generate.mock.calls) {
      const options = call[1] as { readonly signal?: AbortSignal } | undefined;
      expect(options?.signal).toBe(controller.signal);
    }
  });
});

// ---------------------------------------------------------------------------
// timeline.ts byte budget + empty-page skipping
// ---------------------------------------------------------------------------

function timelineUser(id: string, text: string, created: number): Record<string, unknown> {
  return { id, type: "user", text, time: { created } };
}

function makePagedTimelineClient(messagesDesc: readonly Record<string, unknown>[]) {
  const list = vi.fn().mockImplementation((input: { limit: number; cursor?: string }) => {
    const offset =
      input.cursor === undefined ? 0 : Number.parseInt(input.cursor.replace("idx:", ""), 10);
    const safeOffset = Number.isFinite(offset) ? offset : 0;
    const data = messagesDesc.slice(safeOffset, safeOffset + input.limit);
    const nextOffset = safeOffset + input.limit;
    return Promise.resolve({
      data,
      cursor: nextOffset < messagesDesc.length ? { next: `idx:${nextOffset}` } : {},
    });
  });
  const client = { message: { list } } as unknown as OpenCodeClient;
  return { client, list };
}

function serializedItemsBytes(items: readonly unknown[]): number {
  return items.reduce<number>(
    (sum, item) => sum + Buffer.byteLength(JSON.stringify(item), "utf8"),
    0,
  );
}

describe("fetchSessionTimeline byte budget", () => {
  it("keeps every page under maxBytes and returns a resumable, lossless cursor", async () => {
    expect(DEFAULT_TIMELINE_MAX_BYTES).toBe(180_000);
    const chronological = Array.from({ length: 12 }, (_, index) =>
      timelineUser(`msg_${index}`, `${index}:${"x".repeat(200)}`, index),
    );
    const messagesDesc = [...chronological].reverse();
    const { client, list } = makePagedTimelineClient(messagesDesc);

    const collected: string[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 12; pageIndex += 1) {
      const page = await fetchSessionTimeline(client, {
        sessionID: "ses_timeline1",
        limit: 12,
        ...(cursor !== undefined ? { cursor } : {}),
        maxBytes: 900,
      });
      expect(serializedItemsBytes(page.items)).toBeLessThanOrEqual(900);
      collected.push(...page.items.map((item) => item.id));
      if (!page.has_more) break;
      expect(page.next_cursor).toBeDefined();
      cursor = page.next_cursor;
    }

    expect(new Set(collected)).toEqual(new Set(chronological.map((message) => message.id)));
    expect(collected).toHaveLength(chronological.length);
    // Budget fitting must re-fetch from the same start cursor, not skip data.
    expect(list.mock.calls.length).toBeGreaterThan(1);
  });

  it("skips pages that only contain system/idle/model-switched messages", async () => {
    const messagesDesc = [
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `msg_sys${index}`,
        type: "system",
        text: "system prompt",
        time: { created: index },
      })),
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `msg_idle${index}`,
        type: "idle",
        reason: "waiting",
        time: { created: 10 + index },
      })),
      timelineUser("msg_user1", "real user turn", 100),
      {
        id: "msg_model1",
        type: "model-switched",
        model: { providerID: "p", id: "m" },
        time: { created: 101 },
      },
    ];
    const { client, list } = makePagedTimelineClient(messagesDesc);

    const page = await fetchSessionTimeline(client, {
      sessionID: "ses_timeline2",
      limit: 5,
    });

    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.id).toBe("msg_user1");
    expect(page.has_more).toBe(false);
    expect(list.mock.calls.length).toBe(3);
  });

  it("bounds consecutive empty-page advances and reports has_more", async () => {
    const messagesDesc = Array.from({ length: 40 }, (_, index) => ({
      id: `msg_sys${index}`,
      type: "system",
      text: "system prompt",
      time: { created: index },
    }));
    const { client, list } = makePagedTimelineClient(messagesDesc);

    const page = await fetchSessionTimeline(client, {
      sessionID: "ses_timeline3",
      limit: 5,
    });

    expect(page.items).toEqual([]);
    expect(page.has_more).toBe(true);
    expect(page.next_cursor).toBe("idx:30");
    expect(list.mock.calls.length).toBe(6);
  });
});
