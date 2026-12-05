import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ToolDeps, defineBridgeTool } from "./helpers.js";

const inputSchema = z.object({
  cwd: z
    .string()
    .optional()
    .describe("Absolute workspace directory path to resolve OpenCode models/config for."),
  provider: z
    .string()
    .optional()
    .describe("Optional provider ID filter (e.g. 'github-copilot', 'opencode-go')."),
  include_agents: z
    .boolean()
    .optional()
    .describe("Include available primary OpenCode agents (default: true)."),
});

const usageMeterSchema = z.object({
  percent: z.number(),
  limited: z.boolean(),
  resets_at: z.string(),
});

const outputSchema = z.object({
  cwd: z.string(),
  default_model: z.string().optional(),
  bridge_defaults: z
    .object({
      default_model: z.string().optional(),
      default_agent: z.string().optional(),
      default_permission_mode: z.enum(["safe", "readonly"]).optional(),
      prompt_presets: z
        .array(
          z.object({
            id: z.string(),
            label: z.string(),
            prompt: z.string(),
            permission_mode: z.enum(["safe", "readonly"]).optional(),
          }),
        )
        .optional(),
      updated_at: z.string().optional(),
    })
    .optional(),
  providers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      activation: z.string(),
    }),
  ),
  models: z.array(
    z.object({
      model: z.string(),
      provider: z.string(),
      name: z.string(),
      status: z.string(),
      variants: z.array(z.string()),
      context_limit: z.number(),
      output_limit: z.number(),
    }),
  ),
  filtered_out_count: z.number(),
  agents: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        mode: z.string(),
        description: z.string().optional(),
      }),
    )
    .optional(),
  usage_limits: z
    .object({
      workspace_name: z.string().optional(),
      usage_url: z.string().optional(),
      go: z
        .object({
          rolling: usageMeterSchema,
          weekly: usageMeterSchema,
          monthly: usageMeterSchema,
        })
        .optional(),
    })
    .optional(),
  usage_stats: z
    .object({
      sessions: z.number(),
      subagents: z.number(),
      prompts: z.number(),
      cost_usd: z.number(),
      total_tokens: z.number(),
      active_days: z.number(),
      streak_days: z.number(),
    })
    .optional(),
});

export function registerListModelsTool(server: McpServer, deps: ToolDeps): void {
  defineBridgeTool(server, deps, {
    name: "opencode_list_models",
    title: "List OpenCode Models",
    description:
      "List available OpenCode 2.x providers, models (provider/model), default model, and primary agents for a workspace directory, respecting allow/block filters.",
    inputSchema,
    outputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async execute(args) {
      const result = await deps.backend.listModels({
        ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        ...(args.provider !== undefined ? { provider: args.provider } : {}),
        ...(args.include_agents !== undefined ? { include_agents: args.include_agents } : {}),
      });

      const lines: string[] = [
        `Workspace: ${result.cwd}`,
        `OpenCode default model: ${result.default_model ?? "(none)"}`,
        ...(result.bridge_defaults?.default_model
          ? [`Pinned bridge default model: ${result.bridge_defaults.default_model}`]
          : []),
        ...(result.bridge_defaults?.default_agent
          ? [`Pinned bridge default agent: ${result.bridge_defaults.default_agent}`]
          : []),
        `Providers (${result.providers.length}): ${result.providers.map((p) => `${p.id} [${p.activation}]`).join(", ") || "(none)"}`,
        `Models (${result.models.length}${result.filtered_out_count > 0 ? `, ${result.filtered_out_count} filtered by policy` : ""}):`,
      ];

      for (const m of result.models) {
        const variants = m.variants.length > 0 ? ` (variants: ${m.variants.join(", ")})` : "";
        lines.push(`- ${m.model}${variants}`);
      }

      if (result.agents && result.agents.length > 0) {
        lines.push(`Agents: ${result.agents.map((a) => a.id).join(", ")}`);
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          cwd: result.cwd,
          ...(result.default_model !== undefined ? { default_model: result.default_model } : {}),
          ...(result.bridge_defaults !== undefined
            ? {
                bridge_defaults: {
                  ...(result.bridge_defaults.default_model !== undefined
                    ? { default_model: result.bridge_defaults.default_model }
                    : {}),
                  ...(result.bridge_defaults.default_agent !== undefined
                    ? { default_agent: result.bridge_defaults.default_agent }
                    : {}),
                  ...(result.bridge_defaults.default_permission_mode !== undefined
                    ? { default_permission_mode: result.bridge_defaults.default_permission_mode }
                    : {}),
                  ...(result.bridge_defaults.prompt_presets !== undefined
                    ? {
                        prompt_presets: result.bridge_defaults.prompt_presets.map((p) => ({
                          id: p.id,
                          label: p.label,
                          prompt: p.prompt,
                          ...(p.permission_mode !== undefined
                            ? { permission_mode: p.permission_mode }
                            : {}),
                        })),
                      }
                    : {}),
                  ...(result.bridge_defaults.updated_at !== undefined
                    ? { updated_at: result.bridge_defaults.updated_at }
                    : {}),
                },
              }
            : {}),
          providers: [...result.providers],
          models: result.models.map((m) => ({ ...m, variants: [...m.variants] })),
          filtered_out_count: result.filtered_out_count,
          ...(result.agents !== undefined ? { agents: [...result.agents] } : {}),
          ...(result.usage_limits !== undefined ? { usage_limits: result.usage_limits } : {}),
          ...(result.usage_stats !== undefined ? { usage_stats: { ...result.usage_stats } } : {}),
        },
      };
    },
  });
}
