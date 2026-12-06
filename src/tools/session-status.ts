import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { renderDiffMarkdown } from "../formatters.js";
import {
  type ToolDeps,
  activeBackgroundJobSchema,
  compactDiffSummarySchema,
  defineBridgeTool,
  sessionIdSchema,
  tokenUsageSchema,
} from "./helpers.js";

const inputSchema = z.object({
  session_id: sessionIdSchema.describe("Explicit OpenCode session ID (ses_...) to inspect."),
  messages_limit: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe("Number of most recent clean messages to include (default: 4, max: 20)."),
  include_diff: z
    .boolean()
    .optional()
    .describe("Include compact diff of modified files (default: true)."),
  wait_ms: z
    .number()
    .int()
    .min(0)
    .max(540_000)
    .optional()
    .describe(
      "Optional max wait in ms if the session (or its background jobs) is still running (default: 0 = instant snapshot). Returns immediately as soon as OpenCode finishes — never blocks once idle.",
    ),
  max_cost_usd: z
    .number()
    .positive()
    .finite()
    .optional()
    .describe(
      "Optional USD ceiling enforced only while wait_ms is active: warns at 80% and auto-aborts the session tree at 100%.",
    ),
});

const outputSchema = z.object({
  session_id: z.string(),
  title: z.string(),
  cwd: z.string(),
  status: z.enum(["running", "idle", "failed", "interrupted"]),
  model: z.string().optional(),
  agent: z.string().optional(),
  cost_usd: z.number().optional(),
  tokens: tokenUsageSchema.optional(),
  archived: z.boolean().optional(),
  live_phase: z.string().optional(),
  latest_milestone: z.string().optional(),
  updated_at: z.string(),
  pending_permissions: z.array(
    z.object({
      id: z.string(),
      action: z.string(),
      resources: z.array(z.string()),
    }),
  ),
  active_background_jobs: z.array(activeBackgroundJobSchema).optional(),
  queued_inbox_count: z.number().optional(),
  pending_forms_count: z.number().optional(),
  descendant_permissions: z
    .array(
      z.object({
        id: z.string(),
        session_id: z.string(),
        action: z.string(),
        resources: z.array(z.string()),
      }),
    )
    .optional(),
  todos: z
    .array(
      z.object({
        id: z.string().optional(),
        content: z.string(),
        status: z.string(),
        priority: z.string().optional(),
      }),
    )
    .optional(),
  vcs: z
    .object({
      branch: z.string().optional(),
      dirty: z.boolean().optional(),
      ahead: z.number().optional(),
      behind: z.number().optional(),
    })
    .optional(),
  recent_messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(["user", "assistant", "shell", "compaction"]),
      text: z.string(),
      truncated: z.boolean(),
      model: z.string().optional(),
      agent: z.string().optional(),
      finish: z.string().optional(),
      error: z.string().optional(),
      tools_used: z.array(z.string()).optional(),
      created_at: z.string(),
    }),
  ),
  diff: compactDiffSummarySchema.optional(),
});

