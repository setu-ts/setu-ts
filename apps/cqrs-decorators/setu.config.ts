import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { INGRESS_HANDLERS } from './src/ingress/index.ts';
import { MODULES } from './src/modules/index.ts';

/** Builds the CQRS composition, without starting it. */
export function createApp(): IKernelApplication {
  return createApplication({
    plugins: [
      RuntimePlugin(),
      // Bare: the handlers register themselves through the decorator plugin.
      CqrsPlugin(),
      DecoratorPlugin({ modules: [...MODULES], ingress: [...INGRESS_HANDLERS] }),
    ],
  });
}
