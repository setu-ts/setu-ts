/**
 * Registers the ONE guarded fetch every webhook delivery POSTs through,
 * built from `runtime.createGuardedFetch` at startup (plan §3.9).
 *
 * The delivery job and the receiver are the only senders, and both resolve
 * the same instance, so the bounds (`timeoutMs`) and the trusted origins are
 * application-wide facts, not per-call choices. On a runtime without the
 * factory (Cloudflare Workers) the application refuses to start with a named
 * error — delivering to tenant-supplied URLs unguarded is the one outcome
 * this example must not have.
 *
 * @module
 */
import { CAPABILITIES } from '@setu-ts/common';
import { createCapabilityToken } from '@setu-ts/common';
import type { GuardedFetch, IPlugin, IPluginContext } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { getConfigSection } from '@setu-ts/config-plugin';
import { DELIVERY_TIMEOUT_MS, WEBHOOKS_CONFIG, parseTrustedOrigins } from '../modules/config.ts';

/** Capability token the guarded fetch is registered under. */
export const WEBHOOKS_FETCH = createCapabilityToken('webhooks.guarded-fetch');

/**
 * Thrown at startup when the runtime offers no guarded fetch (Workers) and
 * the application was not handed one to test with.
 */
export class GuardedFetchUnavailableError extends Error {
  override readonly name = 'GuardedFetchUnavailableError';

  constructor() {
    super(
      'webhooks needs runtime.createGuardedFetch to deliver to tenant-supplied URLs; ' +
        'this runtime does not offer it (Cloudflare Workers), and delivering unguarded is refused',
    );
  }
}

/** Options for {@linkcode WebhooksFetchPlugin}. */
export interface WebhooksFetchPluginOptions {
  /**
   * A guarded fetch to register instead of building one from the runtime.
   * Tests inject a fake here, where the network is not the subject; production
   * wiring omits it.
   */
  readonly fetch?: GuardedFetch;
}

/**
 * Builds the delivery guarded fetch from the runtime: 15 s per attempt, the
 * configured trusted origins. This is the startup path that fails on a
 * runtime without the factory.
 *
 * @param runtime - The runtime services
 * @param trustedOrigins - Exact origins the guard reaches without the address check
 * @returns The guarded fetch
 * @throws {GuardedFetchUnavailableError} On a runtime without the factory
 * @throws {RangeError} When an origin is not an exact origin — the runtime's
 *   own refusal, naming the value
 */
export function buildGuardedFetch(
  runtime: IRuntimeServices,
  trustedOrigins: readonly string[],
): GuardedFetch {
  const guarded = runtime.createGuardedFetch?.({
    trustedOrigins,
    timeoutMs: DELIVERY_TIMEOUT_MS,
  });
  if (guarded === undefined) throw new GuardedFetchUnavailableError();
  return guarded;
}

/**
 * Builds and registers the delivery guarded fetch.
 *
 * @param options - A fetch to inject instead of the runtime's
 * @returns The plugin to pass to `createApplication({ plugins: [...] })`
 * @throws {GuardedFetchUnavailableError} On a runtime without the factory
 * @throws {RangeError} When `WEBHOOKS_TRUSTED_ORIGINS` holds a value that is
 *   not an exact origin — the runtime's own refusal, naming the value
 */
export function WebhooksFetchPlugin(options: WebhooksFetchPluginOptions = {}): IPlugin {
  return {
    name: 'webhooks-fetch',
    version: '0.1.0',
    provides: [WEBHOOKS_FETCH],
    dependencies: [CAPABILITIES.CONFIG],
    register(ctx: IPluginContext): void {
      if (options.fetch !== undefined) {
        ctx.services.register(WEBHOOKS_FETCH, options.fetch);
        return;
      }
      const config = ctx.services.get(CAPABILITIES.CONFIG);
      const trustedOrigins = parseTrustedOrigins(
        getConfigSection(config, WEBHOOKS_CONFIG).TRUSTED_ORIGINS,
      );
      ctx.services.register(WEBHOOKS_FETCH, buildGuardedFetch(ctx.runtime, trustedOrigins));
    },
  };
}
