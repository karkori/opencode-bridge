import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, toToolError, toToolSuccess } from "./helpers.js";

const presetSchema = z.object({
  id: z.string().trim().min(1).max(60),
  label: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(2000),
  permission_mode: z.enum(["safe", "readonly"]).optional(),
});

const inputSchema = z.object({
  default_model: z
    .string()
    .nullable()
    .optional()
    .describe(
      "Pin default model in provider/model or provider/model#variant format for new sessions, or null to clear.",
    ),
  default_agent: z
    .string()
    .nullable()
    .optional()
    .describe("Pin default OpenCode agent ID for new sessions, or null to clear."),
  default_permission_mode: z
    .enum(["safe", "readonly"])
    .nullable()
    .optional()
    .describe(
      "Pin default permission mode ('safe' | 'readonly') for new sessions, or null to clear.",
    ),
  prompt_presets: z
    .array(presetSchema)
    .max(12)
    .nullable()
    .optional()
    .describe("Custom quick prompt presets saved in preferences.json, or null to clear."),
});

const outputSchema = z.object({
  default_model: z.string().optional(),
  default_agent: z.string().optional(),
  default_permission_mode: z.enum(["safe", "readonly"]).optional(),
  prompt_presets: z.array(presetSchema).optional(),
  updated_at: z.string().optional(),
});

/**
 * App-only tool (hidden from the LLM model via visibility: ["app"]) so the
 * OpenCode Bridge UI panel can persist default model/effort/agent preferences
 * used automatically when Antigravity opens new OpenCode sessions.
 */
export function registerSetDefaultsTool(server: McpServer, deps: ToolDeps): void {
  server.registerTool(
    "opencode_set_defaults",
    {
      title: "Set OpenCode Bridge Defaults",
      description:
        "Persist default model (including #variant effort level), agent, and permission mode for new OpenCode sessions created through opencode-bridge.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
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
        const updated = await deps.backend.updateBridgeDefaults({
          ...(args.default_model !== undefined ? { default_model: args.default_model } : {}),
          ...(args.default_agent !== undefined ? { default_agent: args.default_agent } : {}),
          ...(args.default_permission_mode !== undefined
            ? { default_permission_mode: args.default_permission_mode }
            : {}),
          ...(args.prompt_presets !== undefined
            ? {
                prompt_presets:
                  args.prompt_presets === null
                    ? null
                    : args.prompt_presets.map((p) => ({
                        id: p.id,
                        label: p.label,
                        prompt: p.prompt,
                        ...(p.permission_mode !== undefined
                          ? { permission_mode: p.permission_mode }
                          : {}),
                      })),
              }
            : {}),
        });

        const summary = [
          "Updated OpenCode Bridge defaults:",
          `Model: ${updated.default_model ?? "(OpenCode native default)"}`,
          `Agent: ${updated.default_agent ?? "(OpenCode native default)"}`,
          `Permission mode: ${updated.default_permission_mode ?? "(server default)"}`,
        ].join("\n");

        return toToolSuccess(summary, {
          ...(updated.default_model !== undefined ? { default_model: updated.default_model } : {}),
          ...(updated.default_agent !== undefined ? { default_agent: updated.default_agent } : {}),
          ...(updated.default_permission_mode !== undefined
            ? { default_permission_mode: updated.default_permission_mode }
            : {}),
          ...(updated.prompt_presets !== undefined
            ? { prompt_presets: updated.prompt_presets.map((p) => ({ ...p })) }
            : {}),
          ...(updated.updated_at !== undefined ? { updated_at: updated.updated_at } : {}),
        });
      } catch (error) {
        return toToolError("opencode_set_defaults", error, deps);
      }
    },
  );
}
