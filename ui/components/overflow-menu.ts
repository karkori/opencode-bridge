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

function getMenuItems(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].filter(
    (item) => !item.hasAttribute("disabled"),
  );
}

export function buildOverflowButton(
  items: readonly OverflowMenuItem[],
  options: OverflowButtonOptions = {},
): HTMLButtonElement {
  const btn = el("button", "btn btn-sm btn-ghost btn-icon", "⋯");
  btn.type = "button";
  btn.setAttribute("aria-label", options.ariaLabel ?? "More actions");
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  btn.title = options.ariaLabel ?? "More actions";

  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const visible = items.filter((i) => !i.hidden);
    if (visible.length === 0) return;

    // Guarantee the trigger owns focus so it is captured and restored on close.
    btn.focus();

    const menu = el("div", "menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", options.ariaLabel ?? "Actions");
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

    const handleMenuKeyDown = (event: KeyboardEvent): void => {
      const menuItems = getMenuItems(menu);
      if (menuItems.length === 0) return;

      const activeIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      let nextIndex: number;
      switch (event.key) {
        case "ArrowDown":
          nextIndex = activeIndex < 0 ? 0 : (activeIndex + 1) % menuItems.length;
          break;
        case "ArrowUp":
          nextIndex = activeIndex <= 0 ? menuItems.length - 1 : activeIndex - 1;
          break;
        case "Home":
          nextIndex = 0;
          break;
        case "End":
          nextIndex = menuItems.length - 1;
          break;
        case "Escape":
          event.preventDefault();
          event.stopPropagation();
          closePopover();
          btn.focus();
          return;
        default:
          return;
      }

      event.preventDefault();
      event.stopPropagation();
      menuItems[nextIndex]?.focus();
    };
    menu.addEventListener("keydown", handleMenuKeyDown);

    const popoverClose = openPopover(btn, menu, {
      placement: options.placement ?? "down",
      ariaLabel: options.ariaLabel ?? "Actions",
    });
    closePopover = () => {
      popoverClose();
      btn.setAttribute("aria-expanded", "false");
      if (btn.isConnected) btn.focus();
    };
  });

  return btn;
}
