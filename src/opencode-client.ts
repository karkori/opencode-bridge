import { OpenCode, type OpenCodeClient, type SessionMessageAssistant } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, redactSecrets } from "./config.js";
import { type DiscoveredEndpoint, discoverOpenCodeEndpoint } from "./discovery.js";
import {
  type CompactDiffSummary,
  type CompactMessage,
  type CompactSessionSummary,
  type DeniedPermissionRecord,
  type SessionRunState,
  deriveSessionState,
  extractAssistantContent,
  formatCompactDiff,
  formatCompactMessages,
  formatSessionSummary,
  truncateText,
} from "./formatters.js";
import type { Logger } from "./logger.js";
import type {
  BridgeDefaults,
  PreferencesStore,
  UpdateBridgeDefaultsInput,
} from "./preferences.js";
import {
  type ParsedModelRef,
  assertModelAllowed,
  assertValidSessionId,
  buildSessionPermissions,
  evaluateRuntimePermission,
  formatModelRef,
  isModelAllowed,
  parseModelSpec,
  resolveAndValidateCwd,
  resolveEffectivePermissionMode,
} from "./security.js";

export interface ListModelsParams {
  readonly cwd?: string;
  readonly provider?: string;
  readonly include_agents?: boolean;
}

export interface CompactModelInfo {
  readonly model: string;
  readonly provider: string;
  readonly name: string;
  readonly status: string;
  readonly variants: readonly string[];
  readonly context_limit: number;
  readonly output_limit: number;
}

export interface CompactProviderInfo {
  readonly id: string;
  readonly name: string;
  readonly activation: string;
}

export interface CompactAgentInfo {
  readonly id: string;
  readonly name: string;
  readonly mode: string;
  readonly description?: string;
}

export interface ListModelsResult {
  readonly cwd: string;
  readonly default_model?: string;
  readonly bridge_defaults?: BridgeDefaults;
  readonly providers: readonly CompactProviderInfo[];
  readonly models: readonly CompactModelInfo[];
  readonly filtered_out_count: number;
  readonly agents?: readonly CompactAgentInfo[];
}

export interface ListSessionsParams {
  readonly cwd?: string;
  readonly search?: string;
  readonly limit?: number;
}

export interface ListSessionsResult {
  readonly sessions: readonly CompactSessionSummary[];
  readonly active_count: number;
}

export interface CreateSessionParams {
  readonly cwd: string;
  readonly title?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode?: "safe" | "readonly";
}

export interface CreateSessionResult {
  readonly session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode: PermissionMode;
}

export interface PromptSessionParams {
  readonly session_id: string;
  readonly prompt: string;
  readonly model?: string;
  readonly agent?: string;
  readonly wait?: boolean;
  readonly timeout_ms?: number;
  readonly include_diff?: boolean;
}

export interface PromptProgressHooks {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: number, message: string) => Promise<void> | void;
}

export type PromptExecutionStatus =
  | "completed"
  | "running"
  | "failed"
  | "interrupted"
  | "cancelled";

export interface PromptSessionResult {
  readonly session_id: string;
  readonly status: PromptExecutionStatus;
  readonly model?: string;
  readonly agent?: string;
  readonly response?: string;
  readonly response_truncated?: boolean;
  readonly tools_used?: readonly string[];
  readonly error?: string;
  readonly denied_permissions?: readonly DeniedPermissionRecord[];
  readonly diff?: CompactDiffSummary;
  readonly note?: string;
}

export interface SessionStatusParams {
  readonly session_id: string;
  readonly messages_limit?: number;
  readonly include_diff?: boolean;
}

export interface SessionStatusResult {
  readonly session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly status: SessionRunState;
  readonly model?: string;
  readonly agent?: string;
  readonly updated_at: string;
  readonly pending_permissions: readonly {
    readonly id: string;
    readonly action: string;
    readonly resources: readonly string[];
  }[];
  readonly recent_messages: readonly CompactMessage[];
  readonly diff?: CompactDiffSummary;
}

export interface ForkSessionParams {
  readonly session_id: string;
  readonly before_message_id?: string;
}

