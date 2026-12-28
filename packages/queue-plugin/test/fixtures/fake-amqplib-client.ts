/** Fake AMQP channels sharing one broker's queues, exchanges and bindings. */
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import type { IAmqpQueueChannel, IAmqpQueueMessage } from '../../src/interfaces/index.ts';

export interface FakeAmqpQueueOptions {
  rejectCreateChannel?: boolean;
  rejectPublish?: boolean;
  withoutConfirmChannel?: boolean;
  confirmError?: Error;
  withholdConfirms?: boolean;
}

interface IMessage {
  content: Buffer;
  options: unknown;
  key: string;
  redelivered?: boolean;
}

interface IBinding {
  destination: string;
  pattern: string;
  toQueue: boolean;
}

function matches(pattern: string, key: string): boolean {
  const words = key.split('.');
  const filters = pattern.split('.');
  const tail = filters.at(-1) === '#';
  const required = tail ? filters.slice(0, -1) : filters;
  return (
    (tail ? words.length >= required.length : words.length === required.length) &&
    required.every((word, index) => word === '*' || word === words[index])
  );
}

export class FakeAmqpBroker {
  readonly queues = new Map<string, IMessage[]>();
  readonly queueOptions = new Map<string, Record<string, unknown>>();
  readonly exchanges = new Map<string, { type: string; alternate?: string }>();
  readonly bindings = new Map<string, IBinding[]>();

  destinations(exchange: string, key: string): Set<string> {
    if (exchange === '') return new Set(this.queues.has(key) ? [key] : []);
    const source = this.exchanges.get(exchange);
    const routes = new Set<string>();
    for (const binding of this.bindings.get(exchange) ?? []) {
      if (source?.type !== 'fanout' && !matches(binding.pattern, key)) continue;
      if (binding.toQueue) {
        if (this.queues.has(binding.destination)) routes.add(binding.destination);
      } else {
        for (const queue of this.destinations(binding.destination, key)) routes.add(queue);
      }
    }
    if (routes.size === 0 && source?.alternate !== undefined) {
      return this.destinations(source.alternate, key);
    }
    return routes;
  }
}

export class FakeAmqpQueueChannel extends EventEmitter implements IAmqpQueueChannel {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  readonly #held = new Map<unknown, { queue: string; message: IMessage }>();
  #nextDeliveryTag = 1;
  #withheld: Array<() => void> = [];
  #closed = false;
  confirmMode = false;

  constructor(
    private readonly options: FakeAmqpQueueOptions = {},
    private readonly broker = new FakeAmqpBroker(),
  ) {
    super();
  }

