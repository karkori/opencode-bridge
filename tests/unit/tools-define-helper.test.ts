import { InMemoryTransport, McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "../../src/logger.js";
import type { BridgeBackend } from "../../src/opencode-client.js";
import { createBridgeServer } from "../../src/server.js";
import { createProgressHooks, defineBridgeTool, type ToolDeps } from "../../src/tools/helpers.js";
import { registerPromptTool } from "../../src/tools/prompt.js";

function unsupported(): never {
  throw new Error("Stub backend method not implemented in tools-define-helper tests");
}

function createStubBackend(overrides: Partial<BridgeBackend> = {}): BridgeBackend {
  return {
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
    listWorktrees: unsupported,
    createWorktree: unsupported,
    removeWorktree: unsupported,
    moveSession: unsupported,
    importSession: unsupported,
    listWorkspaceCommands: unsupported,
    listWorkspaceSkills: unsupported,
    findWorkspaceFiles: unsupported,
    runSessionCommand: unsupported,
    markSessionViewed: unsupported,
    getBridgeDefaults: unsupported,
    updateBridgeDefaults: unsupported,
    getActiveSecrets: () => [],
    close: () => undefined,
    ...overrides,
  };
}

function createTestDeps(backend: BridgeBackend = createStubBackend()): {
  deps: ToolDeps;
  logs: string[];
} {
  const logs: string[] = [];
  return {
    deps: {
      backend,
      logger: createLogger({
        level: "error",
        write: (line) => {
          logs.push(line);
        },
      }),
    },
    logs,
  };
}

interface JsonRpcResponseMessage {
  readonly jsonrpc: "2.0";
  readonly id: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

interface JsonRpcNotificationMessage {
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

interface TestRpcClient {
  readonly notifications: JsonRpcNotificationMessage[];
  call(
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponseMessage>;
  notify(method: string): Promise<void>;
}

function createRpcClient(transport: InMemoryTransport): TestRpcClient {
  const notifications: JsonRpcNotificationMessage[] = [];
  const pending = new Map<number, (message: JsonRpcResponseMessage) => void>();

  transport.onmessage = (message) => {
    if ("id" in message && typeof message.id === "number") {
      const resolve = pending.get(message.id);
      if (resolve !== undefined) {
        pending.delete(message.id);
        resolve(message as unknown as JsonRpcResponseMessage);
      }
      return;
    }
    if ("method" in message) {
      notifications.push(message as unknown as JsonRpcNotificationMessage);
    }
  };

  return {
    notifications,
    call(id, method, params) {
      return new Promise<JsonRpcResponseMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`RPC timeout for ${method}`));
        }, 5_000);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        void transport.send({
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        });
      });
    },
    async notify(method) {
      await transport.send({ jsonrpc: "2.0", method });
    },
  };
}

async function connectServer(server: McpServer): Promise<TestRpcClient> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await clientTransport.start();
  const client = createRpcClient(clientTransport);
  const init = await client.call(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "tools-define-helper-test", version: "1.0.0" },
  });
  expect(init.error).toBeUndefined();
  await client.notify("notifications/initialized");
  return client;
}

