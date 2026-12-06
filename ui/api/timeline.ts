import {
  extractError,
  reconcileOptimisticPrompts,
  requestPatchSessionDetail,
  requestRender,
  state,
} from "../state";
import type { TimelineItem } from "../types";
import { app } from "./client";

interface TimelinePayload {
  session_id: string;
  items: TimelineItem[];
  next_cursor?: string;
  has_more: boolean;
}

let headRequestGeneration = 0;
let olderRequestGeneration = 0;

export async function loadTimeline(
  sessionId: string,
  opts: { readonly older?: boolean } = {},
): Promise<void> {
  const older = opts.older === true;
  const current = state.timeline?.session_id === sessionId ? state.timeline : null;
  if (older) {
    if (!current || !current.has_more || !current.next_cursor || current.loading_older) return;
    current.loading_older = true;
    requestRender();
  }

  const requestGeneration = older ? ++olderRequestGeneration : ++headRequestGeneration;
  const isCurrentRequest = (): boolean =>
    (older
      ? requestGeneration === olderRequestGeneration
      : requestGeneration === headRequestGeneration) && state.selectedSessionId === sessionId;

  try {
    const args: Record<string, unknown> = {
      session_id: sessionId,
      limit: 40,
    };
    if (older && current?.next_cursor) {
      args["cursor"] = current.next_cursor;
    }

    const res = await app.callServerTool({
      name: "opencode_session_timeline",
      arguments: args,
    });
    if (!isCurrentRequest()) {
      return;
    }

    const err = extractError(res);
    if (err || !res.structuredContent) {
      if (older && state.timeline?.session_id === sessionId) {
        state.timeline.loading_older = false;
        requestRender();
      }
      return;
    }

    const payload = res.structuredContent as unknown as TimelinePayload;
    reconcileOptimisticPrompts(sessionId, payload.items);
    const prev = state.timeline?.session_id === sessionId ? state.timeline : null;

    if (older && prev) {
      const existingIds = new Set(prev.items.map((item) => item.id));
      const olderItems = payload.items.filter((item) => !existingIds.has(item.id));
      state.timeline = {
        session_id: sessionId,
        items: [...olderItems, ...prev.items],
        ...(payload.next_cursor !== undefined ? { next_cursor: payload.next_cursor } : {}),
        has_more: payload.has_more,
        loading_older: false,
      };
      if (!requestPatchSessionDetail()) requestRender();
      return;
    }

    if (prev && prev.items.length > 0 && payload.items.length > 0) {
      const freshIds = new Set(payload.items.map((item) => item.id));
      const firstFreshIdx = prev.items.findIndex((item) => freshIds.has(item.id));
      const preservedOlder = firstFreshIdx > 0 ? prev.items.slice(0, firstFreshIdx) : [];
      state.timeline = {
        session_id: sessionId,
        items: [...preservedOlder, ...payload.items],
        ...(preservedOlder.length > 0
          ? prev.next_cursor !== undefined
            ? { next_cursor: prev.next_cursor }
            : {}
          : payload.next_cursor !== undefined
            ? { next_cursor: payload.next_cursor }
            : {}),
        has_more: preservedOlder.length > 0 ? prev.has_more : payload.has_more,
        loading_older: prev.loading_older,
      };
    } else {
      state.timeline = {
        session_id: sessionId,
        items: payload.items,
        ...(payload.next_cursor !== undefined ? { next_cursor: payload.next_cursor } : {}),
        has_more: payload.has_more,
        loading_older: false,
      };
    }
  } catch {
    if (isCurrentRequest() && state.timeline?.session_id === sessionId) {
      state.timeline.loading_older = false;
      requestRender();
    }
  }
}
