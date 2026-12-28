/**
 * Adapts a public {@linkcode IMessageBroker} to the internal
 * {@linkcode MessageBrokerAdapter} seam.
 *
 * The public contract has no `isReady()`/`reachability()` members, but the
 * health indicator reads them. A wrapper always validates caller options and
 * forwards optional framework header members. It tracks connect-resolved /
 * disconnect-run for `isReady`, and derives `reachability` from the public
 * `isHealthy?()` port member when the instance provides one — `true` only when it
 * answers `true`, `undefined` (reported as `reachable: 'unknown'`) when it does not
 * (M70c: an application's custom broker that cannot probe is not known down).
 *
 * @module
 */

import type {
  BatchMessageHandler,
  BatchSubscribeOptions,
  IRuntimeServices,
  ISubscription,
} from '@setu-ts/common';
import type { ICustomMessageBroker } from '../interfaces/index.ts';
import type { MessageBrokerAdapter } from './message-broker.ts';
import {
  callbackAnswers,
  checkMessageHandler,
  checkMessageTopic,
  parseBatchSubscribeOptions,
  resolveProbeTiming,
  withDeadline,
} from '@setu-ts/common';
import { checkSubscribeOptions, readRequestTimeout } from '../options.ts';
import { describeError, describeLogText } from './describe-error.ts';
import {
  PUBLISH_REQUIRE_ROUTE,
  registerRoutedPublish,
  routedPublishAvailable,
  validatePublishOptions,
} from './publish-options.ts';
import { stoppingSubscriptionError } from './subscription-registry.ts';

/** The longest wait for the `disconnect()` of a custom broker that is not connected. */
const UNCONNECTED_CLOSE_MS = 5_000;

/**
 * Converts a public {@linkcode IMessageBroker} into a
 * {@linkcode MessageBrokerAdapter} that satisfies the health indicator.
 *
 * @param instance - The custom broker instance
 * @param warn - Optional warning sink: a missing header channel (once), and a
 *   `drain` that fails or passes its bound
 * @param runtime - Timer source for the bounds of `drain`, and of a `disconnect` without a
 *   connection; without it neither has one
 * @returns A MessageBrokerAdapter wrapping the instance
 * @since 0.14.1
 */
export function asBrokerAdapter(
  instance: ICustomMessageBroker,
  warn?: (message: string) => void,
  runtime?: IRuntimeServices,
): MessageBrokerAdapter {
  const candidate = instance as unknown as {
    isReady?: unknown;
    isHealthy?: unknown;
    drainHandlers?: unknown;
  };
  let connected = false;
  let stopping = false;
  let warned = false;
  let drained = false;
  const report = (message: string): void => {
    try {
      warn?.(message);
    } catch {
      /* Reporting cannot change the shutdown. */
    }
  };
  const answersOf = (member: string): ReturnType<typeof callbackAnswers> =>
    callbackAnswers('messaging-plugin', `instance.${member}`, () => ({
      warn: report,
      debug: () => {},
    }));
  const ready = answersOf('isReady');
  const healthy = answersOf('isHealthy');
  const warnOnce = (): void => {
    if (warned) return;
    warned = true;
    report(
      'Custom broker has no framework header channel for this operation; traces will not cross this broker',
    );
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
    const answer: unknown = await (probe as () => Promise<boolean>).call(instance);
    return answer === undefined ? undefined : healthy.yesNo(answer, false);
  };

  // Captured once and checked BEFORE the adapter is built: the member is
  // exposed only when the custom broker itself implements batch consumption,
  // so the registered `IMessageBroker` reports its absence (`undefined`)
  // instead of advertising a function that can only refuse.
  const subscribeBatch = instance.subscribeBatch;
  const adapter: MessageBrokerAdapter = {
    connect: async () => {
      stopping = false;
      drained = false;
      await instance.connect();
      connected = true;
    },
    disconnect: async () => {
      const close = async (): Promise<void> => await instance.disconnect();
      // Without a connection there is nothing to wait for, and the start that
      // failed is reported only after this.
      if (connected) await close();
      else {
        await withDeadline(close, {
          timeoutMs: UNCONNECTED_CLOSE_MS,
          onTimeout: () => new Error('Custom message broker did not disconnect in time'),
          ...(runtime !== undefined ? { timing: resolveProbeTiming(runtime) } : {}),
        });
      }
      connected = false;
    },
    publish: async (topic, message, options) => {
      await adapter.publishWithHeaders(topic, message, {}, options);
    },
    publishWithHeaders: async (topic, message, headers, options) => {
      checkMessageTopic(topic);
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
    subscribe: async (topic, handler, options) => {
      checkMessageTopic(topic);
      checkMessageHandler(handler);
      checkSubscribeOptions(options);
      if (stopping) throw stoppingSubscriptionError();
      return await instance.subscribe(topic, handler, options);
    },
    subscribeWithHeaders: (topic, handler, options) => adapter.subscribe(topic, handler, options),
    requestWithHeaders: async (topic, message, headers, options) => {
      checkMessageTopic(topic);
      readRequestTimeout(options);
      if (instance.requestWithHeaders !== undefined)
        return await instance.requestWithHeaders(topic, message, headers, options);
      if (Object.keys(headers).length > 0) warnOnce();
      return await instance.request(topic, message, options);
    },
    request: (topic, message, options) => adapter.requestWithHeaders(topic, message, {}, options),
    respond: async (topic, handler, options) => {
      checkMessageTopic(topic);
      checkMessageHandler(handler);
      checkSubscribeOptions(options);
      if (stopping) throw stoppingSubscriptionError();
      return await instance.respond(topic, handler, options);
    },
    // A built-in broker passed as `instance` waits in both phases. An
    // application's own broker does its waiting, once, in the first phase. It
    // reports no count, so a wait that fails or passes the bound is reported
    // here and never holds up the stop.
    drainHandlers: async (phase, timeoutMs) => {
      stopping = true;
      if (typeof candidate.drainHandlers === 'function') {
        return await (candidate.drainHandlers as MessageBrokerAdapter['drainHandlers']).call(
          instance,
          phase,
          timeoutMs,
        );
      }
      if (instance.drain === undefined || drained) return 0;
      drained = true;
      const failed = (error: unknown): void =>
        report(describeLogText(`Custom message broker did not drain: ${describeError(error)}`));
      try {
        const waiting = withDeadline(async () => await instance.drain?.(timeoutMs), {
          timeoutMs,
          onTimeout: () => new Error(`no answer within ${timeoutMs} ms`),
          ...(runtime !== undefined ? { timing: resolveProbeTiming(runtime) } : {}),
        });
        if (timeoutMs > 0) await waiting;
        else waiting.catch(failed);
      } catch (error) {
        failed(error);
      }
      return 0;
    },
    isReady: (): boolean => {
      // Prefer the instance's own lifecycle signal when it has one; only fall
      // back to the tracked connect/disconnected flag for instances that lack
      // `isReady` (the original public contract).
      if (typeof candidate.isReady === 'function') {
        return ready.yesNo((candidate.isReady as () => unknown).call(instance), false);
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
      checkMessageTopic(topic);
      checkMessageHandler(handler);
      checkSubscribeOptions(options);
      const bounds = parseBatchSubscribeOptions(options);
      const validated = Object.freeze({
        ...options,
        maxSize: bounds.maxSize,
        maxWaitMs: bounds.maxWaitMs,
      });
      if (stopping) throw stoppingSubscriptionError();
      const forward = subscribeBatch<T>;
      return await forward.call(instance, topic, handler, validated);
    };
  }
  registerRoutedPublish(adapter, () => routedPublishAvailable(instance));
  return adapter;
}
