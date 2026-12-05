import type { OpenCodeClient } from "@opencode/client";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import type { BridgeBackend } from "../../src/opencode-client.js";
import { OpenCodeBridgeService } from "../../src/opencode-client.js";
import { importSessionTransfer, type SessionTransferPayload } from "../../src/opencode/export.js";
import { generateSessionSummary } from "../../src/opencode/handoff.js";
import { cascadeAbortSession, collectDescendantPermissions } from "../../src/opencode/jobs.js";
import {
  type EnqueuePromptOptions,
  buildSessionPromptInput,
  enqueueAndWaitForPrompt,
} from "../../src/opencode/waiter.js";
import { createBridgeServer, SERVER_VERSION } from "../../src/server.js";

const silentLogger = createLogger({ level: "error", write: () => undefined });
const SESSION = "ses_phase10a";
const CHILD_SESSION = "ses_child10a";
const GRANDCHILD_SESSION = "ses_grand10a";
const MANAGED_SESSION = "ses_manage10a";

function sessionInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SESSION,
    projectID: "proj_1",
    title: "Phase 10 session",
    agent: "build",
    model: { providerID: "opencode-go", id: "deepseek-v4.1-flash" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    outcome: "succeeded" as const,
    location: { directory: "/workspace/app" },
    ...overrides,
  };
}

function userMessage(id: string, text: string, created = 1_000): Record<string, unknown> {
  return { id, type: "user", text, time: { created } };
}

interface SubscribeOptions {
  readonly signal: AbortSignal;
  readonly onActivity?: () => void;
}

function createStream(events: readonly Record<string, unknown>[]) {
  return (options: SubscribeOptions): AsyncIterable<unknown> => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "server.connected" };
      for (const event of events) {
        if (options.signal.aborted) return;
        options.onActivity?.();
        yield event;
      }
      await new Promise<void>((resolve) => {
        if (options.signal.aborted) {
          resolve();
          return;
        }
        options.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  });
}

