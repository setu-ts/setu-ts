/* eslint-disable no-console -- the development entry reports startup and shutdown failures. */
import * as vite from 'vite';
import {
  createRequestHandler,
  matchRoutes,
  RouterContextProvider,
  type ServerBuild,
} from 'react-router';
import { CAPABILITIES, describeError, type ILogger, type IRuntimeServices } from '@setu-ts/common';
import { StartCancelledError } from '@setu-ts/kernel';
import { viteDevExternals } from '@setu-ts/react-router-plugin';
import { createRuntimeServices } from '@setu-ts/runtime';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createApp } from './setu.config.ts';
import { seedProducts } from './src/modules/products/products.seed.ts';
import { frameworkPackages, workspaceLibraries } from './vite.config.ts';

// On Node, exit() drops output still queued for a pipe, so give stdout up to 2 s to drain.
async function flushOutput(): Promise<void> {
  process.stdout.on('error', () => {});
  await Promise.race([
    new Promise<void>((resolve) => process.stdout.write('', () => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
  ]).catch(() => {});
}

/**
 * Development server: React Router with hot module replacement.
 *
 * Vite serves the route modules and the client graph; the application still
 * owns the port, the plugins and every non-page route. Client URLs are
 * namespaced under `/__vite/` so one proxy route reaches Vite without
 * colliding with application routes. Production does not use this file: the
 * production entry runs the built output.
 */
const BASE = '/__vite/';
const runtime: IRuntimeServices = createRuntimeServices();
const port = Number(runtime.env.PORT || '3000');
const vitePort = Number(runtime.env.VITE_PORT || '5173');
// This machine only. DEV_HOST=0.0.0.0 opens the port to a network you trust.
const hostname = runtime.env.DEV_HOST || '127.0.0.1';

// A file module always has a directory; the fallback only satisfies the type.
const root = import.meta.dirname ?? '.';

const ownListeners = new Set(process.listeners('SIGTERM'));
let server: vite.ViteDevServer | undefined;
let listening = false;
try {
  server = await vite.createServer({
    root,
    configFile: `${root}/vite.config.ts`,
    base: BASE,
    // Vite's own port for the HMR socket on every runtime, never the app port:
    // the app-port upgrade failed on Node and Deno and reloaded the page on Bun
    // (X85-2, X85-3). An explicit host also makes strictPort refuse a second
    // server: unhosted, one bound IPv4 and the other IPv6, and both started.
    server: {
      host: '127.0.0.1',
      port: vitePort,
      strictPort: true,
      hmr: { host: 'localhost', port: vitePort, clientPort: vitePort },
    },
    plugins: [
      viteDevExternals({
        packages: [...frameworkPackages, ...workspaceLibraries],
        // Resolve with the runtime: routes share this entry's module and context-key identity.
        resolve: (specifier) => import.meta.resolve(specifier),
      }),
    ],
  });
  listening = true;
  await server.listen();
} catch (error: unknown) {
  await server?.close();
  if (listening) {
    console.error(
      `Startup failed: Vite could not listen on ${vitePort} (VITE_PORT): ${describeError(error)}`,
    );
    console.error('If the port is taken, choose another VITE_PORT in the environment.');
  } else console.error(`Startup failed: ${describeError(error)}`);
  await flushOutput();
  runtime.exit(1);
}

const viteServer = server;
// Vite answers SIGTERM by exiting the process before the application has stopped.
// The stop listeners below close both. A SIGTERM listener that a Vite plugin adds
// while Vite starts is removed too.
for (const listener of process.listeners('SIGTERM')) {
  if (!ownListeners.has(listener)) process.off('SIGTERM', listener);
}

// Allows what Vite allows on its own port: localhost, an IP address, or a name in
// server.allowedHosts (vite.config.ts), where '.example.test' covers subdomains.
function isAllowedHost(host: string): boolean {
  const allowed = viteServer.config.server.allowedHosts ?? [];
  if (allowed === true || host === 'localhost' || host.endsWith('.localhost')) return true;
  // A URL writes an IPv4 host as four numbers and an IPv6 host in brackets.
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return true;
  return allowed.some((name) =>
    name.startsWith('.') ? host === name.slice(1) || host.endsWith(name) : host === name,
  );
}

// Re-read on every request, so an edited route is served without a restart.
const loadServerBuild = async (): Promise<ServerBuild> =>
  (await viteServer.ssrLoadModule('virtual:react-router/server-build')) as ServerBuild;

// Creation, route registration and start share one failure path: one masked
// line, Vite closed, exit 1 — as main.ts does. The default printer would dump a
// malformed REDIS_URL, password included, and leave Vite running.
async function boot() {
  const app = await createApp(undefined, undefined, {
    mode: 'development',
    // public/ holds this directory, so its files are served as they are in production.
    assetsDir: './public/assets',
    loadRequestHandler: (_path, mode) => {
      const handler = createRequestHandler(loadServerBuild, mode);
      return Promise.resolve({
        handler: (request, loadContext) => handler(request, loadContext as RouterContextProvider),
        // From the same react-router module as the handler: React Router checks
        // the context with instanceof.
        createLoadContext: () => new RouterContextProvider(),
        pageRoutes: { build: loadServerBuild, matchRoutes },
      });
    },
  });

  app.middleware.add(
    (ctx, next) => {
      const host = new URL(ctx.request.url).hostname;
      if (isAllowedHost(host)) return next();
      ctx.response
        .status(403)
        .text(`Host ${JSON.stringify(host)} is not in server.allowedHosts (vite.config.ts).`);
      return Promise.resolve();
    },
    { priority: -1, name: 'development-hosts' },
  );

  app.router.get(`${BASE}*`, async (ctx) => {
    const url = new URL(ctx.request.url);
    const upstream = await fetch(`http://localhost:${vitePort}${url.pathname}${url.search}`, {
      headers: ctx.request.headers,
    });
    ctx.response.status(upstream.status);
    for (const [key, value] of upstream.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower !== 'content-encoding' && lower !== 'content-length') {
        ctx.response.appendHeader(key, value);
      }
    }
    return upstream.body === null ? ctx.response.text('') : ctx.response.stream(upstream.body);
  });

  // Installed before start(), so a stop signal can cancel a start that never
  // finishes. The logger is resolved at signal time: it exists only after
  // createApp(), and a project without LoggerPlugin has none.
  let stopRequested = false;
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    runtime.onSignal?.(signal, () => {
      if (stopRequested) return;
      stopRequested = true;
      const logger = app.services.has(CAPABILITIES.LOGGER)
        ? app.services.get<ILogger>(CAPABILITIES.LOGGER)
        : undefined;
      // Both are stopped even when one fails; any failure exits 1, like main.ts.
      void Promise.allSettled([app.stop(), viteServer.close()]).then(async (results) => {
        // Let the startup catch report cancellation before exiting.
        await startup;
        const failures = results.filter((result) => result.status === 'rejected');
        for (const failure of failures) {
          logger?.error('Graceful shutdown failed', { error: failure.reason });
        }
        await flushOutput();
        runtime.exit(failures.length === 0 ? 0 : 1);
      });
    });
  }

  await app.start({ port, hostname, drainTimeoutMs: 10_000 });
  // The same seed as main.ts, after start() connects the database.
  await seedProducts(app.services.get<IDatabaseService>(CAPABILITIES.DATABASE));
  console.log(`Listening on http://localhost:${port}/`);
  return app;
}

const startup = boot().catch(async (error: unknown) => {
  if (error instanceof StartCancelledError) {
    // A stop signal ended startup on purpose; the shutdown listener exits 0.
    console.info('Startup cancelled by a stop signal.');
    return;
  }
  console.error(`Startup failed: ${describeError(error)}`);
  await viteServer.close();
  await flushOutput();
  return runtime.exit(1);
});
await startup;
