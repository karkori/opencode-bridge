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
});

export function registerAbortTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_abort",
    {
      title: "Abort OpenCode Execution",
      description: "Interrupt an in-flight execution on an explicit OpenCode session (ses_...).",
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
        const text = result.interrupted
          ? `Aborted active execution in session ${result.session_id}.`
          : `No active execution was running in session ${result.session_id}.`;
        return toToolSuccess(text, {
          session_id: result.session_id,
          interrupted: result.interrupted,
        });
      } catch (error) {
        return toToolError("opencode_abort", error, deps);
      }
    },
  );
}
