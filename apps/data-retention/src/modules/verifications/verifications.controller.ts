import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { conflict, notFound } from '@setu-ts/exceptions';
import { validateBody, validateParams } from '@setu-ts/validation-plugin';
import {
  CreateVerificationBody,
  HoldVerificationBody,
  VerificationParams,
  VerificationResponse,
} from './verifications.schemas.ts';
import {
  createVerification,
  getVerification,
  holdVerification,
  toResponse,
  VerificationConflictError,
} from './verifications.service.ts';
import type { VerificationRecord } from './verifications.service.ts';

const createBody = validateBody(CreateVerificationBody);
const holdBody = validateBody(HoldVerificationBody);
const params = validateParams(VerificationParams);

/**
 * Registers the verifications routes. They are public so the example runs as
 * written; an application puts authentication in front of them.
 */
export function registerVerificationsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('verifications routes need the service registry');
  router.group('/verifications', (routes) => {
    routes.post('/', {
      middleware: [createBody],
      schema: { response: { 201: VerificationResponse } },
      handler: async (ctx) =>
        ctx.response
          .status(201)
          .json(toResponse(await createVerification(services, createBody.value(ctx)))),
    });
    routes.get('/:id', {
      middleware: [params],
      schema: { response: { 200: VerificationResponse } },
      handler: async (ctx) => {
        const record = await getVerification(services, params.value(ctx).id);
        if (record === null) throw notFound('Verification not found.');
        return ctx.response.json(toResponse(record));
      },
    });
    routes.put('/:id/hold', {
      middleware: [params, holdBody],
      schema: { response: { 200: VerificationResponse } },
      handler: async (ctx) => {
        let record: VerificationRecord | null;
        try {
          record = await holdVerification(
            services,
            params.value(ctx).id,
            holdBody.value(ctx).legalHold,
          );
        } catch (error) {
          if (error instanceof VerificationConflictError) throw conflict(error.message);
          throw error;
        }
        if (record === null) throw notFound('Verification not found.');
        return ctx.response.json(toResponse(record));
      },
    });
  });
}
