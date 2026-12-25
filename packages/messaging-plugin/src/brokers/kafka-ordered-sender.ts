/**
 * Sends the messages of one Kafka ordering key in the order they were published.
 *
 * kafkajs reorders sends that run at the same time, also with one request in
 * flight and with its idempotent producer. So one send at a time runs per topic
 * and key; what is published meanwhile goes together in the next one. Keys never
 * wait for each other.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 */
import type { DeadlineOptions } from '@setu-ts/common';
import { BackendUnavailableError } from '@setu-ts/common';

/** The most messages in one send. */
export const MAX_GROUP_MESSAGES = 500;

/** The most bytes in one send of several messages; a larger message goes alone. */
export const MAX_GROUP_BYTES: number = 512 * 1024;

/** One message as `producer.send()` takes it. */
export interface KafkaMessage {
  readonly value: string;
  readonly key?: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** What the sender needs from its broker. */
export interface OrderedSenderOptions {
  /** Hands messages to the producer. */
  readonly send: (topic: string, messages: readonly KafkaMessage[]) => Promise<unknown>;
  /** The bound of one publish, from its call; `0` for none. */
  readonly timeoutMs: number;
  /** The error of a publish whose time ended after its message was sent. */
  readonly sentTimeout: (topic: string) => Error;
  /** The runtime's timers. */
  readonly timing: NonNullable<DeadlineOptions['timing']>;
}

/** One published message until its caller has an answer. */
interface Entry {
  readonly message: KafkaMessage;
  /** Resolves the promise whose continuation makes the group's send. */
  readonly start: () => void;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  state: 'waiting' | 'sent' | 'settled';
}

/** The messages of one topic and key. */
interface Lane {
  readonly id: string;
  readonly topic: string;
  waiting: Entry[];
  sending: boolean;
}

/** Broker refusals one message can cause for the whole group it was sent with. */
const ONE_BAD_MESSAGE = new Set([
  'MESSAGE_TOO_LARGE',
  'RECORD_LIST_TOO_LARGE',
  'INVALID_RECORD',
  'INVALID_TIMESTAMP',
]);

/** Whether the group was refused for a reason that may lie in one message. */
function mayBeOneMessage(error: unknown): boolean {
  let current = error;
  // kafkajs wraps the broker's answer in its retry error.
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    const { type, cause } = current as { readonly type?: unknown; readonly cause?: unknown };
    if (typeof type === 'string' && ONE_BAD_MESSAGE.has(type)) return true;
    current = cause;
  }
  return false;
}

const encoder = new TextEncoder();

function sizeOf({ value, key = '', headers }: KafkaMessage): number {
  let bytes = encoder.encode(value).length + encoder.encode(key).length;
  for (const [name, header] of Object.entries(headers)) {
    bytes += encoder.encode(name).length + encoder.encode(header).length;
  }
  return bytes;
}

/** A message that never reached the producer, so repeating it is safe. */
function notSent(reason: string): BackendUnavailableError {
  return new BackendUnavailableError('messaging-plugin: kafka publish', {
    cause: new Error(reason),
  });
}

/** See the module description. */
export class KafkaOrderedSender {
  readonly #options: OrderedSenderOptions;
  readonly #lanes = new Map<string, Lane>();
  /** Set once {@linkcode KafkaOrderedSender.close} stops waiting. */
  #closed = false;
  #idleWaiters: (() => void)[] = [];

  constructor(options: OrderedSenderOptions) {
    this.#options = options;
  }

  /**
   * Sends one message after the ones already published with its key.
   *
   * @param topic - The topic
   * @param key - The ordering key
   * @param message - The message, carrying the same key
   * @returns Resolves once Kafka has the message
   * @throws {BackendUnavailableError} When its time ended before it was sent
   */
  publish(topic: string, key: string, message: KafkaMessage): Promise<void> {
    const id = JSON.stringify([topic, key]);
    let lane = this.#lanes.get(id);
    if (lane === undefined) {
      lane = { id, topic, waiting: [], sending: false };
      this.#lanes.set(id, lane);
    }
    return this.#enqueue(lane, message);
  }

