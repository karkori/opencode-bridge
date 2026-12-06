import { copyTextReliable, copyToClipboard, el, renderDiffPatch } from "../dom";
import type { CompactDiffFile, CompactDiffSummary } from "../types";
import { openSheet } from "./sheet";
import { showToast } from "./toast";

export interface DiffReviewDrawerOptions {
  readonly sessionId: string;
  readonly diff: CompactDiffSummary;
  readonly onRevert?: () => boolean | void | Promise<boolean | void>;
}

interface DirectoryGroup {
  readonly directory: string;
  readonly files: readonly CompactDiffFile[];
}

function normalizePath(file: string): string {
  return file.replace(/\\/g, "/");
}

function directoryOf(file: string): string {
  const normalized = normalizePath(file);
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return "";
  return normalized.slice(0, slash);
}

function baseNameOf(file: string): string {
  const normalized = normalizePath(file);
  const slash = normalized.lastIndexOf("/");
  return slash < 0 ? normalized : normalized.slice(slash + 1);
}

function groupByDirectory(files: readonly CompactDiffFile[]): DirectoryGroup[] {
  const groups = new Map<string, CompactDiffFile[]>();
  for (const file of files) {
    const directory = directoryOf(file.file);
    const bucket = groups.get(directory);
    if (bucket) bucket.push(file);
    else groups.set(directory, [file]);
  }
  return [...groups.entries()]
    .map(([directory, groupFiles]) => ({
      directory,
      files: [...groupFiles].sort((left, right) => left.file.localeCompare(right.file)),
    }))
    .sort((left, right) => left.directory.localeCompare(right.directory));
}

function statusPillClass(status: CompactDiffFile["status"]): string {
  if (status === "added") return "pill pill-idle";
  if (status === "deleted") return "pill pill-failed";
  return "pill";
}

