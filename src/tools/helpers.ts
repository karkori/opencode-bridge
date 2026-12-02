import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { redactSecrets } from "../config.js";
import type { Logger } from "../logger.js";
import type { BridgeBackend } from "../opencode-client.js";
import { SESSION_ID_PATTERN } from "../security.js";

export const sessionIdSchema = z
  .string()
  .regex(SESSION_ID_PATTERN, "Must be an explicit OpenCode session ID (ses_...)");

export interface ToolDeps {
  readonly backend: BridgeBackend;
  readonly logger: Logger;
}

export const compactDiffFileSchema = z.object({
  file: z.string(),
  status: z.enum(["added", "deleted", "modified"]),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string().optional(),
  truncated: z.boolean().optional(),
});

export const activeBackgroundJobSchema = z.object({
  id: z.string(),
  kind: z.string(),
  status: z.string(),
  label: z.string(),
  child_session_id: z.string().optional(),
  elapsed_seconds: z.number().optional(),
  current_activity: z.string().optional(),
});

export const tokenUsageSchema = z.object({
  input: z.number(),
  output: z.number(),
  reasoning: z.number(),
  cache_read: z.number(),
  cache_write: z.number(),
  total: z.number(),
});

export const compactDiffSummarySchema = z.object({
  files_changed: z.number(),
  total_additions: z.number(),
  total_deletions: z.number(),
  truncated: z.boolean(),
  files: z.array(compactDiffFileSchema),
});

export function toToolSuccess<T extends Record<string, unknown>>(
  text: string,
  structured: T,
): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
  };
}

export function toToolError(toolName: string, error: unknown, deps: ToolDeps): CallToolResult {
  const raw = error instanceof Error ? error.message : String(error);
  const safeMessage = redactSecrets(raw, deps.backend.getActiveSecrets());
  deps.logger.error(`Tool "${toolName}" failed`, { error: safeMessage });
  return {
    isError: true,
    content: [{ type: "text", text: `Error in ${toolName}: ${safeMessage}` }],
  };
}
