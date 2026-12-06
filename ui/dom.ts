import type { SessionSummary } from "./types";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "summary",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

/**
 * Returns the focusable descendants of a container in DOM order.
 * Hidden subtrees (via the `hidden` attribute) and aria-hidden nodes are skipped.
 */
export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  return [...nodes].filter(
    (node) =>
      !node.hasAttribute("disabled") &&
      node.getAttribute("tabindex") !== "-1" &&
      !node.closest("[hidden]") &&
      node.getAttribute("aria-hidden") !== "true",
  );
}

/** Captures the currently focused element so focus can be restored when a dialog closes. */
export function captureActiveElement(): HTMLElement | null {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) return active;
  return null;
}

/** Restores focus to a previously captured element, if it is still in the document. */
export function restoreFocusTo(target: HTMLElement | null): void {
  if (target && target.isConnected) target.focus();
}

/** Moves focus to the first focusable descendant, or to the container itself as a fallback. */
export function focusFirstElement(container: HTMLElement): void {
  const focusables = getFocusableElements(container);
  const first = focusables[0];
  if (first) {
    first.focus();
    return;
  }
  if (!container.hasAttribute("tabindex")) container.setAttribute("tabindex", "-1");
  container.focus();
}

/**
 * Keeps Tab / Shift+Tab focus cycling inside a dialog container.
 * Returns true when the event was handled and default tabbing should be prevented.
 */
export function trapFocusWithin(event: KeyboardEvent, container: HTMLElement): boolean {
  if (event.key !== "Tab") return false;
  const active = document.activeElement;
  if (!active || !container.contains(active)) return false;

  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    if (!container.hasAttribute("tabindex")) container.setAttribute("tabindex", "-1");
    container.focus();
    return true;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1] ?? first;
  if (!first || !last) return false;

  const shouldWrap = active === container || (event.shiftKey ? active === first : active === last);
  if (!shouldWrap) return false;

  event.preventDefault();
  (event.shiftKey ? last : first).focus();
  return true;
}

function createStatusIcon(status: SessionSummary["status"]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("width", "10");
  svg.setAttribute("height", "10");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "status-icon");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");

  const path = document.createElementNS(ns, "path");
  if (status === "running") {
    path.setAttribute("d", "M6 2.5a3.5 3.5 0 1 1-3.5 3.5");
  } else if (status === "idle") {
    path.setAttribute("d", "M2.6 6.4 5 8.6 9.4 3.6");
  } else if (status === "failed") {
    path.setAttribute("d", "M3.2 3.2l5.6 5.6M8.8 3.2 3.2 8.8");
  } else {
    path.setAttribute("d", "M4.2 3.2v5.6M7.8 3.2v5.6");
  }
  svg.append(path);
  return svg;
}

export function createRefreshIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");

  const path1 = document.createElementNS(ns, "path");
  path1.setAttribute("d", "M21 12a9 9 0 1 1-2.64-6.36");
  const path2 = document.createElementNS(ns, "polyline");
  path2.setAttribute("points", "21 3 21 9 15 9");
  svg.append(path1, path2);
  return svg;
}

export function createSettingsIcon(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("class", "icon-svg");
  svg.setAttribute("aria-hidden", "true");

  const circle = document.createElementNS(ns, "circle");
  circle.setAttribute("cx", "12");
  circle.setAttribute("cy", "12");
  circle.setAttribute("r", "3");
  const path = document.createElementNS(ns, "path");
  path.setAttribute(
    "d",
    "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
  );
  svg.append(circle, path);
  return svg;
}

export function createStatusPill(status: SessionSummary["status"]): HTMLElement {
  const pill = el("span", `pill pill-${status}`);
  pill.append(createStatusIcon(status));
  if (status === "running") {
    pill.append(el("span", "status-dot"));
  }
  pill.append(document.createTextNode(status));
  return pill;
}

export function shortWorkspaceName(cwd: string): string {
  const normalized = cwd.replace(/\/+$/, "");
  const parts = normalized.split("/").filter((p) => p.length > 0);
  return parts[parts.length - 1] || normalized || "/";
}

export function disambiguatedWorkspaceLabel(cwd: string, allCwds: readonly string[]): string {
  const base = shortWorkspaceName(cwd);
  const duplicates = allCwds.filter((other) => shortWorkspaceName(other) === base);
  if (duplicates.length <= 1) return base;
  const parts = cwd
    .replace(/\/+$/, "")
    .split("/")
    .filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return base;
}

export function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

export function formatCostUsd(usd: number): string {
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

export async function copyTextReliable(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below for sandboxed iframes without Clipboard Permissions-Policy
  }

  const previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    ta.style.top = "0";
    document.body.append(ta);
    ta.focus();
    ta.select();
    const ok = typeof document.execCommand === "function" && document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  } finally {
    if (previousFocus && previousFocus.isConnected) {
      try {
        previousFocus.focus({ preventScroll: true });
      } catch {
        // ignore focus errors in sandboxed iframes
      }
    }
  }
}

export function copyToClipboard(text: string, btn: HTMLButtonElement, defaultLabel: string): void {
  void copyTextReliable(text).then((ok) => {
    btn.textContent = ok ? "Copied!" : "Copy failed";
    setTimeout(() => {
      if (btn.isConnected) btn.textContent = defaultLabel;
    }, 1_400);
  });
}

export function renderDiffPatch(patch: string): HTMLElement {
  const pre = el("pre", "diff-patch mono");
  const lines = patch.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    let cls = "diff-line";
    if (line.startsWith("+") && !line.startsWith("+++")) cls += " diff-add";
    else if (line.startsWith("-") && !line.startsWith("---")) cls += " diff-del";
    else if (line.startsWith("@@")) cls += " diff-hunk";
    const span = el("span", cls, i < lines.length - 1 ? `${line}\n` : line);
    pre.append(span);
  }
  return pre;
}

export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.round(diffHr / 24)}d ago`;
}
