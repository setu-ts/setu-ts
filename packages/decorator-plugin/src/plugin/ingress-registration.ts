/** Registers non-HTTP ingress metadata through public capability contracts. */
import type {
  Constructor,
  ICommandBus,
  IEventBus,
  IGrpcService,
  IIngressBehavior,
  IJob,
  IMessageBroker,
  IPluginContext,
  IQueryBus,
  IQueue,
  IScheduler,
  ISubscription,
  IWebSocketService,
  GrpcServiceDefinition,
  IngressContext,
  IServiceRegistry,
  JobProgress,
  MessageHandler,
  ProcessOptions,
  RegistryFactory,
  SubscribeOptions,
  WebSocketEventHandler,
  WebSocketHandlers,
} from '@setu-ts/common';
import {
  BatchConsumptionUnsupportedError,
  CAPABILITIES,
  causeMessage,
  composeBehaviorChain,
  NO_ACKNOWLEDGEMENT,
  optionChecks,
  parseBatchSubscribeOptions,
  resolveRegistryEntry,
} from '@setu-ts/common';

import { className, memberLabel } from '../internal.ts';
import { CLASS_POSITION_KEY } from '../metadata/context-bridge.ts';
import type {
  ControllerMetadata,
  IngressMetadata,
  MethodMeta,
} from '../metadata/metadata-store.ts';
import { metadataStore } from '../metadata/metadata-store.ts';
import { carrierOwner } from '../metadata/pending.ts';

/** The checks for this package's own options. */
const checks = optionChecks('decorator-plugin');

type Method = (...args: unknown[]) => unknown | Promise<unknown>;

/** Resolves a bound decorated method, refusing a stale metadata entry clearly. */
function methodOf(instance: unknown, target: Constructor, name: string): Method {
  const value = (instance as Record<string, unknown>)[name];
  if (typeof value !== 'function') {
    // The class-position record (`CLASS_POSITION_KEY`) names no member, and
    // its NUL byte must never reach a message: name the class and the
    // position instead of the reserved key.
    const named =
      name === CLASS_POSITION_KEY
        ? `${className(target)} (class position)`
        : `${memberLabel(target, name)}`;
    throw new Error(`${named} is decorated as ingress but is not a method.`);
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
    `${memberLabel(target, handler)} is decorated for non-HTTP ingress, but ${plugin} ` +
      `is not registered to provide ${token}. Register ${plugin} (or another provider of ${token}).`,
  );
}

function isPrimaryIngressEntry(
  entry: IngressMetadata,
): entry is Exclude<
  IngressMetadata,
  | { readonly kind: 'gateway' | 'ingress-behaviors' | 'pipeline-behaviors' | 'job-event' }
  | { readonly kind: 'grpc-service' }