export interface ForkSessionResult {
  readonly session_id: string;
  readonly parent_session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
}

export interface AbortSessionParams {
  readonly session_id: string;
}

export interface AbortSessionResult {
  readonly session_id: string;
  readonly interrupted: boolean;
}

export interface SummarizeSessionParams {
  readonly session_id: string;
  readonly focus?: string;
}

export interface SummarizeSessionResult {
  readonly session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly summary: string;
  readonly generated_by_model: boolean;
  readonly diff?: CompactDiffSummary;
}

export interface BridgeBackend {
  listModels(params: ListModelsParams): Promise<ListModelsResult>;
  listSessions(params: ListSessionsParams): Promise<ListSessionsResult>;
  createSession(params: CreateSessionParams): Promise<CreateSessionResult>;
  promptSession(
    params: PromptSessionParams,
    hooks?: PromptProgressHooks,
  ): Promise<PromptSessionResult>;
  getSessionStatus(params: SessionStatusParams): Promise<SessionStatusResult>;
  forkSession(params: ForkSessionParams): Promise<ForkSessionResult>;
  abortSession(params: AbortSessionParams): Promise<AbortSessionResult>;
  summarizeSession(params: SummarizeSessionParams): Promise<SummarizeSessionResult>;
  getBridgeDefaults(): Promise<BridgeDefaults>;
  updateBridgeDefaults(patch: UpdateBridgeDefaultsInput): Promise<BridgeDefaults>;
  getActiveSecrets(): readonly (string | undefined)[];
  close(): void;
}

const POLL_INTERVAL_MS = 3_000;
const SSE_CONNECT_GRACE_MS = 1_500;

function isConnectionError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const text = `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`;
  return /ECONNREFUSED|ECONNRESET|ETIMEDOUT|fetch failed|UND_ERR_CONNECT|socket hang up/i.test(
    text,
  );
}

function formatSafeError(error: unknown, secrets: readonly (string | undefined)[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw, secrets);
}

