/**
 * EventsPlugin — registers an `IEventBus` under `CAPABILITIES.EVENTS`.
 *
 * @module
 */
import type {
  IEventBus,
  IEventDiagnosticsSource,
  ILogger,
  IPlugin,
  IPluginContext,
  RegistryFactory,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  describeValueKind,
  createRedactionService,
  PLUGIN_PRIORITY,
  resolveRegistryEntry,
  optionChecks,
  serializeError,
  guardLogger,
} from '@setu-ts/common';
import type { EventsPluginOptions } from '../interfaces/index.ts';
import { InMemoryEventBus, readEventDispatch } from '../bus/in-memory-event-bus.ts';
import { attachEventObserver } from '../bus/in-memory-event-bus.ts';
import {
  compileEventsDiagnosticsPolicy,
  createDisabledEventSource,
  EventObservationCollector,
} from '../diagnostics/event-observations.ts';
import { checkEventHandler, subscribeHandler } from '../handlers/event-handler.ts';
import type { IEventHandler } from '../handlers/event-handler.ts';
import type { EventDispatchOptions } from '../interfaces/index.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'events-plugin';

const checks = optionChecks(PLUGIN_NAME);

/** Masks URL userinfo in a record written to the runtime's last-resort sink. */
const URL_USERINFO_MASK = createRedactionService({ fields: {} });

/**
 * Creates the EventsPlugin.
 *
 * Registers an `IEventBus` under `CAPABILITIES.EVENTS`. Single instance only
 * (no `name` option — adding one would be a dead option per CLAUDE.md).
 *
 * @example
 * ```typescript
 * import { EventsPlugin } from '@setu-ts/events-plugin';
 *
 * app.register(EventsPlugin({
 *   async: true,
 *   handlers: [
 *     { type: 'user-created', handler: new UserCreatedEventHandler() },
 *     { type: 'order-placed', handler: createOrderPlacedEventHandler },
 *   ],
 * }));
 * ```
 *
 * `handlers` accepts an instance or a `RegistryFactory`
 * (`(services: IServiceRegistry) => IEventHandler`). A factory is resolved at `onInit`
 * — the first phase at which the registry holds every capability — and subscribes
 * through the same `subscribeHandler` the instance arm uses. Instance handlers keep
 * their `register()` timing.
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @since 0.1.0
 */