export function registerSessionStatusTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_session_status",
    title: "Get OpenCode Session Status",
    description:
      "Inspect the status, live background subagent activity, latest clean messages, pending permissions, and compact file diff for an explicit OpenCode session (ses_...). Supports optional wait_ms to wait silently until completion (returns immediately when done).",
    inputSchema,
    outputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(args, _ctx, progress) {
      const result = await deps.backend.getSessionStatus(
        {
          session_id: args.session_id,
          ...(args.messages_limit !== undefined ? { messages_limit: args.messages_limit } : {}),
          ...(args.include_diff !== undefined ? { include_diff: args.include_diff } : {}),
          ...(args.wait_ms !== undefined ? { wait_ms: args.wait_ms } : {}),
          ...(args.max_cost_usd !== undefined ? { max_cost_usd: args.max_cost_usd } : {}),
        },
        progress,
      );

      const lines: string[] = [
        `Session: ${result.session_id} ("${result.title}")`,
        `Status: ${result.status} | Model: ${result.model ?? "(default)"} | Agent: ${result.agent ?? "(default)"}`,
        `Workspace: ${result.cwd} | Updated: ${result.updated_at}`,
      ];

      if (result.live_phase !== undefined || result.latest_milestone !== undefined) {
        lines.push(
          `Live: ${[result.live_phase, result.latest_milestone]
            .filter((value): value is string => value !== undefined && value.length > 0)
            .join(" — ")}`,
        );
      }

      if (result.pending_permissions.length > 0) {
        lines.push(
          `Pending permissions (${result.pending_permissions.length}): ${result.pending_permissions.map((p) => `${p.action}(${p.resources.join(",")})`).join("; ")}`,
        );
      }

      if (result.active_background_jobs && result.active_background_jobs.length > 0) {
        const jobLines = result.active_background_jobs.map((j) => {
          const elapsed = j.elapsed_seconds !== undefined ? ` (${j.elapsed_seconds}s)` : "";
          const child = j.child_session_id ? ` [${j.child_session_id}]` : "";
          const activity = j.current_activity ? ` — current: ${j.current_activity}` : "";
          return `- [${j.kind}] ${j.label}${elapsed}${child}${activity}`;
        });
        lines.push(
          `Active background jobs (${result.active_background_jobs.length}):`,
          ...jobLines,
        );
      }

      if (result.queued_inbox_count !== undefined || result.pending_forms_count !== undefined) {
        lines.push(
          `Queued inbox: ${result.queued_inbox_count ?? 0} | Pending forms: ${result.pending_forms_count ?? 0}`,
        );
      }

      if (result.descendant_permissions && result.descendant_permissions.length > 0) {
        lines.push(
          `Descendant permissions (${result.descendant_permissions.length}): ${result.descendant_permissions
            .map((p) => `${p.session_id}:${p.action}(${p.resources.join(",")})`)
            .join("; ")}`,
        );
      }

      if (result.todos && result.todos.length > 0) {
        const done = result.todos.filter((t) => t.status.toLowerCase() === "completed").length;
        lines.push(`TODOs (${done}/${result.todos.length}):`);
        for (const todo of result.todos) {
          lines.push(
            `- [${todo.status}] ${todo.content}${todo.priority ? ` (${todo.priority})` : ""}`,
          );
        }
      }

      if (result.vcs?.branch !== undefined) {
        const vcsFlags = [
          result.vcs.dirty === true ? "dirty" : undefined,
          result.vcs.ahead !== undefined && result.vcs.ahead > 0
            ? `${result.vcs.ahead} ahead`
            : undefined,
          result.vcs.behind !== undefined && result.vcs.behind > 0
            ? `${result.vcs.behind} behind`
            : undefined,
        ].filter((flag): flag is string => flag !== undefined);
        lines.push(
          `VCS: ${result.vcs.branch}${vcsFlags.length > 0 ? ` (${vcsFlags.join(", ")})` : ""}`,
        );
      }

      if (result.recent_messages.length > 0) {
        lines.push("", `Recent messages (${result.recent_messages.length}):`);
        for (const m of result.recent_messages) {
          const tools =
            m.tools_used && m.tools_used.length > 0 ? ` [tools: ${m.tools_used.join(", ")}]` : "";
          const errTag = m.error ? ` [error]` : "";
          lines.push(`[${m.role}${tools}${errTag}] ${m.text}`);
        }
      }

      if (result.diff) {
        lines.push("", renderDiffMarkdown(result.diff));
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          session_id: result.session_id,
          title: result.title,
          cwd: result.cwd,
          status: result.status,
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.agent !== undefined ? { agent: result.agent } : {}),
          ...(result.cost_usd !== undefined ? { cost_usd: result.cost_usd } : {}),
          ...(result.tokens !== undefined ? { tokens: { ...result.tokens } } : {}),
          ...(result.archived !== undefined ? { archived: result.archived } : {}),
          ...(result.live_phase !== undefined ? { live_phase: result.live_phase } : {}),
          ...(result.latest_milestone !== undefined
            ? { latest_milestone: result.latest_milestone }
            : {}),
          updated_at: result.updated_at,
          pending_permissions: result.pending_permissions.map((p) => ({
            ...p,
            resources: [...p.resources],
          })),
          ...(result.active_background_jobs !== undefined
            ? { active_background_jobs: result.active_background_jobs.map((j) => ({ ...j })) }
            : {}),
          ...(result.queued_inbox_count !== undefined
            ? { queued_inbox_count: result.queued_inbox_count }
            : {}),
          ...(result.pending_forms_count !== undefined
            ? { pending_forms_count: result.pending_forms_count }
            : {}),
          ...(result.descendant_permissions !== undefined
            ? {
                descendant_permissions: result.descendant_permissions.map((p) => ({
                  ...p,
                  resources: [...p.resources],
                })),
              }
            : {}),
          ...(result.todos !== undefined
            ? { todos: result.todos.map((todo) => ({ ...todo })) }
            : {}),
          ...(result.vcs !== undefined ? { vcs: { ...result.vcs } } : {}),
          recent_messages: result.recent_messages.map((m) => {
            const { tools_used, ...rest } = m;
            return {
              ...rest,
              ...(tools_used !== undefined ? { tools_used: [...tools_used] } : {}),
            };
          }),
          ...(result.diff !== undefined
            ? {
                diff: {
                  ...result.diff,
                  files: [...result.diff.files],
                },
              }
            : {}),
        },
      };
    },
  });
}
