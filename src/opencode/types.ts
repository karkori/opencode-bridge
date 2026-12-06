import type { OpenCodeClient } from "@opencode/client";
import type { PermissionMode } from "../config.js";
import type { LiveStatusStore } from "../live-status.js";
import type { ImportedSessionTransfer, SessionTransferPayload } from "./export.js";
import type {
  SessionCommandRunResult,
  WorkspaceCommand,
  WorkspaceFileMatch,
  WorkspaceSkill,
} from "./workspace-extras.js";
import type { CreateWorktreeResult, WorktreeSummary } from "./worktrees.js";
import type {
  ActiveBackgroundJob,
  CompactDiffSummary,
  CompactMessage,
  CompactSessionSummary,
  CompactTokenUsage,
  DeniedPermissionRecord,
  SessionRunState,
} from "../formatters.js";
import type { BridgeDefaults, UpdateBridgeDefaultsInput } from "../preferences.js";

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

export interface CompactUsageMeter {
  readonly percent: number;
  readonly limited: boolean;
  readonly resets_at: string;
}

export interface CompactUsageLimits {
  readonly workspace_name?: string;
  readonly usage_url?: string;
  readonly go?: {
    readonly rolling: CompactUsageMeter;
    readonly weekly: CompactUsageMeter;
    readonly monthly: CompactUsageMeter;
  };
}

export interface CompactUsageStats {
  readonly sessions: number;
  readonly subagents: number;
  readonly prompts: number;
  readonly cost_usd: number;
  readonly total_tokens: number;
  readonly active_days: number;
  readonly streak_days: number;
}

export interface ListModelsResult {
  readonly cwd: string;
  readonly default_model?: string;
  readonly bridge_defaults?: BridgeDefaults;
  readonly providers: readonly CompactProviderInfo[];
  readonly models: readonly CompactModelInfo[];
  readonly filtered_out_count: number;
  readonly agents?: readonly CompactAgentInfo[];
  readonly usage_limits?: CompactUsageLimits;
  readonly usage_stats?: CompactUsageStats;
}

export interface ListSessionsParams {
  readonly cwd?: string;
  readonly search?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly include_archived?: boolean;
}

export interface ListSessionsResult {
  readonly sessions: readonly CompactSessionSummary[];
  readonly active_count: number;
  readonly next_cursor?: string;
  readonly workspaces?: readonly string[];
  readonly server_version?: string;
}

/** Optional Git worktree requested for a brand-new session. */
export interface WorktreeRequest {
  readonly name?: string;
  readonly branch?: string;
  /** Best-effort command launched inside the fresh worktree (`npm run dev`). */
  readonly start_command?: string;
}

export interface CreateSessionParams {
  readonly cwd: string;
  readonly title?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode?: "safe" | "readonly";
  /**
   * When truthy, create a Git worktree first and bind the session to it.
   * `true` uses daemon defaults; an object forwards `name`/`branch`.
   */
  readonly worktree?: boolean | WorktreeRequest;
}

export interface CreateSessionResult {
  readonly session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly model?: string;
  readonly agent?: string;
  readonly permission_mode: PermissionMode;
  /** Directory of the worktree the session was created in, when requested. */
  readonly worktree_directory?: string;
}

/** Structured prompt attachments forwarded to `session.prompt`. */
export interface PromptSessionAttachments {
  /** Local paths or `file:`/`http(s):` URIs. */
  readonly files?: readonly string[];
  readonly skills?: readonly string[];
  readonly agents?: readonly string[];
}

export interface PromptSessionParams {
  readonly session_id: string;
  readonly prompt: string;
  readonly model?: string;
  readonly agent?: string;
  readonly wait?: boolean;
  readonly timeout_ms?: number;
  readonly include_diff?: boolean;
  /** Optional client-supplied idempotency id forwarded as `SessionPromptInput.id`. */
  readonly request_id?: string;
  /** `steer` redirects a running turn; `queue` waits for it to finish. */
  readonly delivery?: "steer" | "queue";
  readonly attachments?: PromptSessionAttachments;
  /** Optional USD ceiling; the supervisor warns at 80% and aborts at 100%. */
  readonly max_cost_usd?: number;
}

export interface PromptProgressHooks {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: number, message: string) => Promise<void> | void;
}

export type PromptExecutionStatus =
  "completed" | "running" | "failed" | "interrupted" | "cancelled";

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
  readonly active_background_jobs?: readonly ActiveBackgroundJob[];
  readonly diff?: CompactDiffSummary;
  readonly note?: string;
  /** Set when `max_cost_usd` was reached and the session tree was aborted. */
  readonly cost_limit_exceeded?: boolean;
}

export interface SessionStatusParams {
  readonly session_id: string;
  readonly messages_limit?: number;
  readonly include_diff?: boolean;
  readonly wait_ms?: number;
  /** Optional USD ceiling enforced only while `wait_ms` is active. */
  readonly max_cost_usd?: number;
}

