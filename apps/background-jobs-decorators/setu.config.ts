import { CAPABILITIES } from '@setu-ts/common';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { errorHandler } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { MemoryNotificationStore, NotificationPlugin } from '@setu-ts/notification-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { StoragePlugin } from '@setu-ts/storage-plugin';
import { INGRESS_HANDLERS } from './src/ingress/index.ts';
import { createPipelineLog, PIPELINE_LOG } from './src/modules/digest/digest.service.ts';
import { MODULES, registerModules } from './src/modules/index.ts';

/**
 * Builds the example over in-memory backends, without starting it.
 *
 * `setu` imports this factory to discover plugin-contributed CLI commands, so
 * it must NOT start the server - `main.ts` owns that.
 *
 * @returns The configured, unstarted application
 */
export function createApp(): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      StoragePlugin(),
      // A 10 ms poll makes the smoke's job states observable quickly. A real
      // deployment keeps the 1 s default.
      QueuePlugin({
        adapter: 'memory',
        pollIntervalMs: 10,
        // An import failure is reported through GET /jobs/:id rather than
        // retried: one attempt keeps the timeout case's final state visible.
        defaultMaxAttempts: 1,
      }),
      MessagingPlugin(),
      NotificationPlugin({
        channels: {
          inbox: {
            provider: 'store',
            store: (services) => new MemoryNotificationStore(services.get(CAPABILITIES.RUNTIME)),
          },
        },
      }),
      // Registers the decorated routes, the import processor and the digest
      // worker, which consumes the events a finished import publishes and
      // records what it saw for GET /digests.
      DecoratorPlugin({ modules: [...MODULES], ingress: [...INGRESS_HANDLERS] }),
    ],
  });

  // The digest worker's record, which the decorated worker and GET /digests
  // inject by token; the original registered it inside DigestPlugin.
  app.services.register(PIPELINE_LOG, createPipelineLog());

  app.middleware.add(errorHandler({ format: 'rfc9457' }), { priority: 0, name: 'error-handler' });
  registerModules(app.router, app.services);

  return app;
}
