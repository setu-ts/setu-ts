/** Registers non-HTTP ingress metadata through public capability contracts. */
import type {
  Constructor,
  ICommandBus,
  IEventBus,
  IJob,
  IMessageBroker,
  IPluginContext,
  IQueryBus,
  IQueue,
  IScheduler,
  IWebSocketService,
  IngressContext,
  JobProgress,
  ProcessOptions,
  WebSocketHandlers,
} from '@setu-ts/common';
import { CAPABILITIES, composeBehaviorChain } from '@setu-ts/common';

import { className } from '../internal.ts';
import type { IngressMetadata } from '../metadata/metadata-store.ts';
import { metadataStore } from '../metadata/metadata-store.ts';
import { carrierOwner } from '../metadata/pending.ts';

type Method = (...args: unknown[]) => unknown | Promise<unknown>;

/** Resolves a bound decorated method, refusing a stale metadata entry clearly. */
function methodOf(instance: unknown, target: Constructor, name: string): Method {
  const value = (instance as Record<string, unknown>)[name];
  if (typeof value !== 'function') {
    throw new Error(`${className(target)}.${name} is decorated as ingress but is not a method.`);
  }
  return (...args: unknown[]): unknown | Promise<unknown> => value.apply(instance, args);
}

/** Throws a startup diagnostic when a decorated ingress has no provider. */
function requireCapability<T extends object>(
  ctx: IPluginContext,
  token: string,
  plugin: string,
  target: Constructor,
  handler: string,
): T {
  if (ctx.services.has(token)) {
    return ctx.services.get<T>(token);
  }
  if (ctx.container?.has(token) === true) {
    return ctx.container.resolve<T>(token);
  }
  throw new Error(
    `${className(target)}.${handler} is decorated for non-HTTP ingress, but ${plugin} ` +
      `is not registered to provide ${token}. Register ${plugin} (or another provider of ${token}).`,
  );
}

function isPrimaryIngressEntry(
  entry: IngressMetadata,
): entry is Exclude<
  IngressMetadata,
  { readonly kind: 'gateway' | 'ingress-behaviors' | 'pipeline-behaviors' | 'job-event' }
> {
  return 'handler' in entry && !entry.kind.endsWith('behaviors') && entry.kind !== 'job-event';
}

/**
 * The ingress a method's behaviours wrap. A behaviour entry and a job-event
 * observer are never the primary, whatever order the decorators ran in.
 */
function primaryFor(
  entries: readonly IngressMetadata[],
  handler: string,
): IngressMetadata | undefined {
  return entries.find((entry) => isPrimaryIngressEntry(entry) && entry.handler === handler);
}

/** Refuses one method being registered into incompatible ingress lifecycles. */
function refuseMultiplePrimaryIngresses(
  target: Constructor,
  entries: readonly IngressMetadata[],
): void {
  const primaries = new Map<string, IngressMetadata>();
  for (const entry of entries) {
    if (!isPrimaryIngressEntry(entry)) continue;
    const existing = primaries.get(entry.handler);
    if (existing !== undefined) {
      throw new Error(
        `${className(target)}.${entry.handler} has multiple primary ingress decorators ` +
          `(${existing.kind} and ${entry.kind}). Declare one ingress kind per method.`,
      );
    }
    primaries.set(entry.handler, entry);
  }
}

function isIngressBehaviorEntry(
  entry: IngressMetadata,
): entry is Extract<IngressMetadata, { readonly kind: 'ingress-behaviors' }> {
  return entry.kind === 'ingress-behaviors';
}

function isPipelineBehaviorEntry(
  entry: IngressMetadata,
): entry is Extract<IngressMetadata, { readonly kind: 'pipeline-behaviors' }> {
  return entry.kind === 'pipeline-behaviors';
}

function isWebsocketEntry(
  entry: IngressMetadata,
): entry is Extract<
  IngressMetadata,
  { readonly kind: 'websocket-open' | 'websocket-message' | 'websocket-close' }
> {
  return (
    entry.kind === 'websocket-open' ||
    entry.kind === 'websocket-message' ||
    entry.kind === 'websocket-close'
  );
}

