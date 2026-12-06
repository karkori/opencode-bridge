import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/logger.js";
import type { BridgeBackend } from "../../src/opencode-client.js";
import { SERVER_NAME, SERVER_VERSION, createBridgeServer } from "../../src/server.js";
import {
  MCP_APP_MIME_TYPE,
  OPENCODE_PANEL_URI,
  PANEL_PLACEHOLDER_MARKER,
} from "../../src/ui-resource.js";

function createStubBackend(): BridgeBackend {
  return {
    listModels: () =>
      Promise.resolve({
        cwd: "/workspace/demo",
        default_model: "opencode-go/deepseek-v4.1-flash",
        providers: [{ id: "opencode-go", name: "OpenCode Go", activation: "auto" }],
        models: [
          {
            model: "opencode-go/deepseek-v4.1-flash",
            provider: "opencode-go",
            name: "DeepSeek V4.1 Flash",
            status: "active",
            variants: ["default"],
            context_limit: 128_000,
            output_limit: 8_192,
          },
        ],
        filtered_out_count: 1,
        agents: [{ id: "build", name: "Build", mode: "primary" }],
        usage_stats: {
          sessions: 12,
          subagents: 3,
          prompts: 40,
          cost_usd: 2.5,
          total_tokens: 15_000,
          active_days: 5,
          streak_days: 2,
        },
      }),
    listSessions: () =>
      Promise.resolve({
        active_count: 0,
        sessions: [
          {
            session_id: "ses_demo1234",
            title: "Code review",
            status: "idle",
            cwd: "/workspace/demo",
            model: "opencode-go/deepseek-v4.1-flash",
            agent: "build",
            updated_at: "2026-12-01T10:00:00.000Z",
            created_at: "2026-12-01T09:50:00.000Z",
          },
        ],
      }),
    createSession: (params) =>
      Promise.resolve({
        session_id: "ses_created999",
        title: params.title ?? "(auto-titled)",
        cwd: params.cwd,
        model: params.model ?? "opencode-go/deepseek-v4.1-flash",
        agent: params.agent ?? "build",
        permission_mode: params.permission_mode ?? "safe",
      }),
    promptSession: (params) => {
      if (params.prompt.includes("TRIGGER_SECRET_ERR")) {
        return Promise.reject(new Error("Upstream failure with super-secret-token-xyz"));
      }
      return Promise.resolve({
        session_id: params.session_id,
        status: params.wait === false ? "running" : "completed",
        model: params.model ?? "opencode-go/deepseek-v4.1-flash",
        agent: params.agent ?? "build",
        ...(params.wait === false ? {} : { response: `Echo: ${params.prompt}` }),
        diff: {
          files_changed: 0,
          total_additions: 0,
          total_deletions: 0,
          truncated: false,
          files: [],
        },
      });
    },
    getSessionStatus: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        title: "Code review",
        cwd: "/workspace/demo",
        status: "idle",
        model: "opencode-go/deepseek-v4.1-flash",
        agent: "build",
        updated_at: "2026-12-01T10:00:00.000Z",
        pending_permissions: [],
        recent_messages: [],
      }),
    forkSession: (params) =>
      Promise.resolve({
        session_id: "ses_forked777",
        parent_session_id: params.session_id,
        title: "Code review (fork)",
        cwd: "/workspace/demo",
      }),
    abortSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        interrupted: true,
      }),
    summarizeSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        title: "Code review",
        cwd: "/workspace/demo",
        model: "opencode-go/deepseek-v4.1-flash",
        agent: "build",
        summary: "1. Goal: review module\n2. Decisions: keep MCP v2",
        generated_by_model: true,
      }),
    replyPermission: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        request_id: params.request_id,
        decision: params.decision,
      }),
    renameSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        title: params.title,
      }),
    setSessionArchived: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        archived: params.archived,
      }),
    deleteSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        deleted: true,
      }),
    reconnectDaemon: () =>
      Promise.resolve({
        connected: true,
        version: "2.4.3",
        source: "service.json",
      }),
    revertSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        message_id: params.message_id,
        reverted_files: 2,
      }),
    cancelJob: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        job_id: params.job_id,
        cancelled: true,
      }),
    exportSession: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        title: "Demo",
        message_count: 2,
        markdown: "# Demo\n\n## User\n\nHello",
        ...(params.save_to_file
          ? { saved_path: `/workspace/demo/.opencode/exports/opencode-${params.session_id}.md` }
          : {}),
      }),
    getSessionTimeline: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        items: [
          {
            kind: "user",
            id: "msg_1",
            created_at: "2026-12-01T19:00:00.000Z",
            text: "Hello",
            truncated: false,
          },
          {
            kind: "assistant",
            id: "msg_2",
            created_at: "2026-12-01T19:00:01.000Z",
            completed_at: "2026-12-01T19:00:03.000Z",
            in_progress: false,
            model: "opencode-go/deepseek-v4.1-flash",
            agent: "build",
            finish: "stop",
            reasoning: [{ text: "Checking", truncated: false, duration_ms: 500 }],
            tools: [],
            text: "Hi!",
            text_truncated: false,
          },
        ],
        has_more: false,
      }),
    listWorktrees: () => Promise.resolve([{ directory: "/workspace/demo-wt", name: "demo-wt" }]),
    createWorktree: (params) =>
      Promise.resolve({
        directory: "/workspace/demo-wt",
        ...(params.name !== undefined ? { name: params.name } : {}),
      }),
    removeWorktree: (params) => Promise.resolve({ directory: params.directory, removed: true }),
    moveSession: (params) =>
      Promise.resolve({ session_id: params.session_id, directory: params.directory }),
    importSession: (params) =>
      Promise.resolve({
        session_id: "ses_imported999",
        title: "Imported",
        cwd: params.cwd ?? "/workspace/demo",
        message_count: params.data.messages.length,
        redacted: false,
      }),
    listWorkspaceCommands: () => Promise.resolve([{ name: "review", description: "Review" }]),
    listWorkspaceSkills: () =>
      Promise.resolve([{ id: "skill-a", name: "Skill A", description: "Demo" }]),
    findWorkspaceFiles: () => Promise.resolve([{ path: "src/app.ts", type: "file" as const }]),
    runSessionCommand: (params) =>
      Promise.resolve({
        session_id: params.session_id,
        command: params.command,
        queued: true,
      }),
    markSessionViewed: (params) => Promise.resolve({ session_id: params.session_id, viewed: true }),
    getBridgeDefaults: () => Promise.resolve({}),
    updateBridgeDefaults: (patch) =>
      Promise.resolve({
        ...(patch.default_model ? { default_model: patch.default_model } : {}),
        ...(patch.default_agent ? { default_agent: patch.default_agent } : {}),
        ...(patch.default_permission_mode
          ? { default_permission_mode: patch.default_permission_mode }
          : {}),
        updated_at: "2026-12-01T19:00:00.000Z",
      }),
    getActiveSecrets: () => ["super-secret-token-xyz"],
    close: () => undefined,
  };
}

