const activeClosers: Array<() => void> = [];

export function getOverlayRoot(): HTMLElement {
  let root = document.getElementById("overlay-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "overlay-root";
    root.className = "overlay-root";
    document.body.append(root);
  }
  return root;
}

export function registerOverlayCloser(closeFn: () => void): () => void {
  const existingIdx = activeClosers.indexOf(closeFn);
  if (existingIdx !== -1) activeClosers.splice(existingIdx, 1);
  activeClosers.push(closeFn);
  return () => {
    const idx = activeClosers.indexOf(closeFn);
    if (idx !== -1) activeClosers.splice(idx, 1);
  };
}

export function hasOpenOverlay(): boolean {
  return activeClosers.length > 0;
}

export function closeTopOverlay(): boolean {
  const top = activeClosers[activeClosers.length - 1];
  if (!top) return false;
  top();
  return true;
}

export function closeAllOverlays(): void {
  for (const closeFn of [...activeClosers].reverse()) {
    closeFn();
  }
}
