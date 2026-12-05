import { el } from "../dom";

export interface ViewHeaderOptions {
  readonly title: string;
  readonly backLabel: string;
  readonly onBack: () => void;
  readonly subtitle?: string;
  readonly titleClassName?: string;
  readonly actions?: readonly HTMLElement[];
}

/**
 * Standard header for secondary views (Settings, New Session, chat fallback).
 * Always renders an explicit Back control with a contextual accessible name.
 */
export function buildViewHeader(options: ViewHeaderOptions): HTMLElement {
  const header = el("div", "view-header");

  const top = el("div", "view-header-top");
  const backBtn = el("button", "btn btn-sm btn-ghost view-header-back", "← Back");
  backBtn.type = "button";
  backBtn.title = options.backLabel;
  backBtn.setAttribute("aria-label", options.backLabel);
  backBtn.addEventListener("click", options.onBack);
  top.append(backBtn);

  if (options.actions && options.actions.length > 0) {
    const actions = el("div", "view-header-actions");
    actions.append(...options.actions);
    top.append(actions);
  }

  const text = el("div", "view-header-text");
  const title = el("h2", options.titleClassName ?? "view-header-title", options.title);
  text.append(title);
  if (options.subtitle) {
    text.append(el("div", "view-header-subtitle muted", options.subtitle));
  }

  header.append(top, text);
  return header;
}
