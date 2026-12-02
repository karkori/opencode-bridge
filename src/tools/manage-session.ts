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
  z.object({
    action: z.literal("rename"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    title: z.string().trim().min(1).max(200).describe("New session title."),
  }),
  z.object({
    action: z.literal("archive"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
  }),
  z.object({
    action: z.literal("unarchive"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
  }),
  z.object({
    action: z.literal("delete"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
  }),
  z.object({
    action: z.literal("reconnect"),
  }),
]);

const outputSchema = z.object({
  action: z.enum(["reply_permission", "rename", "archive", "unarchive", "delete", "reconnect"]),
  session_id: z.string().optional(),
  request_id: z.string().optional(),
  decision: z.enum(["once", "reject"]).optional(),
  title: z.string().optional(),
  archived: z.boolean().optional(),
  deleted: z.boolean().optional(),
  connected: z.boolean().optional(),
  version: z.string().optional(),
  source: z.string().optional(),
});

type ManageArgs = z.infer<typeof inputSchema>;

async function executeManageAction(args: ManageArgs, deps: ToolDeps) {
  switch (args.action) {
    case "reply_permission": {
      const res = await deps.backend.replyPermission({
        session_id: args.session_id,
        request_id: args.request_id,
        decision: args.decision,
        ...(args.message !== undefined ? { message: args.message } : {}),
      });
      return toToolSuccess(
        `Permission ${res.request_id} in session ${res.session_id}: ${res.decision}.`,
        {
          action: "reply_permission" as const,
          session_id: res.session_id,
          request_id: res.request_id,
          decision: res.decision,
        },
      );
    }
    case "rename": {
      const res = await deps.backend.renameSession({
        session_id: args.session_id,
        title: args.title,
      });
      return toToolSuccess(`Renamed session ${res.session_id} to "${res.title}".`, {
        action: "rename" as const,
        session_id: res.session_id,
        title: res.title,
      });
    }
    case "archive":
    case "unarchive": {
      const archived = args.action === "archive";
      const res = await deps.backend.setSessionArchived({
        session_id: args.session_id,
        archived,
      });
      return toToolSuccess(`${archived ? "Archived" : "Unarchived"} session ${res.session_id}.`, {
        action: args.action,
        session_id: res.session_id,
        archived: res.archived,
      });
    }
    case "delete": {
      const res = await deps.backend.deleteSession({ session_id: args.session_id });
      return toToolSuccess(`Deleted session ${res.session_id}.`, {
        action: "delete" as const,
        session_id: res.session_id,
        deleted: res.deleted,
      });
    }
    case "reconnect": {
      const res = await deps.backend.reconnectDaemon();
      return toToolSuccess(
        `Reconnected to OpenCode daemon${res.version ? ` v${res.version}` : ""}.`,
        {
          action: "reconnect" as const,
          connected: res.connected,
          ...(res.version !== undefined ? { version: res.version } : {}),
          ...(res.source !== undefined ? { source: res.source } : {}),
        },
      );
    }
  }
}

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) used by the
 * OpenCode Bridge UI panel to manage sessions, permissions, and daemon connection.
 */
export function registerManageSessionTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_manage_session",
    {
      title: "Manage OpenCode Session",
      description:
        "App-only helper to resolve pending runtime permissions, rename/archive/delete sessions, or reconnect to the OpenCode daemon from the UI panel.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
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
        return await executeManageAction(args, deps);
      } catch (error) {
        return toToolError("opencode_manage_session", error, deps);
      }
    },
  );
}
