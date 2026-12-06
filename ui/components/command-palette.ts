import { captureActiveElement, el, restoreFocusTo, trapFocusWithin } from "../dom";
import { getOverlayRoot, registerOverlayCloser } from "./overlay";
import { showToast } from "./toast";

export type CommandPaletteGroup =
  "Actions" | "Sessions" | "Workspaces" | "Models" | "Presets" | "Templates";

export interface CommandPaletteItem {
  readonly id: string;
  readonly group: CommandPaletteGroup;
  readonly label: string;
  readonly subtitle?: string;
  /** Extra search terms; accepts an array or a whitespace/comma separated string. */
  readonly keywords?: readonly string[] | string;
  readonly shortcut?: string;
  readonly onSelect: () => void | Promise<void>;
}

const GROUP_ORDER: readonly CommandPaletteGroup[] = [
  "Actions",
  "Sessions",
  "Workspaces",
  "Models",
  "Presets",
  "Templates",
];

let paletteCounter = 0;
let activePaletteClose: (() => void) | null = null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function groupRank(group: CommandPaletteGroup): number {
  const index = GROUP_ORDER.indexOf(group);
  return index >= 0 ? index : GROUP_ORDER.length;
}

function keywordList(item: CommandPaletteItem): readonly string[] {
  const keywords = item.keywords;
  if (!keywords) return [];
  if (typeof keywords === "string") {
    return keywords
      .split(/[,;\s]+/)
      .map((keyword) => keyword.trim())
      .filter((keyword) => keyword.length > 0);
  }
  return keywords;
}

function searchableText(item: CommandPaletteItem): string {
  return [
    item.group,
    item.label,
    item.subtitle ?? "",
    ...keywordList(item),
    item.shortcut ?? "",
    item.id,
  ]
    .join(" ")
    .toLowerCase();
}

function matchScore(item: CommandPaletteItem, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const label = item.label.toLowerCase();
  const keywords = keywordList(item).map((keyword) => keyword.toLowerCase());
  let score = 4;
  for (const term of terms) {
    if (label.startsWith(term)) score = Math.min(score, 0);
    else if (label.includes(term)) score = Math.min(score, 1);
    else if (keywords.some((keyword) => keyword.includes(term))) {
      score = Math.min(score, 2);
    } else {
      score = Math.min(score, 3);
    }
  }
  return score;
}

interface RenderedCommand {
  readonly item: CommandPaletteItem;
  readonly option: HTMLElement;
}

/**
 * Opens an accessible, searchable command palette.
 *
 * The returned closer is idempotent. Only one palette can be open at a time:
 * opening it again while it is visible returns the existing closer.
 */
