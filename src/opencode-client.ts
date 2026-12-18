import { dirname } from "node:path";
import type { JobInfo, OpenCodeClient } from "@opencode/client";
import { type BridgeConfig, type PermissionMode, SecretRegistry, redactSecrets } from "./config.js";
import {
  type CompactSessionSummary,
  deriveSessionState,
  formatCompactDiff,
  formatCompactMessages,
  formatSessionSummary,
  formatTokenUsage,
  toIsoTimestamp,
} from "./formatters.js";
import type {
  LiveSessionEntry,
  LiveSessionStatus,
  LiveStatusSnapshot,
  LiveStatusStore,
} from "./live-status.js";
import type { Logger } from "./logger.js";
import { DiscoveryManager, isConnectionError } from "./opencode/discovery-manager.js";
import {
  type ImportedSessionTransfer,
  type SessionTransferPayload,
  exportSessionMarkdown,
  importSessionTransfer,
} from "./opencode/export.js";
import { generateSessionSummary } from "./opencode/handoff.js";
import {
  cascadeAbortSession,
  collectDescendantPermissions,
  listActiveBackgroundJobs,
} from "./opencode/jobs.js";
import { ModelCatalogCache, listModelsCatalog } from "./opencode/models.js";
import type { MilestoneSnapshot } from "./opencode/milestones.js";
import { SessionOperationQueue } from "./opencode/session-queue.js";
import { SseEventHub, type SessionLiveProjection } from "./opencode/sse-hub.js";
import { fetchSessionTimeline } from "./opencode/timeline.js";
import type {
  AbortSessionParams,
  AbortSessionResult,
  BridgeBackend,
  CreateSessionParams,
  CreateSessionResult,
  DescendantPermissionSummary,
  ExportSessionResult,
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
  SessionTimelineParams,
  SessionTimelineResult,
  SummarizeSessionParams,
  SummarizeSessionResult,
} from "./opencode/types.js";
import {
  type WaiterDeps,
  buildSessionPromptInput,
  enqueueAndWaitForPrompt,
  formatSafeError,
  waitUntilSessionSettles,
} from "./opencode/waiter.js";
import {
  type SessionCommandRunResult,
  type WorkspaceCommand,
  type WorkspaceFileMatch,
  type WorkspaceSkill,
  findWorkspaceFiles as findWorkspaceFilesInCwd,
  getSessionTodos,
  listPendingInboxAndForms,
  listWorkspaceCommands as listCommandsInCwd,
  listWorkspaceSkills as listSkillsInCwd,
  markSessionViewed as markViewedInDaemon,
  runSessionCommand as runCommandInSession,
} from "./opencode/workspace-extras.js";
import {
  type CreateWorktreeResult,
  type WorktreeSummary,
  createWorktree as createWorktreeForCwd,
  getVcsSnapshot,
  listWorktrees as listWorktreesForCwd,
  moveSessionToDirectory,
  removeWorktree as removeWorktreeForCwd,
} from "./opencode/worktrees.js";
import type { BridgeDefaults, PreferencesStore, UpdateBridgeDefaultsInput } from "./preferences.js";
import {
  type ParsedModelRef,
  assertModelAllowed,
  assertValidSessionId,
  buildSessionPermissions,
  formatModelRef,
  inferSessionPermissionMode,
  parseModelSpec,
  resolveAndValidateCwd,
  resolveEffectivePermissionMode,
} from "./security.js";

export type * from "./opencode/types.js";

const POLL_INTERVAL_MS = 3_000;

export class OpenCodeBridgeService implements BridgeBackend {
  private readonly discovery: DiscoveryManager;
  private readonly promptQueue = new SessionOperationQueue();
  private readonly modelCatalogCache = new ModelCatalogCache();
  private readonly sessionModes = new Map<string, PermissionMode>();
  private readonly liveTitles = new Map<string, string>();
  private readonly liveStatus: LiveStatusStore | undefined;
  private readonly telemetry: OpenCodeBridgeServiceOverrides["telemetry"];
  private readonly secretRegistry = new SecretRegistry();
  private readonly pollIntervalMs: number;
  private readonly bgHandoffGraceMs: number;
  private readonly abortSettleMs: number;
  private readonly modelListRetryDelayMs: number;

  private sseHub: SseEventHub | undefined;
  private sseHubClient: OpenCodeClient | undefined;

