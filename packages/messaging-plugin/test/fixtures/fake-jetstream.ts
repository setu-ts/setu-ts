/**
 * An in-memory JetStream server behind a fake NATS connection, for
 * tests about what happens to a message after its handler failed.
 *
 * It captures only the subjects its stream lists, filters with wildcards,
 * counts deliveries, delivers a `nak`ed message again after its delay and an
 * unanswered one after the acknowledgement wait, drops a repeated
 * `Nats-Msg-Id`, and reports connection changes only through `status()`: the
 * real client has no `on`.
 */
import type { IRuntimeServices, TimerHandle } from '@setu-ts/common';
import type { NatsDelivery } from '../../src/brokers/nats-delivery.ts';
import { subjectCovers } from '../../src/brokers/nats-subjects.ts';
import type { INatsHeaders } from '../../src/interfaces/index.ts';
import { fakeNatsCore } from './mock-nats-jetstream.ts';
import { natsErrors } from './nats-errors.ts';

/** The client's `MsgHdrs`, as far as the broker uses it. */
export class FakeHeaders implements INatsHeaders {
  readonly #values = new Map<string, string>();
  set(name: string, value: string): void {
    this.#values.set(name, value);
  }
  get(name: string): string | undefined {
    return this.#values.get(name);
  }
  keys(): Iterable<string> {
    return this.#values.keys();
  }
}

/** Reports whether two valid filters can select the same subject. */
function filtersOverlap(left: string, right: string): boolean {
  const leftTokens = left.split('.');
  const rightTokens = right.split('.');
  const shorterLength = Math.min(leftTokens.length, rightTokens.length);
  for (let index = 0; index < shorterLength; index++) {
    const a = leftTokens[index];
    const b = rightTokens[index];
    if (a === '>' || b === '>') return true;
    if (a !== b && a !== '*' && b !== '*') return false;
  }
  return leftTokens.length === rightTokens.length;
}

/** One stored message. */
export interface StoredMessage {
  readonly seq: number;
  readonly subject: string;
  readonly text: string;
  readonly headers: Record<string, string>;
}

interface ConsumerConfig {
  readonly name: string;
  readonly filter_subject: string;
  readonly deliver_policy?: string;
  readonly durable_name?: string;
  readonly metadata?: Record<string, string>;
  readonly ack_wait?: number;
}

/** What was answered for one delivery, in order, with the time it happened. */
export type Settlement = [answer: string, at: number, delay?: number];

class ServerConsumer {
  readonly config: ConsumerConfig;
  readonly settlements: Settlement[] = [];
  readonly #clock: IRuntimeServices;
  readonly #unreadable: () => boolean;
  readonly #counts = new Map<number, number>();
  readonly #queue: StoredMessage[] = [];
  readonly #waits = new Set<TimerHandle>();
  #receive: ((delivery: NatsDelivery) => void) | null = null;
  #wake: (() => void) | null = null;
  /** Makes every answer throw, as a closed connection does. */
  refuses = false;

  constructor(clock: IRuntimeServices, config: ConsumerConfig, unreadable: () => boolean) {
    this.#clock = clock;
    this.#unreadable = unreadable;
    this.config = config;
  }

  get ackWaitMs(): number {
    return (this.config.ack_wait ?? 30e9) / 1e6;
  }

  offer(message: StoredMessage): void {
    this.#queue.push(message);
    this.pump();
  }

  pump(): void {
    if (this.#receive === null) this.#wake?.();
    while (this.#receive !== null && this.#queue.length > 0) {
      this.#receive(this.#deliver(this.#queue.shift()!));
    }
  }

  #deliver(message: StoredMessage): NatsDelivery {
    const count = (this.#counts.get(message.seq) ?? 0) + 1;
    this.#counts.set(message.seq, count);
    const later = (ms: number): TimerHandle => {
      const timer = this.#clock.setTimeout(() => {
        this.#waits.delete(timer);
        this.offer(message);
      }, ms);
      this.#waits.add(timer);
      return timer;
    };
    let wait = later(this.ackWaitMs);
    let settled = false;
    const answer = (kind: string, delay?: number): boolean => {
      if (this.refuses) throw natsErrors.closed();
      if (settled) return false;
      this.settlements.push(
        delay === undefined ? [kind, this.#clock.now()] : [kind, this.#clock.now(), delay],
      );
      this.#clock.clearTimeout(wait);
      this.#waits.delete(wait);
      settled = kind !== 'working';
      return true;
    };
    const headers = new FakeHeaders();
    for (const [name, value] of Object.entries(message.headers)) headers.set(name, value);
    const unreadable = this.#unreadable;
    return {
      subject: message.subject,
      data: new TextEncoder().encode(message.text),
      seq: message.seq,
      info: { timestampNanos: 1_700_000_000_000_000_000, deliveryCount: count },
      get headers() {
        if (unreadable()) throw new Error('BAD_HEADER');
        return headers;
      },
      ack: () => void answer('ack'),
      term: () => void answer('term'),
      nak: (delay) => void (answer('nak', delay ?? 0) && later(delay ?? 0)),
      working: () => {
        if (answer('working')) wait = later(this.ackWaitMs);
      },
    };
  }

