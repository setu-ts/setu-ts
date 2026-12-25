/**
 * Fake AMQP 0-9-1 client for testing RabbitMqQueue.
 *
 * Records all method calls and simulates RabbitMQ behavior.
 * Faithfully mirrors the real amqplib shape including:
 * - Buffer.isBuffer(content) check on publish (throws otherwise)
 * - Returns false (not null) for empty queue on get()
 * - Routes delay queue publishes to ready queue for testing
 * - Publisher confirms (probed against amqplib 0.10.x and RabbitMQ 4): the
 *   connection HAS `createConfirmChannel()`, as every real one does, and on a
 *   confirm channel `publish`'s fifth argument is called with `null` once the
 *   broker accepts the message or with an error when it refuses it. Before
 *   0.9.0 this fake had no confirms and no test read the publish options —
 *   how transient job publishes into durable queues shipped green.
 */

import { Buffer } from 'node:buffer';
import type { IAmqpQueueChannel, IAmqpQueueMessage } from '../../src/interfaces/index.ts';

/**
 * Options for the fake AMQP client.
 */
export interface FakeAmqpQueueOptions {
  /** Whether to reject createChannel. */
  rejectCreateChannel?: boolean;
  /** Whether to reject publish. */
  rejectPublish?: boolean;
  /** Model a minimal injected facade with no `createConfirmChannel()`. */
  withoutConfirmChannel?: boolean;
  /** On a confirm channel, refuse every publish with this error. */
  confirmError?: Error;
  /** On a confirm channel, hold every confirm until `releaseConfirms()`. */
  withholdConfirms?: boolean;
}

/**
 * Fake AMQP channel for testing.
 */
export class FakeAmqpQueueChannel implements IAmqpQueueChannel {
  #options: FakeAmqpQueueOptions;
  #calls: Array<{ method: string; args: unknown[] }>;
  // Per-queue: buffers for ready queues
  #readyBuffers: Map<string, Array<{ content: Buffer; options: unknown }>>;
  // Per-queue: buffers for delay queues
  #delayBuffers: Map<string, Array<{ content: Buffer; options: unknown }>>;
  // Deterministic deliveryTag counter starting at 1
  #nextDeliveryTag: number;
  #withheld: Array<() => void> = [];
  /** Set when the channel was opened through `createConfirmChannel()`. */
  confirmMode = false;

