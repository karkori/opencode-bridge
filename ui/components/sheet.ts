import {
  captureActiveElement,
  el,
  focusFirstElement,
  restoreFocusTo,
  trapFocusWithin,
} from "../dom";
import { getOverlayRoot, registerOverlayCloser } from "./overlay";

export interface SheetOptions {
  readonly title: string;
  readonly body: HTMLElement;
  readonly actions?: readonly HTMLElement[];
}

let sheetCounter = 0;

export function openSheet(options: SheetOptions): () => void {
  const root = getOverlayRoot();
  const previousFocus = captureActiveElement();
  const backdrop = el("div", "sheet-backdrop");
  const sheet = el("div", "sheet");
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.setAttribute("tabindex", "-1");

  sheetCounter += 1;
  const titleId = `sheet-title-${sheetCounter}`;
  sheet.setAttribute("aria-labelledby", titleId);

  const header = el("div", "sheet-header");
  const title = el("div", "sheet-title", options.title);
  title.id = titleId;
  header.append(title);

  const closeBtn = el("button", "btn btn-sm btn-ghost btn-icon", "✕");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close");
  header.append(closeBtn);

  const bodyWrap = el("div", "sheet-body");
  bodyWrap.append(options.body);

  sheet.append(header, bodyWrap);

  if (options.actions && options.actions.length > 0) {
    const actionsWrap = el("div", "sheet-actions");
    actionsWrap.append(...options.actions);
    sheet.append(actionsWrap);
  }

  backdrop.append(sheet);
  root.append(backdrop);
  focusFirstElement(sheet);

  let closed = false;
  let unregister = () => {};

  const close = (): void => {
    if (closed) return;
    closed = true;
    unregister();
    document.removeEventListener("keydown", onKeyDown, true);
    backdrop.remove();
    restoreFocusTo(previousFocus);
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      close();
      return;
    }
    trapFocusWithin(ev, sheet);
  };

  closeBtn.addEventListener("click", close);
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) close();
  });

  unregister = registerOverlayCloser(close);
  document.addEventListener("keydown", onKeyDown, true);

  return close;
}
