/**
 * Runs the handlers of one Pub/Sub subscription and settles its messages.
 *
 * A message is settled at most once. What a replaced stream delivered is never
 * settled: the service delivers it again.
 *
 * @module
 */
import type { BatchMessage, TimerHandle } from '@setu-ts/common';
import { withDeadline } from '@setu-ts/common';
import { PublishTimeoutError } from '../errors.ts';
import { type BatchAccumulator, createBatchAccumulator } from './batch-accumulator.ts';
import type { ResolvedConsumerRetry } from './consumer-retry.ts';
import { sharedVerdict, UnreadableMessageError } from './failure-policy.ts';
import { HandlerDrain } from './handler-drain.ts';
import type { IPubSubTransport } from './pubsub-broker.ts';
import type { PubSubOrdering } from './pubsub-ordering.ts';

/** One delivery as the transport hands it over. */
export type PubSubMessage = Parameters<Parameters<IPubSubTransport['open']>[2]>[0];

/** The runtime timers this module uses. */
interface DeliveryClock {
  hrtime(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** A clock for bounded calls whose bounds can all be ended at once. */
export interface CancellableTiming {
  readonly timing: {
    hrtime(): number;
    setTimer(fn: () => void, ms: number): TimerHandle;
    clearTimer(handle: TimerHandle): void;
  };
  /** Ends every bound still running, as if its time had passed. */
  cancel(): void;
}

/**
 * Builds the clock for `withDeadline` calls that a closing subscription must
 * not wait for.
 *
 * @param clock - The runtime timers
 * @returns The clock and the call that ends its bounds
 */
export function cancellableTiming(clock: DeliveryClock): CancellableTiming {
  const bounds = new Map<TimerHandle, () => void>();
  return {
    timing: {
      hrtime: () => clock.hrtime(),
      setTimer: (fn, ms) => {
        const handle = clock.setTimeout(fn, ms);
        bounds.set(handle, fn);
        return handle;
      },
      clearTimer: (handle) => {
        clock.clearTimeout(handle);
        bounds.delete(handle);
      },
    },
    cancel: () => {
      for (const end of [...bounds.values()]) end();
    },
  };
}

/** What one subscription's deliveries need from the broker. */
export interface PubSubDeliveriesOptions {
  readonly topic: string;
  readonly clock: DeliveryClock;
  /** `null` gives every failed message back at once: the reply inbox. */
  readonly policy: ResolvedConsumerRetry | null;
  /** Receives a message no further attempt can help; absent gives it back. */
  readonly deadLetterTopic?: string | undefined;
  /** Handlers running at once. */
  readonly concurrency: number;
  /** Bounds of a batch subscription; absent handles message by message. */
  readonly batch?: { readonly maxSize: number; readonly maxWaitMs: number } | undefined;
  /** Runs messages of one ordering key one after another. */
  readonly ordering?: PubSubOrdering | undefined;
  /** Decodes a payload; what it throws makes the message unreadable. */
  readonly deserialize: (payload: string) => unknown;
  /** Runs the application's handler. */
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
  /** The log line of a failed handler. */
  readonly describeFailure: (error: unknown) => string;
  readonly forward: IPubSubTransport['publish'];
  readonly write: (message: string) => void;
  /** Counts a delivery as running until its promise settles. */
  readonly track: <T>(work: Promise<T>) => Promise<T>;
}

/** A dead-letter copy always has this bound, so that a stalled send ends. */
const FORWARD_TIMEOUT_MS = 15_000;

/** @internal */
export class PubSubDeliveries {
  readonly #options: PubSubDeliveriesOptions;
  readonly #forwards: CancellableTiming;
  readonly #accumulator: BatchAccumulator<PubSubMessage> | undefined;
  readonly #idle: HandlerDrain;
  /** Messages of the current stream that are neither acknowledged nor given back. */
  readonly #unsettled = new Set<PubSubMessage>();
  /** Those of them a handler has started on. */
  readonly #started = new Set<PubSubMessage>();
  readonly #waiting: Array<() => void> = [];
  #active = 0;
  #stream = 0;
  #stopped = false;

  /** @param options - The subscription's rules and seams */
  constructor(options: PubSubDeliveriesOptions) {
    this.#options = options;
    this.#forwards = cancellableTiming(options.clock);
    this.#idle = new HandlerDrain(options.clock);
    this.#accumulator =
      options.batch === undefined
        ? undefined
        : createBatchAccumulator<PubSubMessage>({
            clock: options.clock,
            ...options.batch,
            onFlush: (messages) => this.#track(this.#settleBatch(messages)),
          });
  }

  /**
   * Starts to accept the deliveries of one stream.
   *
   * @returns Takes one delivery; it ignores those of a stream that was replaced
   */
  receiver(): (message: PubSubMessage) => void {
    const stream = this.#stream;
    return (message) => {
      if (stream !== this.#stream) return;
      this.#unsettled.add(message);
      if (this.#stopped) this.#settleQuietly(message, 'nack');
      else if (this.#accumulator !== undefined) this.#accumulator.add(message);
      else void this.#inOrder(message).catch(() => this.#reportSettlement());
    };
  }

  /** The stream is gone: nothing it delivered can be settled any more. */
  supersede(): void {
    this.#stream++;
    this.#unsettled.clear();
    this.#options.ordering?.clear();
    this.#accumulator?.dispose();
    this.#wakeWaiting();
  }

  /** Gives back what no handler has started on; running handlers continue. */
  stop(): void {
    this.#stopped = true;
    this.#accumulator?.dispose();
    for (const message of [...this.#unsettled]) {
      if (!this.#started.has(message)) this.#settleQuietly(message, 'nack');
    }
    this.#wakeWaiting();
  }

  /**
   * Waits until every running delivery is settled, or the bound passes.
   *
   * @param timeoutMs - The bound
   * @returns How many deliveries still run
   */
  idle(timeoutMs: number): Promise<number> {
    return this.#idle.wait('rest', timeoutMs);
  }

  /** Gives back what is still being handled; a late result settles nothing. */
  end(): void {
    this.#stopped = true;
    for (const message of [...this.#unsettled]) this.#settleQuietly(message, 'nack');
    this.supersede();
    this.#forwards.cancel();
  }

  #track<T>(work: Promise<T>): Promise<T> {
    return this.#options.track(this.#idle.track('rest', work));
  }

  #inOrder(message: PubSubMessage): Promise<unknown> {
    const run = () => this.#inSlot(message);
    const { ordering } = this.#options;
    if (ordering === undefined) return run();
    const { orderingKey, messageId } = message;
    return ordering.run(
      {
        ...(orderingKey !== undefined && { orderingKey }),
        ...(messageId !== undefined && { messageId }),
        nack: () => this.#settle(message, 'nack'),
      },
      run,
    );
  }

  /** Handles one message once fewer than `concurrency` handlers run. */
  async #inSlot(message: PubSubMessage): Promise<boolean> {
    if (this.#active < this.#options.concurrency) this.#active++;
    else await new Promise<void>((resolve) => this.#waiting.push(resolve));
    try {
      // Given back, or its stream was replaced, while it waited.
      if (!this.#unsettled.has(message)) return !this.#stopped;
      return await this.#track(this.#handleOne(message));
    } finally {
      // The slot passes to the next in line, so that no newcomer takes it.
      const next = this.#waiting.shift();
      if (next === undefined) this.#active--;
      else next();
    }
  }

  /** Lets every waiting message see that it no longer has to wait. */
  #wakeWaiting(): void {
    for (const wake of this.#waiting.splice(0)) {
      this.#active++;
      wake();
    }
  }

  /**
   * Lets the caller count the delivery as running first: a handler may call
   * its own `unsubscribe()` before it awaits anything.
   */
  #beforeHandler(): Promise<void> {
    return Promise.resolve();
  }

  /** @returns Whether the message is done, as the ordering gate needs to know */
  async #handleOne(message: PubSubMessage): Promise<boolean> {
    this.#started.add(message);
    try {
      await this.#beforeHandler();
      if (!this.#unsettled.has(message)) return true;
      await this.#options.handle([this.#read(message)]);
    } catch (error) {
      if (!this.#unsettled.has(message)) return true;
      this.#options.write(this.#options.describeFailure(error));
      return await this.#fail(message, this.#verdictOn(error));
    } finally {
      this.#started.delete(message);
    }
    this.#settle(message, 'ack');
    return true;
  }

  /** Settles one batch: together when the handler ran, alone when unreadable. */
  async #settleBatch(messages: readonly PubSubMessage[]): Promise<void> {
    const items: BatchMessage<unknown>[] = [];
    const readable: PubSubMessage[] = [];
    for (const message of messages) this.#started.add(message);
    try {
      await this.#beforeHandler();
      for (const message of messages) {
        try {
          items.push(this.#read(message));
          readable.push(message);
        } catch (error) {
          await this.#failQuietly(message, this.#verdictOn(error));
        }
      }
      if (!readable.some((message) => this.#unsettled.has(message))) return;
      try {
        await this.#options.handle(items);
      } catch (error) {
        if (!readable.some((message) => this.#unsettled.has(message))) return;
        this.#options.write(this.#options.describeFailure(error));
        const verdict = this.#verdictOn(error);
        for (const message of readable) await this.#failQuietly(message, verdict);
        return;
      }
      for (const message of readable) this.#settleQuietly(message, 'ack');
    } finally {
      for (const message of messages) this.#started.delete(message);
    }
  }

  #read(message: PubSubMessage): BatchMessage<unknown> {
    let payload: unknown;
    try {
      payload = this.#options.deserialize(message.payload);
    } catch (error) {
      throw new UnreadableMessageError(error);
    }
    const { messageId, timestamp } = message;
    return {
      message: payload,
      metadata: {
        topic: this.#options.topic,
        headers: message.attributes ?? {},
        ...(messageId !== undefined && { messageId }),
        ...(timestamp !== undefined && { timestamp }),
      },
    };
  }

  /** Whether a failure is final; `isRetryable` is asked once. */
  #verdictOn(error: unknown): () => Promise<boolean> {
    const { policy, write } = this.#options;
    if (policy?.retry !== true) return () => Promise.resolve(false);
    return sharedVerdict(error, policy, () => write('Pub/Sub retry classifier failed'));
  }

  /** Gives a failed message back, or stores its copy and acknowledges it. */
  async #fail(message: PubSubMessage, verdict: () => Promise<boolean>): Promise<boolean> {
    const { deadLetterTopic } = this.#options;
    const final = await verdict();
    // It may have been given back while `isRetryable` was still answering.
    if (!this.#unsettled.has(message)) return false;
    if (!final || deadLetterTopic === undefined) {
      this.#settle(message, 'nack');
      return false;
    }
    try {
      await withDeadline(
        () =>
          this.#options.forward(
            deadLetterTopic,
            message.bytes ?? new TextEncoder().encode(message.payload),
            { ...message.attributes, 'setu-dead-letter-reason': 'not-retryable' },
          ),
        {
          timeoutMs: FORWARD_TIMEOUT_MS,
          onTimeout: () =>
            new PublishTimeoutError(
              `Pub/Sub dead-letter forward to ${JSON.stringify(deadLetterTopic)} timed out`,
              { topic: deadLetterTopic, timeoutMs: FORWARD_TIMEOUT_MS },
            ),
          timing: this.#forwards.timing,
        },
      );
    } catch {
      this.#settle(message, 'nack');
      return false;
    }
    this.#settle(message, 'ack');
    return true;
  }

  async #failQuietly(message: PubSubMessage, verdict: () => Promise<boolean>): Promise<void> {
    if (!this.#unsettled.has(message)) return;
    try {
      await this.#fail(message, verdict);
    } catch {
      this.#reportSettlement();
    }
  }

  #settle(message: PubSubMessage, how: 'ack' | 'nack'): void {
    if (this.#unsettled.delete(message)) message[how]();
  }

  #settleQuietly(message: PubSubMessage, how: 'ack' | 'nack'): void {
    try {
      this.#settle(message, how);
    } catch {
      this.#reportSettlement();
    }
  }

  #reportSettlement(): void {
    this.#options.write('Pub/Sub message settlement failed');
  }
}
