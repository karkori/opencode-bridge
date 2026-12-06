import { el } from "../dom";
import type { TimelineItem } from "../types";

export type TranscriptFilterKind = "all" | "tools" | "diffs" | "errors";

export interface TranscriptNavigatorOptions {
  readonly items: readonly TimelineItem[];
  readonly activeFilter: TranscriptFilterKind;
  readonly searchQuery: string;
  readonly onFilterChange: (filter: TranscriptFilterKind) => void;
  readonly onSearchChange: (q: string) => void;
  readonly onJumpToItem: (itemId: string) => void;
}

interface TurnGroup {
  readonly index: number;
  readonly anchorId: string;
  readonly items: readonly TimelineItem[];
}

const DIFF_TOOL_PATTERN =
  /(^|[_./-])(edit|write|patch|apply|replace|multiedit|create|delete|rename|move|str_replace)([_./-]|$)/i;
const SHELL_DIFF_PATTERN = /^\s*git\s+(diff|show|stash\s+show)\b/i;

function toolLooksLikeDiff(tool: {
  readonly name: string;
  readonly summary?: string;
  readonly output_preview?: string;
}): boolean {
  if (DIFF_TOOL_PATTERN.test(tool.name)) return true;
  const haystack = `${tool.name} ${tool.summary ?? ""} ${tool.output_preview ?? ""}`;
  return haystack.includes("diff --git") || haystack.includes("\n@@ ");
}

function matchesFilter(item: TimelineItem, filter: TranscriptFilterKind): boolean {
  if (filter === "all") return true;

  if (item.kind === "assistant") {
    if (filter === "tools") return item.tools.length > 0;
    if (filter === "diffs") {
      return (
        item.tools.some(toolLooksLikeDiff) ||
        item.text.includes("diff --git") ||
        item.text.includes("```diff")
      );
    }
    return (
      Boolean(item.error) ||
      item.finish === "error" ||
      item.tools.some((tool) => tool.status === "error")
    );
  }

  if (item.kind === "shell") {
    if (filter === "tools") return true;
    if (filter === "diffs") {
      return (
        SHELL_DIFF_PATTERN.test(item.command) ||
        (item.output_preview?.includes("diff --git") ?? false)
      );
    }
    return (
      item.status === "timeout" ||
      item.status === "killed" ||
      (item.status === "exited" && item.exit !== undefined && item.exit !== 0)
    );
  }

  if (item.kind === "compaction") {
    return filter === "errors" && item.status === "failed";
  }

  return false;
}

function itemSearchText(item: TimelineItem): string {
  if (item.kind === "user") return item.text;
  if (item.kind === "assistant") {
    return [
      item.text,
      item.model ?? "",
      item.agent ?? "",
      item.error ?? "",
      ...item.reasoning.map((reasoning) => reasoning.text),
      ...item.tools.map((tool) =>
        [tool.name, tool.summary ?? "", tool.error ?? "", tool.output_preview ?? ""].join(" "),
      ),
    ].join(" ");
  }
  if (item.kind === "shell") {
    return `${item.command} ${item.output_preview ?? ""}`;
  }
  return `${item.status} ${item.summary ?? ""}`;
}

/**
 * Pure transcript filter used by the navigator. Matching is case-insensitive
 * and every whitespace-separated search term must appear in the item.
 */
