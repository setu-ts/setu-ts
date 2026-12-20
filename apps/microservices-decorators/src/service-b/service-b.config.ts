import { DecoratorPlugin } from '@setu-ts/decorator-plugin';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { optionalMessaging } from '../messaging.ts';
import { GreetingController } from './greeting.controller.ts';
import { GreetingResponderIngress } from './greeting.responder.ingress.ts';

/**
 * Builds service B: an HTTP greeting, plus the shared broker and its
 * responder when Redis is configured. Without a broker there is nothing to
 * respond on, and `@Respond` with no messaging plugin refuses the start, so
 * the responder is listed only beside the broker.
 */
export function createServiceB(redisUrl?: string): IKernelApplication {
  return createApplication({
    plugins: [
      RuntimePlugin(),
      ...optionalMessaging(redisUrl),
      DecoratorPlugin({
        controllers: [GreetingController],
        ingress: redisUrl === undefined ? [] : [GreetingResponderIngress],
      }),
    ],
  });
}
