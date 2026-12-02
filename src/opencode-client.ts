import { type JobInfo, OpenCode, type OpenCodeClient } from "@opencode/client";
import type { BridgeConfig, PermissionMode } from "./config.js";
import { type DiscoveredEndpoint, discoverOpenCodeEndpoint } from "./discovery.js";
import {
  deriveSessionState,
  formatCompactDiff,
  formatCompactMessages,
  formatSessionSummary,
  formatTokenUsage,
  toIsoTimestamp,
} from "./formatters.js";
import type { Logger } from "./logger.js";
import { generateSessionSummary } from "./opencode/handoff.js";
import { cascadeAbortSession, listActiveBackgroundJobs } from "./opencode/jobs.js";
import type {
  AbortSessionParams,
  AbortSessionResult,
  BridgeBackend,
  CompactAgentInfo,
  CompactModelInfo,
  CompactProviderInfo,
  CreateSessionParams,
  CreateSessionResult,
  ForkSessionParams,
  ForkSessionResult,
  ListModelsParams,
  ListModelsResult,
  ListSessionsParams,
  ListSessionsResult,
  OpenCodeBridgeServiceOverrides,
  PromptProgressHooks,
  PromptSessionParams,
  PromptSessionResult,
  ReplyPermissionParams,
  ReplyPermissionResult,
  SessionStatusParams,
  SessionStatusResult,
  SummarizeSessionParams,
  SummarizeSessionResult,
} from "./opencode/types.js";
import {
  type WaiterDeps,
  enqueueAndWaitForPrompt,
  formatSafeError,
  waitUntilSessionSettles,
} from "./opencode/waiter.js";
import type { BridgeDefaults, PreferencesStore, UpdateBridgeDefaultsInput } from "./preferences.js";
import {
  type ParsedModelRef,
  assertModelAllowed,
  assertValidSessionId,
  buildSessionPermissions,
  formatModelRef,
  inferSessionPermissionMode,
  isModelAllowed,
  parseModelSpec,
  resolveAndValidateCwd,
  resolveEffectivePermissionMode,
} from "./security.js";

export type * from "./opencode/types.js";

