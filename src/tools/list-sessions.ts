import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { OPENCODE_PANEL_URI } from "../ui-resource.js";
import { type ToolDeps, toToolError, toToolSuccess } from "./helpers.js";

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
});

const outputSchema = z.object({
  active_count: z.number(),
  sessions: z.array(
    z.object({
      session_id: z.string(),
      title: z.string(),
      status: z.enum(["running", "idle", "failed", "interrupted"]),
      cwd: z.string(),
      model: z.string().optional(),
      agent: z.string().optional(),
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
          sessions: [...result.sessions],
        });
      } catch (error) {
        return toToolError("opencode_list_sessions", error, deps);
      }
    },
  );
}
