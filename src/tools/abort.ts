import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, toToolError, toToolSuccess } from "./helpers.js";

const inputSchema = z.object({
  session_id: z
    .string()
    .regex(/^ses_[A-Za-z0-9_-]{4,128}$/, "Must be an explicit OpenCode session ID (ses_...)")
    .describe("Explicit OpenCode session ID (ses_...) whose running execution should be aborted."),
});

const outputSchema = z.object({
  session_id: z.string(),
  interrupted: z.boolean(),
  cancelled_jobs: z.number().optional(),
  interrupted_children: z.array(z.string()).optional(),
});

export function registerAbortTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_abort",
    {
      title: "Abort OpenCode Execution",
      description:
        "Interrupt an in-flight execution on an explicit OpenCode session (ses_...), cascading to any running background jobs and child subagent sessions.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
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
        const suffix = extras.length > 0 ? ` (${extras.join("; ")})` : "";
        const text = result.interrupted
          ? `Aborted active execution in session ${result.session_id}${suffix}.`
          : `No active execution was running in session ${result.session_id}.`;
        return toToolSuccess(text, {
          session_id: result.session_id,
          interrupted: result.interrupted,
          ...(result.cancelled_jobs !== undefined
            ? { cancelled_jobs: result.cancelled_jobs }
            : {}),
          ...(result.interrupted_children !== undefined
            ? { interrupted_children: [...result.interrupted_children] }
            : {}),
        });
      } catch (error) {
        return toToolError("opencode_abort", error, deps);
      }
    },
  );
}
