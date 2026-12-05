import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  type BridgeToolOutcome,
  type ToolDeps,
  defineBridgeTool,
  sessionIdSchema,
} from "./helpers.js";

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
  z.object({
    action: z.literal("revert"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    message_id: z.string().trim().min(1).describe("Message ID to revert to."),
    files: z.boolean().optional().describe("Revert file changes (default: true)."),
  }),
  z.object({
    action: z.literal("cancel_job"),
    session_id: sessionIdSchema.describe("Parent OpenCode session ID (ses_...)."),
    job_id: z.string().trim().min(1).describe("Background job ID to cancel."),
    child_session_id: sessionIdSchema
      .optional()
      .describe("Optional child subagent session ID to interrupt."),
  }),
  z.object({
    action: z.literal("export"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    save_to_file: z
      .boolean()
      .optional()
      .describe("When true, write the Markdown file to <cwd>/.opencode/exports/."),
  }),
]);

const outputSchema = z.object({
  action: z.enum([
    "reply_permission",
    "rename",
    "archive",
    "unarchive",
    "delete",
    "reconnect",
    "revert",
    "cancel_job",
    "export",
  ]),
  session_id: z.string().optional(),
  request_id: z.string().optional(),
  decision: z.enum(["once", "reject"]).optional(),
  title: z.string().optional(),
  archived: z.boolean().optional(),
  deleted: z.boolean().optional(),
  connected: z.boolean().optional(),
  version: z.string().optional(),
  source: z.string().optional(),
  message_id: z.string().optional(),
  reverted_files: z.number().optional(),
  job_id: z.string().optional(),
  cancelled: z.boolean().optional(),
  message_count: z.number().optional(),
  markdown: z.string().optional(),
  saved_path: z.string().optional(),
});

type ManageArgs = z.infer<typeof inputSchema>;
type ManageOutput = z.output<typeof outputSchema>;

async function executeManageAction(
  args: ManageArgs,
  deps: ToolDeps,
): Promise<BridgeToolOutcome<ManageOutput>> {
  switch (args.action) {
    case "reply_permission": {
      const res = await deps.backend.replyPermission({
        session_id: args.session_id,
        request_id: args.request_id,
        decision: args.decision,
        ...(args.message !== undefined ? { message: args.message } : {}),
      });
      return {
        text: `Permission ${res.request_id} in session ${res.session_id}: ${res.decision}.`,
        structuredContent: {
          action: "reply_permission" as const,
          session_id: res.session_id,
          request_id: res.request_id,
          decision: res.decision,
        },
      };
    }
    case "rename": {
      const res = await deps.backend.renameSession({
        session_id: args.session_id,
        title: args.title,
      });
      return {
        text: `Renamed session ${res.session_id} to "${res.title}".`,
        structuredContent: {
          action: "rename" as const,
          session_id: res.session_id,
          title: res.title,
        },
      };
    }
    case "archive":
    case "unarchive": {
      const archived = args.action === "archive";
      const res = await deps.backend.setSessionArchived({
        session_id: args.session_id,
        archived,
      });
      return {
        text: `${archived ? "Archived" : "Unarchived"} session ${res.session_id}.`,
        structuredContent: {
          action: args.action,
          session_id: res.session_id,
          archived: res.archived,
        },
      };
    }
    case "delete": {
      const res = await deps.backend.deleteSession({ session_id: args.session_id });
      return {
        text: `Deleted session ${res.session_id}.`,
        structuredContent: {
          action: "delete" as const,
          session_id: res.session_id,
          deleted: res.deleted,
        },
      };
    }
    case "reconnect": {
      const res = await deps.backend.reconnectDaemon();
      return {
        text: `Reconnected to OpenCode daemon${res.version ? ` v${res.version}` : ""}.`,
        structuredContent: {
          action: "reconnect" as const,
          connected: res.connected,
          ...(res.version !== undefined ? { version: res.version } : {}),
          ...(res.source !== undefined ? { source: res.source } : {}),
        },
      };
    }
    case "revert": {
      const res = await deps.backend.revertSession({
        session_id: args.session_id,
        message_id: args.message_id,
        ...(args.files !== undefined ? { files: args.files } : {}),
      });
      return {
        text: `Reverted session ${res.session_id} to ${res.message_id} (${res.reverted_files} file(s) reverted).`,
        structuredContent: {
          action: "revert" as const,
          session_id: res.session_id,
          message_id: res.message_id,
          reverted_files: res.reverted_files,
        },
      };
    }
    case "cancel_job": {
      const res = await deps.backend.cancelJob({
        session_id: args.session_id,
        job_id: args.job_id,
        ...(args.child_session_id !== undefined ? { child_session_id: args.child_session_id } : {}),
      });
      return {
        text: res.cancelled
          ? `Cancelled background job ${res.job_id} in session ${res.session_id}.`
          : `Background job ${res.job_id} was no longer running.`,
        structuredContent: {
          action: "cancel_job" as const,
          session_id: res.session_id,
          job_id: res.job_id,
          cancelled: res.cancelled,
        },
      };
    }
    case "export": {
      const res = await deps.backend.exportSession({
        session_id: args.session_id,
        ...(args.save_to_file !== undefined ? { save_to_file: args.save_to_file } : {}),
      });
      return {
        text: res.saved_path
          ? `Saved ${res.message_count} message(s) from session ${res.session_id} to ${res.saved_path}.`
          : `Exported ${res.message_count} message(s) from session ${res.session_id}.`,
        structuredContent: {
          action: "export" as const,
          session_id: res.session_id,
          title: res.title,
          message_count: res.message_count,
          markdown: res.markdown,
          ...(res.saved_path !== undefined ? { saved_path: res.saved_path } : {}),
        },
      };
    }
  }
}

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) used by the
 * OpenCode Bridge UI panel to manage sessions, permissions, and daemon connection.
 */
export function registerManageSessionTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_manage_session",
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
    async execute(args) {
      return executeManageAction(args, deps);
    },
  });
}
