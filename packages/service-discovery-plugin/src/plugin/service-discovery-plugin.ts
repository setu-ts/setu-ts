/**
 * `ServiceDiscoveryPlugin` — registers an {@linkcode IServiceDiscovery} under
 * `CAPABILITIES.SERVICE_DISCOVERY`.
 *
 * @module
 */
import type {
  HealthCheckResult,
  IPlugin,
  IPluginContext,
  IServiceDiscovery,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  createConnectionErrorReporter,
  describeError,
  PLUGIN_PRIORITY,
} from '@setu-ts/common';
import type { DiscoveryProvider, SelfRegistration } from '../interfaces/index.ts';
import type { ServiceDiscoveryPluginOptions } from '../options.ts';
import { resolveOptions } from '../options.ts';
import { createProvider } from '../providers/provider-factory.ts';
import { createWarnBudget } from './warn-budget.ts';
import { ServiceDiscoveryService } from '../services/service-discovery-service.ts';
import { SelfRegistrationNotSupportedError } from '../errors.ts';
import { isMissingFile, TOKEN_PATH } from '../providers/kubernetes-provider.ts';
import { VERSION } from '../version.ts';

/** Plugin name — matches the package name without the scope. */
const PLUGIN_NAME = 'service-discovery-plugin';

/**
 * Creates the service discovery plugin.
 *
 * Kubernetes without an explicit token checks the projected token path once at
 * registration and warns when absent, naming token and apiServer for use outside a pod.
 *
 * @example Static instances with failover from reported outcomes
 * ```typescript
 * app.register(ServiceDiscoveryPlugin({
 *   provider: 'static',
 *   services: {
 *     billing: [
 *       { host: '10.0.0.1', port: 8080 },
 *       { host: '10.0.0.2', port: 8080 },
 *     ],
 *   },
 * }));
 * ```
 * @example Consul, advertising this instance
 * ```typescript
 * app.register(ServiceDiscoveryPlugin({
 *   provider: 'consul',
 *   address: 'http://127.0.0.1:8500',
 *   selfRegistration: { serviceName: 'orders', address: '10.0.0.7', port: 3000 },
 * }));
 * ```
 * @param options - Provider arm and its configuration
 * @returns The plugin instance
 * @since 0.2.0
 */
