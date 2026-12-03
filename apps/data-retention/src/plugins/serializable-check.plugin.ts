import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, IPluginContext, TimerHandle } from '@setu-ts/common';
import { UnsupportedIsolationLevelError } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { STATE_CHANGE } from '../modules/verifications/verifications.service.ts';

/** How long startup waits for the probe before going on without its answer. */
export const PROBE_TIMEOUT_MS = 1_000;

/**
 * Refuses to start on a database that cannot run the `serializable`
 * transactions every hold change and every purge claim need.
 *
 * Once the plugins have registered, it opens one empty transaction with the
 * same options the state changes use ({@linkcode STATE_CHANGE}). A database
 * that refuses them with `UnsupportedIsolationLevelError` (a Drizzle bridge
 * without `withIsolationSupport()`, or an adapter that declares no
 * `serializable`) stops startup with that error, logged by name, instead of
 * the hold route answering every request with a 501 that names the adapter.
 * Any other failure of the probe is left alone: startup goes on as it would
 * without the check, and the health endpoints report the database. So is a
 * probe still waiting after {@linkcode PROBE_TIMEOUT_MS} (a database that
 * drops packets, or a pool with no connect timeout): the refusal is thrown
 * before any network call, so the wait never hides it.
 *
 * @returns The plugin to pass to `createApplication({ plugins: [...] })`
 */
export function SerializableCheckPlugin(): IPlugin {
  return {
    name: 'serializable-check',
    version: '0.1.0',
    dependencies: [CAPABILITIES.DATABASE, CAPABILITIES.LOGGER],
    register(ctx: IPluginContext): void {
      ctx.lifecycle.onInit(async () => {
        const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
        // Inside a promise, so a `transaction` that throws rather than
        // rejects is read the same way.
        const probe = Promise.resolve().then(() =>
          database.transaction(() => Promise.resolve(), STATE_CHANGE),
        );
        // A probe that outlives the wait settles unobserved; never unhandled.
        probe.catch(() => undefined);
        let timer: TimerHandle | undefined;
        const waited = new Promise<void>((resolve) => {
          timer = ctx.runtime.setTimeout(resolve, PROBE_TIMEOUT_MS);
        });
        try {
          await Promise.race([probe, waited]);
        } catch (error) {
          if (!(error instanceof UnsupportedIsolationLevelError)) return;
          ctx.services
            .get<ILogger>(CAPABILITIES.LOGGER)
            .error('data-retention needs serializable transactions; the database refused them', {
              error: error.name,
              adapter: error.adapter,
              level: error.level,
            });
          throw error;
        } finally {
          if (timer !== undefined) ctx.runtime.clearTimeout(timer);
        }
      });
    },
  };
}
