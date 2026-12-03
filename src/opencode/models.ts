import type {
  OpenCodeClient,
  SessionStatsInfo,
  UsageLimitsInfo,
  UsageLimitsMeter,
} from "@opencode/client";
import type { BridgeConfig } from "../config.js";
import { toIsoTimestamp } from "../formatters.js";
import type { Logger } from "../logger.js";
import type { BridgeDefaults } from "../preferences.js";
import { isModelAllowed } from "../security.js";
import type {
  CompactAgentInfo,
  CompactModelInfo,
  CompactProviderInfo,
  CompactUsageLimits,
  CompactUsageMeter,
  CompactUsageStats,
  ListModelsParams,
  ListModelsResult,
} from "./types.js";

function mapUsageMeter(meter: UsageLimitsMeter): CompactUsageMeter {
  return {
    percent: meter.percent,
    limited: meter.limited,
    resets_at: toIsoTimestamp(meter.resetsAt),
  };
}

function mapUsageLimits(raw: UsageLimitsInfo | null | undefined): CompactUsageLimits | undefined {
  if (!raw) return undefined;
  return {
    ...(raw.workspace.name !== undefined ? { workspace_name: raw.workspace.name } : {}),
    ...(raw.workspace.usageURL ? { usage_url: raw.workspace.usageURL } : {}),
    ...(raw.go !== undefined
      ? {
          go: {
            rolling: mapUsageMeter(raw.go.rolling),
            weekly: mapUsageMeter(raw.go.weekly),
            monthly: mapUsageMeter(raw.go.monthly),
          },
        }
      : {}),
  };
}

function mapUsageStats(raw: SessionStatsInfo | undefined): CompactUsageStats | undefined {
  if (!raw) return undefined;
  const t = raw.tokens;
  const totalTokens = t.input + t.output + t.reasoning + t.cache.read + t.cache.write;
  return {
    sessions: raw.sessions,
    subagents: raw.subagents,
    prompts: raw.prompts,
    cost_usd: raw.cost,
    total_tokens: totalTokens,
    active_days: raw.activeDays,
    streak_days: raw.streak,
  };
}

export async function listModelsCatalog(
  client: OpenCodeClient,
  params: ListModelsParams,
  deps: {
    readonly cwd: string;
    readonly config: BridgeConfig;
    readonly logger: Logger;
    readonly modelListRetryDelayMs: number;
    readonly getBridgeDefaults: () => Promise<BridgeDefaults>;
  },
): Promise<ListModelsResult> {
  const includeAgents = params.include_agents ?? true;
  const location = { directory: deps.cwd };

  const [initialModelsRes, defaultRes, providersRes, agentsRes, usageRes, statsRes] =
    await Promise.all([
      client.model.list({ location, types: ["chat"] }),
      client.model.default({ location }),
      client.provider.list({ location }),
      includeAgents ? client.agent.list({ location }) : Promise.resolve(undefined),
      client.experimental?.usage?.limits?.({ location }).catch(() => undefined) ??
        Promise.resolve(undefined),
      client.experimental?.session?.stats?.({ tools: "none" }).catch(() => undefined) ??
        Promise.resolve(undefined),
    ]);

  let modelsRes = initialModelsRes;
  for (let attempt = 1; attempt <= 2 && modelsRes.data.length === 0; attempt++) {
    deps.logger.debug("OpenCode returned empty model list; retrying cold-start fetch", {
      attempt,
    });
    if (deps.modelListRetryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, deps.modelListRetryDelayMs));
    }
    modelsRes = await client.model.list({ location, types: ["chat"] });
  }

  const providerFilter = params.provider?.trim().toLowerCase();
  let filteredOutCount = 0;
  const models: CompactModelInfo[] = [];

  for (const m of modelsRes.data) {
    if (!m.enabled) continue;
    if (providerFilter && m.providerID.toLowerCase() !== providerFilter) continue;

    const fullSpec = `${m.providerID}/${m.modelID}`;
    if (!isModelAllowed(fullSpec, deps.config)) {
      filteredOutCount++;
      continue;
    }

    models.push({
      model: fullSpec,
      provider: m.providerID,
      name: m.name,
      status: m.status,
      variants: m.variants.map((v) => v.id),
      context_limit: m.limit.context,
      output_limit: m.limit.output,
    });
  }

  models.sort((a, b) => a.model.localeCompare(b.model));

  const defaultSpec = defaultRes.data
    ? `${defaultRes.data.providerID}/${defaultRes.data.modelID}`
    : undefined;
  const visibleDefault =
    defaultSpec && isModelAllowed(defaultSpec, deps.config) ? defaultSpec : undefined;

  const providers: CompactProviderInfo[] = providersRes.data
    .filter((p) => !providerFilter || p.id.toLowerCase() === providerFilter)
    .map((p) => ({
      id: p.id,
      name: p.name,
      activation: p.activation,
    }));

  const agents: CompactAgentInfo[] | undefined = agentsRes
    ? agentsRes.data
        .filter((a) => !a.hidden && (a.mode === "primary" || a.mode === "all"))
        .map((a) => ({
          id: a.id,
          name: a.name,
          mode: a.mode,
          ...(a.description !== undefined ? { description: a.description } : {}),
        }))
    : undefined;

  const bridgeDefaults = await deps.getBridgeDefaults();
  const hasBridgeDefaults =
    bridgeDefaults.default_model !== undefined ||
    bridgeDefaults.default_agent !== undefined ||
    bridgeDefaults.default_permission_mode !== undefined;

  const usageLimits = mapUsageLimits(usageRes?.data);
  const usageStats = mapUsageStats(statsRes);

  return {
    cwd: modelsRes.location.directory,
    ...(visibleDefault !== undefined ? { default_model: visibleDefault } : {}),
    ...(hasBridgeDefaults ? { bridge_defaults: bridgeDefaults } : {}),
    providers,
    models,
    filtered_out_count: filteredOutCount,
    ...(agents !== undefined ? { agents } : {}),
    ...(usageLimits !== undefined ? { usage_limits: usageLimits } : {}),
    ...(usageStats !== undefined ? { usage_stats: usageStats } : {}),
  };
}
