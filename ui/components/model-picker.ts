import { el, formatCompactTokens } from "../dom";
import { parseModelString, state } from "../state";
import type { ModelItem, ModelSelection } from "../types";
import { openPopover } from "./popover";

export interface ModelChipOptions {
  readonly allowInherit?: boolean;
  readonly inheritLabel?: string;
  readonly placement?: "down" | "up";
}

export interface AgentChipOptions {
  readonly inheritLabel?: string;
  readonly placement?: "down" | "up";
}

function shortModelLabel(sel: ModelSelection, fallback: string): string {
  if (!sel.model) return fallback;
  const slash = sel.model.indexOf("/");
  const base = slash >= 0 ? sel.model.slice(slash + 1) : sel.model;
  return sel.variant ? `${base}·${sel.variant}` : base;
}

export function buildModelChip(
  sel: ModelSelection,
  onChange: (next: ModelSelection) => void,
  opts: ModelChipOptions = {},
): HTMLButtonElement {
  const fallback = opts.inheritLabel ?? "Default model";
  const chip = el("button", "chip", `${shortModelLabel(sel, fallback)} ▾`);
  chip.type = "button";
  chip.title = sel.model ? `${sel.model}${sel.variant ? `#${sel.variant}` : ""}` : fallback;

  chip.addEventListener("click", () => {
    const content = el("div", "picker");
    const search = el("input", "input input-grow");
    search.type = "search";
    search.placeholder = "Search models…";

    const list = el("div", "picker-list");
    const footer = el("div", "picker-footer");
    footer.hidden = true;

    let draft: ModelSelection = { ...sel };
    let closeFn: (() => void) | null = null;

    const renderFooter = (modelItem: ModelItem | undefined): void => {
      if (!modelItem || modelItem.variants.length === 0) {
        footer.hidden = true;
        footer.replaceChildren();
        return;
      }
      footer.hidden = false;
      const effRow = el("div", "chip-row");
      effRow.append(el("span", "muted", "Effort:"));
      for (const v of ["", ...modelItem.variants]) {
        const active = draft.model === modelItem.model && draft.variant === v;
        const btn = el("button", `chip${active ? " active" : ""}`, v || "default");
        btn.type = "button";
        btn.addEventListener("click", () => {
          draft = { ...draft, provider: modelItem.provider, model: modelItem.model, variant: v };
          onChange(draft);
          renderFooter(modelItem);
        });
        effRow.append(btn);
      }

      const doneBtn = el("button", "btn btn-sm btn-primary", "Done");
      doneBtn.type = "button";
      doneBtn.addEventListener("click", () => closeFn?.());
      footer.replaceChildren(effRow, doneBtn);
    };

    const renderList = (): void => {
      list.replaceChildren();
      const q = search.value.trim().toLowerCase();

      if (!q && state.bridgeDefaults.default_model) {
        const defSpec = state.bridgeDefaults.default_model;
        const defBtn = el("button", "menu-item picker-row", `★ Default (${defSpec})`);
        defBtn.type = "button";
        defBtn.addEventListener("click", () => {
          const parsed = parseModelString(defSpec);
          onChange({
            ...draft,
            provider: parsed.provider,
            model: parsed.model,
            variant: parsed.variant,
          });
          closeFn?.();
        });
        list.append(defBtn);
      }

      if (!q && opts.allowInherit) {
        const inheritBtn = el("button", "menu-item picker-row muted", fallback);
        inheritBtn.type = "button";
        inheritBtn.addEventListener("click", () => {
          onChange({ ...draft, provider: "", model: "", variant: "" });
          closeFn?.();
        });
        list.append(inheritBtn);
      }

      const models = (state.modelsData?.models ?? []).filter((m) => {
        if (!q) return true;
        return (
          m.model.toLowerCase().includes(q) ||
          m.name.toLowerCase().includes(q) ||
          m.provider.toLowerCase().includes(q)
        );
      });

      const byProvider = new Map<string, ModelItem[]>();
      for (const m of models) {
        const arr = byProvider.get(m.provider) ?? [];
        arr.push(m);
        byProvider.set(m.provider, arr);
      }

      for (const [provider, items] of byProvider.entries()) {
        list.append(el("div", "picker-group", provider));
        for (const m of items) {
          const row = el(
            "button",
            `menu-item picker-row${draft.model === m.model ? " active" : ""}`,
          );
          row.type = "button";
          const main = el("div", "picker-row-main");
          main.append(el("span", undefined, m.name));
          if (m.context_limit > 0) {
            main.append(el("span", "muted", `ctx ${formatCompactTokens(m.context_limit)}`));
          }
          row.append(main, el("div", "muted mono picker-row-id", m.model));
          row.addEventListener("click", () => {
            const nextVariant =
              draft.model === m.model && m.variants.includes(draft.variant) ? draft.variant : "";
            draft = { ...draft, provider: m.provider, model: m.model, variant: nextVariant };
            onChange(draft);
            if (m.variants.length === 0) {
              closeFn?.();
            } else {
              renderList();
              renderFooter(m);
            }
          });
          list.append(row);
        }
      }

      if (models.length === 0) {
        list.append(el("div", "muted", "No matching models."));
      }
    };

    search.addEventListener("input", renderList);
    content.append(search, list, footer);

    const selectedItem = (state.modelsData?.models ?? []).find((m) => m.model === draft.model);
    renderList();
    renderFooter(selectedItem);

    closeFn = openPopover(chip, content, { placement: opts.placement ?? "down" });
    setTimeout(() => search.focus(), 0);
  });

  return chip;
}

export function buildAgentChip(
  sel: ModelSelection,
  onChange: (next: ModelSelection) => void,
  opts: AgentChipOptions = {},
): HTMLButtonElement {
  const fallback = opts.inheritLabel ?? "Default agent";
  const chip = el("button", "chip", `${sel.agent || fallback} ▾`);
  chip.type = "button";

  chip.addEventListener("click", () => {
    const menu = el("div", "menu");
    let closeFn: (() => void) | null = null;

    const defBtn = el("button", "menu-item muted", fallback);
    defBtn.type = "button";
    defBtn.addEventListener("click", () => {
      onChange({ ...sel, agent: "" });
      closeFn?.();
    });
    menu.append(defBtn);

    for (const agent of state.modelsData?.agents ?? []) {
      const btn = el("button", "menu-item", agent.name || agent.id);
      btn.type = "button";
      if (agent.description) btn.title = agent.description;
      btn.addEventListener("click", () => {
        onChange({ ...sel, agent: agent.id });
        closeFn?.();
      });
      menu.append(btn);
    }

    closeFn = openPopover(chip, menu, { placement: opts.placement ?? "down" });
  });

  return chip;
}
