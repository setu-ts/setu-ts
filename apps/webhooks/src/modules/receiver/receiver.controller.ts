/**
 * The receiver route. It is deliberately bare: no validation middleware, no
 * body schema — it reads the raw bytes itself, because the signature covers
 * exactly those bytes and any re-serialization would break it. It is also
 * excluded from tenant resolution (`MultiTenancyPlugin({ exclude })`).
 *
 * @module
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { unauthorized } from '@setu-ts/exceptions';
import { receiverDeps } from './receiver.service.ts';
import {
  readWebhookHeaders,
  SignatureVerificationError,
  verifyAndRecord,
} from './receiver.service.ts';

/**
 * Registers `POST /receiver`. Dependencies resolve per request, because
 * registration runs before `start()`.
 *
 * @param router - The application router
 * @param services - The service registry
 */
export function registerReceiverRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('receiver route needs the service registry');
  router.post('/receiver', {
    handler: async (ctx) => {
      const deps = receiverDeps(services);
      const payload = await ctx.request.bytes();
      const headers = readWebhookHeaders((name) => ctx.request.headers.get(name));
      if (headers === null) throw unauthorized('Missing webhook signature headers.');
      try {
        await verifyAndRecord(deps, payload, headers);
      } catch (error) {
        if (error instanceof SignatureVerificationError) throw unauthorized(error.message);
        throw error;
      }
      // Both a first delivery and a repeat answer 204 No Content.
      return ctx.response.status(204).send();
    },
  });
}
