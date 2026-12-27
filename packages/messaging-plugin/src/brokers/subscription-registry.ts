/**
 * The two subscription rules every broker shares: a queue belongs to one
 * topic, and at most one subscriber on a topic may leave out both `queue` and
 * `fanOut`.
 *
 * @module
 */
import type { ISubscription, SubscribeOptions } from '@setu-ts/common';
import { QueueTopicConflictError, SharedDefaultQueueError } from '../errors.ts';

/** What one subscription asks for. */
export interface SubscriptionClaim {
  /**
   * The topic consumed. A responder passes its request topic, which differs
   * from the plain topic of the same name.
   */
  readonly topic: string;
  /** `respond`, or a plain or batch subscription. */
  readonly kind: 'subscribe' | 'respond';
  /** The options the caller passed. */
  readonly options?: SubscribeOptions | undefined;
}

/**
 * Refuses a queue name with half of a surrogate pair. Every such half is sent
 * as the same replacement character, so the server would know another name than
 * the application, and two names could become one group.
 *
 * @param queue - The name
 * @param option - What the caller calls it
 * @throws {TypeError} When it is not well-formed Unicode
 */
export function checkQueueText(queue: string, option: string): void {
  if (!queue.isWellFormed()) {
    throw new TypeError(`messaging: ${option} must be well-formed Unicode text`);
  }
}

interface QueueOwner {
  readonly topic: string;
  readonly holders: Set<symbol>;
}

/**
 * Builds the error a broker refuses a new subscription with once the
 * application has started stopping.
 *
 * @returns The refusal
 */
export function stoppingSubscriptionError(): Error {
  return new Error(
    'messaging: the application is stopping, so no new subscription is opened; subscribe while it starts',
  );
}

/**
 * Records the active subscriptions of one broker object. A claim is taken
 * before any I/O, so two concurrent calls cannot both pass.
 * @internal
 */
export class SubscriptionRegistry {
  readonly #queues = new Map<string, QueueOwner>();
  readonly #defaults = new Map<string, symbol>();
  #stopped = false;

  /** Refuses new claims until {@linkcode reopen}; existing claims stay valid. */
  stop(): void {
    this.#stopped = true;
  }

  /** Accepts new claims again. A `connect()` calls it first, so a stop that begins meanwhile holds. */
  reopen(): void {
    this.#stopped = false;
  }

  /**
   * Takes the claim for one subscription.
   *
   * @param claim - The topic, kind and options
   * @returns Gives the claim back; calling it again does nothing
   * @throws {Error} When the application is stopping
   * @throws {TypeError} When `queue` is given and is not a non-empty string of
   *   well-formed Unicode
   * @throws {QueueTopicConflictError} When the queue already serves another topic
   * @throws {SharedDefaultQueueError} When the topic already has a subscriber
   *   without `queue` and `fanOut`
   */
  claim(claim: SubscriptionClaim): () => void {
    if (this.#stopped) throw stoppingSubscriptionError();
    const holder = Symbol('subscription');
    const { topic, options } = claim;
    const queue = options?.queue;
    if (queue !== undefined) {
      if (typeof queue !== 'string' || queue === '') {
        throw new TypeError(
          'messaging: queue must be a non-empty string; leave it out for the default queue',
        );
      }
      checkQueueText(queue, 'queue');
      let owner = this.#queues.get(queue);
      if (owner !== undefined && owner.topic !== topic) {
        throw new QueueTopicConflictError(queue, owner.topic, topic);
      }
      if (owner === undefined) {
        owner = { topic, holders: new Set() };
        this.#queues.set(queue, owner);
      }
      const held = owner;
      held.holders.add(holder);
      return () => {
        held.holders.delete(holder);
        if (held.holders.size === 0 && this.#queues.get(queue) === held) this.#queues.delete(queue);
      };
    }
    if (claim.kind === 'respond' || options?.fanOut === true) return () => {};
    if (this.#defaults.has(topic)) throw new SharedDefaultQueueError(topic);
    this.#defaults.set(topic, holder);
    return () => {
      if (this.#defaults.get(topic) === holder) this.#defaults.delete(topic);
    };
  }

  /**
   * Opens a subscription under a claim: the claim is given back when opening
   * fails and when the subscription ends.
   *
   * @param claim - The topic, kind and options
   * @param open - Subscribes on the transport
   * @returns The subscription; its other members are kept
   * @throws {Error} When the application is stopping
   * @throws {TypeError} As {@linkcode claim}
   * @throws {QueueTopicConflictError} As {@linkcode claim}
   * @throws {SharedDefaultQueueError} As {@linkcode claim}
   */
  async open(claim: SubscriptionClaim, open: () => Promise<ISubscription>): Promise<ISubscription> {
    const release = this.claim(claim);
    let subscription: ISubscription;
    try {
      subscription = await open();
    } catch (error) {
      release();
      throw error;
    }
    return {
      ...subscription,
      unsubscribe: async (): Promise<void> => {
        try {
          await subscription.unsubscribe();
        } finally {
          release();
        }
      },
    };
  }

  /** Forgets every claim; the broker has disconnected. */
  clear(): void {
    this.#queues.clear();
    this.#defaults.clear();
  }
}
