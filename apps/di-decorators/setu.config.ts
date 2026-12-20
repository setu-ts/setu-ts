import { CachePlugin } from '@setu-ts/cache-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin, createRuntimeServices } from '@setu-ts/runtime';
import { ValidationPlugin } from '@setu-ts/validation-plugin';
import { CountingStore } from './src/cache/counting-store.ts';
import { MODULES, registerModules } from './src/modules/index.ts';

/** The options `createApp` accepts. */
export interface CreateAppOptions {
  /**
   * The cache store to wrap. Omitted, the factory builds a `CountingStore`
   * over a fresh runtime clock; a caller that wants to read the store's
   * counters — the smoke — passes its own.
   */
  readonly cacheStore?: CountingStore;
}

/** Builds the decorated, DI-backed application, without starting it. */
export function createApp(options?: CreateAppOptions): IKernelApplication {
  // One runtime-services facade for this application; the clock below reads
  // it per call, so no per-read adapter is built.
  const runtime = createRuntimeServices();
  const cacheStore = options?.cacheStore ?? new CountingStore(() => runtime.now());
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DiPlugin(),
      // Checks the bodies `@ValidateBody` declares on the catalogue routes.
      ValidationPlugin({ errorFormat: 'rfc9457' }),
      DatabasePlugin({ type: 'memory' }),
      CachePlugin({ store: 'custom', options: { store: cacheStore } }),
      DecoratorPlugin({ modules: [...MODULES] }),
    ],
  });
  registerModules(app.router, app.services);
  return app;
}