export class OpenCodeBridgeService implements BridgeBackend {
  private endpoint: DiscoveredEndpoint | undefined;
  private client: OpenCodeClient | undefined;
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly knownSecrets = new Set<string>();

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
    private readonly preferences?: PreferencesStore,
  ) {
    if (config.password) {
      this.knownSecrets.add(config.password);
    }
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
      const [modelsRes, defaultRes, providersRes, agentsRes] = await Promise.all([
        client.model.list({ location, types: ["chat"] }),
        client.model.default({ location }),
        client.provider.list({ location }),
        includeAgents ? client.agent.list({ location }) : Promise.resolve(undefined),
      ]);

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

    return this.withClient(async (client) => {
      const [sessionsRes, activeMap] = await Promise.all([
        client.session.list({
          limit,
          order: "desc",
          archived: false,
          ...(cwd !== undefined ? { directory: cwd } : {}),
          ...(params.search !== undefined && params.search.trim().length > 0
            ? { search: params.search.trim() }
            : {}),
        }),
        client.session.active(),
      ]);

      const activeIds = new Set(Object.keys(activeMap));
      const sessions = sessionsRes.data.map((s) => formatSessionSummary(s, activeIds.has(s.id)));

      return {
        sessions,
        active_count: sessions.filter((s) => s.status === "running").length,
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

    const requestedModel =
      params.model !== undefined && params.model.trim().length > 0
        ? params.model
        : defaults.default_model;

    let parsedModel: ParsedModelRef | undefined;
    if (requestedModel !== undefined && requestedModel.trim().length > 0) {
      parsedModel = parseModelSpec(requestedModel);
      assertModelAllowed(formatModelRef(parsedModel) ?? requestedModel, this.config);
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
    const effectiveMode = this.sessionModes.get(sessionID) ?? this.config.permissionMode;

    let parsedModel: ParsedModelRef | undefined;
    if (params.model !== undefined && params.model.trim().length > 0) {
      parsedModel = parseModelSpec(params.model);
      assertModelAllowed(formatModelRef(parsedModel) ?? params.model, this.config);
    }

    return this.withClient(async (client) => {
      // Verify session exists and inspect current model/agent before switching
      const existing = await client.session.get({ sessionID });

      if (parsedModel !== undefined) {
        await client.session.switchModel({ sessionID, model: parsedModel });
      }
      if (params.agent !== undefined && params.agent.trim().length > 0) {
        await client.session.switchAgent({ sessionID, agent: params.agent.trim() });
      }

      if (!wait) {
        await client.session.prompt({ sessionID, text: promptText });
        const modelStr = formatModelRef(parsedModel ?? existing.model);
        return {
          session_id: sessionID,
          status: "running",
          ...(modelStr !== undefined ? { model: modelStr } : {}),
          ...(params.agent ?? existing.agent ? { agent: params.agent ?? existing.agent } : {}),
          note: "Prompt enqueued asynchronously (wait=false). Call opencode_session_status to check progress or opencode_abort to cancel.",
        };
      }

      return this.enqueueAndWait(client, {
        sessionID,
        promptText,
        timeoutMs,
        includeDiff,
        effectiveMode,
        hooks,
      });
    });
  }

  private async enqueueAndWait(
    client: OpenCodeClient,
    options: {
      readonly sessionID: string;
      readonly promptText: string;
      readonly timeoutMs: number;
      readonly includeDiff: boolean;
      readonly effectiveMode: PermissionMode;
      readonly hooks: PromptProgressHooks;
    },
  ): Promise<PromptSessionResult> {
    const { sessionID, promptText, timeoutMs, includeDiff, effectiveMode, hooks } = options;

    const waitController = new AbortController();
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let outcome: PromptExecutionStatus = "completed";
    let executionError: string | undefined;
    const deniedPermissions: DeniedPermissionRecord[] = [];
    const handledPermissionIds = new Set<string>();

    const onExternalAbort = (): void => {
      cancelled = true;
      waitController.abort();
    };
    if (hooks.signal) {
      if (hooks.signal.aborted) {
        cancelled = true;
        waitController.abort();
      } else {
        hooks.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      waitController.abort();
    }, timeoutMs);

    const resolvePermission = async (req: {
      readonly id: string;
      readonly action: string;
      readonly resources: readonly string[];
    }): Promise<void> => {
      if (handledPermissionIds.has(req.id)) return;
      handledPermissionIds.add(req.id);

      const verdict = evaluateRuntimePermission(req, effectiveMode);
      this.logger.info("Resolving headless OpenCode permission request", {
        session_id: sessionID,
        action: req.action,
        decision: verdict.decision,
      });
      if (verdict.decision === "reject") {
        deniedPermissions.push({
          action: req.action,
          resources: [...req.resources],
          reason: verdict.reason,
        });
      }
      await client.permission
        .reply({
          sessionID,
          requestID: req.id,
          decision: verdict.decision,
          message: verdict.reason,
        })
        .catch((err: unknown) => {
          this.logger.warn("Failed to reply to OpenCode permission request", {
            session_id: sessionID,
            request_id: req.id,
            error: formatSafeError(err, this.getActiveSecrets()),
          });
        });
    };

    // Start SSE subscription BEFORE enqueuing the prompt so no events are missed
    const stream = client.event.subscribe({
      types: [
        "session.idle",
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
        "permission.asked",
        "form.created",
      ],
      signal: waitController.signal,
    });

    let resolveConnected!: () => void;
    const connectedPromise = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    const connectGraceHandle = setTimeout(resolveConnected, SSE_CONNECT_GRACE_MS);

    let promptEnqueuedAt = Date.now();
    let sawRunningOrEnqueued = false;

    const eventLoopPromise = (async (): Promise<void> => {
      try {
        for await (const event of stream) {
          if (event.type === "server.connected") {
            resolveConnected();
            continue;
          }
          if (event.type === "permission.asked") {
            if (event.data.sessionID === sessionID) {
              await resolvePermission({
                id: event.data.id,
                action: event.data.action,
                resources: event.data.resources,
              });
            }
            continue;
          }
          if (event.type === "form.created") {
            if (event.data.form.sessionID === sessionID) {
              this.logger.info("Cancelling interactive OpenCode form in headless mode", {
                session_id: sessionID,
                form_id: event.data.form.id,
              });
              await client.session.form
                .cancel({ sessionID, formID: event.data.form.id })
                .catch(() => undefined);
            }
            continue;
          }
          if (event.data.sessionID !== sessionID) continue;
          if (!sawRunningOrEnqueued) continue;

          if (event.type === "session.execution.succeeded" || event.type === "session.idle") {
            outcome = "completed";
            settled = true;
            waitController.abort();
            break;
          }
          if (event.type === "session.execution.failed") {
            outcome = "failed";
            executionError = event.data.error.message;
            settled = true;
            waitController.abort();
            break;
          }
          if (event.type === "session.execution.interrupted") {
            outcome = "interrupted";
            settled = true;
            waitController.abort();
            break;
          }
        }
      } catch (error) {
        if (!waitController.signal.aborted) {
          this.logger.warn("OpenCode SSE stream ended unexpectedly; falling back to polling", {
            session_id: sessionID,
            error: formatSafeError(error, this.getActiveSecrets()),
          });
        }
      }
    })();

    // Wait briefly for SSE handshake, then enqueue the prompt
    await connectedPromise;
    clearTimeout(connectGraceHandle);

    if (cancelled) {
      clearTimeout(timeoutHandle);
      hooks.signal?.removeEventListener("abort", onExternalAbort);
      return {
        session_id: sessionID,
        status: "cancelled",
        note: "Request cancelled before prompt was sent.",
      };
    }

    const inboxItem = await client.session.prompt({ sessionID, text: promptText });
    promptEnqueuedAt = inboxItem.time.created;
    sawRunningOrEnqueued = true;

    // Heartbeat & safety polling fallback (handles progress keepalives and missed SSE events)
    let tick = 0;
    const startedAt = Date.now();
    const pollLoopPromise = (async (): Promise<void> => {
      while (!waitController.signal.aborted && !settled) {
        await delay(POLL_INTERVAL_MS, waitController.signal);
        if (waitController.signal.aborted || settled) break;
        tick++;

        try {
          if (hooks.onProgress) {
            const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
            await hooks.onProgress(
              tick,
              `OpenCode session ${sessionID} still running (${elapsedSec}s elapsed)…`,
            );
          }

          // Guard against any pending permission request missed on SSE
          const pendingPerms = await client.permission.list({ sessionID });
          for (const req of pendingPerms) {
            await resolvePermission({
              id: req.id,
              action: req.action,
              resources: req.resources,
            });
          }

          // Check whether the session has finished since the prompt was enqueued
          const activeMap = await client.session.active();
          const isStillActive = Object.prototype.hasOwnProperty.call(activeMap, sessionID);
          if (!isStillActive) {
            const recent = await client.message.list({
              sessionID,
              limit: 6,
              order: "desc",
            });
            const completedAssistant = recent.data.find(
              (m): m is SessionMessageAssistant =>
                m.type === "assistant" &&
                m.time.created >= promptEnqueuedAt &&
                m.time.completed !== undefined,
            );
            if (completedAssistant !== undefined) {
              if (completedAssistant.error !== undefined) {
                outcome = "failed";
                executionError = completedAssistant.error.message;
              } else {
                outcome = "completed";
              }
              settled = true;
              waitController.abort();
              break;
            }
          }
        } catch (error) {
          this.logger.debug("Polling heartbeat check encountered transient error", {
            session_id: sessionID,
            error: formatSafeError(error, this.getActiveSecrets()),
          });
        }
      }
    })();

    await Promise.allSettled([eventLoopPromise, pollLoopPromise]);
    clearTimeout(timeoutHandle);
    hooks.signal?.removeEventListener("abort", onExternalAbort);

    if (cancelled && !settled) {
      return {
        session_id: sessionID,
        status: "cancelled",
        ...(deniedPermissions.length > 0 ? { denied_permissions: deniedPermissions } : {}),
        note: "MCP client cancelled waiting. The OpenCode session may still be running; use opencode_session_status or opencode_abort.",
      };
    }

    if (timedOut && !settled) {
      const currentSession = await client.session.get({ sessionID }).catch(() => undefined);
      const modelStr = formatModelRef(currentSession?.model);
      return {
        session_id: sessionID,
        status: "running",
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(currentSession?.agent !== undefined ? { agent: currentSession.agent } : {}),
        ...(deniedPermissions.length > 0 ? { denied_permissions: deniedPermissions } : {}),
        note: `OpenCode is still processing after ${Math.round(timeoutMs / 1000)}s and was NOT aborted. Call opencode_session_status with session_id="${sessionID}" to inspect progress/output, or opencode_abort to stop it.`,
      };
    }

    // Fetch clean final snapshot
    const [sessionInfo, messagesRes, diffRaw] = await Promise.all([
      client.session.get({ sessionID }),
      client.message.list({ sessionID, limit: 15, order: "desc" }),
      includeDiff ? client.session.diff({ sessionID }).catch(() => []) : Promise.resolve(undefined),
    ]);

    const latestAssistant = messagesRes.data.find(
      (m): m is SessionMessageAssistant => m.type === "assistant" && m.time.created >= promptEnqueuedAt,
    ) ?? messagesRes.data.find((m): m is SessionMessageAssistant => m.type === "assistant");

    let responseText: string | undefined;
    let responseTruncated: boolean | undefined;
    let toolsUsed: readonly string[] | undefined;

    if (latestAssistant !== undefined) {
      const extracted = extractAssistantContent(latestAssistant);
      const truncated = truncateText(extracted.text, this.config.maxMessageChars);
      responseText = truncated.text;
      responseTruncated = truncated.truncated;
      if (extracted.toolsUsed.length > 0) {
        toolsUsed = extracted.toolsUsed;
      }
      if (executionError === undefined && latestAssistant.error !== undefined) {
        executionError = latestAssistant.error.message;
        outcome = "failed";
      }
    }

    const diffSummary =
      diffRaw !== undefined ? formatCompactDiff(diffRaw, this.config.maxDiffChars) : undefined;
    const modelStr = formatModelRef(latestAssistant?.model ?? sessionInfo.model);
    const agentStr = latestAssistant?.agent ?? sessionInfo.agent;

    return {
      session_id: sessionID,
      status: outcome,
      ...(modelStr !== undefined ? { model: modelStr } : {}),
      ...(agentStr !== undefined ? { agent: agentStr } : {}),
      ...(responseText !== undefined ? { response: responseText } : {}),
      ...(responseTruncated !== undefined ? { response_truncated: responseTruncated } : {}),
      ...(toolsUsed !== undefined ? { tools_used: toolsUsed } : {}),
      ...(executionError !== undefined ? { error: executionError } : {}),
      ...(deniedPermissions.length > 0 ? { denied_permissions: deniedPermissions } : {}),
      ...(diffSummary !== undefined ? { diff: diffSummary } : {}),
    };
  }

  async getSessionStatus(params: SessionStatusParams): Promise<SessionStatusResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const messagesLimit = params.messages_limit ?? 4;
    const includeDiff = params.include_diff ?? true;

    return this.withClient(async (client) => {
      const [sessionInfo, activeMap, messagesRes, pendingPermissions, diffRaw] = await Promise.all([
        client.session.get({ sessionID }),
        client.session.active(),
        client.message.list({
          sessionID,
          limit: Math.max(messagesLimit * 3, 12),
          order: "desc",
        }),
        client.permission.list({ sessionID }).catch(() => []),
        includeDiff ? client.session.diff({ sessionID }).catch(() => []) : Promise.resolve(undefined),
      ]);

      const isActive = Object.prototype.hasOwnProperty.call(activeMap, sessionID);
      const chronological = [...messagesRes.data].reverse();
      const recentMessages = formatCompactMessages(
        chronological,
        this.config.maxMessageChars,
        messagesLimit,
      );
      const diffSummary =
        diffRaw !== undefined ? formatCompactDiff(diffRaw, this.config.maxDiffChars) : undefined;
      const modelStr = formatModelRef(sessionInfo.model);

      return {
        session_id: sessionInfo.id,
        title: sessionInfo.title?.trim() || "(untitled)",
        cwd: sessionInfo.location.directory,
        status: deriveSessionState(sessionInfo, isActive),
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(sessionInfo.agent !== undefined ? { agent: sessionInfo.agent } : {}),
        updated_at: new Date(sessionInfo.time.updated).toISOString(),
        pending_permissions: pendingPermissions.map((p) => ({
          id: p.id,
          action: p.action,
          resources: p.resources,
        })),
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

    return this.withClient(async (client) => {
      const result = await client.session.interrupt({ sessionID });
      return {
        session_id: sessionID,
        interrupted: result.interrupted,
      };
    });
  }

  /**
   * Produces a custom, non-mutating handoff brief of an OpenCode session for
   * Antigravity orchestration using OpenCode's out-of-band `session.generate` API
   * (does NOT compact or alter the session's message history).
   */
  async summarizeSession(params: SummarizeSessionParams): Promise<SummarizeSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const focus = params.focus?.trim();

    const handoffPrompt = [
      "You are producing a concise, high-signal engineering handoff brief of this OpenCode session for an external orchestrator agent (Google Antigravity).",
      "Do NOT invoke any tools. Base your brief strictly on this session's actual conversation and work.",
      focus ? `Special focus requested by the user: ${focus}` : "",
      "Structure the brief with these exact Markdown sections (keep it dense, factual, and under ~700 words):",
      "1. **Goal & Current Status** (what was asked and what is completed vs still pending)",
      "2. **Key Decisions & Findings** (architecture, root causes, constraints, trade-offs)",
      "3. **Files Inspected or Modified** (exact relative paths and what changed/matters)",
      "4. **Open Questions / Risks / Blockers** (if any)",
      "5. **Recommended Next Steps** (actionable steps for the orchestrator)",
    ]
      .filter((line) => line.length > 0)
      .join("\n");

    return this.withClient(async (client) => {
      const [sessionInfo, diffRaw] = await Promise.all([
        client.session.get({ sessionID }),
        client.session.diff({ sessionID }).catch(() => []),
      ]);

      const diffSummary = formatCompactDiff(diffRaw, this.config.maxDiffChars);
      const modelStr = formatModelRef(sessionInfo.model);

      let summaryText = "";
      let generatedByModel = false;

      try {
        const generated = await client.session.generate({
          sessionID,
          prompt: handoffPrompt,
        });
        if (generated.text.trim().length > 0) {
          summaryText = truncateText(generated.text.trim(), this.config.maxMessageChars).text;
          generatedByModel = true;
        }
      } catch (error) {
        this.logger.warn("session.generate failed; falling back to compact message excerpt", {
          session_id: sessionID,
          error: formatSafeError(error, this.getActiveSecrets()),
        });
      }

      if (!generatedByModel) {
        const messagesRes = await client.message.list({
          sessionID,
          limit: 20,
          order: "desc",
        });
        const chronological = [...messagesRes.data].reverse();
        const compact = formatCompactMessages(chronological, 1_500, 12);
        const fallbackLines = compact.map((m) => {
          const tools =
            m.tools_used && m.tools_used.length > 0 ? ` [tools: ${m.tools_used.join(", ")}]` : "";
          return `- [${m.role}${tools}] ${m.text}`;
        });
        summaryText = truncateText(
          fallbackLines.length > 0
            ? fallbackLines.join("\n")
            : "(This OpenCode session has no messages yet.)",
          this.config.maxMessageChars,
        ).text;
      }

      return {
        session_id: sessionInfo.id,
        title: sessionInfo.title?.trim() || "(untitled)",
        cwd: sessionInfo.location.directory,
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(sessionInfo.agent !== undefined ? { agent: sessionInfo.agent } : {}),
        summary: summaryText,
        generated_by_model: generatedByModel,
        ...(diffSummary.files_changed > 0 ? { diff: diffSummary } : {}),
      };
    });
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
