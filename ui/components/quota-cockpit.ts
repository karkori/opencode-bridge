import { el, formatCompactTokens, formatCostUsd } from "../dom";
import type { CompactTokenUsage, CompactUsageMeter, ModelsData, SessionStatusData } from "../types";
import { openSheet } from "./sheet";
import { showToast } from "./toast";

export interface QuotaCockpitOptions {
  readonly detail: SessionStatusData;
  readonly modelsData?: ModelsData | null;
  readonly onCompact?: () => boolean | void | Promise<boolean | void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function buildTokenRow(label: string, value: string, emphasize = false): HTMLElement {
  const row = el("div", "row");
  row.append(el("span", emphasize ? "title-text" : "muted", label), el("span", "mono", value));
  return row;
}

function resolveContextLimit(
  model: string | undefined,
  modelsData: ModelsData | null | undefined,
): number | null {
  if (!model || !modelsData) return null;
  const baseModel = model.split("#")[0] ?? model;
  const bareModel = baseModel.includes("/")
    ? baseModel.slice(baseModel.lastIndexOf("/") + 1)
    : baseModel;
  const found = modelsData.models.find(
    (entry) =>
      entry.model === model ||
      entry.model === baseModel ||
      entry.model === bareModel ||
      entry.model.endsWith(`/${bareModel}`),
  );
  if (!found || found.context_limit <= 0) return null;
  return found.context_limit;
}

function totalTokens(tokens: CompactTokenUsage | undefined): number {
  if (!tokens) return 0;
  if (tokens.total > 0) return tokens.total;
  return (
    tokens.input +
    tokens.output +
    tokens.reasoning +
    (tokens.cache_read ?? 0) +
    (tokens.cache_write ?? 0)
  );
}

function formatResetAt(iso: string): string {
  const timestamp = Date.parse(iso);
  if (Number.isNaN(timestamp)) return iso;
  const deltaMinutes = Math.max(0, Math.round((timestamp - Date.now()) / 60_000));
  if (deltaMinutes <= 0) return "soon";
  if (deltaMinutes < 60) return `${deltaMinutes}m`;
  const hours = Math.floor(deltaMinutes / 60);
  const minutes = deltaMinutes % 60;
  if (hours < 48) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function buildMeter(label: string, meter: CompactUsageMeter): HTMLElement {
  const wrap = el("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "3px";

  const top = el("div", "row");
  const left = el("div", "inline-bar");
  left.append(el("span", "title-text", label));
  if (meter.limited) left.append(el("span", "pill pill-failed", "limit reached"));
  top.append(left, el("span", "mono muted", `${Math.round(meter.percent)}%`));

  const percent = clampPercent(meter.percent);
  const bar = el("div", "ctx-bar");
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", `${label} usage limit`);
  bar.setAttribute("aria-valuemin", "0");
  bar.setAttribute("aria-valuemax", "100");
  bar.setAttribute("aria-valuenow", String(Math.round(percent)));
  bar.setAttribute("aria-valuetext", `${Math.round(meter.percent)} percent used`);
  const fill = el("div", "ctx-fill");
  fill.style.width = `${percent}%`;
  if (meter.limited || percent >= 95) fill.classList.add("is-danger");
  else if (percent >= 80) fill.classList.add("is-warn");
  bar.append(fill);

  const reset = el("div", "muted", `Resets in ${formatResetAt(meter.resets_at)}`);
  reset.title = `Resets at ${meter.resets_at}`;

  wrap.append(top, bar, reset);
  return wrap;
}

/**
 * Opens a read-only Context & Quota Cockpit for the active session. The only
 * mutating action is the explicit, user-triggered compact callback.
 */
export function openQuotaCockpit(options: QuotaCockpitOptions): () => void {
  const { detail, modelsData, onCompact } = options;
  const tokens = detail.tokens;
  const total = totalTokens(tokens);
  const contextLimit = resolveContextLimit(detail.model, modelsData);
  const cacheRead = tokens?.cache_read ?? 0;
  const promptTokens = (tokens?.input ?? 0) + cacheRead;
  const cacheHitPercent =
    cacheRead > 0 && promptTokens > 0 ? Math.round((cacheRead / promptTokens) * 100) : null;

  const body = el("div");
  body.style.display = "flex";
  body.style.flexDirection = "column";
  body.style.gap = "10px";

  const sessionCard = el("div", "card");
  const sessionTop = el("div", "row");
  sessionTop.append(
    el("span", "title-text", detail.title),
    el("span", `pill pill-${detail.status}`, detail.status),
  );
  sessionCard.append(sessionTop);
  const modelLabel = [detail.model, detail.agent].filter((value) => Boolean(value)).join(" · ");
  sessionCard.append(el("div", "muted mono", modelLabel || "Model inherited from defaults"));
  sessionCard.append(el("div", "muted mono", detail.cwd));
  sessionCard.append(el("div", "muted mono", detail.session_id));

  const tokensCard = el("div", "card");
  tokensCard.append(el("div", "title-text", "Token breakdown"));
  tokensCard.append(
    buildTokenRow("Input", tokens ? formatCompactTokens(tokens.input) : "—"),
    buildTokenRow("Output", tokens ? formatCompactTokens(tokens.output) : "—"),
    buildTokenRow("Reasoning", tokens ? formatCompactTokens(tokens.reasoning) : "—"),
    buildTokenRow(
      "Cache read",
      tokens?.cache_read !== undefined ? formatCompactTokens(tokens.cache_read) : "—",
    ),
    buildTokenRow(
      "Cache write",
      tokens?.cache_write !== undefined ? formatCompactTokens(tokens.cache_write) : "—",
    ),
  );

  if (cacheHitPercent !== null) {
    const cacheRow = buildTokenRow("Cache efficiency", `${cacheHitPercent}%`);
    cacheRow.title = `Cache hit ratio: ${cacheHitPercent}% of prompt tokens were served from cache.`;
    tokensCard.append(cacheRow);
  }

  tokensCard.append(buildTokenRow("Total", tokens ? formatCompactTokens(total) : "—", true));

  if (contextLimit !== null && tokens && total > 0) {
    const percent = (total / contextLimit) * 100;
    const contextTop = el("div", "row");
    contextTop.append(
      el("span", "muted", "Context window"),
      el(
        "span",
        "mono",
        `${Math.round(percent)}% · ${formatCompactTokens(total)} / ${formatCompactTokens(contextLimit)}`,
      ),
    );
    const bar = el("div", "ctx-bar");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Context window usage");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(Math.round(clampPercent(percent))));
    bar.setAttribute("aria-valuetext", `${Math.round(percent)} percent of context used`);
    const fill = el("div", "ctx-fill");
    fill.style.width = `${clampPercent(percent)}%`;
    if (percent >= 90) fill.classList.add("is-danger");
    else if (percent >= 70) fill.classList.add("is-warn");
    bar.append(fill);
    tokensCard.append(contextTop, bar);
  } else {
    const note =
      contextLimit === null
        ? "Context limit unavailable for this model."
        : "No token usage reported yet.";
    tokensCard.append(el("div", "muted", note));
  }

  tokensCard.append(
    buildTokenRow(
      "Session cost",
      detail.cost_usd !== undefined ? formatCostUsd(detail.cost_usd) : "—",
      true,
    ),
  );

  const quotaCard = el("div", "card");
  quotaCard.append(el("div", "title-text", "Usage limits"));
  const limits = modelsData?.usage_limits;
  if (limits?.workspace_name) {
    quotaCard.append(el("div", "muted", limits.workspace_name));
  }
  const go = limits?.go;
  if (go) {
    quotaCard.append(
      buildMeter("Rolling", go.rolling),
      buildMeter("Weekly", go.weekly),
      buildMeter("Monthly", go.monthly),
    );
  } else {
    quotaCard.append(el("div", "muted", "No Go usage limits reported for this workspace."));
  }

  const compactCard = el("div", "card");
  const compactTop = el("div", "row");
  compactTop.append(el("span", "title-text", "Compact context"), el("span", "pill", "/compact"));
  compactCard.append(compactTop);
  compactCard.append(
    el(
      "div",
      "muted",
      "Summarize older context through the session's /compact command. Session history is not deleted.",
    ),
  );

  if (onCompact) {
    const compactBtn = el("button", "btn btn-sm btn-primary", "Compact context (/compact)");
    compactBtn.type = "button";
    const compactStatus = el("div", "muted");
    compactStatus.setAttribute("role", "status");
    let compacting = false;

    const runCompact = async (
      handler: () => boolean | void | Promise<boolean | void>,
    ): Promise<void> => {
      if (compacting) return;
      compacting = true;
      compactBtn.disabled = true;
      compactBtn.textContent = "Compacting…";
      compactStatus.textContent = "Requesting /compact…";
      try {
        const outcome = await Promise.resolve(handler());
        if (outcome === false) {
          throw new Error("Compact request failed.");
        }
        compactStatus.textContent = "Compact requested.";
        showToast("Compact requested.", "info");
      } catch (error) {
        compactStatus.textContent = `Compact failed: ${errorMessage(error)}`;
        showToast(`Compact failed: ${errorMessage(error)}`, "error");
      } finally {
        compacting = false;
        if (compactBtn.isConnected) {
          compactBtn.disabled = false;
          compactBtn.textContent = "Compact context (/compact)";
        }
      }
    };

    compactBtn.addEventListener("click", () => {
      void runCompact(onCompact);
    });
    compactCard.append(compactBtn, compactStatus);
  } else {
    compactCard.append(el("div", "muted", "Compaction is not available from this view."));
  }

  body.append(sessionCard, tokensCard, quotaCard, compactCard);

  return openSheet({ title: "Context & Quota Cockpit", body });
}