/** Compact agent TODO entry surfaced by `opencode_session_status`. */
export interface SessionTodoSummary {
  readonly id?: string;
  readonly content: string;
  readonly status: string;
  readonly priority?: string;
}

/** Compact workspace VCS summary surfaced by `opencode_session_status`. */
export interface SessionVcsSummary {
  readonly branch?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
  readonly behind?: number;
}

/** Pending permission owned by a child/grandchild subagent session. */
export interface DescendantPermissionSummary {
  readonly id: string;
  readonly session_id: string;
  readonly action: string;
  readonly resources: readonly string[];
}

export interface SessionStatusResult {
  readonly session_id: string;
  readonly title: string;
  readonly cwd: string;
  readonly status: SessionRunState;
  readonly model?: string;
  readonly agent?: string;
  readonly cost_usd?: number;
  readonly tokens?: CompactTokenUsage;
  readonly archived?: boolean;
  readonly live_phase?: string;
  readonly latest_milestone?: string;
  readonly updated_at: string;
  readonly pending_permissions: readonly {
    readonly id: string;
    readonly action: string;
    readonly resources: readonly string[];
  }[];
  readonly active_background_jobs?: readonly ActiveBackgroundJob[];
  /** Queued prompts not yet processed by the daemon (Fase 10). */
  readonly queued_inbox_count?: number;
  /** Interactive forms awaiting user input (Fase 10). */
  readonly pending_forms_count?: number;
  /** Pending permissions owned by child/grandchild subagent sessions. */
  readonly descendant_permissions?: readonly DescendantPermissionSummary[];
  /** Agent TODO list when the daemon exposes one. */
  readonly todos?: readonly SessionTodoSummary[];
  /** Workspace VCS snapshot (branch/dirty/ahead/behind). */
  readonly vcs?: SessionVcsSummary;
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
  readonly cancelled_jobs?: number;
  readonly interrupted_children?: readonly string[];
  /** Queued inbox items cancelled across the aborted session tree. */
  readonly cancelled_inbox_items?: number;
  /** Pending interactive forms cancelled across the aborted session tree. */
  readonly cancelled_forms?: number;
}

export interface SummarizeSessionParams {
  readonly session_id: string;
  readonly focus?: string;
  /** Optional explicit `provider/model[#variant]` for the fast handoff path. */
  readonly model?: string;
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

export interface ReplyPermissionParams {
  readonly session_id: string;
  readonly request_id: string;
  readonly decision: "once" | "reject";
  readonly message?: string;
}

export interface ReplyPermissionResult {
  readonly session_id: string;
  readonly request_id: string;
  readonly decision: "once" | "reject";
}

export interface RenameSessionResult {
  readonly session_id: string;
  readonly title: string;
}

export interface ArchiveSessionResult {
  readonly session_id: string;
  readonly archived: boolean;
}

export interface DeleteSessionResult {
  readonly session_id: string;
  readonly deleted: boolean;
}

export interface ReconnectDaemonResult {
  readonly connected: boolean;
  readonly version?: string;
  readonly source?: string;
}

export interface RevertSessionResult {
  readonly session_id: string;
  readonly message_id: string;
  readonly reverted_files: number;
}

export interface CancelJobResult {
  readonly session_id: string;
  readonly job_id: string;
  readonly cancelled: boolean;
}

export interface ExportSessionResult {
  readonly session_id: string;
  readonly title: string;
  readonly message_count: number;
  readonly markdown: string;
  readonly saved_path?: string;
}

export interface TimelineTool {
  readonly id: string;
  readonly name: string;
  readonly status: "streaming" | "running" | "completed" | "error";
  readonly summary?: string;
  readonly output_preview?: string;
  readonly output_truncated?: boolean;
  readonly error?: string;
  readonly duration_ms?: number;
}

export interface TimelineReasoning {
  readonly text: string;
  readonly truncated: boolean;
  readonly duration_ms?: number;
}

export interface TimelineTokens {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly total: number;
}

export type TimelineItem =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly created_at: string;
      readonly text: string;
      readonly truncated: boolean;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly created_at: string;
      readonly completed_at?: string;
      readonly in_progress: boolean;
      readonly model?: string;
      readonly agent?: string;
      readonly finish?: string;
      readonly error?: string;
      readonly cost_usd?: number;
      readonly tokens?: TimelineTokens;
      readonly reasoning: readonly TimelineReasoning[];
      readonly tools: readonly TimelineTool[];
      readonly text: string;
      readonly text_truncated: boolean;
    }
  | {
      readonly kind: "shell";
      readonly id: string;
      readonly created_at: string;
      readonly command: string;
      readonly status: "running" | "exited" | "timeout" | "killed";
      readonly exit?: number;
      readonly output_preview?: string;
      readonly output_truncated?: boolean;
    }
  | {
      readonly kind: "compaction";
      readonly id: string;
      readonly created_at: string;
      readonly status: "running" | "completed" | "failed";
      readonly summary?: string;
    };

