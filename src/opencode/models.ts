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

export const DEFAULT_MODEL_CATALOG_CACHE_TTL_MS = 15_000;
const DEFAULT_MODEL_CATALOG_CACHE_MAX_ENTRIES = 32;

export interface ModelCatalogCacheOptions {
  /** How long a catalog stays fresh. Defaults to 15 seconds. */
  readonly ttlMs?: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
  /** Upper bound on cached catalogs (oldest evicted first). Defaults to 32. */
  readonly maxEntries?: number;
}

export interface ListModelsCatalogOptions {
  /**
   * Explicit cache instance (useful for tests and shared invalidation), or
   * `false` to bypass caching entirely for this call.
   */
  readonly cache?: ModelCatalogCache | false;
}

interface ModelCatalogCacheEntry {
  readonly value: ListModelsResult;
  readonly expiresAt: number;
  readonly cwd: string;
}

function nonNegativeInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function isCacheableCatalog(value: ListModelsResult): boolean {
  // Never cache a cold-start/empty catalog: the daemon may still be loading its
  // providers, and pinning that empty answer would blank the model picker.
  return value.models.length > 0 && value.providers.length > 0;
}

/**
 * Small TTL cache for `listModelsCatalog`. Entries are keyed by the client
 * instance, cwd, provider filter, `include_agents`, and the model allow/block
 * policy so a config change cannot return a stale catalog.
 */
export class ModelCatalogCache {
  readonly #entries = new Map<string, ModelCatalogCacheEntry>();
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(options: ModelCatalogCacheOptions = {}) {
    this.#ttlMs = nonNegativeInteger(options.ttlMs, DEFAULT_MODEL_CATALOG_CACHE_TTL_MS);
    this.#now = options.now ?? Date.now;
    this.#maxEntries = Math.max(
      1,
      nonNegativeInteger(options.maxEntries, DEFAULT_MODEL_CATALOG_CACHE_MAX_ENTRIES),
    );
  }

  get size(): number {
    this.#prune();
    return this.#entries.size;
  }

  get(key: string): ListModelsResult | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= this.#now()) {
      this.#entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, cwd: string, value: ListModelsResult): boolean {
    if (!isCacheableCatalog(value)) return false;
    this.#prune();
    if (!this.#entries.has(key) && this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (!oldest.done) {
        this.#entries.delete(oldest.value);
      }
    }
    this.#entries.set(key, { value, expiresAt: this.#now() + this.#ttlMs, cwd });
    return true;
  }

  invalidate(cwd?: string): number {
    if (cwd === undefined) {
      const removed = this.#entries.size;
      this.#entries.clear();
      return removed;
    }
    let removed = 0;
    for (const [key, entry] of [...this.#entries]) {
      if (entry.cwd !== cwd) continue;
      this.#entries.delete(key);
      removed++;
    }
    return removed;
  }

  clear(): void {
    this.#entries.clear();
  }

  #prune(): void {
    const now = this.#now();
    for (const [key, entry] of [...this.#entries]) {
      if (entry.expiresAt <= now) {
        this.#entries.delete(key);
      }
    }
  }
}

const defaultModelCatalogCache = new ModelCatalogCache();

/**
 * Invalidate the shared catalog cache. Pass a `cwd` to invalidate only that
 * workspace; omit it to clear every workspace (e.g. after a reconnect).
 */
export function invalidateModelsCatalogCache(cwd?: string): number {
  return defaultModelCatalogCache.invalidate(cwd);
}

const modelCatalogClientTokens = new WeakMap<OpenCodeClient, number>();
let nextModelCatalogClientToken = 1;

function modelCatalogClientToken(client: OpenCodeClient): number {
  const existing = modelCatalogClientTokens.get(client);
  if (existing !== undefined) return existing;
  const token = nextModelCatalogClientToken++;
  modelCatalogClientTokens.set(client, token);
  return token;
}

function buildModelCatalogCacheKey(
  client: OpenCodeClient,
  cwd: string,
  providerFilter: string | undefined,
  includeAgents: boolean,
  config: Pick<BridgeConfig, "allowedModels" | "blockedModels">,
): string {
  return [
    "models-v1",
    String(modelCatalogClientToken(client)),
    cwd,
    providerFilter ?? "",
    includeAgents ? "agents" : "no-agents",
    config.allowedModels.join("\u0001"),
    config.blockedModels.join("\u0001"),
  ].join("\u0000");
}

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

