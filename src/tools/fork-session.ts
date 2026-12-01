import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, toToolError, toToolSuccess } from "./helpers.js";

const inputSchema = z.object({
  session_id: z
    .string()
    .regex(/^ses_[A-Za-z0-9_-]{4,128}$/, "Must be an explicit OpenCode session ID (ses_...)")
    .describe("Existing OpenCode session ID (ses_...) to fork."),
  before_message_id: z
    .string()
    .optional()
    .describe("Optional message ID boundary to fork before (defaults to full history)."),
});

const outputSchema = z.object({
  session_id: z.string(),
  parent_session_id: z.string(),
  title: z.string(),
  cwd: z.string(),
  model: z.string().optional(),
  agent: z.string().optional(),
});

export function registerForkSessionTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_fork_session",
    {
      title: "Fork OpenCode Session",
      description:
        "Fork an existing OpenCode session into a new independent session_id (ses_...) without altering the original session context.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = await deps.backend.forkSession({
          session_id: args.session_id,
          ...(args.before_message_id !== undefined
            ? { before_message_id: args.before_message_id }
            : {}),
        });

        const lines = [
          `Forked session ${result.parent_session_id} -> ${result.session_id}`,
          `Title: ${result.title}`,
          `Workspace: ${result.cwd}`,
          `Model: ${result.model ?? "(default)"} | Agent: ${result.agent ?? "(default)"}`,
        ];

        return toToolSuccess(lines.join("\n"), {
          session_id: result.session_id,
          parent_session_id: result.parent_session_id,
          title: result.title,
          cwd: result.cwd,
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.agent !== undefined ? { agent: result.agent } : {}),
        });
      } catch (error) {
        return toToolError("opencode_fork_session", error, deps);
      }
    },
  );
}
