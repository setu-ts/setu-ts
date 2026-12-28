/**
 * SsePlugin — registers an `SseService` under `CAPABILITIES.SSE`.
 *
 * @module
 * @since 0.1.0
 */

import type {
  HealthCheckResult,
  IPlugin,
  IPluginContext,
  IRealtimeBackplane,
  IRealtimeDiagnosticsSource,
  ISseService,
} from '@setu-ts/common';
// IRuntimeServices type used via ctx.runtime (non-optional property)
import {
  CAPABILITIES,
  compileRealtimeDiagnosticsAlias,
  createRealtimeObservationCollector,
  hasConnectionLinks,
  PLUGIN_PRIORITY,
} from '@setu-ts/common';
import {
  attachRealtimeObserver,
  detachRealtimeObserver,
} from '../diagnostics/realtime-observations.ts';
import type { SsePluginOptions } from '../interfaces/index.ts';
import { resolveOptions, SseService } from '../services/sse-service.ts';
import { VERSION } from '../version.ts';

/** Plugin name. */
const PLUGIN_NAME = 'sse-plugin';

/**
 * Creates the SsePlugin.
 *
 * Registers an `ISseService` under `CAPABILITIES.SSE`. Single instance only
 * (duplicate registration throws at startup via the registry).
 *
 * @example
 * ```typescript
 * import { SsePlugin } from '@setu-ts/sse-plugin';
 *
 * app.register(SsePlugin({ heartbeatMs: 15000 }));
 * ```
 * @param options - Plugin configuration
 * @returns The plugin instance
 * @throws {TypeError} When `scalingNotice` is not a boolean
 * @throws {RangeError} When `heartbeatMs` or `retryMs` is not a whole number
 *   of milliseconds from 0 to 2147483647; refused when `SsePlugin()` is called
 * @since 0.1.0
 */
export function SsePlugin(options?: SsePluginOptions): IPlugin {
  // Read once here; the registration below uses only what the checks returned.
  const resolved = resolveOptions(options);
  const serviceOptions: SsePluginOptions = {
    // `0` is how an option object says that the heartbeat is off.
    heartbeatMs: resolved.heartbeatMs ?? 0,
    ...(resolved.retryMs === undefined ? {} : { retryMs: resolved.retryMs }),
  };
  // M98l: validated here, before any application exists.
  const diagnosticsAlias =
    options?.diagnostics === undefined
      ? null
      : compileRealtimeDiagnosticsAlias(options.diagnostics);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger', CAPABILITIES.REALTIME_BACKPLANE],
    provides: [CAPABILITIES.SSE],
    priority: PLUGIN_PRIORITY.NORMAL,

    async register(ctx: IPluginContext): Promise<void> {
      // Resolve runtime services from the context (mirror sibling plugins).
      const runtime = ctx.runtime; // IRuntimeServices (non-optional); cast was redundant

      // Optional: absent means channels broadcast in-process only, exactly as
      // before. `optionalDependencies` orders the backplane plugin ahead of
      // this one so its transport is connected by the time we subscribe.
      const backplane = ctx.services.has(CAPABILITIES.REALTIME_BACKPLANE)
        ? ctx.services.get<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE)
        : undefined;

      if (backplane === undefined && resolved.scalingNotice) {
        // Said once at startup because the alternative is silent: behind more
        // than one replica a channel broadcast reaches only the clients on this
        // process, which looks like partial delivery rather than an error.
        // The transport is named because the backplane plugin defaults to
        // 'memory', a single-process bus: registering it bare would silence this
        // line without fanning anything out.
        ctx.logger?.info(
          'sse: channels broadcast in-process only. Register RealtimeBackplanePlugin ' +
            "from @setu-ts/realtime-backplane-plugin with a 'redis' or " +
            "'messaging' transport to fan out across replicas.",
        );
      }

      // Build and register the SSE service, threading the real runtime in.
      const sseService = new SseService(serviceOptions, runtime, backplane, ctx.logger);
      ctx.services.register<ISseService>(CAPABILITIES.SSE, sseService);

      // M98l: one realtime source as a MULTI provider, describing THIS
      // service only; the gauge reader closes over this instance rather than
      // resolving the SSE token. Opted out, nothing is attached.
      const collector = createRealtimeObservationCollector({
        kind: 'sse',
        alias: diagnosticsAlias,
        clock: () => runtime.hrtime(),
        gauges: () => ({
          openConnections: sseService.connectionCount,
          groups: sseService.channelCount,
        }),
      });
      if (collector.enabled) {
        attachRealtimeObserver(sseService, collector);
      }
      ctx.services.register<IRealtimeDiagnosticsSource>(
        CAPABILITIES.REALTIME_DIAGNOSTICS,
        collector.source,
        { multi: true },
      );

      // Register health indicator (§3.9).
      ctx.health.register('sse', (): Promise<HealthCheckResult> =>
        Promise.resolve({
          status: 'up',
          data: {
            connections: sseService.connectionCount,
            // Rises for the life of the application (see
            // ISseService.channelCount) — a climbing count is the
            // operator-visible signal that channel names are being derived
            // from unbounded input. Only `onClose` lowers it, by discarding
            // every channel.
            channels: sseService.channelCount,
          },
        }),
      );

      // With per-stream links each stream hears the hub on its own; a shared
      // subscription as well would deliver every frame twice.
      const unsubscribe =
        backplane === undefined || hasConnectionLinks(backplane)
          ? undefined
          : await backplane.subscribe((frame) => {
              sseService.deliverRemoteFrame(frame);
            });

      // Register shutdown hook: close all connections and clear channels.
      ctx.lifecycle.onClose(() => {
        // Unsubscribed before closing connections so a frame arriving during
        // shutdown cannot reach a half-torn-down service. The backplane's own
        // transport is closed by the plugin that owns it.
        unsubscribe?.();
        // M98l: detached first, then closed (releasing the gauge reader).
        detachRealtimeObserver(sseService);
        collector.close();
        sseService.closeAll();
      });
    },
  };
}
