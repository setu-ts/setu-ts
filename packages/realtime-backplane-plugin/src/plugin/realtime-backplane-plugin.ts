/**
 * RealtimeBackplanePlugin — registers an `IRealtimeBackplane` under
 * `CAPABILITIES.REALTIME_BACKPLANE`.
 *
 * @module
 * @since 0.2.0
 */

import type {
  HealthCheckResult,
  IPlugin,
  IPluginContext,
  IRealtimeBackplane,
  IRealtimeDiagnosticsSource,
  RealtimeLinkChange,
} from '@setu-ts/common';
import {
  callbackAnswers,
  CAPABILITIES,
  compileRealtimeDiagnosticsAlias,
  createConnectionErrorReporter,
  createRealtimeHandlerErrorReporter,
  createCachedProbe,
  createRealtimeObservationCollector,
  observeCallback,
  PLUGIN_PRIORITY,
  resolveProbeTiming,
} from '@setu-ts/common';
import {
  attachRealtimeObserver,
  detachRealtimeObserver,
} from '../diagnostics/realtime-observations.ts';
import type { RealtimeBackplanePluginOptions } from '../interfaces/index.ts';
import { DEFAULT_TOPIC } from '../interfaces/index.ts';
import { checkBackplaneOptions } from '../options.ts';
import { createBackplane } from '../transports/backplane-factory.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'realtime-backplane-plugin';

/**
 * Creates the RealtimeBackplanePlugin.
 *
 * Registers a transport under `CAPABILITIES.REALTIME_BACKPLANE`, which the
 * WebSocket and SSE plugins resolve **optionally** — so adding this plugin is
 * what turns their in-process rooms and channels into cluster-wide ones, and
 * removing it returns them to in-process behavior with no code change.
 *
 * Its priority is above normal so the transport is connected before the
 * consumers register and subscribe.
 *
 * @example
 * ```typescript
 * import { RealtimeBackplanePlugin } from '@setu-ts/realtime-backplane-plugin';
 *
 * app.register(RealtimeBackplanePlugin({
 *   transport: 'redis',
 *   url: 'redis://localhost:6379',
 * }));
 * app.register(WebSocketPlugin());
 * ```
 * @param options - Transport configuration; defaults to the in-process
 * `'memory'` transport
 * @returns The plugin instance
 * @throws {TypeError} When an option has the wrong type, the transport is unknown, or a
 *   custom `instance` or a Redis client lacks a method
 * @throws {RangeError} When a time is out of its range
 * @throws {Error} When the Redis options name no usable connection
 * @since 0.2.0
 */
