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
  // Read where the app would too: the environment, loaded from .env by the
  // start script. Passed explicitly so the key's source is visible here.
  const auditIntegrityKey = runtime.env['AUDIT_INTEGRITY_KEY'];
  const app = await createApp(
    undefined,
    auditIntegrityKey === undefined ? {} : { auditIntegrityKey },
  );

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
    // The sealed file and its key are separate: `npm run setup` creates both,
    // and the key goes into .env, never the file. A file whose key is lost
    // cannot be opened, so deleting it is the way to start over.
    console.error(
      'Run `npm run setup` to create config/credentials.json and the .env ' +
        'that holds SETU_CREDENTIALS_KEY. If the file already exists, it cannot ' +
        'be opened without its key: restore SETU_CREDENTIALS_KEY in .env, or ' +
        'delete config/credentials.json, remove the SETU_CREDENTIALS_KEY line ' +
        'from .env (keep AUDIT_INTEGRITY_KEY) and run setup again.',
    );
  }
  return runtime.exit(1);
});
await startup;