function ingressBehaviors(
  entries: readonly IngressMetadata[],
  target: Constructor,
  handler: string,
): readonly import('@setu-ts/common').IIngressBehavior[] {
  const behaviors = entries
    .filter(isIngressBehaviorEntry)
    .filter((entry) => entry.handler === handler)
    .flatMap((entry) => entry.behaviors);
  if (behaviors.length === 0) return [];
  const primary = primaryFor(entries, handler);
  if (
    primary === undefined ||
    ![
      'queue',
      'scheduler-cron',
      'scheduler-every',
      'scheduler-delay',
      'messaging',
      'websocket-open',
      'websocket-message',
      'websocket-close',
    ].includes(primary.kind)
  ) {
    throw new Error(
      `${className(target)}.${handler} uses @UseIngressBehaviors, but its decorated ingress ` +
        'does not support IIngressBehavior. Use @UsePipelineBehaviors only on CQRS handlers.',
    );
  }
  return behaviors;
}

function pipelineBehaviors(
  entries: readonly IngressMetadata[],
  target: Constructor,
  handler: string,
): readonly import('@setu-ts/common').IPipelineBehavior[] {
  const behaviors = entries
    .filter(isPipelineBehaviorEntry)
    .filter((entry) => entry.handler === handler)
    .flatMap((entry) => entry.behaviors);
  if (behaviors.length === 0) return [];
  const primary = primaryFor(entries, handler);
  if (primary?.kind !== 'command' && primary?.kind !== 'query') {
    throw new Error(
      `${className(
        target,
      )}.${handler} uses @UsePipelineBehaviors, but it is not a command or query handler. ` +
        'Use @UseIngressBehaviors on supported non-CQRS ingress handlers.',
    );
  }
  return behaviors;
}

/**
 * Refuses a gateway that declares more than one handler for the same event.
 *
 * A WebSocket route binds exactly one open, message and close handler, so a
 * second declaration of the same kind was silently discarded in favour of the
 * last one. Fail at registration instead, naming the class, the count and
 * every handler in declaration order.
 *
 * @param target - The gateway class
 * @param entries - The class's ingress metadata
 */
function refuseMultipleGatewayHandlers(
  target: Constructor,
  entries: readonly IngressMetadata[],
): void {
  const kinds: ReadonlyArray<{
    readonly kind: 'websocket-open' | 'websocket-message' | 'websocket-close';
    readonly decorator: string;
  }> = [
    { kind: 'websocket-open', decorator: '@OnOpen' },
    { kind: 'websocket-message', decorator: '@OnMessage' },
    { kind: 'websocket-close', decorator: '@OnClose' },
  ];
  for (const { kind, decorator } of kinds) {
    const handlers = entries
      .filter(isWebsocketEntry)
      .filter((entry) => entry.kind === kind)
      .map((entry) => entry.handler);
    if (handlers.length > 1) {
      throw new Error(
        `${className(target)} declares ${handlers.length} ${decorator} handlers ` +
          `(${handlers.join(', ')}); a gateway takes one handler per event. ` +
          'Dispatch inside one handler instead.',
      );
    }
  }
}