function createTestServer(): McpServer {
  return new McpServer(
    { name: "tools-define-helper-test", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
}

interface ListedTool {
  readonly name: string;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
  };
  readonly _meta?: {
    readonly ui?: {
      readonly visibility?: readonly string[];
    };
  };
}

describe("defineBridgeTool", () => {
  it("returns text plus structuredContent and supports result or formatText outcomes", async () => {
    const { deps } = createTestDeps();
    const server = createTestServer();

    defineBridgeTool(server, deps, {
      name: "test_echo",
      title: "Test Echo",
      description: "Echoes a message back to the caller.",
      inputSchema: z.object({ message: z.string() }),
      outputSchema: z.object({ message: z.string(), ok: z.boolean() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      execute(args) {
        return {
          text: `Echo: ${args.message}`,
          structuredContent: { message: args.message, ok: true },
        };
      },
    });

    defineBridgeTool(server, deps, {
      name: "test_format",
      title: "Test Format",
      description: "Returns a structured result formatted by formatText.",
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      formatText(result) {
        return `value=${result.value}`;
      },
      execute(args) {
        return { result: { value: args.value } };
      },
    });

    const client = await connectServer(server);
    try {
      const echo = await client.call(2, "tools/call", {
        name: "test_echo",
        arguments: { message: "hello" },
      });
      expect(echo.error).toBeUndefined();
      expect(echo.result?.["structuredContent"]).toEqual({ message: "hello", ok: true });
      expect(echo.result?.["content"]).toEqual([{ type: "text", text: "Echo: hello" }]);

      const formatted = await client.call(3, "tools/call", {
        name: "test_format",
        arguments: { value: 7 },
      });
      expect(formatted.error).toBeUndefined();
      expect(formatted.result?.["structuredContent"]).toEqual({ value: 7 });
      expect(formatted.result?.["content"]).toEqual([{ type: "text", text: "value=7" }]);
    } finally {
      await server.close();
    }
  });

  it("redacts backend secrets from error text and logs", async () => {
    const secret = "super-secret-token-xyz";
    const { deps, logs } = createTestDeps(createStubBackend({ getActiveSecrets: () => [secret] }));
    const server = createTestServer();

    defineBridgeTool(server, deps, {
      name: "test_error",
      title: "Test Error",
      description: "Always throws to exercise the error path.",
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      execute() {
        throw new Error(`Upstream failure with ${secret}`);
      },
    });

    const client = await connectServer(server);
    try {
      const response = await client.call(2, "tools/call", {
        name: "test_error",
        arguments: {},
      });
      expect(response.result?.["isError"]).toBe(true);
      const content = JSON.stringify(response.result?.["content"]);
      expect(content).toContain("Error in test_error:");
      expect(content).toContain("[REDACTED]");
      expect(content).not.toContain(secret);

      const logged = logs.join("\n");
      expect(logged).toContain('Tool "test_error" failed');
      expect(logged).toContain("[REDACTED]");
      expect(logged).not.toContain(secret);
    } finally {
      await server.close();
    }
  });

  it("forwards progressToken updates as notifications/progress", async () => {
    const { deps } = createTestDeps();
    const server = createTestServer();

    defineBridgeTool(server, deps, {
      name: "test_progress",
      title: "Test Progress",
      description: "Reports progress when the caller supplies a token.",
      inputSchema: z.object({}),
      outputSchema: z.object({ forwarded: z.boolean() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      async execute(_args, _ctx, progress) {
        await progress.onProgress?.(50, "halfway");
        return {
          text: "progress complete",
          structuredContent: { forwarded: progress.onProgress !== undefined },
        };
      },
    });

    const client = await connectServer(server);
    try {
      const withToken = await client.call(2, "tools/call", {
        name: "test_progress",
        arguments: {},
        _meta: { progressToken: "tok-42" },
      });
      expect(withToken.error).toBeUndefined();
      expect(withToken.result?.["structuredContent"]).toEqual({ forwarded: true });
      expect(client.notifications).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "tok-42", progress: 50, message: "halfway" },
      });

      const withoutToken = await client.call(3, "tools/call", {
        name: "test_progress",
        arguments: {},
      });
      expect(withoutToken.result?.["structuredContent"]).toEqual({ forwarded: false });
    } finally {
      await server.close();
    }
  });

  it("wires opencode_prompt progress updates through the real tool", async () => {
    const { deps } = createTestDeps(
      createStubBackend({
        promptSession: async (params, hooks) => {
          await hooks?.onProgress?.(25, "streaming");
          return {
            session_id: params.session_id,
            status: "completed",
            response: "Done",
          };
        },
      }),
    );
    const server = createTestServer();
    registerPromptTool(server, deps);

    const client = await connectServer(server);
    try {
      const response = await client.call(2, "tools/call", {
        name: "opencode_prompt",
        arguments: { session_id: "ses_created999", prompt: "Hello" },
        _meta: { progressToken: "tok-prompt" },
      });
      expect(response.error).toBeUndefined();
      expect(client.notifications).toContainEqual({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "tok-prompt", progress: 25, message: "streaming" },
      });
    } finally {
      await server.close();
    }
  });

  it("omits onProgress when no progressToken is present", () => {
    const notified: unknown[] = [];
    const controller = new AbortController();
    const ctx = {
      mcpReq: {
        id: 1,
        method: "tools/call",
        signal: controller.signal,
        notify: (notification: unknown): Promise<void> => {
          notified.push(notification);
          return Promise.resolve();
        },
      },
    } as unknown as ServerContext;
    const hooks = createProgressHooks(ctx);

    expect(hooks.onProgress).toBeUndefined();
    expect(hooks.signal).toBe(controller.signal);
    expect(notified).toHaveLength(0);
  });
});

describe("registered bridge tool metadata", () => {
  it("keeps 7 model-visible + 4 app-only tools and marks destructive tools", async () => {
    const server = createBridgeServer({
      backend: createStubBackend(),
      logger: createLogger({ level: "error", write: () => undefined }),
    });
    const client = await connectServer(server);
    try {
      const response = await client.call(2, "tools/list", {});
      expect(response.error).toBeUndefined();
      const tools = (response.result?.["tools"] as ListedTool[] | undefined) ?? [];

      expect(tools).toHaveLength(11);

      const appOnly = tools.filter((tool) => tool._meta?.ui?.visibility?.includes("app") === true);
      const modelVisible = tools.filter(
        (tool) => tool._meta?.ui?.visibility?.includes("app") !== true,
      );
      expect(appOnly.map((tool) => tool.name).sort()).toEqual([
        "opencode_manage_session",
        "opencode_session_timeline",
        "opencode_set_defaults",
        "opencode_summarize_session",
      ]);
      expect(modelVisible.map((tool) => tool.name).sort()).toEqual([
        "opencode_abort",
        "opencode_create_session",
        "opencode_fork_session",
        "opencode_list_models",
        "opencode_list_sessions",
        "opencode_prompt",
        "opencode_session_status",
      ]);
      expect(modelVisible).toHaveLength(7);
      expect(appOnly).toHaveLength(4);

      const abortTool = tools.find((tool) => tool.name === "opencode_abort");
      expect(abortTool?.annotations?.destructiveHint).toBe(true);

      const manageTool = tools.find((tool) => tool.name === "opencode_manage_session");
      expect(manageTool?.annotations?.destructiveHint).toBe(true);
    } finally {
      await server.close();
    }
  });
});
