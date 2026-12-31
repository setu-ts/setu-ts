/**
 * Transport-neutral ingress contracts: the work envelope, the behaviour
 * contract, the structural behaviour type, and the ONE composer shared by
 * every non-HTTP ingress path (queue, scheduler, messaging, websocket) and by
 * the CQRS pipeline.
 *
 * This module is the `common`-level sibling of `services/cqrs.ts`.
 * `IPipelineBehavior` is deliberately NOT widened — its
 * `TRequest extends CqrsRequest` constraint cannot describe a queue job, a
 * cron tick or a socket frame, and its CQRS result type cannot describe four
 * void-returning handlers — so the shared part is the composer, not the
 * interface.
 *
 * @module
 */
import { describeValueKind } from '../checks.ts';

/**
 * The ingress path a unit of non-HTTP work arrived on.
 *
 * A behaviour branches on this when its concern is transport-specific (e.g.
 * reading `headers`, which only the `'messaging'` and `'queue'` arms carry). Exhaustive over the five
 * ingress paths the behaviour chain wraps. `'messaging-batch'` is a whole batch
 * from `IMessageBroker.subscribeBatch`, kept apart from `'messaging'` so a
 * behaviour written for one message is never applied to an array of them.
 *
 * @since 0.3.0 — `'messaging-batch'` since 0.14.0
 */
export type IngressKind = 'queue' | 'scheduler' | 'messaging' | 'messaging-batch' | 'websocket';

/**
 * Transport-neutral envelope for ONE unit of non-HTTP work.
 *
 * Built per work item by the dispatch site (never reused across concurrent
 * invocations) and handed to every behaviour in the chain. The wrapped handler
 * keeps its NATIVE argument (`IJob`, `ScheduledJob`, `(message, metadata)`,
 * `(conn, data)`); only the behaviour chain sees this envelope.
 *
 * There is deliberately no `state` slot and no `services` member: the envelope
 * is a per-item read-only value, and a behaviour needing a capability closes
 * over it via its `RegistryFactory` arm instead. That closed-over capability
 * is also how a TENANT concern is written: the tenant id is read from
 * `payload` and scoped through the ctx-free members of
 * `IMultiTenancyService` (`getRepositoryFor`/`prefixCacheKey`) — its
 * `IRequestContext`-taking members are unreachable from an ingress path,
 * which carries no request.
 *
 * The optional `consumer` member added in M109a is a DISPATCH identity, not a
 * capability and not a state bag: it names which subscriber a work item was
 * dispatched to, so per-consumer state (an idempotency record) is keyed per
 * subscriber rather than per topic. The "no `state`, no `services`" rule above
 * stands unchanged — a behaviour still reaches a capability through its
 * `RegistryFactory` arm, and a consumer value is read by the dispatch site,
 * not resolved by the behaviour.
 *
 * @typeParam TPayload - The native work item the ingress carries
 * @since 0.3.0
 */
export interface IngressContext<TPayload = unknown> {
  /**
   * Which ingress path produced this work item — the discriminator a
   * behaviour branches on.
   */
  readonly kind: IngressKind;
  /**
   * The route the work is addressed by: the queue job name, the scheduler job
   * name, the broker topic, or the WebSocket route path.
   */
  readonly name: string;
  /**
   * The native work item: an `IJob`, a `ScheduledJob`, the message payload,
   * the frame data, or — on `'messaging-batch'` — the readonly array of
   * `BatchMessage`s the batch handler receives.
   */
  readonly payload: TPayload;
  /**
   * 1-based delivery attempt. Present for `'queue'` (from `IJob.attempts`)
   * and `'scheduler'` (from `ScheduledJob.attempts`); ABSENT for
   * `'messaging'`, `'messaging-batch'` and `'websocket'`. Absent means "this ingress cannot tell
   * you" — never "first try": brokers redeliver and none tracks a delivery
   * count, so a fabricated `1` would lie on a fifth redelivery.
   */
  readonly attempt?: number;
  /**
   * Transport headers, populated on the `'messaging'` arm from
   * `MessageMetadata.headers` and on the `'queue'` arm from `IJob.headers`.
   * `{}` means the channel carried none; absent means there was no channel.
   *
   * ABSENT on `'scheduler'` deliberately, and that is a statement rather than
   * an omission: a tick has no upstream request, so there is no header to
   * carry and no trace to join. Adding the member "for symmetry" would erase
   * the distinction the three states exist for — an operator could no longer
   * tell "this work had no cause" from "the cause was lost".
   *
   * ABSENT on `'websocket'` for the different reason that a frame carries no
   * per-frame headers; the upgrade request's headers are the connection's.
   * ABSENT on `'messaging-batch'` because each message has its own headers,
   * which the batch handler reads from each `BatchMessage.metadata`.
   *
   * @since 0.5.0 — the `'queue'` arm. Before that the member was populated on
   * `'messaging'` only, because the queue contract had no header channel to
   * read.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Identity of the CONSUMER this work item was dispatched to, so per-consumer
   * state (an idempotency record) does not collide when one topic has several
   * subscribers.
   *
   * `'messaging'` and `'messaging-batch'`: the subscription's `SubscribeOptions.queue` when given,
   * otherwise `subscription:<instance>:<n>` — unique per subscription per
   * process. `'queue'`: the job name. ABSENT on `'scheduler'` and
   * `'websocket'`.
   *
   * A DISPATCH identity, not a capability and not a state bag — the envelope's
   * "no `state`, no `services`" rule stands (see the interface JSDoc).
   *
   * @since 0.9.0
   */
  readonly consumer?: string;
}

