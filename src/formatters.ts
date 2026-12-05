/**
 * Public formatter surface.
 *
 * The implementation is intentionally split into focused modules under
 * `src/formatters/`; this file stays a thin, backwards-compatible barrel so every
 * existing import keeps working unchanged.
 */
export {
  type ActiveBackgroundJob,
  type CompactMessage,
  type CompactSessionSummary,
  type CompactTokenUsage,
  type DeniedPermissionRecord,
  type FormatCompactMessagesOptions,
  type SessionAttention,
  type SessionRunState,
  deriveSessionAttention,
  deriveSessionState,
  extractAssistantContent,
  formatCompactMessages,
  formatSessionSummary,
  formatTokenUsage,
  summarizeToolPart,
  toolInputPreview,
} from "./formatters/session-presenter.js";

export {
  type CompactDiffFile,
  type CompactDiffSummary,
  formatCompactDiff,
  renderDiffMarkdown,
} from "./formatters/diff-formatter.js";

export { toIsoTimestamp, truncateText } from "./formatters/truncation.js";
