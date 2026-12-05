import { fetchWorkspaceCommands, fetchWorkspaceSkills, findWorkspaceFiles } from "../api/sessions";
import { el } from "../dom";
import { getOverlayRoot, registerOverlayCloser } from "./overlay";

const DEFAULT_DEBOUNCE_MS = 150;
const DEFAULT_MAX_RESULTS = 8;
const PROVIDER_CACHE_TTL_MS = 60_000;

export type ComposerAutocompleteKind = "command" | "file" | "skill";

export interface ComposerAutocompleteItem {
  readonly kind: ComposerAutocompleteKind;
  readonly value: string;
  readonly hint?: string;
}

export interface ComposerAutocompleteSuggestion {
  readonly name: string;
  readonly description?: string;
}

export interface ComposerAutocompleteOptions {
  /** Workspace root used for command, skill and file discovery. */
  readonly getCwd: () => string;
  /** Injectable for tests; defaults to the app-only `list_commands` action. */
  readonly loadCommands?: (cwd: string) => Promise<readonly ComposerAutocompleteSuggestion[]>;
  /** Injectable for tests; defaults to the app-only `list_skills` action. */
  readonly loadSkills?: (cwd: string) => Promise<readonly ComposerAutocompleteSuggestion[]>;
  /** Injectable for tests; defaults to the app-only `find_files` action. */
  readonly findFiles?: (cwd: string, query: string) => Promise<readonly string[]>;
  readonly debounceMs?: number;
  readonly maxResults?: number;
}

export interface ComposerAutocompleteHandle {
  destroy(): void;
  /**
   * Composer-side keyboard hook. Returns true when the autocomplete consumed
   * the key; callers must skip their own Enter-to-send handling.
   */
  handleKeyDown(event: KeyboardEvent): boolean;
  /** True when the name (with or without the leading slash) is a known command. */
  hasCommand(name: string): boolean;
}

export interface ParsedSlashCommand {
  readonly name: string;
  readonly args?: string;
}

/**
 * Splits `/command rest of the line` into its command name and arguments.
 * Returns null for regular prompts so callers can fall back to `opencode_prompt`.
 */
export function parseSlashCommand(value: string): ParsedSlashCommand | null {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const name = match?.[1];
  if (!name || name.includes("/")) return null;
  const args = (match?.[2] ?? "").trim();
  return args ? { name, args } : { name };
}

type TriggerMode = "command" | "mention";

interface Trigger {
  readonly mode: TriggerMode;
  readonly start: number;
  readonly end: number;
  readonly query: string;
}

type ProviderLoader = (cwd: string) => Promise<readonly ComposerAutocompleteSuggestion[]>;

interface ProviderCacheEntry {
  readonly at: number;
  readonly promise: Promise<readonly ComposerAutocompleteSuggestion[]>;
}

const defaultLoadCommands: ProviderLoader = (cwd) => fetchWorkspaceCommands(cwd);
const defaultLoadSkills: ProviderLoader = (cwd) => fetchWorkspaceSkills(cwd);
const defaultFindFiles = (cwd: string, query: string): Promise<readonly string[]> =>
  findWorkspaceFiles(cwd, query);

const providerCache = new WeakMap<ProviderLoader, Map<string, ProviderCacheEntry>>();

function loadProviders(
  loader: ProviderLoader,
  cwd: string,
): Promise<readonly ComposerAutocompleteSuggestion[]> {
  const loaderCache = providerCache.get(loader) ?? new Map<string, ProviderCacheEntry>();
  providerCache.set(loader, loaderCache);
  const now = Date.now();
  const cached = loaderCache.get(cwd);
  if (cached && now - cached.at < PROVIDER_CACHE_TTL_MS) return cached.promise;
  const promise = loader(cwd).catch((error: unknown) => {
    loaderCache.delete(cwd);
    throw error;
  });
  loaderCache.set(cwd, { at: now, promise });
  return promise;
}

const SLASH_TOKEN = /^\/\S*$/;
const MENTION_TOKEN = /(?:^|\s)@([^\s@]*)$/;

