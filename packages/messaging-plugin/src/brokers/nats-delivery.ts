/**
 * Runs the handlers of one NATS subscription and settles its messages.
 *
 * A failed message is given back with a delay and counted by JetStream itself.
 * After its last attempt a copy is stored, and only then is the message ended.
 * While a message is held here, waiting for a free slot or being handled, the
 * server is told so well before its acknowledgement wait runs out.
 *
 * @module
 */
import type { BatchMessage, TimerHandle } from '@setu-ts/common';
import type { GuardedLogger } from './broker-logger.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { describeError, describeLogText } from './describe-error.ts';
import {
  deadLetterHeaders,
  isFinalFailure,
  retryDelay,
  storeDeadLetter,
  UnreadableMessageError,
} from './failure-policy.ts';

/** One JetStream delivery: the members of the client's `JsMsg` this broker reads. */
export interface NatsDelivery {
  /** The subject the message was published to. */
  readonly subject: string;
  readonly data: Uint8Array;
  /** The stream sequence. */
  readonly seq: number;
  readonly info?: {
    readonly timestampNanos?: number | bigint;
    /** How often the message was delivered, this time included. */
    readonly deliveryCount?: number;
  };
  readonly headers: unknown;
  ack(): void;
  /** Gives the message back, to be delivered again after `delayMs`. */
  nak(delayMs?: number): void;
  /** Restarts the acknowledgement wait. */
  working(): void;
  /** Ends the message without another delivery. */
  term(): void;
}

/** The runtime timers this module uses. */
interface DeliveryClock {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** What one subscription's deliveries need from the broker. */
export interface NatsDeliveriesOptions {
  /** The subscription's topic, for log lines. */
  readonly topic: string;
  /** `null` logs a failed message and skips it: `fanOut` and the reply inbox. */
  readonly policy: ResolvedConsumerRetry | null;
  /** Whether the stream keeps the copy of a spent message published to `subject`. */
  readonly keepsCopy: (subject: string) => boolean;
  /** Handlers running at once. */
  readonly concurrency: number;
  /** The consumer's acknowledgement wait. */
  readonly ackWaitMs: number;
  readonly clock: DeliveryClock;
  readonly logger: GuardedLogger | undefined;
  /** Decodes one message; what it throws makes the message unreadable. */
  readonly read: (delivery: NatsDelivery) => BatchMessage<unknown>;
  /** Runs the application's handler. */
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
  /** The ways to store a copy, each smaller than the one before; see `storeDeadLetter`. */
  readonly copiesOf: (
    delivery: NatsDelivery,
    about: Readonly<Record<string, string>>,
  ) => readonly (() => Promise<unknown>)[];
  /** Counts a delivery as running until its promise settles. */
  readonly track: (work: Promise<void>) => Promise<void>;
}

/** The longest time between two "still working" answers. */
const MAX_WORKING_INTERVAL_MS = 10_000;

/**
 * The interval between two "still working" answers for one acknowledgement
 * wait: a third of it, bounded above.
 *
 * @param ackWaitMs - The consumer's acknowledgement wait, in ms
 */
function workingIntervalMs(ackWaitMs: number): number {
  return Math.max(1, Math.min(MAX_WORKING_INTERVAL_MS, ackWaitMs / 3));
}

/** @internal */
export class NatsDeliveries {
  readonly #options: NatsDeliveriesOptions;
  #intervalMs: number;
  /** Messages received and not settled. */
  readonly #held = new Set<NatsDelivery>();
  readonly #waiting: NatsDelivery[] = [];
  #running = 0;
  #stopped = false;
  #timer: TimerHandle | undefined;

  /** @param options - The subscription's rules and seams */
  constructor(options: NatsDeliveriesOptions) {
    this.#options = options;
    this.#intervalMs = workingIntervalMs(options.ackWaitMs);
  }

