/**
 * Adapts a public {@linkcode IMessageBroker} to the internal
 * {@linkcode MessageBrokerAdapter} seam.
 *
 * The public contract has no `isReady()`/`reachability()` members, but the
 * health indicator reads them. A wrapper always validates caller options and
 * forwards optional framework header members. It tracks connect-resolved /
 * disconnect-run for `isReady`, and derives `reachability` from the public
 * `isHealthy?()` port member when the instance provides one — `true`/`false`
 * from it, `undefined` (reported as `reachable: 'unknown'`) when it does not
 * (M70c: an application's custom broker that cannot probe is not known down).
 *
 * @module
 */

import type { BatchMessageHandler, BatchSubscribeOptions, ISubscription } from '@setu-ts/common';
import type { ICustomMessageBroker } from '../interfaces/index.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import { parseBatchSubscribeOptions } from '@setu-ts/common';
import {
  PUBLISH_REQUIRE_ROUTE,
  registerRoutedPublish,
  routedPublishAvailable,
  validatePublishOptions,
} from './publish-options.ts';

/**
 * Converts a public {@linkcode IMessageBroker} into a
 * {@linkcode MessageBrokerAdapter} that satisfies the health indicator.
 *
 * @param instance - The custom broker instance
 * @param warn - Optional once-only missing-header-channel warning
 * @returns A MessageBrokerAdapter wrapping the instance
 * @since 0.14.1
 */
export function asBrokerAdapter(
  instance: ICustomMessageBroker,
  warn?: (message: string) => void,
): MessageBrokerAdapter {
  const candidate = instance as unknown as {
    isReady?: unknown;
    isHealthy?: unknown;
  };
  let connected = false;
  let warned = false;
  const warnOnce = (): void => {
    if (warned) return;
    warned = true;
    try {
      warn?.(
        'Custom broker has no framework header channel for this operation; traces will not cross this broker',
      );
    } catch {
      /* Reporting cannot prevent transport operations. */
    }
  };

  /**
   * Tri-state reachability (M70c): delegates to the wrapped instance's
   * public `isHealthy?()` when it provides one, else `undefined`.
   *
   * The member is captured in a local and invoked through the OWNER
   * (`.call(instance)`): a stateful `isHealthy` (`return this.#linked;`)
   * must never be evaluated off its instance — the detached-reference
   * class M90b fixed in the realtime backplane.
   */
  const reachability = async (): Promise<boolean | undefined> => {
    const probe = candidate.isHealthy;
    if (typeof probe !== 'function') {
      return undefined;
    }
    return await (probe as () => Promise<boolean>).call(instance);
  };

  // Captured once and checked BEFORE the adapter is built: the member is
  // exposed only when the custom broker itself implements batch consumption,
  // so the registered `IMessageBroker` reports its absence (`undefined`)
  // instead of advertising a function that can only refuse.
  const subscribeBatch = instance.subscribeBatch;
  const adapter: MessageBrokerAdapter = {
    connect: async () => {
      await instance.connect();
      connected = true;
    },
    disconnect: async () => {
      await instance.disconnect();
      connected = false;
    },
    publish: async (topic, message, options) => {
      await adapter.publishWithHeaders(topic, message, {}, options);
    },
    publishWithHeaders: async (topic, message, headers, options) => {
      const requireRoute =
        (options as typeof options & { readonly [PUBLISH_REQUIRE_ROUTE]?: unknown })?.[
          PUBLISH_REQUIRE_ROUTE
        ] === true;
      const parsed = await validatePublishOptions(options);
      const validated = requireRoute
        ? Object.freeze({ ...parsed, [PUBLISH_REQUIRE_ROUTE]: true })
        : parsed;
      if (instance.publishWithHeaders !== undefined) {
        await instance.publishWithHeaders(topic, message, headers, validated);
      } else {
        if (Object.keys(headers).length > 0) warnOnce();
        await instance.publish(topic, message, validated);
      }
    },
    subscribe: (topic, handler, options) => instance.subscribe(topic, handler, options),
    subscribeWithHeaders: (topic, handler, options) => instance.subscribe(topic, handler, options),
    requestWithHeaders: (topic, message, headers, options) => {
      if (instance.requestWithHeaders !== undefined)
        return instance.requestWithHeaders(topic, message, headers, options);
      if (Object.keys(headers).length > 0) warnOnce();
      return instance.request(topic, message, options);
    },
    request: (topic, message, options) => adapter.requestWithHeaders(topic, message, {}, options),
    respond: (topic, handler, options) => instance.respond(topic, handler, options),
    isReady: (): boolean => {
      // Prefer the instance's own lifecycle signal when it has one; only fall
      // back to the tracked connect/disconnected flag for instances that lack
      // `isReady` (the original public contract).
      if (typeof candidate.isReady === 'function') {
        return (candidate.isReady as () => boolean).call(instance);
      }
      return connected;
    },
    reachability,
    isHealthy: async (): Promise<boolean> => {
      const reachable = await reachability();
      return reachable !== false;
    },
  };
  // M149 D8: a custom broker MAY implement `subscribeBatch`; when it does,
  // it is forwarded through the OWNER (a stateful method keeps its `this`).
  // When it does not, no member is exposed, so the messaging plugin's
  // `IMessageBroker` reports it absent and `@SubscribeBatch` refuses at
  // `start()` with `BatchConsumptionUnsupportedError('configured')` — never a
  // silent per-message fallback, which would change the settlement semantics
  // the caller asked for.
  if (subscribeBatch !== undefined) {
    adapter.subscribeBatch = async <T>(
      topic: string,
      handler: BatchMessageHandler<T>,
      options?: BatchSubscribeOptions,
    ): Promise<ISubscription> => {
      // Out-of-range bounds are refused before the custom broker sees them,
      // as `publish` validates its options: a custom broker that ignores
      // them would otherwise subscribe with bounds the seam promises to
      // refuse. The custom broker receives a frozen copy carrying the
      // validated bounds, never the caller's object: a getter could return
      // other bounds on a second read.
      const bounds = parseBatchSubscribeOptions(options);
      const validated = Object.freeze({
        ...options,
        maxSize: bounds.maxSize,
        maxWaitMs: bounds.maxWaitMs,
      });
      const forward = subscribeBatch<T>;
      return await forward.call(instance, topic, handler, validated);
    };
  }
  registerRoutedPublish(adapter, () => routedPublishAvailable(instance));
  return adapter;
}
