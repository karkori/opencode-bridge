import { el } from "../dom";
import { getOverlayRoot, registerOverlayCloser } from "./overlay";

export interface PopoverOptions {
  readonly placement?: "down" | "up";
}

export function openPopover(
  anchor: HTMLElement,
  content: HTMLElement,
  options: PopoverOptions = {},
): () => void {
  const placement = options.placement ?? "down";
  const root = getOverlayRoot();

  const pop = el("div", "popover");
  pop.setAttribute("role", "dialog");
  pop.append(content);
  root.append(pop);

  const rect = anchor.getBoundingClientRect();
  const vw = window.innerWidth || 500;
  const vh = window.innerHeight || 600;
  const popWidth = Math.min(360, Math.max(180, pop.offsetWidth || 220));
  const left = Math.max(8, Math.min(rect.left, vw - popWidth - 8));

  pop.style.left = `${left}px`;
  if (placement === "up") {
    pop.style.bottom = `${Math.max(8, vh - rect.top + 4)}px`;
  } else {
    pop.style.top = `${Math.min(vh - 40, rect.bottom + 4)}px`;
  }

  let closed = false;
  let unregister = () => {};

  const close = (): void => {
    if (closed) return;
    closed = true;
    unregister();
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    pop.remove();
  };

  const onDocPointerDown = (ev: Event): void => {
    const target = ev.target as Node | null;
    if (!target) return;
    if (pop.contains(target) || anchor.contains(target)) return;
    close();
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.stopPropagation();
      close();
    }
  };

  unregister = registerOverlayCloser(close);
  // Defer pointer listener to next microtask so the opening click does not immediately close it
  queueMicrotask(() => {
    if (closed) return;
    document.addEventListener("pointerdown", onDocPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
  });

  return close;
}
