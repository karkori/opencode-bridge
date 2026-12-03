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

export function createStatusPill(status: SessionSummary["status"]): HTMLElement {
  const pill = el("span", `pill pill-${status}`);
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
  }
}

export function copyToClipboard(text: string, btn: HTMLButtonElement, defaultLabel: string): void {
  void copyTextReliable(text).then((ok) => {
    if (!ok) return;
    btn.textContent = "Copied!";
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
