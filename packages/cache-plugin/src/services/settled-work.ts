/**
 * Cache work that waits for a database transaction to end, run one piece at a time in order.
 *
 * @module
 */

/** One piece of work. It handles its own failures. */
type SettledWork = () => Promise<void>;

/**
 * Runs queued work serially and tells the host to keep the invocation alive until it is done.
 *
 * @internal
 */
export class SettledWorkQueue {
  readonly #waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  readonly #queue: SettledWork[] = [];
  #running = false;

  /**
   * @param waitUntil - Keeps an invocation alive, on a platform that ends it with its response
   */
  constructor(waitUntil: ((promise: Promise<unknown>) => void) | undefined) {
    this.#waitUntil = waitUntil;
  }

  /**
   * Queues work; the first piece of an idle queue starts at once.
   *
   * @param work - Must not reject
   */
  add(work: SettledWork): void {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#queue.push(() => work().finally(resolve));
    try {
      this.#waitUntil?.(promise);
    } catch {
      // The host refuses outside a request. The work still runs, without the extra lifetime.
    }
    if (!this.#running) void this.#drain();
  }

  async #drain(): Promise<void> {
    this.#running = true;
    for (let work = this.#queue.shift(); work !== undefined; work = this.#queue.shift()) {
      await work();
    }
    this.#running = false;
  }
}
