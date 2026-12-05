import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { formatHandoffMarkdown } from "../opencode/handoff.js";
import {
  type ToolDeps,
  compactDiffSummarySchema,
  defineBridgeTool,
  sessionIdSchema,
} from "./helpers.js";

const inputSchema = z.object({
  session_id: sessionIdSchema.describe(
    "Explicit OpenCode session ID (ses_...) to summarize without mutating.",
  ),
  focus: z
    .string()
    .max(500)
    .optional()
    .describe("Optional focus topic to emphasize in the handoff summary."),
  model: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Optional provider/model[#variant] used for the fast out-of-band generate.text handoff.",
    ),
});

const outputSchema = z.object({
  session_id: z.string(),
  title: z.string(),
  cwd: z.string(),
  model: z.string().optional(),
  agent: z.string().optional(),
  summary: z.string(),
  generated_by_model: z.boolean(),
  diff: compactDiffSummarySchema.optional(),
});

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) used by the
 * OpenCode Bridge UI panel to generate a custom non-mutating AI handoff summary
 * via OpenCode's `session.generate` endpoint and inject it into Antigravity.
 */
export function registerSummarizeSessionTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_summarize_session",
    title: "Summarize OpenCode Session for Handoff",
    description:
      "Generate a custom, non-mutating AI handoff summary of an OpenCode session using OpenCode's own model without running /compact or modifying session history.",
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
        visibility: ["app"],
      },
    },
    async execute(args) {
      const result = await deps.backend.summarizeSession({
        session_id: args.session_id,
        ...(args.focus !== undefined && args.focus.trim().length > 0
          ? { focus: args.focus.trim() }
          : {}),
        ...(args.model !== undefined ? { model: args.model } : {}),
      });

      return {
        text: formatHandoffMarkdown(result),
        structuredContent: {
          session_id: result.session_id,
          title: result.title,
          cwd: result.cwd,
          ...(result.model !== undefined ? { model: result.model } : {}),
          ...(result.agent !== undefined ? { agent: result.agent } : {}),
          summary: result.summary,
          generated_by_model: result.generated_by_model,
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