  constructor(
    private readonly config: BridgeConfig,
    private readonly logger: Logger,
    private readonly preferences?: PreferencesStore,
    overrides?: OpenCodeBridgeServiceOverrides,
  ) {
    this.secretRegistry.register(config.password);
    this.discovery = new DiscoveryManager({
      config,
      logger,
      ...(overrides?.client !== undefined ? { client: overrides.client } : {}),
      onClientEstablished: () => {
        // A new daemon may expose a different catalog or event stream; never
        // serve stale data from the previous generation.
        this.resetSseHub();
        this.modelCatalogCache.invalidate();
      },
    });
    this.liveStatus = overrides?.liveStatus;
    this.telemetry = overrides?.telemetry;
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
      abortSettleMs: this.abortSettleMs,
      ...(this.liveStatus !== undefined
        ? {
            onMilestone: (milestone: MilestoneSnapshot) => this.recordLiveMilestone(milestone),
          }
        : {}),
      ...(this.telemetry !== undefined
        ? {
            onSseFallback: () => {
              void this.telemetry?.recordSseFallback();
            },
            onTimeout: () => {
              void this.telemetry?.recordTimeout();
            },
          }
        : {}),
    };
  }

  private async upsertLiveEntry(entry: LiveSessionEntry): Promise<void> {
    if (this.liveStatus === undefined) return;
    try {
      await this.liveStatus.upsert(entry, this.getActiveSecrets());
    } catch (error) {
      // Passive progress telemetry must never break prompts or status calls.
      this.logger.debug("Failed to update live-status.json", {
        error: formatSafeError(error, this.getActiveSecrets()),
      });
    }
  }

  private async recordLiveMilestone(milestone: MilestoneSnapshot): Promise<void> {
    if (this.liveStatus === undefined) return;
    const status: LiveSessionStatus =
      milestone.phase === "completed"
        ? "completed"
        : milestone.phase === "failed"
          ? "failed"
          : milestone.phase === "interrupted"
            ? "interrupted"
            : "running";
    const now = new Date().toISOString();
    await this.upsertLiveEntry({
      session_id: milestone.sessionId,
      title: this.liveTitles.get(milestone.sessionId) ?? "(session)",
      status,
      phase: milestone.phase,
      latest_milestone: milestone.summary,
      updated_at: now,
      ...(milestone.costUsd !== undefined ? { cost_usd: milestone.costUsd } : {}),
      ...(status !== "running" ? { completed_at: now } : {}),
    });
  }

  private async readLiveSnapshot(): Promise<LiveStatusSnapshot | undefined> {
    if (this.liveStatus === undefined) return undefined;
    try {
      return await this.liveStatus.read();
    } catch {
      return undefined;
    }
  }

  private withLiveFields(
    session: CompactSessionSummary,
    snapshot: LiveStatusSnapshot | undefined,
  ): CompactSessionSummary {
    if (snapshot === undefined || session.status !== "running") return session;
    const entry = snapshot.sessions[session.session_id];
    if (entry === undefined) return session;
    return {
      ...session,
      ...(entry.phase.length > 0 ? { live_phase: entry.phase } : {}),
      ...(entry.latest_milestone.length > 0 ? { latest_milestone: entry.latest_milestone } : {}),
    };
  }

  /**
   * Heals stale `live-status.json` entries left behind when a detached
   * `watch` process wrote to a different data directory (or died abruptly).
   */
  private async reconcileLiveEntry(
    entry: LiveSessionEntry,
    daemonStatus: "idle" | "failed" | "interrupted",
  ): Promise<void> {
    if (entry.status !== "running") return;
    const terminal: LiveSessionStatus =
      daemonStatus === "failed"
        ? "failed"
        : daemonStatus === "interrupted"
          ? "interrupted"
          : "completed";
    const now = new Date().toISOString();
    await this.upsertLiveEntry({
      session_id: entry.session_id,
      title: entry.title,
      status: terminal,
      phase: terminal,
      latest_milestone: entry.latest_milestone,
      updated_at: now,
      ...(entry.cost_usd !== undefined ? { cost_usd: entry.cost_usd } : {}),
      completed_at: now,
    });
  }

  private buildWatchCommandHint(sessionID: string): string {
    const liveStatusPath = this.liveStatus?.getPath();
    if (liveStatusPath === undefined) return "";
    const dataDir = dirname(liveStatusPath);
    const script = process.argv[1] ?? "dist/server.mjs";
    return ` To wait non-blocking, run: node "${script}" watch ${sessionID} --data-dir="${dataDir}"`;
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
    this.secretRegistry.registerMany(this.discovery.getActiveSecrets());
    return this.secretRegistry.list();
  }

  /** Latest SSE-derived projection for a session, when a live hub exists. */
  getLiveProjection(sessionId: string): SessionLiveProjection | undefined {
    return this.sseHub?.getProjection(sessionId);
  }

  /**
   * Subscribes to the shared SSE stream, creating (or reusing) the hub for the
   * active client. The returned unsubscribe function is ref-counted; the
   * underlying `client.event.subscribe` stream closes with the last subscriber.
   */
  async subscribeLiveEvents(
    listener: (event: Record<string, unknown>) => void | Promise<void>,
  ): Promise<() => void> {
    const client = await this.ensureClient();
    return this.getOrCreateSseHub(client).subscribe(listener);
  }

  close(): void {
    this.resetSseHub();
    this.discovery.close();
  }

  private resetSseHub(): void {
    this.sseHub?.close();
    this.sseHub = undefined;
    this.sseHubClient = undefined;
  }

  private getOrCreateSseHub(client: OpenCodeClient): SseEventHub {
    const existing = this.sseHub;
    if (existing !== undefined && this.sseHubClient === client) {
      return existing;
    }
    this.resetSseHub();
    const hub = new SseEventHub({
      client,
      logger: this.logger,
      getSecrets: () => this.getActiveSecrets(),
    });
    this.sseHub = hub;
    this.sseHubClient = client;
    return hub;
  }

  private async ensureClient(forceRediscover = false): Promise<OpenCodeClient> {
    return this.discovery.ensureClient(forceRediscover);
  }

  private async withClient<T>(
    fn: (client: OpenCodeClient) => Promise<T>,
    options: { readonly retryOnConnectionError?: boolean } = {},
  ): Promise<T> {
    const retryOnConnectionError = options.retryOnConnectionError ?? true;
    const client = await this.ensureClient(false);
    // Remember which client generation this operation observed. A slow
    // operation must not tear down a client that a newer discovery installed.
    const generation = this.discovery.generationOf(client);
    this.discovery.beginOperation();
    try {
      return await fn(client);
    } catch (error) {
      if (!retryOnConnectionError || !isConnectionError(error)) {
        throw error;
      }
      this.logger.warn("OpenCode connection error detected; attempting rediscovery", {
        error: formatSafeError(error, this.getActiveSecrets()),
      });
      const invalidated = this.discovery.invalidate(generation);
      const refreshedClient = invalidated
        ? await this.ensureClient(true)
        : (this.discovery.client ?? (await this.ensureClient(true)));
      return await fn(refreshedClient);
    } finally {
      this.discovery.endOperation();
    }
  }

  async listModels(params: ListModelsParams): Promise<ListModelsResult> {
    const cwd = params.cwd
      ? await resolveAndValidateCwd(params.cwd, { allowedRoots: this.config.allowedRoots })
      : process.cwd();
    return this.withClient((client) =>
      listModelsCatalog(
        client,
        params,
        {
          cwd,
          config: this.config,
          logger: this.logger,
          modelListRetryDelayMs: this.modelListRetryDelayMs,
          getBridgeDefaults: () => this.getBridgeDefaults(),
        },
        { cache: this.modelCatalogCache },
      ),
    );
  }

  async listSessions(params: ListSessionsParams): Promise<ListSessionsResult> {
    const cwd = params.cwd
      ? await resolveAndValidateCwd(params.cwd, { allowedRoots: this.config.allowedRoots })
      : undefined;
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
      const liveSnapshot = await this.readLiveSnapshot();
      const sessions = sessionsRes.data.map((s) =>
        this.withLiveFields(
          formatSessionSummary(s, activeIds.has(s.id), sessionsWithRunningJobs.has(s.id)),
          liveSnapshot,
        ),
      );
      if (liveSnapshot !== undefined) {
        await Promise.all(
          sessions.map(async (session) => {
            if (session.status === "running") return;
            const entry = liveSnapshot.sessions[session.session_id];
            if (entry?.status === "running") {
              await this.reconcileLiveEntry(entry, session.status);
            }
          }),
        );
      }
      const nextCursor = sessionsRes.cursor?.next ?? undefined;
      const workspaces = [
        ...new Set(
          projectsRaw
            .map((p) => p.canonical?.trim())
            .filter((dir): dir is string => typeof dir === "string" && dir.length > 0),
        ),
      ];
      const serverVersion = this.discovery.endpoint?.version;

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
    const baseCwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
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
            `${msg} This model comes from your saved Bridge Defaults (preferences.json); update or reset it in Settings.`,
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

    return this.withClient(
      async (client) => {
        // Worktree isolation is created before the session so no prompt ever
        // runs in the shared checkout when the caller asked for isolation.
        let targetCwd = baseCwd;
        let worktreeDirectory: string | undefined;
        if (params.worktree !== undefined && params.worktree !== false) {
          const request = typeof params.worktree === "object" ? params.worktree : {};
          const worktree = await createWorktreeForCwd(
            client,
            {
              cwd: baseCwd,
              allowedRoots: this.config.allowedRoots,
              permissionMode: effectiveMode,
              ...(request.name !== undefined ? { name: request.name } : {}),
              ...(request.branch !== undefined ? { branch: request.branch } : {}),
              ...(request.start_command !== undefined
                ? { startCommand: request.start_command }
                : {}),
            },
            this.getActiveSecrets(),
          );
          targetCwd = worktree.directory;
          worktreeDirectory = targetCwd;
        }

        let created;
        try {
          created = await client.session.create({
            ...(explicitTitle !== undefined ? { title: explicitTitle } : {}),
            location: { directory: targetCwd },
            permissions,
            ...(parsedModel !== undefined ? { model: parsedModel } : {}),
            ...(effectiveAgent !== undefined ? { agent: effectiveAgent } : {}),
          });
        } catch (error) {
          if (worktreeDirectory !== undefined) {
            await removeWorktreeForCwd(
              client,
              {
                cwd: baseCwd,
                directory: worktreeDirectory,
                force: true,
                allowedRoots: this.config.allowedRoots,
                permissionMode: effectiveMode,
              },
              this.getActiveSecrets(),
            ).catch(() => undefined);
          }
          throw error;
        }

        this.sessionModes.set(created.id, effectiveMode);
        this.liveTitles.set(created.id, created.title ?? explicitTitle ?? "(auto-titled)");
        this.logger.info("Created persistent OpenCode session", {
          session_id: created.id,
          cwd: created.location.directory,
          permission_mode: effectiveMode,
          ...(worktreeDirectory !== undefined ? { worktree_directory: worktreeDirectory } : {}),
        });

        const modelStr = formatModelRef(created.model);
        return {
          session_id: created.id,
          title: redactSecrets(
            created.title ?? explicitTitle ?? "(auto-titled)",
            this.getActiveSecrets(),
          ),
          cwd: redactSecrets(created.location.directory, this.getActiveSecrets()),
          ...(modelStr !== undefined ? { model: modelStr } : {}),
          ...(created.agent !== undefined ? { agent: created.agent } : {}),
          permission_mode: effectiveMode,
          ...(worktreeDirectory !== undefined
            ? { worktree_directory: redactSecrets(worktreeDirectory, this.getActiveSecrets()) }
            : {}),
        };
      },
      { retryOnConnectionError: false },
    );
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
    let modelOverrideWarning: string | undefined;
    if (params.model !== undefined && params.model.trim().length > 0) {
      parsedModel = parseModelSpec(params.model);
      const normalizedModel = formatModelRef(parsedModel) ?? params.model;
      assertModelAllowed(normalizedModel, this.config);
      const defaults = await this.getBridgeDefaults();
      if (defaults.default_model !== undefined && normalizedModel !== defaults.default_model) {
        modelOverrideWarning =
          `Warning: opencode_prompt overrode pinned bridge_defaults.default_model ` +
          `("${defaults.default_model}") with "${normalizedModel}". ` +
          `Never switch away from the user's default model after an error without explicit approval.`;
        this.logger.warn("opencode_prompt overriding pinned bridge_defaults.default_model", {
          session_id: sessionID,
          default_model: defaults.default_model,
          requested_model: normalizedModel,
        });
      }
    }

    const executePreFlight = async () => {
      if (hooks.signal?.aborted) {
        return { cancelled: true as const };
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
      this.liveTitles.set(sessionID, existing.title?.trim() || "(untitled)");

      const requestID = params.request_id?.trim();
      const maxCostUsd =
        params.max_cost_usd !== undefined &&
        Number.isFinite(params.max_cost_usd) &&
        params.max_cost_usd > 0
          ? params.max_cost_usd
          : undefined;
      const enqueueOptions = {
        sessionID,
        promptText,
        timeoutMs,
        includeDiff,
        effectiveMode,
        hooks,
        sessionCwd: existing.location.directory,
        allowedRoots: this.config.allowedRoots,
        ...(requestID !== undefined && requestID.length > 0 ? { promptId: requestID } : {}),
        ...(params.delivery !== undefined ? { delivery: params.delivery } : {}),
        ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      };

      return { cancelled: false as const, client, existing, enqueueOptions, maxCostUsd };
    };

    // Serialize pre-flight + non-blocking enqueue per session so concurrent
    // calls never interleave switchModel/switchAgent. Keep blocking waits
    // outside the lock (and let delivery="steer" bypass a waiting turn) so
    // steering an active turn never deadlocks behind a 5-minute wait.
    const runTurn = async (): Promise<PromptSessionResult> => {
      const prepared = await this.promptQueue.enqueue(sessionID, async () => {
        const pre = await executePreFlight();
        if (pre.cancelled) return pre;
        if (!wait) {
          await pre.client.session.prompt(buildSessionPromptInput(pre.enqueueOptions));
          await this.upsertLiveEntry({
            session_id: sessionID,
            title: this.liveTitles.get(sessionID) ?? "(untitled)",
            status: "running",
            phase: "planning",
            latest_milestone: "Prompt enqueued",
            updated_at: new Date().toISOString(),
          });
          const modelStr = formatModelRef(parsedModel ?? pre.existing.model);
          const watchHint = this.buildWatchCommandHint(sessionID);
          const costHint =
            pre.maxCostUsd !== undefined
              ? " max_cost_usd is only enforced while waiting (wait: true)."
              : "";
          const baseNote =
            watchHint.length > 0
              ? `Prompt enqueued asynchronously (wait=false).${watchHint} (or call opencode_session_status / opencode_abort).${costHint}`
              : `Prompt enqueued asynchronously (wait=false). Call opencode_session_status to check progress or opencode_abort to cancel.${costHint}`;
          const note =
            modelOverrideWarning !== undefined ? `${baseNote} ${modelOverrideWarning}` : baseNote;
          return {
            cancelled: false as const,
            asyncResult: {
              session_id: sessionID,
              status: "running" as const,
              ...(modelStr !== undefined ? { model: modelStr } : {}),
              ...((params.agent ?? pre.existing.agent)
                ? { agent: params.agent ?? pre.existing.agent }
                : {}),
              note,
            },
          };
        }
        return pre;
      });

      if (prepared.cancelled) {
        return {
          session_id: sessionID,
          status: "cancelled",
          note: "Request cancelled before prompt was sent.",
        };
      }
      if ("asyncResult" in prepared) {
        return prepared.asyncResult;
      }

      const result = await enqueueAndWaitForPrompt(
        prepared.client,
        prepared.enqueueOptions,
        this.getWaiterDeps(),
      );
      if (modelOverrideWarning === undefined) {
        return result;
      }
      const mergedNote = [result.note, modelOverrideWarning].filter(Boolean).join(" ");
      return {
        ...result,
        note: mergedNote,
      };
    };

    return runTurn();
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
        let effectiveMode = this.sessionModes.get(sessionID);
        if (effectiveMode === undefined) {
          // After a server restart the in-memory mode map is empty; recover the
          // persisted readonly ruleset instead of falling back to the server mode.
          const snapshot = await client.session.get({ sessionID }).catch(() => undefined);
          effectiveMode = inferSessionPermissionMode(
            snapshot?.permissions,
            this.config.permissionMode,
          );
          this.sessionModes.set(sessionID, effectiveMode);
        }

        const maxCostUsd =
          params.max_cost_usd !== undefined &&
          Number.isFinite(params.max_cost_usd) &&
          params.max_cost_usd > 0
            ? params.max_cost_usd
            : undefined;

        await waitUntilSessionSettles(
          client,
          sessionID,
          waitMs,
          effectiveMode,
          hooks,
          this.getWaiterDeps(),
          maxCostUsd,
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

      // `wait_ms: 0` is intentionally non-mutating: the interactive UI polls
      // this snapshot every 2.5s and needs to see `pending_permissions` so a
      // human can Approve once / Reject. Only the headless wait path above
      // resolves permissions automatically.

      const activeBackgroundJobs = await listActiveBackgroundJobs(
        client,
        sessionID,
        this.getActiveSecrets(),
        activeMap,
        true,
      );
      // Fase 10 extras: every helper degrades to an empty result when the
      // daemon (or a test double) does not expose the optional endpoint, so
      // older daemons keep returning a byte-identical snapshot.
      const [pendingInboxAndForms, descendantPermissions, todos, vcs] = await Promise.all([
        listPendingInboxAndForms(client, sessionID, this.getActiveSecrets()),
        collectDescendantPermissions(client, sessionID, this.getActiveSecrets()),
        getSessionTodos(client, sessionID, this.getActiveSecrets()),
        getVcsSnapshot(client, sessionInfo.location.directory, this.getActiveSecrets()),
      ]);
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
      const projection = this.sseHub?.getProjection(sessionID);
      const reportedCostUsd =
        typeof sessionInfo.cost === "number" &&
        Number.isFinite(sessionInfo.cost) &&
        sessionInfo.cost > 0
          ? sessionInfo.cost
          : undefined;
      const costUsd =
        reportedCostUsd ??
        (projection?.costUsd !== undefined && Number.isFinite(projection.costUsd)
          ? Math.max(0, projection.costUsd)
          : undefined);
      const archived = sessionInfo.time.archived !== undefined ? true : undefined;
      let status = deriveSessionState(sessionInfo, isActive, activeBackgroundJobs.length > 0);
      if (
        status === "idle" &&
        projection?.status === "running" &&
        projection.lastEventType === "session.execution.started"
      ) {
        // The daemon snapshot can lag the SSE stream by one poll. Trust a
        // fresh execution-started projection without overriding terminal states.
        status = "running";
      }
      const liveSnapshot = await this.readLiveSnapshot();
      const liveEntry = liveSnapshot?.sessions[sessionInfo.id];
      if (status !== "running" && liveEntry?.status === "running") {
        await this.reconcileLiveEntry(liveEntry, status);
      }
      const attachLive = status === "running" ? liveEntry : undefined;

      const activeSecrets = this.getActiveSecrets();
      return {
        session_id: sessionInfo.id,
        title: redactSecrets(sessionInfo.title?.trim() || "(untitled)", activeSecrets),
        cwd: redactSecrets(sessionInfo.location.directory, activeSecrets),
        status,
        ...(attachLive !== undefined
          ? {
              live_phase: attachLive.phase,
              latest_milestone: attachLive.latest_milestone,
            }
          : {}),
        ...(modelStr !== undefined ? { model: modelStr } : {}),
        ...(sessionInfo.agent !== undefined ? { agent: sessionInfo.agent } : {}),
        ...(costUsd !== undefined ? { cost_usd: costUsd } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
        ...(archived !== undefined ? { archived } : {}),
        updated_at: toIsoTimestamp(sessionInfo.time.updated),
        pending_permissions: pendingPermissions.map((p) => ({
          id: p.id,
          action: redactSecrets(p.action, activeSecrets),
          resources: p.resources.map((resource) => redactSecrets(resource, activeSecrets)),
        })),
        ...(activeBackgroundJobs.length > 0
          ? { active_background_jobs: activeBackgroundJobs }
          : {}),
        ...(pendingInboxAndForms.inboxCount > 0
          ? { queued_inbox_count: pendingInboxAndForms.inboxCount }
          : {}),
        ...(pendingInboxAndForms.formsCount > 0
          ? { pending_forms_count: pendingInboxAndForms.formsCount }
          : {}),
        ...(descendantPermissions.length > 0
          ? {
              descendant_permissions: descendantPermissions.map(
                (permission): DescendantPermissionSummary => ({
                  id: permission.id,
                  session_id: permission.session_id,
                  action: permission.action,
                  resources: [...permission.resources],
                }),
              ),
            }
          : {}),
        ...(todos.length > 0 ? { todos } : {}),
        ...(vcs !== undefined ? { vcs } : {}),
        recent_messages: recentMessages,
        ...(diffSummary !== undefined ? { diff: diffSummary } : {}),
      };
    });
  }

  async forkSession(params: ForkSessionParams): Promise<ForkSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);

    return this.withClient(
      async (client) => {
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
      },
      { retryOnConnectionError: false },
    );
  }

  async abortSession(params: AbortSessionParams): Promise<AbortSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const result = await this.withClient((client) =>
      cascadeAbortSession(client, sessionID, this.abortSettleMs),
    );
    const nowIso = new Date().toISOString();
    await this.upsertLiveEntry({
      session_id: sessionID,
      title: this.liveTitles.get(sessionID) ?? "(untitled)",
      status: "interrupted",
      phase: "interrupted",
      latest_milestone: "Aborted",
      updated_at: nowIso,
      completed_at: nowIso,
    });
    return result;
  }

  async summarizeSession(params: SummarizeSessionParams): Promise<SummarizeSessionResult> {
    assertValidSessionId(params.session_id);
    const requestedModel =
      params.model !== undefined && params.model.trim().length > 0
        ? params.model.trim()
        : undefined;
    if (requestedModel !== undefined) {
      const parsed = parseModelSpec(requestedModel);
      assertModelAllowed(formatModelRef(parsed) ?? requestedModel, this.config);
    }
    return this.withClient(
      (client) =>
        generateSessionSummary(
          client,
          params,
          {
            config: this.config,
            logger: this.logger,
            getSecrets: () => this.getActiveSecrets(),
          },
          requestedModel !== undefined ? { model: requestedModel } : {},
        ),
      { retryOnConnectionError: false },
    );
  }

  async replyPermission(params: ReplyPermissionParams): Promise<ReplyPermissionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const requestID = params.request_id.trim();
    if (requestID.length === 0) {
      throw new Error("request_id must be non-empty.");
    }
    const effectiveMode = this.sessionModes.get(sessionID) ?? this.config.permissionMode;
    if (params.decision === "once" && effectiveMode === "readonly") {
      throw new Error("Approving permission requests is blocked in readonly permission mode.");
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
    await this.withClient((client) => client.session.update({ sessionID, title }), {
      retryOnConnectionError: false,
    });
    this.liveTitles.set(sessionID, title);
    return { session_id: sessionID, title };
  }

  async setSessionArchived(params: {
    readonly session_id: string;
    readonly archived: boolean;
  }): Promise<{ readonly session_id: string; readonly archived: boolean }> {
    const sessionID = assertValidSessionId(params.session_id);
    await this.withClient(
      (client) => client.session.update({ sessionID, archived: params.archived }),
      { retryOnConnectionError: false },
    );
    return { session_id: sessionID, archived: params.archived };
  }

  async deleteSession(params: {
    readonly session_id: string;
  }): Promise<{ readonly session_id: string; readonly deleted: boolean }> {
    const sessionID = assertValidSessionId(params.session_id);
    await this.withClient((client) => client.session.remove({ sessionID }), {
      retryOnConnectionError: false,
    });
    this.sessionModes.delete(sessionID);
    this.liveTitles.delete(sessionID);
    await this.liveStatus?.remove(sessionID).catch(() => undefined);
    return { session_id: sessionID, deleted: true };
  }

  async reconnectDaemon(): Promise<{
    readonly connected: boolean;
    readonly version?: string;
    readonly source?: string;
  }> {
    this.close();
    await this.ensureClient(true);
    const endpoint = this.discovery.endpoint;
    return {
      connected: true,
      ...(endpoint?.version !== undefined ? { version: endpoint.version } : {}),
      ...(endpoint?.source !== undefined ? { source: endpoint.source } : {}),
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
    const revertFiles = params.files ?? true;
    const effectiveMode = this.sessionModes.get(sessionID) ?? this.config.permissionMode;
    if (revertFiles && effectiveMode === "readonly") {
      throw new Error("Reverting workspace files is blocked in readonly permission mode.");
    }
    return this.withClient(
      async (client) => {
        const staged = await client.session.revert.stage({
          sessionID,
          messageID,
          files: revertFiles,
        });
        await client.session.revert.commit({ sessionID });
        return {
          session_id: sessionID,
          message_id: messageID,
          reverted_files: staged.files?.length ?? 0,
        };
      },
      { retryOnConnectionError: false },
    );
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

  async exportSession(params: {
    readonly session_id: string;
    readonly save_to_file?: boolean;
  }): Promise<ExportSessionResult> {
    const sessionID = assertValidSessionId(params.session_id);
    return this.withClient((client) =>
      exportSessionMarkdown(client, sessionID, this.getActiveSecrets(), params.save_to_file, {
        allowedRoots: this.config.allowedRoots,
        permissionMode: this.config.permissionMode,
      }),
    );
  }

  async getSessionTimeline(params: SessionTimelineParams): Promise<SessionTimelineResult> {
    const sessionID = assertValidSessionId(params.session_id);
    const limit = Math.min(Math.max(1, params.limit ?? 40), 100);
    const cursor =
      params.cursor !== undefined && params.cursor.trim().length > 0
        ? params.cursor.trim()
        : undefined;
    return this.withClient((client) =>
      fetchSessionTimeline(
        client,
        {
          sessionID,
          limit,
          ...(cursor !== undefined ? { cursor } : {}),
        },
        this.getActiveSecrets(),
      ),
    );
  }

  async listWorktrees(params: { readonly cwd: string }): Promise<readonly WorktreeSummary[]> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient((client) => listWorktreesForCwd(client, cwd, this.getActiveSecrets()));
  }

  async createWorktree(params: {
    readonly cwd: string;
    readonly name?: string;
    readonly branch?: string;
    readonly start_command?: string;
  }): Promise<CreateWorktreeResult> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient(
      (client) =>
        createWorktreeForCwd(
          client,
          {
            cwd,
            allowedRoots: this.config.allowedRoots,
            permissionMode: this.config.permissionMode,
            ...(params.name !== undefined ? { name: params.name } : {}),
            ...(params.branch !== undefined ? { branch: params.branch } : {}),
            ...(params.start_command !== undefined ? { startCommand: params.start_command } : {}),
          },
          this.getActiveSecrets(),
        ),
      { retryOnConnectionError: false },
    );
  }

  async removeWorktree(params: {
    readonly cwd: string;
    readonly directory: string;
    readonly force?: boolean;
  }): Promise<{ readonly directory: string; readonly removed: true }> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient(
      (client) =>
        removeWorktreeForCwd(
          client,
          {
            cwd,
            directory: params.directory,
            allowedRoots: this.config.allowedRoots,
            permissionMode: this.config.permissionMode,
            ...(params.force !== undefined ? { force: params.force } : {}),
          },
          this.getActiveSecrets(),
        ),
      { retryOnConnectionError: false },
    );
  }

  async moveSession(params: {
    readonly session_id: string;
    readonly directory: string;
  }): Promise<{ readonly session_id: string; readonly directory: string }> {
    const sessionID = assertValidSessionId(params.session_id);
    const directory = await resolveAndValidateCwd(params.directory, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient(
      (client) => moveSessionToDirectory(client, { sessionID, directory }, this.getActiveSecrets()),
      { retryOnConnectionError: false },
    );
  }

  async importSession(params: {
    readonly data: SessionTransferPayload;
    readonly cwd?: string;
  }): Promise<ImportedSessionTransfer> {
    const cwd =
      params.cwd !== undefined && params.cwd.trim().length > 0
        ? await resolveAndValidateCwd(params.cwd, { allowedRoots: this.config.allowedRoots })
        : undefined;
    const imported = await this.withClient(
      (client) =>
        importSessionTransfer(
          client,
          {
            data: params.data,
            allowedRoots: this.config.allowedRoots,
            permissionMode: this.config.permissionMode,
            ...(cwd !== undefined ? { cwd } : {}),
          },
          this.getActiveSecrets(),
        ),
      { retryOnConnectionError: false },
    );
    this.sessionModes.set(imported.session_id, this.config.permissionMode);
    return imported;
  }

  async listWorkspaceCommands(params: {
    readonly cwd: string;
  }): Promise<readonly WorkspaceCommand[]> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient((client) => listCommandsInCwd(client, cwd, this.getActiveSecrets()));
  }

  async listWorkspaceSkills(params: { readonly cwd: string }): Promise<readonly WorkspaceSkill[]> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient((client) => listSkillsInCwd(client, cwd, this.getActiveSecrets()));
  }

  async findWorkspaceFiles(params: {
    readonly cwd: string;
    readonly query: string;
    readonly limit?: number;
  }): Promise<readonly WorkspaceFileMatch[]> {
    const cwd = await resolveAndValidateCwd(params.cwd, {
      allowedRoots: this.config.allowedRoots,
    });
    return this.withClient((client) =>
      findWorkspaceFilesInCwd(
        client,
        {
          cwd,
          query: params.query,
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        },
        this.getActiveSecrets(),
      ),
    );
  }

  async runSessionCommand(params: {
    readonly session_id: string;
    readonly command: string;
    readonly arguments?: string | readonly string[];
  }): Promise<SessionCommandRunResult> {
    const sessionID = assertValidSessionId(params.session_id);
    return this.promptQueue.enqueue(sessionID, () =>
      this.withClient(
        (client) =>
          runCommandInSession(
            client,
            {
              sessionID,
              command: params.command,
              ...(params.arguments !== undefined ? { arguments: params.arguments } : {}),
            },
            this.getActiveSecrets(),
          ),
        { retryOnConnectionError: false },
      ),
    );
  }

  async markSessionViewed(params: {
    readonly session_id: string;
  }): Promise<{ readonly session_id: string; readonly viewed: boolean }> {
    const sessionID = assertValidSessionId(params.session_id);
    const viewed = await this.withClient((client) => markViewedInDaemon(client, sessionID));
    return { session_id: sessionID, viewed };
  }
}
