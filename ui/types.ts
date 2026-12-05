export interface CompactTokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
  total: number;
}

export interface SessionSummary {
  session_id: string;
  title: string;
  status: "running" | "idle" | "failed" | "interrupted";
  cwd: string;
  model?: string;
  agent?: string;
  cost_usd?: number;
  tokens?: CompactTokenUsage;
  archived?: boolean;
  live_phase?: string;
  latest_milestone?: string;
  updated_at: string;
  created_at: string;
}

export interface CompactMessage {
  id: string;
  role: "user" | "assistant" | "shell" | "compaction";
  text: string;
  truncated: boolean;
  model?: string;
  agent?: string;
  error?: string;
  tools_used?: string[];
  created_at: string;
}

export interface CompactDiffFile {
  file: string;
  status: "added" | "deleted" | "modified";
  additions: number;
  deletions: number;
  patch?: string;
  truncated?: boolean;
}

export interface CompactDiffSummary {
  files_changed: number;
  total_additions: number;
  total_deletions: number;
  truncated: boolean;
  files: CompactDiffFile[];
}

export interface ActiveBackgroundJob {
  id: string;
  kind: string;
  status: string;
  label: string;
  child_session_id?: string;
  elapsed_seconds?: number;
  current_activity?: string;
}

export interface SessionStatusData {
  session_id: string;
  title: string;
  cwd: string;
  status: "running" | "idle" | "failed" | "interrupted";
  model?: string;
  agent?: string;
  cost_usd?: number;
  tokens?: CompactTokenUsage;
  archived?: boolean;
  live_phase?: string;
  latest_milestone?: string;
  updated_at: string;
  pending_permissions: Array<{ id: string; action: string; resources: string[] }>;
  active_background_jobs?: ActiveBackgroundJob[];
  recent_messages: CompactMessage[];
  diff?: CompactDiffSummary;
}

export interface PromptPreset {
  id: string;
  label: string;
  prompt: string;
  permission_mode?: "safe" | "readonly";
}

export interface BridgeDefaults {
  default_model?: string;
  default_agent?: string;
  default_permission_mode?: "safe" | "readonly";
  prompt_presets?: PromptPreset[];
  updated_at?: string;
}

export interface ModelItem {
  model: string;
  provider: string;
  name: string;
  status: string;
  variants: string[];
  context_limit: number;
  output_limit: number;
}

export interface AgentItem {
  id: string;
  name: string;
  mode: string;
  description?: string;
}

export interface CompactUsageMeter {
  percent: number;
  limited: boolean;
  resets_at: string;
}

export interface CompactUsageLimits {
  workspace_name?: string;
  usage_url?: string;
  go?: {
    rolling: CompactUsageMeter;
    weekly: CompactUsageMeter;
    monthly: CompactUsageMeter;
  };
}

export interface CompactUsageStats {
  sessions: number;
  subagents: number;
  prompts: number;
  cost_usd: number;
  total_tokens: number;
  active_days: number;
  streak_days: number;
}

export interface ModelsData {
  cwd: string;
  default_model?: string;
  bridge_defaults?: BridgeDefaults;
  providers: Array<{ id: string; name: string; activation: string }>;
  models: ModelItem[];
  filtered_out_count: number;
  agents?: AgentItem[];
  usage_limits?: CompactUsageLimits;
  usage_stats?: CompactUsageStats;
}

export interface SessionsData {
  active_count: number;
  next_cursor?: string;
  workspaces?: string[];
  server_version?: string;
  sessions: SessionSummary[];
}

export interface ModelSelection {
  provider: string;
  model: string;
  variant: string;
  agent: string;
}

export type Route = "list" | "chat" | "new" | "settings";
export type StatusFilter = "all" | "running" | "idle" | "failed";

export interface TimelineTool {
  id: string;
  name: string;
  status: "streaming" | "running" | "completed" | "error";
  summary?: string;
  output_preview?: string;
  output_truncated?: boolean;
  error?: string;
  duration_ms?: number;
}

export interface TimelineReasoning {
  text: string;
  truncated: boolean;
  duration_ms?: number;
}

export interface TimelineTokens {
  input: number;
  output: number;
  reasoning: number;
  total: number;
}

export type TimelineItem =
  | {
      kind: "user";
      id: string;
      created_at: string;
      text: string;
      truncated: boolean;
    }
  | {
      kind: "assistant";
      id: string;
      created_at: string;
      completed_at?: string;
      in_progress: boolean;
      model?: string;
      agent?: string;
      finish?: string;
      error?: string;
      cost_usd?: number;
      tokens?: TimelineTokens;
      reasoning: TimelineReasoning[];
      tools: TimelineTool[];
      text: string;
      text_truncated: boolean;
    }
  | {
      kind: "shell";
      id: string;
      created_at: string;
      command: string;
      status: "running" | "exited" | "timeout" | "killed";
      exit?: number;
      output_preview?: string;
      output_truncated?: boolean;
    }
  | {
      kind: "compaction";
      id: string;
      created_at: string;
      status: "running" | "completed" | "failed";
      summary?: string;
    };

export interface TimelineState {
  session_id: string;
  items: TimelineItem[];
  next_cursor?: string;
  has_more: boolean;
  loading_older: boolean;
}

export interface OptimisticPrompt {
  clientId: string;
  session_id: string;
  text: string;
  created_at_ms: number;
  status: "queued" | "sending" | "failed";
}

export interface ExportedTranscript {
  session_id: string;
  title: string;
  message_count: number;
  markdown: string;
}

export interface UiState {
  route: Route;
  loading: boolean;
  syncing: boolean;
  error: string | null;
  notice: string | null;
  sessions: SessionSummary[];
  knownWorkspaces: string[];
  activeCount: number;
  daemonConnected: boolean;
  serverVersion: string | null;
  nextCursor: string | null;
  showArchived: boolean;
  loadingMore: boolean;
  renamingSessionId: string | null;
  renameDraft: string;
  handoffFocusOpen: boolean;
  presetLabelDraft: string;
  presetPromptDraft: string;
  searchQuery: string;
  workspaceFilter: string;
  statusFilter: StatusFilter;
  groupByWorkspace: boolean;
  selectedSessionId: string | null;
  sessionDetail: SessionStatusData | null;
  timeline: TimelineState | null;
  optimisticPrompts: Record<string, OptimisticPrompt[]>;
  exportedTranscript: ExportedTranscript | null;
  promptDrafts: Record<string, string>;
  handoffFocusDrafts: Record<string, string>;
  confirmRevertMessageIds: Record<string, string | null>;
  openDiffFilesBySession: Record<string, Set<string>>;
  sendingPrompts: Record<string, boolean>;
  abortInFlight: Record<string, boolean>;
  permissionRepliesInFlight: Record<string, boolean>;
  promptSel: ModelSelection;
  modelsData: ModelsData | null;
  bridgeDefaults: BridgeDefaults;
  defaultsDraft: ModelSelection & { permissionMode: "safe" | "readonly" };
  savingDefaults: boolean;
  providerFilter: string;
  modelSearch: string;
  collapsedWorkspaces: Set<string>;
  newWorkspaceMode: "recent" | "custom";
  newCwd: string;
  newTitle: string;
  newPrompt: string;
  newSel: ModelSelection;
  newPermissionMode: "safe" | "readonly";
  newSelFromCard: boolean;
  importingContext: boolean;
  canMessageHost: boolean;
  canUpdateContext: boolean;
}
