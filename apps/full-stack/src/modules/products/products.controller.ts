import { type IRouterApi, type IServiceRegistry, resolveRequestService } from '@setu-ts/common';

import { PRODUCTS } from './products.token.ts';

/**
 * The products API, under `/api` so a kernel route never shadows a page.
 *
 * Resolves the same request-bound service the products page reads with
 * `getService`, so the page and the API cannot disagree.
 *
 * For callers outside the app: the products page reads through its loader and
 * writes through its action, never through these routes.
 *
 * Routes `setu g module` writes are behind sign-in through `requireSignedIn`,
 * which that command writes to `src/shared/require-signed-in.ts`. These shipped
 * routes carry no middleware and the file does not exist yet: run
 * `setu g module <name>` once to write it, then, before these routes serve
 * or accept real data, import it and give every route the object form:
 *
 *   import { requireSignedIn } from '../../shared/require-signed-in.ts';
 *
 *   routes.get('/', { middleware: [requireSignedIn], handler: async (ctx) => { … } });
 */
export function registerProductsRoutes(router: IRouterApi, services?: IServiceRegistry): void {
  void services;
  router.group('/api/products', (routes) => {
    routes.get('/', async (ctx) => {
      const service = resolveRequestService(ctx, PRODUCTS);
      return ctx.response.json({ items: await service.list() });
    });
  });
}