interface JsonRpcResponseMessage {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

interface ListedTool {
  readonly name: string;
  readonly _meta?: {
    readonly ui?: {
      readonly visibility?: readonly string[];
    };
  };
}

interface PendingStdioCall {
  readonly resolve: (message: JsonRpcResponseMessage) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface StdioRpcClient {
  call(
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<JsonRpcResponseMessage>;
  notify(method: string): void;
  getStderr(): string;
}

function createStdioRpcClient(child: ChildProcessWithoutNullStreams): StdioRpcClient {
  let stdoutBuffer = "";
  let stderrText = "";
  const pending = new Map<number, PendingStdioCall>();

  function rejectAll(error: Error): void {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        let message: JsonRpcResponseMessage;
        try {
          message = JSON.parse(line) as JsonRpcResponseMessage;
        } catch {
          rejectAll(new Error(`Received non-JSON output on stdout: ${line.slice(0, 200)}`));
          return;
        }
        const entry = pending.get(message.id);
        if (entry !== undefined) {
          clearTimeout(entry.timer);
          pending.delete(message.id);
          entry.resolve(message);
        }
      }
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk: string) => {
    stderrText += chunk;
  });
  child.stdin.on("error", (error) => rejectAll(error));
  child.once("error", (error) => rejectAll(error));
  child.once("exit", (code, signal) => {
    rejectAll(new Error(`Server exited before responding (code=${code}, signal=${signal})`));
  });

