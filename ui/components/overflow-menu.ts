import { el } from "../dom";
import { openPopover } from "./popover";

export interface OverflowMenuItem {
  readonly label: string;
  readonly danger?: boolean;
  readonly hidden?: boolean;
  readonly onSelect: () => void;
}

export interface OverflowButtonOptions {
  readonly placement?: "down" | "up";
  readonly ariaLabel?: string;
}

export function buildOverflowButton(
  items: readonly OverflowMenuItem[],
  options: OverflowButtonOptions = {},
): HTMLButtonElement {
  const btn = el("button", "btn btn-sm btn-ghost btn-icon", "⋯");
  btn.type = "button";
  btn.setAttribute("aria-label", options.ariaLabel ?? "More actions");
  btn.title = options.ariaLabel ?? "More actions";

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const visible = items.filter((i) => !i.hidden);
    if (visible.length === 0) return;

    const menu = el("div", "menu");
    menu.setAttribute("role", "menu");
    let closePopover: () => void = () => {};

    for (const item of visible) {
      const mi = el("button", item.danger ? "menu-item menu-item-danger" : "menu-item", item.label);
      mi.type = "button";
      mi.setAttribute("role", "menuitem");
      mi.addEventListener("click", (e) => {
        e.stopPropagation();
        closePopover();
        item.onSelect();
      });
      menu.append(mi);
    }

    closePopover = openPopover(btn, menu, { placement: options.placement ?? "down" });
  });

  return btn;
}
