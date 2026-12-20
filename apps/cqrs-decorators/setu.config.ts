import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { INGRESS_HANDLERS } from './src/ingress/index.ts';
import { MODULES, registerModules } from './src/modules/index.ts';

/** Builds the CQRS composition, without starting it. */
export function createApp(): IKernelApplication {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      // Bare: the handlers register themselves through the decorator plugin.
      CqrsPlugin(),
      DecoratorPlugin({ modules: [...MODULES], ingress: [...INGRESS_HANDLERS] }),
    ],
  });
  // Registers each module's function controllers; this app's routes are all decorated.
  registerModules(app.router, app.services);
  return app;
}