  /**
   * Uses the acknowledgement wait of the consumer that exists now: recovering
   * a lost consumer can find one whose wait is shorter than the one this
   * started with.
   *
   * @param ackWaitMs - The consumer's acknowledgement wait, in ms
   */
  setAckWait(ackWaitMs: number): void {
    const intervalMs = workingIntervalMs(ackWaitMs);
    if (intervalMs === this.#intervalMs) return;
    this.#intervalMs = intervalMs;
    // A pending timer means a message is held here: restart it, so the next
    // answer comes at the new interval. With none held, none is started.
    if (this.#timer === undefined) return;
    this.#options.clock.clearTimeout(this.#timer);
    this.#timer = this.#options.clock.setTimeout(() => this.#tick(), intervalMs);
  }

  /**
   * Handles one message as soon as fewer than `concurrency` handlers run.
   *
   * @param delivery - The message
   */
  accept(delivery: NatsDelivery): void {
    if (this.#stopped) {
      this.#settle(() => delivery.nak());
      return;
    }
    this.hold(delivery);
    this.#waiting.push(delivery);
    this.#next();
  }

  #next(): void {
    while (this.#running < this.#options.concurrency) {
      const delivery = this.#waiting.shift();
      if (delivery === undefined) return;
      this.#running++;
      const work = this.#options.track(this.handle([delivery]));
      void work
        .catch((error: unknown) => this.#reportSettlement(error))
        .finally(() => {
          this.#running--;
          this.#next();
        });
    }
  }

  /**
   * Keeps a message from being delivered again while it is held here.
   *
   * @param delivery - The message; it is released when it is settled
   */
  hold(delivery: NatsDelivery): void {
    this.#held.add(delivery);
    this.#timer ??= this.#options.clock.setTimeout(() => this.#tick(), this.#intervalMs);
  }

  #tick(): void {
    for (const delivery of this.#held) this.#settle(() => delivery.working());
    this.#timer = this.#options.clock.setTimeout(() => this.#tick(), this.#intervalMs);
  }

  #release(deliveries: readonly NatsDelivery[]): void {
    for (const delivery of deliveries) this.#held.delete(delivery);
    if (this.#held.size > 0 || this.#timer === undefined) return;
    this.#options.clock.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /**
   * Takes no further message. Those still waiting for a slot, or given here,
   * go back to the server for another process; running handlers continue.
   *
   * @param collected - Messages of a page that will not be handled
   */
  stop(collected: readonly NatsDelivery[] = []): void {
    this.#stopped = true;
    this.giveBack([...this.#waiting.splice(0), ...collected]);
  }

  /**
   * Returns messages that will not be handled here to the server, to be delivered again.
   *
   * @param collected - Messages held through {@linkcode hold}
   */
  giveBack(collected: readonly NatsDelivery[]): void {
    for (const delivery of collected) this.#settle(() => delivery.nak());
    this.#release(collected);
  }

  /** Whether a message is held here that is not settled. */
  get holding(): boolean {
    return this.#held.size > 0;
  }

  /** Forgets every message; the connection is about to close. */
  abandon(): void {
    this.#release([...this.#held]);
  }

  /**
   * Runs the handler for these messages and settles each of them.
   *
   * @param deliveries - One message, or one batch
   * @returns Rejects only when the connection refuses an acknowledgement
   */
  async handle(deliveries: readonly NatsDelivery[]): Promise<void> {
    try {
      const items: BatchMessage<unknown>[] = [];
      const readable: NatsDelivery[] = [];
      for (const delivery of deliveries) {
        try {
          items.push(this.#options.read(delivery));
          readable.push(delivery);
        } catch (error) {
          await this.#fail([delivery], new UnreadableMessageError(error));
        }
      }
      if (items.length === 0) return;
      try {
        await this.#options.handle(items);
      } catch (error) {
        await this.#fail(readable, error);
        return;
      }
      // Outside the handler's `try`: an acknowledgement the connection refuses
      // is not a handler failure.
      for (const delivery of readable) delivery.ack();
    } finally {
      this.#release(deliveries);
    }
  }

  /** Decides per message between another attempt, a stored copy, and skipping. */
  async #fail(failed: readonly NatsDelivery[], error: unknown): Promise<void> {
    const { policy, logger } = this.#options;
    if (policy === null) {
      logger?.error(`${this.#failed(failed)}; skipped: ${describeError(error)}`);
      for (const delivery of failed) delivery.term();
      return;
    }
    const final =
      policy.retry &&
      (await isFinalFailure(error, policy, (described) =>
        logger?.error(
          describeLogText(
            `NATS retry classifier failed for topic ${this.#options.topic}: ${described}`,
          ),
        ),
      ));
    // Those forgotten while `isRetryable` was answering come again by themselves.
    const deliveries = failed.filter((delivery) => this.#held.has(delivery));
    if (deliveries.length < failed.length) {
      const forgotten = failed.filter((delivery) => !deliveries.includes(delivery));
      logger?.warn(
        `${this.#failed(forgotten)}; the server delivers it again: ${describeError(error)}`,
      );
    }
    const again: NatsDelivery[] = [];
    const spent: NatsDelivery[] = [];
    for (const delivery of deliveries) {
      const isSpent = policy.retry && (final || attemptOf(delivery) >= policy.maxAttempts);
      (isSpent ? spent : again).push(delivery);
    }
    if (again.length > 0) {
      const attempt = Math.max(...again.map(attemptOf));
      const budget = policy.retry ? ` of ${policy.maxAttempts}` : '';
      logger?.warn(
        `${this.#failed(again)} (attempt ${attempt}${budget}, next in ${retryDelay(policy, attempt)} ms): ${describeError(error)}`,
      );
      for (const delivery of again) delivery.nak(retryDelay(policy, attemptOf(delivery)));
    }
    for (const delivery of spent) await this.#keepCopy(delivery, error, policy);
  }

  /** Stores the copy and ends the message; without a copy it is given back. */
  async #keepCopy(
    delivery: NatsDelivery,
    error: unknown,
    policy: ResolvedConsumerRetry,
  ): Promise<void> {
    const attempts = attemptOf(delivery);
    const { logger } = this.#options;
    let reason = 'the stream would not keep the copy';
    if (this.#options.keepsCopy(delivery.subject)) {
      try {
        const about = deadLetterHeaders(delivery.subject, attempts, error);
        const remark = await storeDeadLetter(this.#options.copiesOf(delivery, about));
        delivery.term();
        logger?.error(
          `${this.#failed([delivery])} and was dead-lettered, attempts ${attempts}${remark}: ${describeError(error)}`,
        );
        return;
      } catch (cause) {
        reason = describeError(cause);
      }
    }
    const delay = policy.delaysMs[policy.delaysMs.length - 1]!;
    logger?.error(
      describeLogText(
        `${this.#failed([delivery])}, attempts ${attempts}, and could not be dead-lettered (${reason}); ` +
          `it is delivered again in ${delay} ms: ${describeError(error)}`,
      ),
    );
    delivery.nak(delay);
  }

  #failed(deliveries: readonly NatsDelivery[]): string {
    const [first] = deliveries;
    return describeLogText(
      deliveries.length === 1
        ? `NATS message ${first!.seq} of ${first!.subject} failed`
        : `NATS batch of ${deliveries.length} messages of ${this.#options.topic} failed`,
    );
  }

  /** Runs a settlement whose failure means only that the message comes again. */
  #settle(settle: () => void): void {
    try {
      settle();
    } catch (error) {
      this.#reportSettlement(error);
    }
  }

  #reportSettlement(error: unknown): void {
    this.#options.logger?.error(
      `NATS could not settle a message of ${this.#options.topic}; it is delivered again: ${describeError(error)}`,
    );
  }
}

/** Which delivery of a message this is, starting at 1. */
function attemptOf(delivery: NatsDelivery): number {
  return delivery.info?.deliveryCount ?? 1;
}
