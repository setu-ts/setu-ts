/**
 * The guarded file routes: a signed-in user mints a short-lived signed link,
 * and only a request carrying a valid signature for the right method reaches
 * the download or the delete.
 *
 * @module
 */
import type { IRouterApi, IServiceRegistry } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { requireAuth, requireSignedUrl } from '@setu-ts/auth-plugin';
import { validateParams } from '@setu-ts/validation-plugin';
import { FileParams } from './files.schemas.ts';

const params = validateParams(FileParams);

/**
 * Registers the file routes.
 *
 * @param router - The application router
 * @param services - The service registry
 * @throws {Error} When the registry was not passed
 */
export function registerFilesRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  if (services === undefined) throw new Error('file routes need the service registry');

  router.group('/files', (routes) => {
    // Signed in: anyone with a session can mint a link, but only for GET.
    routes.post('/:id/link', {
      middleware: [params, requireAuth()],
      handler: async (ctx) => {
        const id = params.value(ctx).id;
        const url = await ctx.services
          .get(CAPABILITIES.SIGNED_VALUES)
          .signUrl(`/files/${id}`, { expiresIn: '10m' });
        return ctx.response.json({ url });
      },
    });

    // The guard binds the path, the query and the method: an altered link, a
    // missing signature, an expired one, or a GET link replayed on DELETE is
    // answered 403 before either handler runs.
    routes.get('/:id', {
      middleware: [params, requireSignedUrl()],
      handler: (ctx) => {
        const id = params.value(ctx).id;
        return ctx.response.json({ id, content: `The contents of ${id}.` });
      },
    });

    routes.delete('/:id', {
      middleware: [params, requireSignedUrl()],
      handler: (ctx) => ctx.response.json({ deleted: params.value(ctx).id }),
    });
  });
}