/** Refuses HTTP guards whose request context cannot exist on non-HTTP ingress. */
function refuseHttpGuards(target: Constructor, entries: readonly IngressMetadata[]): void {
  // The class-level record of the class whose ingress records `target` reads:
  // an undecorated subclass inherits its base's `@Gateway` and handlers, so it
  // must inherit the base's class-level declarations into these refusals too
  // — otherwise listing the subclass opens the upgrade the base's `@Roles`
  // refusal exists to keep closed.
  const owner = carrierOwner(target);
  const classRecord = metadataStore.getController(owner);
  // An inherited declaration names the class that declares it.
  const label =
    owner === target ? className(target) : `${className(target)} (declared on ${className(owner)})`;
  if (entries.some((entry) => entry.kind === 'gateway')) {
    // Only the declarations a WebSocket handshake would have to honour: the
    // WebSocket handler methods, and the class itself. On a class that also
    // serves HTTP routes, class-level authorization applies to those routes, so
    // it is accepted there only when the gateway declares its own handshake
    // guards; otherwise the upgrade would be open while the routes are not.
    const methods = metadataStore.getMethods(target);
    const gateway = entries.find((entry) => entry.kind === 'gateway');
    const guarded = gateway?.kind === 'gateway' && (gateway.options?.guards?.length ?? 0) > 0;
    const declarations = [
      ...(metadataStore.getRoutesFor(target).length === 0 || !guarded ? [classRecord] : []),
      ...entries.filter(isWebsocketEntry).map((entry) => methods.get(entry.handler)),
    ];
    for (const declaration of declarations) {
      if (
        declaration !== undefined &&
        (declaration.roles !== undefined ||
          declaration.permissions !== undefined ||
          ('isPublic' in declaration && declaration.isPublic === true) ||
          ('policies' in declaration && declaration.policies !== undefined) ||
          ('scopedRoles' in declaration && declaration.scopedRoles !== undefined) ||
          ('scopedPermissions' in declaration && declaration.scopedPermissions !== undefined))
      ) {
        throw new Error(
          `${label} uses @Roles, @Permissions, @Public, @RequirePolicy, @ScopedRoles or ` +
            '@ScopedPermissions on a gateway. ' +
            'Use @Gateway(path, { guards }) for handshake authorization.',
        );
      }
    }
  }
  if ((classRecord?.guards.length ?? 0) > 0) {
    throw new Error(
      `${label} uses @UseGuards with non-HTTP ingress. ` +
        'Use @UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead.',
    );
  }
  const methods = metadataStore.getMethods(target);
  for (const entry of entries) {
    if (!('handler' in entry)) continue;
    const method = methods.get(entry.handler);
    if (method !== undefined && method.guards.length > 0) {
      throw new Error(
        `${className(target)}.${entry.handler} uses @UseGuards with non-HTTP ingress. ` +
          'Use @UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead.',
      );
    }
  }
}

/**
 * The `ProcessOptions` callback each `@OnJobEvent` event maps onto: one
 * implementation behind the decorator and the option (plan M149 D3).
 */
const JOB_EVENT_OPTION: Readonly<
  Record<'completed' | 'failed' | 'progress', keyof ProcessOptions>
> = {
  completed: 'onCompleted',
  failed: 'onFailed',
  progress: 'onProgress',
};

interface JobEventBinding {
  readonly event: 'completed' | 'failed' | 'progress';
  readonly handler: string;
}

function isJobEventEntry(
  entry: IngressMetadata,
): entry is Extract<IngressMetadata, { readonly kind: 'job-event' }> {
  return entry.kind === 'job-event';
}

/**
 * Resolves the class's `@OnJobEvent` methods into per-job-name event
 * bindings, refusing everything the plan refuses at startup, with the class
 * and method named: class-level use, a class without `@Processor`, a handler
 * for a name no processor registers, an ambiguous unnamed handler, and two
 * handlers for one event and name.
 *
 * @param target - The decorated class
 * @param entries - The class's ingress metadata
 * @returns The bindings by `event` and job name
 */