export function filterTranscriptItems(
  items: readonly TimelineItem[],
  filter: TranscriptFilterKind,
  query: string,
): TimelineItem[] {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);

  return items.filter((item) => {
    if (!matchesFilter(item, filter)) return false;
    if (terms.length === 0) return true;
    const haystack = itemSearchText(item).toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

function groupTurns(items: readonly TimelineItem[]): TurnGroup[] {
  const raw: { anchorId: string; items: TimelineItem[] }[] = [];
  for (const item of items) {
    if (item.kind === "user" || raw.length === 0) {
      raw.push({ anchorId: item.id, items: [item] });
      continue;
    }
    const current = raw[raw.length - 1];
    if (current) current.items.push(item);
  }
  return raw.map((turn, index) => ({
    index: index + 1,
    anchorId: turn.anchorId,
    items: turn.items,
  }));
}

function summarizeItem(item: TimelineItem): string {
  if (item.kind === "user") return item.text;
  if (item.kind === "assistant") {
    const text = item.text.trim();
    if (text.length > 0) return text;
    if (item.tools.length > 0) {
      return `${item.tools.length} tool call${item.tools.length === 1 ? "" : "s"}`;
    }
    return "Assistant turn";
  }
  if (item.kind === "shell") return `$ ${item.command}`;
  return `Context compacted (${item.status})`;
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

const FILTER_CHIPS: readonly { readonly kind: TranscriptFilterKind; readonly label: string }[] = [
  { kind: "all", label: "All" },
  { kind: "tools", label: "Tools" },
  { kind: "diffs", label: "Diffs" },
  { kind: "errors", label: "Errors" },
];

/**
 * Builds a compact in-session transcript navigator: search, filter chips, and
 * a turn minimap whose pills jump to the first item of each matching turn.
 */
export function buildTranscriptNavigator(options: TranscriptNavigatorOptions): HTMLElement {
  const container = el("div", "card transcript-nav");
  container.setAttribute("role", "navigation");
  container.setAttribute("aria-label", "Transcript navigator");
  container.style.gap = "6px";
  container.style.padding = "8px 10px";

  let currentFilter: TranscriptFilterKind = options.activeFilter;
  let currentQuery = options.searchQuery;

  const bar = el("div", "inline-bar");
  bar.style.alignItems = "stretch";

  const search = el("input", "input input-grow");
  search.type = "search";
  search.value = options.searchQuery;
  search.placeholder = "Search transcript…";
  search.setAttribute("aria-label", "Search transcript");

  const chips = el("div", "chip-row");
  const chipButtons = new Map<TranscriptFilterKind, HTMLButtonElement>();

  const updateChips = (): void => {
    for (const [kind, button] of chipButtons) {
      const active = kind === currentFilter;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
  };

  const metaRow = el("div", "row");
  metaRow.style.justifyContent = "flex-start";
  metaRow.style.alignItems = "flex-start";

  const count = el("div", "muted");
  count.style.whiteSpace = "nowrap";

  const pillsWrap = el("div", "inline-bar");
  pillsWrap.setAttribute("role", "group");
  pillsWrap.setAttribute("aria-label", "Turn minimap");
  pillsWrap.style.gap = "4px";
  pillsWrap.style.flexWrap = "wrap";
  pillsWrap.style.maxHeight = "82px";
  pillsWrap.style.overflowY = "auto";

  const renderPills = (): void => {
    const filtered = filterTranscriptItems(options.items, currentFilter, currentQuery);
    const matchedIds = new Set(filtered.map((item) => item.id));
    const turns = groupTurns(options.items).filter((turn) =>
      turn.items.some((item) => matchedIds.has(item.id)),
    );

    count.textContent = `Showing ${filtered.length} of ${options.items.length} items`;
    pillsWrap.replaceChildren();

    if (turns.length === 0) {
      const emptyText =
        options.items.length === 0 ? "No transcript items yet." : "No matching turns.";
      pillsWrap.append(el("span", "muted", emptyText));
      return;
    }

    for (const turn of turns) {
      const first = turn.items[0];
      if (!first) continue;
      const firstMatch = turn.items.find((item) => matchedIds.has(item.id));
      const hasError = turn.items.some((item) => matchesFilter(item, "errors"));
      const hasDiff = turn.items.some((item) => matchesFilter(item, "diffs"));
      const hasTools = turn.items.some((item) => matchesFilter(item, "tools"));
      const summary = truncate(summarizeItem(first), 80);

      const pill = el("button", "chip transcript-turn-pill", String(turn.index));
      pill.type = "button";
      pill.style.minWidth = "26px";
      pill.style.padding = "2px 7px";
      pill.style.fontSize = "11px";
      pill.title = `Turn ${turn.index} · ${truncate(summarizeItem(first), 160)}`;
      pill.setAttribute("aria-label", `Jump to turn ${turn.index}: ${summary}`);
      if (hasError) {
        const dot = el("span", "row-dot row-dot-failed");
        dot.setAttribute("aria-hidden", "true");
        pill.append(dot);
      } else if (hasDiff) {
        const marker = el("span", "muted", "±");
        marker.setAttribute("aria-hidden", "true");
        pill.append(marker);
      } else if (hasTools) {
        const marker = el("span", "muted", "·");
        marker.setAttribute("aria-hidden", "true");
        pill.append(marker);
      }
      pill.addEventListener("click", () => options.onJumpToItem(firstMatch?.id ?? turn.anchorId));
      pillsWrap.append(pill);
    }
  };

  for (const chipDef of FILTER_CHIPS) {
    const chip = el("button", "chip", chipDef.label);
    chip.type = "button";
    chip.setAttribute("aria-pressed", chipDef.kind === currentFilter ? "true" : "false");
    chip.addEventListener("click", () => {
      if (currentFilter === chipDef.kind) return;
      currentFilter = chipDef.kind;
      updateChips();
      renderPills();
      options.onFilterChange(chipDef.kind);
    });
    chipButtons.set(chipDef.kind, chip);
    chips.append(chip);
  }

  const applySearch = (): void => {
    currentQuery = search.value;
    renderPills();
    options.onSearchChange(currentQuery);
  };

  search.addEventListener("input", applySearch);
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      applySearch();
    }
  });

  bar.append(search, chips);
  metaRow.append(count, pillsWrap);
  container.append(bar, metaRow);

  updateChips();
  renderPills();

  return container;
}
