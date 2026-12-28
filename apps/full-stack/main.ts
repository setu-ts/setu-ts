/* eslint-disable no-console -- an example entry reports startup and shutdown failures. */
import * as serverBuild from './build/server/index.js';
import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { seedProducts } from './src/modules/products/products.seed.ts';

// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await createApp(undefined, undefined, { serverBuild });

  // Install before start() so a signal can cancel startup.
  let stopRequested = false;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      if (stopRequested) return;
      stopRequested = true;
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      const stopping = app.stop();
      void stopping
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          await flushOutput();
          runtime.exit(0);
        })
        .catch(async (error: unknown) => {
          if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
          else console.error(`Graceful shutdown failed: ${describeError(error)}`);
          await flushOutput();
          runtime.exit(1);
        });
    });
  }
  await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 });
  // Seeded after start(): the database plugin connects during the application's
  // own startup hooks, so before then there is no repository to write to.
  await seedProducts(app.services.get<IDatabaseService>(CAPABILITIES.DATABASE));
  console.log(`Listening on http://localhost:${Number(runtime.env.PORT || '3000')}/`);
}

const startup = boot().catch(async (error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(`Startup failed: ${describeError(error)}`);
  await flushOutput();
  return runtime.exit(1);
});
await startup;
