/**
 * Decorators for non-HTTP ingress handlers.
 *
 * These decorators record registrations consumed by {@linkcode DecoratorPlugin}
 * during its `onInit` lifecycle phase. They do not import ingress plugins;
 * registration happens through capabilities resolved from the service registry.
 *
 * @module
 */
import '../metadata/symbol-metadata.ts';

import type {
  BatchSubscribeOptions,
  CronScheduleOptions,
  IIngressBehavior,
  IPipelineBehavior,
  ProcessOptions,
  RegistryFactory,
  ScheduleOptions,
  SubscribeOptions,
  WebSocketRouteOptions,
} from '@setu-ts/common';
import { optionChecks } from '@setu-ts/common';

import { classDecorator, methodDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassDecorator, SetuMethodDecorator } from '../metadata/context-bridge.ts';
import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';

/** The checks for this package's own options. */
const checks = optionChecks('decorator-plugin');

/**
 * Checks one entry of `@UseIngressBehaviors`: a factory entry is checked when
 * it is called at registration; a declared behaviour must be an object with a
 * `handle` method.
 *
 * @param behavior - The entry
 * @param index - Its index in the declared list
 * @returns Nothing
 * @throws {TypeError} When the entry is neither a function nor an object
 *   with a `handle` method
 */
function checkIngressBehaviorEntry(
  behavior: IIngressBehavior | RegistryFactory<IIngressBehavior>,
  index: number,
): void {
  if (typeof behavior === 'function') return;
  checks.required.object(`@UseIngressBehaviors[${index}]`, behavior);
  checks.required.func(`@UseIngressBehaviors[${index}].handle`, behavior.handle);
}

/**
 * Checks one entry of `@UsePipelineBehaviors`. The decorator takes no
 * factory: an entry is used as it is, so a function must itself carry a
 * `handle` method to work, and one without it is refused.
 *
 * @param behavior - The entry
 * @param index - Its index in the declared list
 * @returns Nothing
 * @throws {TypeError} When the entry has no `handle` method
 */
function checkPipelineBehaviorEntry(behavior: unknown, index: number): void {
  // A function that carries a `handle` method works and stays accepted.
  if (typeof behavior !== 'function') {
    checks.required.object(`@UsePipelineBehaviors[${index}]`, behavior as IPipelineBehavior);
  }
  checks.required.func(
    `@UsePipelineBehaviors[${index}].handle`,
    (behavior as { readonly handle?: unknown }).handle as (() => unknown) | undefined,
  );
}

/**
 * Registers a queue processor for a job name.
 *
 * @param name - Queue job name
 * @param options - Processor concurrency options
 * @returns A standard method decorator
 */
export function Processor(name: string, options?: ProcessOptions): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'queue',
      handler,
      name,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * The job event an {@linkcode OnJobEvent} method observes. `'failed'` keeps
 * `ProcessOptions.onFailed`'s meaning: the FINAL attempt only, immediately
 * before the job is dead-lettered — not every failed attempt.
 *
 * @since 0.14.1
 */
export type OnJobEventType = 'completed' | 'failed' | 'progress';

/**
 * Observes one lifecycle event of a job this class processes, mapping onto
 * the matching `ProcessOptions` callback — `'completed'` → `onCompleted(job,
 * result)`, `'failed'` → `onFailed(job, error)` (final attempt only),
 * `'progress'` → `onProgress(job, progress)`. One implementation behind both
 * forms: the decorator and the option reach the same queue registration.
 *
 * Valid on METHODS of a class that has `@Processor` methods. `jobName` may be
 * omitted only when the class registers exactly one processor. A handler with
 * no matching processor, a second handler for the same event and name, or a
 * handler beside the same event's explicit option refuses `start()`, naming
 * the class and method. TypeScript rejects a class-level use at compile time;
 * an untyped class-level use refuses `start()` too.
 *
 * @param event - Which lifecycle event the method observes
 * @param jobName - The job name to observe; omitted observes the class's
 *   only processor
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Emails {
 *   @Processor('send-email')
 *   async send(job: IJob<{ to: string }>) {
 *     return mailer.send(job.data);
 *   }
 *
 *   @OnJobEvent('completed')
 *  audited(job: IJob, result: unknown): void {}
 * }
 * ```
 * @since 0.14.1
 */
export function OnJobEvent(event: OnJobEventType, jobName?: string): SetuMethodDecorator {
  return (_value, context): void => {
    // A method-only decorator: the class position would record a handler
    // that is the class itself, so the declaration is carried with a marker
    // registration refuses at startup, naming the class.
    const onMethod = context.kind === 'method';
    const handler = String(context.name);
    defer(requireDecoratorMetadata(context), (store, target) => {
      store.addIngress(target, {
        kind: 'job-event',
        handler,
        event,
        method: onMethod,
        ...(jobName !== undefined ? { jobName } : {}),
      });
    });
  };
}

