import type { FileDiffInfo } from "@opencode/client";
import { redactSecrets } from "../config.js";
import { truncateText } from "./truncation.js";

export interface CompactDiffFile {
  readonly file: string;
  readonly status: "added" | "deleted" | "modified";
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
  readonly truncated?: boolean;
}

export interface CompactDiffSummary {
  readonly files_changed: number;
  readonly total_additions: number;
  readonly total_deletions: number;
  readonly truncated: boolean;
  readonly files: readonly CompactDiffFile[];
}

export function formatCompactDiff(
  diffs: readonly FileDiffInfo[],
  maxDiffChars: number,
  secrets: readonly (string | undefined)[] = [],
): CompactDiffSummary {
  let totalAdditions = 0;
  let totalDeletions = 0;
  let remainingBudget = maxDiffChars;
  let anyTruncated = false;

  const files: CompactDiffFile[] = [];

  for (const item of diffs) {
    totalAdditions += item.additions;
    totalDeletions += item.deletions;

    const patchText = redactSecrets(item.patch.trim(), secrets);
    if (patchText.length === 0) {
      if (item.more === true) {
        anyTruncated = true;
      }
      files.push({
        file: item.file,
        status: item.status,
        additions: item.additions,
        deletions: item.deletions,
      });
      continue;
    }

    if (remainingBudget <= 0) {
      anyTruncated = true;
      files.push({
        file: item.file,
        status: item.status,
        additions: item.additions,
        deletions: item.deletions,
        truncated: true,
      });
      continue;
    }

    const perFileCap = Math.min(
      remainingBudget,
      Math.max(800, Math.floor(maxDiffChars / Math.max(1, diffs.length))),
    );
    const { text, truncated } = truncateText(patchText, perFileCap);
    remainingBudget = Math.max(0, remainingBudget - text.length);
    if (truncated || item.more) {
      anyTruncated = true;
    }

    files.push({
      file: item.file,
      status: item.status,
      additions: item.additions,
      deletions: item.deletions,
      patch: text,
      ...(truncated || item.more ? { truncated: true } : {}),
    });
  }

  return {
    files_changed: diffs.length,
    total_additions: totalAdditions,
    total_deletions: totalDeletions,
    truncated: anyTruncated,
    files,
  };
}

export function renderDiffMarkdown(diff: CompactDiffSummary | undefined): string {
  if (!diff || diff.files_changed === 0) {
    return "No file changes.";
  }
  const header = `Files changed (${diff.files_changed}, +${diff.total_additions}/-${diff.total_deletions})${diff.truncated ? " [truncated]" : ""}:`;
  const lines = diff.files.map(
    (f) =>
      `- [${f.status}] ${f.file} (+${f.additions}/-${f.deletions})${f.truncated ? " (patch truncated)" : ""}`,
  );
  return [header, ...lines].join("\n");
}