export interface SessionTimelineParams {
  readonly session_id: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface SessionTimelineResult {
  readonly session_id: string;
  readonly items: readonly TimelineItem[];
  readonly next_cursor?: string;
  readonly has_more: boolean;
}

export interface BridgeBackend {
  listModels(params: ListModelsParams): Promise<ListModelsResult>;
  listSessions(params: ListSessionsParams): Promise<ListSessionsResult>;
  createSession(params: CreateSessionParams): Promise<CreateSessionResult>;
  promptSession(
    params: PromptSessionParams,
    hooks?: PromptProgressHooks,
  ): Promise<PromptSessionResult>;
  getSessionStatus(
    params: SessionStatusParams,
    hooks?: PromptProgressHooks,
  ): Promise<SessionStatusResult>;
  forkSession(params: ForkSessionParams): Promise<ForkSessionResult>;
  abortSession(params: AbortSessionParams): Promise<AbortSessionResult>;
  summarizeSession(params: SummarizeSessionParams): Promise<SummarizeSessionResult>;
  replyPermission(params: ReplyPermissionParams): Promise<ReplyPermissionResult>;
  renameSession(params: {
    readonly session_id: string;
    readonly title: string;
  }): Promise<RenameSessionResult>;
  setSessionArchived(params: {
    readonly session_id: string;
    readonly archived: boolean;
  }): Promise<ArchiveSessionResult>;
  deleteSession(params: { readonly session_id: string }): Promise<DeleteSessionResult>;
  reconnectDaemon(): Promise<ReconnectDaemonResult>;
  revertSession(params: {
    readonly session_id: string;
    readonly message_id: string;
    readonly files?: boolean;
  }): Promise<RevertSessionResult>;
  cancelJob(params: {
    readonly session_id: string;
    readonly job_id: string;
    readonly child_session_id?: string;
  }): Promise<CancelJobResult>;
  exportSession(params: {
    readonly session_id: string;
    readonly save_to_file?: boolean;
  }): Promise<ExportSessionResult>;
  getSessionTimeline(params: SessionTimelineParams): Promise<SessionTimelineResult>;
  // App-only capabilities consumed by `opencode_manage_session` / the UI panel.
  listWorktrees(params: { readonly cwd: string }): Promise<readonly WorktreeSummary[]>;
  createWorktree(params: {
    readonly cwd: string;
    readonly name?: string;
    readonly branch?: string;
    readonly start_command?: string;
  }): Promise<CreateWorktreeResult>;
  removeWorktree(params: {
    readonly cwd: string;
    readonly directory: string;
    readonly force?: boolean;
  }): Promise<{ readonly directory: string; readonly removed: true }>;
  moveSession(params: {
    readonly session_id: string;
    readonly directory: string;
  }): Promise<{ readonly session_id: string; readonly directory: string }>;
  importSession(params: {
    readonly data: SessionTransferPayload;
    readonly cwd?: string;
  }): Promise<ImportedSessionTransfer>;
  listWorkspaceCommands(params: { readonly cwd: string }): Promise<readonly WorkspaceCommand[]>;
  listWorkspaceSkills(params: { readonly cwd: string }): Promise<readonly WorkspaceSkill[]>;
  findWorkspaceFiles(params: {
    readonly cwd: string;
    readonly query: string;
    readonly limit?: number;
  }): Promise<readonly WorkspaceFileMatch[]>;
  runSessionCommand(params: {
    readonly session_id: string;
    readonly command: string;
    readonly arguments?: string | readonly string[];
  }): Promise<SessionCommandRunResult>;
  markSessionViewed(params: {
    readonly session_id: string;
  }): Promise<{ readonly session_id: string; readonly viewed: boolean }>;
  getBridgeDefaults(): Promise<BridgeDefaults>;
  updateBridgeDefaults(patch: UpdateBridgeDefaultsInput): Promise<BridgeDefaults>;
  getActiveSecrets(): readonly (string | undefined)[];
  close(): void;
}

export interface OpenCodeBridgeServiceOverrides {
  readonly client?: OpenCodeClient;
  readonly pollIntervalMs?: number;
  readonly bgHandoffGraceMs?: number;
  readonly abortSettleMs?: number;
  readonly modelListRetryDelayMs?: number;
  /** Optional passive `live-status.json` bridge for panel/tool progress fields. */
  readonly liveStatus?: LiveStatusStore;
  /** Optional local opt-in telemetry store for SSE fallback & timeout counters. */
  readonly telemetry?: {
    recordSseFallback(): Promise<void>;
    recordTimeout(): Promise<void>;
  };
}
