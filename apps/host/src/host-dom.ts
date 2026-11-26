/** Keyed incremental DOM patching: preserves open <details>, input state, checkboxes,
 * and keyboard focus across live build/source updates by updating nodes in place. */
export interface KeyedListAdapter<T, E extends HTMLElement = HTMLElement> {
  key(item: T): string;
  create(item: T): E;
  update(node: E, item: T): void;
  empty?: () => HTMLElement;
}

export function patchKeyedList<T, E extends HTMLElement = HTMLElement>(
  container: HTMLElement,
  items: readonly T[],
  adapter: KeyedListAdapter<T, E>,
): void {
  const existing = new Map<string, E>();
  const nonKeyed: Element[] = [];

  for (const child of [...container.children]) {
    const k = (child as HTMLElement).dataset?.key;
    if (k) existing.set(k, child as E);
    else nonKeyed.push(child);
  }

  if (!items.length) {
    for (const node of existing.values()) node.remove();
    if (adapter.empty) {
      const hasEmpty = nonKeyed.some(
        (n) => (n as HTMLElement).dataset?.emptyPlaceholder === "true",
      );
      if (!hasEmpty) {
        for (const n of nonKeyed) n.remove();
        const placeholder = adapter.empty();
        placeholder.dataset.emptyPlaceholder = "true";
        container.append(placeholder);
      }
    } else {
      for (const n of nonKeyed) n.remove();
    }
    return;
  }

  for (const n of nonKeyed) n.remove();

  const desiredKeys = new Set<string>();
  for (const item of items) desiredKeys.add(adapter.key(item));

  for (const [key, node] of existing) {
    if (!desiredKeys.has(key)) {
      node.remove();
      existing.delete(key);
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const key = adapter.key(item);
    let node = existing.get(key);
    if (!node) {
      node = adapter.create(item);
      node.dataset.key = key;
    }
    adapter.update(node, item);
    const currentAtIndex = container.children[i];
    // Never move a node that is already at index i — insertBefore drops keyboard focus in browsers.
    if (currentAtIndex !== node) {
      container.insertBefore(node, currentAtIndex ?? null);
    }
  }
}

/** Update textContent only when changed to avoid unnecessary layout/mutation churn. */
export function setText(el: Element | null, value: string) {
  if (el && el.textContent !== value) el.textContent = value;
}
