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
  hasConnectionLinks,
  PLUGIN_PRIORITY,
  resolveRegistryEntry,
} from '@setu-ts/common';
import {
  attachRealtimeObserver,
  detachRealtimeObserver,
} from '../diagnostics/realtime-observations.ts';
import type {
  WebSocketPluginOptions,
  WebSocketRouteDefinition,
  WebSocketRouteEntry,
} from '../interfaces/index.ts';
import { resolveOptions, WebSocketService } from '../services/websocket-service.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'websocket-plugin';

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
 * @throws {Error} If `heartbeatMs` or `idleTimeoutMs` is negative, infinite or
 *   `NaN`, `heartbeatMs` is above 2^31-1, `idleTimeoutMs` is set without a
 *   `heartbeatMs` to sweep on,
 *   `allowedOrigins` holds an entry that is not an absolute http(s) origin, or
 *   `checkOrigin` is not a boolean, or `maxMessageBytes` is not a whole number
 *   from 0 to 2^31-1; refused when `WebSocketPlugin()` is called
 * @since 0.1.0
 */
export function WebSocketPlugin(options?: WebSocketPluginOptions): IPlugin {
  // Resolved eagerly so a contradictory configuration fails at construction,
  // not at the first upgrade.
  const resolved = resolveOptions(options);
  // M98l: validated here too, before any application exists.
  const diagnosticsAlias =
    options?.diagnostics === undefined
      ? null
      : compileRealtimeDiagnosticsAlias(options.diagnostics);

  // The registration arms are split ONCE, here at plugin construction, so
  // `register` and the `onInit` hook each read a single list (the M70d arm
  // pattern). Instance entries keep their pre-arm `register()` timing;
  // factories are resolved in `onInit`, the first phase at which the registry
  // holds every capability. Each factory carries the index it holds in the
  // DECLARED array, not its position among the factories: the index is the
  // only thing the error label has to point a developer at the failing entry,
  // and filtering first made it name a different — working — entry whenever
  // the two arms were mixed.
  const routes: readonly WebSocketRouteEntry[] = options?.routes ?? [];
  const behaviors: readonly (IIngressBehavior | RegistryFactory<IIngressBehavior>)[] =
    options?.behaviors ?? [];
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
        options?.scalingNotice !== false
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
      } else if (backplane === undefined && options?.scalingNotice !== false) {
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
        adapter.setUpgradeRouter?.(service.createUpgradeRouter(), {
          maxMessageBytes: resolved.maxMessageBytes,
        });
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
                ? resolveRegistryEntry(
                    entry,
                    ctx.services,
                    `WebSocketPlugin({ behaviors })[${index}]`,
                  )
                : entry,
            ),
          );
        });
      }
    },
  };
}