interface CatalogFilters {
  readonly includeAgents: boolean;
  readonly providerFilter: string | undefined;
}

function hasBridgeDefaults(bridgeDefaults: BridgeDefaults): boolean {
  return (
    bridgeDefaults.default_model !== undefined ||
    bridgeDefaults.default_agent !== undefined ||
    bridgeDefaults.default_permission_mode !== undefined
  );
}

function attachBridgeDefaults(
  catalog: ListModelsResult,
  bridgeDefaults: BridgeDefaults,
): ListModelsResult {
  return hasBridgeDefaults(bridgeDefaults)
    ? { ...catalog, bridge_defaults: bridgeDefaults }
    : catalog;
}

async function fetchModelsCatalog(
  client: OpenCodeClient,
  deps: {
    readonly cwd: string;
    readonly config: BridgeConfig;
    readonly logger: Logger;
    readonly modelListRetryDelayMs: number;
  },
  filters: CatalogFilters,
): Promise<ListModelsResult> {
  const includeAgents = filters.includeAgents;
  const providerFilter = filters.providerFilter;
  const location = { directory: deps.cwd };

  const [initialModelsRes, defaultRes, initialProvidersRes, agentsRes, usageRes, statsRes] =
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
  let providersRes = initialProvidersRes;
  for (
    let attempt = 1;
    attempt <= 2 && (modelsRes.data.length === 0 || providersRes.data.length === 0);
    attempt++
  ) {
    deps.logger.debug("OpenCode returned an incomplete catalog; retrying cold-start fetch", {
      attempt,
      models: modelsRes.data.length,
      providers: providersRes.data.length,
    });
    if (deps.modelListRetryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, deps.modelListRetryDelayMs));
    }
    [modelsRes, providersRes] = await Promise.all([
      modelsRes.data.length === 0
        ? client.model.list({ location, types: ["chat"] })
        : Promise.resolve(modelsRes),
      providersRes.data.length === 0
        ? client.provider.list({ location })
        : Promise.resolve(providersRes),
    ]);
  }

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

  const providersById = new Map<string, CompactProviderInfo>();
  for (const p of providersRes.data) {
    if (providerFilter && p.id.toLowerCase() !== providerFilter) continue;
    providersById.set(p.id, {
      id: p.id,
      name: p.name,
      activation: p.activation,
    });
  }
  // Deterministic fallback for daemons that return an empty provider catalog on
  // cold start: derive providers from the enabled models we did receive.
  for (const model of models) {
    if (providersById.has(model.provider)) continue;
    if (providerFilter && model.provider.toLowerCase() !== providerFilter) continue;
    providersById.set(model.provider, {
      id: model.provider,
      name: model.provider,
      activation: "active",
    });
  }
  const providers = [...providersById.values()].sort((a, b) => a.id.localeCompare(b.id));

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

  const usageLimits = mapUsageLimits(usageRes?.data);
  const usageStats = mapUsageStats(statsRes);

  return {
    cwd: modelsRes.location.directory,
    ...(visibleDefault !== undefined ? { default_model: visibleDefault } : {}),
    providers,
    models,
    filtered_out_count: filteredOutCount,
    ...(agents !== undefined ? { agents } : {}),
    ...(usageLimits !== undefined ? { usage_limits: usageLimits } : {}),
    ...(usageStats !== undefined ? { usage_stats: usageStats } : {}),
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
  options: ListModelsCatalogOptions = {},
): Promise<ListModelsResult> {
  const includeAgents = params.include_agents ?? true;
  const providerFilter = params.provider?.trim().toLowerCase();
  const cache = options.cache === undefined ? defaultModelCatalogCache : options.cache;
  const cacheKey =
    cache === false
      ? undefined
      : buildModelCatalogCacheKey(client, deps.cwd, providerFilter, includeAgents, deps.config);

  if (cache !== false && cacheKey !== undefined) {
    const cached = cache.get(cacheKey);
    if (cached !== undefined) {
      deps.logger.debug("Model catalog cache hit", {
        cwd: deps.cwd,
        provider: providerFilter ?? null,
        include_agents: includeAgents,
      });
      return attachBridgeDefaults(cached, await deps.getBridgeDefaults());
    }
  }

  const catalog = await fetchModelsCatalog(client, deps, { includeAgents, providerFilter });
  if (cache !== false && cacheKey !== undefined) {
    cache.set(cacheKey, deps.cwd, catalog);
  }
  return attachBridgeDefaults(catalog, await deps.getBridgeDefaults());
}
