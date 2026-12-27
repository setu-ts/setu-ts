import { Buffer } from 'node:buffer';

/**
 * Fake AMQP 0-9-1 client for testing RabbitMqBroker.
 *
 * Records all method calls and simulates RabbitMQ behavior. Mirrors the real
 * amqplib contract where it matters: `publish` rejects content that is not a
 * Node `Buffer` (amqplib's frame codec throws `TypeError('content is not a
 * buffer')`), so a regression to a string/Uint8Array payload fails the suite
 * instead of passing silently.
 *
 * Also mirrors amqplib's publisher-confirm surface (probed against amqplib
 * 0.10.x and RabbitMQ 4): the connection HAS `createConfirmChannel()`, as
 * every real connection does; `publish` returns a `boolean` (not a promise);
 * on a confirm channel the fifth argument is called with `null` once the
 * broker accepts the message, or with an error when it refuses it. The callback
 * is queued BEFORE the message is encoded, so a message that cannot be encoded
 * leaves one behind and every later confirm settles the publish before its own. Before
 * 0.9.0 this fake had neither confirms nor a faithful `publish` return, and
 * no test read the publish options — which is how transient publishes into
 * durable queues shipped green.
 */
export interface FakeAmqpOptions {
  /** Whether to reject on createChannel. */
  rejectCreateChannel?: boolean;
  /** Whether to reject on publish. */
  rejectPublish?: boolean;
  /** Pre-seeded messages for consume callbacks. */
  seededMessages?: Array<{
    topic: string;
    content: string;
    properties: Record<string, unknown>;
  }>;
  /**
   * Model a minimal injected facade with no `createConfirmChannel()`. A real
   * amqplib connection always has it, so the default fake does too.
   */
  withoutConfirmChannel?: boolean;
  /** On a confirm channel, refuse every publish with this error. */
  confirmError?: Error;
  /**
   * On a confirm channel, hold every confirm until {@linkcode
   * FakeAmqpChannel.releaseConfirms} — a broker that has stopped answering.
   */
  withholdConfirms?: boolean;
  /** Return mandatory publishes before confirming, as RabbitMQ does for an absent queue. */
  returnMandatory?: boolean;
  /**
   * Hand out a FRESH channel per `createChannel()`/`createConfirmChannel()`
   * instead of one shared channel (M149 D8): a batch subscription owns a
   * dedicated channel, and a test that must tell the batch channel apart from
   * the shared one (its `prefetch`, its `close`) needs distinct objects.
   */
  distinctChannels?: boolean;
}

/**
 * amqplib's refusal for a call on a closed channel. The real class is not
 * exported from the package's main entry, so the broker recognises it by its
 * `name`; the fake carries the same name and message (`Channel closed`).
 */
export class FakeIllegalOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalOperationError';
  }
}

/**
 * Fake AMQP channel for testing.
 */

/**
 * Faithful to amqplib's codec: a queue, exchange or routing-key argument is an
 * AMQP short string of at most 255 bytes, and an oversized one throws
 * synchronously during encoding. (The real channel also leaves its RPC slot
 * waiting; the broker must check first, which is what the tests pin.)
 */