export function EventsPlugin(options?: EventsPluginOptions): IPlugin {
  const opts = checks.object('options', options);
  const dispatch = readEventDispatch(opts);
  const supplied = opts?.handlers;
  if (supplied !== undefined && !Array.isArray(supplied)) {
    throw new TypeError(
      `events-plugin: 'handlers' must be a list of registrations; received ` +
        `${describeValueKind(supplied)}. For one registration, use [value].`,
    );
  }
  const handlers = Array.from(supplied ?? [], (value, index) => {
    const name = `handlers[${index}]`;
    const entry = checks.required.object(name, value);
    const type = checks.required.text(`${name}.type`, entry.type);
    const handler = entry.handler;
    return {
      type,
      handler:
        typeof handler === 'function'
          ? checks.required.func(`${name}.handler`, handler).bind(entry)
          : checkEventHandler(`${name}.handler`, handler),
    };
  });

  // M98j: the observation policy is validated ONCE, here at plugin
  // construction, so an invalid option refuses before any application
  // exists. `null` when `diagnostics` is absent — the inert, disabled source
  // is registered instead, and dispatch stays byte-identical.
  const diagnostics = opts?.diagnostics;
  const diagnosticsPolicy =
    diagnostics === undefined ? null : compileEventsDiagnosticsPolicy(diagnostics);

  // Split the two arms once, at plugin construction. Instances keep their
  // `register()` timing (byte-identical to the pre-factory behaviour);
  // factories are resolved at `onInit`, the first phase at which the registry
  // holds every capability — this plugin shares the NORMAL priority band with
  // the capabilities a factory may consume, where order is registration order.
  //
  // Each factory carries the index it holds in the DECLARED array, not its
  // position among the factories: filtering first made the error label name a
  // different — working — entry whenever the two arms were mixed. The entry's
  // `type` travels with it, since it identifies the failing registration
  // unambiguously where an index only locates it.
  const instances = handlers.filter(
    (entry): entry is { readonly type: string; readonly handler: IEventHandler<unknown> } =>
      typeof entry.handler !== 'function',
  );
  const factories = handlers
    .map((entry, index) => ({ entry, index }))
    .filter(
      (
        slot,
      ): slot is {
        entry: {
          readonly type: string;
          readonly handler: RegistryFactory<IEventHandler<unknown>>;
        };
        index: number;
      } => typeof slot.entry.handler === 'function',
    );

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger'],
    provides: [CAPABILITIES.EVENTS],
    priority: PLUGIN_PRIORITY.NORMAL,

    // eslint-disable-next-line require-await
    async register(ctx: IPluginContext): Promise<void> {
      // Resolve optional logger.
      const logger = ctx.services.has(CAPABILITIES.LOGGER)
        ? guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER))
        : undefined;
      // Without a logger the line goes to `runtime.reportError`, as the kernel
      // reports a failing route, with URL userinfo masked.
      const report =
        (level: 'error' | 'warn') =>
        (msg: string, metadata?: Record<string, unknown>): void => {
          if (logger !== undefined) return logger[level](msg, metadata);
          ctx.runtime.reportError?.(URL_USERINFO_MASK.redactRecord({ level, msg, ...metadata }));
        };
      const output = { error: report('error'), warn: report('warn') };

      // Build default error handler if not provided.
      const defaultErrorHandler: (
        error: unknown,
        event: import('@setu-ts/common').IDomainEvent,
      ) => void = (error, event) => {
        // Serialize the raw `Error` (X2-5): a raw `Error` in log metadata
        // renders as `{}` under `JSON.stringify`. Serialized explicitly so the
        // line stays correct under a third-party `ILogger` that does not
        // normalize metadata.
        output.error('Event handler failed', {
          error: serializeError(error),
          eventType: event.type,
        });
      };

      // Use custom errorHandler if provided, otherwise use default.
      const errorHandler = dispatch.errorHandler ?? defaultErrorHandler;

      // Build dispatch options.
      const dispatchOptions: EventDispatchOptions = {
        async: dispatch.async,
        errorHandler,
      };

      // Create the bus.
      const bus = new InMemoryEventBus(dispatchOptions, output);

      // M98j: attach the collector ONLY when observation was opted in, with
      // the runtime's monotonic clock. Attachment goes through the internal
      // WeakMap helper — an application-constructed bus is never observed.
      const collector =
        diagnosticsPolicy === null
          ? null
          : new EventObservationCollector(diagnosticsPolicy, ctx.runtime);
      attachEventObserver(bus, collector);

      // Register the bus under CAPABILITIES.EVENTS.
      ctx.services.register<IEventBus>(CAPABILITIES.EVENTS, bus);

      // M98j: EVERY instance contributes one event-diagnostics source as a
      // MULTI provider — never claimed in `provides`, so the shared token
      // cannot collide with the application capability and two instances
      // cannot collide with each other. An unconfigured instance contributes
      // the inert `disabled` source, which observes nothing.
      const source: IEventDiagnosticsSource = collector ?? createDisabledEventSource();
      ctx.services.register<IEventDiagnosticsSource>(CAPABILITIES.EVENTS_DIAGNOSTICS, source, {
        multi: true,
      });

      // Subscribe the declaratively-supplied handler INSTANCES, through the
      // SAME `subscribeHandler` a caller would use by hand — so the option and
      // the manual route cannot diverge. The `Unsubscribe` is dropped
      // deliberately: `onClose` clears the bus and no caller could hold the
      // handle.
      for (const entry of instances) {
        subscribeHandler(bus, entry.type, entry.handler);
      }

      // At onInit: resolve the handler factories and subscribe each result
      // through the SAME `subscribeHandler` the instance arm uses, so the two
      // arms cannot drift. A factory that throws rejects start(), naming the
      // option and the entry.
      ctx.lifecycle.onInit(() => {
        for (const { entry, index } of factories) {
          const handler = resolveRegistryEntry(
            entry.handler,
            ctx.services,
            `EventsPlugin({ handlers })[${index}] (type "${entry.type}")`,
          );
          subscribeHandler(bus, entry.type, handler);
        }
      });

      // Register health indicator.
      // eslint-disable-next-line require-await
      ctx.health.register('events', async () => ({
        status: 'up' as const,
        data: { handlers: bus.subscriptionCount },
      }));

      // With `async: true` nobody awaits the handlers, so a stop waits for them
      // here, after the running requests and before any plugin closes. The
      // kernel ends the wait at `StartOptions.hookTimeoutMs`. Another plugin may
      // finish its work, and publish, after this hook; those events are waited
      // for again before the first close hook, unless the time already ran out.
      ctx.lifecycle.onShutdown(async () => {
        let idle = false;
        ctx.lifecycle.onClose(() => (idle ? bus.whenIdle() : undefined));
        await bus.whenIdle();
        idle = true;
      });

      // Register close hook. The collector closes FIRST — a late
      // observation is discarded, then state is cleared — exactly the plan's
      // "close detaches first, then clears" order. Detaching the observer
      // makes the bus's hot path a single failing WeakMap probe again.
      // eslint-disable-next-line require-await
      ctx.lifecycle.onClose(async () => {
        attachEventObserver(bus, null);
        collector?.close();
        bus.clear();
        if (bus.pendingCount > 0) {
          output.warn('Event handling was unfinished when the application closed', {
            unfinished: bus.pendingCount,
          });
        }
      });
    },
  };
}
