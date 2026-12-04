const activeClosers = new Set<() => void>();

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
  activeClosers.add(closeFn);
  return () => {
    activeClosers.delete(closeFn);
  };
}

export function hasOpenOverlay(): boolean {
  return activeClosers.size > 0;
}

export function closeAllOverlays(): void {
  for (const closeFn of [...activeClosers]) {
    closeFn();
  }
}