  consume({ callback }: { callback: (delivery: NatsDelivery) => void }): Promise<object> {
    this.#receive = callback;
    this.pump();
    return Promise.resolve({
      stop: (): void => {
        if (this.#receive === callback) this.#receive = null;
      },
    });
  }

  /** One page: waits up to `expires` for the first message, then takes what is there. */
  fetch(options: { max_messages: number; expires: number }): Promise<object> {
    let closed = false;
    let end: (() => void) | null = null;
    const take = (): NatsDelivery | undefined =>
      this.#queue.length > 0 ? this.#deliver(this.#queue.shift()!) : undefined;
    const receive = async function* (this: ServerConsumer): AsyncGenerator<NatsDelivery> {
      const deadline = this.#clock.now() + options.expires;
      for (let count = 0; count < options.max_messages && !closed; count++) {
        while (this.#queue.length === 0) {
          const left = deadline - this.#clock.now();
          if (left <= 0 || closed) return;
          await new Promise<void>((resolve) => {
            const timer = this.#clock.setTimeout(resolve, left);
            end = this.#wake = (): void => {
              this.#clock.clearTimeout(timer);
              resolve();
            };
          });
          this.#wake = null;
          end = null;
        }
        if (closed) return;
        yield take()!;
      }
    };
    const messages = receive.call(this);
    return Promise.resolve({
      [Symbol.asyncIterator]: () => messages,
      close: (): Promise<void> => {
        closed = true;
        end?.();
        return Promise.resolve();
      },
    });
  }

  dispose(): void {
    for (const timer of this.#waits) this.#clock.clearTimeout(timer);
    this.#waits.clear();
  }
}

/** The server and its only connection. */
export class FakeJetStream {
  readonly messages: StoredMessage[] = [];
  readonly consumers = new Map<string, ServerConsumer>();
  readonly deleted: string[] = [];
  readonly #clock: IRuntimeServices;
  readonly #ids = new Set<string>();
  readonly #listeners = new Set<{ push(type: string): void; stop(): void }>();
  config: { subjects: string[]; retention?: string; allow_msg_schedules?: boolean } | undefined;
  /** What the next publishes reject with. */
  publishError: Error | null = null;
  /** What the server answers when asked which stream captures a subject. */
  lookupError: Error | null = null;
  /** The server's `max_payload`, which counts the headers too. */
  maxPayload = Number.POSITIVE_INFINITY;
  /** The stream's `max_msg_size`, counted the same way. */
  maxMessageSize = Number.POSITIVE_INFINITY;
  /** The server's limit for the headers alone. */
  maxHeaderSize = Number.POSITIVE_INFINITY;
  /** Makes the client refuse to read the headers of a delivery, as for a name with a space. */
  unreadableHeaders = false;
  /** Subjects whose publish never finds a stream. */
  readonly refused: string[] = [];
  closed = false;

  constructor(clock: IRuntimeServices, config?: FakeJetStream['config']) {
    this.#clock = clock;
    this.config = config;
  }

  /** The dead letters, without the subject prefix. */
  dead(): StoredMessage[] {
    return this.messages.filter(({ subject }) => subject.startsWith('_setu_dead.'));
  }

  /** The consumer of a queue. */
  consumer(name: string): ServerConsumer {
    const found = this.consumers.get(name);
    if (found === undefined) throw new Error(`no consumer ${name}: ${[...this.consumers.keys()]}`);
    return found;
  }

  #captures(subject: string): boolean {
    return (
      !this.refused.includes(subject) &&
      (this.config?.subjects ?? []).some((pattern) => subjectCovers(pattern, subject))
    );
  }

