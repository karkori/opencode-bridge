interface KeyedEntry {
  sig: string;
  node: HTMLElement;
}

const containerCache = new WeakMap<HTMLElement, Map<string, KeyedEntry>>();

export function reconcileKeyed<T>(
  container: HTMLElement,
  items: readonly T[],
  keyFn: (item: T) => string,
  sigFn: (item: T) => string,
  buildFn: (item: T) => HTMLElement,
): void {
  let cache = containerCache.get(container);
  if (!cache) {
    cache = new Map<string, KeyedEntry>();
    containerCache.set(container, cache);
  }

  const nextKeys = new Set<string>();
  const desiredNodes: HTMLElement[] = [];

  for (const item of items) {
    const k = keyFn(item);
    const sig = sigFn(item);
    nextKeys.add(k);

    const existing = cache.get(k);
    if (existing && existing.sig === sig && existing.node.isConnected) {
      desiredNodes.push(existing.node);
    } else if (existing && existing.sig === sig) {
      desiredNodes.push(existing.node);
    } else {
      const node = buildFn(item);
      cache.set(k, { sig, node });
      desiredNodes.push(node);
    }
  }

  for (const [k, entry] of cache.entries()) {
    if (!nextKeys.has(k)) {
      entry.node.remove();
      cache.delete(k);
    }
  }

  // Reorder minimally by walking desiredNodes against current children
  let cursor = container.firstElementChild;
  for (const node of desiredNodes) {
    if (cursor === node) {
      cursor = cursor.nextElementSibling;
    } else {
      container.insertBefore(node, cursor);
    }
  }

  // Remove any leftover unmanaged children
  while (cursor) {
    const next = cursor.nextElementSibling;
    cursor.remove();
    cursor = next;
  }
}
