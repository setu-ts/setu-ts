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
  CronScheduleOptions,
  IIngressBehavior,
  IPipelineBehavior,
  ProcessOptions,
  ScheduleOptions,
  SubscribeOptions,
  WebSocketRouteOptions,
} from '@setu-ts/common';

import { classDecorator, methodDecorator } from '../metadata/context-bridge.ts';
import type { SetuClassDecorator, SetuMethodDecorator } from '../metadata/context-bridge.ts';
import { defer } from '../metadata/pending.ts';
import { requireDecoratorMetadata } from '../metadata/symbol-metadata.ts';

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
 * @since 0.14.0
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
 * @since 0.14.0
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
 * @since 0.14.0
 */
export function Delay(delayMs: number, options?: ScheduleOptions): SetuMethodDecorator {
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
 * @since 0.14.0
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
 * This decorator is valid for queue, scheduler, messaging, and gateway handlers.
 * Event, command, and query handlers using it are refused at application startup.
 *
 * @param behaviors - Behaviours to run around the decorated handler
 * @returns A standard method decorator
 */
export function UseIngressBehaviors(
  ...behaviors: readonly IIngressBehavior[]
): SetuMethodDecorator {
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
 */
export function UsePipelineBehaviors(
  ...behaviors: readonly IPipelineBehavior[]
): SetuMethodDecorator {
  return methodDecorator((store, target, handler) => {
    store.addIngress(target, { kind: 'pipeline-behaviors', handler, behaviors });
  });
}
