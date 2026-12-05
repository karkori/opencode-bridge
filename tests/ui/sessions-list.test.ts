// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../../ui/types";

vi.mock("../../ui/api", () => ({
  app: { sendMessage: vi.fn() },
  handleDeleteSession: vi.fn(),
  handleForkSession: vi.fn(),
  handleSetSessionArchived: vi.fn(),
  loadMoreSessions: vi.fn(),
  loadModels: vi.fn().mockResolvedValue(undefined),
  maybeStartSessionsListPolling: vi.fn(),
  openSessionDetail: vi.fn(),
  refreshSessions: vi.fn().mockResolvedValue(undefined),
  startSessionPolling: vi.fn(),
  stopSessionPolling: vi.fn(),
  stopSessionsListPolling: vi.fn(),
}));

import { openSessionDetail } from "../../ui/api";
import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import { state } from "../../ui/state";
import {
  countActiveFilters,
  groupSessionsBySection,
  renderSessionCard,
  renderSessionsList,
} from "../../ui/views/sessions-list";

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    session_id: "ses_1",
    title: "Demo session",
    status: "idle",
    cwd: "/workspace/app",
    updated_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe("ui/views/sessions-list", () => {
  beforeEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
    state.statusFilter = "all";
    state.workspaceFilter = "";
    state.showArchived = false;
    state.groupByWorkspace = false;
    state.searchQuery = "";
    state.nextCursor = null;
    state.loading = false;
    state.sessions = [];
  });

  it("groups sessions into Needs attention, Running, Today, and Earlier sections", () => {
    const now = new Date("2026-12-04T15:00:00.000Z").getTime();
    const sections = groupSessionsBySection(
      [
        makeSession({ session_id: "s1", status: "failed" }),
        makeSession({ session_id: "s2", status: "running" }),
        makeSession({ session_id: "s3", status: "idle", updated_at: "2026-12-04T12:00:00.000Z" }),
        makeSession({ session_id: "s4", status: "idle", updated_at: "2026-12-02T12:00:00.000Z" }),
      ],
      now,
    );

    expect(sections.map((s) => s.label)).toEqual([
      "Needs attention",
      "Running",
      "Today",
      "Earlier",
    ]);
  });

  it("counts active filters and shows badge in Filters button", () => {
    expect(countActiveFilters()).toBe(0);
    state.statusFilter = "running";
    state.showArchived = true;
    expect(countActiveFilters()).toBe(2);

    const root = document.createElement("div");
    document.body.append(root);
    renderSessionsList(root);
    expect(root.textContent).toContain("Filters (2) ▾");
  });

  it("opens overflow menu without triggering session row click", () => {
    const s = makeSession({ session_id: "ses_row_1", title: "Row 1" });
    const card = renderSessionCard(s, true);
    document.body.append(card);

    const menuBtn = card.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(menuBtn).not.toBeNull();
    menuBtn!.click();

    expect(openSessionDetail).not.toHaveBeenCalled();
    expect(getOverlayRoot().querySelectorAll(".menu-item").length).toBeGreaterThanOrEqual(4);
  });
});
