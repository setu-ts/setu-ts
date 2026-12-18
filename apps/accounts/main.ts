/* eslint-disable no-console -- an example entry reports its startup failure. */
import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError } from '@setu-ts/common';
import type { ILogger } from '@setu-ts/common';
import { CredentialsFileError } from '@setu-ts/secrets-plugin';

// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

// Report startup failures without dumping error properties that may carry secrets.
async function boot() {
  const app = await createApp();

  // Install before start() so a signal can cancel startup.
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      const stopping = app.stop();
      void stopping
        .then(async () => {
          // Let the startup catch report cancellation before exiting.
          await startup;
          runtime.exit(0);
        })
        .catch((error: unknown) => {
          if (logger !== undefined) logger.error('Graceful shutdown failed', { error });
          else console.error(`Graceful shutdown failed: ${describeError(error)}`);
          runtime.exit(1);
        });
    });
  }
  await app.start({ port: Number(runtime.env.PORT || '3000'), drainTimeoutMs: 10_000 });
  console.log(`Listening on http://localhost:${Number(runtime.env.PORT || '3000')}/`);
}

const startup = boot().catch((error: unknown) => {
  if (error instanceof StartCancelledError) {
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(`Startup failed: ${describeError(error)}`);
  if (error instanceof CredentialsFileError) {
    // The sealed file and its key are separate: `setu credentials init`
    // creates both, and the key goes into the environment, never the file.
    console.error(
      'Create config/credentials.json with `setu credentials init`, add JWT_SECRET, ' +
        'SIGNING_SECRET and SESSION_SECRET to it, and set SETU_CREDENTIALS_KEY ' +
        'to the key it wrote to .env.',
    );
  }
  return runtime.exit(1);
});
await startup;
