# @setu-ts/react-router-plugin — serve React Router pages

**Add it:** `setu add react-router` adds it and prints the registration for `setu.config.ts`.
`ReactRouterPlugin` provides `CAPABILITIES.SSR` (`ISsrService`); the application supplies a React
Router 8 server build and installs its runtime.

## Mount a built frontend

```ts
import { ReactRouterPlugin } from '@setu-ts/react-router-plugin';

export const frontend = ReactRouterPlugin({
  serverBuildPath: new URL('./build/server/index.js', import.meta.url).href,
  assetsDir: './build/client/assets',
  mode: 'production',
});
```

## Read kernel services in a loader

```ts
import { requestServiceToken } from '@setu-ts/common';
import { getService, type RouterLoadContext } from '@setu-ts/react-router-plugin';

interface ProductsService {
  list(): Promise<readonly { name: string }[]>;
}
const PRODUCTS = requestServiceToken<ProductsService>('module.products');

export async function loader({ context }: { context: RouterLoadContext }) {
  return { products: await getService(context, PRODUCTS).list() };
}
```

`getService` resolves through `resolveRequestService` (`@setu-ts/common`): a module registered with
`requestService` is built once per request and shared with that request's kernel routes.

## Behaviour the types do not show

- The build and runtime load lazily at startup; `serverBuildPath` must be absolute or a file URL.
- Without `assetsDir` no asset route is mounted; `assetUrlPrefix` defaults to `/assets/`.
- `dotfiles` defaults to false: a file path with a segment starting with a dot answers as missing
  (404 under `assetUrlPrefix`, otherwise the pages), but a top-level `.well-known` does not count.
- `publicFiles` defaults to true: root files revalidate (`{ cacheControl }` overrides) and answer
  HEAD requests.
- `basename` must match the frontend config; specific kernel routes beat the SSR catch-all.
- Every SSR request sets `servicesContext`, `userContext` and `serviceResolverContext`; anonymous is
  null. `getService` throws `ServiceResolverUnavailableError` outside a request.
- In a loader, `serviceCall(request, work)` throws a Problem Details Response for a hinted 4xx. In
  an action, `pageAction(intent, work)` returns an error result with the hint status.
- React Router's `prerender` is not supported: the start refuses such a build.
- Reading `cspNonceContext` marks the page private; if no one read it by the response, null.

## Other options

- `pagePolicies` maps route IDs to `PagePolicy` entries with middleware and optional on/intent. For
  a named action, use `{ middleware, on: 'action', intent }`; the action must branch on that
  `intent` field. Missing or unreadable intent runs the policy. Covers .data requests.
- `serverBuild` takes the module namespace instead of a path (bundled Workers).