function detectTrigger(value: string, caret: number): Trigger | null {
  const before = value.slice(0, caret);
  if (before.startsWith("/") && SLASH_TOKEN.test(before)) {
    return { mode: "command", start: 0, end: caret, query: before.slice(1) };
  }
  const match = MENTION_TOKEN.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  return { mode: "mention", start: caret - query.length - 1, end: caret, query };
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase();
}

function toCommandItem(suggestion: ComposerAutocompleteSuggestion): ComposerAutocompleteItem {
  return {
    kind: "command",
    value: suggestion.name,
    ...(suggestion.description ? { hint: suggestion.description } : {}),
  };
}

function toSkillItem(suggestion: ComposerAutocompleteSuggestion): ComposerAutocompleteItem {
  return {
    kind: "skill",
    value: suggestion.name,
    ...(suggestion.description ? { hint: suggestion.description } : {}),
  };
}

function matchesSuggestion(suggestion: ComposerAutocompleteSuggestion, query: string): boolean {
  if (query.length === 0) return true;
  if (suggestion.name.toLowerCase().includes(query)) return true;
  return suggestion.description?.toLowerCase().includes(query) ?? false;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

let autocompleteInstanceSeq = 0;

/**
 * Attaches `/` slash-command and `@file` / `@skill` autocomplete to a composer
 * textarea. The popup is a fixed-position ARIA listbox rendered above the
 * textarea, clamped to the viewport so it never clips inside 320px side panes.
 */
export function attachComposerAutocomplete(
  textarea: HTMLTextAreaElement,
  options: ComposerAutocompleteOptions,
): ComposerAutocompleteHandle {
  autocompleteInstanceSeq += 1;
  const menuId = `composer-autocomplete-${autocompleteInstanceSeq}`;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_RESULTS);
  const loadCommands = options.loadCommands ?? defaultLoadCommands;
  const loadSkills = options.loadSkills ?? defaultLoadSkills;
  const findFiles = options.findFiles ?? defaultFindFiles;

  const menu = el("div", "slash-menu");
  menu.id = menuId;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Composer suggestions");

  const originalAttributes = new Map<string, string | null>();
  for (const name of [
    "role",
    "aria-autocomplete",
    "aria-expanded",
    "aria-controls",
    "aria-activedescendant",
    "aria-haspopup",
  ]) {
    originalAttributes.set(name, textarea.getAttribute(name));
  }
  textarea.setAttribute("role", "combobox");
  textarea.setAttribute("aria-autocomplete", "list");
  textarea.setAttribute("aria-expanded", "false");
  textarea.setAttribute("aria-haspopup", "listbox");

  const knownCommands = new Set<string>();
  let trigger: Trigger | null = null;
  let items: readonly ComposerAutocompleteItem[] = [];
  let activeIndex = -1;
  let open = false;
  let destroyed = false;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unregisterCloser: (() => void) | null = null;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function updateActive(): void {
    const nodes = menu.querySelectorAll<HTMLElement>("[role='option']");
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (!node) continue;
      const isActive = i === activeIndex;
      node.classList.toggle("is-active", isActive);
      node.setAttribute("aria-selected", isActive ? "true" : "false");
    }
    const active = activeIndex >= 0 ? (nodes[activeIndex] ?? null) : null;
    if (active) {
      textarea.setAttribute("aria-activedescendant", active.id);
      if (typeof active.scrollIntoView === "function") {
        active.scrollIntoView({ block: "nearest" });
      }
    } else {
      textarea.removeAttribute("aria-activedescendant");
    }
  }

  function positionMenu(): void {
    if (!menu.isConnected) return;
    const rect = textarea.getBoundingClientRect();
    const viewportWidth = Math.max(0, window.innerWidth || 480);
    const viewportHeight = Math.max(0, window.innerHeight || 640);
    const margin = 8;
    const gap = 6;

    const availableWidth = Math.max(160, viewportWidth - margin * 2);
    menu.style.maxWidth = `${Math.round(availableWidth)}px`;
    const width = clamp(menu.offsetWidth || 240, Math.min(200, availableWidth), availableWidth);

    const spaceAbove = Math.max(0, rect.top - margin - gap);
    const spaceBelow = Math.max(0, viewportHeight - rect.bottom - margin - gap);
    const placeAbove = spaceAbove >= 140 || spaceAbove >= spaceBelow;

    const left = clamp(rect.left, margin, Math.max(margin, viewportWidth - width - margin));
    menu.style.left = `${Math.round(left)}px`;

    if (placeAbove) {
      menu.style.top = "";
      menu.style.bottom = `${Math.round(viewportHeight - rect.top + gap)}px`;
      menu.style.maxHeight = `${Math.round(Math.max(96, Math.min(240, spaceAbove)))}px`;
    } else {
      menu.style.bottom = "";
      menu.style.top = `${Math.round(rect.bottom + gap)}px`;
      menu.style.maxHeight = `${Math.round(Math.max(96, Math.min(240, spaceBelow)))}px`;
    }
    menu.dataset["placement"] = placeAbove ? "up" : "down";
  }

  function buildOption(item: ComposerAutocompleteItem, index: number): HTMLElement {
    const option = el("div", "slash-menu-item");
    option.id = `${menuId}-option-${index}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.append(
      el("span", "slash-menu-label mono", item.kind === "command" ? `/${item.value}` : item.value),
    );
    if (item.hint) {
      option.append(el("span", "slash-menu-hint", item.hint));
    }
    option.append(el("span", "slash-menu-kind", item.kind));
    option.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      select(index);
    });
    option.addEventListener("click", (event) => {
      event.preventDefault();
      select(index);
    });
    option.addEventListener("pointerenter", () => {
      activeIndex = index;
      updateActive();
    });
    return option;
  }

  function renderItems(): void {
    open = true;
    menu.setAttribute(
      "aria-label",
      trigger?.mode === "command" ? "Slash commands" : "Workspace files and skills",
    );
    menu.replaceChildren(...items.map(buildOption));
    if (!menu.isConnected) getOverlayRoot().append(menu);
    if (!unregisterCloser) unregisterCloser = registerOverlayCloser(close);
    textarea.setAttribute("aria-expanded", "true");
    textarea.setAttribute("aria-controls", menuId);
    updateActive();
    positionMenu();
  }

  function setItems(next: readonly ComposerAutocompleteItem[]): void {
    if (destroyed) return;
    items = next;
    activeIndex = next.length > 0 ? 0 : -1;
    if (next.length === 0) {
      close();
      return;
    }
    renderItems();
  }

  function close(): void {
    open = false;
    trigger = null;
    items = [];
    activeIndex = -1;
    generation += 1;
    clearTimer();
    if (menu.isConnected) menu.remove();
    unregisterCloser?.();
    unregisterCloser = null;
    if (!destroyed) {
      textarea.setAttribute("aria-expanded", "false");
      textarea.removeAttribute("aria-controls");
      textarea.removeAttribute("aria-activedescendant");
    }
  }

  function select(index: number): void {
    const item = items[index];
    const current = trigger;
    if (!item || !current) return;
    const inserted = item.kind === "command" ? `/${item.value} ` : `@${item.value} `;
    const value = textarea.value;
    const nextValue = `${value.slice(0, current.start)}${inserted}${value.slice(current.end)}`;
    const caret = current.start + inserted.length;
    close();
    textarea.value = nextValue;
    textarea.setSelectionRange(caret, caret);
    textarea.focus();
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function moveActive(delta: number): void {
    if (items.length === 0) return;
    activeIndex = (activeIndex + delta + items.length) % items.length;
    updateActive();
  }

  async function load(requestGeneration: number, request: Trigger): Promise<void> {
    try {
      await loadItems(requestGeneration, request);
    } catch {
      if (destroyed || requestGeneration !== generation) return;
      setItems([]);
    }
  }

  async function loadItems(requestGeneration: number, request: Trigger): Promise<void> {
    const cwd = options.getCwd().trim();

    if (request.mode === "command") {
      const commands = await loadProviders(loadCommands, cwd);
      for (const command of commands) knownCommands.add(normalizeCommandName(command.name));
      if (destroyed || requestGeneration !== generation) return;
      const query = request.query.toLowerCase();
      const ranked = commands
        .filter((command) => query.length === 0 || command.name.toLowerCase().includes(query))
        .map((command) => ({
          command,
          rank: query.length > 0 && command.name.toLowerCase().startsWith(query) ? 0 : 1,
        }))
        .sort((a, b) => a.rank - b.rank || a.command.name.localeCompare(b.command.name))
        .slice(0, maxResults)
        .map((entry) => toCommandItem(entry.command));
      setItems(ranked);
      return;
    }

    if (!cwd) {
      setItems([]);
      return;
    }

    const [files, skills] = await Promise.all([
      findFiles(cwd, request.query),
      loadProviders(loadSkills, cwd),
    ]);
    if (destroyed || requestGeneration !== generation) return;

    const query = request.query.toLowerCase();
    const skillItems = skills
      .filter((skill) => matchesSuggestion(skill, query))
      .slice(0, maxResults)
      .map(toSkillItem);
    const remaining = Math.max(0, maxResults - skillItems.length);
    const fileItems: ComposerAutocompleteItem[] = files
      .filter((file) => typeof file === "string" && file.length > 0)
      .slice(0, remaining)
      .map((file) => ({ kind: "file", value: file }));
    setItems([...fileItems, ...skillItems]);
  }

  function sync(immediate = false): void {
    if (destroyed) return;
    const caret = textarea.selectionStart ?? textarea.value.length;
    const next = detectTrigger(textarea.value, caret);
    if (!next) {
      close();
      return;
    }
    const unchanged =
      trigger !== null &&
      trigger.mode === next.mode &&
      trigger.start === next.start &&
      trigger.end === next.end &&
      trigger.query === next.query;
    trigger = next;
    if (unchanged && open && items.length > 0) return;

    const requestGeneration = ++generation;
    clearTimer();
    const run = (): void => {
      void load(requestGeneration, next);
    };
    if (next.mode === "command" || immediate) run();
    else timer = setTimeout(run, debounceMs);
  }

  function handleKeyDown(event: KeyboardEvent): boolean {
    if (destroyed) return false;
    if (event.defaultPrevented) return false;
    if (event.isComposing || event.keyCode === 229) return false;
    if (event.key === "Escape") {
      if (!open && trigger === null) return false;
      close();
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (!open || items.length === 0) return false;
    switch (event.key) {
      case "ArrowDown":
        moveActive(1);
        break;
      case "ArrowUp":
        moveActive(-1);
        break;
      case "Enter":
      case "Tab":
        select(activeIndex);
        break;
      default:
        return false;
    }
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  const onInput = (event: Event): void => {
    if ("isComposing" in event && event.isComposing === true) return;
    sync();
  };
  const onClick = (): void => sync(true);
  const onBlur = (): void => close();
  const onKeyDown = (event: KeyboardEvent): void => {
    handleKeyDown(event);
  };
  const onViewportChange = (): void => {
    if (open) positionMenu();
  };

  textarea.addEventListener("input", onInput);
  textarea.addEventListener("click", onClick);
  textarea.addEventListener("blur", onBlur);
  textarea.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", onViewportChange);
  window.addEventListener("scroll", onViewportChange, true);

  // Warm the command cache so pressing Enter right after `/compact` still
  // routes through `run_command` instead of becoming a regular prompt.
  void loadProviders(loadCommands, options.getCwd().trim())
    .then((commands) => {
      for (const command of commands) knownCommands.add(normalizeCommandName(command.name));
    })
    .catch(() => undefined);

  function destroy(): void {
    if (destroyed) return;
    close();
    destroyed = true;
    clearTimer();
    textarea.removeEventListener("input", onInput);
    textarea.removeEventListener("click", onClick);
    textarea.removeEventListener("blur", onBlur);
    textarea.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("resize", onViewportChange);
    window.removeEventListener("scroll", onViewportChange, true);
    menu.remove();
    for (const [name, value] of originalAttributes) {
      if (value === null) textarea.removeAttribute(name);
      else textarea.setAttribute(name, value);
    }
  }

  function hasCommand(name: string): boolean {
    return knownCommands.has(normalizeCommandName(name));
  }

  return { destroy, handleKeyDown, hasCommand };
}
