/**
 * WebSocketPlugin — registers a {@linkcode WebSocketService} under
 * `CAPABILITIES.WEBSOCKET`.
 *
 * @module
 * @since 0.1.0
 */

import type {
  HealthCheckResult,
  IHttpAdapter,
  IIngressBehavior,
  IPlugin,
  IPluginContext,
  IRealtimeBackplane,
  IRealtimeDiagnosticsSource,
  IWebSocketService,
  RegistryFactory,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  compileRealtimeDiagnosticsAlias,
  createRealtimeObservationCollector,
  describeValueKind,
  hasConnectionLinks,
  optionChecks,
  PLUGIN_PRIORITY,
  resolveRegistryEntry,
} from '@setu-ts/common';
import {
  attachRealtimeObserver,
  detachRealtimeObserver,
} from '../diagnostics/realtime-observations.ts';
import type { WebSocketPluginOptions, WebSocketRouteDefinition } from '../interfaces/index.ts';
import { resolveRoute } from '../routing/ws-route-table.ts';
import { resolveOptions, WebSocketService } from '../services/websocket-service.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'websocket-plugin';

const checks = optionChecks('websocket-plugin');

/**
 * Reads `routes` or `behaviors`, which are lists; left out is an empty list.
 *
 * @param name - The option
 * @param value - The option as given
 * @returns The list
 * @throws {TypeError} When the value is not a list
 */
function readList<T>(name: 'routes' | 'behaviors', value: readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `websocket-plugin: '${name}' must be a list; received ${describeValueKind(value)}.`,
    );
  }
  return value;
}

/**
 * Checks one entry of `behaviors`: a declared one, or the one its factory
 * returned.
 *
 * @param behavior - The entry
 * @param index - Its index in the declared list
 * @returns The same entry
 * @throws {TypeError} When the entry has no `handle` method
 */
function checkBehavior(behavior: IIngressBehavior, index: number): IIngressBehavior {
  // A function that carries a `handle` method works and stays accepted.
  if (typeof behavior !== 'function') {
    checks.required.object(`behaviors[${index}]`, behavior);
  }
  checks.required.func(`behaviors[${index}].handle`, behavior.handle);
  return behavior;
}

/**
 * Creates the WebSocketPlugin.
 *
 * Registers an {@linkcode IWebSocketService} under `CAPABILITIES.WEBSOCKET`.
 * Single instance only — the kernel's plugin resolver throws at startup on a
 * duplicate name or a duplicate capability provider.
 *
 * The plugin resolves the application's {@linkcode IHttpAdapter} and installs
 * its upgrade router there. When the adapter implements no upgrade seam, the
 * service still registers (so one codebase deploys everywhere) but reports
 * `available: false` and fails `route()` with a `WebSocketUnavailableError`.
 *
 * @example
 * ```typescript
 * import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
 * import { CAPABILITIES, type IWebSocketService } from '@setu-ts/common';
 *
 * app.register(WebSocketPlugin({ heartbeatMs: 30_000, idleTimeoutMs: 90_000 }));
 *
 * const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
 * ws.route('/ws/chat', {
 *   onOpen: (conn) => ws.room('lobby').add(conn),
 *   onMessage: (conn, data) => ws.room('lobby').broadcast(data, { except: conn }),
 * });
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {Error} When `checkOrigin` is not a boolean, or `allowedOrigins` is
 *   not a list of absolute http(s) origins
 * @throws {TypeError} When `scalingNotice` is not a boolean,
 *   `heartbeatPayload` is not text, a number option is not a number, `routes`
 *   or `behaviors` is not a list, a declared route's path, handlers or
 *   options are not of their documented type, or a declared `behaviors`
 *   entry is no object with a `handle` method
 * @throws {RangeError} When `maxConnections`, `maxMessageBytes`, or `maxBufferedBytes` is not a
 *   whole number from 0 to 2^31-1, `heartbeatMs` or `idleTimeoutMs` is
 *   negative or not finite, or `heartbeatMs` is above 2^31-1
 * @throws {Error} When `idleTimeoutMs` is set without a `heartbeatMs` to
 *   sweep on. These refusals happen when `WebSocketPlugin()` is called. The
 *   result of a `routes` or `behaviors` factory is checked during `start()`.
 * @since 0.1.0
 */