export function ServiceDiscoveryPlugin(options: ServiceDiscoveryPluginOptions): IPlugin {
  // Resolved eagerly so a contradictory configuration fails at construction
  // rather than at the first resolve.
  const resolved = resolveOptions(options);

  return {
    name: PLUGIN_NAME,
    version: VERSION,
    optionalDependencies: ['logger'],
    provides: [CAPABILITIES.SERVICE_DISCOVERY],
    priority: PLUGIN_PRIORITY.NORMAL,

    register(ctx: IPluginContext): void | Promise<void> {
      const provider = buildProvider(options, resolved, ctx);
      const registration = resolved.selfRegistration;

      if (registration !== undefined && typeof provider.registerSelf !== 'function') {
        throw new SelfRegistrationNotSupportedError(options.provider);
      }

      // M139f X10-3: a probe failure's reason reaches the log once per outage
      // (`warn`), repeats at `debug`, and the recovery at `info`.
      const reporter = createConnectionErrorReporter({
        source: `service-discovery-plugin: ${provider.kind}`,
        logger: () => ctx.logger,
      });
      // One shared budget caps the warn lines of names with no non-empty list
      // (possibly taken from requests); a name with a list always warns.
      const resolveLogger = createWarnBudget(
        () => ctx.logger,
        () => ctx.runtime.hrtime(),
        `service-discovery-plugin: ${provider.kind} resolve`,
      );
      const service = new ServiceDiscoveryService(
        provider,
        ctx.runtime,
        resolved,
        reporter,
        (serviceName, warm) =>
          createConnectionErrorReporter({
            source: `service-discovery-plugin: ${provider.kind} resolve '${serviceName}'`,
            logger: warm ? () => ctx.logger : resolveLogger,
          }),
        (serviceName, error) =>
          ctx.logger?.warn(`service-discovery-plugin: watch listener for '${serviceName}' failed`, {
            serviceName,
            error: describeError(error),
          }),
      );
      ctx.services.register<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY, service);

      if (registration !== undefined) {
        // Bootstrap runs BEFORE listen(), so the instance is advertised a
        // moment before its socket is bound. On Consul that is safe because the
        // mandatory health check keeps it critical until the check passes, and
        // every read filters on passing instances; a custom registerSelf must
        // apply registration.check itself for the same guarantee.
        ctx.lifecycle.onBootstrap(async () => {
          const registering = provider.registerSelf?.(registration);
          // onStopping — NOT onShutdown — so the deregistration propagates while
          // the application is still serving normally. Later, callers would be
          // routed at an instance that refuses requests for up to one check
          // interval on every rolling deploy. Registered here because a start
          // that fails earlier has announced nothing to take back.
          ctx.lifecycle.onStopping(async () => {
            // A cancelled start leaves the registration running; one that
            // arrives after the deregistration would stay in the registry.
            await registering?.catch(() => {});
            await deregister(provider, registration, ctx, resolved.selfRegistration?.drainDelayMs);
          });
          await registering;
        });
      }

      // M70c: the indicator composes three facts. `everResolved` is `false`
      // until the first successful provider read (so a backend that was never
      // reached is `down`, not `up` — the X10-3 case the old comment hid);
      // `degraded` means a warm name's last read failed or an empty answer is held
      // during its grace. `isHealthy()` is the provider probe or DNS's last lookup
      // outcome, read through the same 5 s cache. Never resolved AND not reachable is
      // `down`; otherwise `up`. A serving warm cache stays in rotation while
      // the shared backend failure remains visible in data.
      const discoveryIndicator = async (): Promise<HealthCheckResult> => {
        const reachable = await service.isHealthy();
        const everResolved = service.everResolved;
        const degraded = service.degraded;
        const status = !everResolved && !reachable ? 'down' : 'up';
        return {
          status,
          data: {
            provider: service.providerKind,
            cachedServices: service.cachedServices,
            watchedServices: service.watchedServices,
            ejectedInstances: service.ejectedInstances,
            degraded,
            staleForMs: service.staleForMs,
            reachable,
            everResolved,
          },
        };
      };
      ctx.health.register('service-discovery', discoveryIndicator);

      ctx.lifecycle.onClose(() => {
        service.close();
      });

      if (options.provider === 'kubernetes' && options.token === undefined) {
        // The provider factory has already required fs on this arm. Check once
        // at startup; token rotation and reads remain the provider's responsibility.
        return ctx.runtime.fs!.stat(TOKEN_PATH).then(
          () => {},
          (error: unknown) => {
            // Only an absent file means "not in a pod"; any other stat failure
            // is left to the provider's own read, which reports it as it happens.
            if (!isMissingFile(error)) return;
            ctx.logger?.warn(
              `Cannot inspect Kubernetes token file ${TOKEN_PATH}; set the token and apiServer options outside a pod.`,
            );
          },
        );
      }
    },
  };
}

/** Narrows the option union so each overload of `createProvider` is used. */
function buildProvider(
  options: ServiceDiscoveryPluginOptions,
  resolved: ReturnType<typeof resolveOptions>,
  ctx: IPluginContext,
): DiscoveryProvider {
  switch (options.provider) {
    case 'static':
      return createProvider(options, resolved, ctx.runtime);
    case 'consul':
      return createProvider(options, resolved, ctx.runtime);
    case 'kubernetes':
      return createProvider(options, resolved, ctx.runtime);
    case 'dns':
      return createProvider(options, resolved, ctx.runtime);
    default:
      return createProvider(options, resolved, ctx.runtime);
  }
}

/**
 * Deregisters, then holds the drain window open.
 *
 * Failures are logged and swallowed: rethrowing would turn a best-effort
 * cleanup into a failed `stop()`.
 */
async function deregister(
  provider: DiscoveryProvider,
  registration: SelfRegistration,
  ctx: IPluginContext,
  drainDelayMs: number | undefined,
): Promise<void> {
  try {
    await provider.deregisterSelf?.(registration);
  } catch (error) {
    ctx.logger?.warn('service-discovery: deregistration failed', {
      error: describeError(error),
    });
    return;
  }

  if (drainDelayMs !== undefined && drainDelayMs > 0) {
    // Callers holding a stale instance list keep sending traffic for a moment
    // after the registry forgets this instance; this window serves them
    // normally instead of refusing them.
    await new Promise<void>((resolve) => {
      ctx.runtime.setTimeout(() => resolve(), drainDelayMs);
    });
  }
}
