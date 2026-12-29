/**
 * Cache work that waits for a database transaction to end.
 *
 * Where a process outlives its requests, all pieces run one at a time in one
 * shared queue, in the order they were added. Where I/O ends with the request
 * that started it (Cloudflare Workers) there is no shared queue: the pieces
 * added for ONE request run in the order they were added, and pieces of
 * different requests do not wait for each other. A line is keyed by the
 * request — or, outside a request, by the transaction — in a WeakMap, so
 * nothing is kept after it.
 *
 * @module
 */

/** One piece of work. It handles its own failures. */
type SettledWork = () => Promise<void>;

/** The work of one request or transaction, in the order it was added. */
interface WorkLine {
  readonly work: SettledWork[];
  running: boolean;
}

/**
 * Runs queued work and tells the host to keep the invocation alive until it is done.
 *
 * @internal
 */
export class SettledWorkQueue {
  readonly #waitUntil: ((promise: Promise<unknown>) => void) | undefined;
  readonly #separateLines: boolean;
  readonly #queue: SettledWork[] = [];
  readonly #lines = new WeakMap<object, WorkLine>();
  #running = false;

  /**
   * @param waitUntil - Keeps an invocation alive, on a platform that ends it with its response
   * @param separateLines - One line per key instead of the shared queue
   */
  constructor(waitUntil: ((promise: Promise<unknown>) => void) | undefined, separateLines = false) {
    this.#waitUntil = waitUntil;
    this.#separateLines = separateLines;
  }

  /**
   * Adds work: to the shared queue where one is kept, else to the line of the
   * given key, in the order work is added. With separate lines and no key, the
   * piece starts at once — it owes no order to any other piece.
   *
   * @param work - Must not reject
   * @param key - The request or transaction the work belongs to; read only with separate lines
   */
  add(work: SettledWork, key?: object): void {
    const { promise, resolve } = Promise.withResolvers<void>();
    const piece = (): Promise<void> => work().finally(resolve);
    if (!this.#separateLines) {
      this.#queue.push(piece);
      this.#handOver(promise);
      if (!this.#running) void this.#drain();
      return;
    }
    if (key === undefined) {
      this.#handOver(promise);
      void piece();
      return;
    }
    let line = this.#lines.get(key);
    if (line === undefined) {
      line = { work: [], running: false };
      this.#lines.set(key, line);
    }
    line.work.push(piece);
    this.#handOver(promise);
    if (!line.running) void this.#drainLine(line);
  }

  /** Tells the host to keep the invocation alive until `promise` settles. */
  #handOver(promise: Promise<void>): void {
    try {
      this.#waitUntil?.(promise);
    } catch {
      // The host refuses outside a request. The work still runs, without the extra lifetime.
    }
  }

  async #drain(): Promise<void> {
    this.#running = true;
    for (let work = this.#queue.shift(); work !== undefined; work = this.#queue.shift()) {
      await work();
    }
    this.#running = false;
  }

  /**
   * Drains one line. Each pass takes one piece off the line, so
   * the loop ends when the line is empty; a piece added while it runs is
   * taken in the order it was added.
   */
  async #drainLine(line: WorkLine): Promise<void> {
    line.running = true;
    for (let work = line.work.shift(); work !== undefined; work = line.work.shift()) {
      await work();
    }
    line.running = false;
  }
}
