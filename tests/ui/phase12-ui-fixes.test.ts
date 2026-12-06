// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../ui/api/client";
import {
  handleCreateSession,
  handleDeleteSession,
  handleRevertSession,
  hasSessionDetailChanged,
  runSessionSlashCommand,
} from "../../ui/api/sessions";
import { loadTimeline } from "../../ui/api/timeline";
import { openDiffReviewDrawer } from "../../ui/components/diff-drawer";
import { openQuotaCockpit } from "../../ui/components/quota-cockpit";
import { setPromptDraft, setRenderFn, state } from "../../ui/state";
import type { SessionStatusData } from "../../ui/types";
import { renderSessionDetail } from "../../ui/views/chat";

function makeDetail(overrides: Partial<SessionStatusData> = {}): SessionStatusData {
  return {
    session_id: "ses_ui12a",
    title: "UI Phase 12",
    cwd: "/workspace/repo",
    status: "idle",
    updated_at: "2026-12-06T10:00:00.000Z",
    pending_permissions: [],
    recent_messages: [],
    ...overrides,
  };
}

describe("Phase 12 UI regression tests (U1, U2, H1, H4, H5, H6)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
    state.route = "list";
    state.selectedSessionId = null;
    state.sessionDetail = null;
    state.timeline = null;
    state.sessions = [];
    state.error = null;
    state.notice = null;
    state.loading = false;
    state.newTitle = "";
    state.newPrompt = "";
    state.newCwd = "/workspace/repo";
    state.newWorkspaceMode = "custom";
    setRenderFn(() => undefined);
  });

  it("clears the composer textarea immediately when submitting a normal prompt (U1)", () => {
    vi.spyOn(app, "callServerTool").mockResolvedValue({
      content: [],
      structuredContent: { session_id: "ses_ui12a", status: "running" },
    });

    state.route = "chat";
    state.selectedSessionId = "ses_ui12a";
    state.sessionDetail = makeDetail();
    state.timeline = {
      session_id: "ses_ui12a",
      items: [],
      has_more: false,
      loading_older: false,
    };
    setPromptDraft("ses_ui12a", "Fix the composer clear bug");

    const host = document.createElement("div");
    document.body.append(host);
    renderSessionDetail(host);

    const textarea = host.querySelector<HTMLTextAreaElement>(".composer-textarea");
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe("Fix the composer clear bug");

    textarea?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(textarea?.value).toBe("");
  });

  it("navigates into chat when creating an empty session (U2)", async () => {
    const callSpy = vi.spyOn(app, "callServerTool").mockImplementation(({ name }) => {
      if (name === "opencode_create_session") {
        return Promise.resolve({ content: [], structuredContent: { session_id: "ses_empty12" } });
      }
      if (name === "opencode_list_sessions") {
        return Promise.resolve({
          content: [],
          structuredContent: { sessions: [], active_count: 0 },
        });
      }
      if (name === "opencode_session_status") {
        return Promise.resolve({
          content: [],
          structuredContent: makeDetail({ session_id: "ses_empty12" }),
        });
      }
      return Promise.resolve({ content: [], structuredContent: { items: [], has_more: false } });
    });

    state.route = "new";
    await handleCreateSession(false);

    expect(state.route).toBe("chat");
    expect(state.selectedSessionId).toBe("ses_empty12");
    expect(callSpy).toHaveBeenCalledWith(
      expect.objectContaining({ name: "opencode_session_status" }),
    );
  });

  it("keeps the currently open chat alive when deleting a different session from the rail (H1)", async () => {
    vi.spyOn(app, "callServerTool").mockImplementation(({ name }) => {
      if (name === "opencode_manage_session") {
        return Promise.resolve({
          content: [],
          structuredContent: { action: "delete", deleted: true },
        });
      }
      return Promise.resolve({ content: [], structuredContent: { sessions: [], active_count: 0 } });
    });

    state.route = "chat";
    state.selectedSessionId = "ses_activeA";
    state.sessionDetail = makeDetail({ session_id: "ses_activeA" });

    await handleDeleteSession("ses_otherB");

    expect(state.route).toBe("chat");
    expect(state.selectedSessionId).toBe("ses_activeA");
    expect(state.sessionDetail?.session_id).toBe("ses_activeA");
  });

  it("detects live permission/job/phase/todo updates even when updated_at is unchanged (H4)", () => {
    const prev = makeDetail();
    const withPerm = makeDetail({
      pending_permissions: [{ id: "perm_1", action: "bash", resources: ["npm test"] }],
    });
    const withMilestone = makeDetail({ live_phase: "testing", latest_milestone: "Running vitest" });
    const withTodo = makeDetail({ todos: [{ content: "Write tests", status: "in_progress" }] });

    expect(hasSessionDetailChanged(prev, prev)).toBe(false);
    expect(hasSessionDetailChanged(prev, withPerm)).toBe(true);
    expect(hasSessionDetailChanged(prev, withMilestone)).toBe(true);
    expect(hasSessionDetailChanged(prev, withTodo)).toBe(true);
  });

  it("resets loading_older and re-renders when loadTimeline(older: true) fails (H5)", async () => {
    vi.spyOn(app, "callServerTool").mockRejectedValue(new Error("network down"));
    const renderSpy = vi.fn();
    setRenderFn(renderSpy);

    state.selectedSessionId = "ses_ui12a";
    state.timeline = {
      session_id: "ses_ui12a",
      items: [],
      has_more: true,
      next_cursor: "cur_1",
      loading_older: false,
    };

    await loadTimeline("ses_ui12a", { older: true });

    expect(state.timeline.loading_older).toBe(false);
    expect(renderSpy).toHaveBeenCalledTimes(2);
  });

  it("reports failure accurately in Diff Drawer revert and Quota Cockpit compact (H6)", async () => {
    vi.spyOn(app, "callServerTool").mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "daemon rejected action" }],
    });

    const revertOk = await handleRevertSession("ses_ui12a", "msg_1");
    expect(revertOk).toBe(false);

    const compactOk = await runSessionSlashCommand("ses_ui12a", "compact");
    expect(compactOk).toBe(false);

    const closeDrawer = openDiffReviewDrawer({
      sessionId: "ses_ui12a",
      diff: {
        files_changed: 1,
        total_additions: 1,
        total_deletions: 0,
        files: [{ file: "src/a.ts", status: "modified", additions: 1, deletions: 0 }],
        truncated: false,
      },
      onRevert: () => Promise.resolve(false),
    });
    const previewBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Preview revert"),
    );
    previewBtn?.click();
    const confirmBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Confirm revert"),
    );
    confirmBtn?.click();
    await new Promise((r) => setTimeout(r, 10));
    // Drawer stays open on failure instead of falsely closing with success.
    expect(document.querySelector(".sheet-backdrop")).not.toBeNull();
    closeDrawer();

    const closeCockpit = openQuotaCockpit({
      detail: makeDetail({
        tokens: {
          input: 1000,
          output: 200,
          reasoning: 0,
          cache_read: 0,
          cache_write: 0,
          total: 1200,
        },
      }),
      onCompact: () => Promise.resolve(false),
    });
    const compactBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Compact context"),
    );
    compactBtn?.click();
    await new Promise((r) => setTimeout(r, 10));
    const statusText = document.querySelector('[role="status"]')?.textContent ?? "";
    expect(statusText).toContain("Compact failed");
    closeCockpit();
  });
});
