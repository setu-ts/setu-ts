/**
 * Keeps the streaming pull of one Pub/Sub subscription open, and ends it
 * without losing the results of handlers that are still running.
 *
 * @module
 */
import type { TimerHandle } from '@setu-ts/common';
import {
  type DrainPhase,
  endAfterHandlers,
  LATE_RESULT_MS,
  SHUTDOWN_DRAIN_MS,
} from './handler-drain.ts';
import type { IPubSubSubscription, IPubSubTransport, PubSubOpenOptions } from './pubsub-broker.ts';
import {
  type CancellableTiming,
  cancellableTiming,
  type PubSubDeliveries,
} from './pubsub-delivery.ts';

/** What one stream needs from the broker. */
export interface PubSubStreamOptions {
  /** When a stopping application ends it; `null` for the reply inbox. */
  readonly phase: DrainPhase | null;
  /** The subject of its log lines, for example `subscription`. */
  readonly label: string;
  /** Whether the subscription on the service belongs to this stream alone. */
  readonly owned: boolean;
  readonly clock: Parameters<typeof cancellableTiming>[0];
  readonly deliveries: PubSubDeliveries;
  /** Opens a stream on the service, creating the subscription when absent. */
  readonly open: (
    onMessage: Parameters<IPubSubTransport['open']>[2],
    onClosed: NonNullable<PubSubOpenOptions['onClosed']>,
    timing: CancellableTiming['timing'],
  ) => Promise<IPubSubSubscription>;
  /** Deletes the subscription on the service; it reports its own failure. */
  readonly remove: () => Promise<void>;
  /** Called once the stream has ended. */
  readonly onEnded: () => void;
  readonly write: (message: string) => void;
}

const REOPEN_DELAYS_MS = [1000, 2000, 5000, 10_000, 30_000] as const;

/** The client gives back what is left this long before its own bound ends. */
const CLIENT_RETURN_MS = 1000;

/** @internal */
export class PubSubStream {
  readonly #options: PubSubStreamOptions;
  /** Bounds of the admin calls that opening makes. */
  readonly #checks: CancellableTiming;
  #current: IPubSubSubscription | undefined;
  #opened = false;
  #closed = false;
  #stopping = false;
  #reopening = false;
  #failures = 0;
  #timer: TimerHandle | undefined;
  #intakeEnded: Promise<void> = Promise.resolve();
  #finished: Promise<void> | undefined;

  /** @param options - The subscription's rules and seams */
  constructor(options: PubSubStreamOptions) {
    this.#options = options;
    this.#checks = cancellableTiming(options.clock);
  }

  /** When a stopping application ends it. */
  get phase(): DrainPhase | null {
    return this.#options.phase;
  }

  /** Whether the stream was lost and is not open again yet. */
  get isClosed(): boolean {
    return this.#closed;
  }

  /**
   * Opens the stream for the first time.
   *
   * @throws What opening fails with, or an `Error` when the stream closed or
   *   the broker disconnected meanwhile
   */
  async start(): Promise<void> {
    try {
      await this.#open();
    } catch (error) {
      this.#stopping = true;
      this.#checks.cancel();
      this.#options.deliveries.end();
      this.#options.onEnded();
      throw error;
    }
  }

  /**
   * Takes no further message. What no handler has started on is given back;
   * running handlers still settle their messages.
   *
   * @param timeoutMs - How long the client keeps those messages for them
   */
  stop(timeoutMs: number): void {
    if (this.#stopping) return;
    this.#stopping = true;
    this.#checks.cancel();
    if (this.#timer !== undefined) this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#options.deliveries.stop();
    const current = this.#current;
    this.#intakeEnded = (async () => {
      await current?.close({ timeoutMs: timeoutMs + LATE_RESULT_MS + CLIENT_RETURN_MS });
    })();
    this.#intakeEnded.catch(() => {});
  }

  /** Ends the subscription after its running handlers, or after 5 seconds. */
  unsubscribe(): Promise<void> {
    return endAfterHandlers({
      stop: () => this.stop(SHUTDOWN_DRAIN_MS),
      idle: (timeoutMs) => this.#options.deliveries.idle(timeoutMs),
      finish: () => this.finish(),
    });
  }

  /**
   * Gives back what is still being handled and closes the stream.
   *
   * @throws What the client's close failed with
   */
  finish(): Promise<void> {
    return (this.#finished ??= this.#finish());
  }

  async #finish(): Promise<void> {
    const { deliveries, owned, remove, onEnded } = this.#options;
    this.stop(0);
    deliveries.end();
    try {
      await this.#intakeEnded;
    } finally {
      // An opening in progress removes the subscription itself.
      if (owned && this.#opened) await remove();
      onEnded();
    }
  }

  async #open(): Promise<void> {
    const { deliveries, owned, open, remove } = this.#options;
    const receive = deliveries.receiver();
    let lost = false;
    let replaced = false;
    const handle = await open(
      receive,
      () => {
        if (replaced) return;
        replaced = true;
        lost = true;
        this.#onLost();
      },
      this.#checks.timing,
    );
    // Nothing is awaited between here and the assignment below, so a stream
    // that closes now is seen by one of the two.
    if (this.#stopping) {
      await handle.close();
      if (owned) await remove();
      throw new Error('GcpPubSubBroker disconnected while subscribing');
    }
    if (lost) {
      try {
        await handle.close();
      } finally {
        // Opening again reuses the subscription; only a failed first opening
        // has to remove what it created.
        if (owned && !this.#opened && handle.created === true) await remove();
      }
      throw new Error('Pub/Sub stream closed while opening');
    }
    this.#current = handle;
    this.#opened = true;
    this.#closed = false;
    this.#failures = 0;
  }

  #onLost(): void {
    this.#options.deliveries.supersede();
    if (this.#stopping) return;
    if (!this.#closed) {
      this.#options.write(`Pub/Sub ${this.#options.label} stream closed; re-opening`);
    }
    this.#closed = true;
    // The first opening owns its handle until it keeps or closes it.
    if (this.#opened) this.#schedule();
  }

  #schedule(): void {
    if (this.#stopping || this.#reopening || this.#timer !== undefined) return;
    const delay = REOPEN_DELAYS_MS[Math.min(this.#failures++, REOPEN_DELAYS_MS.length - 1)]!;
    this.#timer = this.#options.clock.setTimeout(() => {
      this.#timer = undefined;
      void this.#reopen();
    }, delay);
  }

  async #reopen(): Promise<void> {
    this.#reopening = true;
    try {
      const previous = this.#current;
      this.#current = undefined;
      await previous?.close();
      if (this.#stopping) return;
      await this.#open();
      this.#options.write(`Pub/Sub ${this.#options.label} stream recovered`);
    } catch {
      // The loss was reported once; a failed attempt only leads to the next.
    } finally {
      this.#reopening = false;
      if (this.#closed) this.#schedule();
    }
  }
}
