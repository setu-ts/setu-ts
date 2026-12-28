/**
 * How one Kafka subscription handles the pages kafkajs hands it.
 *
 * kafkajs never sees a handler's failure: it would decide by the error's name
 * whether the consumer restarts or stops for good, and it counts restarts per
 * consumer, not per message. Here a failed message pauses only its own
 * partition, stays unresolved, and is fetched again when its delay has passed.
 * Only a stale page, a released consumer and a lost group membership leave
 * through kafkajs, or a commit it refuses.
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
import { deadRecord, type KafkaDeadRecord } from './kafka-dead-topic.ts';

/**
 * One Kafka record as kafkajs's `eachBatch` delivers it: the members this
 * broker reads, structurally matching `KafkaMessage`.
 *
 * It carries no `partition`: that comes from the page.
 */
export interface KafkaBatchRecord {
  readonly key: Uint8Array | null;
  readonly value: Uint8Array | null;
  readonly timestamp: string;
  readonly headers?: Record<
    string,
    Uint8Array | string | null | readonly (Uint8Array | string | null)[] | undefined
  >;
  readonly offset: string;
}

/** A group position as kafkajs's `commitOffsetsIfNecessary` takes it. */
interface KafkaPosition {
  topics: { topic: string; partitions: { partition: number; offset: string }[] }[];
}

/**
 * One `eachBatch` page: a single partition's records plus the settlement
 * members kafkajs hands over with it.
 */
export interface KafkaEachBatchPage {
  batch: { topic: string; partition: number; messages: readonly KafkaBatchRecord[] };
  resolveOffset(offset: string): void;
  heartbeat(): Promise<void>;
  commitOffsetsIfNecessary(position?: KafkaPosition): Promise<void>;
  isStale(): boolean;
}

/** The largest body sent uncompressed first: Kafka's default message limit. */
const COMPRESS_FIRST_BYTES = 1_048_576;

/** One header value as kafkajs delivers it. */
type HeaderValue = NonNullable<KafkaBatchRecord['headers']>[string];

/** The UTF-8 bytes of one header value; `null` and `undefined` count none. */
function valueBytes(value: HeaderValue): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return new TextEncoder().encode(value).length;
  if (value instanceof Uint8Array) return value.length;
  return value.reduce((total, part) => total + valueBytes(part), 0);
}

/** The bytes a record fills in a request: its key, its value and every header, name included. */
function recordBytes(record: KafkaBatchRecord): number {
  let total = (record.key?.length ?? 0) + (record.value?.length ?? 0);
  for (const [name, value] of Object.entries(record.headers ?? {})) {
    total += new TextEncoder().encode(name).length + valueBytes(value);
  }
  return total;
}

/**
 * How often a page heartbeats while something in it takes long. kafkajs
 * heartbeats only from its runner, never while `eachBatch` is pending, so a
 * member would be evicted after the session timeout (30 s by default). The
 * page's `heartbeat()` sends at most once per `heartbeatInterval` (3 s by
 * default), so ticking more often costs nothing.
 */
const HEARTBEAT_TICK_MS = 1_000;

