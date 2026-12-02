import {
  loadMoreSessions,
  maybeStartSessionsListPolling,
  openSessionDetail,
  refreshSessions,
} from "../api";
import {
  createStatusPill,
  disambiguatedWorkspaceLabel,
  el,
  formatCompactTokens,
  formatCostUsd,
  formatRelativeTime,
} from "../dom";
import { getKnownWorkspaces, setSessionsListContainer, state } from "../state";
import type { SessionSummary, StatusFilter } from "../types";

export function renderSessionCard(s: SessionSummary, showCwd: boolean): HTMLElement {
  const card = el("div", "card card-clickable");
  card.addEventListener("click", () => void openSessionDetail(s.session_id));

  const header = el("div", "row");
  header.append(el("span", "title-text", s.title));
  header.append(createStatusPill(s.status));

  const meta = el("div", "meta-line");
  meta.append(el("span", "mono", s.session_id));
  if (s.model) meta.append(el("span", undefined, `• ${s.model}`));
  if (s.agent) meta.append(el("span", undefined, `• ${s.agent}`));
  if (s.tokens && s.tokens.total > 0) {
    meta.append(el("span", undefined, `• ${formatCompactTokens(s.tokens.total)} tok`));
  }
  if (s.cost_usd !== undefined && s.cost_usd > 0) {
    meta.append(el("span", undefined, `• ${formatCostUsd(s.cost_usd)}`));
  }
  if (s.archived) {
    meta.append(el("span", "pill", "archived"));
  }
  meta.append(el("span", undefined, `• ${formatRelativeTime(s.updated_at)}`));

  card.append(header, meta);
  if (showCwd) {
    card.append(el("div", "muted mono", s.cwd));
  }
  return card;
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
      details.open = true;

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
    for (const s of filtered) {
      resultsContainer.append(renderSessionCard(s, true));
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

export function renderSessionsList(container: HTMLElement): void {
  const workspaces = getKnownWorkspaces();
  const resultsContainer = el("div", "workspace-cards");
  setSessionsListContainer(resultsContainer);

  const toolbar = el("div", "toolbar");
  const searchInput = el("input", "input input-grow");
  searchInput.type = "search";
  searchInput.placeholder = "Filter by title, model, session ID…";
  searchInput.value = state.searchQuery;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  searchInput.addEventListener("input", () => {
    state.searchQuery = searchInput.value;
    renderSessionCardsInto(resultsContainer);
    if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      void refreshSessions(true);
    }, 300);
  });
  searchInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      if (searchDebounceTimer !== null) clearTimeout(searchDebounceTimer);
      void refreshSessions();
    }
  });

  const wsSelect = el("select", "select");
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
    renderSessionCardsInto(resultsContainer);
    void refreshSessions(true);
  });

  toolbar.append(searchInput, wsSelect);
  container.append(toolbar);

  const filterBar = el("div", "row");
  const statusChips = el("div", "chip-row");
  const statuses: Array<{ id: StatusFilter; label: string }> = [
    { id: "all", label: "All" },
    { id: "running", label: "Running" },
    { id: "idle", label: "Idle" },
    { id: "failed", label: "Failed" },
  ];
  for (const st of statuses) {
    const chip = el("button", `chip${state.statusFilter === st.id ? " active" : ""}`, st.label);
    chip.addEventListener("click", () => {
      state.statusFilter = st.id;
      for (const sibling of statusChips.children) {
        sibling.classList.toggle("active", sibling === chip);
      }
      renderSessionCardsInto(resultsContainer);
    });
    statusChips.append(chip);
  }

  const toggles = el("div", "inline-bar");

  const archToggle = el("label", "toggle-label");
  const archCheckbox = document.createElement("input");
  archCheckbox.type = "checkbox";
  archCheckbox.checked = state.showArchived;
  archCheckbox.addEventListener("change", () => {
    state.showArchived = archCheckbox.checked;
    void refreshSessions();
  });
  archToggle.append(archCheckbox, document.createTextNode("Archived"));

  const groupToggle = el("label", "toggle-label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  checkbox.checked = state.groupByWorkspace;
  checkbox.addEventListener("change", () => {
    state.groupByWorkspace = checkbox.checked;
    renderSessionCardsInto(resultsContainer);
  });
  groupToggle.append(checkbox, document.createTextNode("Group by workspace"));

  toggles.append(archToggle, groupToggle);
  filterBar.append(statusChips, toggles);
  container.append(filterBar, resultsContainer);
  renderSessionCardsInto(resultsContainer);
  maybeStartSessionsListPolling();
}