  return {
    call(id, method, params) {
      return new Promise((resolvePromise, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Stdio RPC timeout for ${method}`));
        }, 8_000);
        pending.set(id, { resolve: resolvePromise, reject, timer });
        const request = {
          jsonrpc: "2.0",
          id,
          method,
          ...(params !== undefined ? { params } : {}),
        };
        child.stdin.write(`${JSON.stringify(request)}\n`);
      });
    },
    notify(method) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
    },
    getStderr() {
      return stderrText;
    },
  };
}

interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<ProcessExit | undefined> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise) => {
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolvePromise(undefined);
    }, timeoutMs);
    child.once("exit", onExit);
  });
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
    void clientTransport.send({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
  });
}

describe("MCP v2 server integration (InMemoryTransport)", () => {
  it("registers all 7 tools, executes them cleanly, validates session_id, and redacts errors", async () => {
    const logger = createLogger({ level: "error", write: () => undefined });
    const server = createBridgeServer({ backend: createStubBackend(), logger });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);
    await clientTransport.start();

    const init = await rpcCall(clientTransport, 1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest-client", version: "1.0.0" },
    });
    expect(init.error).toBeUndefined();
    expect((init.result?.["serverInfo"] as { version?: string } | undefined)?.version).toBe(
      SERVER_VERSION,
    );

    await clientTransport.send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const toolsList = await rpcCall(clientTransport, 2, "tools/list", {});
    const tools =
      (toolsList.result?.["tools"] as Array<{ name: string; _meta?: Record<string, unknown> }>) ??
      [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "opencode_abort",
      "opencode_create_session",
      "opencode_fork_session",
      "opencode_list_models",
      "opencode_list_sessions",
      "opencode_manage_session",
      "opencode_prompt",
      "opencode_session_status",
      "opencode_session_timeline",
      "opencode_set_defaults",
      "opencode_summarize_session",
    ]);

    const setDefaultsTool = tools.find((t) => t.name === "opencode_set_defaults");
    expect(setDefaultsTool?._meta).toMatchObject({
      ui: { visibility: ["app"] },
    });

    const summarizeTool = tools.find((t) => t.name === "opencode_summarize_session");
    expect(summarizeTool?._meta).toMatchObject({
      ui: { visibility: ["app"] },
    });

    const manageTool = tools.find((t) => t.name === "opencode_manage_session");
    expect(manageTool?._meta).toMatchObject({
      ui: { visibility: ["app"] },
    });

    const timelineTool = tools.find((t) => t.name === "opencode_session_timeline");
    expect(timelineTool?._meta).toMatchObject({
      ui: { visibility: ["app"] },
    });

    const timelineRes = await rpcCall(clientTransport, 23, "tools/call", {
      name: "opencode_session_timeline",
      arguments: { session_id: "ses_created999", limit: 20 },
    });
    expect(
      (timelineRes.result?.["structuredContent"] as { items: unknown[] })["items"],
    ).toHaveLength(2);

    const manageRes = await rpcCall(clientTransport, 24, "tools/call", {
      name: "opencode_manage_session",
      arguments: {
        action: "reply_permission",
        session_id: "ses_created999",
        request_id: "perm_123",
        decision: "once",
      },
    });
    expect((manageRes.result?.["structuredContent"] as Record<string, unknown>)["decision"]).toBe(
      "once",
    );

    const renameRes = await rpcCall(clientTransport, 25, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "rename", session_id: "ses_created999", title: "New Title" },
    });
    expect((renameRes.result?.["structuredContent"] as Record<string, unknown>)["title"]).toBe(
      "New Title",
    );

    const archiveRes = await rpcCall(clientTransport, 26, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "archive", session_id: "ses_created999" },
    });
    expect((archiveRes.result?.["structuredContent"] as Record<string, unknown>)["archived"]).toBe(
      true,
    );

    const deleteRes = await rpcCall(clientTransport, 27, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "delete", session_id: "ses_created999" },
    });
    expect((deleteRes.result?.["structuredContent"] as Record<string, unknown>)["deleted"]).toBe(
      true,
    );

    const reconnectRes = await rpcCall(clientTransport, 28, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "reconnect" },
    });
    expect(
      (reconnectRes.result?.["structuredContent"] as Record<string, unknown>)["connected"],
    ).toBe(true);

    const revertRes = await rpcCall(clientTransport, 29, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "revert", session_id: "ses_created999", message_id: "msg_1" },
    });
    expect(
      (revertRes.result?.["structuredContent"] as Record<string, unknown>)["reverted_files"],
    ).toBe(2);

    const cancelJobRes = await rpcCall(clientTransport, 30, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "cancel_job", session_id: "ses_created999", job_id: "job_1" },
    });
    expect(
      (cancelJobRes.result?.["structuredContent"] as Record<string, unknown>)["cancelled"],
    ).toBe(true);

    const exportRes = await rpcCall(clientTransport, 31, "tools/call", {
      name: "opencode_manage_session",
      arguments: { action: "export", session_id: "ses_created999", save_to_file: true },
    });
    expect((exportRes.result?.["structuredContent"] as Record<string, unknown>)["saved_path"]).toBe(
      "/workspace/demo/.opencode/exports/opencode-ses_created999.md",
    );

    const listModelsRes = await rpcCall(clientTransport, 32, "tools/call", {
      name: "opencode_list_models",
      arguments: { cwd: "/workspace/demo" },
    });
    expect(
      (listModelsRes.result?.["structuredContent"] as Record<string, unknown>)["usage_stats"],
    ).toMatchObject({ sessions: 12, prompts: 40 });

    const summarizeRes = await rpcCall(clientTransport, 23, "tools/call", {
      name: "opencode_summarize_session",
      arguments: { session_id: "ses_created999" },
    });
    expect(
      (summarizeRes.result?.["structuredContent"] as Record<string, unknown>)["generated_by_model"],
    ).toBe(true);

    const defaultsRes = await rpcCall(clientTransport, 22, "tools/call", {
      name: "opencode_set_defaults",
      arguments: {
        default_model: "github-copilot/gemini-4-neon#high",
        default_agent: "build",
        default_permission_mode: "readonly",
      },
    });
    expect(
      (defaultsRes.result?.["structuredContent"] as Record<string, unknown>)["default_model"],
    ).toBe("github-copilot/gemini-4-neon#high");

    const listSessionsTool = tools.find((t) => t.name === "opencode_list_sessions");
    expect(listSessionsTool?._meta).toMatchObject({
      ui: { resourceUri: "ui://opencode-bridge/panel.html" },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "OpenCode" },
          { type: "global", title: "OpenCode" },
        ],
      },
    });

    const resourcesList = await rpcCall(clientTransport, 20, "resources/list", {});
    const resources =
      (resourcesList.result?.["resources"] as Array<{ uri: string; mimeType?: string }>) ?? [];
    expect(resources).toContainEqual(
      expect.objectContaining({
        uri: "ui://opencode-bridge/panel.html",
        mimeType: "text/html;profile=mcp-app",
      }),
    );

    const panelRead = await rpcCall(clientTransport, 21, "resources/read", {
      uri: "ui://opencode-bridge/panel.html",
    });
    const contents =
      (panelRead.result?.["contents"] as Array<{ mimeType?: string; text?: string }>) ?? [];
    expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
    expect(contents[0]?.text).toContain("<!doctype html>");

    const createRes = await rpcCall(clientTransport, 3, "tools/call", {
      name: "opencode_create_session",
      arguments: { cwd: "/workspace/demo" },
    });
    const createdStructured = createRes.result?.["structuredContent"] as Record<string, unknown>;
    expect(createdStructured["session_id"]).toBe("ses_created999");
    expect(createdStructured["title"]).toBe("(auto-titled)");

    const promptRes = await rpcCall(clientTransport, 4, "tools/call", {
      name: "opencode_prompt",
      arguments: { session_id: "ses_created999", prompt: "Hello OpenCode" },
    });
    const promptStructured = promptRes.result?.["structuredContent"] as Record<string, unknown>;
    expect(promptStructured["status"]).toBe("completed");
    expect(promptStructured["response"]).toBe("Echo: Hello OpenCode");

    // Rejects invalid session_id at schema validation
    const invalidRes = await rpcCall(clientTransport, 5, "tools/call", {
      name: "opencode_prompt",
      arguments: { session_id: "not-a-session", prompt: "Hi" },
    });
    expect(invalidRes.error !== undefined || invalidRes.result?.["isError"] === true).toBe(true);

    // Redacts secrets in tool error output
    const secretErrRes = await rpcCall(clientTransport, 6, "tools/call", {
      name: "opencode_prompt",
      arguments: { session_id: "ses_created999", prompt: "TRIGGER_SECRET_ERR" },
    });
    expect(secretErrRes.result?.["isError"]).toBe(true);
    const errContent = JSON.stringify(secretErrRes.result?.["content"]);
    expect(errContent).not.toContain("super-secret-token-xyz");
    expect(errContent).toContain("[REDACTED]");

    const forkRes = await rpcCall(clientTransport, 7, "tools/call", {
      name: "opencode_fork_session",
      arguments: { session_id: "ses_created999" },
    });
    expect((forkRes.result?.["structuredContent"] as Record<string, unknown>)["session_id"]).toBe(
      "ses_forked777",
    );

    const abortRes = await rpcCall(clientTransport, 8, "tools/call", {
      name: "opencode_abort",
      arguments: { session_id: "ses_created999" },
    });
    expect((abortRes.result?.["structuredContent"] as Record<string, unknown>)["interrupted"]).toBe(
      true,
    );

    await server.close();
  });
});

describe("Bundled stdio binary smoke test", () => {
  const bundlePath = resolve(process.cwd(), "dist", "plugin", "dist", "server.mjs");
  const bundleExists = existsSync(bundlePath);

  it.skipIf(!bundleExists)(
    "speaks clean JSON-RPC on stdout, lists 11 tools, serves the compiled panel, and shuts down cleanly (run npm run build first)",
    async () => {
      const child = spawn(process.execPath, [bundlePath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, OPENCODE_LOG_LEVEL: "info" },
      });
      const client = createStdioRpcClient(child);

      const init = await client.call(1, "initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "stdio-smoke", version: "1.0.0" },
      });
      expect(init.error).toBeUndefined();
      const serverInfo = init.result?.["serverInfo"] as
        { name?: string; version?: string } | undefined;
      expect(serverInfo?.name).toBe(SERVER_NAME);
      expect(serverInfo?.version).toBe("1.0.0");
      expect(serverInfo?.version).toBe(SERVER_VERSION);
      expect(client.getStderr()).toContain("[opencode-bridge]");

      client.notify("notifications/initialized");

      const toolsResponse = await client.call(2, "tools/list", {});
      const tools = (toolsResponse.result?.["tools"] as ListedTool[] | undefined) ?? [];
      expect(tools).toHaveLength(11);
      const appOnlyTools = tools.filter(
        (tool) => tool._meta?.ui?.visibility?.includes("app") === true,
      );
      expect(appOnlyTools).toHaveLength(4);
      expect(tools.length - appOnlyTools.length).toBe(7);

      const panelResponse = await client.call(3, "resources/read", {
        uri: OPENCODE_PANEL_URI,
      });
      const contents =
        (panelResponse.result?.["contents"] as
          Array<{ mimeType?: string; text?: string }> | undefined) ?? [];
      expect(contents[0]?.mimeType).toBe(MCP_APP_MIME_TYPE);
      const panelHtml = contents[0]?.text ?? "";
      expect(panelHtml).toContain("<!doctype html>");
      expect(panelHtml).toContain('id="app"');
      expect(panelHtml).not.toContain(PANEL_PLACEHOLDER_MARKER);
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(panelHtml);
      expect(scriptMatch).not.toBeNull();
      expect(scriptMatch?.[1]?.trim().length ?? 0).toBeGreaterThan(1_000);

      child.stdin.end();
      let exit = await waitForExit(child, 2_000);
      if (exit === undefined && process.platform !== "win32") {
        child.kill("SIGTERM");
        exit = await waitForExit(child, 5_000);
      }
      if (exit === undefined) {
        child.kill("SIGKILL");
        exit = await waitForExit(child, 5_000);
      }

      expect(exit).toBeDefined();
      if (process.platform === "win32") {
        // Windows can surface a null exit code when stdio closes; accept a clean close or
        // TerminateProcess semantics instead of requiring a POSIX exit code.
        expect(exit?.code === 0 || exit?.code === null).toBe(true);
      } else {
        expect(exit?.code).toBe(0);
      }
    },
  );
});