  constructor(options: FakeAmqpQueueOptions = {}) {
    this.#options = options;
    this.#calls = [];
    this.#readyBuffers = new Map();
    this.#delayBuffers = new Map();
    this.#nextDeliveryTag = 1;
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /** Get all buffered messages for a ready queue. */
  getReadyBuffer(queue: string): Array<{ content: Buffer; options: unknown }> {
    return this.#readyBuffers.get(queue) ?? [];
  }

  /** Get all buffered messages for a delay queue. */
  getDelayBuffer(queue: string): Array<{ content: Buffer; options: unknown }> {
    return this.#delayBuffers.get(queue) ?? [];
  }

  /**
   * Move messages from delay queue to ready queue, simulating TTL expiry.
   * Tests call this deliberately to trigger delayed message delivery.
   * Only moves messages that were in the delay buffer at call time,
   * preserving any new messages added by subsequent requeue calls.
   */
  expireDelayed(queue: string): void {
    const delayQueue = queue.endsWith('.ready')
      ? queue.replace('.ready', '.delay')
      : queue + '.delay';
    const delayBuffer = this.#delayBuffers.get(delayQueue);
    if (!delayBuffer || delayBuffer.length === 0) {
      return;
    }
    // Initialize ready buffer if not exists
    if (!this.#readyBuffers.has(queue)) {
      this.#readyBuffers.set(queue, []);
    }
    // Move all messages from delay to ready
    const messagesToMove = [...delayBuffer]; // Snapshot current messages
    for (const msg of messagesToMove) {
      this.#readyBuffers.get(queue)!.push({
        content: Buffer.from(msg.content),
        options: msg.options,
      });
    }
    // Clear only the messages that were moved, preserving new arrivals
    delayBuffer.splice(0, messagesToMove.length);
  }

  assertQueue(queue: string, options?: unknown): Promise<{ queue: string }> {
    // Faithful to amqplib's codec: a queue name is an AMQP short string of at
    // most 255 bytes, and an oversized one throws synchronously on encode.
    if (Buffer.byteLength(queue) > 255) {
      throw new TypeError("Field 'queue' is the wrong type; must be a string (up to 255 chars)");
    }
    this.#record('assertQueue', [queue, options]);
    // Initialize buffer if not exists
    if (!this.#readyBuffers.has(queue)) {
      this.#readyBuffers.set(queue, []);
    }
    if (!this.#delayBuffers.has(queue)) {
      this.#delayBuffers.set(queue, []);
    }
    return Promise.resolve({ queue });
  }

  #listeners = new Map<string, Set<(...args: unknown[]) => void>>();

  /** Registers an event listener (amqplib channels are `EventEmitter`s). */
  on(event: string, listener: (...args: unknown[]) => void): this {
    let set = this.#listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  /** Removes an event listener. */
  off(event: string, listener: (...args: unknown[]) => void): this {
    this.#listeners.get(event)?.delete(listener);
    return this;
  }

  /** Number of listeners currently registered for `event`. */
  listenerCount(event: string): number {
    return this.#listeners.get(event)?.size ?? 0;
  }

  /**
   * Emits `'close'` WITHOUT delivering any withheld confirm. This models
   * amqplib 0.10.x, whose close-time drain of unconfirmed callbacks stops at
   * the first slot an out-of-order confirm already settled, so a later
   * publish callback is never called.
   */
  emitClose(): void {
    for (const listener of [...(this.#listeners.get('close') ?? [])]) {
      listener();
    }
  }

  /** Delivers every withheld confirm (as accepted). */
  releaseConfirms(): void {
    const pending = this.#withheld;
    this.#withheld = [];
    for (const deliver of pending) {
      deliver();
    }
  }

  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: unknown,
    confirm?: (err: unknown) => void,
  ): boolean {
    this.#record('publish', [exchange, routingKey, content, options]);

    if (this.#options.rejectPublish) {
      throw new Error('Publish failed');
    }

    // CRITICAL: Assert Buffer.isBuffer(content) like real amqplib
    if (!Buffer.isBuffer(content)) {
      throw new TypeError('content is not a buffer');
    }

    // Route based on queue name - delay queues go to #delayBuffers, ready/dead go to #readyBuffers
    if (routingKey.endsWith('.delay')) {
      // Delay queue: store in #delayBuffers (NOT routed to ready automatically)
      if (!this.#delayBuffers.has(routingKey)) {
        this.#delayBuffers.set(routingKey, []);
      }
      this.#delayBuffers.get(routingKey)!.push({
        content: Buffer.from(content),
        options,
      });
    } else {
      // Ready or dead queue
      if (!this.#readyBuffers.has(routingKey)) {
        this.#readyBuffers.set(routingKey, []);
      }
      this.#readyBuffers.get(routingKey)!.push({
        content: Buffer.from(content),
        options,
      });
    }

    if (this.confirmMode && confirm !== undefined) {
      const error = this.#options.confirmError ?? null;
      const deliver = (): void => confirm(error);
      if (this.#options.withholdConfirms) {
        this.#withheld.push(deliver);
      } else {
        queueMicrotask(deliver);
      }
    }
    return true;
  }

  get(queue: string, options?: unknown): Promise<IAmqpQueueMessage | false> {
    this.#record('get', [queue, options]);

    const buffer = this.#readyBuffers.get(queue);
    if (!buffer || buffer.length === 0) {
      // CRITICAL: Return false (BasicGetEmpty), NOT null
      return Promise.resolve(false);
    }

    const msg = buffer.shift()!;
    const message: IAmqpQueueMessage = {
      content: msg.content,
      fields: {
        // Deterministic deliveryTag counter starting at 1
        deliveryTag: this.#nextDeliveryTag++,
      },
      properties: msg.options,
    };

    return Promise.resolve(message);
  }

  ack(message: unknown): void {
    this.#record('ack', [message]);
    // No-op: message already removed from buffer on get()
  }

  close(): Promise<void> {
    // The messages belong to the broker, so closing a channel keeps them.
    this.#record('close', []);
    return Promise.resolve();
  }
}

/**
 * Fake AMQP connection for testing.
 */
export class FakeAmqpQueueConnection {
  #options: FakeAmqpQueueOptions;
  #channel: FakeAmqpQueueChannel | null = null;

  constructor(options: FakeAmqpQueueOptions = {}) {
    this.#options = options;
    if (options.withoutConfirmChannel) {
      // An own `undefined` shadows the prototype method, so `typeof` reads it
      // the way the adapter does — a facade that lacks the member.
      Object.defineProperty(this, 'createConfirmChannel', { value: undefined });
    }
  }

  /** Opens the (single) channel in publisher-confirm mode. */
  async createConfirmChannel(): Promise<FakeAmqpQueueChannel> {
    const channel = await this.createChannel();
    channel.confirmMode = true;
    return channel;
  }

  createChannel(): Promise<FakeAmqpQueueChannel> {
    if (this.#options.rejectCreateChannel) {
      throw new Error('createChannel failed');
    }
    if (!this.#channel) {
      this.#channel = new FakeAmqpQueueChannel(this.#options);
    }
    return Promise.resolve(this.#channel);
  }

  close(): Promise<void> {
    this.#channel = null;
    return Promise.resolve();
  }
}

/**
 * Create a fake AMQP connection with optional configuration.
 */
export function createFakeAmqpConnection(
  options: FakeAmqpQueueOptions = {},
): FakeAmqpQueueConnection {
  return new FakeAmqpQueueConnection(options);
}