> {
  // `'handler' in entry` already excludes `grpc-service`, which carries none.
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
      // A named-event gateway handler is the ONE primary a method may carry
      // several of: `@OnMessage('a') @OnMessage('b')` registers the same method
      // for two events. Every other pairing still refuses, so a method can
      // never serve two ingress lifecycles at once.
      if (existing.kind === 'websocket-event' && entry.kind === 'websocket-event') continue;
      throw new Error(
        `${memberLabel(target, entry.handler)} has multiple primary ingress decorators ` +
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

function isWebsocketEntry(entry: IngressMetadata): entry is Extract<
  IngressMetadata,
  {
    readonly kind: 'websocket-open' | 'websocket-message' | 'websocket-event' | 'websocket-close';
  }
> {
  return (
    entry.kind === 'websocket-open' ||
    entry.kind === 'websocket-message' ||
    entry.kind === 'websocket-event' ||
    entry.kind === 'websocket-close'
  );
}

function isGrpcServiceEntry(
  entry: IngressMetadata,
): entry is Extract<IngressMetadata, { readonly kind: 'grpc-service' }> {
  return entry.kind === 'grpc-service';
}

function isGrpcMethodEntry(
  entry: IngressMetadata,
): entry is Extract<IngressMetadata, { readonly kind: 'grpc-method' }> {
  return entry.kind === 'grpc-method';
}

/**
 * The HTTP authorization decorators, by the metadata each one leaves on a
 * class- or method-level declaration. They guard HTTP requests; on gRPC and
 * on a gateway's handshake they would be silently ignored, so BOTH the gRPC
 * refusal and the gateway refusal walk this one table — one list of
 * decorators, never two that can drift.
 */
const HTTP_AUTH_DECORATORS: ReadonlyArray<{
  readonly name:
    | '@Roles'
    | '@Permissions'
    | '@Public'
    | '@RequirePolicy'
    | '@ScopedRoles'
    | '@ScopedPermissions';
  readonly on: (declaration: ControllerMetadata | MethodMeta) => boolean;
}> = [
  { name: '@Roles', on: (declaration) => declaration.roles !== undefined },
  { name: '@Permissions', on: (declaration) => declaration.permissions !== undefined },
  {
    name: '@Public',
    on: (declaration) => 'isPublic' in declaration && declaration.isPublic === true,
  },
  {
    name: '@RequirePolicy',
    on: (declaration) => 'policies' in declaration && declaration.policies !== undefined,
  },
  {
    name: '@ScopedRoles',
    on: (declaration) => declaration.scopedRoles !== undefined,
  },
  {
    name: '@ScopedPermissions',
    on: (declaration) => declaration.scopedPermissions !== undefined,
  },
];

/**
 * Refuses an HTTP authorization decorator on a gRPC service's class or on one
 * of its `@GrpcMethod` handlers, at start, naming the class, the handler when
 * the decorator sat on one, the decorator, and the way out: a server
 * interceptor (`GrpcPluginOptions.interceptors`) sees every call, and these
 * decorators would silently guard nothing here.
 *
 * One table walk for all six decorators at both levels — class-level
 * declarations that record on the class (`@Roles`, `@Permissions`,
 * `@ScopedRoles`, `@ScopedPermissions`) AND the class-position record a
 * method-only decorator applied untyped lands in (`@Public`,
 * `@RequirePolicy`), plus each handler's own record.
 *
 * @param target - The decorated class
 * @param entries - The class's ingress metadata
 */
function refuseGrpcHttpAuth(target: Constructor, entries: readonly IngressMetadata[]): void {
  const owner = carrierOwner(target);
  const label =
    owner === target ? className(target) : `${className(target)} (declared on ${className(owner)})`;
  const methods = metadataStore.getMethods(target);
  const atClass = classLevelRecords(owner);
  const found: { decorator: string; handler: string | undefined }[] = [
    ...HTTP_AUTH_DECORATORS.flatMap(({ name, on }) =>
      atClass.some((declaration) => on(declaration))
        ? [{ decorator: name, handler: undefined }]
        : [],
    ),
    ...entries.filter(isGrpcMethodEntry).flatMap(({ handler }) => {
      const method = methods.get(handler);
      return method === undefined
        ? []
        : HTTP_AUTH_DECORATORS.flatMap(({ name, on }) =>
            on(method) ? [{ decorator: name, handler }] : [],
          );
    }),
  ];
  const first = found[0];
  if (first === undefined) return;
  const at = first.handler === undefined ? label : `${label}.${first.handler}`;
  const level = first.handler === undefined ? 'service' : 'method';
  throw new Error(
    `${at} uses ${first.decorator} on a gRPC ${level}. HTTP authorization decorators guard ` +
      'HTTP requests and never reach an RPC; authorize calls in a server interceptor ' +
      '(GrpcPluginOptions.interceptors).',
  );
}

/**
 * Resolves one decorated class's `@GrpcService`/`@GrpcMethod` declarations
 * into the one `grpc.addService(definition, implementation)` call the
 * function form makes, refusing everything the plan refuses at startup with
 * the class and method named: a handler with no `@GrpcService` on the class,
 * two `@GrpcMethod`s mapping to one local name, a second `@GrpcService`, and
 * a handler naming a procedure the definition lacks.
 *
 * @param ctx - The plugin context the `CAPABILITIES.GRPC` provider is read
 *   from
 * @param grpcServiceOwners - The definition owners of THIS registration pass:
 *   two classes of one application declaring one definition refuse here
 * @param target - The decorated class
 * @param entries - The class's ingress metadata
 * @param instance - The bound instance the handlers bind to
 */
function registerGrpcService(
  ctx: IPluginContext,
  grpcServiceOwners: Map<unknown, Constructor>,
  target: Constructor,
  entries: readonly IngressMetadata[],
  instance: unknown,
): void {
  const services = entries.filter(isGrpcServiceEntry);
  const methods = entries.filter(isGrpcMethodEntry);
  if (services.length === 0) {
    throw new Error(
      `${className(target)} has @GrpcMethod handlers but no @GrpcService(definition). ` +
        'Declare @GrpcService(definition) on the class.',
    );
  }
  if (services.length > 1) {
    throw new Error(
      `${className(target)} declares ${services.length} @GrpcService definitions; one class ` +
        'implements one service.',
    );
  }
  const definition = services[0]!.definition as GrpcServiceDefinition;
  const byLocalName = new Map<string, IngressMetadata & { readonly kind: 'grpc-method' }>();
  const implementation: Record<string, unknown> = {};
  for (const entry of methods) {
    const existing = byLocalName.get(entry.localName);
    if (existing !== undefined) {
      throw new Error(
        `${className(target)} maps two @GrpcMethod handlers (${existing.handler}, ` +
          `${entry.handler}) to one local name '${entry.localName}' of ${definition.typeName}. ` +
          'Declare one handler per procedure.',
      );
    }
    // `Object.hasOwn`, not an index read: an inherited key (`toString`,
    // `constructor`, `valueOf`) would pass `!== undefined` and register a
    // handler no procedure of the definition names.
    if (!Object.hasOwn(definition.method, entry.localName)) {
      throw new Error(
        `${memberLabel(target, entry.handler)} declares @GrpcMethod('${entry.localName}'), ` +
          `but ${definition.typeName} has no such procedure. Procedures of ` +
          `${definition.typeName}: ${Object.keys(definition.method).join(', ')}.`,
      );
    }
    byLocalName.set(entry.localName, entry);
    implementation[entry.localName] = methodOf(instance, target, entry.handler);
  }
  // The duplicate check grpc's `addService` would make names no class; refuse
  // here first, naming both. The map belongs to this registration pass, so
  // two APPLICATIONS in one process each declaring the same definition (with
  // their own classes) both start.
  const declaredBy = grpcServiceOwners.get(definition);
  if (declaredBy !== undefined && declaredBy !== target) {
    throw new Error(
      `${className(declaredBy)} and ${className(target)} both declare @GrpcService for ` +
        `${definition.typeName}. One definition is implemented by one class.`,
    );
  }
  grpcServiceOwners.set(definition, target);
  const grpc = requireCapability<IGrpcService>(
    ctx,
    CAPABILITIES.GRPC,
    'GrpcPlugin',
    target,
    '@GrpcService',
  );
  // The function form's one call, whatever declared the handlers: one
  // capability, one implementation behind both.
  grpc.addService(definition, implementation);
}

function ingressBehaviors(
  entries: readonly IngressMetadata[],
  target: Constructor,
  handler: string,
): readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[] {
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
      'messaging-batch',
      'websocket-open',
      'websocket-message',
      'websocket-event',
      'websocket-close',
    ].includes(primary.kind)
  ) {
    // The advice is per kind: for a CQRS handler the other decorator pair is
    // the answer; `@Respond` and `@Subscription` are refused because no
    // ingress behaviour chain runs on them at all — a responder RETURNS the
    // reply (the broker forwards it unwrapped), and a produced subscription is
    // wrapped by the broker's plugin-level pipeline; every other kind (an
    // event handler, or a method with no ingress at all) is told which kinds
    // ARE supported.
    const advice =
      primary?.kind === 'messaging-respond'
        ? 'No ingress behaviours run on a responder: it returns the reply, and the broker forwards it unwrapped.'
        : primary?.kind === 'subscription'
          ? 'No ingress behaviours run on a produced subscription; use MessagingPlugin({ behaviors }) for the broker-level pipeline.'
          : primary?.kind === 'command' || primary?.kind === 'query'
            ? 'Use @UsePipelineBehaviors only on CQRS handlers.'
            : 'It applies to queue, scheduler, @Subscribe/@SubscribeBatch, and gateway handlers.';
    throw new Error(
      `${memberLabel(target, handler)} uses @UseIngressBehaviors, but its decorated ingress ` +
        `does not support IIngressBehavior. ${advice}`,
    );
  }
  return behaviors;
}

/**
 * Checks one behaviour a `@UseIngressBehaviors` factory returned: the class
 * and method the decorator sits on are named beside the decorator and the
 * entry's index. With several `@UseIngressBehaviors` on one method, the index
 * counts through all of them, starting with the one nearest the method.
 *
 * @param behavior - The factory's result
 * @param target - The class carrying the decorator
 * @param handler - The decorated method's name
 * @param index - The entry's index in the method's joined list
 * @returns The same behaviour
 * @throws {TypeError} When the result is no object with a `handle` method
 */
function checkedResolvedBehavior(
  behavior: IIngressBehavior,
  target: Constructor,
  handler: string,
  index: number,
): IIngressBehavior {
  const at = `${memberLabel(target, handler)} (@UseIngressBehaviors[${index}])`;
  // A function that carries a `handle` method works and stays accepted.
  if (typeof behavior !== 'function') {
    checks.required.object(at, behavior);
  }
  checks.required.func(`${at}.handle`, behavior.handle);
  return behavior;
}

/**
 * Resolves one handler's recorded behaviours against the registry: an
 * `IIngressBehavior` passes through, a `RegistryFactory` is called ONCE here
 * at registration — the same rule `MessagingPlugin({ behaviors })` and
 * `QueuePlugin({ behaviors })` apply to their own lists. A throwing factory
 * refuses `start()` naming the class and method, with the original error as
 * `cause`. A factory's result is checked right after it is resolved, so a
 * result that can never wrap a handler also refuses `start()`, naming the
 * class, the method, the decorator and the entry's index.
 */
