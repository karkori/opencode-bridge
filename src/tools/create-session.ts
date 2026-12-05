import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, defineBridgeTool } from "./helpers.js";

const inputSchema = z.object({
  cwd: z
    .string()
    .min(1)
    .describe("Absolute workspace directory path where OpenCode should operate."),
  title: z
    .string()
    .max(200)
    .optional()
    .describe(
      "Optional short descriptive title. Omit to let OpenCode auto-generate the title from the first prompt.",
    ),
  model: z
    .string()
    .optional()
    .describe("Optional model in provider/model or provider/model#variant format."),
  agent: z.string().optional().describe("Optional OpenCode agent ID (e.g. 'build', 'plan')."),
  permission_mode: z
    .enum(["safe", "readonly"])
    .optional()
    .describe(
      "Optional session permission profile ('readonly' blocks edits/shell; cannot exceed server OPENCODE_PERMISSION_MODE).",
    ),
  worktree: z
    .union([
      z.boolean(),
      z.object({
        name: z.string().trim().min(1).max(64).optional().describe("Worktree directory name."),
        branch: z.string().trim().min(1).max(200).optional().describe("Git branch to check out."),
        start_command: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe("Optional best-effort command launched inside the fresh worktree."),
      }),
    ])
    .optional()
    .describe(
      "Create and bind this session to an isolated Git worktree (true = daemon defaults). Enables parallel sessions without file conflicts.",
    ),
});

const outputSchema = z.object({
  session_id: z.string(),
  title: z.string(),
  cwd: z.string(),
  model: z.string().optional(),
  agent: z.string().optional(),
  permission_mode: z.enum(["safe", "readonly", "auto"]),
  worktree_directory: z.string().optional(),
});

export function registerCreateSessionTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_create_session",
    title: "Create OpenCode Session",
    description:
      "Create a persistent OpenCode 2.x session bound to a specific workspace cwd and title. Returns an explicit session_id (ses_...) to reuse across multi-turn prompts.",
    inputSchema,
    outputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    async execute(args) {
      const worktree =
        args.worktree === true
          ? true
          : args.worktree === undefined || args.worktree === false
            ? undefined
            : {
                ...(args.worktree.name !== undefined ? { name: args.worktree.name } : {}),
                ...(args.worktree.branch !== undefined ? { branch: args.worktree.branch } : {}),
                ...(args.worktree.start_command !== undefined
                  ? { start_command: args.worktree.start_command }
                  : {}),
              };
      const result = await deps.backend.createSession({
        cwd: args.cwd,
        ...(args.title !== undefined && args.title.trim().length > 0
          ? { title: args.title.trim() }
          : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
        ...(args.agent !== undefined ? { agent: args.agent } : {}),
        ...(args.permission_mode !== undefined ? { permission_mode: args.permission_mode } : {}),
        ...(worktree !== undefined ? { worktree } : {}),
      });

      const lines = [
        `Created OpenCode session: ${result.session_id}`,
        `Title: ${result.title}`,
        `Workspace: ${result.cwd}`,
        `Model: ${result.model ?? "(OpenCode default)"}`,
        `Agent: ${result.agent ?? "(OpenCode default)"}`,
        `Permission mode: ${result.permission_mode}`,
        ...(result.worktree_directory !== undefined
          ? [`Worktree: ${result.worktree_directory}`]
          : []),
      ];

      return {
        text: lines.join("\n"),
        structuredContent: {
          session_id: result.session_id,
          title: result.title,
          cwd: result.cwd,
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.agent !== undefined ? { agent: result.agent } : {}),
          permission_mode: result.permission_mode,
          ...(result.worktree_directory !== undefined
            ? { worktree_directory: result.worktree_directory }
            : {}),
        },
      };
    },
  });
}