/**
 * The structural shape both behaviour contracts satisfy, and the element type
 * of {@linkcode composeBehaviorChain}'s `behaviors` array.
 *
 * `IPipelineBehavior` and `IIngressBehavior` both satisfy this structurally —
 * neither needed to change — which is what lets one composer serve both the
 * CQRS pipeline and the four non-HTTP ingress chains.
 *
 * @typeParam TWork - The work item the behaviour wraps
 * @typeParam TResult - The chain result type
 * @since 0.3.0
 */
export interface BehaviorLike<TWork, TResult> {
  /**
   * Wraps the rest of the chain.
   *
   * @param work - The work item being handled
   * @param next - Invokes the next behaviour in declared order, ending at the
   * terminal handler
   * @returns The chain result. Returning WITHOUT calling `next` short-circuits
   * the chain: downstream behaviours and the terminal are skipped and this
   * value becomes the result.
   * @param kind - What the work is, when the caller of the chain says so
   */
  handle(work: TWork, next: () => Promise<TResult>, kind?: string): TResult | Promise<TResult>;
}

/**
 * Cross-cutting behaviour around one unit of non-HTTP ingress work.
 *
 * Sibling of `IPipelineBehavior`, not a widening of it: all four ingress
 * handlers are void-returning, so `next` resolves to `void` and a behaviour
 * short-circuits by returning without calling `next()` — which skips the
 * wrapped handler. The `behaviors` arm each ingress plugin declares takes this
 * interface, directly or through a `RegistryFactory` resolved at `onInit`.
 *
 * @since 0.3.0
 */
export interface IIngressBehavior {
  /**
   * Wraps the rest of the chain around one work item.
   *
   * @param ctx - The per-item work envelope
   * @param next - Invokes the next behaviour, or the wrapped handler at the
   * end of the chain
   * @returns Nothing: ingress handlers are void-returning. Return without
   * calling `next` to short-circuit.
   */
  handle(ctx: IngressContext, next: () => Promise<void>): void | Promise<void>;
}

/**
 * Composes behaviours around a terminal handler — the ONE shared composer for
 * the CQRS pipeline and all four non-HTTP ingress chains.
 *
 * Behaviors are wrapped last-to-first so `behaviors[0]` runs first (declared
 * order = execution order). A behaviour short-circuits by returning without
 * calling `next()`, which skips the downstream behaviours and the terminal. A
 * behaviour that throws — synchronously or asynchronously — REJECTS the
 * returned promise, propagating to that ingress's existing failure path. An
 * empty array invokes the terminal exactly once.
 *
 * The implementation converts every synchronous throw into a rejected
 * promise: the declared return type is a promise, and a caller writing
 * `.catch(...)` — or `Promise.allSettled` over a batch — must see every
 * failure.
 *
 * @typeParam TWork - The work item being handled
 * @typeParam TResult - The chain result type
 * @param work - The work item being handled
 * @param behaviors - Behaviors to apply, in declared order
 * @param terminal - The terminal handler. It runs once for each time the last
 * behaviour calls `next()`: calling it twice runs the handler twice, which is
 * how a behaviour tries again
 * @param kind - Handed to each behaviour as its third argument
 * @returns The result of the chain: the terminal's result, or the
 * short-circuiting behaviour's return value
 * @throws {Error} — as a REJECTION, never synchronously: a behaviour's throw
 * propagates to the caller
 * @example
 * ```typescript
 * const behaviors: readonly IIngressBehavior[] = [new TenantBehavior()];
 * await composeBehaviorChain<IngressContext, void>(
 *   {
 *     kind: 'queue',
 *     name: job.name,
 *     payload: job.data,
 *     attempt: job.attempts,
 *   },
 *   behaviors,
 *   () => processor(job),
 * );
 * ```
 * @since 0.3.0
 */
export function composeBehaviorChain<TWork, TResult>(
  work: TWork,
  behaviors: readonly BehaviorLike<TWork, TResult>[],
  terminal: () => Promise<TResult>,
  kind?: string,
): Promise<TResult> {
  if (!Array.isArray(behaviors as unknown)) {
    return Promise.reject(
      new TypeError(
        `common: 'behaviors' must be a list; received ${describeValueKind(behaviors)}. For one entry, use [value].`,
      ),
    );
  }
  let next = terminal;
  for (let i = behaviors.length - 1; i >= 0; i--) {
    const behavior = behaviors[i];
    const prev = next;
    // Invoke the downstream behaviour immediately so synchronous ingress
    // dispatch retains its ordering, while turning its synchronous throw into
    // the rejected promise promised by `next()`. Calling
    // `Promise.resolve(behavior.handle(...))` directly would evaluate
    // `handle` first, letting that throw escape `next()` before its promised
    // result existed.
    next = () => {
      try {
        return Promise.resolve(behavior.handle(work, prev, kind));
      } catch (error) {
        return Promise.reject(error);
      }
    };
  }
  try {
    return next();
  } catch (error) {
    return Promise.reject(error);
  }
}
