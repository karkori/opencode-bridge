import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, defineBridgeTool, sessionIdSchema } from "./helpers.js";

const inputSchema = z.object({
  session_id: sessionIdSchema.describe(
    "Explicit OpenCode session ID (ses_...) whose running execution should be aborted.",
  ),
});

const outputSchema = z.object({
  session_id: z.string(),
  interrupted: z.boolean(),
  cancelled_jobs: z.number().optional(),
  interrupted_children: z.array(z.string()).optional(),
  cancelled_inbox_items: z.number().optional(),
  cancelled_forms: z.number().optional(),
});

export function registerAbortTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_abort",
    title: "Abort OpenCode Execution",
    description:
      "Interrupt an in-flight execution on an explicit OpenCode session (ses_...), cascading to any running background jobs and child subagent sessions.",
    inputSchema,
    outputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(args) {
      const result = await deps.backend.abortSession({ session_id: args.session_id });
      const extras: string[] = [];
      if (result.cancelled_jobs && result.cancelled_jobs > 0) {
        extras.push(`${result.cancelled_jobs} background job(s) cancelled`);
      }
      if (result.interrupted_children && result.interrupted_children.length > 0) {
        extras.push(
          `${result.interrupted_children.length} child session(s) interrupted (${result.interrupted_children.join(", ")})`,
        );
      }
      if (result.cancelled_inbox_items && result.cancelled_inbox_items > 0) {
        extras.push(`${result.cancelled_inbox_items} queued inbox item(s) cancelled`);
      }
      if (result.cancelled_forms && result.cancelled_forms > 0) {
        extras.push(`${result.cancelled_forms} pending form(s) cancelled`);
      }
      const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
      const text = result.interrupted
        ? `Aborted active execution in session ${result.session_id}${suffix}.`
        : `No active execution was running in session ${result.session_id}.`;
      return {
        text,
        structuredContent: {
          session_id: result.session_id,
          interrupted: result.interrupted,
          ...(result.cancelled_jobs !== undefined ? { cancelled_jobs: result.cancelled_jobs } : {}),
          ...(result.interrupted_children !== undefined
            ? { interrupted_children: [...result.interrupted_children] }
            : {}),
          ...(result.cancelled_inbox_items !== undefined
            ? { cancelled_inbox_items: result.cancelled_inbox_items }
            : {}),
          ...(result.cancelled_forms !== undefined
            ? { cancelled_forms: result.cancelled_forms }
            : {}),
        },
      };
    },
  });
}
