import type {
  CallToolResult,
  McpServer,
  ServerContext,
  ToolAnnotations,
  ToolCallback,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { redactSecrets } from "../config.js";
import type { DoctorReport } from "../doctor.js";
import type { Logger } from "../logger.js";
import type { BridgeBackend } from "../opencode-client.js";
import { SESSION_ID_PATTERN } from "../security.js";
import type { LocalTelemetryStore } from "../telemetry.js";

export const sessionIdSchema = z
  .string()
  .regex(SESSION_ID_PATTERN, "Must be an explicit OpenCode session ID (ses_...)");

export interface ToolDeps {
  readonly backend: BridgeBackend;
  readonly logger: Logger;
  /**
   * Opt-in local telemetry store. Absent or disabled means `defineBridgeTool`
   * performs no extra work beyond a single boolean check per invocation.
   */
  readonly telemetry?: LocalTelemetryStore;
  /**
   * Runs the read-only Doctor diagnostics. Injected by the stdio entrypoint so
   * the app-only `health` action uses the same config/data-dir as the server.
   */
  readonly runDiagnostics?: () => Promise<DoctorReport>;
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

export function toToolSuccess<T extends object>(text: string, structured: T): CallToolResult {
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

/**
 * Progress hooks exposed to a {@link defineBridgeTool} executor. Mirrors the
 * shape accepted by backend methods that support streaming progress, so the
 * object can be forwarded directly (`deps.backend.promptSession(params, hooks)`).
 */
export interface BridgeProgressHooks {
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: number, message: string) => Promise<void>;
}

/**
 * Builds progress hooks for a tool invocation. When the caller supplied an MCP
 * `progressToken`, `onProgress` forwards updates as `notifications/progress`;
 * otherwise it is omitted so listeners never register needlessly.
 */
export function createProgressHooks(ctx: ServerContext): BridgeProgressHooks {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) {
    return { signal: ctx.mcpReq.signal };
  }
  return {
    signal: ctx.mcpReq.signal,
    onProgress: async (progress, message) => {
      await ctx.mcpReq
        .notify({
          method: "notifications/progress",
          params: { progressToken, progress, message },
        })
        .catch(() => undefined);
    },
  };
}

/** Successful tool outcome: preformatted text plus structured content. */
export interface BridgeToolSuccess<TStructured extends object> {
  readonly text: string;
  readonly structuredContent: TStructured;
}

/** Structured-only outcome: text is derived from `text`, `formatText`, or JSON. */
export interface BridgeToolStructuredResult<TStructured extends object> {
  readonly result: TStructured;
  readonly text?: string;
}

export type BridgeToolOutcome<TStructured extends object> =
  BridgeToolSuccess<TStructured> | BridgeToolStructuredResult<TStructured>;

export interface DefineBridgeToolOptions<
  InputSchema extends z.ZodType,
  OutputSchema extends z.ZodType<object>,
> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: InputSchema;
  readonly outputSchema: OutputSchema;
  readonly annotations: ToolAnnotations;
  readonly _meta?: Record<string, unknown>;
  /** Derives the text fallback when the executor returns `{ result }`. */
  readonly formatText?: (result: z.output<OutputSchema>) => string;
  readonly execute: (
    args: z.output<InputSchema>,
    ctx: ServerContext,
    progress: BridgeProgressHooks,
  ) =>
    BridgeToolOutcome<z.output<OutputSchema>> | Promise<BridgeToolOutcome<z.output<OutputSchema>>>;
}

function defaultFormatText(result: object): string {
  return JSON.stringify(result) ?? "[unserializable result]";
}

/**
 * Registers an MCP tool with uniform error handling, secret redaction, and
 * progress-hook wiring. Keeps tool names, schemas, annotations, and `_meta`
 * exactly as supplied while removing per-tool try/catch boilerplate.
 */
export function defineBridgeTool<
  InputSchema extends z.ZodType,
  OutputSchema extends z.ZodType<object>,
>(
  server: McpServer,
  deps: ToolDeps,
  options: DefineBridgeToolOptions<InputSchema, OutputSchema>,
): void {
  const handler = async (
    args: z.output<InputSchema>,
    ctx: ServerContext,
  ): Promise<CallToolResult> => {
    const telemetry = deps.telemetry?.enabled === true ? deps.telemetry : undefined;
    try {
      const outcome = await options.execute(args, ctx, createProgressHooks(ctx));
      if (telemetry !== undefined) {
        void telemetry.recordToolCall(options.name, true).catch(() => undefined);
      }
      if ("structuredContent" in outcome) {
        return toToolSuccess(outcome.text, outcome.structuredContent);
      }
      const text =
        outcome.text ?? options.formatText?.(outcome.result) ?? defaultFormatText(outcome.result);
      return toToolSuccess(text, outcome.result);
    } catch (error) {
      if (telemetry !== undefined) {
        void telemetry.recordToolCall(options.name, false).catch(() => undefined);
      }
      return toToolError(options.name, error, deps);
    }
  };

  server.registerTool<OutputSchema, InputSchema>(
    options.name,
    {
      title: options.title,
      description: options.description,
      inputSchema: options.inputSchema,
      outputSchema: options.outputSchema,
      annotations: options.annotations,
      ...(options._meta !== undefined ? { _meta: options._meta } : {}),
    },
    // The SDK's callback conditional does not reduce through a generic ZodType
    // constraint; call sites stay fully typed via DefineBridgeToolOptions.
    handler as ToolCallback<InputSchema>,
  );
}
