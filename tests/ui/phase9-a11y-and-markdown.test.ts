// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearMarkdownCache,
  getMarkdownCacheStats,
  renderMarkdown,
} from "../../ui/components/markdown";
import { buildOverflowButton } from "../../ui/components/overflow-menu";
import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import { openPopover } from "../../ui/components/popover";
import { openSheet } from "../../ui/components/sheet";
import { showToast } from "../../ui/components/toast";
import { createStatusPill } from "../../ui/dom";

const initialViewport = { width: window.innerWidth, height: window.innerHeight };

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

function keydown(key: string, options: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

describe("phase 9.2 markdown performance and rendering", () => {
  beforeEach(() => {
    clearMarkdownCache();
    document.body.replaceChildren();
  });

  afterEach(() => {
    clearMarkdownCache();
    document.body.replaceChildren();
  });

  it("parses adversarial unclosed delimiters in linear time", () => {
    const brackets = "[".repeat(20_000);
    let start = performance.now();
    const bracketDoc = renderMarkdown(brackets);
    let elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(200);
    expect(bracketDoc.textContent).toBe(brackets);

    // An unclosed backtick followed by a long remainder must not rescan the rest
    // of the block for each delimiter candidate.
    const unclosedTick = `\`${"a".repeat(10_000)}`;
    start = performance.now();
    const tickDoc = renderMarkdown(unclosedTick);
    elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(200);
    expect(tickDoc.textContent).toBe(unclosedTick);

    // Consecutive backticks pair into inline code spans without quadratic scans.
    const paired = renderMarkdown(`x${"`".repeat(100)}`);
    expect(paired.querySelectorAll("code.md-code")).toHaveLength(50);
  });

  it("nests unordered and ordered lists by indentation depth", () => {
    const md = renderMarkdown(["- a", "  - b", "    - c", "- d"].join("\n"));
    const rootList = md.querySelector("ul");
    expect(rootList).not.toBeNull();

    const topItems = [...(rootList?.children ?? [])];
    expect(topItems).toHaveLength(2);
    expect(topItems[0]?.textContent).toContain("a");
    expect(topItems[1]?.textContent).toBe("d");

    const firstNested = topItems[0]?.querySelector("ul");
    expect(firstNested).not.toBeNull();
    expect(firstNested?.querySelector("li")?.textContent).toContain("b");

    const secondNested = firstNested?.querySelector("ul");
    expect(secondNested).not.toBeNull();
    expect(secondNested?.querySelector("li")?.textContent).toContain("c");
    expect(rootList?.querySelectorAll("li")).toHaveLength(4);

    const ordered = renderMarkdown(["1. one", "   1. two", "2. three"].join("\n"));
    const rootOrdered = ordered.querySelector("ol");
    expect(rootOrdered?.children).toHaveLength(2);
    expect(rootOrdered?.querySelector("ol")?.textContent).toBe("two");
  });

  it("parses tables with escaped pipes, alignment, and ragged rows", () => {
    const md = renderMarkdown(
      ["Intro line", "| A \\| B | C |", "| :--- | ---: |", "| 1 | 2 |", "| only |"].join("\n"),
    );

    expect(md.querySelectorAll("p")).toHaveLength(1);
    const table = md.querySelector("table.md-table");
    expect(table).not.toBeNull();

    const headers = [...(table?.querySelectorAll("th") ?? [])];
    expect(headers.map((h) => h.textContent)).toEqual(["A | B", "C"]);
    expect(headers[0]?.style.textAlign).toBe("left");
    expect(headers[1]?.style.textAlign).toBe("right");

    const rows = [...(table?.querySelectorAll("tbody tr") ?? [])];
    expect(rows).toHaveLength(2);
    expect(rows[0]?.children).toHaveLength(2);
    expect(rows[1]?.children[1]?.textContent).toBe("");
  });

  it("blocks javascript: links and raw HTML while allowing http(s) links", () => {
    const onLink = vi.fn();
    const md = renderMarkdown(
      "[safe](https://example.com/x) [bad](javascript:alert(1)) <img src=x onerror=alert(1)>",
      { onLink },
    );

    expect(md.querySelector("img")).toBeNull();
    const links = [...md.querySelectorAll("a")];
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute("href")).toBe("https://example.com/x");
    links[0]?.click();
    expect(onLink).toHaveBeenCalledWith("https://example.com/x");

    expect(md.textContent).toContain("[bad](javascript:alert(1))");
    expect(md.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("memoizes blocks and rebinds link handlers on cache hits", () => {
    const source = "## Title\n\nBody **bold**\n\n- one\n- two";
    const first = renderMarkdown(source);
    expect(first.querySelector("strong")?.textContent).toBe("bold");

    const initial = getMarkdownCacheStats();
    expect(initial.misses).toBe(3);
    expect(initial.hits).toBe(0);
    expect(initial.size).toBe(3);

    const second = renderMarkdown(source);
    const cached = getMarkdownCacheStats();
    expect(cached.hits).toBe(3);
    expect(cached.misses).toBe(3);
    expect(cached.size).toBe(3);
    expect(second.textContent).toBe(first.textContent);
    expect(second.querySelector("h2")).not.toBe(first.querySelector("h2"));

    clearMarkdownCache();
    const firstHandler = vi.fn();
    renderMarkdown("[x](https://example.com)", { onLink: firstHandler });
    const secondHandler = vi.fn();
    const linkDoc = renderMarkdown("[x](https://example.com)", { onLink: secondHandler });
    expect(getMarkdownCacheStats().hits).toBe(1);
    linkDoc.querySelector("a")?.click();
    expect(secondHandler).toHaveBeenCalledWith("https://example.com");
    expect(firstHandler).not.toHaveBeenCalled();
  });

  it("caps the block cache with LRU eviction", () => {
    clearMarkdownCache();
    for (let i = 0; i < 300; i += 1) {
      renderMarkdown(`Block ${i}`);
    }
    expect(getMarkdownCacheStats().size).toBe(256);
  });
});

describe("phase 9.2 focus management and ARIA", () => {
  beforeEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
  });

  afterEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
    setViewport(initialViewport.width, initialViewport.height);
  });

  it("moves focus into popovers, traps Tab, and restores the trigger", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.append(trigger);
    trigger.focus();

    const content = document.createElement("div");
    const first = document.createElement("button");
    first.textContent = "First";
    const last = document.createElement("button");
    last.textContent = "Last";
    content.append(first, last);

    const close = openPopover(trigger, content);
    const pop = getOverlayRoot().querySelector<HTMLElement>(".popover");
    expect(pop).not.toBeNull();
    expect(pop?.getAttribute("role")).toBe("dialog");
    expect(pop?.getAttribute("aria-label")).toBe("Open");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(first);

    last.focus();
    document.dispatchEvent(keydown("Tab"));
    expect(document.activeElement).toBe(first);

    first.focus();
    document.dispatchEvent(keydown("Tab", { shiftKey: true }));
    expect(document.activeElement).toBe(last);

    close();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(getOverlayRoot().querySelector(".popover")).toBeNull();

    const plain = document.createElement("div");
    plain.textContent = "Plain";
    const closePlain = openPopover(trigger, plain);
    const plainPop = getOverlayRoot().querySelector<HTMLElement>(".popover");
    expect(document.activeElement).toBe(plainPop);
    closePlain();

    openPopover(trigger, plain);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    document.dispatchEvent(keydown("Escape"));
    expect(getOverlayRoot().querySelector(".popover")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("flips and clamps popovers inside a narrow 320px pane", () => {
    setViewport(320, 480);
    const trigger = document.createElement("button");
    trigger.textContent = "Filters";
    document.body.append(trigger);

    trigger.getBoundingClientRect = () => rect(300, 400, 20, 30);
    const content = document.createElement("div");
    content.textContent = "Body";
    const close = openPopover(trigger, content, { placement: "down" });

    const pop = getOverlayRoot().querySelector<HTMLElement>(".popover");
    expect(pop).not.toBeNull();
    const left = Number.parseFloat(pop?.style.left ?? "");
    const top = Number.parseFloat(pop?.style.top ?? "");
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left).toBeLessThanOrEqual(92);
    expect(top).toBeLessThan(400);
    expect(pop?.dataset.placement).toBe("up");
    expect(pop?.style.maxWidth).toBe("304px");
    close();

    trigger.getBoundingClientRect = () => rect(300, 8, 20, 30);
    const closeFlipped = openPopover(trigger, content, { placement: "up" });
    const flipped = getOverlayRoot().querySelector<HTMLElement>(".popover");
    expect(flipped?.dataset.placement).toBe("down");
    expect(Number.parseFloat(flipped?.style.top ?? "")).toBeGreaterThanOrEqual(8);
    closeFlipped();
  });

  it("traps focus in the sheet dialog and restores the trigger", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Open sheet";
    document.body.append(trigger);
    trigger.focus();

    const body = document.createElement("div");
    const input = document.createElement("input");
    body.append(input);
    const action = document.createElement("button");
    action.textContent = "Save";

    const close = openSheet({ title: "Settings", body, actions: [action] });
    const sheet = getOverlayRoot().querySelector<HTMLElement>(".sheet");
    expect(sheet).not.toBeNull();
    expect(sheet?.getAttribute("role")).toBe("dialog");
    expect(sheet?.getAttribute("aria-modal")).toBe("true");

    const labelledBy = sheet?.getAttribute("aria-labelledby") ?? "";
    expect(labelledBy).not.toBe("");
    expect(document.getElementById(labelledBy)?.textContent).toBe("Settings");
    expect(sheet?.contains(document.activeElement)).toBe(true);

    const closeBtn = sheet?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    expect(closeBtn).not.toBeNull();

    action.focus();
    document.dispatchEvent(keydown("Tab"));
    expect(document.activeElement).toBe(closeBtn);

    closeBtn?.focus();
    document.dispatchEvent(keydown("Tab", { shiftKey: true }));
    expect(document.activeElement).toBe(action);

    close();
    expect(getOverlayRoot().querySelector(".sheet")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("supports roving keyboard navigation in the overflow menu", () => {
    const onSelect = vi.fn();
    const trigger = buildOverflowButton([
      { label: "One", onSelect },
      { label: "Two", onSelect },
      { label: "Three", onSelect },
    ]);
    document.body.append(trigger);

    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const menu = getOverlayRoot().querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    expect(items).toHaveLength(3);
    expect(document.activeElement).toBe(items[0]);

    items[0]?.dispatchEvent(keydown("ArrowDown"));
    expect(document.activeElement).toBe(items[1]);
    items[1]?.dispatchEvent(keydown("ArrowDown"));
    expect(document.activeElement).toBe(items[2]);
    items[2]?.dispatchEvent(keydown("ArrowDown"));
    expect(document.activeElement).toBe(items[0]);
    items[0]?.dispatchEvent(keydown("ArrowUp"));
    expect(document.activeElement).toBe(items[2]);
    items[2]?.dispatchEvent(keydown("Home"));
    expect(document.activeElement).toBe(items[0]);
    items[0]?.dispatchEvent(keydown("End"));
    expect(document.activeElement).toBe(items[2]);

    items[2]?.dispatchEvent(keydown("Escape"));
    expect(getOverlayRoot().querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    trigger.click();
    const reopened = [
      ...(getOverlayRoot().querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
    ];
    reopened[0]?.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(getOverlayRoot().querySelector(".popover")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("announces toasts through a polite status live region", () => {
    showToast("Saved!");
    const toastRoot = getOverlayRoot().querySelector<HTMLElement>(".toast-root");
    expect(toastRoot?.getAttribute("role")).toBe("status");
    expect(toastRoot?.getAttribute("aria-live")).toBe("polite");
    expect(toastRoot?.getAttribute("aria-atomic")).toBe("true");
    expect(toastRoot?.querySelector(".toast")?.textContent).toBe("Saved!");

    showToast("Oops", "error");
    expect(getOverlayRoot().querySelector(".toast-error")?.textContent).toBe("Oops");
  });

  it("adds hidden status icons so state is not conveyed by color alone", () => {
    const running = createStatusPill("running");
    expect(running.className).toBe("pill pill-running");
    expect(running.textContent).toBe("running");
    expect(running.querySelector("svg.status-icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(running.querySelector(".status-dot")).not.toBeNull();

    for (const status of ["idle", "failed", "interrupted"] as const) {
      const pill = createStatusPill(status);
      expect(pill.className).toBe(`pill pill-${status}`);
      expect(pill.textContent).toBe(status);
      expect(pill.querySelector("svg.status-icon")?.getAttribute("aria-hidden")).toBe("true");
      expect(pill.querySelector(".status-dot")).toBeNull();
    }
  });
});