function resolveBehaviors(
  ctx: IPluginContext,
  target: Constructor,
  handler: string,
  behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[],
): readonly IIngressBehavior[] {
  return behaviors.map((behavior, index) =>
    typeof behavior === 'function'
      ? checkedResolvedBehavior(
          resolveRegistryEntry(
            behavior,
            ctx.services,
            `${memberLabel(target, handler)} (@UseIngressBehaviors)`,
          ),
          target,
          handler,
          index,
        )
      : behavior,
  );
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
 * Refuses a gateway that declares more than one handler for the same lifecycle
 * event.
 *
 * A WebSocket route binds exactly one open, message and close handler, so a
 * second declaration of the same kind was silently discarded in favour of the
 * last one. Fail at registration instead, naming the class, the count and
 * every handler in declaration order.
 *
 * Named events (`@OnMessage('event')`) are not counted here: each has its own
 * slot, and their one-per-event rule is {@linkcode resolveGatewayEvents}.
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

/**
 * The class-level records of `owner`. A class can carry BOTH: a `@Controller`
 * record, and the class-position record a method-only decorator applied
 * untyped lands in (under {@linkcode CLASS_POSITION_KEY}, never under the
 * class's own name — a route method may share that name). Either may carry a
 * refused decorator, so every refusal examines both.
 */
function classLevelRecords(owner: Constructor): (ControllerMetadata | MethodMeta)[] {
  const records: (ControllerMetadata | MethodMeta)[] = [];
  const classRecord = metadataStore.getController(owner);
  if (classRecord !== undefined) records.push(classRecord);
  const classPosition = metadataStore.getMethods(owner).get(CLASS_POSITION_KEY);
  if (classPosition !== undefined) records.push(classPosition);
  return records;
}

/**
 * Resolves a gateway's named-event handlers into one binding per event.
 *
 * Two methods declaring the SAME event on one gateway refuse at start, naming
 * the gateway, the event and both methods: a route binds one handler per event,
 * so the second would otherwise be silently discarded. One method declared for
 * two events is allowed — `@OnMessage('a') @OnMessage('b')` registers it twice,
 * once per event.
 *
 * @param target - The gateway class
 * @param entries - The class's ingress metadata
 * @returns The handler name registered for each event, in declaration order
 * @throws {Error} If two methods register the same event
 */
function resolveGatewayEvents(
  target: Constructor,
  entries: readonly IngressMetadata[],
): Map<string, string> {
  const handlers = new Map<string, string>();
  for (const entry of entries) {
    if (entry.kind !== 'websocket-event') continue;
    // No frame can ever address an empty event name: the parser refuses an
    // empty `event` member, so the handler would be unreachable. Refusing in
    // the pre-pass names the class and the method to fix.
    if (entry.event.length === 0) {
      throw new Error(
        `${className(target)} declares @OnMessage('') on ${entry.handler}; ` +
          'an event name must be a non-empty string.',
      );
    }
    const existing = handlers.get(entry.event);
    if (existing !== undefined) {
      throw new Error(
        `${className(target)} declares two @OnMessage('${entry.event}') handlers ` +
          `(${existing}, ${entry.handler}). Declare one handler per event, or dispatch inside ` +
          'one handler.',
      );
    }
    handlers.set(entry.event, entry.handler);
  }
  return handlers;
}

/**
 * The cause sentence for a gateway refusal: names which of the three
 * conditions the class fails — the `controllers` listing, HTTP routes,
 * handshake guards — and, when the missing listing has routes waiting to
 * register, the remedy that registers them. The subject is the DECLARING
 * class, so an inherited refusal names the class that must be listed.
 */
function gatewayRefusalCause(
  subject: string,
  listed: boolean,
  routesRegistered: boolean,
  guarded: boolean,
): string {
  const causes: string[] = [];
  if (!listed) {
    causes.push(
      routesRegistered
        ? `${subject} is not listed in \`controllers\`: list it there so its routes, and ` +
            'with them the declaration, register'
        : `${subject} is not listed in \`controllers\` and has no HTTP routes`,
    );
  } else if (!routesRegistered) {
    causes.push(`${subject} has no HTTP routes`);
  }
  if (!guarded) {
    causes.push(`${subject} declares no @Gateway(path, { guards })`);
  }
  return causes.join('; ');
}

/**
 * The class-level refusal message for one pipeline decorator and the rule
 * that refused it: `grpc` (HTTP guards never reach an RPC), `gateway` (the
 * class carries a `@Gateway` declaration, so a class-level declaration would
 * guard the HTTP routes only and never the WebSocket handshake; the remedy is
 * the refused decorator's own, and an unlisted class with route metadata also
 * hears the listing remedy, since its method-level declarations would guard
 * routes that never register), `unlisted` (the declaring class is not
 * registered as a controller, so its routes — and with them the declaration —
 * never register; a class that carries route metadata hears the listing
 * remedy, which names the declaring class for an inherited declaration), or
 * `no-routes` (the declaring class is listed in `controllers` but registers no
 * HTTP routes, so the declaration would guard nothing).
 */
function classLevelPipelineRefusal(
  label: string,
  decorator: '@UseGuards' | '@UseMiddleware',
  rule: 'grpc' | 'gateway' | 'unlisted' | 'no-routes',
  listed: boolean,
  hasRoutes: boolean,
  listingSubject: string,
): string {
  switch (rule) {
    case 'grpc':
      return (
        `${label} uses ${decorator} on a gRPC service. HTTP guards guard HTTP ` +
        'requests and never reach an RPC; authorize calls in a server interceptor ' +
        '(GrpcPluginOptions.interceptors), or split the HTTP routes and the RPCs ' +
        'into separate classes.'
      );
    case 'gateway': {
      // The remedy names the refused decorator itself: a middleware is not a
      // guard, so only `@UseGuards` pairs with the handshake's declaration.
      // An unlisted class with route metadata hears the listing remedy too —
      // its method-level declarations would guard routes that never register.
      const remedy =
        decorator === '@UseGuards'
          ? 'Put @UseGuards on each HTTP route method, and guard the upgrade ' +
            'with @Gateway(path, { guards })'
          : 'Put @UseMiddleware on each HTTP route method';
      return (
        `${label} uses ${decorator} with a gateway. A class-level ${decorator} would ` +
        'guard only the HTTP routes, never the WebSocket handshake. ' +
        remedy +
        '.' +
        (!listed && hasRoutes
          ? ` List ${listingSubject} in \`controllers\` so its routes, and with them the ` +
            'declaration, register.'
          : '')
      );
    }
    case 'unlisted':
      return (
        `${label} uses ${decorator} with non-HTTP ingress. Use ` +
        '@UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead' +
        (hasRoutes
          ? `, or list ${listingSubject} in \`controllers\` so its routes, and with them ` +
            'the declaration, register'
          : '') +
        '.'
      );
    case 'no-routes':
      return (
        `${label} uses ${decorator} with non-HTTP ingress. ${label} registers no HTTP ` +
        'routes, so the class-level declaration would guard nothing. Use ' +
        '@UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead, or ' +
        'register HTTP routes on the class.'
      );
  }
  const unreachable: never = rule;
  throw new Error(`Unreachable class-level refusal rule: ${String(unreachable)}`);
}

/**
 * Refuses HTTP-only pipeline declarations — `@UseGuards` guards and
 * `@UseMiddleware` middleware, in either band — whose request context cannot
 * exist on non-HTTP ingress. A declaration that enforces nothing is worse
 * than a refusal: the M89a class of silent no-op. A class-level declaration is
 * accepted on a class LISTED in `controllers` with HTTP routes whose ingress
 * is queue, scheduler, event, messaging or CQRS; a gateway class is refused
 * outright — the declaration would guard the HTTP routes only and never the
 * WebSocket handshake or the `@OnMessage` handlers — and a gRPC class is
 * refused outright too, as `refuseGrpcHttpAuth` refuses class-level `@Roles`.
 * For an inherited declaration, the declaring class is the one that must be
 * listed in `controllers` with HTTP routes.
 */
function refuseHttpGuards(
  target: Constructor,
  entries: readonly IngressMetadata[],
  inControllers: ReadonlySet<Constructor>,
): void {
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
  // The exemption requires BOTH the declaring class's listing and registered
  // HTTP routes: an undecorated subclass listed in `controllers` is never a
  // working controller (`registerController` reads the class's OWN controller
  // record, so Sub registers no routes), an ingress-only class with @Get
  // methods has route metadata but registers no routes, and a listed class
  // with no route methods registers zero routes — in each case its base's or
  // its own class-level declaration enforces nothing.
  const listed = inControllers.has(owner);
  const routesRegistered = metadataStore.getRoutesFor(target).length > 0;
  const grpc = entries.some(isGrpcServiceEntry) || entries.some(isGrpcMethodEntry);
  if (grpc) {
    refuseGrpcHttpAuth(target, entries);
  }
  // The gateway's handshake guards, read once: the class-level `@Roles`
  // acceptance below applies the three-part rule — listed, routes, guards.
  const gatewayEntry = entries.find((entry) => entry.kind === 'gateway');
  const guarded =
    gatewayEntry?.kind === 'gateway' && (gatewayEntry.options?.guards?.length ?? 0) > 0;
  // The cause sentence and the listing subject name the DECLARING class: a
  // gateway refusal and the inherited 'unlisted' remedy must not point at a
  // subclass that is already listed.
  const gatewayCause = gatewayRefusalCause(className(owner), listed, routesRegistered, guarded);
  const listingSubject = owner === target ? 'the class' : className(owner);
  if (gatewayEntry !== undefined) {
    // Only the declarations a WebSocket handshake would have to honour: the
    // class-level records, examined when the class fails one of the three
    // gateway conditions — a listed class with registered routes and its own
    // handshake guards enforces class-level authorization on those routes, so
    // it is accepted there — and the WebSocket handler methods, always: an
    // HTTP authorization decorator on one guards nothing at the upgrade.
    if (!listed || !routesRegistered || !guarded) {
      for (const declaration of classLevelRecords(owner)) {
        // The same table the gRPC refusal walks: one list of decorators, never
        // two that drift.
        if (HTTP_AUTH_DECORATORS.some(({ on }) => on(declaration))) {
          throw new Error(
            `${label} uses @Roles, @Permissions, @Public, @RequirePolicy, @ScopedRoles or ` +
              '@ScopedPermissions on a gateway. The class must be listed in `controllers`, ' +
              'have HTTP routes, and declare @Gateway(path, { guards }) for the handshake. ' +
              `${gatewayCause}.`,
          );
        }
      }
    }
    const methods = metadataStore.getMethods(target);
    for (const entry of entries.filter(isWebsocketEntry)) {
      const declaration = methods.get(entry.handler);
      if (declaration === undefined) continue;
      if (HTTP_AUTH_DECORATORS.some(({ on }) => on(declaration))) {
        throw new Error(
          `${label} uses @Roles, @Permissions, @Public, @RequirePolicy, @ScopedRoles or ` +
            '@ScopedPermissions on a gateway. HTTP authorization decorators guard HTTP ' +
            'routes only; the handshake is authorized by @Gateway(path, { guards }).',
        );
      }
    }
  }
  // Class-level @UseGuards/@UseMiddleware: accepted on a class listed in
  // `controllers` with HTTP routes whose ingress is queue, scheduler, event,
  // messaging or CQRS; refused on EVERY gateway class — whether or not it is
  // listed, registers routes, or declares handshake guards, the declaration
  // would guard the HTTP routes only and never the WebSocket handshake or the
  // `@OnMessage` handlers — and refused on a gRPC class outright, where HTTP
  // guards never reach an RPC (#589: a refusal for one registration list must
  // check only that list's declarations on a class that declares both). For an
  // inherited declaration, the declaring class is the one that must be listed
  // in `controllers` with HTTP routes. The method-level refusals below stay:
  // an ingress handler method's declarations cannot reach an HTTP route's
  // chain.
  let refusedRule: 'grpc' | 'gateway' | 'unlisted' | 'no-routes' | undefined;
  if (grpc) {
    refusedRule = 'grpc';
  } else if (gatewayEntry !== undefined) {
    refusedRule = 'gateway';
  } else if (!listed) {
    refusedRule = 'unlisted';
  } else if (!routesRegistered) {
    refusedRule = 'no-routes';
  }
  if (refusedRule !== undefined) {
    if ((classRecord?.guards.length ?? 0) > 0) {
      throw new Error(
        classLevelPipelineRefusal(
          label,
          '@UseGuards',
          refusedRule,
          listed,
          routesRegistered,
          listingSubject,
        ),
      );
    }
    if (
      (classRecord?.middleware.length ?? 0) > 0 ||
      (classRecord?.middlewareAfterIdempotency?.length ?? 0) > 0
    ) {
      throw new Error(
        classLevelPipelineRefusal(
          label,
          '@UseMiddleware',
          refusedRule,
          listed,
          routesRegistered,
          listingSubject,
        ),
      );
    }
  }
  const methods = metadataStore.getMethods(target);
  for (const entry of entries) {
    if (!('handler' in entry)) continue;
    const method = methods.get(entry.handler);
    if (method === undefined) continue;
    if (method.guards.length > 0) {
      throw new Error(
        `${memberLabel(target, entry.handler)} uses @UseGuards with non-HTTP ingress. ` +
          'Use @UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead.',
      );
    }
    if (method.middleware.length > 0 || method.middlewareAfterIdempotency.length > 0) {
      throw new Error(
        `${memberLabel(target, entry.handler)} uses @UseMiddleware with non-HTTP ingress. ` +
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
        `${memberLabel(target, entry.handler)} uses @OnJobEvent at class level. Put it on a ` +
          'method of the class; the method observes one event of one job.',
      );
    }
    if (processors.length === 0) {
      throw new Error(
        `${memberLabel(target, entry.handler)} is decorated with @OnJobEvent, but the class ` +
          'has no @Processor method. Declare it on a class that registers a queue processor.',
      );
    }
    const name = entry.jobName ?? (names.length === 1 ? names[0] : undefined);
    if (name === undefined) {
      throw new Error(
        `${memberLabel(target, entry.handler)} declares @OnJobEvent('${entry.event}') without a ` +
          `job name, but the class registers ${names.length} processors (${names.join(', ')}). ` +
          'Pass the job name.',
      );
    }
    if (!names.includes(name)) {
      throw new Error(
        `${memberLabel(target, entry.handler)} declares @OnJobEvent('${entry.event}') for ` +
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
 * Refuses `@Processor` option callbacks (`onCompleted`/`onFailed`/
 * `onProgress`) that clash with the class's `@OnJobEvent` methods for the same
 * job name — decorator metadata only, so the pre-pass runs it before anything
 * subscribes.
 *
 * @param target - The decorated class
 * @param entry - The `@Processor` metadata being registered
 * @param bindings - The class's resolved job-event bindings
 */
function refuseProcessorOptionConflicts(
  target: Constructor,
  entry: Extract<IngressMetadata, { readonly kind: 'queue' }>,
  bindings: ReadonlyMap<string, JobEventBinding>,
): void {
  const declared = entry.options ?? {};
  for (const event of ['completed', 'failed', 'progress'] as const) {
    const binding = bindings.get(`${event}\u0000${entry.name}`);
    if (binding === undefined) continue;
    const option = JOB_EVENT_OPTION[event];
    if (declared[option] !== undefined) {
      throw new Error(
        `${memberLabel(target, entry.handler)} passes ${String(option)} in its @Processor ` +
          `options and ${memberLabel(target, binding.handler)} declares @OnJobEvent('${event}') ` +
          `for ${JSON.stringify(entry.name)}. Use one of the two.`,
      );
    }
  }
}

/**
 * Builds the `ProcessOptions` one `@Processor` registration receives: the
 * declared options with the class's `@OnJobEvent` methods for that job name
 * mapped onto the matching callbacks. The option-vs-`@OnJobEvent` conflict is
 * re-refused HERE as well as in the pre-pass: `@Processor` keeps its `options`
 * by reference, so a constructor that adds a callback to the shared object
 * after the pre-pass ran would otherwise be silently replaced by the
 * `@OnJobEvent` binding built below. One refusal function, two call sites.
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
  refuseProcessorOptionConflicts(target, entry, bindings);
  const declared = entry.options ?? {};
  const callbacks: {
    onCompleted?: (job: IJob, result: unknown) => void | Promise<void>;
    onFailed?: (job: IJob, error: unknown) => void | Promise<void>;
    onProgress?: (job: IJob, progress: JobProgress) => void | Promise<void>;
  } = {};
  for (const event of ['completed', 'failed', 'progress'] as const) {
    const binding = bindings.get(`${event}\u0000${entry.name}`);
    if (binding === undefined) continue;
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
 * Warns once when a subscription declared with `fanOut: true` is not confirmed
 * by the broker (`ISubscription.fanOut`) — one decorated method is one
 * `broker.subscribe`/`subscribeBatch` call at registration, and support is
 * read only from the committed `ISubscription.fanOut` marker. `@Subscribe`,
 * `@SubscribeBatch` and `@Subscription` share this one helper and wording,
 * matching the declarative `MessagingPlugin({ subscriptions })` path; a
 * logger failure cannot change subscription startup.
 */
function warnUnconfirmedFanOut(
  ctx: IPluginContext,
  decorator: string,
  topic: string,
  handler: string,
  options: SubscribeOptions | undefined,
  subscription: ISubscription,
): void {
  if (options?.fanOut !== true || subscription.fanOut === true) return;
  try {
    ctx.logger?.warn(`${decorator} fanOut subscription was not confirmed by the broker`, {
      topic,
      handler,
    });
  } catch {
    /* Diagnostics cannot change subscription startup. */
  }
}

/** The decorator each messaging ingress kind is declared with. */
const MESSAGING_DECORATOR: Readonly<
  Record<'messaging' | 'messaging-respond' | 'messaging-batch', string>
> = {
  messaging: '@Subscribe',
  'messaging-respond': '@Respond',
  'messaging-batch': '@SubscribeBatch',
};

/** Shared empty behaviour list for handlers that declared none. */
const NO_BEHAVIORS: readonly IIngressBehavior[] = [];

/**
 * The fields `SubscribeOptions` declares — `fanOut` and `queue` — and the
 * ONLY keys a produced `@Subscription` definition's `options` may carry. ONE
 * record the runtime check reads: a key outside it refuses the start, naming
 * the class, the method and the key, so a case typo (`fanout`) is caught where
 * it is written instead of silently subscribing with neither fan-out nor a
 * queue group. The record is tied to the type: it fails to compile when
 * `SubscribeOptions` gains a field it lacks or it names one the type lacks. The check
 * exists here, and not in `MessagingPlugin({ subscriptions })`, because a
 * `@Subscription` method's return is untyped and reaches the plugin only at
 * start, where the type cannot catch a typo.
 */
const SUBSCRIPTION_OPTION_FIELDS: Readonly<Record<keyof SubscribeOptions, true>> = {
  fanOut: true,
  queue: true,
};

/**
 * The structural shape a `@Subscription` method must produce — declared here,
 * in this package, because messaging-plugin's `SubscriptionDefinition` cannot
 * be imported (no plugin imports another plugin). It is checked structurally
 * at start, never by type.
 */
interface SubscriptionDefinitionLike {
  /** The topic to subscribe to. */
  readonly topic: string;
  /** Invoked per delivered message. */
  readonly handler: MessageHandler;
  /** Consumer-group configuration, as the imperative `subscribe` accepts. */
  readonly options?: SubscribeOptions;
}

/**
 * Reports whether a `@Subscription` method's return is a usable definition:
 * an object with a non-blank string `topic`, a function `handler`, and — when
 * present — an `options` object whose two known fields are well-typed
 * (`fanOut` is `true` or absent, `queue` a string or absent). A primitive or
 * array `options`, or a mistyped known field, is refused here; keys OUTSIDE
 * `SubscribeOptions` are refused by the resolver, which names the key.
 */
function isSubscriptionDefinition(value: unknown): value is SubscriptionDefinitionLike {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { topic?: unknown; handler?: unknown; options?: unknown };
  if (
    typeof candidate.topic !== 'string' ||
    candidate.topic.trim().length === 0 ||
    typeof candidate.handler !== 'function'
  ) {
    return false;
  }
  const options = candidate.options;
  if (options === undefined) return true;
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return false;
  const shaped = options as { queue?: unknown; fanOut?: unknown };
  return (
    (shaped.queue === undefined || typeof shaped.queue === 'string') &&
    (shaped.fanOut === undefined || shaped.fanOut === true)
  );
}

/**
 * Resolves one `@Subscription` method into the definition it subscribes:
 * calls the method once (with no arguments), calls a factory return with the
 * service registry, and refuses — with a `TypeError` naming the class and
 * method — anything that is not `{ topic, handler, options? }`.
 *
 * @param target - The decorated class
 * @param handler - The decorated method name
 * @param method - The bound method
 * @param services - The plugin context's service registry, handed to a
 *   factory return
 * @returns The definition to pass to `broker.subscribe`
 * @throws {Error} Named `<Class>.<method> (@Subscription)`, when the method
 *   throws or a factory throws or its promise rejects; the original error is
 *   the `cause`
 * @throws {TypeError} When the method (or its factory) produces neither a
 *   definition nor a factory, or the definition's `options` carry a key that
 *   is not a `SubscribeOptions` field — naming the class, the method and the
 *   key
 * @throws {RangeError} When the definition declares `fanOut` together with
 *   `queue`, as `@Subscribe`'s pre-pass does
 */
async function resolveSubscriptionDefinition(
  target: Constructor,
  handler: string,
  method: Method,
  services: IServiceRegistry,
): Promise<SubscriptionDefinitionLike> {
  const label = `${memberLabel(target, handler)} (@Subscription)`;
  let produced: unknown;
  try {
    produced = await method();
    if (typeof produced === 'function') {
      // The factory arm goes through the ONE committed resolver, which labels
      // a SYNCHRONOUS factory throw.
      produced = await resolveRegistryEntry(
        produced as (services: IServiceRegistry) => unknown,
        services,
        label,
      );
    }
  } catch (cause) {
    // resolveRegistryEntry's wrap already carries the label and the cause;
    // every other failure — a throw from the method itself, an async
    // factory's REJECTION — is labelled here the same way, so the docs'
    // promise holds for sync and async failures alike.
    if (cause instanceof Error && cause.message.startsWith(`Failed to resolve ${label}: `)) {
      throw cause;
    }
    throw new Error(`Failed to resolve ${label}: ${causeMessage(cause)}`, { cause });
  }
  if (!isSubscriptionDefinition(produced)) {
    // The refused value is never echoed back: it is the developer's own
    // return, but the shape refusal is what names the fix.
    throw new TypeError(
      `${memberLabel(target, handler)} is decorated with @Subscription, which requires the ` +
        'method to return a subscription definition ({ topic, handler, options? }) or a ' +
        'factory (services) => definition; it returned neither.',
    );
  }
  // `options`, when present, carries ONLY `SubscribeOptions` fields: a case
  // typo (`fanout`) used to pass and be ignored, silently subscribing with
  // neither fan-out nor a queue group. The refusal names the key.
  if (produced.options !== undefined) {
    for (const key of Object.keys(produced.options)) {
      if (!Object.hasOwn(SUBSCRIPTION_OPTION_FIELDS, key)) {
        throw new TypeError(
          `${memberLabel(target, handler)} (@Subscription) declares the unknown option ` +
            `'${key}' in its options; a subscription definition carries only the ` +
            `SubscribeOptions fields (${Object.keys(SUBSCRIPTION_OPTION_FIELDS).join(', ')}).`,
        );
      }
    }
  }
  // The subscribe-side decorators refuse fanOut with queue in the pre-pass —
  // a RangeError there, and the `SubscribeOptions.fanOut` contract documents
  // the same class — so the definition form refuses it here with the same
  // wording, class and the method's name, instead of leaving the conflict to
  // a broker-side refusal that names neither class nor method.
  if (produced.options?.fanOut === true && produced.options.queue !== undefined) {
    throw new RangeError(
      `${memberLabel(target, handler)} (@Subscription) declares fanOut and queue together; ` +
        'a fanOut subscription is independent by definition and cannot join a queue group.',
    );
  }
  return produced;
}

/**
 * Registers the non-HTTP declarations of one explicit class list.
 *
 * This is intentionally a push pass: no ingress plugin reads decorator metadata,
 * and every call uses the public service interface registered under its
 * capability. `inControllers` is the merged `controllers` list as a set:
 * `refuseHttpGuards` exempts a class-level declaration only for a class listed
 * there with HTTP routes, never for route metadata alone.
 */
export async function registerIngresses(
  ctx: IPluginContext,
  targets: readonly Constructor[],
  inControllers: ReadonlySet<Constructor>,
  instantiate: (target: Constructor) => unknown,
): Promise<void> {
  // The gRPC definition owners of THIS pass. Scoped to one call: two
  // applications in one process each declare their own class for a shared
  // definition and both start; within one pass, two classes refuse.
  const grpcServiceOwners = new Map<unknown, Constructor>();
  // The consumer identity a queue-less `@Subscribe` or `@SubscribeBatch`
  // envelope carries, built the way `PipelinedBroker` builds its: the formula
  // is `options.queue ?? subscription:<prefix>:<n>`, with a per-process
  // prefix and a counter that advances only for queue-less subscriptions, so
  // two subscribers on one topic never share an id.
  const subscriptionConsumerPrefix = ctx.runtime.uuid();
  let subscriptionConsumers = 0;

  // THE STATIC PRE-PASS: one loop over EVERY class, run to completion BEFORE
  // the registration loop below. It refuses, before any class subscribes:
  // blank topics, the batch bounds, `fanOut` with `queue` on subscriptions, a
  // broker without `subscribeBatch`, a missing provider plugin for every
  // ingress kind (Queue, Scheduler, Events, Cqrs, WebSocket, Grpc, and
  // Messaging for the messaging decorators), conflicting job-event options,
  // the metadata-only refusals (multiple primaries, HTTP guards on non-HTTP
  // ingress, the gateway refusals, the behaviour-kind checks, the job-event
  // bindings, orphan handlers), and behaviour factory failures — each
  // `@UseIngressBehaviors` factory resolved exactly once per method, cached
  // for the loop below. Anything a provider's own registration call refuses
  // (gRPC declarations, scheduler values, queue options, a duplicate gateway
  // path) and anything construction or a `@Subscription` method refuses fires
  // only when that class registers, after earlier classes may be live; a
  // failed `start()` then runs the provider plugins' close hooks.
  const gatewayEventsByTarget = new Map<Constructor, ReadonlyMap<string, string>>();
  const behaviorsByTarget = new Map<
    Constructor,
    ReadonlyMap<string, readonly IIngressBehavior[]>
  >();
  const jobEventBindingsByTarget = new Map<Constructor, ReadonlyMap<string, JobEventBinding>>();
  for (const target of targets) {
    const entries = metadataStore.getIngress(target);
    if (entries.length === 0) continue;
    refuseMultiplePrimaryIngresses(target, entries);
    refuseHttpGuards(target, entries, inControllers);
    let gatewayEvents: ReadonlyMap<string, string> = new Map();
    if (entries.some((entry) => entry.kind === 'gateway')) {
      refuseMultipleGatewayHandlers(target, entries);
      gatewayEvents = resolveGatewayEvents(target, entries);
    }
    // The behaviour-kind checks, and the ONCE-per-method factory resolution:
    // one method may carry several `@UseIngressBehaviors` applications and —
    // on a gateway — several registered events, and each factory must still
    // run exactly once.
    const behaviorsByHandler = new Map<string, readonly IIngressBehavior[]>();
    for (const entry of entries) {
      if (entry.kind === 'ingress-behaviors') {
        if (!behaviorsByHandler.has(entry.handler)) {
          behaviorsByHandler.set(
            entry.handler,
            resolveBehaviors(
              ctx,
              target,
              entry.handler,
              ingressBehaviors(entries, target, entry.handler),
            ),
          );
        }
        continue;
      }
      if (entry.kind === 'pipeline-behaviors') pipelineBehaviors(entries, target, entry.handler);
    }
    const jobEventBindings = resolveJobEventBindings(target, entries);
    // A gateway's handlers without the @Gateway declaration is a metadata
    // refusal, and it precedes every provider check below: a class whose
    // declaration is malformed refuses for THAT, not for a missing plugin.
    if (
      entries.filter(isWebsocketEntry).length > 0 &&
      !entries.some((entry) => entry.kind === 'gateway')
    ) {
      throw new Error(
        `${className(target)} has WebSocket handlers but no @Gateway(path) declaration.`,
      );
    }
    // The @Processor option vs @OnJobEvent conflict — decorator metadata only.
    for (const entry of entries) {
      if (entry.kind === 'queue') refuseProcessorOptionConflicts(target, entry, jobEventBindings);
    }
    let firstBatch: { handler: string; topic: string } | undefined;
    for (const entry of entries) {
      if (
        entry.kind !== 'messaging' &&
        entry.kind !== 'messaging-respond' &&
        entry.kind !== 'messaging-batch'
      )
        continue;
      const decorator = MESSAGING_DECORATOR[entry.kind];
      if (entry.topic.trim() === '') {
        throw new Error(
          `${memberLabel(target, entry.handler)} declares a blank ${decorator} topic; ` +
            'use a non-blank topic name.',
        );
      }
      // The subscribe-side rule (`wantsFanOut`), decided here so it never
      // fires from inside a live subscribe call. A RESPONDER is exempt:
      // `broker.respond` accepts the shape, warns once about the ignored
      // `fanOut`, and honours the `queue` as the competing-responder group.
      if (
        entry.kind !== 'messaging-respond' &&
        entry.options?.fanOut === true &&
        entry.options.queue !== undefined
      ) {
        throw new RangeError(
          `${memberLabel(target, entry.handler)} (${decorator}) declares fanOut and queue ` +
            'together; a fanOut subscription is independent by definition and cannot join a queue group.',
        );
      }
      if (entry.kind === 'messaging-batch') {
        firstBatch ??= { handler: entry.handler, topic: entry.topic };
        try {
          parseBatchSubscribeOptions(entry.options);
        } catch (cause) {
          throw new RangeError(
            `${memberLabel(target, entry.handler)} (@SubscribeBatch): ${(cause as Error).message}`,
            { cause },
          );
        }
      }
    }
    if (firstBatch !== undefined) {
      // The capability table is complete at `onInit`, so a broker without the
      // optional method — or with no broker at all — refuses here, before
      // anything subscribes, naming the class, method and topic that need it.
      const broker = requireCapability<IMessageBroker>(
        ctx,
        CAPABILITIES.MESSAGING,
        'MessagingPlugin',
        target,
        firstBatch.handler,
      );
      if (broker.subscribeBatch === undefined) {
        throw new BatchConsumptionUnsupportedError(
          'configured',
          `${memberLabel(target, firstBatch.handler)} (@SubscribeBatch '${firstBatch.topic}')`,
        );
      }
    }
    // The per-kind provider checks: the capability table is complete at
    // `onInit`, so a class whose provider plugin is missing refuses here,
    // before anything subscribes — exactly like the subscribeBatch check
    // above.
    for (const entry of entries) {
      switch (entry.kind) {
        case 'messaging':
        case 'messaging-respond':
        case 'subscription':
          requireCapability<IMessageBroker>(
            ctx,
            CAPABILITIES.MESSAGING,
            'MessagingPlugin',
            target,
            entry.handler,
          );
          break;
        case 'queue':
          requireCapability<IQueue>(ctx, CAPABILITIES.QUEUE, 'QueuePlugin', target, entry.handler);
          break;
        case 'scheduler-cron':
        case 'scheduler-every':
        case 'scheduler-delay':
          requireCapability<IScheduler>(
            ctx,
            CAPABILITIES.SCHEDULER,
            'SchedulerPlugin',
            target,
            entry.handler,
          );
          break;
        case 'event':
          requireCapability<IEventBus>(
            ctx,
            CAPABILITIES.EVENTS,
            'EventsPlugin',
            target,
            entry.handler,
          );
          break;
        case 'command':
          requireCapability<ICommandBus>(
            ctx,
            CAPABILITIES.COMMAND_BUS,
            'CqrsPlugin',
            target,
            entry.handler,
          );
          break;
        case 'query':
          requireCapability<IQueryBus>(
            ctx,
            CAPABILITIES.QUERY_BUS,
            'CqrsPlugin',
            target,
            entry.handler,
          );
          break;
        case 'grpc-service':
          requireCapability<IGrpcService>(
            ctx,
            CAPABILITIES.GRPC,
            'GrpcPlugin',
            target,
            '@GrpcService',
          );
          break;
        case 'grpc-method':
          requireCapability<IGrpcService>(
            ctx,
            CAPABILITIES.GRPC,
            'GrpcPlugin',
            target,
            entry.handler,
          );
          break;
        default:
          break;
      }
    }
    if (entries.some(isWebsocketEntry) || entries.some((entry) => entry.kind === 'gateway')) {
      requireCapability<IWebSocketService>(
        ctx,
        CAPABILITIES.WEBSOCKET,
        'WebSocketPlugin',
        target,
        'gateway',
      );
    }
    if (gatewayEvents.size > 0) gatewayEventsByTarget.set(target, gatewayEvents);
    if (behaviorsByHandler.size > 0) behaviorsByTarget.set(target, behaviorsByHandler);
    if (jobEventBindings.size > 0) jobEventBindingsByTarget.set(target, jobEventBindings);
  }

  for (const target of targets) {
    const entries = metadataStore.getIngress(target);
    if (entries.length === 0) continue;

    const instance = instantiate(target);
    const jobEventBindings =
      jobEventBindingsByTarget.get(target) ??
      (new Map<string, JobEventBinding>() as ReadonlyMap<string, JobEventBinding>);

    for (const entry of entries) {
      if (
        entry.kind === 'ingress-behaviors' ||
        entry.kind === 'pipeline-behaviors' ||
        entry.kind === 'gateway' ||
        entry.kind === 'job-event' ||
        entry.kind === 'grpc-service' ||
        entry.kind === 'grpc-method' ||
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
          // Resolved in the pre-pass, once per method.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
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
          // Resolved in the pre-pass, once per method.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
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
          // Resolved in the pre-pass, once per method.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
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
          // Resolved in the pre-pass, once per method.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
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
          // Resolved in the pre-pass, once per method.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
          // Keep the subscription the broker returns: `@Subscribe(topic, { fanOut: true })`
          // asks for fan-out, and a broker that does not confirm it (its
          // `ISubscription.fanOut` is not `true`) is warned about once — one
          // decorated method is one `broker.subscribe` call at registration.
          // Support is read only from the committed `ISubscription.fanOut`
          // marker; nothing reads the broker's type. No refusal, matching the
          // declarative path's rule and wording.
          // The envelope's consumer is the subscription's identity: the
          // `queue` when given, otherwise the per-subscription id — the
          // contract `IngressContext.consumer` states for `'messaging'`, and
          // what per-consumer state (idempotentIngress) reads.
          const consumer =
            entry.options?.queue ??
            `subscription:${subscriptionConsumerPrefix}:${++subscriptionConsumers}`;
          const subscription = await broker.subscribe(
            entry.topic,
            async (message, metadata) => {
              await composeBehaviorChain(
                {
                  kind: 'messaging',
                  name: entry.topic,
                  payload: message,
                  consumer,
                  ...(metadata.headers !== undefined ? { headers: metadata.headers } : {}),
                },
                behaviors,
                async () => await method(message, metadata),
              );
            },
            entry.options,
          );
          warnUnconfirmedFanOut(
            ctx,
            MESSAGING_DECORATOR.messaging,
            entry.topic,
            `${memberLabel(target, entry.handler)}`,
            entry.options,
            subscription,
          );
          break;
        }
        case 'messaging-respond': {
          const broker = requireCapability<IMessageBroker>(
            ctx,
            CAPABILITIES.MESSAGING,
            'MessagingPlugin',
            target,
            entry.handler,
          );
          // Forwarded UNWRAPPED on purpose: the responder RETURNS a value
          // where ingress handlers are void, and `PipelinedBroker.respond`
          // deliberately runs no chain in front of it (M86 §3.12). The
          // method's return value — or its promise's resolution — is the
          // reply, and a throw follows the broker's remote-handler failure
          // path.
          await broker.respond(
            entry.topic,
            async (message, metadata) => await method(message, metadata),
            entry.options,
          );
          break;
        }
        case 'messaging-batch': {
          const broker = requireCapability<IMessageBroker>(
            ctx,
            CAPABILITIES.MESSAGING,
            'MessagingPlugin',
            target,
            entry.handler,
          );
          // Resolved in the pre-pass, once per method. The pre-pass already
          // refused a broker without `subscribeBatch`, so the optional method
          // is defined here — the `!` below records that invariant.
          const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
          // The envelope's consumer is what `PipelinedBroker.subscribeBatch`
          // carries: the subscription's `queue` when given, otherwise a
          // per-subscription id unique to this process.
          const consumer =
            entry.options?.queue ??
            `subscription:${subscriptionConsumerPrefix}:${++subscriptionConsumers}`;
          const subscription = await broker.subscribeBatch!(
            entry.topic,
            async (messages) => {
              await composeBehaviorChain(
                {
                  kind: 'messaging-batch',
                  name: entry.topic,
                  payload: messages,
                  consumer,
                },
                behaviors,
                async () => await method(messages),
              );
            },
            entry.options,
          );
          warnUnconfirmedFanOut(
            ctx,
            MESSAGING_DECORATOR['messaging-batch'],
            entry.topic,
            `${memberLabel(target, entry.handler)}`,
            entry.options,
            subscription,
          );
          break;
        }
        case 'subscription': {
          const broker = requireCapability<IMessageBroker>(
            ctx,
            CAPABILITIES.MESSAGING,
            'MessagingPlugin',
            target,
            entry.handler,
          );
          const definition = await resolveSubscriptionDefinition(
            target,
            entry.handler,
            method,
            ctx.services,
          );
          const subscription = await broker.subscribe(
            definition.topic,
            // Called on its definition: `handler` may be a method that reads `this`.
            (message, metadata) => definition.handler(message, metadata),
            definition.options,
          );
          warnUnconfirmedFanOut(
            ctx,
            '@Subscription',
            definition.topic,
            `${memberLabel(target, entry.handler)}`,
            definition.options,
            subscription,
          );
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
    // The orphan-handler refusal ran in the pre-pass; reaching here means the
    // class's WebSocket handlers have their @Gateway declaration.
    if (gateway !== undefined) {
      const websocket = requireCapability<IWebSocketService>(
        ctx,
        CAPABILITIES.WEBSOCKET,
        'WebSocketPlugin',
        target,
        'gateway',
      );
      const events = gatewayEventsByTarget.get(target) ?? new Map<string, string>();
      const handlers: WebSocketHandlers = {};
      // A null prototype: `eventHandlers[event] = handler` with `event` equal
      // to `__proto__` would otherwise set the prototype instead of creating
      // an own property, and `@OnMessage('__proto__')` would silently register
      // nothing. Every declared event is an own key here, however it spells.
      const eventHandlers: Record<string, WebSocketEventHandler> = Object.create(null) as Record<
        string,
        WebSocketEventHandler
      >;
      for (const [event, handler] of events) {
        const method = methodOf(instance, target, handler);
        // Resolved in the pre-pass, once per method (not once per event).
        const behaviors = behaviorsByTarget.get(target)?.get(handler) ?? NO_BEHAVIORS;
        eventHandlers[event] = async (connection, data) => {
          // A behaviour that answers without calling `next()` means the method
          // never ran, and the service must not reply on its behalf: the marker
          // is what tells the two apart from a method that resolved nothing.
          let ran = false;
          let result: unknown;
          await composeBehaviorChain<IngressContext<unknown>, unknown>(
            { kind: 'websocket', name: `${gateway.path}#${event}`, payload: data },
            behaviors,
            async () => {
              ran = true;
              result = await method(connection, data);
              return result;
            },
          );
          return ran ? result : NO_ACKNOWLEDGEMENT;
        };
      }
      if (events.size > 0) handlers.events = eventHandlers;
      for (const entry of websocketEntries) {
        // Named events were registered above, one per event.
        if (entry.kind === 'websocket-event') continue;
        const method = methodOf(instance, target, entry.handler);
        // Resolved in the pre-pass, once per method.
        const behaviors = behaviorsByTarget.get(target)?.get(entry.handler) ?? NO_BEHAVIORS;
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

    if (entries.some(isGrpcServiceEntry) || entries.some(isGrpcMethodEntry)) {
      registerGrpcService(ctx, grpcServiceOwners, target, entries, instance);
    }
  }
}