function assertShortStrings(...values: string[]): void {
  if (values.some((value) => Buffer.byteLength(value) > 255)) {
    throw new TypeError('a short string exceeds 255 bytes');
  }
}
export class FakeAmqpChannel {
  #options: FakeAmqpOptions;
  #calls: Array<{ method: string; args: unknown[] }>;
  #consumers: Array<{
    queue: string;
    callback: (msg: unknown) => void;
    consumerTag: string;
  }>;
  #consumerTagCounter = 0;
  /** Confirm callbacks in publish order; each accepted message settles the first. */
  #confirms: Array<(err: unknown) => void> = [];
  /** Accepted messages whose confirm is withheld until released. */
  #withheld = 0;
  /** Set once `close` was emitted; a closed channel refuses operations as amqplib's does. */
  #closed = false;
  /** Set when the channel was opened through `createConfirmChannel()`. */
  confirmMode = false;

  constructor(options: FakeAmqpOptions = {}) {
    this.#options = options;
    this.#calls = [];
    this.#consumers = [];
  }

  #record(method: string, args: unknown[]): void {
    this.#calls.push({ method, args: [...args] });
  }

  /** All recorded method calls. */
  get calls(): Array<{ method: string; args: unknown[] }> {
    return [...this.#calls];
  }

  /**
   * amqplib throws this SYNCHRONOUSLY from every publish, declaration and
   * consume on a channel that has closed (probed on 0.10.x).
   */
  #assertOpen(): void {
    if (this.#closed) throw new FakeIllegalOperationError('Channel closed');
  }

  assertExchange(exchange: string, type: string, _options?: unknown): Promise<void> {
    this.#assertOpen();
    assertShortStrings(exchange);
    this.#record('assertExchange', [exchange, type, _options]);
    return Promise.resolve();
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
   * publish callback is never called. From here on the channel refuses
   * operations, as a closed amqplib channel does.
   */
  emitClose(): void {
    this.#closed = true;
    for (const listener of [...(this.#listeners.get('close') ?? [])]) {
      listener();
    }
  }

  /**
   * Closes the channel exactly as amqplib 0.10.x does on a lost connection or
   * a server close: its own listener (registered in the channel's constructor,
   * before any the broker adds) hands every unconfirmed callback the bare
   * `Error('channel closed')`, and only then is `close` emitted. A publish
   * whose message was written therefore sees the drained callback FIRST.
   */
  closeWithDrain(): void {
    this.#withheld = 0;
    for (const confirm of this.#confirms.splice(0)) confirm(new Error('channel closed'));
    this.emitClose();
  }

  /**
   * Emits `'error'` as an `EventEmitter` does: with no listener the emit
   * THROWS the error, which amqplib turns into a close of the connection.
   */
  emitError(error: Error): void {
    const listeners = [...(this.#listeners.get('error') ?? [])];
    if (listeners.length === 0) throw error;
    for (const listener of listeners) listener(error);
  }

  /** Delivers one basic.return to channel observers. */
  emitReturn(message: unknown): void {
    for (const listener of [...(this.#listeners.get('return') ?? [])]) listener(message);
  }

  /** Delivers every withheld confirm (as accepted). */
  releaseConfirms(): void {
    const accepted = this.#withheld;
    this.#withheld = 0;
    for (const confirm of this.#confirms.splice(0, accepted)) {
      confirm(this.#options.confirmError ?? null);
    }
  }

  assertQueue(queue: string, _options?: unknown): Promise<{ queue: string }> {
    this.#assertOpen();
    assertShortStrings(queue);
    this.#record('assertQueue', [queue, _options]);
    return Promise.resolve({ queue });
  }

  bindQueue(queue: string, source: string, pattern: string): Promise<void> {
    this.#assertOpen();
    assertShortStrings(queue, source, pattern);
    this.#record('bindQueue', [queue, source, pattern]);
    return Promise.resolve();
  }

  publish(
    exchange: string,
    routingKey: string,
    content: unknown,
    properties?: unknown,
    confirm?: (err: unknown) => void,
  ): boolean {
    this.#assertOpen();
    if (this.confirmMode && confirm !== undefined) this.#confirms.push(confirm);
    // Faithful to amqplib: the frame codec requires a Node Buffer and throws
    // for a string or a Uint8Array (Buffer.isBuffer(new Uint8Array()) === false).
    if (!Buffer.isBuffer(content)) {
      throw new TypeError('content is not a buffer');
    }
    // Faithful to amqplib's codec: the exchange, routing key, messageId and
    // every header-table key are AMQP short strings of at most 255 bytes.
    const props = (properties ?? {}) as { messageId?: unknown; headers?: object };
    const shortStrings = [
      exchange,
      routingKey,
      ...(typeof props.messageId === 'string' ? [props.messageId] : []),
      ...Object.keys(props.headers ?? {}),
    ];
    if (shortStrings.some((value) => Buffer.byteLength(value) > 255)) {
      throw new TypeError('a short string exceeds 255 bytes');
    }
    this.#record('publish', [exchange, routingKey, content, properties]);
    if (this.#options.rejectPublish) {
      // amqplib throws synchronously on a closed channel (probed).
      throw new Error('Publish failed');
    }
    if (this.confirmMode && confirm !== undefined) {
      const error = this.#options.confirmError ?? null;
      if (this.#options.returnMandatory && (properties as { mandatory?: boolean })?.mandatory) {
        queueMicrotask(() => this.emitReturn({ content, properties }));
      }
      if (this.#options.withholdConfirms) this.#withheld++;
      else queueMicrotask(() => this.#confirms.shift()?.(error));
    }
    return true;
  }

  consume(
    queue: string,
    callback: (msg: unknown) => void,
    _options?: unknown,
  ): Promise<{ consumerTag: string }> {
    this.#assertOpen();
    this.#record('consume', [queue, typeof callback, _options]);
    const consumerTag = `consumer-${this.#consumerTagCounter++}`;
    this.#consumers.push({ queue, callback, consumerTag });

    // Deliver seeded messages
    if (this.#options.seededMessages) {
      for (const seeded of this.#options.seededMessages) {
        const msg = createFakeMessage(seeded.content, seeded.properties);
        callback(msg);
      }
    }

    return Promise.resolve({ consumerTag });
  }

  prefetch(count: number): Promise<void> {
    this.#record('prefetch', [count]);
    return Promise.resolve();
  }

  /** Drives one delivery and waits for its async disposition. */
  async deliver(
    content: string,
    properties: Record<string, unknown> = {},
    queue?: string,
    fields?: { exchange?: string; routingKey?: string },
  ): Promise<void> {
    for (const consumer of this.#consumers) {
      if (queue === undefined || queue === consumer.queue) {
        await consumer.callback(createFakeMessage(content, properties, fields));
      }
    }
  }

  /** Ends a queue's consumers as the server does when the queue is deleted. */
  endConsumers(queue: string): void {
    const ended = this.#consumers.filter((consumer) => consumer.queue === queue);
    this.#consumers = this.#consumers.filter((consumer) => consumer.queue !== queue);
    for (const { callback } of ended) callback(null);
  }

  ack(msg: unknown): void {
    this.#assertOpen();
    this.#record('ack', [msg]);
  }

  nack(msg: unknown, allUpTo: boolean, requeue: boolean): void {
    this.#assertOpen();
    this.#record('nack', [msg, allUpTo, requeue]);
  }

  cancel(tag: string): Promise<void> {
    this.#record('cancel', [tag]);
    const idx = this.#consumers.findIndex((c) => c.consumerTag === tag);
    if (idx !== -1) {
      this.#consumers.splice(idx, 1);
    }
    return Promise.resolve();
  }

  deleteQueue(queue: string): Promise<void> {
    this.#record('deleteQueue', [queue]);
    return Promise.resolve();
  }

  /**
   * Records the close. The fake hands out one shared channel, so closing does
   * not invalidate it; tests that need a closed channel's behaviour emit it.
   */
  /** Whether the channel was closed, by either side. */
  get closed(): boolean {
    return this.#closed;
  }

  close(): Promise<void> {
    this.#record('close', []);
    this.#closed = true;
    return Promise.resolve();
  }
}

/**
 * Fake AMQP connection for testing.
 */
export class FakeAmqpConnection {
  #options: FakeAmqpOptions;
  #channel: FakeAmqpChannel | null = null;
  /** Every channel this connection handed out, in creation order. */
  #channels: FakeAmqpChannel[] = [];
  /**
   * Acknowledgements lost because the connection was closed while their channel was open.
   * RabbitMQ 4 drops them (measured with amqplib 0.10.x), and delivers their messages again.
   */
  lostAcks = 0;

  constructor(options: FakeAmqpOptions = {}) {
    this.#options = options;
    if (options.withoutConfirmChannel) {
      // An own `undefined` shadows the prototype method, so `typeof` reads it
      // the way the broker does — a facade that lacks the member.
      Object.defineProperty(this, 'createConfirmChannel', { value: undefined });
    }
  }

  /** Whether its channels hold back confirms from now on. */
  set withholdConfirms(value: boolean) {
    this.#options.withholdConfirms = value;
  }

  /** Every channel handed out so far, in creation order (M149 D8). */
  get channels(): readonly FakeAmqpChannel[] {
    return [...this.#channels];
  }

  /** Opens the (single) channel in publisher-confirm mode. */
  async createConfirmChannel(): Promise<FakeAmqpChannel> {
    const channel = await this.createChannel();
    channel.confirmMode = true;
    return channel;
  }

  createChannel(): Promise<FakeAmqpChannel> {
    if (this.#options.rejectCreateChannel) {
      throw new Error('createChannel failed');
    }
    if (this.#options.distinctChannels) {
      const channel = new FakeAmqpChannel(this.#options);
      this.#channels.push(channel);
      return Promise.resolve(channel);
    }
    if (!this.#channel) {
      this.#channel = new FakeAmqpChannel(this.#options);
      this.#channels.push(this.#channel);
    }
    return Promise.resolve(this.#channel);
  }

  close(): Promise<void> {
    for (const channel of this.#channels) {
      if (!channel.closed) {
        this.lostAcks += channel.calls.filter(({ method }) => method === 'ack').length;
      }
    }
    this.#channel = null;
    return Promise.resolve();
  }
}

/**
 * Helper to create a fake AMQP message.
 */
function createFakeMessage(
  content: string,
  properties: Record<string, unknown>,
  fields: { exchange?: string; routingKey?: string } = { routingKey: 'test-topic' },
): unknown {
  return {
    // Real amqplib delivers message content as a Node Buffer.
    content: Buffer.from(content, 'utf8'),
    fields,
    properties,
  };
}
