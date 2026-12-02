import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, sessionIdSchema, toToolError, toToolSuccess } from "./helpers.js";

const inputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("reply_permission"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    request_id: z.string().min(1).describe("Pending permission request ID."),
    decision: z.enum(["once", "reject"]).describe("Approval decision."),
    message: z.string().max(300).optional().describe("Optional reason message."),
  }),
]);

const outputSchema = z.object({
  action: z.literal("reply_permission"),
  session_id: z.string(),
  request_id: z.string(),
  decision: z.enum(["once", "reject"]),
});

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) used by the
 * OpenCode Bridge UI panel to manage session actions such as resolving pending permissions.
 */
export function registerManageSessionTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_manage_session",
    {
      title: "Manage OpenCode Session",
      description:
        "App-only helper to resolve pending runtime permissions (and future session management actions) from the OpenCode Bridge UI panel.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
      },
    },
    async (args) => {
      try {
        const res = await deps.backend.replyPermission({
          session_id: args.session_id,
          request_id: args.request_id,
          decision: args.decision,
          ...(args.message !== undefined ? { message: args.message } : {}),
        });
        return toToolSuccess(
          `Permission ${res.request_id} in session ${res.session_id}: ${res.decision}.`,
          {
            action: "reply_permission",
            session_id: res.session_id,
            request_id: res.request_id,
            decision: res.decision,
          },
        );
      } catch (error) {
        return toToolError("opencode_manage_session", error, deps);
      }
    },
  );
}
