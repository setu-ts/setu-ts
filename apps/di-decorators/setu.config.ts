import { CachePlugin } from '@setu-ts/cache-plugin';
import { DatabasePlugin } from '@setu-ts/database-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { DiPlugin } from '@setu-ts/di-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CountingStore } from './src/cache/counting-store.ts';
import { MODULES, registerModules } from './src/modules/index.ts';

/**
 * The cache store the example wraps in `CachePlugin({ store: 'custom' })`. It
 * is created here, in the composition file, and exported so the smoke can
 * read the same instance's counters.
 */
export const catalogueCache = new CountingStore();

/** Builds the decorated, DI-backed application, without starting it. */
export function createApp(): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      DiPlugin(),
      DatabasePlugin({ type: 'memory' }),
      CachePlugin({ store: 'custom', options: { store: catalogueCache } }),
      DecoratorPlugin({ modules: [...MODULES] }),
    ],
  });
  registerModules(app.router, app.services);
  return app;
}
