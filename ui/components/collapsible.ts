export function buildCollapsible(
  key: string,
  summary: HTMLElement | string,
  bodyFn: () => HTMLElement,
  openSet: Set<string>,
): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "step";
  const isOpen = openSet.has(key);
  details.open = isOpen;

  const summaryEl = document.createElement("summary");
  if (typeof summary === "string") {
    summaryEl.textContent = summary;
  } else {
    summaryEl.append(summary);
  }
  details.append(summaryEl);

  let bodyBuilt = false;
  const ensureBody = (): void => {
    if (bodyBuilt) return;
    bodyBuilt = true;
    const bodyWrap = document.createElement("div");
    bodyWrap.className = "step-body";
    bodyWrap.append(bodyFn());
    details.append(bodyWrap);
  };

  if (isOpen) {
    ensureBody();
  }

  details.addEventListener("toggle", () => {
    if (details.open) {
      openSet.add(key);
      ensureBody();
    } else {
      openSet.delete(key);
    }
  });

  return details;
}
