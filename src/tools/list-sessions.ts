import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { OPENCODE_PANEL_URI } from "../ui-resource.js";
import { type ToolDeps, toToolError, toToolSuccess, tokenUsageSchema } from "./helpers.js";

const inputSchema = z.object({
  cwd: z.string().optional().describe("Filter sessions by absolute workspace directory path."),
  search: z.string().optional().describe("Optional substring search over session titles."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum number of recent sessions to return (default: 10, max: 50)."),
  cursor: z.string().optional().describe("Optional pagination cursor from a previous call."),
  include_archived: z.boolean().optional().describe("Include archived sessions (default: false)."),
});

const outputSchema = z.object({
  active_count: z.number(),
  next_cursor: z.string().optional(),
  workspaces: z.array(z.string()).optional(),
  server_version: z.string().optional(),
  sessions: z.array(
    z.object({
      session_id: z.string(),
      title: z.string(),
      status: z.enum(["running", "idle", "failed", "interrupted"]),
      cwd: z.string(),
      model: z.string().optional(),
      agent: z.string().optional(),
      cost_usd: z.number().optional(),
      tokens: tokenUsageSchema.optional(),
      archived: z.boolean().optional(),
      live_phase: z.string().optional(),
      latest_milestone: z.string().optional(),
      updated_at: z.string(),
      created_at: z.string(),
    }),
  ),
});

export function registerListSessionsTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_list_sessions",
    {
      title: "List OpenCode Sessions",
      description:
        "List active or recent OpenCode 2.x sessions (optionally filtered by cwd), showing explicit session_id (ses_...), title, status, model, and recent activity.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: OPENCODE_PANEL_URI,
        },
        "com.google.antigravity/ui": {
          entrypoints: [
            { type: "aux_pane", title: "OpenCode" },
            { type: "global", title: "OpenCode" },
          ],
        },
      },
    },
    async (args) => {
      try {
        const result = await deps.backend.listSessions({
          ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
          ...(args.search !== undefined ? { search: args.search } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
          ...(args.include_archived !== undefined
            ? { include_archived: args.include_archived }
            : {}),
        });

        const lines: string[] = [
          `Sessions (${result.sessions.length}, running: ${result.active_count}):`,
        ];
        for (const s of result.sessions) {
          const meta = [s.status, s.model ?? "default-model", s.agent ?? "default-agent"].join(
            " | ",
          );
          lines.push(
            `- ${s.session_id} | "${s.title}" | ${meta} | cwd: ${s.cwd} | updated: ${s.updated_at}`,
          );
        }
        if (result.sessions.length === 0) {
          lines.push("(no matching sessions found)");
        }

        return toToolSuccess(lines.join("\n"), {
          active_count: result.active_count,
          ...(result.next_cursor !== undefined ? { next_cursor: result.next_cursor } : {}),
          ...(result.workspaces !== undefined ? { workspaces: [...result.workspaces] } : {}),
          ...(result.server_version !== undefined ? { server_version: result.server_version } : {}),
          sessions: result.sessions.map((s) => ({
            ...s,
            ...(s.tokens !== undefined ? { tokens: { ...s.tokens } } : {}),
          })),
        });
      } catch (error) {
        return toToolError("opencode_list_sessions", error, deps);
      }
    },
  );
}