/** Timer source; `IRuntimeServices` satisfies it. */
interface DeliveryClock {
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** What a delivery needs from its broker and subscription. */
export interface KafkaDeliveryOptions {
  readonly topic: string;
  readonly groupId: string;
  /** The most messages one handler call receives. */
  readonly maxSize: number;
  /** Names the handler in log lines: `message` or `batch`. */
  readonly kind: 'message' | 'batch';
  /**
   * The retry policy, or `null` for a private subscription, whose failed
   * message is reported and skipped.
   */
  readonly policy: ResolvedConsumerRetry | null;
  /** Where spent messages go; `null` when nothing is dead-lettered. */
  readonly deadTopic: string | null;
  readonly clock: DeliveryClock;
  readonly logger: GuardedLogger | undefined;
  /** Decodes one record; what it throws makes the message unreadable. */
  readonly read: (record: KafkaBatchRecord, partition: number) => BatchMessage<unknown>;
  /** Runs the application's handler. */
  readonly handle: (items: readonly BatchMessage<unknown>[]) => void | Promise<void>;
  /** Sends a copy to the dead-letter topic and waits for the acknowledgement. */
  readonly publishCopy: (
    topic: string,
    record: KafkaDeadRecord,
    isCompressed: boolean,
  ) => Promise<unknown>;
  /** Stops or restarts fetching one partition. */
  readonly pause: (partition: number) => void;
  readonly resume: (partition: number) => void;
  /** Whether the subscription is still wanted. */
  readonly isWanted: () => boolean;
  /** Counts a running delivery for the wait at stop. */
  readonly track: <T>(work: Promise<T>) => Promise<T>;
}

/** A message waiting for its copy in the dead-letter topic. */
interface PendingCopy {
  readonly record: KafkaBatchRecord;
  readonly error: unknown;
}

/** The messages at the head of a partition that are not settled yet. */
interface Held {
  readonly first: string;
  /** The last message of the latest attempt, or of the copies still to be sent. */
  last: string;
  attempts: number;
  /** The copies still to be sent; `null` while the handler has attempts left. */
  copies: PendingCopy[] | null;
  /** Set while the partition waits for its delay. */
  timer: { handle: TimerHandle } | null;
  /** Whether a spent message holds the partition because its copy failed. */
  blocked: boolean;
}

/** Handles the pages of one Kafka subscription. */
export class KafkaDelivery {
  readonly #options: KafkaDeliveryOptions;
  readonly #held = new Map<number, Held>();
  /** The partitions whose position this member has committed. */
  readonly #positioned = new Set<number>();
  #current: Promise<unknown> | null = null;
  #stopping = false;
  #abandoned = false;

  /** @param options - The subscription this handles */
  constructor(options: KafkaDeliveryOptions) {
    this.#options = options;
  }

  /** The handler call running now, its settlement included; it may reject. */
  get current(): Promise<unknown> | null {
    return this.#current;
  }