const POLL_INTERVAL_MS = 3_000;

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const text = `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|UND_ERR_CONNECT|socket hang up/i.test(
    text,
  );
}

export class OpenCodeBridgeService implements BridgeBackend {
  private endpoint: DiscoveredEndpoint | undefined;
  private client: OpenCodeClient | undefined;
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly knownSecrets = new Set<string>();
  private readonly pollIntervalMs: number;
  private readonly bgHandoffGraceMs: number;
  private readonly abortSettleMs: number;
  private readonly modelListRetryDelayMs: number;

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
    private readonly preferences?: PreferencesStore,
    overrides?: OpenCodeBridgeServiceOverrides,
  ) {
    if (config.password) {
      this.knownSecrets.add(config.password);
    }
    this.client = overrides?.client;
    this.pollIntervalMs = overrides?.pollIntervalMs ?? POLL_INTERVAL_MS;
    this.bgHandoffGraceMs = overrides?.bgHandoffGraceMs ?? 8_000;
    this.abortSettleMs = overrides?.abortSettleMs ?? 450;
    this.modelListRetryDelayMs = overrides?.modelListRetryDelayMs ?? 350;
  }

  private getWaiterDeps(): WaiterDeps {
    return {
      config: this.config,
      logger: this.logger,
      getSecrets: () => this.getActiveSecrets(),
      pollIntervalMs: this.pollIntervalMs,
      bgHandoffGraceMs: this.bgHandoffGraceMs,
    };
  }

  async getBridgeDefaults(): Promise<BridgeDefaults> {
    if (!this.preferences) return {};
    return this.preferences.load();
  }

  async updateBridgeDefaults(patch: UpdateBridgeDefaultsInput): Promise<BridgeDefaults> {
    if (!this.preferences) {
      throw new Error("Persistent preferences store is not configured.");
    }
    return this.preferences.update(patch, this.config);
  }

  getActiveSecrets(): readonly (string | undefined)[] {
    return [...this.knownSecrets];
  }

  close(): void {
    this.endpoint = undefined;
    this.client = undefined;
  }

  private async ensureClient(forceRediscover = false): Promise<OpenCodeClient> {
    if (!forceRediscover && this.client !== undefined) {
      return this.client;
    }

    const discovered = await discoverOpenCodeEndpoint(this.config, this.logger);
    if (discovered.secret) {
      this.knownSecrets.add(discovered.secret);
    }

    this.endpoint = discovered;
    this.client = OpenCode.make({
      baseUrl: discovered.url,
      headers: discovered.headers,
    });
    return this.client;
  }

  private async withClient<T>(fn: (client: OpenCodeClient) => Promise<T>): Promise<T> {
    const client = await this.ensureClient(false);
    try {
      return await fn(client);
    } catch (error) {
      if (isConnectionError(error)) {
        this.logger.warn("OpenCode connection error detected; attempting rediscovery", {
          error: formatSafeError(error, this.getActiveSecrets()),
        });
        this.close();
        const refreshedClient = await this.ensureClient(true);
        return await fn(refreshedClient);
      }
      throw error;
    }
  }

  async listModels(params: ListModelsParams): Promise<ListModelsResult> {
    const cwd = params.cwd ? await resolveAndValidateCwd(params.cwd) : process.cwd();
    const includeAgents = params.include_agents ?? true;

    return this.withClient(async (client) => {
      const location = { directory: cwd };
      const [initialModelsRes, defaultRes, providersRes, agentsRes] = await Promise.all([
        client.model.list({ location, types: ["chat"] }),
        client.model.default({ location }),
        client.provider.list({ location }),
        includeAgents ? client.agent.list({ location }) : Promise.resolve(undefined),
      ]);

      let modelsRes = initialModelsRes;
      for (let attempt = 1; attempt <= 2 && modelsRes.data.length === 0; attempt++) {
        this.logger.debug("OpenCode returned empty model list; retrying cold-start fetch", {
          attempt,
        });
        if (this.modelListRetryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.modelListRetryDelayMs));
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
        if (!isModelAllowed(fullSpec, this.config)) {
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
        defaultSpec && isModelAllowed(defaultSpec, this.config) ? defaultSpec : undefined;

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

      const bridgeDefaults = await this.getBridgeDefaults();
      const hasBridgeDefaults =
        bridgeDefaults.default_model !== undefined ||
        bridgeDefaults.default_agent !== undefined ||
        bridgeDefaults.default_permission_mode !== undefined;

      return {
        cwd: modelsRes.location.directory,
        ...(visibleDefault !== undefined ? { default_model: visibleDefault } : {}),
        ...(hasBridgeDefaults ? { bridge_defaults: bridgeDefaults } : {}),
        providers,
        models,
        filtered_out_count: filteredOutCount,
        ...(agents !== undefined ? { agents } : {}),
      };
    });
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    const cwd = params.cwd ? await resolveAndValidateCwd(params.cwd) : undefined;
    const limit = params.limit ?? 10;
    const includeArchived = params.include_archived ?? false;
    const cursor = params.cursor?.trim() || undefined;

    return this.withClient(async (client) => {
      const [sessionsRes, activeMap, runningJobs, projectsRaw] = await Promise.all([
        client.session.list({
          limit,
          order: "desc",
          archived: includeArchived,
          parentID: null,
          ...(cwd !== undefined ? { directory: cwd } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
          ...(params.search !== undefined && params.search.trim().length > 0
            ? { search: params.search.trim() }
            : {}),
        }),
        client.session.active(),
        client.experimental?.job?.list({ status: "running" }).catch(() => [] as JobInfo[]) ??
          Promise.resolve([] as JobInfo[]),
        cursor === undefined
          ? (client.project?.list?.().catch(() => []) ?? Promise.resolve([]))
          : Promise.resolve([]),
      ]);

      const activeIds = new Set(Object.keys(activeMap));
      const sessionsWithRunningJobs = new Set(
        runningJobs.filter((j) => j.status === "running").map((j) => j.sessionID),
      );
      const sessions = sessionsRes.data.map((s) =>
        formatSessionSummary(s, activeIds.has(s.id), sessionsWithRunningJobs.has(s.id)),
      );
      const nextCursor = sessionsRes.cursor?.next ?? undefined;
      const workspaces = [
        ...new Set(
          projectsRaw
            .map((p) => p.canonical?.trim())
            .filter((dir): dir is string => typeof dir === "string" && dir.length > 0),
        ),
      ];
      const serverVersion = this.endpoint?.version;

      return {
        sessions,
        active_count: sessions.filter((s) => s.status === "running").length,
        ...(nextCursor !== undefined ? { next_cursor: nextCursor } : {}),
        ...(workspaces.length > 0 ? { workspaces } : {}),
        ...(serverVersion !== undefined ? { server_version: serverVersion } : {}),
      };
    });
  }

  async createSession(params: CreateSessionParams): Promise<CreateSessionResult> {
    const cwd = await resolveAndValidateCwd(params.cwd);
    const title = params.title?.trim();
    const explicitTitle = title && title.length > 0 ? title : undefined;

    const defaults = await this.getBridgeDefaults();
    const defaultPermMode = this.preferences?.resolveDefaultPermissionMode(
      this.config.permissionMode,
      defaults,
    );
    const effectiveMode = resolveEffectivePermissionMode(
      this.config.permissionMode,
      params.permission_mode ?? defaultPermMode,
    );

    const explicitModel =
      params.model !== undefined && params.model.trim().length > 0 ? params.model : undefined;
    const requestedModel = explicitModel ?? defaults.default_model;

    let parsedModel: ParsedModelRef | undefined;
    if (requestedModel !== undefined && requestedModel.trim().length > 0) {
      parsedModel = parseModelSpec(requestedModel);
      const normalizedModel = formatModelRef(parsedModel) ?? requestedModel;
      try {
        assertModelAllowed(normalizedModel, this.config);
      } catch (err) {
        if (explicitModel === undefined && defaults.default_model !== undefined) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `${msg} This model comes from your saved Bridge Defaults (preferences.json); update or reset it in Models & Defaults.`,
          );
        }
        throw err;
      }
    }

    const effectiveAgent =
      params.agent !== undefined && params.agent.trim().length > 0
        ? params.agent.trim()
        : defaults.default_agent;

    const permissions = buildSessionPermissions(effectiveMode);

    return this.withClient(async (client) => {
      const created = await client.session.create({
        ...(explicitTitle !== undefined ? { title: explicitTitle } : {}),
        location: { directory: cwd },
        permissions,
        ...(parsedModel !== undefined ? { model: parsedModel } : {}),
        ...(effectiveAgent !== undefined ? { agent: effectiveAgent } : {}),
      });

      this.sessionModes.set(created.id, effectiveMode);
      this.logger.info("Created persistent OpenCode session", {
        session_id: created.id,
        cwd: created.location.directory,
        permission_mode: effectiveMode,
      });

      const modelStr = formatModelRef(created.model);
      return {
        session_id: created.id,
        title: created.title ?? explicitTitle ?? "(auto-titled)",
        cwd: created.location.directory,
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(created.agent !== undefined ? { agent: created.agent } : {}),
        permission_mode: effectiveMode,
      };
    });
  }

  async promptSession(
    params: PromptSessionParams,
    hooks: PromptProgressHooks = {},
  ): Promise<PromptSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const promptText = params.prompt.trim();
    if (promptText.length === 0) {
      throw new Error("prompt must be non-empty.");
    }

    const wait = params.wait ?? true;
    const timeoutMs = params.timeout_ms ?? this.config.promptTimeoutMs;
    const includeDiff = params.include_diff ?? true;

    let parsedModel: ParsedModelRef | undefined;
    if (params.model !== undefined && params.model.trim().length > 0) {
      parsedModel = parseModelSpec(params.model);
      assertModelAllowed(formatModelRef(parsedModel) ?? params.model, this.config);
    }

    // Only idempotent pre-flight runs inside withClient so a transient error after
    // enqueuing session.prompt() never retries and duplicates the prompt.
    const { client, existing } = await this.withClient(async (c) => {
      const info = await c.session.get({ sessionID });
      if (parsedModel !== undefined) {
        await c.session.switchModel({ sessionID, model: parsedModel });
      }
      if (params.agent !== undefined && params.agent.trim().length > 0) {
        await c.session.switchAgent({ sessionID, agent: params.agent.trim() });
      }
      return { client: c, existing: info };
    });

    const effectiveMode =
      this.sessionModes.get(sessionID) ??
      inferSessionPermissionMode(existing.permissions, this.config.permissionMode);
    this.sessionModes.set(sessionID, effectiveMode);

    if (!wait) {
      await client.session.prompt({ sessionID, text: promptText });
      const modelStr = formatModelRef(parsedModel ?? existing.model);
      return {
        session_id: sessionID,
        status: "running",
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...((params.agent ?? existing.agent) ? { agent: params.agent ?? existing.agent } : {}),
        note: "Prompt enqueued asynchronously (wait=false). Call opencode_session_status to check progress or opencode_abort to cancel.",
      };
    }

    return enqueueAndWaitForPrompt(
      client,
      { sessionID, promptText, timeoutMs, includeDiff, effectiveMode, hooks },
      this.getWaiterDeps(),
    );
  }

  async getSessionStatus(
    params: SessionStatusParams,
    hooks: PromptProgressHooks = {},
  ): Promise<SessionStatusResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const messagesLimit = params.messages_limit ?? 4;
    const includeDiff = params.include_diff ?? true;
    const waitMs = params.wait_ms ?? 0;

    return this.withClient(async (client) => {
      if (waitMs > 0) {
        const effectiveMode = this.sessionModes.get(sessionID) ?? this.config.permissionMode;
        await waitUntilSessionSettles(
          client,
          sessionID,
          waitMs,
          effectiveMode,
          hooks,
          this.getWaiterDeps(),
        );
      }

      const [sessionInfo, activeMap, messagesRes, pendingPermissions, diffRaw] = await Promise.all([
        client.session.get({ sessionID }),
        client.session.active(),
        client.message.list({
          sessionID,
          limit: Math.max(messagesLimit * 5, 24),
          order: "desc",
        }),
        client.permission.list({ sessionID }).catch(() => []),
        includeDiff
          ? client.session.diff({ sessionID }).catch(() => [])
          : Promise.resolve(undefined),
      ]);

      const activeBackgroundJobs = await listActiveBackgroundJobs(
        client,
        sessionID,
        this.getActiveSecrets(),
        activeMap,
        true,
      );
      const isActive = Object.prototype.hasOwnProperty.call(activeMap, sessionID);
      const chronological = [...messagesRes.data].reverse();
      const recentMessages = formatCompactMessages(
        chronological,
        this.config.maxMessageChars,
        messagesLimit,
        {
          maxTotalChars: Math.max(this.config.maxMessageChars + 2_000, 10_000),
          secrets: this.getActiveSecrets(),
          collapseToolSteps: true,
        },
      );
      const diffSummary =
        diffRaw !== undefined
          ? formatCompactDiff(diffRaw, this.config.maxDiffChars, this.getActiveSecrets())
          : undefined;
      const modelStr = formatModelRef(sessionInfo.model);
      const tokens = formatTokenUsage(sessionInfo.tokens);
      const costUsd =
        typeof sessionInfo.cost === "number" &&
        Number.isFinite(sessionInfo.cost) &&
        sessionInfo.cost > 0
          ? sessionInfo.cost
          : undefined;
      const archived = sessionInfo.time.archived !== undefined ? true : undefined;

      return {
        session_id: sessionInfo.id,
        title: sessionInfo.title?.trim() || "(untitled)",
        cwd: sessionInfo.location.directory,
        status: deriveSessionState(sessionInfo, isActive, activeBackgroundJobs.length > 0),
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(sessionInfo.agent !== undefined ? { agent: sessionInfo.agent } : {}),
        ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(archived !== undefined ? { archived } : {}),
        updated_at: toIsoTimestamp(sessionInfo.time.updated),
        pending_permissions: pendingPermissions.map((p) => ({
          id: p.id,
          action: p.action,
          resources: p.resources,
        })),
        ...(activeBackgroundJobs.length > 0
          ? { active_background_jobs: activeBackgroundJobs }
          : {}),
        recent_messages: recentMessages,
        ...(diffSummary !== undefined ? { diff: diffSummary } : {}),
      };
    });
  }

  async forkSession(params: ForkSessionParams): Promise<ForkSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);

    return this.withClient(async (client) => {
      const forked = await client.session.fork({
        sessionID,
        ...(params.before_message_id !== undefined && params.before_message_id.trim().length > 0
          ? { before: params.before_message_id.trim() }
          : {}),
      });

      const inheritedMode = this.sessionModes.get(sessionID);
      if (inheritedMode !== undefined) {
        this.sessionModes.set(forked.id, inheritedMode);
      }

      const modelStr = formatModelRef(forked.model);
      return {
        session_id: forked.id,
        parent_session_id: sessionID,
        title: forked.title?.trim() || "(forked session)",
        cwd: forked.location.directory,
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(forked.agent !== undefined ? { agent: forked.agent } : {}),
      };
    });
  }

  async abortSession(params: AbortSessionParams): Promise<AbortSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    return this.withClient((client) => cascadeAbortSession(client, sessionID, this.abortSettleMs));
  }

  async summarizeSession(params: SummarizeSessionParams): Promise<SummarizeSessionResult> {
    assertValidSessionId(params.session_id);
    return this.withClient((client) =>
      generateSessionSummary(client, params, {
        config: this.config,
        logger: this.logger,
        getSecrets: () => this.getActiveSecrets(),
      }),
    );
  }

  async replyPermission(params: ReplyPermissionParams): Promise<ReplyPermissionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const requestID = params.request_id.trim();
    if (requestID.length === 0) {
      throw new Error("request_id must be non-empty.");
    }
    await this.withClient((client) =>
      client.permission.reply({
        sessionID,
        requestID,
        decision: params.decision,
        ...(params.message !== undefined && params.message.trim().length > 0
          ? { message: params.message.trim() }
          : {}),
      }),
    );
    return {
      session_id: sessionID,
      request_id: requestID,
      decision: params.decision,
    };
  }

  async renameSession(params: {
    readonly session_id: string;
    readonly title: string;
  }): Promise<{ readonly session_id: string; readonly title: string }> {
    const sessionID = assertValidSessionId(params.session_id);
    const title = params.title.trim();
    if (title.length === 0) {
      throw new Error("title must be non-empty.");
    }
    await this.withClient((client) => client.session.update({ sessionID, title }));
    return { session_id: sessionID, title };
  }

  async setSessionArchived(params: {
    readonly session_id: string;
    readonly archived: boolean;
  }): Promise<{ readonly session_id: string; readonly archived: boolean }> {
    const sessionID = assertValidSessionId(params.session_id);
    await this.withClient((client) =>
      client.session.update({ sessionID, archived: params.archived }),
    );
    return { session_id: sessionID, archived: params.archived };
  }

  async deleteSession(params: {
    readonly session_id: string;
  }): Promise<{ readonly session_id: string; readonly deleted: boolean }> {
    const sessionID = assertValidSessionId(params.session_id);
    await this.withClient((client) => client.session.remove({ sessionID }));
    this.sessionModes.delete(sessionID);
    return { session_id: sessionID, deleted: true };
  }

  async reconnectDaemon(): Promise<{
    readonly connected: boolean;
    readonly version?: string;
    readonly source?: string;
  }> {
    this.close();
    await this.ensureClient(true);
    return {
      connected: true,
      ...(this.endpoint?.version !== undefined ? { version: this.endpoint.version } : {}),
      ...(this.endpoint?.source !== undefined ? { source: this.endpoint.source } : {}),
    };
  }

  async revertSession(params: {
    readonly session_id: string;
    readonly message_id: string;
    readonly files?: boolean;
  }): Promise<{
    readonly session_id: string;
    readonly message_id: string;
    readonly reverted_files: number;
  }> {
    const sessionID = assertValidSessionId(params.session_id);
    const messageID = params.message_id.trim();
    if (messageID.length === 0) {
      throw new Error("message_id must be non-empty.");
    }
    return this.withClient(async (client) => {
      const staged = await client.session.revert.stage({
        sessionID,
        messageID,
        files: params.files ?? true,
      });
      await client.session.revert.commit({ sessionID });
      return {
        session_id: sessionID,
        message_id: messageID,
        reverted_files: staged.files?.length ?? 0,
      };
    });
  }

  async cancelJob(params: {
    readonly session_id: string;
    readonly job_id: string;
    readonly child_session_id?: string;
  }): Promise<{
    readonly session_id: string;
    readonly job_id: string;
    readonly cancelled: boolean;
  }> {
    const sessionID = assertValidSessionId(params.session_id);
    const jobID = params.job_id.trim();
    if (jobID.length === 0) {
      throw new Error("job_id must be non-empty.");
    }
    const childSessionID = params.child_session_id
      ? assertValidSessionId(params.child_session_id)
      : undefined;

    return this.withClient(async (client) => {
      const jobCancelled =
        (await client.experimental?.job
          ?.cancel({ id: jobID })
          .then(() => true)
          .catch(() => false)) ?? false;
      const childInterrupted = childSessionID
        ? await client.session
            .interrupt({ sessionID: childSessionID })
            .then((r) => r.interrupted)
            .catch(() => false)
        : false;
      return {
        session_id: sessionID,
        job_id: jobID,
        cancelled: jobCancelled || childInterrupted,
      };
    });
  }
}
