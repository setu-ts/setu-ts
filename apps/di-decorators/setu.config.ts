import { CachePlugin } from '@setu-ts/cache-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin, createRuntimeServices } from '@setu-ts/runtime';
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
  const cacheStore = options?.cacheStore ?? new CountingStore(() => createRuntimeServices().now());
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DiPlugin(),
      DatabasePlugin({ type: 'memory' }),
      CachePlugin({ store: 'custom', options: { store: cacheStore } }),
      DecoratorPlugin({ modules: [...MODULES] }),
    ],
  });
  registerModules(app.router, app.services);
  return app;
}
