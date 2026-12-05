import {
  captureActiveElement,
  el,
  focusFirstElement,
  restoreFocusTo,
  trapFocusWithin,
} from "../dom";
import { getOverlayRoot, registerOverlayCloser } from "./overlay";

export interface PopoverOptions {
  readonly placement?: "down" | "up";
  readonly ariaLabel?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Positions a fixed popover inside the current viewport.
 * Flips vertically when there is not enough room and clamps horizontally so it
 * never clips off-screen in narrow (320px) side panes.
 */
function positionPopover(pop: HTMLElement, anchorRect: DOMRect, preferred: "down" | "up"): void {
  const vw = Math.max(0, window.innerWidth || 500);
  const vh = Math.max(0, window.innerHeight || 600);
  const margin = 8;
  const gap = 4;

  const maxWidth = Math.max(160, vw - margin * 2);
  pop.style.maxWidth = `${Math.round(maxWidth)}px`;
  const measuredWidth = pop.offsetWidth || 220;
  const popWidth = clamp(measuredWidth, Math.min(180, maxWidth), maxWidth);

  const popHeight = clamp(pop.offsetHeight || 160, 80, Math.max(80, vh - margin * 2));

  const maxLeft = Math.max(margin, vw - popWidth - margin);
  const left = clamp(anchorRect.left, margin, maxLeft);

  const spaceBelow = vh - anchorRect.bottom - margin;
  const spaceAbove = anchorRect.top - margin;
  let side: "down" | "up";
  if (preferred === "down") {
    side = spaceBelow >= popHeight || spaceBelow >= spaceAbove ? "down" : "up";
  } else {
    side = spaceAbove >= popHeight || spaceAbove >= spaceBelow ? "up" : "down";
  }

  const rawTop = side === "down" ? anchorRect.bottom + gap : anchorRect.top - popHeight - gap;
  const maxTop = Math.max(margin, vh - popHeight - margin);
  const top = clamp(rawTop, margin, maxTop);

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
  pop.style.bottom = "";
  pop.dataset.placement = side;
}

export function openPopover(
  anchor: HTMLElement,
  content: HTMLElement,
  options: PopoverOptions = {},
): () => void {
  const placement = options.placement ?? "down";
  const root = getOverlayRoot();
  const previousFocus = captureActiveElement();

  const label =
    options.ariaLabel ?? anchor.getAttribute("aria-label") ?? anchor.textContent?.trim() ?? "";
  const pop = el("div", "popover");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", label || "Popover");
  pop.setAttribute("tabindex", "-1");
  pop.append(content);
  root.append(pop);

  if (!anchor.hasAttribute("aria-haspopup")) {
    anchor.setAttribute("aria-haspopup", "dialog");
  }
  anchor.setAttribute("aria-expanded", "true");

  positionPopover(pop, anchor.getBoundingClientRect(), placement);
  focusFirstElement(pop);

  let closed = false;
  let unregister = () => {};

  const close = (): void => {
    if (closed) return;
    closed = true;
    unregister();
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onDocKeyDown, true);
    pop.remove();
    anchor.setAttribute("aria-expanded", "false");
    restoreFocusTo(previousFocus);
  };

  const onDocPointerDown = (ev: Event): void => {
    const target = ev.target as Node | null;
    if (!target) return;
    if (pop.contains(target) || anchor.contains(target)) return;
    close();
  };

  const onDocKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }
    trapFocusWithin(ev, pop);
  };

  unregister = registerOverlayCloser(close);
  document.addEventListener("keydown", onDocKeyDown, true);
  // Defer pointer listener to next microtask so the opening click does not immediately close it
  queueMicrotask(() => {
    if (closed) return;
    document.addEventListener("pointerdown", onDocPointerDown, true);
  });

  return close;
}