  #record(method: string, args: unknown[]): void {
    this.calls.push({ method, args });
  }

  getReadyBuffer(queue: string): Array<{ content: Buffer; options: unknown }> {
    return this.broker.queues.get(queue) ?? [];
  }

  getDelayBuffer(queue: string): Array<{ content: Buffer; options: unknown }> {
    return this.getReadyBuffer(queue);
  }

  /** Advances the selected job name through every queued level as if each TTL elapsed. */
  expireDelayed(queue: string): void {
    const readyBinding = [...this.broker.bindings.values()]
      .flat()
      .find(({ destination }) => destination === queue);
    if (readyBinding === undefined) return;
    const levels = [...this.broker.queueOptions.keys()]
      .filter((name) => /\.delay\.\d+$/.test(name))
      .sort((a, b) => Number(b.split('.').at(-1)) - Number(a.split('.').at(-1)));
    for (const level of levels) {
      const items = this.broker.queues.get(level)!;
      const args = this.broker.queueOptions.get(level)?.['arguments'] as Record<string, string>;
      for (const item of [...items]) {
        if (!matches(readyBinding.pattern, item.key)) continue;
        const destinations = this.broker.destinations(args['x-dead-letter-exchange']!, item.key);
        if (destinations.size === 0) continue;
        items.splice(items.indexOf(item), 1);
        for (const target of destinations) this.broker.queues.get(target)!.push(item);
      }
    }
  }

  assertQueue(queue: string, options?: unknown): Promise<{ queue: string }> {
    if (Buffer.byteLength(queue) > 255) {
      throw new TypeError("Field 'queue' is the wrong type; must be a string (up to 255 chars)");
    }
    this.#record('assertQueue', [queue, options]);
    if (!this.broker.queues.has(queue)) this.broker.queues.set(queue, []);
    this.broker.queueOptions.set(queue, (options ?? {}) as Record<string, unknown>);
    return Promise.resolve({ queue });
  }

  assertExchange(exchange: string, type: string, options?: unknown): Promise<unknown> {
    this.#record('assertExchange', [exchange, type, options]);
    const alternate = (options as { alternateExchange?: string } | undefined)?.alternateExchange;
    this.broker.exchanges.set(exchange, {
      type,
      ...(alternate === undefined ? {} : { alternate }),
    });
    return Promise.resolve();
  }

  bindQueue(queue: string, source: string, pattern: string): Promise<unknown> {
    this.#record('bindQueue', [queue, source, pattern]);
    this.#bind(source, { destination: queue, pattern, toQueue: true });
    return Promise.resolve();
  }

  bindExchange(destination: string, source: string, pattern: string): Promise<unknown> {
    this.#record('bindExchange', [destination, source, pattern]);
    this.#bind(source, { destination, pattern, toQueue: false });
    return Promise.resolve();
  }

  #bind(source: string, binding: IBinding): void {
    const bindings = this.broker.bindings.get(source) ?? [];
    if (
      !bindings.some(
        ({ destination, pattern, toQueue }) =>
          destination === binding.destination &&
          pattern === binding.pattern &&
          toQueue === binding.toQueue,
      )
    )
      bindings.push(binding);
    this.broker.bindings.set(source, bindings);
  }

  checkQueue(queue: string): Promise<{ messageCount: number }> {
    this.#record('checkQueue', [queue]);
    const entries = this.broker.queues.get(queue);
    if (entries === undefined) {
      const error = Object.assign(new Error('queue not found'), { code: 404, classId: 50 });
      this.emit('error', error);
      this.emitClose();
      return Promise.reject(error);
    }
    return Promise.resolve({ messageCount: entries.length });
  }

  /**
   * Emits close without delivering withheld confirms, as a client may do
   * with out-of-order publisher confirms still pending.
   */
  emitClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const [delivery, entry] of [...this.#held].reverse()) this.#return(delivery, entry);
    this.emit('close');
  }

  releaseConfirms(): void {
    const pending = this.#withheld;
    this.#withheld = [];
    for (const deliver of pending) deliver();
  }

  publish(
    exchange: string,
    key: string,
    content: Buffer,
    options?: unknown,
    confirm?: (err: unknown) => void,
  ): boolean {
    this.#record('publish', [exchange, key, content, options]);
    if (this.#closed) throw new Error('channel closed');
    if (this.options.rejectPublish) throw new Error('Publish failed');
    if (!Buffer.isBuffer(content)) throw new TypeError('content is not a buffer');

    const destinations = this.broker.destinations(exchange, key);
    const error = this.confirmMode ? (this.options.confirmError ?? null) : null;
    if (error === null) {
      for (const queue of destinations) {
        this.broker.queues.get(queue)!.push({ content: Buffer.from(content), options, key });
      }
    }
    if (destinations.size === 0 && (options as { mandatory?: boolean } | undefined)?.mandatory) {
      queueMicrotask(() =>
        this.emit('return', {
          content,
          fields: { exchange, routingKey: key },
          properties: options,
        }),
      );
    }
    if (this.confirmMode && confirm !== undefined) {
      if (this.options.withholdConfirms) this.#withheld.push(() => confirm(error));
      else queueMicrotask(() => confirm(error));
    }
    return true;
  }

  get(queue: string, options?: unknown): Promise<IAmqpQueueMessage | false> {
    this.#record('get', [queue, options]);
    const buffer = this.broker.queues.get(queue) ?? [];
    const priority = (entry: IMessage): number =>
      (entry.options as { priority?: number } | undefined)?.priority ?? 0;
    if (this.broker.queueOptions.get(queue)?.['maxPriority'] !== undefined) {
      buffer.sort((left, right) => priority(right) - priority(left));
    }
    const message = buffer.shift();
    if (message === undefined) return Promise.resolve(false);
    const delivery = {
      content: message.content,
      fields: {
        deliveryTag: this.#nextDeliveryTag++,
        ...(message.redelivered ? { redelivered: true } : {}),
      },
      properties: message.options,
    };
    this.#held.set(delivery, { queue, message });
    return Promise.resolve(delivery);
  }

  ack(message: unknown): void {
    this.#record('ack', [message]);
    if (this.#closed) throw new Error('channel closed');
    if (!this.#held.delete(message)) throw new Error('unknown delivery');
  }

  nack(message: unknown, allUpTo = false, requeue = true): void {
    this.#record('nack', [message, allUpTo, requeue]);
    if (this.#closed) throw new Error('channel closed');
    const entry = this.#held.get(message);
    if (entry === undefined) throw new Error('unknown delivery');
    if (requeue) this.#return(message, entry);
    else this.#held.delete(message);
  }

  #return(delivery: unknown, { queue, message }: { queue: string; message: IMessage }): void {
    this.#held.delete(delivery);
    this.broker.queues.get(queue)?.unshift({ ...message, redelivered: true });
  }

  close(): Promise<void> {
    this.#record('close', []);
    this.emitClose();
    return Promise.resolve();
  }
}

export class FakeAmqpQueueConnection extends EventEmitter {
  readonly broker = new FakeAmqpBroker();
  readonly channels: FakeAmqpQueueChannel[] = [];

  constructor(private readonly options: FakeAmqpQueueOptions = {}) {
    super();
    if (options.withoutConfirmChannel) {
      Object.defineProperty(this, 'createConfirmChannel', { value: undefined });
    }
  }

  get consumer(): FakeAmqpQueueChannel {
    return this.channels[0]!;
  }

  get publisher(): FakeAmqpQueueChannel {
    return this.channels[1]!;
  }

  get calls(): FakeAmqpQueueChannel['calls'] {
    return this.channels.flatMap(({ calls }) => calls);
  }

  async createConfirmChannel(): Promise<FakeAmqpQueueChannel> {
    const channel = await this.createChannel();
    channel.confirmMode = true;
    return channel;
  }

  createChannel(): Promise<FakeAmqpQueueChannel> {
    if (this.options.rejectCreateChannel) return Promise.reject(new Error('createChannel failed'));
    const channel = new FakeAmqpQueueChannel(this.options, this.broker);
    this.channels.push(channel);
    return Promise.resolve(channel);
  }

  async close(): Promise<void> {
    await Promise.all(this.channels.map((channel) => channel.close()));
  }
}

export function createFakeAmqpConnection(
  options: FakeAmqpQueueOptions = {},
): FakeAmqpQueueConnection {
  return new FakeAmqpQueueConnection(options);
}
