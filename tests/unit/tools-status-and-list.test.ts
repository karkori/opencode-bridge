import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/logger.js";
import type { BridgeBackend } from "../../src/opencode-client.js";
import { registerListSessionsTool } from "../../src/tools/list-sessions.js";
import { registerSessionStatusTool } from "../../src/tools/session-status.js";

const silentLogger = createLogger({ level: "error", write: () => {} });

async function callRegisteredTool(
  register: (
    server: McpServer,
    deps: {
      config: ReturnType<typeof loadConfig>;
      logger: typeof silentLogger;
      backend: BridgeBackend;
    },
  ) => void,
  backend: Partial<BridgeBackend>,
  toolName: string,
  args: Record<string, unknown>,
) {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  const handlers = new Map<
    string,
    (a: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>
  >();
  const origRegister = server.registerTool.bind(server);
  vi.spyOn(server, "registerTool").mockImplementation((name: string, cfg: unknown, cb: unknown) => {
    handlers.set(
      name,
      cb as (a: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>,
    );
    return origRegister(name, cfg as never, cb as never);
  });

  register(server, {
    config: loadConfig({}),
    logger: silentLogger,
    backend: {
      getActiveSecrets: () => [],
      ...backend,
    } as BridgeBackend,
  });

  const handler = handlers.get(toolName);
  expect(handler).toBeDefined();
  return (await handler!(args, { mcpReq: { _meta: {} } })) as {
    content: Array<{ type: string; text: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
}

describe("MCP tools: opencode_session_status & opencode_list_sessions", () => {
  it("formats rich opencode_session_status output including jobs, permissions, todos, inbox, forms, messages, and diff", async () => {
    const getSessionStatus = vi.fn().mockResolvedValue({
      session_id: "ses_rich1",
      title: "Refactor auth",
      status: "running",
      model: "openai/gpt-5",
      agent: "build",
      permission_mode: "safe",
      cwd: "/repo",
      updated_at: "2026-12-06T10:00:00.000Z",
      cost_usd: 0.1234,
      tokens: { input: 1000, output: 500, reasoning: 100, cache_read: 200, cache_write: 50 },
      queued_inbox_count: 1,
      pending_forms_count: 1,
      live_phase: "editing",
      latest_milestone: "Edited src/auth.ts",
      active_background_jobs: [
        {
          id: "job_1",
          kind: "subagent",
          label: "Code reviewer",
          status: "running",
          elapsed_seconds: 12,
          current_activity: "Checking tests",
        },
      ],
      pending_permissions: [
        {
          id: "perm_1",
          action: "bash",
          resources: ["npm test"],
        },
      ],
      todos: [
        { id: "t1", content: "Add unit tests", status: "in_progress", priority: "high" },
        { id: "t2", content: "Run lint", status: "completed" },
      ],
      recent_messages: [
        {
          id: "m1",
          role: "user",
          text: "Refactor auth module",
          truncated: false,
          created_at: "2026-12-06T09:58:00.000Z",
        },
        {
          id: "m2",
          role: "assistant",
          text: "Working on src/auth.ts",
          truncated: false,
          model: "openai/gpt-5",
          agent: "build",
          finish: "stop",
          tools_used: ["read", "edit"],
          created_at: "2026-12-06T09:59:00.000Z",
        },
      ],
      diff: {
        files_changed: 1,
        total_additions: 10,
        total_deletions: 2,
        truncated: false,
        files: [
          {
            file: "src/auth.ts",
            status: "modified",
            additions: 10,
            deletions: 2,
            patch: "+export const ok = true;",
          },
        ],
      },
    });

    const res = await callRegisteredTool(
      registerSessionStatusTool,
      { getSessionStatus },
      "opencode_session_status",
      { session_id: "ses_rich1", messages_limit: 5, include_diff: true, wait_ms: 5000 },
    );

    expect(res.isError).toBeUndefined();
    const text = res.content[0]?.text ?? "";
    expect(text).toContain("ses_rich1");
    expect(text).toContain("Refactor auth");
    expect(text).toContain("Code reviewer");
    expect(text).toContain("bash(npm test)");
    expect(text).toContain("src/auth.ts");
    expect(res.structuredContent?.["session_id"]).toBe("ses_rich1");
    expect(getSessionStatus).toHaveBeenCalledWith(
      { session_id: "ses_rich1", messages_limit: 5, include_diff: true, wait_ms: 5000 },
      expect.any(Object),
    );
  });

  it("formats opencode_list_sessions for both populated and empty results", async () => {
    const populated = await callRegisteredTool(
      registerListSessionsTool,
      {
        listSessions: vi.fn().mockResolvedValue({
          active_count: 1,
          next_cursor: "cur_2",
          workspaces: ["/repo"],
          server_version: "2.4.5",
          sessions: [
            {
              session_id: "ses_l1",
              title: "First",
              status: "running",
              model: "openai/gpt-5",
              agent: "build",
              cwd: "/repo",
              created_at: "2026-12-06T09:00:00.000Z",
              updated_at: "2026-12-06T10:00:00.000Z",
              tokens: { input: 10, output: 20, reasoning: 0, cache_read: 0, cache_write: 0 },
            },
          ],
        }),
      },
      "opencode_list_sessions",
      { cwd: "/repo", search: "First", limit: 10, cursor: "cur_1", include_archived: false },
    );
    expect(populated.content[0]?.text).toContain("Sessions (1, running: 1)");
    expect(populated.content[0]?.text).toContain("ses_l1");
    expect(populated.structuredContent?.["next_cursor"]).toBe("cur_2");

    const empty = await callRegisteredTool(
      registerListSessionsTool,
      {
        listSessions: vi.fn().mockResolvedValue({
          active_count: 0,
          sessions: [],
        }),
      },
      "opencode_list_sessions",
      {},
    );
    expect(empty.content[0]?.text).toContain("(no matching sessions found)");
  });
});