function buildCounts(additions: number, deletions: number): HTMLElement {
  const counts = el("span", "inline-bar mono");
  const additionsEl = el("span", undefined, `+${additions}`);
  additionsEl.style.color = "var(--color-text-success, #34d399)";
  const deletionsEl = el("span", undefined, `-${deletions}`);
  deletionsEl.style.color = "var(--color-text-danger, #f87171)";
  counts.append(additionsEl, deletionsEl);
  return counts;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function matchesFilter(file: CompactDiffFile, query: string): boolean {
  if (!query) return true;
  return normalizePath(file.file).toLowerCase().includes(query);
}

function buildPatchBundle(files: readonly CompactDiffFile[]): string {
  return files
    .filter((file) => (file.patch ?? "").length > 0)
    .map((file) => `--- ${file.file}\n${file.patch ?? ""}`)
    .join("\n\n");
}

/**
 * Opens a non-destructive diff review drawer for an explicit session. Files are
 * grouped by directory, patches are rendered with textContent-only DOM nodes,
 * and reverting requires an explicit preview + confirmation step.
 */
export function openDiffReviewDrawer(options: DiffReviewDrawerOptions): () => void {
  const { diff, sessionId, onRevert } = options;
  const files = diff.files;

  const body = el("div");
  body.style.display = "flex";
  body.style.flexDirection = "column";
  body.style.gap = "10px";

  const summaryCard = el("div", "card");
  const summaryTop = el("div", "row");
  const fileCount = diff.files_changed || files.length;
  summaryTop.append(
    el("span", "title-text", `${fileCount} changed file${fileCount === 1 ? "" : "s"}`),
    buildCounts(diff.total_additions, diff.total_deletions),
  );
  summaryCard.append(summaryTop, el("div", "mono muted", sessionId));
  if (diff.truncated) {
    summaryCard.append(
      el("div", "muted", "The daemon truncated this diff; only the reported files are shown."),
    );
  }

  const controls = el("div", "inline-bar diff-drawer-controls");
  const filterInput = el("input", "input input-grow diff-filter-input");
  filterInput.type = "search";
  filterInput.placeholder = "Filter files…";
  filterInput.setAttribute("aria-label", "Filter changed files");

  const copyAllBtn = el("button", "btn btn-sm btn-ghost", "Copy all patches");
  copyAllBtn.type = "button";
  copyAllBtn.title = "Copy patches for all visible files";
  copyAllBtn.disabled = true;
  controls.append(filterInput, copyAllBtn);

  const treeHost = el("div");
  treeHost.setAttribute("role", "group");
  treeHost.setAttribute("aria-label", "Changed files");
  treeHost.style.display = "flex";
  treeHost.style.flexDirection = "column";
  treeHost.style.gap = "6px";

  const detailHost = el("div");

  const previewHost = el("div");
  previewHost.hidden = true;
  previewHost.setAttribute("aria-live", "polite");

  const actions = el("div", "inline-bar");
  actions.style.justifyContent = "flex-end";

  const copyBtn = el("button", "btn btn-sm btn-ghost", "Copy patch");
  copyBtn.type = "button";
  copyBtn.disabled = true;
  copyBtn.title = "Copy the selected file patch to the clipboard";

  const previewBtn = el("button", "btn btn-sm btn-danger", "Preview revert");
  previewBtn.type = "button";
  previewBtn.setAttribute("aria-expanded", "false");

  actions.append(copyBtn);
  if (onRevert) actions.append(previewBtn);

  body.append(summaryCard, controls, treeHost, detailHost, previewHost, actions);

  let selectedPath: string | null = files[0]?.file ?? null;
  let selectedPatch = "";
  let filterQuery = "";
  let previewing = false;
  let reverting = false;

  const close = openSheet({
    title: `Diff review · ${fileCount} file${fileCount === 1 ? "" : "s"}`,
    body,
  });

  const visibleFiles = (): readonly CompactDiffFile[] => {
    const query = filterQuery.trim().toLowerCase();
    if (!query) return files;
    return files.filter((file) => matchesFilter(file, query));
  };

  const findSelected = (): CompactDiffFile | null => {
    const visible = visibleFiles();
    const match = visible.find((file) => file.file === selectedPath);
    return match ?? visible[0] ?? null;
  };

  const updateCopyAllState = (): void => {
    const visible = visibleFiles();
    const patchCount = visible.filter((file) => (file.patch ?? "").length > 0).length;
    copyAllBtn.disabled = patchCount === 0;
    copyAllBtn.title =
      patchCount > 0
        ? `Copy patches for ${patchCount} visible file${patchCount === 1 ? "" : "s"}`
        : "No patches available for the visible files";
  };

  const updateSelectionStyles = (): void => {
    for (const button of treeHost.querySelectorAll<HTMLButtonElement>("button[data-diff-file]")) {
      const active = button.dataset["diffFile"] === selectedPath;
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.style.background = active
        ? "var(--color-background-info, rgba(56, 189, 248, 0.12))"
        : "";
    }
  };

  const renderDetail = (): void => {
    detailHost.replaceChildren();
    const selected = findSelected();
    if (!selected) {
      selectedPatch = "";
      copyBtn.disabled = true;
      const message = filterQuery.trim()
        ? `No files match "${filterQuery.trim()}".`
        : "No changed files reported for this session.";
      detailHost.append(el("div", "muted", message));
      return;
    }
    selectedPath = selected.file;
    selectedPatch = selected.patch ?? "";
    copyBtn.disabled = selectedPatch.length === 0;
    copyBtn.title = selectedPatch
      ? "Copy the selected file patch to the clipboard"
      : "No patch available for this file";

    const detailHeader = el("div", "row");
    const detailTitle = el("div", "inline-bar");
    const pathLabel = el("span", "mono", selected.file);
    pathLabel.title = selected.file;
    detailTitle.append(pathLabel, el("span", statusPillClass(selected.status), selected.status));
    detailHeader.append(detailTitle, buildCounts(selected.additions, selected.deletions));
    detailHost.append(detailHeader);

    if (selected.patch) {
      const patchWrap = el("div");
      patchWrap.style.maxHeight = "320px";
      patchWrap.style.overflow = "auto";
      const patchEl = renderDiffPatch(selected.patch);
      patchEl.setAttribute("aria-label", `Patch for ${selected.file}`);
      patchWrap.append(patchEl);
      detailHost.append(patchWrap);
      if (selected.truncated) {
        detailHost.append(el("div", "muted", "This patch was truncated by the daemon."));
      }
    } else {
      const reason =
        selected.status === "deleted"
          ? "No patch available (file deleted)."
          : "No patch available for this file.";
      detailHost.append(el("div", "muted", reason));
    }
  };

  const renderTree = (): void => {
    const visible = visibleFiles();
    treeHost.replaceChildren();
    if (files.length === 0) {
      treeHost.append(el("div", "muted", "No changed files reported for this session."));
      return;
    }
    if (visible.length === 0) {
      treeHost.append(
        el("div", "empty-state empty-state-compact", `No files match "${filterQuery.trim()}".`),
      );
      updateCopyAllState();
      return;
    }

    for (const group of groupByDirectory(visible)) {
      const groupEl = el("div");
      groupEl.style.display = "flex";
      groupEl.style.flexDirection = "column";
      groupEl.style.gap = "2px";

      const directoryLabel = el(
        "div",
        "muted mono",
        group.directory === "" ? "(root)" : group.directory,
      );
      directoryLabel.style.padding = "2px 4px";
      groupEl.append(directoryLabel);

      for (const file of group.files) {
        const row = el("button", "menu-item");
        row.type = "button";
        row.dataset["diffFile"] = file.file;
        row.style.display = "flex";
        row.style.alignItems = "center";
        row.style.gap = "8px";
        row.addEventListener("click", () => {
          selectedPath = file.file;
          updateSelectionStyles();
          renderDetail();
        });

        const name = el("span", "mono", baseNameOf(file.file));
        name.title = file.file;
        name.style.flex = "1";
        name.style.overflow = "hidden";
        name.style.textOverflow = "ellipsis";
        name.style.whiteSpace = "nowrap";
        row.append(
          name,
          el("span", statusPillClass(file.status), file.status),
          buildCounts(file.additions, file.deletions),
        );
        groupEl.append(row);
      }
      treeHost.append(groupEl);
    }
    updateSelectionStyles();
    updateCopyAllState();
  };

  const renderPreview = (): void => {
    previewHost.replaceChildren();
    if (!onRevert || !previewing) {
      previewHost.hidden = true;
      return;
    }
    previewHost.hidden = false;

    const card = el("div", "banner");
    card.style.display = "flex";
    card.style.flexDirection = "column";
    card.style.gap = "8px";
    card.setAttribute("role", "alert");

    const title = el("div", "title-text", "Preview revert");
    const summary = el(
      "div",
      undefined,
      `This will revert ${files.length} changed file${files.length === 1 ? "" : "s"} ` +
        `(${diff.total_additions} additions, ${diff.total_deletions} deletions) in ${sessionId}.`,
    );
    card.append(title, summary);

    const list = el("div", "workspace-cards");
    for (const file of files.slice(0, 12)) {
      const row = el("div", "row");
      const path = el("span", "mono", file.file);
      path.style.overflow = "hidden";
      path.style.textOverflow = "ellipsis";
      path.style.whiteSpace = "nowrap";
      row.append(path, buildCounts(file.additions, file.deletions));
      list.append(row);
    }
    if (files.length > 12) {
      list.append(el("div", "muted", `…and ${files.length - 12} more file(s).`));
    }
    card.append(list);
    card.append(el("div", "muted", "No changes are made until you confirm."));

    const confirmBtn = el("button", "btn btn-sm btn-danger", "Confirm revert");
    confirmBtn.type = "button";
    const cancelBtn = el("button", "btn btn-sm btn-ghost", "Cancel");
    cancelBtn.type = "button";
    const buttons = el("div", "inline-bar");
    buttons.append(confirmBtn, cancelBtn);
    card.append(buttons);

    cancelBtn.addEventListener("click", () => {
      if (reverting) return;
      previewing = false;
      previewBtn.textContent = "Preview revert";
      previewBtn.setAttribute("aria-expanded", "false");
      renderPreview();
    });

    confirmBtn.addEventListener("click", () => {
      if (!onRevert || reverting) return;
      void revert(onRevert, confirmBtn, cancelBtn);
    });

    previewHost.append(card);
  };

  const revert = async (
    handler: () => boolean | void | Promise<boolean | void>,
    confirmBtn: HTMLButtonElement,
    cancelBtn: HTMLButtonElement,
  ): Promise<void> => {
    if (reverting) return;
    reverting = true;
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    confirmBtn.textContent = "Reverting…";
    try {
      const outcome = await Promise.resolve(handler());
      if (outcome === false) {
        throw new Error("Revert failed.");
      }
      showToast("Revert requested.", "info");
      close();
    } catch (error) {
      reverting = false;
      previewing = false;
      previewBtn.textContent = "Preview revert";
      previewBtn.setAttribute("aria-expanded", "false");
      renderPreview();
      showToast(`Revert failed: ${errorMessage(error)}`, "error");
    }
  };

  previewBtn.addEventListener("click", () => {
    if (!onRevert || reverting) return;
    previewing = !previewing;
    previewBtn.textContent = previewing ? "Hide preview" : "Preview revert";
    previewBtn.setAttribute("aria-expanded", previewing ? "true" : "false");
    renderPreview();
  });

  copyBtn.addEventListener("click", () => {
    if (selectedPatch.length === 0) return;
    copyToClipboard(selectedPatch, copyBtn, "Copy patch");
  });

  filterInput.addEventListener("input", () => {
    filterQuery = filterInput.value;
    const visible = visibleFiles();
    if (!visible.some((file) => file.file === selectedPath)) {
      selectedPath = visible[0]?.file ?? null;
    }
    renderTree();
    renderDetail();
  });

  copyAllBtn.addEventListener("click", () => {
    const bundle = buildPatchBundle(visibleFiles());
    if (bundle.length === 0) return;
    copyAllBtn.disabled = true;
    void copyTextReliable(bundle).then((ok) => {
      copyAllBtn.textContent = ok ? "Copied!" : "Copy failed";
      setTimeout(() => {
        if (!copyAllBtn.isConnected) return;
        copyAllBtn.textContent = "Copy all patches";
        updateCopyAllState();
      }, 1_400);
    });
  });

  renderTree();
  renderDetail();
  renderPreview();

  return close;
}
