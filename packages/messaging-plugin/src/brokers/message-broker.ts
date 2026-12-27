import type {
  BatchMessageHandler,
  BatchSubscribeOptions,
  IMessageBroker,
  ISubscription,
  MessageHandler,
  PublishOptions,
  RequestOptions,
  SubscribeOptions,
} from '@setu-ts/common';
import type { DrainPhase } from './handler-drain.ts';

/**
 * Internal broker adapter interface extending IMessageBroker with readiness check.
 *
 * This internal seam adds `isReady()` (lifecycle) and `reachability()`
 * (tri-state reachability) for health reporting, which are not part of the
 * public IMessageBroker contract.
 *
 * The three questions are deliberately separate (M70c):
 *
 * - {@linkcode isReady} is **lifecycle**: `connect()` was called and
 *   `disconnect()` was not. A broker that is connected but whose backend has
 *   gone away is still `ready`.
 * - {@linkcode reachability} is **reachability, tri-state**: `true` (the
 *   backend answers), `false` (the backend is unreachable), or `undefined`
 *   (the broker cannot probe — the injected client lacks the liveness
 *   member). The plugin's indicator maps this to `data.reachable` and the
 *   status.
 * - {@linkcode isHealthy} (inherited from `IMessageBroker`) is the **boolean**
 *   port member: `false` only when positively unreachable; `undefined`
 *   reachability reports `true` ("not known down"), because the port contract
 *   is boolean and the indicator surfaces the honest tri-state via
 *   `reachability()`.
 *
 * The indicator reports both: `isReady() === false` is `down`, and a
 * ready-but-unreachable broker is `down` with `data.reachable: false` — the
 * distinction an operator needs to tell "we never started" from "the broker
 * restarted under us".
 *
 * @since 0.1.0
 */
export interface MessageBrokerAdapter extends IMessageBroker {
  /**
   * Publishes a message with framework-owned transport headers.
   *
   * `options` are the CALLER's publish options and are validated here, so every
   * entry funnelling through this method refuses a bad option before the
   * transport is touched. `headers` are framework-owned (for example
   * `traceparent`) and are never validated as caller input.
   */
  publishWithHeaders<T>(
    topic: string,
    message: T,
    headers: Readonly<Record<string, string>>,
    options?: PublishOptions,
  ): Promise<void>;
  /** Subscribes through the header-aware internal path. */
  subscribeWithHeaders<T>(
    topic: string,
    handler: MessageHandler<T>,
    options?: SubscribeOptions,
  ): Promise<ISubscription>;
  /**
   * Subscribes in batches (M149 D8). OPTIONAL on both the public
   * {@linkcode IMessageBroker} and this internal seam: a custom broker may
   * omit it, and the custom adapter and wrappers expose the member only when
   * their wrapped broker does, so the registered `IMessageBroker` reports its
   * absence before `@SubscribeBatch` registers. Every first-party adapter
   * implements it. The decorators (`PipelinedBroker`, `TracedBroker`)
   * forward it when present, so the batch path gets the same behaviour chain
   * and consumer spans as the per-message path.
   *
   * @typeParam T - The message payload type
   * @param topic - Source topic
   * @param handler - Invoked per batch of up to `options.maxSize` messages
   * @param options - Batch bounds and consumer group behavior
   * @returns The active subscription
   * @throws {RangeError} As a rejected promise when the batch bounds are out
   *   of range, BEFORE anything subscribes
   * @since 0.14.0
   */
  subscribeBatch?<T>(
    topic: string,
    handler: BatchMessageHandler<T>,
    options?: BatchSubscribeOptions,
  ): Promise<ISubscription>;
  /** Sends RPC traffic with framework-owned transport headers. */
  requestWithHeaders<TReq, TRes>(
    topic: string,
    message: TReq,
    headers: Readonly<Record<string, string>>,
    options?: RequestOptions,
  ): Promise<TRes>;
  /**
   * Checks if the broker is connected and ready (lifecycle).
   *
   * @returns `true` if the broker is connected, `false` otherwise
   * @since 0.1.0
   */
  isReady(): boolean;
  /**
   * Reports the broker's backend reachability, tri-state (M70c).
   *
   * @returns `true` when reachable, `false` when unreachable, `undefined`
   *   when the broker cannot probe (the client facade lacks the liveness
   *   member)
   * @since 0.1.0
   */
  reachability(): Promise<boolean | undefined>;
  /**
   * Stops taking new messages for the subscriptions of one
   * {@linkcode DrainPhase} and waits for the deliveries of that phase that are
   * already running, their settlement included.
   *
   * The reply inbox keeps running, and `publish`, `request` and replies keep
   * working: a handler that is still running may need them. May be called
   * more than once, and again with the same phase.
   *
   * @param phase - Which subscriptions stop
   * @param timeoutMs - The longest wait; `0` does not wait
   * @returns How many deliveries of the phase still run
   * @throws Never
   * @since 0.15.0
   */
  drainHandlers(phase: DrainPhase, timeoutMs: number): Promise<number>;
}