function resolveJobEventBindings(
  target: Constructor,
  entries: readonly IngressMetadata[],
): Map<string, JobEventBinding> {
  const bindings = new Map<string, JobEventBinding>();
  const jobEvents = entries.filter(isJobEventEntry);
  if (jobEvents.length === 0) return bindings;
  const processors = entries
    .filter(isPrimaryIngressEntry)
    .filter((entry) => entry.kind === 'queue');
  const names = [...new Set(processors.map((entry) => entry.name))];
  for (const entry of jobEvents) {
    if (!entry.method) {
      throw new Error(
        `${className(target)}.${entry.handler} uses @OnJobEvent at class level. Put it on a ` +
          'method of the class; the method observes one event of one job.',
      );
    }
    if (processors.length === 0) {
      throw new Error(
        `${className(target)}.${entry.handler} is decorated with @OnJobEvent, but the class ` +
          'has no @Processor method. Declare it on a class that registers a queue processor.',
      );
    }
    const name = entry.jobName ?? (names.length === 1 ? names[0] : undefined);
    if (name === undefined) {
      throw new Error(
        `${className(target)}.${entry.handler} declares @OnJobEvent('${entry.event}') without a ` +
          `job name, but the class registers ${names.length} processors (${names.join(', ')}). ` +
          'Pass the job name.',
      );
    }
    if (!names.includes(name)) {
      throw new Error(
        `${className(target)}.${entry.handler} declares @OnJobEvent('${entry.event}') for ` +
          `${JSON.stringify(name)}, which no @Processor in the class registers. Registered: ` +
          `${names.join(', ')}.`,
      );
    }
    const key = `${entry.event}\u0000${name}`;
    const existing = bindings.get(key);
    if (existing !== undefined) {
      throw new Error(
        `${className(target)} declares two @OnJobEvent('${entry.event}') handlers for ` +
          `${JSON.stringify(name)} (${existing.handler}, ${entry.handler}). Declare one ` +
          'handler per event and job name.',
      );
    }
    bindings.set(key, { event: entry.event, handler: entry.handler });
  }
  return bindings;
}

/**
 * Builds the `ProcessOptions` one `@Processor` registration receives: the
 * declared options with the class's `@OnJobEvent` methods for that job name
 * mapped onto the matching callbacks. An event whose explicit option already
 * exists refuses, naming the class and both methods.
 *
 * @param target - The decorated class
 * @param instance - The class instance the handlers bind to
 * @param entry - The `@Processor` metadata being registered
 * @param bindings - The class's resolved job-event bindings
 * @returns The options to pass to `queue.process`
 */
function queueOptionsWithJobEvents(
  target: Constructor,
  instance: unknown,
  entry: Extract<IngressMetadata, { readonly kind: 'queue' }>,
  bindings: ReadonlyMap<string, JobEventBinding>,
): ProcessOptions {
  const declared = entry.options ?? {};
  const callbacks: {
    onCompleted?: (job: IJob, result: unknown) => void | Promise<void>;
    onFailed?: (job: IJob, error: unknown) => void | Promise<void>;
    onProgress?: (job: IJob, progress: JobProgress) => void | Promise<void>;
  } = {};
  for (const event of ['completed', 'failed', 'progress'] as const) {
    const binding = bindings.get(`${event}\u0000${entry.name}`);
    if (binding === undefined) continue;
    const option = JOB_EVENT_OPTION[event];
    if (declared[option] !== undefined) {
      throw new Error(
        `${className(target)}.${entry.handler} passes ${String(option)} in its @Processor ` +
          `options and ${className(target)}.${binding.handler} declares @OnJobEvent('${event}') ` +
          `for ${JSON.stringify(entry.name)}. Use one of the two.`,
      );
    }
    const bound = methodOf(instance, target, binding.handler);
    if (event === 'completed') {
      callbacks.onCompleted = async (job, result) => {
        await bound(job, result);
      };
    } else if (event === 'failed') {
      callbacks.onFailed = async (job, error) => {
        await bound(job, error);
      };
    } else {
      callbacks.onProgress = async (job, progress) => {
        await bound(job, progress);
      };
    }
  }
  return {
    ...declared,
    ...(callbacks.onCompleted === undefined ? {} : { onCompleted: callbacks.onCompleted }),
    ...(callbacks.onFailed === undefined ? {} : { onFailed: callbacks.onFailed }),
    ...(callbacks.onProgress === undefined ? {} : { onProgress: callbacks.onProgress }),
  };
}

/**
 * Registers the non-HTTP declarations of one explicit class list.
 *
 * This is intentionally a push pass: no ingress plugin reads decorator metadata,
 * and every call uses the public service interface registered under its capability.
 */