  /**
   * Lets waiting messages go, for at most `ms`; the rest fail as not sent. The
   * broker refuses new publishes before it calls this.
   *
   * @param ms - How long to wait
   */
  async close(ms: number): Promise<void> {
    if (this.#lanes.size > 0) {
      const { setTimer, clearTimer } = this.#options.timing;
      let timer: unknown;
      await Promise.race([
        new Promise<void>((resolve) => this.#idleWaiters.push(resolve)),
        new Promise<void>((resolve) => {
          timer = setTimer(resolve, ms);
        }),
      ]);
      clearTimer(timer);
    }
    this.#closed = true;
    for (const lane of this.#lanes.values()) {
      for (const entry of lane.waiting.splice(0)) entry.reject(notSent('KafkaBroker is closing'));
    }
  }

  #enqueue(lane: Lane, message: KafkaMessage): Promise<void> {
    const { timeoutMs, sentTimeout, timing } = this.#options;
    const answer = Promise.withResolvers<void>();
    const turn = Promise.withResolvers<void>();
    let timer: unknown;
    const settle = (answered: () => void): void => {
      if (entry.state === 'settled') return;
      entry.state = 'settled';
      if (timeoutMs > 0) timing.clearTimer(timer);
      answered();
    };
    const entry: Entry = {
      message,
      start: turn.resolve,
      resolve: () => settle(answer.resolve),
      reject: (error) => settle(() => answer.reject(error)),
      state: 'waiting',
    };
    if (timeoutMs > 0) {
      timer = timing.setTimer(() => {
        if (entry.state === 'waiting') {
          // Near the front: messages expire in the order they were published.
          lane.waiting.splice(lane.waiting.indexOf(entry), 1);
          entry.reject(
            notSent(`An earlier message with its ordering key took more than ${timeoutMs} ms`),
          );
        } else entry.reject(sentTimeout(lane.topic));
      }, timeoutMs);
    }
    lane.waiting.push(entry);
    if (lane.sending) {
      // Registered here, in the publisher's own call, so a send this message
      // starts belongs to that publisher's trace.
      void turn.promise.then(() => this.#send(lane));
    } else void this.#send(lane);
    return answer.promise;
  }

  /** Sends the next group, then hands over to the first message after it. */
  async #send(lane: Lane): Promise<void> {
    lane.sending = true;
    const group = this.#take(lane);
    if (group.length > 0) await this.#deliver(lane.topic, group);
    const next = lane.waiting[0];
    if (next !== undefined) {
      next.start();
      return;
    }
    this.#lanes.delete(lane.id);
    if (this.#lanes.size > 0) return;
    for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  /** Takes the first waiting messages, up to both caps and at least one. */
  #take(lane: Lane): Entry[] {
    let count = Math.min(1, lane.waiting.length);
    if (lane.waiting.length > 1) {
      let bytes = sizeOf(lane.waiting[0].message);
      while (count < Math.min(lane.waiting.length, MAX_GROUP_MESSAGES)) {
        bytes += sizeOf(lane.waiting[count].message);
        if (bytes > MAX_GROUP_BYTES) break;
        count += 1;
      }
    }
    const group = lane.waiting.splice(0, count);
    for (const entry of group) entry.state = 'sent';
    return group;
  }

  async #deliver(topic: string, group: readonly Entry[]): Promise<void> {
    const { send } = this.#options;
    try {
      await send(
        topic,
        group.map((entry) => entry.message),
      );
      for (const entry of group) entry.resolve();
    } catch (error) {
      if (group.length === 1 || !mayBeOneMessage(error)) {
        for (const entry of group) entry.reject(error);
        return;
      }
      // One key is one partition, so Kafka stored none of the group. One by one,
      // only the message it refuses fails.
      for (const entry of group) {
        if (entry.state === 'settled') continue;
        if (this.#closed) entry.reject(notSent('KafkaBroker is closing'));
        else await this.#deliver(topic, [entry]);
      }
    }
  }
}
