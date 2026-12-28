/* eslint-disable no-console -- an executable reports startup and shutdown failures on stderr. */
/**
 * The entry `build-sea.ts` bundles as CommonJS for Node's single executable.
 *
 * `main.ts` cannot be bundled directly: CommonJS has no top-level `await`.
 */
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { createApp } from './setu.config.ts';

// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

async function main(): Promise<void> {
  const runtime = createRuntimeServices();
  const port = Number(process.argv[2] ?? 3000);

  async function boot() {
    const app = createApp();
    // Without a handler, SIGTERM ends the process before `app.stop()` can run its shutdown hooks.
    // `onSignal` is absent where no signal can be caught (Windows). See docs/deployment.md.
    // Installed before start() so a signal can cancel startup.
    let stopRequested = false;
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      runtime.onSignal?.(signal, () => {
        if (stopRequested) return;
        stopRequested = true;
        void app
          .stop()
          .then(async () => {
            // Let the startup catch report cancellation before exiting.
            await startup;
            await flushOutput();
            runtime.exit(0);
          })
          .catch(async (error: unknown) => {
            console.error('Graceful shutdown failed:', error);
            await flushOutput();
            runtime.exit(1);
          });
      });
    }
    await app.start({ port, drainTimeoutMs: 10_000 });
  }

  const startup = boot().catch(async (error: unknown) => {
    if (error instanceof StartCancelledError) {
      console.info('Startup cancelled by a stop signal.');
      return;
    }
    console.error('Startup failed:', error);
    await flushOutput();
    return runtime.exit(1);
  });
  await startup;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
