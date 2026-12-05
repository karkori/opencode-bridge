import {
  app,
  handleDeleteSession,
  handleForkSession,
  handleSetSessionArchived,
  invalidateListRequests,
  loadMoreSessions,
  maybeStartSessionsListPolling,
  refreshSessions,
} from "../api";
import { buildOverflowButton } from "../components/overflow-menu";
import { openPopover } from "../components/popover";
import { openSheet } from "../components/sheet";
import { showToast } from "../components/toast";
import {
  copyTextReliable,
  disambiguatedWorkspaceLabel,
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
  shortWorkspaceName,
} from "../dom";
import { openChatRoute, registerRouteCleanup } from "../router";
import { getKnownWorkspaces, setSessionsListContainer, state } from "../state";
import type { SessionSummary, StatusFilter } from "../types";

let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let listCleanupRegistered = false;

function ensureListCleanupRegistered(): void {
  if (listCleanupRegistered) return;
  listCleanupRegistered = true;
  registerRouteCleanup(() => {
    if (searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    setSessionsListContainer(null);
  });
}

export function countActiveFilters(): number {
  let count = 0;
  if (state.statusFilter !== "all") count += 1;
  if (state.workspaceFilter !== "") count += 1;
  if (state.showArchived) count += 1;
  return count;
}

export function groupSessionsBySection(
  sessions: readonly SessionSummary[],
  nowMs = Date.now(),
): Array<{ readonly label: string; readonly items: SessionSummary[] }> {
  const attention: SessionSummary[] = [];
  const running: SessionSummary[] = [];
  const today: SessionSummary[] = [];
  const earlier: SessionSummary[] = [];

  const todayStart = new Date(nowMs);
  todayStart.setHours(0, 0, 0, 0);
  const todayStartMs = todayStart.getTime();

  for (const s of sessions) {
    if (s.status === "failed" || s.status === "interrupted") {
      attention.push(s);
    } else if (s.status === "running") {
      running.push(s);
    } else {
      const updatedMs = Date.parse(s.updated_at);
      if (!Number.isNaN(updatedMs) && updatedMs >= todayStartMs) {
        today.push(s);
      } else {
        earlier.push(s);
      }
    }
  }

  const out: Array<{ readonly label: string; readonly items: SessionSummary[] }> = [];
  if (attention.length > 0) out.push({ label: "Needs attention", items: attention });
  if (running.length > 0) out.push({ label: "Running", items: running });
  if (today.length > 0) out.push({ label: "Today", items: today });
  if (earlier.length > 0) out.push({ label: "Earlier", items: earlier });
  return out;
}

function shortModelName(model: string): string {
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

function nonBlank(value: string | undefined): string {
  if (value === undefined) return "";
  return value.trim().length > 0 ? value : "";
}

function buildCardLiveMilestoneRow(s: SessionSummary): HTMLElement | null {
  if (s.status !== "running") return null;
  const phase = nonBlank(s.live_phase);
  const milestone = nonBlank(s.latest_milestone);
  if (!phase && !milestone) return null;

  const bar = el("div", "live-milestone-bar");
  if (phase) bar.append(el("span", "live-phase-badge", phase));
  if (milestone) {
    const text = el("span", "live-milestone-text", milestone);
    text.title = milestone;
    bar.append(text);
  }
  return bar;
}

function openRowDeleteSheet(s: SessionSummary): void {
  const body = el(
    "p",
    "muted",
    `Delete session "${s.title}" (${s.session_id})? This cannot be undone.`,
  );
  let closeFn: (() => void) | null = null;
  const cancelBtn = el("button", "btn btn-sm", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => closeFn?.());

  const deleteBtn = el("button", "btn btn-sm btn-danger", "Delete");
  deleteBtn.type = "button";
  deleteBtn.addEventListener("click", () => {
    closeFn?.();
    void handleDeleteSession(s.session_id);
  });

  closeFn = openSheet({
    title: "Delete session?",
    body,
    actions: [cancelBtn, deleteBtn],
  });
}

function buildUnreadBadge(): HTMLElement {
  const badge = el("span", "unread-badge");
  badge.setAttribute("aria-label", "Unread updates");
  const dot = el("span", "unread-badge-dot");
  dot.setAttribute("aria-hidden", "true");
  badge.append(dot, el("span", "unread-badge-text", "New"));
  return badge;
}

export function renderSessionCard(s: SessionSummary, showCwd: boolean): HTMLElement {
  const row = el("div", "card card-clickable session-row");
  row.setAttribute("role", "button");
  row.tabIndex = 0;
  row.setAttribute(
    "aria-label",
    s.unread === true ? `Open session ${s.title} (unread updates)` : `Open session ${s.title}`,
  );
  row.title = [
    s.session_id,
    s.agent,
    s.tokens && s.tokens.total > 0 ? `${formatCompactTokens(s.tokens.total)} tok` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  const openCard = (): void => openChatRoute(s.session_id);
  row.addEventListener("click", openCard);
  row.addEventListener("keydown", (ev) => {
    // Inner controls (overflow menu, links) own their own keyboard activation.
    if (ev.target !== row) return;
    if (ev.key === "Enter" || ev.key === " " || ev.key === "Spacebar") {
      ev.preventDefault();
      openCard();
    }
  });

  const top = el("div", "session-row-top");
  const left = el("div", "session-row-left");
  left.append(el("span", `row-dot row-dot-${s.status}`), el("span", "session-row-title", s.title));
  if (s.unread === true) left.append(buildUnreadBadge());

  const right = el("div", "session-row-right");
  right.append(el("span", "muted session-row-time", formatRelativeTime(s.updated_at)));
  right.append(
    buildOverflowButton([
      {
        label: "Open",
        onSelect: () => openChatRoute(s.session_id),
      },
      {
        label: "Copy session ID",
        onSelect: () => {
          void copyTextReliable(s.session_id).then((ok) => {
            if (ok) showToast(`Copied ${s.session_id}`);
          });
        },
      },
      {
        label: "Fork",
        onSelect: () => void handleForkSession(s.session_id),
      },
      {
        label: "Resume in OpenCode",
        hidden: !state.canMessageHost,
        onSelect: () => {
          void app.sendMessage({
            role: "user",
            content: [
              {
                type: "text",
                text: `/opencode Inspect and stay bound to existing OpenCode session ${s.session_id} ("${s.title}" in ${s.cwd}) using opencode_session_status so we can continue working in that same OpenCode session.`,
              },
            ],
          });
        },
      },
      {
        label: s.archived ? "Unarchive" : "Archive",
        onSelect: () => void handleSetSessionArchived(s.session_id, !s.archived),
      },
      {
        label: "Delete…",
        danger: true,
        onSelect: () => openRowDeleteSheet(s),
      },
    ]),
  );

  top.append(left, right);

  const metaParts: string[] = [];
  if (showCwd) metaParts.push(shortWorkspaceName(s.cwd));
  if (s.model) metaParts.push(shortModelName(s.model));
  if (s.cost_usd !== undefined && s.cost_usd > 0) metaParts.push(formatCostUsd(s.cost_usd));
  if (s.archived) metaParts.push("archived");

  const meta = el("div", "session-row-meta muted", metaParts.join(" · ") || s.cwd);
  row.append(top, meta);
  const liveRow = buildCardLiveMilestoneRow(s);
  if (liveRow) row.append(liveRow);
  return row;
}

export function renderSessionCardsInto(resultsContainer: HTMLElement): void {
  resultsContainer.replaceChildren();
  const q = state.searchQuery.trim().toLowerCase();
  const filtered = state.sessions.filter((s) => {
    if (state.workspaceFilter && s.cwd !== state.workspaceFilter) return false;
    if (state.statusFilter === "failed") {
      if (s.status !== "failed" && s.status !== "interrupted") return false;
    } else if (state.statusFilter !== "all" && s.status !== state.statusFilter) {
      return false;
    }
    if (q) {
      const hay = `${s.title} ${s.session_id} ${s.model ?? ""} ${s.cwd}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (filtered.length === 0 && !state.loading) {
    resultsContainer.append(el("div", "empty-state", "No matching OpenCode sessions."));
    return;
  }

  if (state.groupByWorkspace && !state.workspaceFilter) {
    const groups = new Map<string, SessionSummary[]>();
    for (const s of filtered) {
      const list = groups.get(s.cwd);
      if (list) list.push(s);
      else groups.set(s.cwd, [s]);
    }

    const allGroupCwds = [...groups.keys()];
    for (const [cwd, items] of groups.entries()) {
      const details = document.createElement("details");
      details.className = "workspace-group";
      details.open = !state.collapsedWorkspaces.has(cwd);
      details.addEventListener("toggle", () => {
        if (details.open) state.collapsedWorkspaces.delete(cwd);
        else state.collapsedWorkspaces.add(cwd);
      });

      const summary = document.createElement("summary");
      summary.className = "workspace-summary";
      const left = el("div");
      left.append(el("span", "workspace-name", disambiguatedWorkspaceLabel(cwd, allGroupCwds)));
      left.append(el("div", "muted mono", cwd));
      const right = el("span", "pill", `${items.length}`);
      summary.append(left, right);

      const cardsWrap = el("div", "workspace-cards");
      for (const s of items) {
        cardsWrap.append(renderSessionCard(s, false));
      }

      details.append(summary, cardsWrap);
      resultsContainer.append(details);
    }
  } else {
    const sections = groupSessionsBySection(filtered);
    for (const sec of sections) {
      resultsContainer.append(el("div", "section-label", sec.label));
      for (const s of sec.items) {
        resultsContainer.append(renderSessionCard(s, true));
      }
    }
  }

  if (state.nextCursor) {
    const loadMoreBtn = el(
      "button",
      "btn",
      state.loadingMore ? "Loading more…" : "Load more sessions…",
    );
    loadMoreBtn.disabled = state.loadingMore;
    loadMoreBtn.addEventListener("click", () => void loadMoreSessions());
    resultsContainer.append(loadMoreBtn);
  }
}

function updateFilterButtonLabel(btn: HTMLButtonElement): void {
  const active = countActiveFilters();
  btn.textContent = active > 0 ? `Filters (${active}) ▾` : "Filters ▾";
}

export function renderSessionsList(container: HTMLElement): void {
  ensureListCleanupRegistered();
  const resultsContainer = el("div", "workspace-cards");
  setSessionsListContainer(resultsContainer);

  const toolbar = el("div", "toolbar");
  const searchInput = el("input", "input input-grow");
  searchInput.type = "search";
  searchInput.placeholder = "Search sessions…";
  searchInput.value = state.searchQuery;
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    invalidateListRequests();
    renderSessionCardsInto(resultsContainer);
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      void refreshSessions(true);
    }, 300);
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      if (searchDebounceTimer !== null) {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
      }
      void refreshSessions();
    }
  });

  const filtersBtn = el("button", "btn btn-sm");
  filtersBtn.type = "button";
  updateFilterButtonLabel(filtersBtn);

  filtersBtn.addEventListener("click", () => {
    const popBody = el("div", "picker");

    const statusChips = el("div", "chip-row");
    const statuses: Array<{ id: StatusFilter; label: string }> = [
      { id: "all", label: "All" },
      { id: "running", label: "Running" },
      { id: "idle", label: "Idle" },
      { id: "failed", label: "Failed" },
    ];
    for (const st of statuses) {
      const chip = el("button", `chip${state.statusFilter === st.id ? " active" : ""}`, st.label);
      chip.type = "button";
      chip.addEventListener("click", () => {
        state.statusFilter = st.id;
        for (const sibling of statusChips.children) {
          sibling.classList.toggle("active", sibling === chip);
        }
        updateFilterButtonLabel(filtersBtn);
        renderSessionCardsInto(resultsContainer);
      });
      statusChips.append(chip);
    }

    const workspaces = getKnownWorkspaces();
    const wsSelect = el("select", "select select-full");
    const allWsOpt = el("option", undefined, `All workspaces (${workspaces.length})`);
    allWsOpt.value = "";
    wsSelect.append(allWsOpt);
    for (const ws of workspaces) {
      const label = ws.count > 0 ? `${ws.label} (${ws.count})` : ws.label;
      const opt = el("option", undefined, label);
      opt.value = ws.cwd;
      wsSelect.append(opt);
    }
    wsSelect.value = state.workspaceFilter;
    wsSelect.addEventListener("change", () => {
      state.workspaceFilter = wsSelect.value;
      updateFilterButtonLabel(filtersBtn);
      renderSessionCardsInto(resultsContainer);
      void refreshSessions(true);
    });

    const archToggle = el("label", "toggle-label");
    const archCheckbox = document.createElement("input");
    archCheckbox.type = "checkbox";
    archCheckbox.checked = state.showArchived;
    archCheckbox.addEventListener("change", () => {
      state.showArchived = archCheckbox.checked;
      updateFilterButtonLabel(filtersBtn);
      void refreshSessions();
    });
    archToggle.append(archCheckbox, document.createTextNode("Show archived"));

    const groupToggle = el("label", "toggle-label");
    const groupCheckbox = document.createElement("input");
    groupCheckbox.type = "checkbox";
    groupCheckbox.checked = state.groupByWorkspace;
    groupCheckbox.addEventListener("change", () => {
      state.groupByWorkspace = groupCheckbox.checked;
      renderSessionCardsInto(resultsContainer);
    });
    groupToggle.append(groupCheckbox, document.createTextNode("Group by workspace"));

    popBody.append(statusChips, wsSelect, archToggle, groupToggle);
    openPopover(filtersBtn, popBody, { placement: "down" });
  });

  toolbar.append(searchInput, filtersBtn);
  container.append(toolbar, resultsContainer);
  renderSessionCardsInto(resultsContainer);
  maybeStartSessionsListPolling();
}