export function openCommandPalette(items: readonly CommandPaletteItem[]): () => void {
  if (activePaletteClose) return activePaletteClose;

  const root = getOverlayRoot();
  const previousFocus = captureActiveElement();
  paletteCounter += 1;
  const listId = `command-palette-list-${paletteCounter}`;

  const backdrop = el("div", "sheet-backdrop command-palette-backdrop");
  backdrop.style.alignItems = "flex-start";
  backdrop.style.paddingTop = "10vh";
  backdrop.style.zIndex = "1150";

  const panel = el("div", "sheet command-palette");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", "Command Palette");
  panel.style.maxWidth = "560px";
  panel.style.padding = "12px";
  panel.style.gap = "8px";

  const header = el("div", "sheet-header");
  const heading = el("div", "sheet-title", "Command Palette");
  const closeBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close command palette");
  header.append(heading, closeBtn);

  const search = el("input", "input");
  search.type = "text";
  search.placeholder = "Search actions, sessions, workspaces…";
  search.autocomplete = "off";
  search.spellcheck = false;
  search.setAttribute("role", "combobox");
  search.setAttribute("aria-label", "Search commands");
  search.setAttribute("aria-expanded", "true");
  search.setAttribute("aria-controls", listId);
  search.setAttribute("aria-autocomplete", "list");
  search.style.width = "100%";

  const list = el("div", "command-palette-list");
  list.id = listId;
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Command results");
  list.style.display = "flex";
  list.style.flexDirection = "column";
  list.style.gap = "2px";
  list.style.maxHeight = "min(52vh, 380px)";
  list.style.overflowY = "auto";

  const empty = el("div", "muted", "No matching commands.");
  empty.setAttribute("role", "status");
  empty.hidden = true;
  empty.style.padding = "4px 8px";

  const footer = el("div", "inline-bar muted");
  footer.style.fontSize = "11px";
  footer.append(
    el("span", undefined, "↑↓ navigate"),
    el("span", undefined, "·"),
    el("span", undefined, "↵ run"),
    el("span", undefined, "·"),
    el("span", undefined, "esc close"),
  );

  let rendered: RenderedCommand[] = [];
  let activeIndex = 0;

  const updateActive = (scrollIntoView: boolean): void => {
    for (let index = 0; index < rendered.length; index += 1) {
      const entry = rendered[index];
      if (!entry) continue;
      const active = index === activeIndex;
      entry.option.classList.toggle("active", active);
      entry.option.setAttribute("aria-selected", active ? "true" : "false");
      entry.option.style.background = active
        ? "var(--color-background-tertiary, rgba(148, 163, 184, 0.16))"
        : "";
      if (active) {
        search.setAttribute("aria-activedescendant", entry.option.id);
        if (scrollIntoView && typeof entry.option.scrollIntoView === "function") {
          entry.option.scrollIntoView({ block: "nearest" });
        }
      }
    }
    if (rendered.length === 0) search.removeAttribute("aria-activedescendant");
  };

  const setActive = (index: number, scrollIntoView: boolean): void => {
    if (rendered.length === 0) return;
    const bounded = Math.min(Math.max(0, index), rendered.length - 1);
    if (bounded === activeIndex) return;
    activeIndex = bounded;
    updateActive(scrollIntoView);
  };

  const buildOption = (item: CommandPaletteItem, index: number): HTMLElement => {
    const option = el("div", "command-palette-option");
    option.id = `${listId}-option-${index}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.tabIndex = -1;
    option.style.display = "flex";
    option.style.alignItems = "center";
    option.style.justifyContent = "space-between";
    option.style.gap = "8px";
    option.style.padding = "7px 8px";
    option.style.borderRadius = "6px";
    option.style.cursor = "pointer";

    const main = el("div", "command-palette-main");
    main.style.display = "flex";
    main.style.flexDirection = "column";
    main.style.gap = "1px";
    main.style.minWidth = "0";
    const label = el("div", "title-text", item.label);
    label.style.overflow = "hidden";
    label.style.textOverflow = "ellipsis";
    main.append(label);
    if (item.subtitle) {
      const subtitle = el("div", "muted", item.subtitle);
      subtitle.style.overflow = "hidden";
      subtitle.style.textOverflow = "ellipsis";
      main.append(subtitle);
    }
    option.append(main);
    if (item.shortcut) option.append(el("span", "pill mono", item.shortcut));

    option.addEventListener("mousedown", (event) => {
      event.preventDefault();
    });
    option.addEventListener("mousemove", () => setActive(index, false));
    option.addEventListener("click", () => selectItem(item));
    return option;
  };

  const rebuild = (query: string): void => {
    const terms = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term.length > 0);

    const matches = items
      .map((item, order) => ({
        item,
        order,
        score: matchScore(item, terms),
      }))
      .filter(({ item }) => {
        if (terms.length === 0) return true;
        const haystack = searchableText(item);
        return terms.every((term) => haystack.includes(term));
      })
      .sort((left, right) => {
        const groupDelta = groupRank(left.item.group) - groupRank(right.item.group);
        if (groupDelta !== 0) return groupDelta;
        const scoreDelta = left.score - right.score;
        if (scoreDelta !== 0) return scoreDelta;
        return left.order - right.order;
      });

    list.replaceChildren();
    rendered = [];

    for (const group of GROUP_ORDER) {
      const groupItems = matches.filter(({ item }) => item.group === group);
      if (groupItems.length === 0) continue;

      const groupEl = el("div", "command-palette-group");
      groupEl.setAttribute("role", "group");
      groupEl.setAttribute("aria-label", group);
      const groupLabel = el("div", "picker-group", group);
      groupLabel.setAttribute("aria-hidden", "true");
      groupEl.append(groupLabel);

      for (const { item } of groupItems) {
        const option = buildOption(item, rendered.length);
        groupEl.append(option);
        rendered.push({ item, option });
      }
      list.append(groupEl);
    }

    activeIndex = 0;
    updateActive(false);
    empty.hidden = rendered.length > 0;
  };

  let closed = false;
  let selecting = false;
  let unregister = () => {};

  const close = (): void => {
    if (closed) return;
    closed = true;
    unregister();
    window.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
    if (activePaletteClose === close) activePaletteClose = null;
    restoreFocusTo(previousFocus);
  };

  const selectItem = (item: CommandPaletteItem): void => {
    if (selecting) return;
    selecting = true;
    close();
    try {
      void Promise.resolve(item.onSelect()).catch((error: unknown) => {
        showToast(`Command failed: ${errorMessage(error)}`, "error");
      });
    } catch (error) {
      showToast(`Command failed: ${errorMessage(error)}`, "error");
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "ArrowDown") {
      if (rendered.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      activeIndex = (activeIndex + 1) % rendered.length;
      updateActive(true);
      return;
    }
    if (event.key === "ArrowUp") {
      if (rendered.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      activeIndex = (activeIndex - 1 + rendered.length) % rendered.length;
      updateActive(true);
      return;
    }
    if (event.key === "Enter") {
      if (event.isComposing) return;
      const active = rendered[activeIndex];
      if (!active) return;
      event.preventDefault();
      event.stopPropagation();
      selectItem(active.item);
      return;
    }
    if (trapFocusWithin(event, panel)) event.stopPropagation();
  };

  closeBtn.addEventListener("click", close);
  backdrop.addEventListener("click", (event) => {
    if (event.target === backdrop) close();
  });
  search.addEventListener("input", () => {
    rebuild(search.value);
  });

  panel.append(header, search, list, empty, footer);
  backdrop.append(panel);
  root.append(backdrop);

  activePaletteClose = close;
  unregister = registerOverlayCloser(close);
  rebuild("");
  window.addEventListener("keydown", onKeyDown, true);
  search.focus();

  return close;
}

/**
 * Binds Ctrl+K (Windows/Linux) and Cmd+K (macOS) to the command palette.
 * Returns an uninstall function that removes the keyboard binding.
 */
export function installCommandPaletteShortcut(
  getItems: () => readonly CommandPaletteItem[],
): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (event.key.toLowerCase() !== "k") return;
    event.preventDefault();
    event.stopPropagation();
    if (activePaletteClose) return;

    let items: readonly CommandPaletteItem[] = [];
    try {
      items = getItems();
    } catch {
      return;
    }
    openCommandPalette(items);
  };

  window.addEventListener("keydown", onKeyDown, true);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
  };
}
