import { el } from "../dom";
import { state } from "../state";
import type { PromptPreset } from "../types";

export const BUILTIN_PROMPT_PRESETS: readonly PromptPreset[] = [
  {
    id: "builtin-review-diff",
    label: "Review uncommitted diff",
    prompt:
      "Review the current uncommitted git diff in this repository. Focus on correctness, edge cases, security, and maintainability. Do not modify files.",
    permission_mode: "readonly",
  },
  {
    id: "builtin-run-tests",
    label: "Run tests & report",
    prompt:
      "Run the project's test suite and checks, then summarize any failures, root causes, and recommended fixes.",
    permission_mode: "safe",
  },
  {
    id: "builtin-arch-plan",
    label: "Architecture plan",
    prompt:
      "Analyze the relevant modules and propose a concrete, step-by-step implementation plan with trade-offs. Do not edit files.",
    permission_mode: "readonly",
  },
];

export function buildPromptPresetChips(onSelect: (preset: PromptPreset) => void): HTMLElement {
  const row = el("div", "chip-row");
  row.append(el("span", "muted", "Presets:"));

  const custom = state.bridgeDefaults.prompt_presets ?? [];
  const all = [...BUILTIN_PROMPT_PRESETS, ...custom];

  for (const preset of all) {
    const chip = el("button", "chip", preset.label);
    chip.type = "button";
    chip.title = preset.prompt;
    chip.addEventListener("click", () => onSelect(preset));
    row.append(chip);
  }
  return row;
}