interface JsonRpcResponseMessage {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

async function rpcCall(
  clientTransport: InMemoryTransport,
  id: number,
  method: string,
  params?: Record<string, unknown>,
): Promise<JsonRpcResponseMessage> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout for ${method}`)), 5_000);
    const prevHandler = clientTransport.onmessage;
    clientTransport.onmessage = (message) => {
      if ("id" in message && message.id === id) {
        clearTimeout(timer);
        if (prevHandler !== undefined) {
          clientTransport.onmessage = prevHandler;
        } else {
          delete clientTransport.onmessage;
        }
        resolvePromise(message as unknown as JsonRpcResponseMessage);
      }
    };
    void clientTransport.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
  });
}

describe("Phase 10 prompt orchestration (F10-A)", () => {
  it("forwards request_id, delivery, attachments and max_cost_usd in wait=false mode", async () => {
    const prompt = vi.fn().mockResolvedValue({
      id: "inbox_1",
      sessionID: SESSION,
      type: "user",
      delivery: "steer",
      time: { created: 1 },
      payload: { text: "hello" },
    });
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        prompt,
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const result = await service.promptSession({
      session_id: SESSION,
      prompt: "hello",
      wait: false,
      request_id: "req_phase10",
      delivery: "steer",
      attachments: { files: ["src/app.ts"], skills: ["review"], agents: ["build"] },
      max_cost_usd: 1.5,
    });

    const input = prompt.mock.calls[0]?.[0] as Record<string, unknown> | undefined;
    const files = input?.["files"] as Array<{ uri: string; name?: string }> | undefined;
    expect(input?.["id"]).toBe("req_phase10");
    expect(input?.["delivery"]).toBe("steer");
    expect(files?.[0]?.name).toBe("app.ts");
    expect(files?.[0]?.uri).toMatch(/^file:/);
    expect(input?.["skills"]).toEqual([{ id: "review" }]);
    expect(input?.["agents"]).toEqual([{ name: "build" }]);
    expect(result.status).toBe("running");
    expect(result.note).toContain("max_cost_usd");
  });

  it("uses one SessionPromptInput builder for both blocking and non-blocking prompts", () => {
    const options: EnqueuePromptOptions = {
      sessionID: SESSION,
      promptText: "do it",
      timeoutMs: 1_000,
      includeDiff: false,
      effectiveMode: "safe",
      hooks: {},
      promptId: "req_builder",
      delivery: "queue",
      attachments: { files: ["notes.md"], skills: ["impl"], agents: ["build"] },
    };

    const built = buildSessionPromptInput(options);
    expect(built.sessionID).toBe(SESSION);
    expect(built.text).toBe("do it");
    expect(built.id).toBe("req_builder");
    expect(built.delivery).toBe("queue");
    expect(built.files).toHaveLength(1);
    expect(built.files?.[0]?.uri).toMatch(/^file:/);
    expect(built.skills).toEqual([{ id: "impl" }]);
    expect(built.agents).toEqual([{ name: "build" }]);
  });

  it("warns at 80% and preventive auto-aborts once max_cost_usd is reached", async () => {
    const interrupt = vi.fn().mockResolvedValue({ interrupted: true });
    const fakeClient = {
      event: {
        subscribe: createStream([
          { type: "session.usage.updated", data: { sessionID: SESSION, cost: 0.85 } },
          { type: "session.usage.updated", data: { sessionID: SESSION, cost: 1.2 } },
        ]),
      },
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo({ cost: 0 })),
        active: vi.fn().mockResolvedValue({ [SESSION]: "running" }),
        list: vi.fn().mockResolvedValue({ data: [], cursor: {} }),
        diff: vi.fn().mockResolvedValue([]),
        prompt: vi.fn().mockResolvedValue({
          id: "inbox_1",
          sessionID: SESSION,
          type: "user",
          delivery: "queue",
          time: { created: 1 },
          payload: { text: "go" },
        }),
        interrupt,
        inbox: {
          list: vi.fn().mockResolvedValue([]),
          cancel: vi.fn().mockResolvedValue(undefined),
        },
        form: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn().mockResolvedValue(undefined) },
      },
      message: { list: vi.fn().mockResolvedValue({ data: [], cursor: {} }) },
      permission: { list: vi.fn().mockResolvedValue([]) },
      experimental: { job: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() } },
    } as unknown as OpenCodeClient;

    const progress: string[] = [];
    const result = await enqueueAndWaitForPrompt(
      fakeClient,
      {
        sessionID: SESSION,
        promptText: "go",
        timeoutMs: 2_000,
        includeDiff: false,
        effectiveMode: "safe",
        hooks: {
          onProgress: (_percent, message) => {
            progress.push(message);
          },
        },
        maxCostUsd: 1,
      },
      {
        config: { maxDiffChars: 2_000, maxMessageChars: 600 },
        logger: silentLogger,
        getSecrets: () => [],
        pollIntervalMs: 50,
        bgHandoffGraceMs: 10,
        abortSettleMs: 0,
      },
    );

    expect(progress.some((message) => message.includes("Cost budget warning"))).toBe(true);
    expect(result.status).toBe("interrupted");
    expect(result.cost_limit_exceeded).toBe(true);
    expect(result.error).toContain("max_cost_usd");
    expect(interrupt).toHaveBeenCalledWith({ sessionID: SESSION });
  });
});

describe("Phase 10 cascade abort & descendant permissions (F10-A)", () => {
  function cascadeClient() {
    const child = sessionInfo({
      id: CHILD_SESSION,
      parentID: SESSION,
      title: "Child",
      time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    });
    const grandchild = sessionInfo({
      id: GRANDCHILD_SESSION,
      parentID: CHILD_SESSION,
      title: "Grandchild",
      time: { created: 1_000, updated: 2_000, busy: 1_500, idle: 2_000 },
    });
    const list = vi.fn().mockImplementation((input: { parentID: string }) => {
      if (input.parentID === SESSION) return Promise.resolve({ data: [child], cursor: {} });
      if (input.parentID === CHILD_SESSION) {
        return Promise.resolve({ data: [grandchild], cursor: {} });
      }
      return Promise.resolve({ data: [], cursor: {} });
    });
    const inboxCancel = vi.fn().mockResolvedValue(undefined);
    const formCancel = vi.fn().mockResolvedValue(undefined);
    const interrupt = vi.fn().mockResolvedValue({ interrupted: true });
    const permissionList = vi.fn().mockImplementation((input: { sessionID: string }) => {
      if (input.sessionID === GRANDCHILD_SESSION) {
        return Promise.resolve([
          { id: "perm_grand", action: "write", resources: ["src/grand.ts"] },
        ]);
      }
      return Promise.resolve([]);
    });

    const client = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        active: vi.fn().mockResolvedValue({ [SESSION]: "running", [CHILD_SESSION]: "running" }),
        list,
        interrupt,
        inbox: {
          list: vi.fn().mockResolvedValue([
            {
              id: "inbox_1",
              sessionID: SESSION,
              type: "user",
              delivery: "queue",
              time: { created: 1 },
              payload: { text: "queued" },
            },
          ]),
          cancel: inboxCancel,
        },
        form: {
          list: vi.fn().mockResolvedValue([{ id: "form_1", title: "Confirm", fields: [] }]),
          cancel: formCancel,
        },
      },
      permission: { list: permissionList },
      experimental: { job: { list: vi.fn().mockResolvedValue([]), cancel: vi.fn() } },
    } as unknown as OpenCodeClient;

    return { client, inboxCancel, formCancel, interrupt };
  }

  it("collects grandchild permissions without including the root session", async () => {
    const { client } = cascadeClient();
    const permissions = await collectDescendantPermissions(client, SESSION);
    expect(permissions).toEqual([
      {
        session_id: GRANDCHILD_SESSION,
        id: "perm_grand",
        action: "write",
        resources: ["src/grand.ts"],
      },
    ]);
  });

  it("cancels queued inbox items and pending forms across the tree before interrupting", async () => {
    const { client, inboxCancel, formCancel, interrupt } = cascadeClient();
    const result = await cascadeAbortSession(client, SESSION, 0);

    // Root + child + grandchild each had one inbox item and one form.
    expect(result.cancelled_inbox_items).toBe(3);
    expect(result.cancelled_forms).toBe(3);
    expect(result.interrupted).toBe(true);
    expect(inboxCancel).toHaveBeenCalledWith({ sessionID: SESSION, inboxID: "inbox_1" });
    expect(inboxCancel).toHaveBeenCalledWith({ sessionID: CHILD_SESSION, inboxID: "inbox_1" });
    expect(formCancel).toHaveBeenCalledWith({
      sessionID: GRANDCHILD_SESSION,
      formID: "form_1",
      message: "Cancelled by opencode_abort.",
    });
    expect(interrupt).toHaveBeenCalledWith({ sessionID: SESSION });
    expect(interrupt).toHaveBeenCalledWith({ sessionID: CHILD_SESSION });
  });
});

describe("Phase 10 worktree isolation (F10-A)", () => {
  let baseDir = "";
  let canonicalBase = "";
  let worktreeDir = "";

  beforeAll(async () => {
    baseDir = await mkdtemp(path.join(tmpdir(), "bridge-wt-"));
    canonicalBase = await realpath(baseDir);
    worktreeDir = path.join(canonicalBase, "wt-one");
    await mkdir(worktreeDir, { recursive: true });
  });

  afterAll(async () => {
    if (baseDir.length > 0) await rm(baseDir, { recursive: true, force: true });
  });

  it("creates a session inside the new worktree and exposes list/remove/move", async () => {
    const locationGet = vi.fn().mockResolvedValue({ project: { id: "proj_wt" } });
    const worktreeList = vi.fn().mockResolvedValue([{ directory: worktreeDir, strategy: "git" }]);
    const worktreeCreate = vi.fn().mockResolvedValue({ directory: worktreeDir });
    const worktreeRemove = vi.fn().mockResolvedValue(undefined);
    const sessionCreate = vi.fn().mockResolvedValue(
      sessionInfo({
        id: "ses_wtcreated",
        location: { directory: worktreeDir },
      }),
    );
    const sessionMove = vi.fn().mockResolvedValue(undefined);

    const fakeClient = {
      location: { get: locationGet },
      worktree: { list: worktreeList, create: worktreeCreate, remove: worktreeRemove },
      session: {
        create: sessionCreate,
        move: sessionMove,
        get: vi.fn().mockResolvedValue(sessionInfo()),
      },
    } as unknown as OpenCodeClient;

    const service = new OpenCodeBridgeService(loadConfig({}), silentLogger, undefined, {
      client: fakeClient,
    });

    const created = await service.createSession({
      cwd: canonicalBase,
      title: "Worktree session",
      worktree: { name: "wt-one" },
    });

    expect(worktreeCreate).toHaveBeenCalledWith(
      expect.objectContaining({ projectID: "proj_wt", name: "wt-one" }),
    );
    expect(sessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ location: { directory: worktreeDir } }),
    );
    expect(created.cwd).toBe(worktreeDir);
    expect(created.worktree_directory).toBe(worktreeDir);

    expect(await service.listWorktrees({ cwd: canonicalBase })).toEqual([
      { directory: worktreeDir, name: "wt-one", strategy: "git" },
    ]);
    expect(await service.removeWorktree({ cwd: canonicalBase, directory: worktreeDir })).toEqual({
      directory: worktreeDir,
      removed: true,
    });
    expect(
      await service.moveSession({ session_id: MANAGED_SESSION, directory: worktreeDir }),
    ).toEqual({ session_id: MANAGED_SESSION, directory: worktreeDir });

    expect(worktreeList).toHaveBeenCalledWith({ projectID: "proj_wt" });
    expect(worktreeRemove).toHaveBeenCalledWith({
      projectID: "proj_wt",
      directory: worktreeDir,
      force: false,
    });
    expect(sessionMove).toHaveBeenCalledWith({
      sessionID: MANAGED_SESSION,
      directory: worktreeDir,
    });
  });
});

describe("Phase 10 Handoff 2.0 (F10-B)", () => {
  function handoffDeps() {
    return {
      config: { maxDiffChars: 2_000, maxMessageChars: 2_000 },
      logger: silentLogger,
      getSecrets: () => [] as readonly string[],
    };
  }

  it("prefers experimental.generate.text with an explicit model and abort budget", async () => {
    const generateText = vi.fn().mockResolvedValue({ text: "Fast handoff brief" });
    const generate = vi.fn();
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([]),
        context: vi.fn().mockResolvedValue([userMessage("m1", "Please ship it")]),
        generate,
      },
      message: { list: vi.fn() },
      experimental: { generate: { text: generateText } },
    } as unknown as OpenCodeClient;

    const result = await generateSessionSummary(
      fakeClient,
      { session_id: SESSION, model: "opencode-go/deepseek-v4.1-flash#high" },
      handoffDeps(),
      { timeoutMs: 5_000 },
    );

    const [input, requestOptions] = generateText.mock.calls[0] as [
      Record<string, unknown>,
      { signal?: AbortSignal } | undefined,
    ];
    expect(input["model"]).toEqual({
      providerID: "opencode-go",
      id: "deepseek-v4.1-flash",
      variant: "high",
    });
    expect(requestOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(result.generated_by_model).toBe(true);
    expect(result.summary).toContain("Fast handoff brief");
    expect(generate).not.toHaveBeenCalled();
  });

  it("falls back to session.generate, then to the compact transcript", async () => {
    const generateText = vi.fn().mockRejectedValue(new Error("generate.text unavailable"));
    const generate = vi.fn().mockResolvedValue({ text: "session.generate brief" });
    const fakeClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([]),
        context: vi.fn().mockResolvedValue([userMessage("m1", "First message")]),
        generate,
      },
      message: { list: vi.fn() },
      experimental: { generate: { text: generateText } },
    } as unknown as OpenCodeClient;

    const generated = await generateSessionSummary(
      fakeClient,
      { session_id: SESSION },
      handoffDeps(),
      { timeoutMs: 5_000 },
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generated.generated_by_model).toBe(true);
    expect(generated.summary).toContain("session.generate brief");

    const fallbackClient = {
      session: {
        get: vi.fn().mockResolvedValue(sessionInfo()),
        diff: vi.fn().mockResolvedValue([]),
        generate: vi.fn().mockRejectedValue(new Error("offline")),
      },
      message: {
        list: vi.fn().mockResolvedValue({
          data: [userMessage("m2", "Only a transcript remains")],
          cursor: {},
        }),
      },
    } as unknown as OpenCodeClient;

    const fallback = await generateSessionSummary(
      fallbackClient,
      { session_id: SESSION },
      handoffDeps(),
    );
    expect(fallback.generated_by_model).toBe(false);
    expect(fallback.summary).toContain("Only a transcript remains");
  });
});

describe("Phase 10 session import (F10-B)", () => {
  it("imports a transfer payload with deep redaction and reports the new session", async () => {
    const secret = ["sk", "phase10", "import", "fixture"].join("-");
    const importMock = vi.fn().mockResolvedValue(
      sessionInfo({
        id: "ses_imported1",
        title: "Imported session",
      }),
    );
    const fakeClient = {
      experimental: { session: { import: importMock } },
    } as unknown as OpenCodeClient;

    const data = {
      info: {
        id: "ses_transfer1",
        projectID: "proj_1",
        title: `Transfer ${secret}`,
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1_000, updated: 2_000 },
        location: { directory: "/workspace/app" },
      },
      messages: [{ id: "m1", type: "user", text: `hello ${secret}`, time: { created: 1_000 } }],
    } satisfies SessionTransferPayload;

    const result = await importSessionTransfer(fakeClient, { data }, [secret]);

    const sent = importMock.mock.calls[0]?.[0] as unknown;
    expect(JSON.stringify(sent)).not.toContain(secret);
    expect(result.session_id).toBe("ses_imported1");
    expect(result.message_count).toBe(1);
    expect(result.redacted).toBe(true);
  });
});

function unsupported(): never {
  throw new Error("Stub backend method not implemented in phase10 tests");
}

function createManageStub() {
  const worktrees = [{ directory: "/workspace/app-wt", name: "app-wt", strategy: "git" }];
  const createWorktree = vi.fn().mockResolvedValue({
    directory: "/workspace/app-wt",
    name: "app-wt",
    start_command: { started: true, shell_id: "sh_1" },
  });
  const removeWorktree = vi.fn().mockResolvedValue({
    directory: "/workspace/app-wt",
    removed: true as const,
  });
  const moveSession = vi.fn().mockResolvedValue({
    session_id: MANAGED_SESSION,
    directory: "/workspace/app-wt",
  });
  const importSession = vi.fn().mockResolvedValue({
    session_id: "ses_imported9",
    title: "Imported",
    cwd: "/workspace/app",
    message_count: 1,
    redacted: false,
  });
  const listWorkspaceCommands = vi.fn().mockResolvedValue([{ name: "review" }]);
  const listWorkspaceSkills = vi.fn().mockResolvedValue([{ id: "skill-a", name: "Skill A" }]);
  const findWorkspaceFiles = vi.fn().mockResolvedValue([{ path: "src/app.ts", type: "file" }]);
  const runSessionCommand = vi.fn().mockResolvedValue({
    session_id: MANAGED_SESSION,
    command: "review",
    queued: true,
  });
  const markSessionViewed = vi.fn().mockResolvedValue({
    session_id: MANAGED_SESSION,
    viewed: true,
  });

  const backend: BridgeBackend = {
    listModels: unsupported,
    listSessions: unsupported,
    createSession: unsupported,
    promptSession: unsupported,
    getSessionStatus: unsupported,
    forkSession: unsupported,
    abortSession: unsupported,
    summarizeSession: unsupported,
    replyPermission: unsupported,
    renameSession: unsupported,
    setSessionArchived: unsupported,
    deleteSession: unsupported,
    reconnectDaemon: unsupported,
    revertSession: unsupported,
    cancelJob: unsupported,
    exportSession: unsupported,
    getSessionTimeline: unsupported,
    listWorktrees: vi.fn().mockResolvedValue(worktrees),
    createWorktree,
    removeWorktree,
    moveSession,
    importSession,
    listWorkspaceCommands,
    listWorkspaceSkills,
    findWorkspaceFiles,
    runSessionCommand,
    markSessionViewed,
    getBridgeDefaults: unsupported,
    updateBridgeDefaults: unsupported,
    getActiveSecrets: () => [],
    close: () => undefined,
  };

  return {
    backend,
    spies: {
      createWorktree,
      removeWorktree,
      moveSession,
      importSession,
      listWorkspaceCommands,
      listWorkspaceSkills,
      findWorkspaceFiles,
      runSessionCommand,
      markSessionViewed,
    },
  };
}

describe("Phase 10 app-only manage_session actions", () => {
  it("exposes the new app-only actions with UI-compatible payloads", async () => {
    const { backend, spies } = createManageStub();
    const server = createBridgeServer({ backend, logger: silentLogger });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await clientTransport.start();

    const init = await rpcCall(clientTransport, 1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "phase10-client", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect((init.result?.["serverInfo"] as { version?: string } | undefined)?.version).toBe(
      SERVER_VERSION,
    );
    await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const call = async (id: number, args: Record<string, unknown>) => {
      const response = await rpcCall(clientTransport, id, "tools/call", {
        name: "opencode_manage_session",
        arguments: args,
      });
      expect(response.error).toBeUndefined();
      expect(response.result?.["isError"]).not.toBe(true);
      return response.result?.["structuredContent"] as Record<string, unknown>;
    };

    const list = await call(2, { action: "worktree_list", cwd: "/workspace/app" });
    expect(list["worktrees"]).toEqual([
      { directory: "/workspace/app-wt", name: "app-wt", strategy: "git" },
    ]);

    const created = await call(3, {
      action: "worktree_create",
      cwd: "/workspace/app",
      name: "app-wt",
      start_command: "npm run dev",
    });
    expect(spies.createWorktree).toHaveBeenCalledWith({
      cwd: "/workspace/app",
      name: "app-wt",
      start_command: "npm run dev",
    });
    expect(created["directory"]).toBe("/workspace/app-wt");
    expect(created["start_command"]).toEqual({ started: true, shell_id: "sh_1" });

    const removed = await call(4, {
      action: "worktree_remove",
      cwd: "/workspace/app",
      directory: "/workspace/app-wt",
      force: true,
    });
    expect(removed["removed"]).toBe(true);
    expect(spies.removeWorktree).toHaveBeenCalledWith({
      cwd: "/workspace/app",
      directory: "/workspace/app-wt",
      force: true,
    });

    const moved = await call(5, {
      action: "move_session",
      session_id: MANAGED_SESSION,
      directory: "/workspace/app-wt",
    });
    expect(moved["directory"]).toBe("/workspace/app-wt");

    const imported = await call(6, {
      action: "import",
      data: { info: { id: "ses_src" }, messages: [{ id: "m1" }] },
      cwd: "/workspace/app",
    });
    expect(imported["session_id"]).toBe("ses_imported9");
    expect(imported["redacted"]).toBe(false);

    const commands = await call(7, { action: "list_commands", cwd: "/workspace/app" });
    expect(commands["commands"]).toEqual([{ name: "review" }]);

    const skills = await call(8, { action: "list_skills", cwd: "/workspace/app" });
    expect(skills["skills"]).toEqual([{ id: "skill-a", name: "Skill A" }]);

    const files = await call(9, {
      action: "find_files",
      cwd: "/workspace/app",
      query: "app",
    });
    expect(files["files"]).toEqual([{ path: "src/app.ts", type: "file" }]);

    const ran = await call(10, {
      action: "run_command",
      session_id: MANAGED_SESSION,
      command: "/review",
      arguments: "--strict",
    });
    expect(ran["queued"]).toBe(true);
    expect(spies.runSessionCommand).toHaveBeenCalledWith({
      session_id: MANAGED_SESSION,
      command: "/review",
      arguments: "--strict",
    });

    const viewed = await call(11, { action: "mark_viewed", session_id: MANAGED_SESSION });
    expect(viewed["viewed"]).toBe(true);

    await server.close();
  });
});
