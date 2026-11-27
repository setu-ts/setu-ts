/**
 * Child server for the per-runtime proof of the multipart `intent` fix (D18):
 * the runtime, kernel and react-router plugin all from source, a counting page
 * policy on `intent: 'delete'`, and an action that echoes the `intent` the
 * runtime's own `Request.formData()` reads. Prints `{"ready":true}` once
 * listening on the port given as the first argument. `POST /login` answers the
 * echoed intent; `GET /state` answers the cumulative policy count.
 *
 * @module
 */
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { CAPABILITIES } from '@setu-ts/common';
import type { ILogger, IPlugin, LogMetadata } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ReactRouterPlugin } from '../../src/index.ts';
import type { RouterContextKey } from '../../src/index.ts';
import { pagePolicyBuild } from './page-policy-build.ts';

/** One JSON line on stdout. */
function emit(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/** The cumulative count of `intent: 'delete'` policy runs. */
let policyCount = 0;

/**
 * Builds and starts the server. Exported for the in-process Node arm; the
 * bundled child process starts it via the main-module guard below.
 *
 * @param port - The port to listen on
 * @returns A handle whose `close` stops the application
 */
export async function start(port: number): Promise<{ close: () => Promise<void> }> {
  const line =
    (level: string) =>
    (msg: string, metadata?: LogMetadata): void =>
      emit({ level, msg, ...metadata });
  const logger: ILogger = {
    level: 'info',
    fatal: line('fatal'),
    error: line('error'),
    warn: line('warn'),
    info: line('info'),
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  const loggerPlugin: IPlugin = {
    name: 'json-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register(ctx) {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };

  // The routes manifest the policy selector matches against; the fake handler
  // below ignores the route modules' own action, so the probe records nothing.
  const build = pagePolicyBuild('/', {
    middleware: [],
    actions: [],
    errors: [],
    emptyDocument: true,
  });

  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      loggerPlugin,
      ReactRouterPlugin({
        serverBuild: build,
        pagePolicies: {
          'routes/login': {
            // A pass-through counting policy: it records the run and lets the
            // action proceed, so the response still echoes the intent.
            middleware: [
              (_ctx, next) => {
                policyCount += 1;
                return next();
              },
            ],
            intent: 'delete',
          },
        },
        loadRequestHandler: () =>
          Promise.resolve({
            handler: async (request: Request) => {
              // The runtime's own parser — the one the real action uses — reads
              // the intent. This is the value the policy must agree with.
              const form = await request.formData();
              const intent = form.get('intent');
              return new Response(
                JSON.stringify({ intent: typeof intent === 'string' ? intent : null }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            },
            createLoadContext: () => {
              const store = new Map<string, unknown>();
              return {
                set: <T>(key: RouterContextKey<T>, value: T) => {
                  store.set(key as unknown as string, value);
                },
                get: <T>(key: RouterContextKey<T>): T =>
                  (store.get(key as unknown as string) as T | undefined) ??
                  (key.defaultValue as T),
              };
            },
            pageRoutes: {
              build: () => build,
              matchRoutes: () => [{ route: { id: 'routes/login' } }],
            },
          }),
      }),
    ],
  });
  app.router.get('/state', (ctx) => ctx.response.json({ policyCount }));
  await app.start({ port, hostname: '127.0.0.1' });
  emit({ ready: true });
  return { close: () => app.stop() };
}

// Run as the main module (the bundled Bun and Deno child processes).
const isMain =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  void start(Number(process.argv[2]));
}