  /** The payload and stream size limits. */
  #sizeError(data: Uint8Array, headers: Record<string, string>): Error | undefined {
    const block = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
    // Without a header the client writes no block at all.
    const text = block.length === 0 ? '' : `NATS/1.0\r\n${block.join('')}\r\n`;
    const headerSize = new TextEncoder().encode(text).length;
    const size = data.length + headerSize;
    if (size > this.maxPayload) return natsErrors.maxPayload();
    if (size > this.maxMessageSize) return natsErrors.maxMessageSize();
    if (headerSize > this.maxHeaderSize) return natsErrors.maxHeaderSize();
    return undefined;
  }

  /** Stores a message as another client would. */
  store(subject: string, text: string, headers: Record<string, string> = {}): void {
    const id = headers['Nats-Msg-Id'];
    if (id !== undefined) {
      if (this.#ids.has(id)) return;
      this.#ids.add(id);
    }
    const message = { seq: this.messages.length + 1, subject, text, headers };
    this.messages.push(message);
    for (const consumer of this.consumers.values()) {
      if (subjectCovers(consumer.config.filter_subject, subject)) consumer.offer(message);
    }
  }

  /** Reports a connection change, as the client's `status()` does. */
  report(type: string): void {
    for (const listener of this.#listeners) listener.push(type);
  }

  /** How many readers of `status()` are open. */
  get statusReaders(): number {
    return this.#listeners.size;
  }

  /** Cancels the server's own timers. */
  dispose(): void {
    for (const consumer of this.consumers.values()) consumer.dispose();
  }

  readonly #manager = {
    streams: {
      info: (): Promise<object> =>
        this.config === undefined
          ? Promise.reject(natsErrors.streamNotFound())
          : Promise.resolve({ config: this.config }),
      add: (config: NonNullable<FakeJetStream['config']>): Promise<object> => {
        this.config = config;
        return Promise.resolve({ config });
      },
      find: (subject: string): Promise<string> => {
        if (this.lookupError !== null) return Promise.reject(this.lookupError);
        return this.#captures(subject)
          ? Promise.resolve('MESSAGING')
          : Promise.reject(natsErrors.streamNotFound('no stream matches subject'));
      },
    },
    consumers: {
      add: (_stream: string, config: ConsumerConfig): Promise<object> => {
        const existing = this.consumers.get(config.name);
        if (existing !== undefined) {
          if (JSON.stringify(existing.config) === JSON.stringify(config)) {
            return Promise.resolve({ config });
          }
          return Promise.reject(natsErrors.consumerExists());
        }
        if (this.config?.retention === 'workqueue') {
          if (config.deliver_policy !== 'all')
            return Promise.reject(natsErrors.workQueueRequiresAll());
          for (const consumer of this.consumers.values()) {
            if (filtersOverlap(consumer.config.filter_subject, config.filter_subject)) {
              return Promise.reject(natsErrors.workQueueOverlap());
            }
          }
        }
        this.addConsumer(config);
        return Promise.resolve({ config: { ack_wait: 30e9, ...config } });
      },
      info: (_stream: string, name: string): Promise<object> =>
        Promise.resolve({ config: this.consumer(name).config }),
      delete: (_stream: string, name: string): Promise<boolean> => {
        this.deleted.push(name);
        this.consumers.get(name)?.dispose();
        return Promise.resolve(this.consumers.delete(name));
      },
      list: async function* (): AsyncGenerator<never> {},
    },
  };

  /** Creates a consumer, as another process would. */
  addConsumer(config: ConsumerConfig): void {
    const consumer = new ServerConsumer(this.#clock, config, () => this.unreadableHeaders);
    this.consumers.set(config.name, consumer);
    if (config.deliver_policy === 'new') return;
    for (const message of this.messages) {
      if (subjectCovers(config.filter_subject, message.subject)) consumer.offer(message);
    }
  }

  /** The connection to pass as the broker's `client`. */
  get client() {
    return {
      ...fakeNatsCore,
      fakeJetstreamManager: () => Promise.resolve(this.#manager),
      fakeJetstream: () => ({
        publish: (
          subject: string,
          data: Uint8Array,
          options: { headers?: FakeHeaders; msgID?: string } = {},
        ): Promise<object> => {
          if (this.publishError !== null) return Promise.reject(this.publishError);
          if (!this.#captures(subject)) {
            return Promise.reject(natsErrors.notEnabled(subject));
          }
          const headers = Object.fromEntries(
            [...(options.headers?.keys() ?? [])].map((name) => [name, options.headers!.get(name)!]),
          );
          if (options.msgID !== undefined) headers['Nats-Msg-Id'] = options.msgID;
          const tooLarge = this.#sizeError(data, headers);
          if (tooLarge !== undefined) return Promise.reject(tooLarge);
          this.store(subject, new TextDecoder().decode(data), headers);
          return Promise.resolve({ stream: 'MESSAGING', seq: this.messages.length });
        },
        consumers: { get: (_stream: string, name: string) => Promise.resolve(this.consumer(name)) },
      }),
      close: () => {
        this.closed = true;
      },
      isClosed: () => this.closed,
      rtt: () => Promise.resolve(1),
      status: () => {
        const waiting: string[] = [];
        let wake: (() => void) | null = null;
        let stopped = false;
        const listener = {
          push: (type: string): void => {
            waiting.push(type);
            wake?.();
          },
          stop: (): void => {
            stopped = true;
            this.#listeners.delete(listener);
            wake?.();
          },
        };
        this.#listeners.add(listener);
        return {
          stop: listener.stop,
          async *[Symbol.asyncIterator](): AsyncGenerator<{ type: string }> {
            while (!stopped) {
              if (waiting.length === 0) await new Promise<void>((resolve) => (wake = resolve));
              while (waiting.length > 0) yield { type: waiting.shift()! };
            }
          },
        };
      },
    };
  }
}
