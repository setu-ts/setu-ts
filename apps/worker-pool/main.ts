/* eslint-disable no-console -- an example entry reports its address and shutdown failures. */
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { createApp } from './setu.config.ts';

const runtime = createRuntimeServices();
const port = Number(process.argv[2] ?? 3000);

async function boot() {
  const app = createApp();
  // Without a handler, SIGTERM ends the process before `app.stop()` can run its shutdown hooks.
  // `onSignal` is absent where no signal can be caught (Windows). See docs/deployment.md.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      void app
        .stop()
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          runtime.exit(0);
        })
        .catch((error: unknown) => {
          console.error('Graceful shutdown failed:', error);
          runtime.exit(1);
        });
    });
  }
  await app.start({ hostname: '127.0.0.1', port, drainTimeoutMs: 10_000 });
  console.log(`Worker pool example listening on http://127.0.0.1:${port}/health`);
}

const startup = boot().catch((error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error('Startup failed:', error);
  return runtime.exit(1);
});
await startup;