export function RealtimeBackplanePlugin(
  options: RealtimeBackplanePluginOptions = { transport: 'memory' },
): IPlugin {
  checkBackplaneOptions(options);
  // M98l: validated here, before any application exists. The `'custom'` arm
  // carries no `diagnostics` option: its transport is never observed.
  const diagnosticsOption = options.transport === 'custom' ? undefined : options.diagnostics;
  const diagnosticsAlias =
    diagnosticsOption === undefined ? null : compileRealtimeDiagnosticsAlias(diagnosticsOption);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    provides: [CAPABILITIES.REALTIME_BACKPLANE],
    // Resolved by the messaging arm; absent for every other transport.
    optionalDependencies: [CAPABILITIES.MESSAGING],
    priority: PLUGIN_PRIORITY.HIGH,

    async register(ctx: IPluginContext): Promise<void> {
      // M70n X3-4: the plugin that knows its transport is the one that reports
      // it. A `'memory'` backplane is a real single-process transport — frames
      // never cross a process boundary — so behind more than one replica its
      // fan-out looks like partial delivery rather than an error. Said once at
      // register (the fact is fixed for the application's lifetime), and
      // suppressible with `localNotice: false` like the consumers'
      // `scalingNotice` opt-outs. Non-memory transports fan out already.
      // Both arms of the disjunct narrow `options` to `MemoryBackplaneOptions`,
      // the only arm that carries `localNotice`.
      if (
        (options.transport === undefined || options.transport === 'memory') &&
        options.localNotice !== false
      ) {
        ctx.logger?.info(
          "realtime-backplane: transport is 'memory' — frames fan out only within this " +
            "process. Configure transport 'redis' or 'messaging' to broadcast across replicas.",
        );
      }

      // Said once at register (the fact is fixed for the application's
      // lifetime): without a topic of its own, this application shares its
      // rooms and channels with every application on the same server that
      // also stayed on the default topic. A topic set by hand — even to the
      // default text — is a deliberate choice and stays silent.
      if (
        (options.transport === 'redis' || options.transport === 'messaging') &&
        options.topic === undefined
      ) {
        ctx.logger?.warn(
          `realtime-backplane: no topic set — every application on the same server that ` +
            `uses the default topic '${DEFAULT_TOPIC}' shares its rooms and channels with ` +
            `this one. Set the topic option to a name of this application's own.`,
        );
      }

      // The redis arm's built connections report reconnect failures to the
      // logger (read at call time) unless the caller routed them elsewhere,
      // rather than being dropped.
      const resolved: RealtimeBackplanePluginOptions =
        options.transport === 'redis' && options.connectionErrorReporter === undefined
          ? {
              ...options,
              connectionErrorReporter: createConnectionErrorReporter({
                source: 'realtime-backplane-plugin: redis transport',
                logger: () => ctx.logger,
              }),
            }
          : options;
      const handlerReporter = createRealtimeHandlerErrorReporter({
        source: `realtime-backplane-plugin: ${options.transport ?? 'memory'} transport`,
        logger: () => ctx.logger,
        ...(options.transport !== 'custom' && options.onHandlerError !== undefined
          ? { onHandlerError: options.onHandlerError }
          : {}),
      });
      const backplane = createBackplane(
        resolved,
        ctx.services,
        ctx.runtime.uuid(),
        { ...handlerReporter, warn: (message) => ctx.logger?.warn(message) },
        () => ctx.runtime.now(),
      );

      let collector: ReturnType<typeof createRealtimeObservationCollector> | undefined = undefined;
      let removeLinkHandler: (() => void) | undefined;
      ctx.lifecycle.onClose(async () => {
        // First, so the transport's own closing is not logged as an outage. A
        // custom transport's function may throw; the transport still closes.
        observeCallback(
          () => removeLinkHandler?.(),
          () => undefined,
        );
        if (collector !== undefined) {
          detachRealtimeObserver(backplane);
          collector.close();
        }
        await backplane.close();
      });

      // Awaited, so the subscription is live before the first request and
      // before either consumer plugin registers its handler.
      await backplane.connect();
      if (ctx.signal?.aborted) return;

      ctx.services.register<IRealtimeBackplane>(CAPABILITIES.REALTIME_BACKPLANE, backplane);

      // Log the link state of the transport, whichever arm built it — a
      // transport that cannot know its link omits the member and stays
      // silent. A custom transport's subscription may misbehave, so both the
      // registration and every handler call are guarded. The close hook above
      // removes the handler before it closes the transport.
      if (typeof backplane.onLinkChange === 'function') {
        let reported: boolean | undefined;
        try {
          removeLinkHandler = backplane.onLinkChange((change: RealtimeLinkChange) => {
            observeCallback(
              () => {
                // A misbehaving transport may hand over anything; only a
                // readable change is logged.
                if (typeof change !== 'object' || change === null) return;
                const connected = (change as Partial<RealtimeLinkChange>).connected;
                if (typeof connected !== 'boolean' || connected === reported) return;
                reported = connected;
                if (connected) {
                  ctx.logger?.info(
                    'realtime-backplane: backplane link restored — frames reach the other ' +
                      'instances again. Frames sent while the link was lost are gone.',
                  );
                } else {
                  ctx.logger?.warn(
                    'realtime-backplane: backplane link lost — frames published now do not ' +
                      'reach the other instances until it is restored.',
                  );
                }
              },
              () => undefined,
            );
          });
        } catch {
          // The transport refused the subscription; the log line is lost, the
          // transport itself is unaffected.
        }
      }

      // M98l: one realtime source as a MULTI provider, describing THIS
      // transport only. A backplane has no gauges. Opted out (and always on
      // the `'custom'` arm), the collector is inert and nothing is attached.
      collector = createRealtimeObservationCollector({
        kind: 'backplane',
        alias: diagnosticsAlias,
        clock: () => ctx.runtime.hrtime(),
      });
      if (collector.enabled) {
        attachRealtimeObserver(backplane, collector);
      }
      ctx.services.register<IRealtimeDiagnosticsSource>(
        CAPABILITIES.REALTIME_DIAGNOSTICS,
        collector.source,
        { multi: true },
      );

      const healthAnswers = callbackAnswers(PLUGIN_NAME, 'isHealthy', () => ctx.logger);
      const probe = createCachedProbe<boolean | 'unknown'>({
        // A custom transport may answer anything; no answer means unknown.
        probe: async () => {
          const answer: unknown = await backplane.isHealthy?.();
          return answer === undefined ? 'unknown' : healthAnswers.yesNo(answer, false);
        },
        fallback: 'unknown',
        ttlMs: 5000,
        timeoutMs: 2000,
        ...resolveProbeTiming(ctx.runtime),
      });
      ctx.health.register('realtime-backplane', async (): Promise<HealthCheckResult> => {
        // Shared fan-out faults stay in data: determineStatusCode withdraws
        // every non-up replica, while local request delivery still works.
        // A transport without isHealthy reports unknown reachability.
        const reachable = await probe();
        return {
          status: 'up',
          data: {
            transport: options.transport ?? 'memory',
            origin: backplane.origin,
            reachable,
          },
        };
      });
    },
  };
}
