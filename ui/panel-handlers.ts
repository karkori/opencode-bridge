import { applySessionsPayload, extractError, isSessionsPayload, setSyncing, state } from "./state";

export interface ToolResultLike {
  readonly isError?: boolean | undefined;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: unknown;
}

/** Lightweight busy indicator; never destroys the composer/search DOM or focus. */
export function handleToolInput(): void {
  state.loading = true;
  setSyncing(true);
}

/**
 * Apply only payloads that actually look like a sessions page. Other MCP tool
 * results (models, status, timeline, ...) must not wipe the sessions list.
 */
export function handleToolResult(result: ToolResultLike): void {
  state.loading = false;
  setSyncing(false);

  const err = extractError(result);
  if (err) {
    state.error = err;
    return;
  }

  const payload = result.structuredContent;
  if (isSessionsPayload(payload)) {
    applySessionsPayload(payload);
  }
}
