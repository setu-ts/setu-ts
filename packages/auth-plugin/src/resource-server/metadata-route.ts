/**
 * The RFC 9728 protected-resource metadata route (M132 §3.4). Internal:
 * registered by `AuthPlugin` when its `resourceServer` option is configured.
 *
 * The document is public and cacheable (`Access-Control-Allow-Origin: *`, as
 * the MCP TypeScript SDK reads it from a browser-based client). With
 * `resourceServer.resourceHosts` (M143l §3.7) the document is per-host: the
 * body is the one for the request's origin, and the `public, max-age=300`
 * response is correct in a shared cache because the cache keys on the host the
 * origin was derived from, which holds for a proxy that sets `X-Forwarded-Host`
 * from `Host`.
 *
 * @module
 */

import type { IRouterApi } from '@setu-ts/common';
import type { CompiledResourceServer, ResourceHosts } from './config.ts';

/** Five minutes: the document changes only when the application restarts. */
const CACHE_CONTROL = 'public, max-age=300';

/**
 * Registers the `GET` route that serves the metadata document for the request's
 * origin.
 *
 * The route is deliberately unguarded — a client fetches it before it has a
 * token — and the router's duplicate refusal covers a collision with an
 * application route at the same path. With `resourceHosts` the body is the
 * per-origin one (the configured document when the request's origin is the
 * configured one, or the predicate does not accept it).
 *
 * @param router - Where the route is registered
 * @param compiled - The compiled resource server
 * @param hosts - The per-host resource surface (the fixed value when
 *   `resourceHosts` is unset)
 * @returns Nothing
 */
export function registerMetadataRoute(
  router: IRouterApi,
  compiled: CompiledResourceServer,
  hosts: ResourceHosts,
): void {
  router.get(compiled.metadataPath, {
    // A client finds this document from a 401's `resource_metadata` or at its
    // well-known address (RFC 9728 §3, §5), not from the OpenAPI document.
    schema: { excludeFromDocument: true },
    handler: (ctx) => {
      ctx.response.status(200);
      ctx.response.header('cache-control', CACHE_CONTROL);
      ctx.response.header('access-control-allow-origin', '*');
      // `text()` owns the body and sets text/plain; the document's media type is
      // set after it so the assignment is the last writer.
      const result = ctx.response.text(hosts.documentFor(ctx));
      ctx.response.header('content-type', 'application/json; charset=utf-8');
      return result;
    },
  });
}
