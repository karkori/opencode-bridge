// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCollapsible } from "../../ui/components/collapsible";
import { reconcileKeyed } from "../../ui/components/keyed-list";
import { renderMarkdown } from "../../ui/components/markdown";
import { buildOverflowButton } from "../../ui/components/overflow-menu";
import { closeAllOverlays, getOverlayRoot } from "../../ui/components/overlay";
import { openPopover } from "../../ui/components/popover";
import { openSheet } from "../../ui/components/sheet";
import { showToast } from "../../ui/components/toast";

describe("ui foundation components", () => {
  afterEach(() => {
    closeAllOverlays();
    document.body.replaceChildren();
  });

  it("renders markdown safely without innerHTML and blocks unsafe tags/links", () => {
    const onLink = vi.fn();
    const md = renderMarkdown(
      [
        "# Title",
        "",
        "Text with **bold**, *em*, `code`, [site](https://example.com), and [js](javascript:alert(1)).",
        "",
        "<img src=x onerror=alert(1)>",
        "",
        "- item 1",
        "  - subitem",
        "",
        "| Col1 | Col2 |",
        "| --- | --- |",
        "| A | B |",
        "",
        "```ts",
        "const x = 1;",
        "```",
      ].join("\n"),
      { onLink },
    );

    expect(md.querySelector("img")).toBeNull();
    expect(md.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(md.querySelector("h1")?.textContent).toBe("Title");
    expect(md.querySelector("strong")?.textContent).toBe("bold");
    expect(md.querySelector("em")?.textContent).toBe("em");
    expect(md.querySelector("code.md-code")?.textContent).toBe("code");
    expect(md.querySelectorAll("a")).toHaveLength(1);
    const link = md.querySelector("a")!;
    link.click();
    expect(onLink).toHaveBeenCalledWith("https://example.com");
    expect(md.querySelector("table.md-table")).not.toBeNull();
    expect(md.querySelector("pre.md-pre")?.textContent).toBe("const x = 1;");
  });

  it("reconcileKeyed preserves unchanged DOM nodes and updates changed ones", () => {
    const container = document.createElement("div");
    document.body.append(container);

    const items1 = [
      { id: "a", v: 1 },
      { id: "b", v: 1 },
    ];
    reconcileKeyed(
      container,
      items1,
      (x) => x.id,
      (x) => `${x.v}`,
      (x) => {
        const d = document.createElement("div");
        d.textContent = `${x.id}:${x.v}`;
        return d;
      },
    );

    const nodeA = container.children[0]!;
    const nodeB = container.children[1]!;

    const items2 = [
      { id: "b", v: 2 },
      { id: "a", v: 1 },
    ];
    reconcileKeyed(
      container,
      items2,
      (x) => x.id,
      (x) => `${x.v}`,
      (x) => {
        const d = document.createElement("div");
        d.textContent = `${x.id}:${x.v}`;
        return d;
      },
    );

    expect(container.children[0]).not.toBe(nodeB);
    expect(container.children[0]?.textContent).toBe("b:2");
    expect(container.children[1]).toBe(nodeA);
  });

  it("buildCollapsible lazily builds body on open and persists state in openSet", () => {
    const openSet = new Set<string>();
    const buildBody = vi.fn(() => {
      const div = document.createElement("div");
      div.textContent = "lazy body";
      return div;
    });

    const details = buildCollapsible("k1", "Summary", buildBody, openSet);
    expect(details.open).toBe(false);
    expect(buildBody).not.toHaveBeenCalled();

    details.open = true;
    details.dispatchEvent(new Event("toggle"));
    expect(openSet.has("k1")).toBe(true);
    expect(buildBody).toHaveBeenCalledTimes(1);
    expect(details.textContent).toContain("lazy body");
  });

  it("popover, overflow menu, sheet, and toast render in #overlay-root and clean up", () => {
    const anchor = document.createElement("button");
    document.body.append(anchor);

    const popContent = document.createElement("div");
    popContent.textContent = "Pop";
    const closePop = openPopover(anchor, popContent);
    expect(getOverlayRoot().querySelector(".popover")?.textContent).toBe("Pop");
    closePop();
    expect(getOverlayRoot().querySelector(".popover")).toBeNull();

    const parentClick = vi.fn();
    const itemClick = vi.fn();
    const parent = document.createElement("div");
    parent.addEventListener("click", parentClick);
    const overflow = buildOverflowButton([
      { label: "Hidden", hidden: true, onSelect: vi.fn() },
      { label: "Action", onSelect: itemClick },
    ]);
    parent.append(overflow);
    document.body.append(parent);

    overflow.click();
    expect(parentClick).not.toHaveBeenCalled();
    const menuItems = getOverlayRoot().querySelectorAll(".menu-item");
    expect(menuItems).toHaveLength(1);
    (menuItems[0] as HTMLButtonElement).click();
    expect(itemClick).toHaveBeenCalledTimes(1);

    const sheetBody = document.createElement("div");
    sheetBody.textContent = "Sheet body";
    const closeSheet = openSheet({ title: "My Sheet", body: sheetBody });
    expect(getOverlayRoot().querySelector(".sheet")?.textContent).toContain("My Sheet");
    closeSheet();
    expect(getOverlayRoot().querySelector(".sheet")).toBeNull();

    showToast("Saved!");
    expect(getOverlayRoot().querySelector(".toast")?.textContent).toBe("Saved!");
  });
});
