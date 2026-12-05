import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { renderDiffMarkdown } from "../formatters.js";
import {
  type ToolDeps,
  activeBackgroundJobSchema,
  compactDiffSummarySchema,
  defineBridgeTool,
  sessionIdSchema,
} from "./helpers.js";

const inputSchema = z.object({
  session_id: sessionIdSchema.describe(
    "Explicit OpenCode session ID (ses_...) to send the prompt to.",
  ),
  prompt: z.string().min(1).describe("Instruction or question to send to the OpenCode session."),
  model: z
    .string()
    .optional()
    .describe("Optional provider/model[#variant] to switch this session to before prompting."),
  agent: z
    .string()
    .optional()
    .describe("Optional OpenCode agent ID to switch this session to before prompting."),
  wait: z
    .boolean()
    .optional()
    .describe("Wait for completion before returning (default: true). Set false for fire-and-poll."),
  timeout_ms: z
    .number()
    .int()
    .min(5_000)
    .max(540_000)
    .optional()
    .describe(
      "Wait budget in ms before returning status='running' without aborting OpenCode (defaults to OPENCODE_PROMPT_TIMEOUT_MS, max 540000 ms to fit the host's 600s call timeout).",
    ),
  include_diff: z
    .boolean()
    .optional()
    .describe("Include compact diff summary of modified files on completion (default: true)."),
  request_id: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Optional idempotency id forwarded as SessionPromptInput.id so retries never duplicate a prompt.",
    ),
  delivery: z
    .enum(["steer", "queue"])
    .optional()
    .describe(
      "Delivery mode while the session is running: 'steer' redirects the active turn, 'queue' waits for it to finish.",
    ),
  attachments: z
    .object({
      files: z
        .array(z.string().min(1))
        .max(20)
        .optional()
        .describe("Local paths or file:/http(s): URIs to attach."),
      skills: z.array(z.string().min(1)).max(20).optional().describe("Skill ids to attach."),
      agents: z.array(z.string().min(1)).max(10).optional().describe("Agent names to attach."),
    })
    .optional()
    .describe("Structured prompt attachments (files, skills, agents)."),
  max_cost_usd: z
    .number()
    .positive()
    .max(1_000)
    .optional()
    .describe(
      "Optional USD ceiling for this turn: warns at 80% and auto-aborts the session tree at 100%.",
    ),
});

const outputSchema = z.object({
  session_id: z.string(),
  status: z.enum(["completed", "running", "failed", "interrupted", "cancelled"]),
  model: z.string().optional(),
  agent: z.string().optional(),
  response: z.string().optional(),
  response_truncated: z.boolean().optional(),
  tools_used: z.array(z.string()).optional(),
  error: z.string().optional(),
  denied_permissions: z
    .array(
      z.object({
        action: z.string(),
        resources: z.array(z.string()),
        reason: z.string(),
      }),
    )
    .optional(),
  active_background_jobs: z.array(activeBackgroundJobSchema).optional(),
  diff: compactDiffSummarySchema.optional(),
  note: z.string().optional(),
  cost_limit_exceeded: z.boolean().optional(),
});

export function registerPromptTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_prompt",
    title: "Prompt OpenCode Session",
    description:
      "Send a prompt to an explicit existing OpenCode session (ses_...), optionally switching model/agent. Preserves multi-turn context, handles long-running tasks gracefully without aborting on wait timeout, and returns a compact response + diff summary.",
    inputSchema,
    outputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    async execute(args, _ctx, progress) {
      const attachments =
        args.attachments === undefined
          ? undefined
          : {
              ...(args.attachments.files !== undefined ? { files: args.attachments.files } : {}),
              ...(args.attachments.skills !== undefined ? { skills: args.attachments.skills } : {}),
              ...(args.attachments.agents !== undefined ? { agents: args.attachments.agents } : {}),
            };
      const result = await deps.backend.promptSession(
        {
          session_id: args.session_id,
          prompt: args.prompt,
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.agent !== undefined ? { agent: args.agent } : {}),
          ...(args.wait !== undefined ? { wait: args.wait } : {}),
          ...(args.timeout_ms !== undefined ? { timeout_ms: args.timeout_ms } : {}),
          ...(args.include_diff !== undefined ? { include_diff: args.include_diff } : {}),
          ...(args.request_id !== undefined ? { request_id: args.request_id } : {}),
          ...(args.delivery !== undefined ? { delivery: args.delivery } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(args.max_cost_usd !== undefined ? { max_cost_usd: args.max_cost_usd } : {}),
        },
        progress,
      );

      const lines: string[] = [
        `Session: ${result.session_id} | Status: ${result.status}`,
        `Model: ${result.model ?? "(default)"} | Agent: ${result.agent ?? "(default)"}`,
      ];

      if (result.tools_used && result.tools_used.length > 0) {
        lines.push(`Tools used: ${result.tools_used.join(", ")}`);
      }
      if (result.error) {
        lines.push(`Error: ${result.error}`);
      }
      if (result.response) {
        lines.push("", result.response);
      }
      if (result.active_background_jobs && result.active_background_jobs.length > 0) {
        lines.push(
          "",
          `Active background jobs (${result.active_background_jobs.length}):`,
          ...result.active_background_jobs.map((j) => {
            const elapsed = j.elapsed_seconds !== undefined ? ` (${j.elapsed_seconds}s)` : "";
            const child = j.child_session_id ? ` [${j.child_session_id}]` : "";
            const activity = j.current_activity ? ` — current: ${j.current_activity}` : "";
            return `- [${j.kind}] ${j.label}${elapsed}${child}${activity}`;
          }),
        );
      }
      if (result.cost_limit_exceeded) {
        lines.push(
          "",
          "Cost limit exceeded: the session tree was auto-aborted by the max_cost_usd guardrail.",
        );
      }
      if (result.note) {
        lines.push("", `Note: ${result.note}`);
      }
      if (result.denied_permissions && result.denied_permissions.length > 0) {
        lines.push(
          "",
          `Denied headless permissions (${result.denied_permissions.length}):`,
          ...result.denied_permissions.map(
            (p) => `- ${p.action} [${p.resources.join(", ")}]: ${p.reason}`,
          ),
        );
      }
      if (result.diff && result.diff.files_changed > 0) {
        lines.push("", renderDiffMarkdown(result.diff));
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          session_id: result.session_id,
          status: result.status,
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.agent !== undefined ? { agent: result.agent } : {}),
          ...(result.response !== undefined ? { response: result.response } : {}),
          ...(result.response_truncated !== undefined
            ? { response_truncated: result.response_truncated }
            : {}),
          ...(result.tools_used !== undefined ? { tools_used: [...result.tools_used] } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(result.denied_permissions !== undefined
            ? {
                denied_permissions: result.denied_permissions.map((p) => ({
                  ...p,
                  resources: [...p.resources],
                })),
              }
            : {}),
          ...(result.active_background_jobs !== undefined
            ? { active_background_jobs: result.active_background_jobs.map((j) => ({ ...j })) }
            : {}),
          ...(result.diff !== undefined
            ? {
                diff: {
                  ...result.diff,
                  files: [...result.diff.files],
                },
              }
            : {}),
          ...(result.note !== undefined ? { note: result.note } : {}),
          ...(result.cost_limit_exceeded !== undefined
            ? { cost_limit_exceeded: result.cost_limit_exceeded }
            : {}),
        },
      };
    },
  });
}
