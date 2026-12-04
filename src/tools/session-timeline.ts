import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, sessionIdSchema, toToolError, toToolSuccess } from "./helpers.js";

const inputSchema = z.object({
  session_id: sessionIdSchema.describe(
    "Explicit OpenCode session ID (ses_...) whose timeline to fetch.",
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of messages to fetch (default: 40, max: 100)."),
  cursor: z
    .string()
    .max(500)
    .optional()
    .describe("Optional pagination cursor to load earlier messages."),
});

const timelineToolSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["streaming", "running", "completed", "error"]),
  summary: z.string().optional(),
  output_preview: z.string().optional(),
  output_truncated: z.boolean().optional(),
  error: z.string().optional(),
  duration_ms: z.number().optional(),
});

const timelineReasoningSchema = z.object({
  text: z.string(),
  truncated: z.boolean(),
  duration_ms: z.number().optional(),
});

const timelineTokensSchema = z.object({
  input: z.number(),
  output: z.number(),
  reasoning: z.number(),
  total: z.number(),
});

const timelineItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("user"),
    id: z.string(),
    created_at: z.string(),
    text: z.string(),
    truncated: z.boolean(),
  }),
  z.object({
    kind: z.literal("assistant"),
    id: z.string(),
    created_at: z.string(),
    completed_at: z.string().optional(),
    in_progress: z.boolean(),
    model: z.string().optional(),
    agent: z.string().optional(),
    finish: z.string().optional(),
    error: z.string().optional(),
    cost_usd: z.number().optional(),
    tokens: timelineTokensSchema.optional(),
    reasoning: z.array(timelineReasoningSchema),
    tools: z.array(timelineToolSchema),
    text: z.string(),
    text_truncated: z.boolean(),
  }),
  z.object({
    kind: z.literal("shell"),
    id: z.string(),
    created_at: z.string(),
    command: z.string(),
    status: z.enum(["running", "exited", "timeout", "killed"]),
    exit: z.number().optional(),
    output_preview: z.string().optional(),
    output_truncated: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("compaction"),
    id: z.string(),
    created_at: z.string(),
    status: z.enum(["running", "completed", "failed"]),
    summary: z.string().optional(),
  }),
]);

const outputSchema = z.object({
  session_id: z.string(),
  items: z.array(timelineItemSchema),
  next_cursor: z.string().optional(),
  has_more: z.boolean(),
});

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) used by the
 * OpenCode Bridge UI panel to render a structured, collapsible conversation timeline
 * including reasoning blocks, tool calls, shell output, and per-turn metadata.
 */
export function registerSessionTimelineTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_session_timeline",
    {
      title: "Get Session Timeline (UI)",
      description:
        "Fetch structured timeline items (user, assistant with reasoning & tools, shell, compaction) for the OpenCode Bridge UI panel.",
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
    },
    async (args) => {
      try {
        const result = await deps.backend.getSessionTimeline({
          session_id: args.session_id,
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        });

        return toToolSuccess(`${result.items.length} timeline items`, {
          session_id: result.session_id,
          items: result.items.map((item) =>
            item.kind === "assistant"
              ? {
                  ...item,
                  reasoning: [...item.reasoning],
                  tools: [...item.tools],
                }
              : item,
          ),
          ...(result.next_cursor !== undefined ? { next_cursor: result.next_cursor } : {}),
          has_more: result.has_more,
        });
      } catch (error) {
        return toToolError("opencode_session_timeline", error, deps);
      }
    },
  );
}
