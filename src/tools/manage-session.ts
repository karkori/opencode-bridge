import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { SessionTransferPayload } from "../opencode/export.js";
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
  z.object({
    action: z.literal("worktree_list"),
    cwd: z.string().min(1).describe("Workspace directory whose project worktrees to list."),
  }),
  z.object({
    action: z.literal("worktree_create"),
    cwd: z.string().min(1).describe("Workspace directory that owns the Git project."),
    name: z.string().trim().min(1).max(64).optional().describe("Optional worktree name."),
    branch: z.string().trim().min(1).max(200).optional().describe("Optional branch to check out."),
    start_command: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe("Optional best-effort command launched inside the new worktree."),
  }),
  z.object({
    action: z.literal("worktree_remove"),
    cwd: z.string().min(1).describe("Workspace directory that owns the Git project."),
    directory: z.string().min(1).describe("Worktree directory to remove."),
    force: z.boolean().optional().describe("Force removal even with local changes."),
  }),
  z.object({
    action: z.literal("move_session"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    directory: z.string().min(1).describe("Target worktree/local directory."),
  }),
  z.object({
    action: z.literal("import"),
    data: z
      .object({
        info: z.record(z.string(), z.unknown()),
        messages: z.array(z.unknown()).min(1),
      })
      .describe("Session transfer payload ({ info, messages }) to import."),
    cwd: z.string().min(1).optional().describe("Optional target workspace directory."),
  }),
  z.object({
    action: z.literal("list_commands"),
    cwd: z.string().min(1).describe("Workspace directory whose slash commands to discover."),
  }),
  z.object({
    action: z.literal("list_skills"),
    cwd: z.string().min(1).describe("Workspace directory whose skills to discover."),
  }),
  z.object({
    action: z.literal("find_files"),
    cwd: z.string().min(1).describe("Workspace directory to search."),
    query: z.string().optional().describe("Search query (empty returns no matches)."),
    limit: z.number().int().min(1).max(50).optional().describe("Max matches (default: 20)."),
  }),
  z.object({
    action: z.literal("run_command"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
    command: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe("Slash-command name (without or with the leading slash)."),
    arguments: z.string().max(2_000).optional().describe("Optional free-form command arguments."),
  }),
  z.object({
    action: z.literal("mark_viewed"),
    session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...)."),
  }),
  z.object({
    action: z.literal("health"),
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
    "worktree_list",
    "worktree_create",
    "worktree_remove",
    "move_session",
    "import",
    "list_commands",
    "list_skills",
    "find_files",
    "run_command",
    "mark_viewed",
    "health",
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
  cwd: z.string().optional(),
  name: z.string().optional(),
  strategy: z.string().optional(),
  start_command: z
    .object({
      started: z.boolean(),
      shell_id: z.string().optional(),
      error: z.string().optional(),
    })
    .optional(),
  worktrees: z
    .array(
      z.object({
        directory: z.string(),
        name: z.string().optional(),
        strategy: z.string().optional(),
        branch: z.string().optional(),
      }),
    )
    .optional(),
  directory: z.string().optional(),
  removed: z.boolean().optional(),
  parent_session_id: z.string().optional(),
  redacted: z.boolean().optional(),
  commands: z.array(z.object({ name: z.string(), description: z.string().optional() })).optional(),
  skills: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  files: z.array(z.object({ path: z.string(), type: z.enum(["file", "directory"]) })).optional(),
  command: z.string().optional(),
  queued: z.boolean().optional(),
  viewed: z.boolean().optional(),
  // `health` action: redacted DoctorReport fields.
  ok: z.boolean().optional(),
  platform: z.string().optional(),
  node_version: z.string().optional(),
  data_dir: z.string().optional(),
  checks: z
    .array(
      z.object({
        name: z.string(),
        status: z.enum(["ok", "warn", "fail"]),
        detail: z.string(),
        duration_ms: z.number().optional(),
      }),
    )
    .optional(),
  generated_at: z.string().optional(),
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
    case "worktree_list": {
      const worktrees = await deps.backend.listWorktrees({ cwd: args.cwd });
      return {
        text:
          worktrees.length > 0
            ? `Worktrees (${worktrees.length}):\n${worktrees.map((w) => `- ${w.directory}`).join("\n")}`
            : "No worktrees are registered for this project.",
        structuredContent: {
          action: "worktree_list" as const,
          cwd: args.cwd,
          worktrees: worktrees.map((w) => ({ ...w })),
        },
      };
    }
    case "worktree_create": {
      const res = await deps.backend.createWorktree({
        cwd: args.cwd,
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.start_command !== undefined ? { start_command: args.start_command } : {}),
      });
      const startDetail = res.start_command
        ? res.start_command.started
          ? " start command launched."
          : ` start command failed: ${res.start_command.error ?? "unknown error"}.`
        : "";
      return {
        text: `Created worktree ${res.directory}.${startDetail}`,
        structuredContent: {
          action: "worktree_create" as const,
          directory: res.directory,
          ...(res.name !== undefined ? { name: res.name } : {}),
          ...(res.strategy !== undefined ? { strategy: res.strategy } : {}),
          ...(res.start_command !== undefined ? { start_command: { ...res.start_command } } : {}),
        },
      };
    }
    case "worktree_remove": {
      const res = await deps.backend.removeWorktree({
        cwd: args.cwd,
        directory: args.directory,
        ...(args.force !== undefined ? { force: args.force } : {}),
      });
      return {
        text: `Removed worktree ${res.directory}.`,
        structuredContent: {
          action: "worktree_remove" as const,
          directory: res.directory,
          removed: res.removed,
        },
      };
    }
    case "move_session": {
      const res = await deps.backend.moveSession({
        session_id: args.session_id,
        directory: args.directory,
      });
      return {
        text: `Moved session ${res.session_id} to ${res.directory}.`,
        structuredContent: {
          action: "move_session" as const,
          session_id: res.session_id,
          directory: res.directory,
        },
      };
    }
    case "import": {
      const res = await deps.backend.importSession({
        data: args.data as unknown as SessionTransferPayload,
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      });
      return {
        text: `Imported session ${res.session_id} ("${res.title}", ${res.message_count} message(s)) into ${res.cwd}.`,
        structuredContent: {
          action: "import" as const,
          session_id: res.session_id,
          ...(res.parent_session_id !== undefined
            ? { parent_session_id: res.parent_session_id }
            : {}),
          title: res.title,
          cwd: res.cwd,
          message_count: res.message_count,
          redacted: res.redacted,
        },
      };
    }
    case "list_commands": {
      const commands = await deps.backend.listWorkspaceCommands({ cwd: args.cwd });
      return {
        text: `Slash commands (${commands.length}).`,
        structuredContent: {
          action: "list_commands" as const,
          cwd: args.cwd,
          commands: commands.map((command) => ({ ...command })),
        },
      };
    }
    case "list_skills": {
      const skills = await deps.backend.listWorkspaceSkills({ cwd: args.cwd });
      return {
        text: `Skills (${skills.length}).`,
        structuredContent: {
          action: "list_skills" as const,
          cwd: args.cwd,
          skills: skills.map((skill) => ({ ...skill })),
        },
      };
    }
    case "find_files": {
      const files = await deps.backend.findWorkspaceFiles({
        cwd: args.cwd,
        query: args.query ?? "",
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      return {
        text: `File matches (${files.length}).`,
        structuredContent: {
          action: "find_files" as const,
          cwd: args.cwd,
          files: files.map((file) => ({ ...file })),
        },
      };
    }
    case "run_command": {
      const res = await deps.backend.runSessionCommand({
        session_id: args.session_id,
        command: args.command,
        ...(args.arguments !== undefined ? { arguments: args.arguments } : {}),
      });
      return {
        text: `Queued /${res.command} in session ${res.session_id}.`,
        structuredContent: {
          action: "run_command" as const,
          session_id: res.session_id,
          command: res.command,
          queued: res.queued,
        },
      };
    }
    case "mark_viewed": {
      const res = await deps.backend.markSessionViewed({ session_id: args.session_id });
      return {
        text: res.viewed
          ? `Marked session ${res.session_id} as viewed.`
          : `The daemon does not support read receipts; session ${res.session_id} was not marked.`,
        structuredContent: {
          action: "mark_viewed" as const,
          session_id: res.session_id,
          viewed: res.viewed,
        },
      };
    }
    case "health": {
      const runDiagnostics =
        deps.runDiagnostics ?? (await import("../doctor.js")).runDoctorDiagnostics;
      const report = await runDiagnostics();
      const okCount = report.checks.filter((check) => check.status === "ok").length;
      const warnCount = report.checks.filter((check) => check.status === "warn").length;
      const failCount = report.checks.filter((check) => check.status === "fail").length;
      return {
        text: [
          `Bridge health: ${report.ok ? "OK" : "FAILED"} (${okCount} ok, ${warnCount} warn, ${failCount} fail)`,
          ...report.checks.map(
            (check) => `[${check.status.toUpperCase()}] ${check.name}: ${check.detail}`,
          ),
        ].join("\n"),
        structuredContent: {
          action: "health" as const,
          ok: report.ok,
          version: report.version,
          platform: report.platform,
          node_version: report.node_version,
          data_dir: report.data_dir,
          checks: report.checks.map((check) => ({
            name: check.name,
            status: check.status,
            detail: check.detail,
            ...(check.duration_ms !== undefined ? { duration_ms: check.duration_ms } : {}),
          })),
          generated_at: report.generated_at,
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