export function WebSocketPlugin(options?: WebSocketPluginOptions): IPlugin {
  // Read once here, so a contradictory configuration fails at construction,
  // not at the first upgrade; the registration below uses only what the
  // checks returned.
  const resolved = resolveOptions(options);
  const scalingNotice = checks.boolean('scalingNotice', options?.scalingNotice) ?? true;
  // M98l: validated here too, before any application exists.
  const diagnosticsAlias =
    options?.diagnostics === undefined
      ? null
      : compileRealtimeDiagnosticsAlias(options.diagnostics);
  const routes = readList('routes', options?.routes);
  for (const [index, entry] of routes.entries()) {
    // A factory is resolved at `onInit`; a definition is checked here, the way
    // `route()` checks a route.
    if (typeof entry === 'function') continue;
    const where = `routes[${index}]`;
    const definition = checks.required.object(where, entry);
    resolveRoute(definition.path, definition.handlers, definition.options, where);
  }
  const behaviors = readList('behaviors', options?.behaviors);
  // Declared entries are checked HERE, in the plugin factory, before anything
  // is registered. A factory entry (a function) is checked when it is called
  // at `onInit`, right after it is resolved, so a wrong result still stops
  // the start.
  for (const [index, entry] of behaviors.entries()) {
    if (typeof entry !== 'function') checkBehavior(entry, index);
  }

  // The registration arms are split ONCE, here at plugin construction, so
  // `register` and the `onInit` hook each read a single list (the M70d arm
  // pattern). Instance entries keep their pre-arm `register()` timing;
  // factories are resolved in `onInit`, the first phase at which the registry
  // holds every capability. Each factory carries the index it holds in the
  // DECLARED array, not its position among the factories: the index is the
  // only thing the error label has to point a developer at the failing entry,
  // and filtering first made it name a different — working — entry whenever
  // the two arms were mixed.
  const routeInstances = routes.filter(
    (entry): entry is WebSocketRouteDefinition => typeof entry !== 'function',
  );
  const routeFactories = routes
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<WebSocketRouteDefinition>; index: number } =>
        typeof slot.entry === 'function',
    );
  const behaviorInstances = behaviors.filter(
    (entry): entry is IIngressBehavior => typeof entry !== 'function',
  );
  const behaviorFactories = behaviors
    .map((entry, index) => ({ entry, index }))
    .filter(
      (slot): slot is { entry: RegistryFactory<IIngressBehavior>; index: number } =>
        typeof slot.entry === 'function',
    );

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger', CAPABILITIES.REALTIME_BACKPLANE],
    provides: [CAPABILITIES.WEBSOCKET],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      const adapter = ctx.services.get<IHttpAdapter>(CAPABILITIES.HTTP_ADAPTER);
      const canUpgrade = typeof adapter.setUpgradeRouter === 'function';

      // Optional: absent means rooms broadcast in-process only, exactly as
      // before. `optionalDependencies` orders the backplane plugin ahead of
      // this one so its transport is connected by the time we subscribe.
      const backplane = ctx.services.has(CAPABILITIES.REALTIME_BACKPLANE)
        ? ctx.services.get<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE)
        : undefined;

      if (
        ctx.runtime.platform() === 'cloudflare-workers' &&
        (backplane === undefined || !hasConnectionLinks(backplane)) &&
        scalingNotice
      ) {
        // On Workers a client socket belongs to the request that accepted it,
        // so rooms need the Durable Object backplane's per-connection links;
        // the in-process fallback the line below describes does not exist here.
        ctx.logger?.info(
          'websocket: rooms on Cloudflare Workers need the Durable Object backplane. Register ' +
            "CloudflarePlugin({ durableObject: { binding: '<BINDING>' } }) from " +
            '@setu-ts/cloudflare-plugin; without it ws.room() throws and single-socket routes ' +
            'still work.',
        );
      } else if (backplane === undefined && scalingNotice) {
        // Said once at startup because the alternative is silent: behind more
        // than one replica a room broadcast reaches only the clients on this
        // process, which looks like partial delivery rather than an error.
        // The transport is named because the backplane plugin defaults to
        // 'memory', a single-process bus: registering it bare would silence this
        // line without fanning anything out.
        ctx.logger?.info(
          'websocket: rooms broadcast in-process only. Register RealtimeBackplanePlugin ' +
            "from @setu-ts/realtime-backplane-plugin with a 'redis' or " +
            "'messaging' transport to fan out across replicas.",
        );
      }

      // `ctx.logger` is undefined when no logger capability is registered;
      // `optionalDependencies` above is what orders the logger plugin ahead of
      // this one so it is resolvable here. Behavior instances are handed over
      // here; when factories exist, `onInit` replaces this list with the full
      // declared sequence before the application serves.
      const service = new WebSocketService(
        ctx.runtime,
        resolved,
        canUpgrade,
        ctx.logger,
        backplane,
        behaviorInstances,
      );
      ctx.services.register<IWebSocketService>(CAPABILITIES.WEBSOCKET, service);

      // M98l: every instance contributes one realtime source as a MULTI
      // provider (never claimed in `provides`, so the SSE and backplane
      // plugins' sources never collide). It describes THIS service only — a
      // later replacement of the websocket token is outside its coverage, and
      // the gauge reader closes over this instance rather than resolving the
      // token. Opted out, the collector is inert and nothing is attached.
      const collector = createRealtimeObservationCollector({
        kind: 'websocket',
        alias: diagnosticsAlias,
        clock: () => ctx.runtime.hrtime(),
        gauges: () => ({ openConnections: service.connectionCount, groups: service.roomCount }),
      });
      if (collector.enabled) {
        attachRealtimeObserver(service, collector);
      }
      ctx.services.register<IRealtimeDiagnosticsSource>(
        CAPABILITIES.REALTIME_DIAGNOSTICS,
        collector.source,
        { multi: true },
      );

      // Declared route INSTANCES register now, exactly as an imperative
      // `route()` call made before this arm existed.
      for (const definition of routeInstances) {
        service.route(definition.path, definition.handlers, definition.options);
      }

      if (canUpgrade) {
        // Installed once at registration; the router itself reads the live
        // route table, so routes added later are picked up without reinstalling.
        const limits = {
          maxMessageBytes: resolved.maxMessageBytes,
          maxBufferedBytes: resolved.maxBufferedBytes,
        };
        adapter.setUpgradeRouter?.(service.createUpgradeRouter(), limits);
      }

      ctx.health.register('websocket', (): Promise<HealthCheckResult> =>
        Promise.resolve({
          status: 'up',
          data: {
            available: service.available,
            connections: service.connectionCount,
            rooms: service.roomCount,
            routes: service.routeCount,
          },
        }),
      );

      // A request-bound service (Workers) receives through per-connection links
      // and never through the isolate-level subscription.
      const unsubscribe =
        backplane === undefined || service.isRequestBound
          ? undefined
          : await backplane.subscribe((frame) => {
              service.deliverRemoteFrame(frame);
            });

      ctx.lifecycle.onClose(() => {
        // Unsubscribed before closing connections so a frame arriving during
        // shutdown cannot reach a half-torn-down service. The backplane's own
        // transport is closed by the plugin that owns it.
        unsubscribe?.();
        // M98l: detached first, so the shutdown's own closes are not
        // observed, then closed — which also releases the gauge reader.
        detachRealtimeObserver(service);
        collector.close();
        service.closeAll();
      });

      // Factory entries resolve at `onInit` — the first phase at which the
      // registry holds every capability, and still before the application
      // serves. A throwing factory rejects `start()` naming the option and the
      // entry's DECLARED index. The hook is registered only when a factory is
      // configured: with instances alone there is nothing to resolve, so a
      // zero-factory configuration gains no lifecycle hook at all.
      if (routeFactories.length > 0 || behaviorFactories.length > 0) {
        ctx.lifecycle.onInit(() => {
          for (const slot of routeFactories) {
            const definition = resolveRegistryEntry(
              slot.entry,
              ctx.services,
              `WebSocketPlugin({ routes })[${slot.index}]`,
            );
            service.route(definition.path, definition.handlers, definition.options);
          }

          service.replaceIngressBehaviors(
            behaviors.map((entry, index) =>
              typeof entry === 'function'
                ? checkBehavior(
                    resolveRegistryEntry(
                      entry,
                      ctx.services,
                      `WebSocketPlugin({ behaviors })[${index}]`,
                    ),
                    index,
                  )
                : entry,
            ),
          );
        });
      }
    },
  };
}
