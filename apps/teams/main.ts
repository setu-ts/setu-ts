/* eslint-disable no-console -- an example entry reports its startup failure. */
import { createApp } from './setu.config.ts';
import { createRuntimeServices } from '@setu-ts/runtime';
import { StartCancelledError } from '@setu-ts/kernel';
import { CAPABILITIES, describeError, parseEnv } from '@setu-ts/common';
import type { ILogger, MailInterceptor } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { USERS_ENTITY } from './src/modules/entities.ts';
import type { User } from './src/modules/entities.ts';

// Built before the application, because the port is needed at start() and
// plugins do not register until then. Safe to hold alongside the application's
// own instance: runtime services are a stateless facade over platform globals.
const runtime = createRuntimeServices();

// The audit key is validated at plugin construction (factory time), before
// the config capability exists, so `.env` values must be in the environment
// before `createApp()` runs. Runtime environment wins over the file.
if (runtime.fs !== undefined && runtime.env['TEAMS_AUDIT_KEY'] === undefined) {
  try {
    const raw = await runtime.fs.readFile('.env');
    const fromFile = parseEnv(new TextDecoder().decode(raw));
    const writable = runtime.env as Record<string, string | undefined>;
    for (const [key, value] of Object.entries(fromFile)) {
      if (writable[key] === undefined) writable[key] = value;
    }
  } catch {
    // A missing .env is fine: every value can come from the environment.
  }
}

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
  // The example's mail goes to the 'log' provider, which prints the envelope
  // only. So a person running it can follow an invitation, this entry point
  // (never createApp, so tests and real deployments are unaffected) prints the
  // body of each outgoing letter. The body holds the single-use invitation
  // link: never do this with a real mail provider.
  const printLetter: MailInterceptor = (message) => {
    console.log(`[demo mail to ${String(message.to)}] ${message.text ?? ''}`);
    return message;
  };
  const app = await createApp(undefined, undefined, { interceptors: [printLetter] });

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
  console.log(`Listening on http://localhost:${Number(runtime.env.PORT || '3000')}/`);
  await seedDemoUsers(app);
}

/**
 * Seeds the three demo users (`ada`, `bo`, `cy`) once, when the database
 * holds no users: the example has no sign-up route, and a person running it
 * by hand needs principals to sign in as (`pnpm run token ada`).
 *
 * @param app - The started application
 */
async function seedDemoUsers(app: Awaited<ReturnType<typeof createApp>>): Promise<void> {
  const users = app.services
    .get<IDatabaseService>(CAPABILITIES.DATABASE)
    .getRepository<User>(USERS_ENTITY);
  if ((await users.count()) > 0) return;
  const now = createRuntimeServices().now();
  for (const user of [
    { id: 'ada', email: 'ada@example.com' },
    { id: 'bo', email: 'bo@example.com' },
    { id: 'cy', email: 'cy@example.com' },
  ] as const) {
    await users.create({ id: user.id, email: user.email, createdAt: now });
  }
  console.log('Seeded demo users: ada, bo, cy (ada@example.com, bo@example.com, cy@example.com).');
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
