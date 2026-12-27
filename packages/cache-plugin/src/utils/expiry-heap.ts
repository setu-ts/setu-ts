/**
 * A binary heap that gives the entry that expires first.
 *
 * @module
 */

/**
 * An entry with an end. `removed` marks one that is no longer in its store.
 *
 * @internal
 */
export interface Expiring {
  /** When it ends, on the owner's clock. */
  readonly expiresAt: number;
  /** Set when the entry left its store in another way. */
  removed: boolean;
}

/**
 * Orders entries by their end. An entry that left its store stays in the heap until it reaches the
 * top or the owner calls {@linkcode compact}.
 *
 * @typeParam T - The entry type
 * @internal
 */
export class ExpiryHeap<T extends Expiring> {
  #items: T[] = [];

  /** How many entries the heap holds, removed ones included. */
  get size(): number {
    return this.#items.length;
  }

  /**
   * Adds an entry.
   *
   * @param entry - The entry
   */
  push(entry: T): void {
    const items = this.#items;
    let at = items.push(entry) - 1;
    while (at > 0) {
      const parent = (at - 1) >> 1;
      if (items[parent]!.expiresAt <= entry.expiresAt) break;
      items[at] = items[parent]!;
      at = parent;
    }
    items[at] = entry;
  }

  /**
   * Takes the first live entry that has ended.
   *
   * @param now - The owner's clock
   * @returns The entry, or `undefined` when none has ended
   */
  popExpired(now: number): T | undefined {
    for (let top = this.#items[0]; top !== undefined; top = this.#items[0]) {
      if (!top.removed && top.expiresAt >= now) return undefined;
      this.#dropTop();
      if (!top.removed) return top;
    }
    return undefined;
  }

  /** Leaves out the entries that were removed. */
  compact(): void {
    // A sorted array is a valid heap.
    this.#items = this.#items
      .filter((entry) => !entry.removed)
      .sort((a, b) => a.expiresAt - b.expiresAt);
  }

  #dropTop(): void {
    const items = this.#items;
    const last = items.pop()!;
    if (items.length === 0) return;
    let at = 0;
    for (;;) {
      let child = 2 * at + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && items[child + 1]!.expiresAt < items[child]!.expiresAt)
        child++;
      if (items[child]!.expiresAt >= last.expiresAt) break;
      items[at] = items[child]!;
      at = child;
    }
    items[at] = last;
  }
}