export async function registerIngresses(
  ctx: IPluginContext,
  targets: readonly Constructor[],
  instantiate: (target: Constructor) => unknown,
): Promise<void> {
  for (const target of targets) {
    const entries = metadataStore.getIngress(target);
    if (entries.length === 0) continue;

    refuseMultiplePrimaryIngresses(target, entries);
    refuseHttpGuards(target, entries);
    if (entries.some((entry) => entry.kind === 'gateway')) {
      refuseMultipleGatewayHandlers(target, entries);
    }
    const instance = instantiate(target);
    for (const entry of entries) {
      if (entry.kind === 'ingress-behaviors') ingressBehaviors(entries, target, entry.handler);
      if (entry.kind === 'pipeline-behaviors') pipelineBehaviors(entries, target, entry.handler);
    }
    const jobEventBindings = resolveJobEventBindings(target, entries);

    for (const entry of entries) {
      if (
        entry.kind === 'ingress-behaviors' ||
        entry.kind === 'pipeline-behaviors' ||
        entry.kind === 'gateway' ||
        entry.kind === 'job-event' ||
        entry.kind.startsWith('websocket-')
      )
        continue;
      const method = methodOf(instance, target, entry.handler);
      switch (entry.kind) {
        case 'queue': {
          const queue = requireCapability<IQueue>(
            ctx,
            CAPABILITIES.QUEUE,
            'QueuePlugin',
            target,
            entry.handler,
          );
          const behaviors = ingressBehaviors(entries, target, entry.handler);
          const options = queueOptionsWithJobEvents(target, instance, entry, jobEventBindings);
          queue.process(
            entry.name,
            async (job) => {
              // The terminal's resolved value is kept OUTSIDE the chain (plan
              // M149 R1): a behaviour that returns without calling `next`
              // short-circuits, and its own return value must never be read
              // as the processor's result.
              let result: unknown;
              return await composeBehaviorChain<IngressContext<IJob>, unknown>(
                {
                  kind: 'queue',
                  name: entry.name,
                  payload: job,
                  attempt: job.attempts,
                  ...(job.headers !== undefined ? { headers: job.headers } : {}),
                },
                behaviors,
                async () => {
                  result = await method(job);
                  return result;
                },
              ).then(() => result);
            },
            options,
          );
          break;
        }
        case 'scheduler-cron': {
          const scheduler = requireCapability<IScheduler>(
            ctx,
            CAPABILITIES.SCHEDULER,
            'SchedulerPlugin',
            target,
            entry.handler,
          );
          const behaviors = ingressBehaviors(entries, target, entry.handler);
          await scheduler.cron(
            entry.handler,
            entry.expression,
            async (job) => {
              await composeBehaviorChain(
                { kind: 'scheduler', name: entry.handler, payload: job, attempt: job.attempts },
                behaviors,
                async () => await method(job),
              );
            },
            entry.options,
          );
          break;
        }
        case 'scheduler-every': {
          const scheduler = requireCapability<IScheduler>(
            ctx,
            CAPABILITIES.SCHEDULER,
            'SchedulerPlugin',
            target,
            entry.handler,
          );
          const behaviors = ingressBehaviors(entries, target, entry.handler);
          await scheduler.every(
            entry.handler,
            entry.intervalMs,
            async (job) => {
              await composeBehaviorChain(
                { kind: 'scheduler', name: entry.handler, payload: job, attempt: job.attempts },
                behaviors,
                async () => await method(job),
              );
            },
            entry.options,
          );
          break;
        }
        case 'scheduler-delay': {
          const scheduler = requireCapability<IScheduler>(
            ctx,
            CAPABILITIES.SCHEDULER,
            'SchedulerPlugin',
            target,
            entry.handler,
          );
          const behaviors = ingressBehaviors(entries, target, entry.handler);
          await scheduler.delay(
            entry.handler,
            entry.delayMs,
            async (job) => {
              await composeBehaviorChain(
                { kind: 'scheduler', name: entry.handler, payload: job, attempt: job.attempts },
                behaviors,
                async () => await method(job),
              );
            },
            entry.options,
          );
          break;
        }
        case 'event': {
          const events = requireCapability<IEventBus>(
            ctx,
            CAPABILITIES.EVENTS,
            'EventsPlugin',
            target,
            entry.handler,
          );
          events.subscribe(entry.type, async (event) => {
            await method(event);
          });
          break;
        }
        case 'messaging': {
          const broker = requireCapability<IMessageBroker>(
            ctx,
            CAPABILITIES.MESSAGING,
            'MessagingPlugin',
            target,
            entry.handler,
          );
          const behaviors = ingressBehaviors(entries, target, entry.handler);
          // Keep the subscription the broker returns: `@Subscribe(topic, { fanOut: true })`
          // asks for fan-out, and a broker that does not confirm it (its
          // `ISubscription.fanOut` is not `true`) is warned about once — one
          // decorated method is one `broker.subscribe` call at registration.
          // Support is read only from the committed `ISubscription.fanOut`
          // marker; nothing reads the broker's type. No refusal, matching the
          // declarative path's rule and wording.
          const subscription = await broker.subscribe(
            entry.topic,
            async (message, metadata) => {
              await composeBehaviorChain(
                {
                  kind: 'messaging',
                  name: entry.topic,
                  payload: message,
                  ...(metadata.headers !== undefined ? { headers: metadata.headers } : {}),
                },
                behaviors,
                async () => await method(message, metadata),
              );
            },
            entry.options,
          );
          if (entry.options?.fanOut === true && subscription.fanOut !== true) {
            try {
              ctx.logger?.warn('@Subscribe fanOut subscription was not confirmed by the broker', {
                topic: entry.topic,
                handler: `${className(target)}.${entry.handler}`,
              });
            } catch {
              /* Diagnostics cannot change subscription startup. */
            }
          }
          break;
        }
        case 'command': {
          const bus = requireCapability<ICommandBus>(
            ctx,
            CAPABILITIES.COMMAND_BUS,
            'CqrsPlugin',
            target,
            entry.handler,
          );
          const behaviors = pipelineBehaviors(entries, target, entry.handler);
          bus.register(entry.type, {
            handle: async (command) =>
              await composeBehaviorChain(command, behaviors, async () => await method(command)),
          });
          break;
        }
        case 'query': {
          const bus = requireCapability<IQueryBus>(
            ctx,
            CAPABILITIES.QUERY_BUS,
            'CqrsPlugin',
            target,
            entry.handler,
          );
          const behaviors = pipelineBehaviors(entries, target, entry.handler);
          bus.register(entry.type, {
            handle: async (query) =>
              await composeBehaviorChain(query, behaviors, async () => await method(query)),
          });
          break;
        }
      }
    }

    const gateway = entries.find((entry) => entry.kind === 'gateway');
    const websocketEntries = entries.filter(isWebsocketEntry);
    if (websocketEntries.length > 0 && gateway === undefined) {
      throw new Error(
        `${className(target)} has WebSocket handlers but no @Gateway(path) declaration.`,
      );
    }
    if (gateway !== undefined) {
      const websocket = requireCapability<IWebSocketService>(
        ctx,
        CAPABILITIES.WEBSOCKET,
        'WebSocketPlugin',
        target,
        'gateway',
      );
      const handlers: WebSocketHandlers = {};
      for (const entry of websocketEntries) {
        const method = methodOf(instance, target, entry.handler);
        const behaviors = ingressBehaviors(entries, target, entry.handler);
        if (entry.kind === 'websocket-open') {
          handlers.onOpen = async (connection, context) => {
            await composeBehaviorChain(
              { kind: 'websocket', name: gateway.path, payload: context },
              behaviors,
              async () => await method(connection, context),
            );
          };
        }
        if (entry.kind === 'websocket-message') {
          handlers.onMessage = async (connection, data) => {
            await composeBehaviorChain(
              { kind: 'websocket', name: gateway.path, payload: data },
              behaviors,
              async () => await method(connection, data),
            );
          };
        }
        if (entry.kind === 'websocket-close') {
          handlers.onClose = async (connection, event) => {
            await composeBehaviorChain(
              { kind: 'websocket', name: gateway.path, payload: event },
              behaviors,
              async () => await method(connection, event),
            );
          };
        }
      }
      websocket.route(gateway.path, handlers, gateway.options);
    }
  }
}