/** Refuses a retired scheduler retry key before recording the job. */
function checkRetryDelay(options: ScheduleOptions | undefined): void {
  const retry = options?.retry;
  if (retry != null && Object.hasOwn(retry, 'delay')) {
    throw new TypeError("scheduler retry: 'delay' was renamed to 'delayMs'.");
  }
}

/**
 * Registers a cron job. The decorated method name is its scheduler name.
 *
 * The expression is read in `options.timeZone`, or the scheduler's default
 * zone (`'UTC'` unless `SchedulerPlugin({ timeZone })` sets one); see
 * `IScheduler.cron` for the daylight-saving rule. A zone the runtime does not
 * recognise rejects `start()`.
 *
 * @param expression - Five-field cron expression
 * @param options - Scheduled job payload, retry options and IANA time zone
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Retention {
 *   @Cron('0 3 * * *', { timeZone: 'Europe/Berlin' })
 *   purge(): void {}
 * }
 * ```
 */
export function Cron(expression: string, options?: CronScheduleOptions): SetuMethodDecorator {
  checkRetryDelay(options);
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'scheduler-cron',
      handler,
      expression,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Registers a fixed-interval job. The decorated method name is its scheduler name.
 *
 * @param intervalMs - Interval in milliseconds
 * @param options - Scheduled job payload and retry options
 * @returns A standard method decorator
 */
export function Every(intervalMs: number, options?: ScheduleOptions): SetuMethodDecorator {
  checkRetryDelay(options);
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'scheduler-every',
      handler,
      intervalMs,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Registers a one-shot job that runs once, `delayMs` after the decorator
 * plugin registers the class (its `onInit` phase), and is then removed —
 * `IScheduler.delay()`'s own behaviour. The decorated method name is its
 * scheduler name. A negative or non-finite `delayMs` rejects `start()`.
 *
 * @param delayMs - Delay in milliseconds
 * @param options - Scheduled job payload and retry options
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Startup {
 *   @Delay(5_000)
 *   warmCaches(): void {}
 * }
 * ```
 * @since 0.14.1
 */
export function Delay(delayMs: number, options?: ScheduleOptions): SetuMethodDecorator {
  checkRetryDelay(options);
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'scheduler-delay',
      handler,
      delayMs,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Subscribes a method to a domain-event type.
 *
 * @param type - Domain-event type name
 * @returns A standard method decorator
 */
export function OnEvent(type: string): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'event', handler, type });
  });
}

/**
 * Subscribes a method to a broker topic.
 *
 * @param topic - Broker topic
 * @param options - Consumer-group options
 * @returns A standard method decorator
 */
export function Subscribe(topic: string, options?: SubscribeOptions): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'messaging',
      handler,
      topic,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Registers the method as the responder for a request topic — the brokered
 * request-reply arm (`IMessageBroker.request` / `IMessageBroker.respond`). At
 * `onInit` the plugin calls `broker.respond(topic, handler, options)`; the
 * method's return value — or the value its promise resolves to — is the reply
 * the requesting caller receives, and a throw reaches the caller as the
 * broker's remote-handler failure.
 *
 * NO ingress behaviours run on a responder: `PipelinedBroker.respond` is
 * deliberately unwrapped (M86 §3.12), because a responder RETURNS a value
 * where every ingress handler is void. `@UseIngressBehaviors` on a `@Respond`
 * method therefore refuses `start()` with an `Error` naming the class and
 * method. One primary ingress per method, like `@Subscribe`.
 *
 * @param topic - The request topic to respond on
 * @param options - Consumer-group options; pass `queue` to load-balance
 *   requests across competing responders
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Pricing {
 *   @Respond('pricing.quote')
 *   quote(request: { readonly sku: string }): { readonly cents: number } {
 *     return { cents: 4250 };
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function Respond(topic: string, options?: SubscribeOptions): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'messaging-respond',
      handler,
      topic,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Subscribes a method to a broker topic in batches. At `onInit` the plugin
 * calls `broker.subscribeBatch(topic, handler, options)` and the method
 * receives `readonly BatchMessage<T>[]` — at least one and at most
 * `options.maxSize` messages, in delivery order. Resolving the method
 * acknowledges the batch; throwing fails every message through the broker's
 * own retry and dead-letter path.
 *
 * The bounds are validated with the committed `parseBatchSubscribeOptions` —
 * a `maxSize` outside 1–1000 or a `maxWaitMs` outside 1–60000 refuses
 * `start()`, in the pre-pass, before any subscription of the class goes live.
 * A blank (whitespace-only) topic refuses `start()` the same way, and a
 * configured broker whose `subscribeBatch` is absent (the optional method of
 * `IMessageBroker`) refuses `start()` with a `BatchConsumptionUnsupportedError`
 * naming `configured`.
 *
 * `@UseIngressBehaviors` runs around the handler with an `IngressContext`
 * whose `kind` is `'messaging-batch'`, `name` the topic, `payload` the
 * delivered `BatchMessage` array, and `consumer` the subscription's identity —
 * the same envelope `PipelinedBroker.subscribeBatch` builds. Behaviours run
 * for EVERY delivery and must branch on `kind` themselves: a behaviour written
 * for one message (kind `'messaging'`) also sees `'messaging-batch'`.
 *
 * @param topic - Broker topic
 * @param options - Batch bounds (`maxSize`, `maxWaitMs`) and consumer-group
 *   options
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Ingest {
 *   @SubscribeBatch('ingest.events', { maxSize: 100 })
 *   handle(messages: readonly { readonly message: { readonly id: string } }[]): void {
 *     for (const delivered of messages) store(delivered.message.id);
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function SubscribeBatch(
  topic: string,
  options?: BatchSubscribeOptions,
): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, {
      kind: 'messaging-batch',
      handler,
      topic,
      ...(options !== undefined ? { options } : {}),
    });
  });
}

/**
 * Subscribes through a method that PRODUCES the subscription. At `onInit` the
 * plugin calls the method once — with no arguments — and passes its return to
 * `broker.subscribe(topic, handler, options)`:
 *
 * - a subscription definition, `{ topic, handler, options? }` — the same
 *   shape the imperative `broker.subscribe` accepts; or
 * - a factory `(services: IServiceRegistry) => definition`, resolved through
 *   the registry's committed `resolveRegistryEntry` — a factory that throws,
 *   one whose promise rejects, and a throw from the method itself all refuse
 *   `start()` naming this class and method, with the original error as
 *   `cause` — so a handler that needs a resolved capability closes over it:
 *   for example the value of `onIntegrationEvent(...)` with an inbox.
 *
 * The definition shape is checked structurally at start: a non-blank string
 * `topic` and a function `handler` are required, and anything else —
 * including `undefined` — refuses `start()` with a `TypeError` naming the
 * class and method. `options`, when present, must carry only `SubscribeOptions`
 * fields — `fanOut` (`true` or absent) and `queue` (a string or absent): an
 * unknown key (a case typo, say) refuses `start()` with a `TypeError` naming
 * the class, the method and the key, and `fanOut` together with `queue`
 * refuses with the `RangeError` `@Subscribe` throws for the same conflict. The
 * shape is declared in this package; it imports nothing from the messaging
 * plugin. The handler is called on the definition, so an instance of a class
 * can be the definition.
 *
 * The method takes no arguments. One primary ingress per method, and no
 * ingress behaviours of its own: the broker's plugin-level pipeline already
 * wraps every subscription it registers.
 *
 * @returns A standard method decorator
 * @example
 * ```typescript
 * class Consumers {
 *   @Subscription()
 *   orders(): { readonly topic: string; readonly handler: (message: unknown) => void } {
 *     return {
 *       topic: 'orders.created',
 *       handler: (message: unknown) => {
 *         provision(message as { readonly id: string });
 *       },
 *     };
 *   }
 * }
 * ```
 * @since 0.14.1
 */
export function Subscription(): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'subscription', handler });
  });
}

/**
 * Declares the WebSocket path served by a gateway class.
 *
 * @param path - Exact upgrade path
 * @param options - WebSocket route options, including handshake guards
 * @returns A standard class decorator
 */
export function Gateway(path: string, options?: WebSocketRouteOptions): SetuClassDecorator {
  return classDecorator((store, target) => {
    store.addIngress(target, {
      kind: 'gateway',
      path,
      ...(options === undefined ? {} : { options }),
    });
  });
}

/** Registers a method as a gateway's open handler. */
export const OnOpen: SetuMethodDecorator = methodDecorator((store, target, handler) => {
  store.addIngress(target, { kind: 'websocket-open', handler });
});

/**
 * Registers a method as a gateway's message handler.
 *
 * Two forms, told apart by their arguments:
 *
 * - **Bare `@OnMessage`** is the fallback: every frame no named event claims
 *   reaches it — a binary frame, a text frame that is not an event envelope,
 *   and an envelope naming an event the gateway does not declare. Without it,
 *   a routable gateway drops what would have reached the fallback: a
 *   non-envelope or an id-less unknown event with one `debug` log, an unknown
 *   event WITH an `id` as a `404` error reply (the caller asked for an answer),
 *   a binary frame with one `debug` log. An envelope whose `id` is outside the
 *   1–64 printable-ASCII grammar is dropped either way, never routed.
 * - **`@OnMessage('event')`** registers the method for one named event of the
 *   `{ event, data, id? }` envelope. The method receives the connection and the
 *   frame's `data`; its resolved value is the acknowledgement when the frame
 *   carried an `id`, and a throw is answered as `{ id, error: { status, title
 *   } }`, masked unless the thrown value carries a status hint. An event name
 *   that spells an inherited member — `__proto__`, `constructor` — is an
 *   ordinary name: it registers and dispatches like any other.
 *
 * One method may carry several `@OnMessage('a')` / `@OnMessage('b')` decorators,
 * registering it for each of those events. Two methods declaring the SAME event
 * on one gateway refuse at start, naming the gateway, the event and both
 * methods; two fallbacks keep the one-fallback rule.
 *
 * @param event - The event name, in the called form
 * @returns A standard method decorator (called form)
 * @since 0.14.1
 */
export function OnMessage(event: string): SetuMethodDecorator;
export function OnMessage(value: unknown, context: ClassMethodDecoratorContext): void;
export function OnMessage(
  eventOrMethod: unknown,
  context?: ClassMethodDecoratorContext,
): SetuMethodDecorator | void {
  // A decorator is invoked as `(value, context)`, so a string first argument is
  // always the called form: a decorated method is a function.
  if (typeof eventOrMethod === 'string') {
    return eventMessage(eventOrMethod);
  }
  if (context === undefined) {
    // Unreachable from a decorator position: TypeScript passes the context
    // whenever it applies a method decorator, and the signature rejects a
    // direct call with one argument.
    throw new TypeError('@OnMessage takes an event name, or decorates a gateway method.');
  }
  fallbackMessage(eventOrMethod, context);
}

/** The named-event form of {@linkcode OnMessage}. */
function eventMessage(event: string): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'websocket-event', handler, event });
  });
}

/** The fallback (`onMessage`) form of {@linkcode OnMessage}. */
const fallbackMessage: SetuMethodDecorator = methodDecorator((store, target, handler) => {
  store.addIngress(target, { kind: 'websocket-message', handler });
});

/** Registers a method as a gateway's close handler. */
export const OnClose: SetuMethodDecorator = methodDecorator((store, target, handler) => {
  store.addIngress(target, { kind: 'websocket-close', handler });
});

/**
 * Registers a command handler for a command type.
 *
 * @param type - Command type name
 * @returns A standard method decorator
 */
export function CommandHandler(type: string): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'command', handler, type });
  });
}

/**
 * Registers a query handler for a query type.
 *
 * @param type - Query type name
 * @returns A standard method decorator
 */
export function QueryHandler(type: string): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'query', handler, type });
  });
}

/**
 * Attaches non-HTTP ingress behaviours to one handler.
 *
 * This decorator is valid for queue, scheduler, `@Subscribe`/`@SubscribeBatch`,
 * and gateway handlers. Event, command, query, `@Respond`, and `@Subscription`
 * handlers using it are refused at application startup.
 *
 * Each entry is an {@linkcode IIngressBehavior}, or a
 * {@linkcode RegistryFactory} producing one — for example
 * `idempotentIngress({ topics })` from `@setu-ts/idempotency-plugin`, whose
 * behaviour needs a resolved capability. A factory is resolved ONCE at
 * registration, against the service registry; a factory that throws refuses
 * `start()` naming the class and method, with the original error as `cause`.
 *
 * @param behaviors - Behaviours (or behaviour factories) to run around the
 *   decorated handler
 * @returns A standard method decorator
 * @throws {TypeError} When a declared entry is neither a function nor an
 *   object with a `handle` method. The refusal happens when
 *   `@UseIngressBehaviors(...)` is called. A factory's result without a
 *   `handle` method is refused during `start()`.
 */
export function UseIngressBehaviors(
  ...behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[]
): SetuMethodDecorator {
  behaviors.forEach((behavior, index) => checkIngressBehaviorEntry(behavior, index));
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'ingress-behaviors', handler, behaviors });
  });
}

/**
 * Attaches CQRS pipeline behaviours to one command or query handler.
 *
 * Queue, scheduler, event, messaging, and gateway handlers using this decorator
 * are refused at application startup.
 *
 * @param behaviors - Behaviours to run around the decorated handler
 * @returns A standard method decorator
 * @throws {TypeError} When a declared entry has no `handle` method. The
 *   refusal happens when `@UsePipelineBehaviors(...)` is called.
 */
export function UsePipelineBehaviors(
  ...behaviors: readonly IPipelineBehavior[]
): SetuMethodDecorator {
  behaviors.forEach((behavior, index) => checkPipelineBehaviorEntry(behavior, index));
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'pipeline-behaviors', handler, behaviors });
  });
}