  /** Whether a spent message holds a partition because its copy cannot be stored. */
  get blocked(): boolean {
    return [...this.#held.values()].some((held) => held.blocked);
  }

  /**
   * Handles one page, one handler call after another.
   *
   * @param page - The page kafkajs delivered
   * @returns Resolves when the page is handled, or when the rest of it waits
   * @throws When its `run()` failed or it lost its group membership; the
   *   messages not settled stay uncommitted
   */
  async page(page: KafkaEachBatchPage): Promise<void> {
    const { partition, messages } = page.batch;
    let index = 0;
    while (index < messages.length) {
      if (this.#stopping) {
        this.#options.pause(partition);
        return;
      }
      this.#requireWanted();
      if (page.isStale()) return;
      const first = messages[index]!.offset;
      let held = this.#held.get(partition);
      if (held !== undefined && held.first !== first) {
        // Another member settled the message while this one did not own the
        // partition, so its attempts mean nothing here.
        this.#release(partition, held);
        held = undefined;
      }
      if (held?.timer) {
        // Fetched before its delay has passed: a consumer that restarted has
        // forgotten the pause.
        this.#options.pause(partition);
        return;
      }
      if (!this.#positioned.has(partition)) {
        // A new group has no position until it commits one. Without this, a member
        // lost before the first success would let the group continue at the end of
        // the partition and skip the message.
        await page.commitOffsetsIfNecessary({
          topics: [{ topic: page.batch.topic, partitions: [{ partition, offset: first }] }],
        });
        this.#positioned.add(partition);
        // The subscription may have stopped, or lost the partition, meanwhile.
        continue;
      }
      const chunk = this.#chunk(messages, index, held?.last);
      held ??= {
        first,
        last: chunk[chunk.length - 1]!.offset,
        attempts: 0,
        copies: null,
        timer: null,
        blocked: false,
      };
      if (!(await this.#run(page, chunk, held))) return;
      await page.heartbeat();
      await page.commitOffsetsIfNecessary();
      index += chunk.length;
    }
  }

  /**
   * Forgets the partitions this member no longer owns and lets them be fetched
   * again: kafkajs keeps a pause over a rebalance.
   *
   * @param assigned - The partitions assigned to this member now
   */
  assigned(assigned: readonly number[]): void {
    for (const partition of [...this.#positioned]) {
      if (!assigned.includes(partition)) this.#positioned.delete(partition);
    }
    for (const [partition, held] of [...this.#held]) {
      if (assigned.includes(partition)) continue;
      this.#release(partition, held);
      if (!this.#stopping) this.#options.resume(partition);
    }
  }

  /** Takes no further message and cancels every waiting retry. */
  stop(): void {
    this.#stopping = true;
    for (const [partition, held] of [...this.#held]) this.#release(partition, held);
  }

  /**
   * Sends no more heartbeats for the handler that is running: nobody waits for
   * it any longer, and the group can give its partition to another member.
   */
  abandon(): void {
    this.#abandoned = true;
  }

  #requireWanted(): void {
    if (!this.#options.isWanted()) {
      throw new Error('KafkaBroker released this consumer; the record is left uncommitted');
    }
  }

  /** The next messages for one handler call; a retried chunk keeps its bounds. */
  #chunk(
    messages: readonly KafkaBatchRecord[],
    index: number,
    last: string | undefined,
  ): readonly KafkaBatchRecord[] {
    if (last === undefined) return messages.slice(index, index + this.#options.maxSize);
    const bound = BigInt(last);
    let end = index + 1;
    while (end < messages.length && BigInt(messages[end]!.offset) <= bound) end++;
    return messages.slice(index, end);
  }

  /** Runs one attempt under heartbeats. @returns Whether the chunk is settled */
  async #run(
    page: KafkaEachBatchPage,
    chunk: readonly KafkaBatchRecord[],
    held: Held,
  ): Promise<boolean> {
    let lost: { error: unknown } | undefined;
    const work = this.#options.track(this.#attempt(page, chunk, held, () => lost !== undefined));
    this.#current = work;
    const stopTicking = this.#tick(
      () => page.heartbeat(),
      (error) => {
        lost = { error };
      },
    );
    try {
      const settled = await work;
      // The handler has ended, so no second copy of the message can run beside
      // it: only now may kafkajs join the group again.
      if (lost !== undefined) throw lost.error;
      return settled;
    } finally {
      this.#current = null;
      stopTicking();
    }
  }

  #tick(heartbeat: () => Promise<void>, onLost: (error: unknown) => void): () => void {
    const { clock } = this.#options;
    let handle: TimerHandle;
    let stopped = false;
    const schedule = (): void => {
      handle = clock.setTimeout(() => {
        if (this.#abandoned) return;
        heartbeat().then(() => {
          if (!stopped) schedule();
        }, onLost);
      }, HEARTBEAT_TICK_MS);
    };
    schedule();
    return () => {
      stopped = true;
      clock.clearTimeout(handle);
    };
  }

  async #attempt(
    page: KafkaEachBatchPage,
    chunk: readonly KafkaBatchRecord[],
    held: Held,
    isLost: () => boolean,
  ): Promise<boolean> {
    const { partition } = page.batch;
    if (held.copies === null && !(await this.#handle(partition, chunk, held))) return false;
    if (!(await this.#copy(partition, held, isLost))) return false;
    // The copies may cover more messages than this fetch returned.
    page.resolveOffset(held.last);
    this.#release(partition, held);
    return true;
  }

  /**
   * Hands the chunk to the application and decides what follows a failure.
   *
   * @returns Whether no further attempt is due; `held.copies` then lists the
   *   messages to dead-letter
   */
  async #handle(
    partition: number,
    chunk: readonly KafkaBatchRecord[],
    held: Held,
  ): Promise<boolean> {
    const { policy, logger } = this.#options;
    held.attempts++;
    held.last = chunk[chunk.length - 1]!.offset;
    const items: BatchMessage<unknown>[] = [];
    const unreadable = new Map<KafkaBatchRecord, unknown>();
    for (const record of chunk) {
      try {
        items.push(this.#options.read(record, partition));
      } catch (error) {
        unreadable.set(record, new UnreadableMessageError(error));
      }
    }
    // Without a dead-letter topic an unreadable message holds its partition,
    // so the readable ones beside it are not handled again and again.
    let failure: { error: unknown } | undefined;
    if (unreadable.size > 0 && policy?.retry === false) {
      failure = { error: [...unreadable.values()][0] };
    } else if (items.length > 0) {
      try {
        await this.#options.handle(items);
      } catch (error) {
        failure = { error };
      }
    }

    const where = this.#where(partition, held);
    if (policy === null) {
      const errors = [...unreadable.values(), ...(failure === undefined ? [] : [failure.error])];
      for (const error of errors) {
        logger?.error(`${this.#failed(where)}; the message is skipped: ${describeError(error)}`);
      }
      held.copies = [];
      return true;
    }
    if (failure === undefined) {
      held.copies = [...unreadable].map(([record, error]) => ({ record, error }));
      return true;
    }
    const { error } = failure;
    const spent =
      policy.retry &&
      ((await isFinalFailure(error, policy, (described) =>
        logger?.error(`Kafka retry classifier failed for topic ${this.#topic}: ${described}`),
      )) ||
        held.attempts >= policy.maxAttempts);
    if (spent) {
      held.copies = chunk.map((record) => ({ record, error: unreadable.get(record) ?? error }));
      return true;
    }
    const delay = retryDelay(policy, held.attempts);
    const budget = policy.retry ? ` of ${policy.maxAttempts}` : '';
    logger?.warn(
      `${this.#failed(where)} (attempt ${held.attempts}${budget}, next in ${delay} ms): ${describeError(error)}`,
    );
    this.#hold(partition, held, delay);
    return false;
  }

  /** Sends the pending copies in order. @returns Whether none is left */
  async #copy(partition: number, held: Held, isLost: () => boolean): Promise<boolean> {
    const { policy, deadTopic, logger } = this.#options;
    const copies = held.copies!;
    while (copies.length > 0) {
      const { record, error } = copies[0]!;
      if (isLost() || !this.#options.isWanted()) {
        if (this.#options.isWanted()) this.#held.set(partition, held);
        return false;
      }
      let remark: string;
      try {
        const about = deadLetterHeaders(this.#options.topic, held.attempts, error);
        // The limit counts the compressed size of a request, and the original
        // may have been compressed. The whole record — key, value and every
        // header — decides whether it is compressed first: Kafka ends the
        // connection of a request over 100 MB instead of refusing it.
        const isLarge = recordBytes(record) > COMPRESS_FIRST_BYTES;
        const send =
          (from: KafkaBatchRecord, headers: Readonly<Record<string, string>>, gzip: boolean) =>
          (): Promise<unknown> =>
            this.#options.publishCopy(deadTopic!, deadRecord(from, headers), gzip);
        // A header name that is not UTF-8 is longer in the copy.
        const { headers: _omitted, ...bare } = record;
        remark = await storeDeadLetter([
          send(record, about, isLarge),
          send(record, {}, isLarge),
          // All compressed tries of a large body come before the plain ones.
          isLarge ? send(bare, {}, true) : send(record, {}, true),
          isLarge ? send(record, {}, false) : send(bare, {}, false),
          send(bare, {}, !isLarge),
        ]);
      } catch (cause) {
        if (!held.blocked) {
          logger?.error(
            describeLogText(
              `Kafka cannot store the failed message of topic ${this.#topic}, ${this.#position(partition, record.offset)}, in topic ${JSON.stringify(deadTopic)}: ${describeError(cause)}. ` +
                `That topic must exist and accept writes; until then this partition waits. The message failed with: ${describeError(error)}`,
            ),
          );
        }
        held.blocked = true;
        this.#hold(partition, held, policy!.delaysMs[policy!.delaysMs.length - 1]!);
        return false;
      }
      copies.shift();
      logger?.error(
        describeLogText(
          `Kafka dead-lettered a message of topic ${this.#topic} to ${JSON.stringify(deadTopic)}, ${this.#position(partition, record.offset)}, attempts ${held.attempts}${remark}: ${describeError(error)}`,
        ),
      );
    }
    return true;
  }

  /** Keeps the chunk unsettled and fetches its partition again after a delay. */
  #hold(partition: number, held: Held, delay: number): void {
    if (this.#stopping || !this.#options.isWanted()) return;
    this.#held.set(partition, held);
    this.#options.pause(partition);
    held.timer = {
      handle: this.#options.clock.setTimeout(() => {
        held.timer = null;
        this.#options.resume(partition);
      }, delay),
    };
  }

  #release(partition: number, held: Held): void {
    if (held.timer !== null) this.#options.clock.clearTimeout(held.timer.handle);
    held.timer = null;
    if (this.#held.get(partition) === held) this.#held.delete(partition);
  }

  get #topic(): string {
    return JSON.stringify(this.#options.topic);
  }

  #failed(where: string): string {
    return `Kafka ${this.#options.kind} handler failed for topic ${this.#topic} (group ${JSON.stringify(
      this.#options.groupId,
    )}), ${where}`;
  }

  #position(partition: number, offset: string): string {
    return `partition ${partition} offset ${offset}`;
  }

  #where(partition: number, held: Held): string {
    return held.first === held.last
      ? this.#position(partition, held.first)
      : `partition ${partition} offsets ${held.first} to ${held.last}`;
  }
}
